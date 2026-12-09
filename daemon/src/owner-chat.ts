/**
 * Owner chat (docs/owner-chat.md): in a top-level conversation the final
 * response of a turn the owner started or joined is his reply; every other
 * turn is quiet (a work-log entry: no unread, no ping), and the agent reaches
 * him with send_user_message. This module decides which turns qualify and
 * answered him, tracks whether he is at a terminal, and runs the push command
 * that carries a message to his phone when he is not.
 */

import { readExocortexConfig, type OwnerMessagesConfig } from "@exocortex/shared/config";
import { isOwnerPrompt, ownerAwaitsReply, type OwnerReplyMark } from "@exocortex/shared/messages";
import { isAppConversation } from "./app-registry";
import { messageSequenceOffset } from "./conversation-window";
import { isRealUserMessage, type Conversation, type StoredMessage } from "./messages";
import { log } from "./log";

const DEFAULT_AWAY_AFTER_MS = 10 * 60_000;
const DEFAULT_PUSH_TIMEOUT_MS = 30_000;

function config(): OwnerMessagesConfig {
  const value = readExocortexConfig().ownerMessages;
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

/** Off only when the owner turned it off (ownerMessages.enabled: false). */
export function ownerChatEnabled(): boolean {
  return config().enabled !== false;
}

/**
 * A conversation whose turns split into replies and quiet work, and whose
 * model gets send_user_message: a top-level conversation that is not an app's.
 * A subagent's final response is its report to its parent; an app reads final
 * responses through the app API. Both stay as they were.
 */
export function qualifiesForOwnerChat(convId: string, conv: Pick<Conversation, "subagentPolicy"> | null | undefined): boolean {
  if (!conv || !ownerChatEnabled()) return false;
  return ownerChatShape(convId, conv.subagentPolicy?.parentConversationId);
}

/** qualifiesForOwnerChat without the config read, for callers that hold it. */
export function ownerChatShape(convId: string, parentConversationId: string | null | undefined): boolean {
  return !parentConversationId && !isAppConversation(convId);
}

function storedText(message: StoredMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
}

/** How the owner-reply scan reads a stored message. */
export function storedOwnerReplyMark(message: StoredMessage): OwnerReplyMark {
  if (message.role === "assistant") return message.metadata?.ownerReply !== undefined ? "stamped" : null;
  if (!isRealUserMessage(message)) return null;
  return isOwnerPrompt(storedText(message), message.metadata) ? "owner" : null;
}

function startsTranscript(messages: readonly StoredMessage[]): boolean {
  try {
    return messageSequenceOffset(messages) === 0;
  } catch {
    return false;
  }
}

/**
 * Whether the turn ending now answers the owner: an owner message is still
 * waiting (see ownerAwaitsReply) in `transcript` followed by `pending`, the
 * turn's messages not yet appended to it.
 */
export function turnAnswersOwner(transcript: readonly StoredMessage[], pending: readonly StoredMessage[] = []): boolean {
  for (let index = pending.length - 1; index >= 0; index--) {
    const mark = storedOwnerReplyMark(pending[index]!);
    if (mark) return mark === "owner";
  }
  return ownerAwaitsReply(transcript, transcript.length, storedOwnerReplyMark, startsTranscript(transcript));
}

// ── Presence ────────────────────────────────────────────────────────

interface Presence {
  focused: boolean | null;
  lastInputAt: number;
}

const presenceByClient = new Map<string, Presence>();

export function setClientPresence(clientId: string, presence: Presence): void {
  presenceByClient.set(clientId, presence);
}

export function forgetClientPresence(clientId: string): void {
  presenceByClient.delete(clientId);
}

/**
 * The owner is at a terminal: a connected client's terminal has focus (or
 * can't say) and he used it within awayAfterMs.
 */
export function ownerPresent(now = Date.now()): boolean {
  const awayAfter = config().awayAfterMs;
  const window = typeof awayAfter === "number" && awayAfter > 0 ? awayAfter : DEFAULT_AWAY_AFTER_MS;
  for (const presence of presenceByClient.values()) {
    if (presence.focused !== false && now - presence.lastInputAt <= window) return true;
  }
  return false;
}

export function resetOwnerPresenceForTest(): void {
  presenceByClient.clear();
}

// ── Push ────────────────────────────────────────────────────────────

export interface PushRequest {
  convId: string;
  title: string;
  message: string;
  attachmentPaths: string[];
}

export type PushOutcome = { ok: true } | { ok: false; reason: string } | null;

let pushRunnerForTest: ((command: string[], request: PushRequest) => Promise<PushOutcome>) | null = null;

export function setPushRunnerForTest(runner: typeof pushRunnerForTest): void {
  pushRunnerForTest = runner;
}

/** Run the configured push command; null when none is configured. */
export async function pushToOwner(request: PushRequest): Promise<PushOutcome> {
  const push = config().push;
  const command = push && Array.isArray(push.command) && push.command.every(part => typeof part === "string") ? push.command : null;
  if (!command || command.length === 0) return null;
  if (pushRunnerForTest) return pushRunnerForTest(command, request);
  const timeoutMs = typeof push?.timeoutMs === "number" && push.timeoutMs > 0 ? push.timeoutMs : DEFAULT_PUSH_TIMEOUT_MS;
  try {
    const child = Bun.spawn(command, {
      stdin: new Blob([request.message]),
      stdout: "ignore",
      stderr: "pipe",
      env: {
        ...process.env,
        EXOCORTEX_CONVERSATION_ID: request.convId,
        EXOCORTEX_CONVERSATION_TITLE: request.title,
        EXOCORTEX_ATTACHMENTS: request.attachmentPaths.join("\n"),
      },
    });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    clearTimeout(timer);
    if (code === 0) return { ok: true };
    const reason = stderr.trim().split("\n").at(-1)?.slice(0, 200) || `exit ${code}`;
    log("warn", `owner-chat: push command failed for ${request.convId}: ${reason}`);
    return { ok: false, reason };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log("warn", `owner-chat: push command could not start: ${reason}`);
    return { ok: false, reason };
  }
}
