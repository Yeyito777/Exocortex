/**
 * Optimistic echo of the user's own direct sends.
 *
 * A send shows its bubble and pending response at once; over /ssh the daemon
 * confirms it a round trip later. Until then the echo is tracked here so that:
 * - a canonical snapshot taken before the daemon saw the send (a history
 *   refresh, a conversation open or reconnect load) does not wipe the bubble
 *   and spinner for that round trip;
 * - a rejected send never stays on screen looking sent. A send that lost the
 *   race to a turn the daemon started meanwhile (a notification, a wake) is
 *   queued for the end of that turn, as the queue prompt would have offered;
 *   any other rejection returns the text to the prompt or keeps it for recall.
 *
 * The daemon confirms an accepted send with an ack carrying its turn request
 * id, an echo carrying its direct send id (on older daemons, its startedAt),
 * or a history snapshot containing it. Errors carry the turn request id.
 *
 * A send can be lost with its connection (a daemon restart, a dropped /ssh
 * link). It stays tracked across the reconnect: the client sends it again
 * (client.ts, unresolvedSendCommands) and the daemon runs it once.
 */

import { randomUUID } from "node:crypto";
import { keepVoiceDraft, restoreVoiceDraft } from "./voicedraft";
import type { VoiceClip, ImageAttachment, Message, SystemMessage, UserMessage } from "./messages";
import type { DaemonActions } from "./events/types";
import type { Command, UnwindConversationCommand, UserMessageEvent } from "./protocol";
import { admitsPrompt, sameHistoryPrompt } from "./send-receipt";
import { createPendingAI } from "./messages";
import type { RenderState } from "./state";
import { chatViewActive, clearPendingAI, isLocalOnlyMessage } from "./state";
import { isPendingAuthEcho } from "./pendingauth";
import { samePendingVoiceEcho } from "./pendingvoice";
import { turnRequestDirectSendId, turnRequestStartedAt } from "./request-ids";
import { markScrollIntent } from "./smoothscroll";

export interface UnconfirmedSend {
  convId: string;
  startedAt: number;
  /** The echoed bubble, by reference. */
  message: UserMessage;
  sentAt: number;
  /**
   * Sent while the link to the daemon was down: held here, not by the client,
   * and sent on reconnect with that moment as its start (flushOfflineSends),
   * so Working and the reply's time leave the outage out. Shown pending.
   */
  offline?: true;
  fromChat?: true;
}

/** Fallback for orphaned echoes the transport no longer tracks. */
export const UNCONFIRMED_SEND_TTL_MS = 60_000;

/** The daemon's answer when a turn was already running at admission. */
export const ALREADY_STREAMING = "Already streaming";

/**
 * He sent a message (typed, voice, from the chat or the queue prompt): like a
 * messaging app, the view goes to the newest message, and what the daemon
 * refused before in that conversation goes (the send retried or replaced it).
 */
export function noteOwnerSend(state: RenderState, convId: string | null): void {
  markScrollIntent(state);
  state.scrollOffset = 0;
  if (convId) clearFailedSends(state, convId);
}

export function trackDirectSend(state: RenderState, convId: string, message: UserMessage, directSendId?: string, fromChat = chatViewActive(state)): void {
  const startedAt = message.metadata?.startedAt;
  if (typeof startedAt !== "number") return;
  state.unconfirmedSends = state.unconfirmedSends.filter(send => send.message !== message);
  if (directSendId && message.metadata) message.metadata.directSendId = directSendId;
  state.unconfirmedSends.push({ convId, startedAt, message, sentAt: Date.now(), ...(fromChat ? { fromChat: true } : {}) });
}

/** A send made while the link is down: shown at once, pending, and sent once it is back. */
export function holdOfflineSend(state: RenderState, convId: string, message: UserMessage, now = Date.now(), fromChat = chatViewActive(state)): void {
  const startedAt = message.metadata?.startedAt;
  if (typeof startedAt !== "number") return;
  state.unconfirmedSends = state.unconfirmedSends.filter(send => send.message !== message);
  state.unconfirmedSends.push({ convId, startedAt, message, sentAt: now, offline: true, ...(fromChat ? { fromChat: true } : {}) });
}

/** Whether `message` is a send still waiting for the link (shown pending, no Working row yet). */
export function isOfflineSend(state: Pick<RenderState, "unconfirmedSends">, message: object): boolean {
  // Partial test states may have no send record at all.
  return (state.unconfirmedSends ?? []).some(send => send.offline === true && send.message === message);
}

/** A notice or unsent bubble without an entry or user ordinal in stored history. */
export function isClientOnlyHistoryRow(state: RenderState, message: Message): boolean {
  if (message.role !== "user") return isLocalOnlyMessage(message);
  return state.keptDrafts.has(message) || isPendingAuthEcho(state, message) || isOfflineSend(state, message)
    || !!state.voiceMessage && samePendingVoiceEcho(message, state.voiceMessage.message);
}

export type ReviewedPrompt = NonNullable<UnwindConversationCommand["expectedLastUser"]>;

export function reviewedPrompt(message: UserMessage, index: number): ReviewedPrompt {
  return { index, startedAt: message.metadata?.startedAt, messageId: message.metadata?.messageId,
    fingerprint: message.unwindFingerprint };
}

/** Identify the prompt behind an immediate command. Only stored rows have user ordinals. */
export function reviewedLastUser(state: RenderState): ReviewedPrompt | undefined {
  let index = state.historyStartUserIndex - 1;
  let last: UserMessage | undefined;
  for (const message of state.messages) {
    if (message.role !== "user" || isClientOnlyHistoryRow(state, message)) continue;
    if (state.unconfirmedSends.some(send => send.message === message)) return;
    index++;
    last = message;
  }
  return last && reviewedPrompt(last, index);
}

/**
 * The link is back: send what was held, each starting now. Its bubble keeps
 * its place; the open conversation's newest gets its Working row.
 */
export function flushOfflineSends(
  state: RenderState,
  sendMessage: (convId: string, text: string, startedAt: number, images?: ImageAttachment[], replyTo?: string) => string | void,
  now = Date.now(),
): number {
  const held = state.unconfirmedSends.filter(send => send.offline === true);
  const used = new Set(state.unconfirmedSends.filter(send => !send.offline).map(send => send.startedAt));
  let next = now;
  for (const send of held) {
    while (used.has(next)) next++;
    const startedAt = next++;
    send.startedAt = startedAt;
    send.sentAt = now;
    delete send.offline;
    // A new metadata object: the cached rows of the bubble are drawn again, without the pending mark.
    send.message.metadata = { ...(send.message.metadata ?? { model: state.model, tokens: 0 }), startedAt, endedAt: startedAt };
    if (send.convId === state.convId && !state.pendingAI) {
      state.pendingAI = createPendingAI(startedAt, send.message.metadata.model ?? state.model);
    }
    const id = sendMessage(send.convId, send.message.text, startedAt, send.message.images, send.message.metadata?.replyTo?.id);
    if (id) send.message.metadata.directSendId = id;
  }
  return held.length;
}

/** The daemon acked the send `reqId` named. */
export function confirmDirectSendRequest(state: RenderState, convId: string | undefined, reqId: string | undefined): void {
  const startedAt = turnRequestStartedAt(reqId);
  if (convId && startedAt !== null) {
    confirmDirectSend(state, convId, startedAt, turnRequestDirectSendId(reqId));
  }
}

/** A peer's echo at the same time is not an answer to our send. */
export function confirmDirectSend(state: RenderState, convId: string, startedAt: number | undefined, directSendId?: string, echo?: UserMessageEvent): void {
  if (typeof startedAt !== "number" || state.unconfirmedSends.length === 0) return;
  state.unconfirmedSends = state.unconfirmedSends.filter(send =>
    send.offline || send.convId !== convId || send.startedAt !== startedAt || send.message.metadata?.directSendId !== directSendId
    || (!!echo && !admitsPrompt(send.message, directSendId, echo)));
}

/**
 * Another user turn (a notification, a queued message) reached the transcript
 * before the daemon answered this send. The daemon admits this send after it
 * or not at all, so its bubble stays last.
 */
export function keepUnconfirmedSendsLast(state: RenderState, convId: string): void {
  for (const send of state.unconfirmedSends) {
    if (send.convId !== convId) continue;
    const index = state.messages.indexOf(send.message);
    if (index === -1 || index === state.messages.length - 1) continue;
    state.messages.splice(index, 1);
    state.messages.push(send.message);
  }
}

/**
 * The client sent these again after reconnecting: their wait for a verdict
 * starts over, so a snapshot loaded now does not outlive them.
 */
export function noteResentDirectSends(state: RenderState, commands: readonly Command[], now = Date.now()): void {
  for (const command of commands) {
    if (command.type !== "send_message") continue;
    const send = state.unconfirmedSends.find(candidate => !candidate.offline && candidate.convId === command.convId
      && candidate.startedAt === command.startedAt && candidate.message.metadata?.directSendId === command.directSendId);
    if (send) send.sentAt = now;
  }
}

/**
 * The TUI is switching to another daemon, and the client drops what it never
 * got an answer for. Keep these with their original chat for manual recall.
 */
export function keepUnconfirmedSends(state: RenderState): number {
  const sends = state.unconfirmedSends;
  state.unconfirmedSends = [];
  for (const send of sends) {
    const index = state.messages.indexOf(send.message);
    if (index !== -1) state.messages.splice(index, 1);
    if (state.pendingAI?.metadata?.startedAt === send.startedAt && state.pendingAI.blocks.length === 0) clearPendingAI(state);
    state.routeDrafts.set(send.message, state.sidebar.optimisticConversations.has(send.convId) ? null : send.convId);
  }
  return sends.length;
}

function restoreToPrompt(state: RenderState, message: UserMessage): void {
  const { text, images } = message;
  state.inputBuffer = state.inputBuffer ? `${state.inputBuffer}\n${text}` : text;
  state.cursorPos = state.inputBuffer.length;
  if (images?.length) state.pendingImages.push(...images);
}

/**
 * A prompt sent as a refresh was in flight may also appear in its retained
 * prefix. Remove only copies across that boundary. Rows inside a canonical
 * window are authoritative even on older daemons without message ids.
 */
export function removeRepeatedPrompts(state: RenderState, prefix: Message[], incoming: Message[], firstIncomingUser?: number): Message[] {
  const users = new Map<string | number, UserMessage[]>();
  for (const row of incoming) {
    if (row.role !== "user" || !row.metadata) continue;
    const key = row.metadata.queueEntryId ?? row.metadata.startedAt;
    const sameClock = users.get(key);
    if (sameClock) sameClock.push(row);
    else users.set(key, [row]);
  }
  if (!users.size) return prefix;
  let index = state.historyStartUserIndex;
  return prefix.filter(row => {
    if (row.role !== "user" || isClientOnlyHistoryRow(state, row)) return true;
    const earlier = firstIncomingUser !== undefined && index < firstIncomingUser;
    index++;
    const meta = row.metadata;
    if (!meta) return true;
    const candidates = users.get(meta.queueEntryId ?? meta.startedAt);
    if (!candidates) return true;
    // A clock and identical text can repeat at different user indices.
    // Only an exact receipt or an optimistic echo can cross that boundary.
    const allowLegacyMatch = !earlier || state.unconfirmedSends.some(send => send.message === row);
    return !candidates.some(other => sameHistoryPrompt(row, other, allowLegacyMatch));
  });
}

/**
 * A canonical snapshot just replaced the open conversation's messages. Sends
 * it already contains are confirmed; the rest are put back at the tail, with
 * the pending response of the newest one when no turn is live.
 */
export function restoreUnconfirmedSends(
  state: RenderState,
  convId: string,
  now = Date.now(),
  daemon?: Pick<DaemonActions, "hasUnresolvedSend">,
): boolean {
  if (state.unconfirmedSends.length === 0) return false;
  const waiting = state.unconfirmedSends.filter(send => !send.offline && send.convId === convId);
  const starts = new Set(waiting.map(send => send.startedAt));
  const optimistic = new Set(waiting.map(send => send.message));
  const confirmed = new Set<UnconfirmedSend>();
  for (const message of state.messages) {
    if (message.role !== "user" || !message.metadata || !starts.has(message.metadata.startedAt)
        || message.metadata.automation || message.metadata.queueEntryId || optimistic.has(message) || isClientOnlyHistoryRow(state, message)) continue;
    for (const send of waiting) {
      if (sameHistoryPrompt(send.message, message)) confirmed.add(send);
    }
  }
  let restored: UnconfirmedSend | null = null;
  state.unconfirmedSends = state.unconfirmedSends.filter((send) => {
    // A slow admission can still be refused or replayed. Keep its text for
    // that answer even if this snapshot belongs to a different conversation.
    if (!send.offline && now - send.sentAt >= UNCONFIRMED_SEND_TTL_MS
        && !daemon?.hasUnresolvedSend?.(send.convId, send.startedAt)) return false;
    if (send.convId !== convId) return true;
    if (confirmed.has(send)) return false;
    if (!state.messages.includes(send.message)) state.messages.push(send.message);
    if (send.offline !== true) restored = send;
    return true;
  });
  const newest = restored as UnconfirmedSend | null;
  if (newest && !state.pendingAI) {
    state.pendingAI = createPendingAI(newest.startedAt, newest.message.metadata?.model ?? state.model);
  }
  return newest !== null;
}

/**
 * The daemon rejected a direct send. Its echo and the pending response it
 * created are withdrawn; returns the send, or null when `reqId` names none.
 */
export function takeRejectedDirectSend(state: RenderState, reqId: string | undefined, convId?: string): UnconfirmedSend | null {
  const startedAt = turnRequestStartedAt(reqId);
  if (startedAt === null) return null;
  const directSendId = turnRequestDirectSendId(reqId);
  const send = state.unconfirmedSends.find(candidate => !candidate.offline && (!convId || candidate.convId === convId)
    && candidate.startedAt === startedAt && candidate.message.metadata?.directSendId === directSendId);
  if (!send) return null;
  state.unconfirmedSends = state.unconfirmedSends.filter(candidate => candidate !== send);
  const index = state.messages.indexOf(send.message);
  if (index !== -1) state.messages.splice(index, 1);
  // A turn the daemon started meanwhile may have taken over pendingAI.
  if (send.convId === state.convId && state.pendingAI?.metadata?.startedAt === startedAt
      && !state.pendingAI.metadata.streamTurnId && state.pendingAI.blocks.length === 0
      && !state.unconfirmedSends.some(other => other.convId === send.convId && other.startedAt === startedAt && !other.offline)) {
    clearPendingAI(state);
  }
  return send;
}

export interface QueueRejectedSendActions {
  queueMessage?(convId: string, text: string, timing: "message-end", images: ImageAttachment[] | undefined, options: { queueId: string; replyTo?: string; voiceClips?: VoiceClip[] }): void;
}

/**
 * Settle a rejected direct send: queue it behind the turn that won the race,
 * or return it to the prompt. Returns what happened, or null if `reqId` named
 * no tracked send.
 */
export function settleRejectedDirectSend(
  state: RenderState,
  daemon: QueueRejectedSendActions,
  reqId: string | undefined,
  message: string,
  convId?: string,
  voiceClips?: VoiceClip[],
): "queued" | "restored" | "kept" | "chat" | null {
  const send = takeRejectedDirectSend(state, reqId, convId);
  if (!send) return null;
  const { text, images } = send.message;
  if (message === ALREADY_STREAMING && daemon.queueMessage) {
    const queueId = randomUUID();
    const replyQuote = send.message.metadata?.replyTo;
    const replyTo = replyQuote?.id;
    state.queuedMessages.push({ id: queueId, optimistic: true, convId: send.convId, text, timing: "message-end", images, source: "daemon",
      createdAt: Date.now(), ...(send.fromChat ? { fromChat: true } : {}), ...(replyTo ? { replyTo, replyQuote } : {}) });
    daemon.queueMessage(send.convId, text, "message-end", images, { queueId, ...(replyTo ? { replyTo } : {}), ...(voiceClips ? { voiceClips } : {}) });
    return "queued";
  }
  keepVoiceDraft(send.message, voiceClips);
  // Combining two replies can change the recipient. Combining voice drafts
  // can detach a recording from its words. Preserve either draft separately.
  const separate = send.convId === state.convId && (state.replyTarget?.convId === send.convId
    || ((voiceClips || send.message.metadata?.replyTo) && (state.inputBuffer || state.pendingImages.length || state.queuePrompt))
    || state.voicePrompt || state.voicePromptJobs.length > 0 || state.voiceDraft?.spans.length);
  if (separate) state.keptDrafts.set(send.message, send.convId);
  else if (!restoreRefusedPrompt(state, send, message)) return "chat";
  if (!chatViewActive(state)) return separate ? "kept" : "restored";
  // The chat keeps his bubble where he sent it, marked, as for a send while a turn runs.
  recordFailedSend(state, { convId: send.convId, text: send.message.text, images, reason: message, at: send.startedAt });
  return "chat";
}

// ── Refused sends in the chat ─────────────────────────────────────

/** A local history entry: his message the daemon refused, shown where he sent it. */
export const FAILED_SEND_KIND = "failed_send";

/**
 * His message the daemon refused, in the chat view (docs/owner-chat.md): a
 * client-only entry in the history at the time he sent it, so the reply that
 * lands later and his next messages come after it, as in a messaging app. A
 * history snapshot (which never has it) gets it back at the same place.
 */
export interface FailedSend {
  convId: string;
  /** When he sent it. */
  at: number;
  reason: string;
  images?: ImageAttachment[];
  /** The entry in the history. */
  message: SystemMessage;
  /** If refused offscreen, return the send once to its own empty prompt. */
  restore?: UserMessage;
}

export function failedSendFor(state: Pick<RenderState, "failedSends">, message: Message): FailedSend | undefined {
  if (message.role !== "system" || message.metadata?.kind !== FAILED_SEND_KIND) return undefined;
  return (state.failedSends ?? []).find(failed => failed.message === message);
}

/** When a history entry happened, for placing a refused send among them; null when it doesn't say. */
function happenedAt(message: Message): number | null {
  const metadata = message.metadata;
  if (!metadata) return null;
  // A reply lands when it ends; one still running ends after anything sent now.
  if (message.role === "assistant") return metadata.endedAt ?? Number.POSITIVE_INFINITY;
  return metadata.startedAt;
}

function insertFailedSend(state: RenderState, failed: FailedSend): void {
  let index = state.messages.length;
  while (index > 0) {
    const previous = state.messages[index - 1]!;
    if (previous.role === "system_instructions") break;
    const at = happenedAt(previous);
    if (at !== null && at <= failed.at) break;
    index--;
  }
  state.messages.splice(index, 0, failed.message);
}

export function recordFailedSend(
  state: RenderState,
  send: { convId: string; text: string; images?: ImageAttachment[]; reason: string; at: number; restore?: UserMessage },
): FailedSend {
  const failed: FailedSend = {
    convId: send.convId,
    at: send.at,
    reason: send.reason || "refused",
    ...(send.images?.length ? { images: send.images } : {}),
    message: {
      role: "system",
      text: send.text,
      metadata: { kind: FAILED_SEND_KIND, startedAt: send.at, endedAt: send.at, model: "", tokens: 0 },
      localOnly: true,
    },
  };
  if (send.convId === state.convId) insertFailedSend(state, failed);
  else if (send.restore) {
    // A new send retires the failed bubble, but must not discard a draft
    // that never made it back to its own prompt.
    failed.restore = send.restore;
    state.keptDrafts.set(send.restore, send.convId);
  }
  state.failedSends = [...state.failedSends, failed];
  return failed;
}

/** Never append a background refusal to what the owner is typing elsewhere. */
export function restoreRefusedPrompt(state: RenderState, send: Pick<UnconfirmedSend, "convId" | "startedAt" | "message">, reason: string): boolean {
  if (send.convId !== state.convId) {
    const { text, images } = send.message;
    recordFailedSend(state, { convId: send.convId, text, images, at: send.startedAt, reason, restore: send.message });
    return false;
  }
  const quote = send.message.metadata?.replyTo;
  if (!state.inputBuffer && !state.pendingImages.length && quote && state.replyTarget?.convId !== send.convId) {
    state.replyTarget = { convId: send.convId, quote };
  }
  restoreToPrompt(state, send.message);
  restoreVoiceDraft(state, send.message);
  return true;
}

/** A snapshot replaced the history: the refused sends of this conversation go back where they were. */
export function restoreFailedSends(state: RenderState, convId: string): void {
  for (const failed of state.failedSends) {
    if (failed.convId !== convId) continue;
    if (!state.messages.includes(failed.message)) insertFailedSend(state, failed);
    if (failed.restore && state.convId === convId && !state.inputBuffer && !state.pendingImages.length
        && state.replyTarget?.convId !== convId && !state.queuePrompt && !state.voicePrompt && !state.voicePromptJobs.length) {
      // Manual recall consumes the same entry even if the bubble remains.
      if (state.keptDrafts.delete(failed.restore)) {
        restoreRefusedPrompt(state, { convId, startedAt: failed.at, message: failed.restore }, failed.reason);
      }
      delete failed.restore;
    }
  }
}

export function clearFailedSends(state: RenderState, convId: string): void {
  if (!state.failedSends.some(failed => failed.convId === convId)) return;
  const cleared = new Set(state.failedSends.filter(failed => failed.convId === convId).map(failed => failed.message));
  state.failedSends = state.failedSends.filter(failed => failed.convId !== convId);
  state.messages = state.messages.filter(message => !cleared.has(message as SystemMessage));
}
