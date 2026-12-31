/**
 * Edit message modal — lets the user pick a previous user message to re-edit.
 *
 * Ctrl+W opens a modal listing all user messages in the current conversation
 * plus any queued messages. j/k navigate, Enter selects, Escape cancels.
 *
 * For sent messages: the conversation is unwound (abort if streaming, then
 * truncate history) and the text is placed in the prompt for re-editing.
 * For queued messages: simply unqueued and placed in the prompt.
 */

import { isPendingAuthEcho, recallWaitingMessage } from "./pendingauth";
import { isClientOnlyHistoryRow, isOfflineSend, reviewedPrompt } from "./sendecho";
import { samePendingVoiceEcho } from "./pendingvoice";
import { restoreVoiceDraft } from "./voicedraft";
import { waitingQuote } from "./chatreply";
import type { KeyEvent } from "./input";
import { voiceText, voiceIds, isQueuedObligation, type UserMessage } from "./messages";
import { queueContentHash } from "@exocortex/shared/history-delta";
import type { Event, UnwindConversationCommand } from "./protocol";
import type { RenderState, EditMessageItem, QueuedMessage } from "./state";
import {
  EDIT_INDEX_QUEUED,
  clearPendingAI,
  clearStreamingTailMessages,
  focusPrompt,
  pushSystemMessage,
} from "./state";
import { computeEditMessageOverlayLayout, type EditMessageOverlayLayout } from "./editmessage-layout";
import { isNewConversationQueuedMessage, queuedMessagesInDisplayOrder } from "./queue";
import { commitInsertSession, markInsertEntry, pushUndo } from "./undo";

// ── Open modal ────────────────────────────────────────────────────

/** Open the edit message modal. No-op if there are no user/queued messages. */
export function openEditMessageModal(state: RenderState): void {
  const items: EditMessageItem[] = [];
  const includedMessages = new Set<object>();
  const submittedVoiceMessage = state.voiceMessage?.message;

  // Collect sent user messages
  const prompts: UserMessage[] = [];
  let userIdx = state.historyStartUserIndex;
  for (const msg of state.messages) {
    if (msg.role === "user") {
      if (state.keptDrafts.has(msg)) continue;
      const absoluteUserIdx = userIdx;
      const waiting = isPendingAuthEcho(state, msg);
      const voice = !waiting && submittedVoiceMessage && samePendingVoiceEcho(msg, submittedVoiceMessage);
      if (!waiting && !voice && !isOfflineSend(state, msg)) {
        userIdx++;
        prompts.push(msg);
      }
      // Native/plaintext compaction is irreversible. The daemon exposes only
      // post-checkpoint user messages as rewindable and enforces the same rule.
      if (msg.contextCheckpoint?.editable === false) {
        continue;
      }
      // Compact older history intentionally omits image bytes. Do not offer an
      // edit action that would first unwind the canonical message and then put
      // an empty, non-resendable attachment into the prompt.
      if (msg.images?.some((image) => image.base64.length === 0)) {
        continue;
      }
      const itemMessage = voice ? submittedVoiceMessage : msg;
      if (includedMessages.has(itemMessage)) {
        continue;
      }
      items.push({
        userMessageIndex: waiting ? EDIT_INDEX_QUEUED : absoluteUserIdx,
        ...(waiting ? { waitingForSignIn: true as const } : {}),
        text: voiceText(itemMessage.text, state.voiceTranscript),
        isQueued: false,
        images: itemMessage.images,
        message: itemMessage,
        sourceMessage: msg,
      });
      includedMessages.add(itemMessage);
    }
  }

  // A submitted voice transcription is a local user-message echo until the
  // transcript resolves and the final text is sent to the daemon.  It may be
  // outside canonical history (for example before a new conversation exists, or
  // after a history refresh).  Keep it in Ctrl-W so selecting it can move the
  // still-running transcription job back to the prompt.
  const submittedVoiceShownAsQueue = !!submittedVoiceMessage && !!state.convId
    && state.queuedMessages.some(qm => !qm.id && qm.convId === state.convId && qm.text === submittedVoiceMessage.text);
  if (submittedVoiceMessage && !includedMessages.has(submittedVoiceMessage) && !submittedVoiceShownAsQueue) {
    items.push({
      userMessageIndex: userIdx,
      text: submittedVoiceMessage.text,
      isQueued: false,
      images: submittedVoiceMessage.images,
      message: submittedVoiceMessage,
    });
  }

  // Refused or unconfirmed. Recall only at the original destination,
  // without rewinding any real messages.
  for (const drafts of [state.keptDrafts, state.routeDrafts]) for (const [message, convId] of drafts) {
    if (convId !== state.convId) continue;
    items.push({ userMessageIndex: EDIT_INDEX_QUEUED, keptDraft: true, text: message.text,
      images: message.images, message, isQueued: false });
  }

  // Collect queued messages
  const queuedInInsertionOrder = state.convId
    ? state.queuedMessages.filter(qm => qm.convId === state.convId)
    : state.queuedMessages.filter(qm => isNewConversationQueuedMessage(qm) && qm.convId === state.pendingQueuedDraftConvId);
  const mostRecentQueuedMessage = queuedInInsertionOrder.at(-1);
  const queued = queuedMessagesInDisplayOrder(queuedInInsertionOrder);
  for (const qm of queued) {
    items.push({
      userMessageIndex: EDIT_INDEX_QUEUED,
      text: voiceText(qm.text, state.voiceTranscript),
      isQueued: true,
      images: qm.images,
      queuedMessage: qm,
    });
  }

  if (items.length === 0) return;

  const mostRecentQueuedIndex = mostRecentQueuedMessage
    ? items.findIndex(item => item.queuedMessage === mostRecentQueuedMessage)
    : -1;

  state.editMessagePrompt = {
    items,
    reviewedPrompts: { firstIndex: state.historyStartUserIndex, messages: prompts },
    selection: mostRecentQueuedIndex === -1 ? items.length - 1 : mostRecentQueuedIndex,
    scrollOffset: 0,
  };
}

// ── Key handling ──────────────────────────────────────────────────

export interface EditMessageKeyResult {
  type: "handled" | "confirm" | "cancel";
}

/** Handle a key event while the edit message modal is active. */
export function handleEditMessageKey(key: KeyEvent, state: RenderState): EditMessageKeyResult {
  const em = state.editMessagePrompt!;

  switch (key.type) {
    case "char":
      if (key.char === "k") {
        if (em.selection > 0) em.selection--;
      } else if (key.char === "j") {
        if (em.selection < em.items.length - 1) em.selection++;
      }
      return { type: "handled" };
    case "up":
      if (em.selection > 0) em.selection--;
      return { type: "handled" };
    case "down":
      if (em.selection < em.items.length - 1) em.selection++;
      return { type: "handled" };
    case "enter":
      return { type: "confirm" };
    case "escape":
      return { type: "cancel" };
    default:
      return { type: "handled" };
  }
}

function getEditMessageOverlayLayout(state: RenderState): EditMessageOverlayLayout | null {
  const em = state.editMessagePrompt;
  if (!em) return null;
  const chatW = state.cols - state.layout.chatCol + 1;
  return computeEditMessageOverlayLayout(
    em,
    chatW,
    state.layout.chatCol,
    state.layout.sepAbove,
    state.layout.messageAreaHeight,
  );
}

/**
 * Return the edit-message item under a mouse click, or null if the click was
 * outside the visible item rows.  Used to make Ctrl-W's modal clickable with
 * the same semantics as pressing Enter on the highlighted row.
 */
export function editMessageItemIndexAtMouse(
  state: RenderState,
  col: number,
  row: number,
): number | null {
  const layout = getEditMessageOverlayLayout(state);
  const em = state.editMessagePrompt;
  if (!layout || !em) return null;
  if (col < layout.boxLeft || col >= layout.boxLeft + layout.boxWidth) return null;
  const visibleIndex = row - layout.firstItemRow;
  if (visibleIndex < 0 || visibleIndex >= layout.maxVisible) return null;
  const itemIndex = layout.scrollStart + visibleIndex;
  return itemIndex >= 0 && itemIndex < em.items.length ? itemIndex : null;
}

// ── Confirm / cancel ──────────────────────────────────────────────

function userRowIndex(state: RenderState, userMessageIndex: number): number {
  let userIndex = state.historyStartUserIndex;
  return state.messages.findIndex(message => message.role === "user" && !isClientOnlyHistoryRow(state, message) && userIndex++ === userMessageIndex);
}

/** A refresh can replace a row without changing the selected prompt. */
function samePrompt(original: UserMessage, current: UserMessage): boolean {
  if (original === current) return true;
  const prior = original.metadata, next = current.metadata;
  // Paged fingerprints bind the content. Two distinct sends can have the same text.
  if (prior && next && (prior.startedAt !== next.startedAt
      || (prior.messageId && next.messageId && prior.messageId !== next.messageId)
      || (prior.directSendId && next.directSendId && prior.directSendId !== next.directSendId)
      || (prior.queueEntryId && next.queueEntryId && prior.queueEntryId !== next.queueEntryId))) return false;
  if (original.unwindFingerprint && current.unwindFingerprint) return original.unwindFingerprint === current.unwindFingerprint;
  if (!prior || !next || prior.startedAt !== next.startedAt) return false;
  if (prior.directSendId) return prior.directSendId === next.directSendId;
  if (prior.queueEntryId) return prior.queueEntryId === next.queueEntryId;
  return !!prior.messageId && prior.messageId === next.messageId;
}

type ReviewedTail = NonNullable<UnwindConversationCommand["expectedLastUser"]>;

/** A rewind removes every later prompt. Check all of them, allowing earlier pages to arrive. */
function reviewedTail(state: RenderState, em: NonNullable<RenderState["editMessagePrompt"]>, row: number, index: number): ReviewedTail | null {
  const reviewed = em.reviewedPrompts;
  if (!reviewed) return null;
  let last: UserMessage | undefined;
  for (let i = row; i < state.messages.length; i++) {
    const message = state.messages[i];
    if (message.role !== "user" || isClientOnlyHistoryRow(state, message)) continue;
    const prior = reviewed.messages[index++ - reviewed.firstIndex];
    if (!prior || !samePrompt(prior, message) || state.unconfirmedSends.some(send => send.message === message)) return null;
    last = message;
  }
  if (!last || index !== reviewed.firstIndex + reviewed.messages.length) return null;
  return reviewedPrompt(last, index - 1);
}

type ReviewedQueue = NonNullable<UnwindConversationCommand["expectedQueue"]>;

function sameQueueItem(item: EditMessageItem, current: QueuedMessage): boolean {
  const original = item.queuedMessage;
  const snapshot = original && voiceIds(original.text).length ? original.text : item.text;
  return !!original && original.timing === current.timing && snapshot === current.text && original.replyTo === current.replyTo
    && (item.images?.length ?? 0) === (current.images?.length ?? 0)
    && !current.images?.some((image, i) => !image.base64 || image.base64 !== item.images?.[i]?.base64
      || image.mediaType !== item.images?.[i]?.mediaType);
}

/** Queue changes in other chats and notices retained across a rewind do not affect this cut. */
function reviewedQueue(state: RenderState, items: EditMessageItem[]): ReviewedQueue | null {
  const seen = new Map<string, EditMessageItem>();
  for (const item of items) if (item.queuedMessage?.id) seen.set(item.queuedMessage.id, item);
  const expected: ReviewedQueue = [];
  for (const q of state.queuedMessages) {
    if (q.convId !== state.convId || !q.id || isQueuedObligation(q.automation)) continue;
    const item = seen.get(q.id);
    if (!item || !sameQueueItem(item, q)) return null;
    expected.push({ id: q.id, timing: q.timing, content: queueContentHash(q) });
  }
  return expected;
}

export type EditConfirmResult =
  | { action: "edit_sent"; text: string; userMessageIndex: number; expectedStartedAt?: number;
      targetFingerprint?: string; expectedLastUser: ReviewedTail; expectedQueue: ReviewedQueue }
  | { action: "edit_queued"; text: string; queuedMessage: NonNullable<EditMessageItem["queuedMessage"]> }
  | { action: "edit_waiting" }
  | { action: "stale_queue" }
  | { action: "stale_message" }
  | { action: "cancel" };

/**
 * Confirm the selected message for editing.
 * Places the text in the prompt and closes the modal.
 */
export function confirmEditMessage(state: RenderState): EditConfirmResult {
  const em = state.editMessagePrompt!;
  const item = em.items[em.selection];

  state.editMessagePrompt = null;

  if (!item || (!item.isQueued && item.userMessageIndex >= 0 && item.message?.contextCheckpoint?.editable === false)) {
    return { action: "cancel" };
  }

  const source = item.queuedMessage ?? item.message;
  const ids = source && voiceIds(source.text);
  if (source && ids?.length) {
    // A pending placeholder is never an editable copy of what was said.
    if (ids.some(id => !state.voiceTranscript?.(id))) {
      pushSystemMessage(state, "Audio is still transcribing. The message was left untouched.");
      return { action: "cancel" };
    }
    item.text = voiceText(source.text, state.voiceTranscript);
  }

  // Queue snapshots replace object identities even when only a different
  // chat changed. Resolve the current object before touching the draft.
  const selected = item.queuedMessage;
  const queued = item.isQueued && selected
    ? state.queuedMessages.find(q => selected.id ? q.id === selected.id : q === selected)
    : undefined;
  if (item.isQueued && (!queued || queued.convId !== (state.convId ?? state.pendingQueuedDraftConvId)
      || !sameQueueItem(item, queued))) {
    return { action: "stale_queue" };
  }

  // A peer prompt can take the slot of an optimistic send while Ctrl+W
  // stays open. Never cut at that slot on the strength of its clock alone.
  let target: UserMessage | undefined;
  let expectedLastUser: ReviewedTail | null = null;
  let expectedQueue: ReviewedQueue | null = null;
  if (item.keptDraft) {
    const drafts = item.message && state.routeDrafts.has(item.message) ? state.routeDrafts : state.keptDrafts;
    if (!item.message || drafts.get(item.message) !== state.convId || !drafts.delete(item.message)) return { action: "stale_message" };
    target = item.message;
    state.messages = state.messages.filter(row => row !== target);
  } else if (item.waitingForSignIn) {
    if (!item.sourceMessage || !recallWaitingMessage(state, item.sourceMessage)) return { action: "stale_message" };
    target = item.sourceMessage;
  } else if (!item.isQueued) {
    const at = userRowIndex(state, item.userMessageIndex);
    const row = state.messages[at];
    if (row?.role !== "user" || !item.sourceMessage || isClientOnlyHistoryRow(state, item.sourceMessage)
        || row.contextCheckpoint?.editable === false) return { action: "stale_message" };
    expectedLastUser = reviewedTail(state, em, at, item.userMessageIndex);
    if (!expectedLastUser) return { action: "stale_message" };
    expectedQueue = reviewedQueue(state, em.items);
    if (!expectedQueue) return { action: "stale_queue" };
    target = row;
  }

  const text = item.text;

  // Place text in prompt. The replaced draft stays one undo step away; commit
  // any open insert session first so undo walks back through both in order.
  commitInsertSession(state.undo, state.inputBuffer);
  if (state.inputBuffer !== text) pushUndo(state.undo, state.inputBuffer, state.cursorPos);
  state.inputBuffer = text;
  restoreVoiceDraft(state, target);
  state.cursorPos = text.length;
  focusPrompt(state);
  markInsertEntry(state.undo, state.inputBuffer, state.cursorPos);

  // A reply belongs to the selected message, just like its attachments.
  const quote = queued ? waitingQuote(state, queued) : target?.metadata?.replyTo;
  state.replyTarget = quote && state.convId ? { convId: state.convId, quote } : null;

  // Exactly the edited message's images are re-sent; the draft's don't carry over
  state.pendingImages = [...(queued?.images ?? item.images ?? [])];

  if (queued) {
    return { action: "edit_queued", text, queuedMessage: queued };
  }

  if (item.waitingForSignIn || item.keptDraft) return { action: "edit_waiting" };

  if (target?.contextCheckpoint) {
    state.contextTokens = target.contextCheckpoint.contextTokens;
  }

  const expectedStartedAt = item.message?.metadata?.startedAt;
  const targetFingerprint = target?.unwindFingerprint ?? item.sourceMessage?.unwindFingerprint;
  return {
    action: "edit_sent",
    text: item.text,
    userMessageIndex: item.userMessageIndex,
    expectedLastUser: expectedLastUser!,
    expectedQueue: expectedQueue!,
    ...(typeof expectedStartedAt === "number" ? { expectedStartedAt } : {}),
    ...(targetFingerprint ? { targetFingerprint } : {}),
  };
}

/**
 * Immediately project a sent-message unwind into the local transcript.
 *
 * The daemon remains authoritative and performs the durable mutation, but it
 * must first wait for an active stream (and its provider-session cleanup) to
 * stop. Keeping the known-doomed suffix visible during that wait makes Ctrl-W
 * feel delayed even though the key and modal were handled synchronously.
 */
export function applyOptimisticEditMessageUnwind(
  state: RenderState,
  userMessageIndex: number,
): boolean {
  const spliceAt = userRowIndex(state, userMessageIndex);
  if (spliceAt === -1) return false;

  const retainedHistoryEntries = state.messages
    .slice(0, spliceAt)
    .filter(message => message.role !== "system_instructions" && !isClientOnlyHistoryRow(state, message))
    .length;

  state.messages.splice(spliceAt);
  clearPendingAI(state);
  clearStreamingTailMessages(state);
  if (state.convId) delete state.lastStreamSeqByConv[state.convId];
  state.scrollOffset = 0;
  state.historyTotalEntries = state.historyStartIndex + retainedHistoryEntries;
  state.historyHasOlder = state.historyStartIndex > 0 || state.historyStartBlockIndex > 0;
  state.historyLoadingOlder = false;
  state.historyLoadingStartedAt = null;
  state.historyLoadingRequestId = null;
  return true;
}

/** Apply the daemon's targeted canonical unwind without replacing loaded history. */
export function applyConversationUnwound(
  state: RenderState,
  event: Extract<Event, { type: "conversation_unwound" }>,
): void {
  if (state.convId !== event.convId) return;
  if (event.status === "already_applied") return;

  const spliceAt = userRowIndex(state, event.userMessageIndex);
  if (spliceAt >= 0) {
    state.messages.splice(spliceAt);
  } else if (event.userMessageIndex < state.historyStartUserIndex
      || event.historyTotalEntries < state.historyStartIndex) {
    // This client had only a newer page loaded and the boundary precedes it.
    // Keep pinned instructions; older retained history remains pageable.
    state.messages = state.messages.filter((message) => message.role === "system_instructions");
    state.historyStartIndex = event.historyTotalEntries;
    state.historyStartBlockIndex = 0;
    state.historyStartUserIndex = event.userMessageIndex;
  }

  clearPendingAI(state);
  clearStreamingTailMessages(state);
  delete state.lastStreamSeqByConv[event.convId];
  state.contextTokens = event.contextTokens;
  state.historyTotalEntries = event.historyTotalEntries;
  // The cut can leave a short page, or no loaded rows at all. Recheck
  // pagination once the shortened transcript has been laid out.
  state.deferredHistoryRender = null;
  state.pendingHistoryNavigation = null;
  state.historyHasOlder = state.historyStartIndex > 0 || state.historyStartBlockIndex > 0;
  state.historyLoadingOlder = false;
  state.historyLoadingStartedAt = null;
  state.historyLoadingRequestId = null;
  state.historyFillAwaitsLayout = state.historyHasOlder;
  state.scrollOffset = 0;
}

export interface PendingEditMessageUnwind {
  convId: string;
  reqId: string;
}

export type PendingEditMessageUnwindEvent = "unrelated" | "ignore" | "complete" | "failed";

const EVENTS_SUPERSEDED_BY_PENDING_UNWIND: ReadonlySet<Event["type"]> = new Set([
  "conversation_loaded",
  "streaming_started",
  "block_start",
  "text_chunk",
  "thinking_chunk",
  "streaming_sync",
  "tool_call",
  "tool_result",
  "tokens_update",
  "context_update",
  "message_complete",
  "streaming_stopped",
  "stream_retry",
  "context_compaction_status",
  "connection_wait_status",
  "user_message",
  "system_message",
  "history_updated",
]);

/**
 * Classify daemon events received while an optimistic unwind is in flight.
 * Stream-finalization events describe the suffix that is about to be deleted,
 * so applying them would briefly make the old tail reappear. The matching
 * conversation_unwound response ends the optimistic window and applies only
 * the requested suffix boundary.
 */
export function classifyPendingEditMessageUnwindEvent(
  pending: PendingEditMessageUnwind,
  event: Event,
  openRequestReqId: string | null = null,
): PendingEditMessageUnwindEvent {
  if (!("convId" in event) || event.convId !== pending.convId) return "unrelated";
  if ((event.type === "conversation_unwound" || event.type === "conversation_loaded")
      && event.reqId === pending.reqId) return "complete";
  if (event.type === "error" && event.reqId === pending.reqId) return "failed";
  // Re-opening the conversation (after switching away) must still land; its
  // window may include the suffix being cut, but the targeted unwind that
  // follows trims it. Dropping it left an empty transcript and endless spinner.
  if (event.type === "conversation_loaded" && openRequestReqId !== null
      && event.reqId === openRequestReqId) return "unrelated";
  if (EVENTS_SUPERSEDED_BY_PENDING_UNWIND.has(event.type)) return "ignore";
  return "unrelated";
}

/** Cancel the edit message modal. */
export function cancelEditMessage(state: RenderState): void {
  state.editMessagePrompt = null;
}
