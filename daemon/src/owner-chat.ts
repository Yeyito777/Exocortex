/**
 * Owner chat (docs/owner-chat.md): in every non-app conversation each turn's
 * final response is its work log (no unread, no ping), and the agent talks to
 * the owner only with send_user_message and react_to_message (a subagent only
 * in his turns; it reports to its parent with exo message). This module
 * decides which conversations qualify and whether his message still waits,
 * gives his messages their chat ids, resolves replies and reactions, tracks
 * whether he is at a terminal, and runs the push command that carries a
 * message to his phone when he is not.
 */

import { runCommand } from "./commands";
import { readExocortexConfig, type OwnerMessagesConfig } from "@exocortex/shared/config";
import { SENT_MESSAGE_KIND, chatMessageId, ensureOwnerMessageId, withOwnerReply, ownerAwaitsReply, ownerReplyMarkOf, splitOwnerMessageId, type MessageQuote, type OwnerReplyMark } from "@exocortex/shared/messages";
import { isAppConversation } from "./app-registry";
import { messageSequenceOffset } from "./conversation-window";
import { isRealUserMessage, type Conversation, type StoredMessage } from "./messages";
import { log } from "./log";
import { listInternalQueuedMessages } from "./message-queue";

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
 * A conversation whose turns are quiet work logs and whose model gets
 * send_user_message: every conversation that is not an app's. A subagent's
 * final text is a work log too: it reports to its parent with exo message,
 * and talks to the owner only in turns he started (ownerMaySend). An app
 * reads final responses through the app API and stays as it was.
 */
export function qualifiesForOwnerChat(convId: string, conv: Pick<Conversation, "subagentPolicy"> | null | undefined): boolean {
  if (!conv || !ownerChatEnabled()) return false;
  return ownerChatShape(convId);
}

/** qualifiesForOwnerChat without the config read, for callers that hold it. */
export function ownerChatShape(convId: string): boolean {
  return !isAppConversation(convId);
}

/**
 * Whether the agent may message (or react to) the owner now. A top-level
 * conversation may in any turn. A subagent may only answer him in
 * conversation: in a turn his typed message started or joined, so a dozen
 * agents never ping his phone with their own news; everything else goes to
 * its parent.
 */
export function ownerMaySend(conv: Pick<Conversation, "subagentPolicy">, ownerInTurn: boolean): boolean {
  return !conv.subagentPolicy || ownerInTurn;
}

/** What send_user_message and react_to_message answer in a subagent's turn he isn't part of. */
export const SUBAGENT_OWNER_REFUSAL = "Nothing was sent: the user isn't talking to you in this turn. Your final text is a private work log; report to your parent with exo message {conversation: \"parent\", text}.";

function storedText(message: StoredMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
}

/** How the owner-reply scan reads a stored message. */
export function storedOwnerReplyMark(message: StoredMessage): OwnerReplyMark {
  return ownerReplyMarkOf(message.role, storedText(message), message.metadata, isRealUserMessage(message));
}

/**
 * His typed message in a conversation with a chat, as the model reads it: its
 * text ends with an id line (`[msg:ID]`) the agent can reply or react to, and
 * the stored message records the id (views never show the line). Automated
 * input, relays included (they carry their own `[msg:…]`), is as sent. A queue
 * entry's id seeds the chat id, so a steer the provider already took matches
 * the message stored for it. A reply (`reply.id`, his r on a chat message
 * found in `reply.messages` or still waiting in the queue) starts with a line naming what it answers
 * (ownerReplyLine); an id that names nothing here leaves his message as typed.
 * `reply.older` is what was found of it before the messages in memory.
 */
export function ownerChatPrompt(
  convId: string,
  conv: Pick<Conversation, "subagentPolicy"> | null | undefined,
  text: string,
  automation: unknown,
  queueEntryId?: string,
  reply?: { id: string | undefined; messages: () => readonly StoredMessage[]; older?: ChatTarget | null },
): { text: string; messageId?: string; replyTo?: MessageQuote } {
  if (automation || !qualifiesForOwnerChat(convId, conv)) return { text };
  const messageId = chatMessageId(queueEntryId);
  const older = reply?.older?.id === reply?.id ? reply?.older : null;
  const replyTo = reply?.id ? findChatTarget(reply.messages(), reply.id) ?? older ?? findWaitingTarget(convId, reply.id) ?? undefined : undefined;
  const body = replyTo ? withOwnerReply(text, replyTo) : text;
  return { text: ensureOwnerMessageId(body, messageId), messageId, ...(replyTo ? { replyTo } : {}) };
}

function startsTranscript(messages: readonly StoredMessage[]): boolean {
  try {
    return messageSequenceOffset(messages) === 0;
  } catch {
    return false;
  }
}

/**
 * Whether a message of the owner's is still waiting for an answer (see
 * ownerAwaitsReply) in `transcript` followed by `pending`, the turn's
 * messages not yet appended to it, its sent messages and reactions in place.
 * Joining automated reports do not count as an answer to the owner.
 */
export function turnAnswersOwner(transcript: readonly StoredMessage[], pending: readonly StoredMessage[] = []): boolean {
  for (let index = pending.length - 1; index >= 0; index--) {
    const mark = storedOwnerReplyMark(pending[index]!);
    if (mark) return mark === "owner";
  }
  return ownerAwaitsReply(transcript, transcript.length, storedOwnerReplyMark, startsTranscript(transcript));
}

/** The turn ending now leaves his message with no message or reaction from the agent: logged, never shown. */
export function ownerLeftUnanswered(transcript: readonly StoredMessage[], pending: readonly StoredMessage[]): boolean {
  return turnAnswersOwner(transcript, pending);
}

// ── Replies and reactions ───────────────────────────────────────────

/** A message the agent names with reply_to or reacts to, as quoted. */
export type ChatTarget = MessageQuote;

const EXCERPT_CHARS = 200;

/** A quoted message's text: one plain line of about 200 characters. */
export function quoteExcerpt(text: string): string {
  const plain = text.replace(/\s+/g, " ").trim();
  return plain.length > EXCERPT_CHARS ? `${plain.slice(0, EXCERPT_CHARS - 1).trimEnd()}…` : plain;
}

function hasImages(message: StoredMessage): boolean {
  return typeof message.content !== "string" && message.content.some(block => block.type === "image");
}

/**
 * The owner's chat message or (unless `ownerOnly`) a message sent to him with
 * chat id `id`, searching `messages` newest first: his typed messages carry
 * their id in metadata, sent ones the id their send returned.
 */
export function findChatTarget(messages: readonly StoredMessage[], id: string, ownerOnly = false): ChatTarget | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    const at = message.metadata?.startedAt ?? 0;
    if (message.role === "system" && !ownerOnly && message.metadata?.kind === SENT_MESSAGE_KIND && message.metadata.sent?.id === id) {
      return { id, author: "agent", excerpt: quoteExcerpt(storedText(message)) || "(attachment)", at };
    }
    if (message.role === "user" && message.metadata?.messageId === id) {
      const words = splitOwnerMessageId(storedText(message)).text;
      return { id, author: "owner", excerpt: quoteExcerpt(words) || (hasImages(message) ? "(image)" : ""), at };
    }
  }
  return null;
}

/**
 * His message still waiting in the queue, by the chat id it will have. The
 * chat shows it as sent, so he can reply to it before the turn takes it.
 */
function findWaitingTarget(convId: string, id: string): ChatTarget | null {
  for (const entry of listInternalQueuedMessages()) {
    if (entry.convId !== convId || entry.automation || entry.command || chatMessageId(entry.id) !== id) continue;
    return { id, author: "owner", excerpt: quoteExcerpt(entry.text) || (entry.images?.length ? "(image)" : ""), at: entry.createdAt ?? 0 };
  }
  return null;
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** One emoji (a single grapheme that is pictographic, a flag or a keycap). */
export function isSingleEmoji(text: string): boolean {
  const value = text.trim();
  if (!value || [...segmenter.segment(value)].length !== 1) return false;
  return /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(value);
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
  // A sender's child can keep its output pipes open after the sender exits.
  // Bound the wait for the result too, so the local chat entry can still be saved.
  const deadline = Promise.withResolvers<null>();
  const timer = setTimeout(() => deadline.resolve(null), timeoutMs);
  try {
    const sending = runCommand(command, {
      stdin: Buffer.from(request.message),
      timeoutMs,
      env: {
        ...process.env,
        EXOCORTEX_CONVERSATION_ID: request.convId,
        EXOCORTEX_CONVERSATION_TITLE: request.title,
        EXOCORTEX_ATTACHMENTS: request.attachmentPaths.join("\n"),
      },
    });
    const result = await Promise.race([sending, deadline.promise]);
    if (result?.exitCode === 0) return { ok: true };
    const reason = result
      ? result.stderr.toString().trim().split("\n").at(-1)?.slice(0, 200) || `exit ${result.exitCode}`
      : "push timed out, delivery unknown";
    log("warn", `owner-chat: push command failed for ${request.convId}: ${reason}`);
    return { ok: false, reason };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    log("warn", `owner-chat: push command could not start: ${reason}`);
    return { ok: false, reason };
  } finally {
    clearTimeout(timer);
  }
}
