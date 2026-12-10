import { isFastMode } from "@exocortex/shared/messages";
import { queuedInputEndsChronoSleep } from "@exocortex/shared/chrono";
/**
 * Message queue prompt — modal overlay for queuing messages during streaming.
 *
 * When the user submits a message while the AI is still streaming,
 * a modal appears letting them choose when to deliver it. The first option is
 * selected when it opens, so Enter alone takes it:
 * - "steer now" (first): the daemon interrupts the response being generated (keeping
 *   what was already streamed), backgrounds a running shell command, and
 *   injects the message into the same turn (QueueTiming "next-turn")
 * - "next turn" (first), instead of "steer now" for Claude Code, which takes
 *   the message into the same turn at its next tool boundary
 * - "message end" (second): sent after the current stream ends
 *
 * k/h/up/left pick the top option, j/l/down/right the bottom one, Tab toggles.
 * Enter confirms, Escape cancels.
 *
 * The actual persistent queue and scheduler live in the daemon. The TUI sends
 * queue commands and keeps only optimistic shadows for immediate display.
 */

import type { KeyEvent } from "./input";
import { randomUUID } from "node:crypto";
import type { ImageAttachment, MessageQuote, ProviderId } from "./messages";
import { takeReplyTarget } from "./chatreply";
import type { RenderState, QueueTiming, QueueWaitTarget, QueuedMessage } from "./state";
import type { QueuedCommandInvocation } from "./protocol";
import { expandMacros } from "./macros";
import { isStreaming } from "./state";
import { conversationById } from "./sidebar/state";
import { clearPrompt } from "./promptstate";
import { queueIdFromRequestId, unqueueIdFromRequestId } from "./request-ids";
import { noteOwnerSend, recordFailedSend } from "./sendecho";

export const GLOBAL_IDLE_QUEUE_LABEL = "queued: global idle";

export function isGlobalIdleQueuedMessage(message: QueuedMessage): boolean {
  return message.source === "global-idle";
}

export function isNewConversationQueuedMessage(message: QueuedMessage): boolean {
  return isGlobalIdleQueuedMessage(message) && message.target === "new-conversation";
}

export type GlobalIdleQueueOptions = Pick<QueuedMessage, "id" | "command" | "target" | "provider" | "model" | "effort" | "fastMode" | "folderId" | "waitTarget">;

export function queueWaitTargetOf(message: QueuedMessage): QueueWaitTarget {
  return message.waitTarget ?? { type: "global" };
}

/** Wall-clock send time: `14:05`, or `Oct 10 14:05` when it is not today. */
export function formatQueueDueTime(dueAt: number, now = Date.now(), withSeconds = false): string {
  const due = new Date(dueAt);
  const time = due.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", ...(withSeconds ? { second: "2-digit" } : {}) });
  if (due.toDateString() === new Date(now).toDateString()) return time;
  return `${due.toLocaleDateString("en-US", { month: "short", day: "numeric" })} ${time}`;
}

/** Whether a person's next-turn message steers the provider's active turn at once, rather than at its next tool boundary (Claude Code). */
export function steersInstantly(provider: ProviderId | undefined): boolean {
  return provider !== "anthropic";
}

export function queueTimingLabel(message: QueuedMessage, now = Date.now(), provider?: ProviderId): string {
  if (isGlobalIdleQueuedMessage(message)) {
    const waitTarget = queueWaitTargetOf(message);
    if (waitTarget.type === "delay") {
      // Short delays show seconds so `/queue 30s` reads as more than "this minute".
      const dueAt = (message.createdAt ?? now) + waitTarget.delayMs;
      return `queued: at ${formatQueueDueTime(dueAt, now, waitTarget.delayMs < 3_600_000)}`;
    }
    if (waitTarget.type === "conversation") return `queued: after ${waitTarget.label}`;
    if (waitTarget.type === "folder") return `queued: after folder ${waitTarget.label}`;
    return GLOBAL_IDLE_QUEUE_LABEL;
  }
  if (message.timing !== "next-turn") return "queued: message end";
  // Automated next-turn entries wait for a tool boundary; only a person's
  // next-turn message steers the active turn immediately.
  return message.automation || !steersInstantly(provider) ? "queued: next turn" : "queued: steer";
}

/**
 * Note the queued entries the daemon delivers at once because their turn is
 * blocked in a Chrono sleep or wait: they show as sent, not queued. Kept until
 * the entry leaves the queue, as the sleep ends just before its echo arrives.
 */
export function noteImmediateQueuedDeliveries(state: RenderState): void {
  const present = new Set<string>();
  for (const message of state.queuedMessages) {
    if (!message.id || isGlobalIdleQueuedMessage(message)) continue;
    present.add(message.id);
    const conversation = conversationById(state.sidebar, message.convId);
    if (conversation && queuedInputEndsChronoSleep(conversation, message)) state.deliveringQueueIds.add(message.id);
  }
  for (const id of state.deliveringQueueIds) if (!present.has(id)) state.deliveringQueueIds.delete(id);
}

export function isDeliveringQueuedMessage(state: Pick<RenderState, "deliveringQueueIds">, message: QueuedMessage): boolean {
  return !!message.id && state.deliveringQueueIds.has(message.id);
}

function queueDisplayBucket(message: QueuedMessage): number {
  if (!isGlobalIdleQueuedMessage(message)) {
    return message.timing === "next-turn" ? 0 : 1;
  }
  return queueWaitTargetOf(message).type === "global" ? 3 : 2;
}

/**
 * Group queued messages by when they can run while retaining FIFO order inside
 * each group: next turn, message end, specific idle target, then global idle.
 * This is deliberately display-only; the daemon's canonical queue stays in
 * insertion order for scheduling and persistence.
 */
export function queuedMessagesInDisplayOrder(messages: readonly QueuedMessage[]): QueuedMessage[] {
  const buckets: QueuedMessage[][] = [[], [], [], []];
  for (const message of messages) buckets[queueDisplayBucket(message)].push(message);
  return buckets.flat();
}

export function enqueueGlobalIdleMessage(
  state: RenderState,
  convId: string,
  text: string,
  images?: ImageAttachment[],
  options: GlobalIdleQueueOptions = {},
): QueuedMessage {
  const queued: QueuedMessage = {
    id: options.id ?? randomUUID(),
    optimistic: true,
    convId,
    text,
    ...(options.command ? { command: { ...options.command } } : {}),
    timing: "message-end",
    source: "global-idle",
    createdAt: Date.now(),
    ...(options.target ? { target: options.target } : {}),
    ...(options.provider ? { provider: options.provider } : {}),
    ...(options.model ? { model: options.model } : {}),
    ...(options.effort ? { effort: options.effort } : {}),
    ...(isFastMode(options.fastMode) ? { fastMode: options.fastMode } : {}),
    ...("folderId" in options ? { folderId: options.folderId ?? null } : {}),
    ...(options.waitTarget && options.waitTarget.type !== "global" ? { waitTarget: options.waitTarget } : {}),
    ...(images?.length ? { images } : {}),
  };
  state.queuedMessages.push(queued);
  return queued;
}

export interface QueuedCommandActions {
  queueMessage(
    convId: string,
    text: string,
    timing: "message-end",
    images: undefined,
    options: {
      queueId: string;
      command: QueuedCommandInvocation;
      source: "global-idle";
      target: "conversation";
      waitTarget: QueueWaitTarget;
    },
  ): void;
}

/** Durably queue any registered command invocation until its idle dependency is ready. */
export function enqueueQueuedCommand(
  state: RenderState,
  daemon: QueuedCommandActions,
  invocation: QueuedCommandInvocation & { text: string },
  waitTarget: QueueWaitTarget,
): boolean {
  if (!state.convId) return false;

  const convId = state.convId;
  const command = { name: invocation.name };
  const queued = enqueueGlobalIdleMessage(state, convId, invocation.text, undefined, {
    command,
    target: "conversation",
    waitTarget,
  });
  daemon.queueMessage(convId, queued.text, "message-end", undefined, {
    queueId: queued.id!,
    command,
    source: "global-idle",
    target: "conversation",
    waitTarget,
  });
  clearPrompt(state);
  state.scrollOffset = 0;
  return true;
}

/**
 * Settle a queue mutation the daemon rejected. A failed enqueue drops its
 * optimistic row (it would otherwise wait forever for a canonical copy); a
 * failed unqueue lifts the removal tombstone so the next snapshot shows the
 * entry again. Returns whether an optimistic row was removed.
 */
export function settleRejectedQueueRequest(state: RenderState, reqId: string | undefined, reason = ""): boolean | "chat" {
  const unqueueId = unqueueIdFromRequestId(reqId);
  if (unqueueId) state.pendingQueueRemovalIds.delete(unqueueId);
  const queueId = queueIdFromRequestId(reqId);
  if (!queueId) return false;
  const rejected = state.queuedMessages.find(message => message.optimistic && message.id === queueId);
  if (!rejected) return false;
  state.queuedMessages = state.queuedMessages.filter(message => message !== rejected);
  if (!rejected.fromChat) return true;
  // Shown as delivered in the chat: its bubble stays where he sent it, marked, and the text returns to an empty prompt.
  if (state.convId === rejected.convId && state.inputBuffer.trim() === "") {
    state.inputBuffer = rejected.text;
    state.cursorPos = rejected.text.length;
  }
  recordFailedSend(state, { convId: rejected.convId, text: rejected.text, images: rejected.images, reason, at: rejected.createdAt ?? Date.now() });
  return "chat";
}

/**
 * How the chat view sends while a turn runs (docs/owner-chat.md): as in a
 * messaging app, at once and without a choice. "next-turn" (the queue's
 * "next turn"): his message steers into the running turn at its next
 * boundary, and that turn's end becomes his reply. Flip to "message-end" to
 * wait for the turn to end and start the next one instead. (A turn asleep in
 * a long Chrono call is woken either way.) Ctrl+O's view still asks.
 */
export const CHAT_SEND_TIMING: QueueTiming = "next-turn";

export function removeQueuedMessageByReference(state: RenderState, message: QueuedMessage): boolean {
  const idx = state.queuedMessages.indexOf(message);
  if (idx === -1) return false;
  state.queuedMessages.splice(idx, 1);
  return true;
}

export function removeNewConversationQueuedMessage(state: RenderState, convId: string): boolean {
  const idx = state.queuedMessages.findIndex(qm => isNewConversationQueuedMessage(qm) && qm.convId === convId);
  if (idx === -1) return false;
  state.queuedMessages.splice(idx, 1);
  return true;
}

/**
 * Open the queue prompt for the current prompt buffer.
 *
 * The text is intentionally stored unexpanded so canceling the modal restores
 * exactly what the user typed. Macros are expanded only on confirm, when the
 * message is actually sent or queued.
 *
 * Images are copied into the queue prompt so they travel with the queued
 * message, but they remain in state.pendingImages until the user actually
 * confirms queueing/sending. That keeps the promptline image indicator visible
 * while the modal is open.
 */
export function openQueuePrompt(state: RenderState, text: string): void {
  state.queuePrompt = {
    text,
    selection: "next-turn",
    images: state.pendingImages.length > 0 ? [...state.pendingImages] : undefined,
  };
}

// ── Key handling ───────────────────────────────────────────────────

export interface QueueKeyResult {
  type: "handled" | "confirm" | "cancel";
}

/**
 * Handle a key event while the queue prompt overlay is active.
 * Returns "confirm" when the user picks a timing, "cancel" on Escape.
 */
export function handleQueuePromptKey(key: KeyEvent, state: RenderState): QueueKeyResult {
  const qp = state.queuePrompt!;

  switch (key.type) {
    case "char":
      if (key.char === "h" || key.char === "k") {
        qp.selection = "next-turn";
      } else if (key.char === "l" || key.char === "j") {
        qp.selection = "message-end";
      }
      return { type: "handled" };
    case "left":
    case "up":
      qp.selection = "next-turn";
      return { type: "handled" };
    case "right":
    case "down":
      qp.selection = "message-end";
      return { type: "handled" };
    case "tab":
      qp.selection = qp.selection === "message-end" ? "next-turn" : "message-end";
      return { type: "handled" };
    case "enter":
      return { type: "confirm" };
    case "escape":
      return { type: "cancel" };
    default:
      return { type: "handled" };
  }
}

// ── Confirm / cancel ───────────────────────────────────────────────

export type ConfirmResult =
  | { action: "send_direct"; text: string; images?: ImageAttachment[]; replyTo?: MessageQuote }
  | { action: "queue"; queueId: string; convId: string; text: string; timing: QueueTiming; images?: ImageAttachment[]; replyTo?: string }
  | { action: "cancel" };

/**
 * Confirm the queued message. Returns what the caller should do:
 * - send_direct: streaming finished, send immediately
 * - queue: send queue_message to daemon + add local shadow
 * - cancel: no conversation, can't queue
 */
export function confirmQueueMessage(state: RenderState): ConfirmResult {
  const qp = state.queuePrompt!;
  const timing = qp.selection;
  const convId = state.convId;

  // If streaming already finished while the overlay was showing, send directly.
  // This is a real send path, so expand macros here rather than when the modal
  // opens (so cancel can still restore the raw prompt text).
  if (!isStreaming(state) && convId) {
    const text = expandMacros(qp.text);
    const images = qp.images;
    if (images?.length) state.pendingImages = [];
    state.queuePrompt = null;
    state.inputBuffer = "";
    state.cursorPos = 0;
    const replyTo = takeReplyTarget(state);
    return { action: "send_direct", text, images, ...(replyTo ? { replyTo } : {}) };
  }

  if (!convId) {
    // No conversation — can't queue. Restore the raw text to prompt.
    state.inputBuffer = qp.text;
    state.cursorPos = qp.text.length;
    state.queuePrompt = null;
    return { action: "cancel" };
  }

  // Queue the message — local shadow for display. Store the expanded text so
  // the shadow matches what the daemon will later echo back as a user message.
  const images = qp.images;
  const text = expandMacros(qp.text);
  const queueId = randomUUID();
  const replyTo = takeReplyTarget(state)?.id;
  const queued: QueuedMessage = {
    id: queueId, optimistic: true, convId, text, timing, images, source: "daemon", createdAt: Date.now(),
    ...(qp.fromChat ? { fromChat: true as const } : {}), ...(replyTo ? { replyTo } : {}),
  };
  if (images?.length) state.pendingImages = [];
  noteOwnerSend(state, convId);
  state.queuedMessages.push(queued);
  noteImmediateQueuedDeliveries(state);
  state.queuePrompt = null;
  state.inputBuffer = "";
  state.cursorPos = 0;
  return { action: "queue", queueId, convId, text, timing, images, ...(replyTo ? { replyTo } : {}) };
}

/**
 * Cancel the queue prompt — restore the text to the input buffer.
 *
 * Images stay in pendingImages while the modal is open, so there's nothing to
 * restore here.
 */
export function cancelQueuePrompt(state: RenderState): void {
  const qp = state.queuePrompt!;
  state.inputBuffer = qp.text;
  state.cursorPos = qp.text.length;
  state.queuePrompt = null;
}

// ── Drain (local shadow cleanup) ──────────────────────────────────

/**
 * Remove a single local shadow whose convId and text match.
 * Called when the daemon consumes a queued message (user_message event)
 * or when the user manually unqueues one (edit_message_confirm).
 */
export function removeLocalQueueEntry(state: RenderState, convId: string, text: string, queueId?: string): void {
  const idx = state.queuedMessages.findIndex(
    qm => queueId ? qm.id === queueId : (!isGlobalIdleQueuedMessage(qm) && qm.convId === convId && qm.text === text),
  );
  if (idx !== -1) state.queuedMessages.splice(idx, 1);
}

/** Optimistically remove every queued shadow for a deleted conversation. */
export function clearAllQueuedMessagesForConversation(state: RenderState, convId: string): void {
  state.queuedMessages = state.queuedMessages.filter(qm => qm.convId !== convId);
}
