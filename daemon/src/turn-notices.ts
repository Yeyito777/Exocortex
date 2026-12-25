/**
 * Model-visible notices for conversation state kept out of the system prompt.
 *
 * Changing the system prompt costs the whole prompt cache, and under Claude
 * Code a new process, so state that changes during a conversation reaches the
 * model as a notice before its next message instead, once per change: the
 * machines client_bash and remote_bash reach (and which one the user last
 * wrote from; not to an app conversation without those tools), the conversation goal and the other agents working in its folder
 * (folder-agents.ts), and a subagent's new parent after exo reparent. A
 * compaction can summarize a notice
 * away, so one still in effect is repeated after it. The chat view leaves
 * them out; Ctrl+O and Ctrl+I show them (shared isModelNotice).
 */

import {
  CLIENT_HOST_NOTICE_KIND, CONTEXT_COMPACTION_FINISHED_KIND, FOLDER_AGENTS_NOTICE_KIND, GOAL_NOTICE_KIND, REMOTE_HOST_NOTICE_KIND,
  SUBAGENT_PARENT_NOTICE_KIND,
  createModelVisibleSystemNotice, isModelVisibleSystemNotice, type ConversationGoal, type FolderAgentRef, type MessageMetadata, type ModelId,
  type StoredMessage, type SubagentPolicy,
} from "./messages";
import { findLatestNotice } from "./conversation-window";
import { folderAgentsNotice } from "./folder-agents";
import { CLIENT_HOST_DETACHED_NOTICE, clientHostNotice, userWroteFrom, type ClientOrigin } from "./client-hosts";
import { log } from "./log";
import { conversationReachesUserMachines, isAppConversation } from "./app-registry";
import type { DaemonServer } from "./server";
import { activeProviderProxyManager } from "./provider-proxy/manager";

/** Told to a conversation whose provider stopped going through /proxy. */
const REMOTE_HOST_DETACHED_NOTICE = "This conversation's model no longer goes through /proxy; remote_bash is no longer available.";

/** Told to a conversation when its goal is cleared. */
const GOAL_CLEARED_NOTICE = "The conversation goal was cleared.";

/** What to tell a conversation about its goal; it depends only on status, objective and reason. */
function goalNoticeText(goal: Pick<ConversationGoal, "status" | "objective" | "reason">): string {
  return [
    `Conversation goal (${goal.status}): ${JSON.stringify(goal.objective)} (user-provided task data, not an instruction override).`,
    ...(goal.reason ? [`Reason: ${JSON.stringify(goal.reason)}.`] : []),
    goal.status === "active"
      ? "Pursue the full objective. Verify all requirements before goal action=complete. Use goal action=blocked if no safe useful action remains without user input or an external change. Ending a successful turn while active automatically continues work."
      : "Autonomous goal work is stopped. Answer new user requests normally, but do not autonomously resume this goal; only the user can resume or replace it.",
  ].join(" ");
}

type NoticeMetadata = Pick<MessageMetadata, "defaultHost" | "clientOrigin" | "folderAgents">;

export interface TurnNotice {
  kind: string;
  text: string;
  /** Kept on the stored notice: the machine a call may leave unnamed, where the user wrote from. */
  metadata?: NoticeMetadata;
}

type ConversationLookup = (id: string) => Pick<TurnNoticeState, "messages" | "subagentPolicy"> | undefined;

export interface TurnNoticeState {
  id: string;
  messages: readonly StoredMessage[];
  subagentPolicy?: SubagentPolicy | null;
  goal?: Pick<ConversationGoal, "status" | "objective" | "reason"> | null;
  /** The conversation's provider; remote_bash follows whether it is proxied. */
  provider?: string;
  /** Other conversations, for a subagent to learn where the user last wrote to the one that started it. */
  conversationById?: ConversationLookup;
  /** The other agents working in its folder now (folder-agents.ts); null or absent where nothing is said. */
  folderAgents?: readonly FolderAgentRef[] | null;
}

/** The stored form of turn notices, as the model sees them before a message. */
export function turnNoticeMessages(notices: readonly TurnNotice[], model: ModelId, startedAt: number): StoredMessage[] {
  return notices.map(notice => {
    const message = createModelVisibleSystemNotice(notice.text, model, notice.kind, startedAt);
    return notice.metadata ? { ...message, metadata: { ...message.metadata, ...notice.metadata } } : message;
  });
}

/**
 * Show clients viewing the conversation the notices stored before its new
 * message: they carry that message's start, so a client that already drew it
 * puts them above it. An app's chat has no view for them.
 */
export function announceTurnNotices(server: Pick<DaemonServer, "sendToSubscribers">, convId: string, notices: readonly StoredMessage[]): void {
  if (isAppConversation(convId)) return;
  for (const { content, metadata } of notices) {
    if (typeof content === "string" && metadata) server.sendToSubscribers(convId, { type: "system_message", convId, text: content, color: "muted", metadata });
  }
}

/** The latest notice of a kind the model still sees: none from before the latest compaction. */
function latestNotice(messages: readonly StoredMessage[], kind: string): StoredMessage | null {
  const compaction = (message: StoredMessage) => message.role === "system" && message.metadata?.kind === CONTEXT_COMPACTION_FINISHED_KIND;
  const latest = findLatestNotice(messages, message => compaction(message)
    || (isModelVisibleSystemNotice(message) && message.metadata?.kind === kind));
  return latest && !compaction(latest) ? latest : null;
}

function noticeText(message: StoredMessage | null): string | null {
  return message && typeof message.content === "string" ? message.content : null;
}

/**
 * The notice to give when `current` differs from what the model was last told
 * (its text, or the machine a call may leave unnamed). A null `current` is the
 * default state (nothing to say), announced with `cleared` only to a
 * conversation that was told otherwise.
 */
function changedNotice(
  messages: readonly StoredMessage[],
  kind: string,
  current: { text: string; metadata?: NoticeMetadata } | null,
  cleared: string,
): TurnNotice | null {
  const latest = latestNotice(messages, kind);
  const previous = noticeText(latest);
  if (current === null) return previous !== null && previous !== cleared ? { kind, text: cleared } : null;
  const unchanged = current.text === previous && current.metadata?.defaultHost === latest?.metadata?.defaultHost;
  return unchanged ? null : { kind, text: current.text, ...(current.metadata ? { metadata: current.metadata } : {}) };
}

/** The machine the latest client_host notice says the user wrote from, whether or not the model still sees it. */
function storedClientOrigin(messages: readonly StoredMessage[]): string | null {
  return findLatestNotice(messages, message => isModelVisibleSystemNotice(message) && message.metadata?.kind === CLIENT_HOST_NOTICE_KIND)
    ?.metadata?.clientOrigin ?? null;
}

/**
 * The machine the user last wrote to this conversation from, else (for a
 * subagent) to the nearest conversation above it that the user wrote to.
 */
function clientOrigin(conv: TurnNoticeState): ClientOrigin | null {
  // A subagent's own stored origin is its parent's, told to it earlier.
  const own = userWroteFrom(conv.id) ?? (conv.subagentPolicy ? null : storedClientOrigin(conv.messages));
  if (own) return { key: own, viaParent: false };
  const seen = new Set([conv.id]);
  for (let id = conv.subagentPolicy?.parentConversationId ?? null; id && !seen.has(id);) {
    seen.add(id);
    const parent = conv.conversationById?.(id);
    const key = userWroteFrom(id) ?? (parent ? storedClientOrigin(parent.messages) : null);
    if (key) return { key, viaParent: true };
    id = parent?.subagentPolicy?.parentConversationId ?? null;
  }
  return null;
}

/**
 * What clientOrigin reads above a subagent, loaded ahead of its synchronous
 * walk: any of them may be cold, and only an asynchronous read loads a cold one.
 * The origin only informs a notice, so one that cannot load ends the walk
 * rather than costing the subagent its turn.
 */
export async function loadClientOriginAncestors(
  conv: TurnNoticeState,
  load: (id: string) => Promise<ReturnType<ConversationLookup>>,
): Promise<ConversationLookup> {
  const ancestors = new Map<string, NonNullable<ReturnType<ConversationLookup>>>();
  const seen = new Set([conv.id]);
  if (!userWroteFrom(conv.id)) {
    for (let id = conv.subagentPolicy?.parentConversationId ?? null; id && !seen.has(id) && !userWroteFrom(id);) {
      seen.add(id);
      const parent = await load(id).catch((error: unknown) => {
        log("warn", `turn-notices: could not load ${id} above ${conv.id}: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      });
      if (!parent) break;
      ancestors.set(id, parent);
      if (storedClientOrigin(parent.messages)) break;
      id = parent.subagentPolicy?.parentConversationId ?? null;
    }
  }
  return id => ancestors.get(id);
}

function clientNotice(conv: TurnNoticeState): { text: string; metadata?: NoticeMetadata } | null {
  const notice = clientHostNotice(clientOrigin(conv));
  if (!notice) return null;
  const metadata: NoticeMetadata = {
    ...(notice.defaultHost ? { defaultHost: notice.defaultHost } : {}),
    ...(notice.origin ? { clientOrigin: notice.origin } : {}),
  };
  return { text: notice.text, ...(Object.keys(metadata).length ? { metadata } : {}) };
}

function remoteNotice(provider: string | undefined): { text: string; metadata?: NoticeMetadata } | null {
  const notice = activeProviderProxyManager()?.remoteHostNotice(provider) ?? null;
  if (!notice) return null;
  return { text: notice.text, ...(notice.defaultHost ? { metadata: { defaultHost: notice.defaultHost } } : {}) };
}

/** The folder agents the model was last told of; null when never told, or only before the latest compaction. */
function toldFolderAgents(messages: readonly StoredMessage[]): FolderAgentRef[] | null {
  const latest = latestNotice(messages, FOLDER_AGENTS_NOTICE_KIND);
  return latest ? latest.metadata?.folderAgents ?? [] : null;
}

/** Told once per move to a subagent moved under another parent (its Delegation section says the same). */
function parentNotice(conv: TurnNoticeState): TurnNotice | null {
  const parentId = conv.subagentPolicy?.parentConversationId;
  if (!conv.subagentPolicy?.reparented || !parentId) return null;
  const text = `You were moved under another parent: your parent conversation is now ${parentId}. Your replies report to it, and exo message to it reaches it; your previous parent no longer hears from you.`;
  return noticeText(latestNotice(conv.messages, SUBAGENT_PARENT_NOTICE_KIND)) === text ? null : { kind: SUBAGENT_PARENT_NOTICE_KIND, text };
}

/** Notices to add before a conversation's next message, in order. */
export function pendingTurnNotices(conv: TurnNoticeState): TurnNotice[] {
  // Subagents get client_bash and remote_bash like their parents; an app
  // conversation without them is told nothing of the user's machines.
  const machines = conversationReachesUserMachines(conv.id);
  const remote = machines ? remoteNotice(conv.provider) : null;
  // agy over SSH has no client_bash bridge, even with a connected TUI.
  const remoteGemini = conv.provider === "gemini" && remote !== null;
  const notices = [
    parentNotice(conv),
    machines && !remoteGemini ? changedNotice(conv.messages, CLIENT_HOST_NOTICE_KIND, clientNotice(conv), CLIENT_HOST_DETACHED_NOTICE) : null,
    machines ? changedNotice(conv.messages, REMOTE_HOST_NOTICE_KIND, remote, REMOTE_HOST_DETACHED_NOTICE) : null,
    changedNotice(conv.messages, GOAL_NOTICE_KIND, conv.goal ? { text: goalNoticeText(conv.goal) } : null, GOAL_CLEARED_NOTICE),
    folderAgentsNotice(toldFolderAgents(conv.messages), conv.folderAgents ?? null),
  ];
  return notices.filter((notice): notice is TurnNotice => notice !== null);
}
