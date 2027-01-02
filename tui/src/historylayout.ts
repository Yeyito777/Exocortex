/**
 * The history's rendered rows: reused between frames while nothing they show
 * changed, and laid out from the newest up when a view starts at the bottom.
 */

import { titlesCurrent } from "./chatrefs";
import { chatViewActive, isActiveConversationLoading, type RenderState } from "./state";
import { hasReadyConversationScrollRestore, latestAssistantFinalTextRows } from "./conversationscroll";
import { SIDEBAR_WIDTH } from "./sidebar";
import { conversationById } from "./sidebar/state";
import type { Event } from "./protocol";
import { buildMessageLines, chatTurnSleepsInline, keptIn, olderHistoryUnloaded, showOlderHistoryProgress, tickChatWorkingRow, type BuildMessageLinesResult } from "./conversation";
import { layoutUntil } from "./blockrenderer";
import type { AIMessage, Message } from "./messages";
import { theme } from "./theme";
import { localDayKey } from "./metadata";
import { durableSleepMetadataFrame } from "./durable-sleep-metadata";
import { liveChronoFrame } from "./chronocalls";
import { inlineImageGeneration } from "./inlineimages";
import { mathImageGeneration } from "./mathimages";

interface HistoryRenderCacheEntry {
  width: number;
  convId: string | null;
  messagesRef: RenderState["messages"];
  messageCount: number;
  pending: {
    message: AIMessage;
    blocks: AIMessage["blocks"];
    count: number;
    last: AIMessage["blocks"][number] | undefined;
    startedAt?: number;
    workTimerStartedAt?: number;
    hasOlder: boolean;
  } | null;
  routeDraftsRef: RenderState["routeDrafts"];
  routeDraftCount: number;
  routeNoticesRef: RenderState["routeNotices"];
  queuedMessagesRef: RenderState["queuedMessages"];
  failedSendsRef: RenderState["failedSends"];
  queuedMessageCount: number;
  deliveringQueueCount: number;
  streamingTailRef: RenderState["streamingTailMessages"];
  streamingTailCount: number;
  voiceMessageRef: RenderState["voiceMessage"];
  voiceMessageFrameIndex: number | null;
  voiceMessagePhase: string | null;
  historyLoadingFrame: number | null;
  conversationLoadingFrame: number | null;
  durableSleepMetadataFrame: number | null;
  liveChronoFrame: string;
  showToolOutput: boolean;
  showTurnWork: boolean;
  chatView: boolean;
  showDiagnostics: boolean;
  clock: RenderState["clock"];
  /** Finish times say "yesterday"/dates relative to the local day. */
  metadataDay: string;
  olderHistoryUnloaded: boolean;
  toolRegistryRef: RenderState["toolRegistry"];
  externalToolStylesRef: RenderState["externalToolStyles"];
  themeName: string;
  terminalRows: number;
  imageGeneration: number;
  mathImageGeneration: number;
  result: BuildMessageLinesResult;
}

const historyRenderCache = new WeakMap<RenderState, HistoryRenderCacheEntry>();
const DEFERRED_HISTORY_FALLBACK_MESSAGE_BATCH = 8;
/** First paint includes the visible viewport plus one viewport of scrollback. */
const DEFERRED_HISTORY_TARGET_VIEWPORTS = 2;
const HISTORY_LOADING_FRAME_INTERVAL_MS = 80;

function historyLoadingFrame(state: RenderState, result: BuildMessageLinesResult): number | null {
  if (!state.historyLoadingOlder) return null;
  const now = Date.now();
  // Reuse a readable chat during silent paging. Navigation must break that
  // cache immediately, even within the same spinner frame.
  const onlySpinner = result.lines.length === 1 && result.lineAnchors[0]?.segment === "history_loading";
  if (result.lines.length > 0 && !onlySpinner && !showOlderHistoryProgress(state, now)) return null;
  return Math.max(0, Math.floor((now - (state.historyLoadingStartedAt ?? now)) / HISTORY_LOADING_FRAME_INTERVAL_MS));
}

function conversationLoadingFrame(state: RenderState): number | null {
  if (!isActiveConversationLoading(state)) return null;
  return Math.max(0, Math.floor((Date.now() - state.conversationLoading!.startedAt) / HISTORY_LOADING_FRAME_INTERVAL_MS));
}

/** Chat folds the live blocks away. Waits and compaction have their own changing rows. */
function canKeepLiveChat(state: RenderState): boolean {
  return chatViewActive(state) && state.connectionWaitStartedAt === null && state.contextCompactionStartedAt === null
    && state.suppressPendingAIMetadataStartedAt === null && !chatTurnSleepsInline(state);
}

function samePendingChat(cached: HistoryRenderCacheEntry, state: RenderState): boolean {
  const { pending } = cached;
  const message = state.pendingAI;
  if (!pending || !message) return pending === message;
  return canKeepLiveChat(state) && pending.message === message
    && pending.startedAt === message.metadata?.startedAt
    && pending.workTimerStartedAt === message.metadata?.workTimerStartedAt
    && pending.hasOlder === state.historyHasOlder
    && pending.blocks === message.blocks && pending.count === message.blocks.length
    && pending.last === message.blocks.at(-1)
    && (!cached.result.partial || canUseDeferredHistoryRender(state, cached.width));
}

function canReuseHistoryRender(
  cached: HistoryRenderCacheEntry,
  state: RenderState,
  width: number,
  currentDurableSleepMetadataFrame: number | null,
): boolean {
  return cached.width === width
    && cached.convId === state.convId
    && cached.messagesRef === state.messages
    && cached.messageCount === state.messages.length
    && samePendingChat(cached, state)
    && cached.routeDraftsRef === state.routeDrafts
    && cached.routeDraftCount === state.routeDrafts.size
    && cached.routeNoticesRef === state.routeNotices
    && cached.queuedMessagesRef === state.queuedMessages
    && cached.queuedMessageCount === state.queuedMessages.length
    && cached.failedSendsRef === state.failedSends
    && cached.deliveringQueueCount === state.deliveringQueueIds.size
    && cached.streamingTailRef === state.streamingTailMessages
    && cached.streamingTailCount === state.streamingTailMessages.length
    && cached.voiceMessageRef === state.voiceMessage
    && cached.voiceMessageFrameIndex === (state.voiceMessage?.frameIndex ?? null)
    && cached.voiceMessagePhase === (state.voiceMessage?.phase ?? null)
    && cached.historyLoadingFrame === historyLoadingFrame(state, cached.result)
    && cached.conversationLoadingFrame === conversationLoadingFrame(state)
    && cached.durableSleepMetadataFrame === currentDurableSleepMetadataFrame
    && cached.liveChronoFrame === liveChronoFrame(state)
    && cached.showToolOutput === state.showToolOutput
    && cached.showTurnWork === state.showTurnWork
    && cached.chatView === chatViewActive(state)
    && cached.showDiagnostics === state.showDiagnostics
    && cached.clock === state.clock
    && cached.metadataDay === localDayKey(Date.now())
    && cached.olderHistoryUnloaded === olderHistoryUnloaded(state)
    && cached.toolRegistryRef === state.toolRegistry
    && cached.externalToolStylesRef === state.externalToolStyles
    && cached.themeName === theme.name
    && cached.terminalRows === state.rows
    && cached.imageGeneration === inlineImageGeneration()
    && cached.mathImageGeneration === mathImageGeneration()
    && titlesCurrent(state.sidebar, cached.result.referencedTitles);
}

function shouldForceFullHistoryRender(state: RenderState): boolean {
  const restore = state.conversationScroll.pendingRestore;
  // A remembered bottom is width/history independent. It can be restored from
  // the viewport-sized suffix; wrapping all fifteen buffered turns buys nothing.
  const restoreNeedsFullHistory = hasReadyConversationScrollRestore(state)
    && !(restore?.mode === "percentage" && restore.percentage === 1)
    && !(restore?.mode === "unread-response" && chatViewActive(state) && !state.pendingAI && !state.deferredHistoryRender);
  return restoreNeedsFullHistory
    || state.scrollOffset > 0
    || state.showToolOutput
    || state.search?.barOpen === true
    || (state.panelFocus === "chat" && state.chatFocus === "history");
}

function canUseDeferredHistoryRender(state: RenderState, width: number): boolean {
  return !shouldForceFullHistoryRender(state)
    && state.convId !== null
    && state.messages.length > 0
    && width > 0;
}

/**
 * Find the start of the complete user turn immediately before `beforeIndex`.
 * Synthetic/test histories without user messages retain the old bounded message
 * batching behavior so progressive rendering still makes forward progress.
 */
function previousHistoryTurnStart(state: RenderState, beforeIndex: number): number {
  const safeBeforeIndex = Math.max(0, Math.min(beforeIndex, state.messages.length));
  for (let index = safeBeforeIndex - 1; index >= 0; index--) {
    if (state.messages[index]?.role === "user") return index;
  }
  return Math.max(0, safeBeforeIndex - DEFERRED_HISTORY_FALLBACK_MESSAGE_BATCH);
}

/**
 * Batch short chat turns on the first pass. A typical page is only two
 * screens, so rebuilding at 1, 2, 4, 8… turns repeats most of the layout.
 * Leave a long reply at the top of the page out until we know we need it.
 * This is only a guess for batching: actual rendered rows decide when to stop.
 */
function initialChatStart(messages: Message[], width: number, targetLines: number, unreadHeight: number): number {
  let start = messages.length;
  let budget = targetLines;
  function textRows(text: string): number {
    const wrapped = Math.ceil(text.length / width);
    if (wrapped > targetLines) return wrapped;
    let rows = 1;
    for (let at = text.indexOf("\n"); at >= 0 && rows <= targetLines; at = text.indexOf("\n", at + 1)) rows++;
    return Math.max(wrapped, rows);
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    let rows = 0;
    if (message.role === "assistant") {
      for (const block of message.blocks) {
        if (block.type === "text") rows += textRows(block.text);
        if (rows > targetLines) break;
      }
    } else {
      // Allow for the bubble margins and metadata.
      rows = textRows(message.text) + (message.role === "user" ? 3 : 0);
    }
    if (rows > budget) {
      // Unread opens need the prompt as well as the reply. Stick with a
      // single full pass unless we can leave a screen-sized message above
      // what looks like at least a screen of newer content.
      if (rows < unreadHeight || targetLines - budget < unreadHeight) return 0;
      break;
    }
    budget -= rows;
    if (message.role === "user" || i === 0) start = i;
  }
  return start;
}

function buildDeferredHistorySuffix(
  state: RenderState,
  width: number,
  messageAreaHeight: number,
): BuildMessageLinesResult {
  // Returning to a previous width can use the complete layout. Starting
  // a suffix would evict it and schedule the entire history all over again.
  if (!isActiveConversationLoading(state) && state.messages.every(keptIn(state, {}, width))) {
    return buildMessageLines(state, width, { reuseArrays: true });
  }
  const targetLines = Math.max(1, messageAreaHeight * DEFERRED_HISTORY_TARGET_VIEWPORTS);
  const chat = chatViewActive(state);
  const unread = state.conversationScroll.pendingRestore?.mode === "unread-response";
  // Chat hides the running reply behind at most a Working row. The same
  // stored-turn estimate can fill the first frame while a chat streams.
  let startMessageIndex = chat
    ? initialChatStart(state.messages, width, targetLines, unread ? messageAreaHeight : 0)
    : state.messages.length;
  if (startMessageIndex === state.messages.length) {
    // A single oversized turn is likely to anchor an unread open above the bottom.
    startMessageIndex = unread ? 0 : previousHistoryTurnStart(state, state.messages.length);
  }
  let result = buildMessageLines(state, width, { startMessageIndex, partial: startMessageIndex > 0, reuseArrays: true });

  // A cached Chat page can also open under Ctrl+O. Until the missing
  // replies arrive, hundreds of compact turns may contribute no rows in
  // either view. Doubling the batch avoids rebuilding every suffix.
  const growBatch = chat || (state.showAllMessages && !state.showTurnWork);
  let batch = 1;
  while (startMessageIndex > 0 && result.lines.length < targetLines) {
    let nextStartMessageIndex = startMessageIndex;
    for (let i = 0; i < batch && nextStartMessageIndex > 0; i++) {
      const previous = previousHistoryTurnStart(state, nextStartMessageIndex);
      // A folded wake can shift where a batch ends. Before taking the
      // oldest turn (often just a long reply), check the turns added so
      // far. Take it next pass if the viewport still needs those rows.
      if (chat && i > 0 && (previous === 0 || state.messages[previous - 1]?.role === "system_instructions")) break;
      nextStartMessageIndex = previous;
    }
    if (growBatch) batch *= 2;
    if (nextStartMessageIndex === startMessageIndex) break;
    startMessageIndex = nextStartMessageIndex;
    result = buildMessageLines(state, width, { startMessageIndex, partial: startMessageIndex > 0, reuseArrays: true });
  }

  // Unread opens anchor an overflowing reply at its prompt. Only keep
  // the suffix if the last prompt and its reply both fit at the bottom.
  // Otherwise placement and the decision to fetch older pages need all rows.
  if (startMessageIndex > 0 && unread) {
    const reply = latestAssistantFinalTextRows(result.lineAnchors, result.messageBounds);
    const prompt = result.messageBounds.findLast(bound => bound.role === "user");
    if (!reply || !prompt || prompt.contentStart >= prompt.contentEnd || prompt.contentEnd > reply.start
      || result.lines.length - prompt.contentStart > messageAreaHeight) {
      startMessageIndex = 0;
      result = buildMessageLines(state, width, { reuseArrays: true });
    }
  }

  state.deferredHistoryRender = {
    convId: state.convId,
    width,
    startMessageIndex,
    generation: (state.deferredHistoryRender?.generation ?? 0) + 1,
    complete: startMessageIndex === 0,
  };

  return result;
}

/**
 * A full build has every loaded row, so there is nothing left to defer at this
 * width. Clearing the state instead restarted the progressive suffix after
 * every streamed turn or scrolled-up frame, walking the whole loaded history
 * back one turn per tick (seconds of CPU in a long conversation).
 */
function markHistoryRenderComplete(state: RenderState, width: number): void {
  const deferred = state.deferredHistoryRender;
  if (deferred?.complete && deferred.convId === state.convId && deferred.width === width) return;
  state.deferredHistoryRender = {
    convId: state.convId,
    width,
    startMessageIndex: 0,
    generation: (deferred?.generation ?? 0) + 1,
    complete: true,
  };
}

function getHistoryRender(
  state: RenderState,
  width: number,
  messageAreaHeight: number,
): BuildMessageLinesResult {
  const currentDurableSleepMetadataFrame = durableSleepMetadataFrame(state);
  const cached = historyRenderCache.get(state);
  if (cached && canReuseHistoryRender(cached, state, width, currentDurableSleepMetadataFrame)) {
    if (cached.pending) cached.result = tickChatWorkingRow(state, cached.result);
    return cached.result;
  }

  const deferred = state.deferredHistoryRender;
  let result: BuildMessageLinesResult;
  if (deferred
    && deferred.convId === state.convId
    && deferred.width === width
    && deferred.complete) {
    result = buildMessageLines(state, width, { reuseArrays: true });
  } else if (deferred
    && deferred.convId === state.convId
    && deferred.width === width
    && !deferred.complete
    && canUseDeferredHistoryRender(state, width)) {
    result = buildMessageLines(state, width, { startMessageIndex: deferred.startMessageIndex, partial: deferred.startMessageIndex > 0, reuseArrays: true });
  } else if (canUseDeferredHistoryRender(state, width)) {
    result = buildDeferredHistorySuffix(state, width, messageAreaHeight);
  } else {
    result = buildMessageLines(state, width, { reuseArrays: true });
  }

  return rememberHistoryRender(state, width, result, currentDurableSleepMetadataFrame);
}

/** Keep a layout made for the viewport, including one already built to remap it across a prepend. */
export function rememberHistoryRender(
  state: RenderState,
  width: number,
  result: BuildMessageLinesResult,
  currentDurableSleepMetadataFrame = durableSleepMetadataFrame(state),
): BuildMessageLinesResult {
  if (!result.partial) markHistoryRenderComplete(state, width);
  const message = state.pendingAI;
  if (message && !canKeepLiveChat(state)) {
    historyRenderCache.delete(state);
    return result;
  }
  historyRenderCache.set(state, {
    width,
    convId: state.convId,
    messagesRef: state.messages,
    messageCount: state.messages.length,
    pending: message && {
      message, blocks: message.blocks, count: message.blocks.length, last: message.blocks.at(-1),
      startedAt: message.metadata?.startedAt, workTimerStartedAt: message.metadata?.workTimerStartedAt,
      hasOlder: state.historyHasOlder,
    },
    routeDraftsRef: state.routeDrafts,
    routeDraftCount: state.routeDrafts.size,
    routeNoticesRef: state.routeNotices,
    queuedMessagesRef: state.queuedMessages,
    queuedMessageCount: state.queuedMessages.length,
    failedSendsRef: state.failedSends,
    deliveringQueueCount: state.deliveringQueueIds.size,
    streamingTailRef: state.streamingTailMessages,
    streamingTailCount: state.streamingTailMessages.length,
    voiceMessageRef: state.voiceMessage,
    voiceMessageFrameIndex: state.voiceMessage?.frameIndex ?? null,
    voiceMessagePhase: state.voiceMessage?.phase ?? null,
    historyLoadingFrame: historyLoadingFrame(state, result),
    conversationLoadingFrame: conversationLoadingFrame(state),
    durableSleepMetadataFrame: currentDurableSleepMetadataFrame,
    liveChronoFrame: liveChronoFrame(state),
    showToolOutput: state.showToolOutput,
    showTurnWork: state.showTurnWork,
    chatView: chatViewActive(state),
    showDiagnostics: state.showDiagnostics,
    clock: state.clock,
    metadataDay: localDayKey(Date.now()),
    olderHistoryUnloaded: olderHistoryUnloaded(state),
    toolRegistryRef: state.toolRegistry,
    externalToolStylesRef: state.externalToolStyles,
    themeName: theme.name,
    terminalRows: state.rows,
    imageGeneration: inlineImageGeneration(),
    mathImageGeneration: mathImageGeneration(),
    result,
  });
  return result;
}

/** Notices and sent messages leave a gap below the spinner. */
function loadingRows(anchors: RenderState["historyLineAnchors"]): number {
  if (anchors[0]?.segment !== "history_loading") return 0;
  return anchors[1]?.segment === "sent_margin_top" || anchors[1]?.segment === "day_margin" ? 2 : 1;
}

/** Lay the history out (its newest rows first, where that is enough) and keep the rows for scrolling and the cursor. */
export function layoutHistory(state: RenderState, width: number, messageAreaHeight: number): BuildMessageLinesResult {
  // The arrays may be reused in place. Capture the row above which the
  // spinner appears before asking for another layout.
  const before = loadingRows(state.historyLineAnchors);
  const first = state.historyLineAnchors[before];
  const result = getHistoryRender(state, width, messageAreaHeight);
  const after = loadingRows(result.lineAnchors);
  if (before !== after && first && first.owner === result.lineAnchors[after]?.owner) {
    // The page itself is remapped on arrival. While it is in flight, a
    // cursor on the oldest prompt must not become a cursor on Loading...
    // or { will skip a prompt stacked immediately above it.
    const move = (cursor: RenderState["historyCursor"]) => ({
      ...cursor, row: Math.max(0, Math.min(result.lines.length - 1, cursor.row + after - before)),
    });
    state.historyCursor = move(state.historyCursor);
    state.historyVisualAnchor = move(state.historyVisualAnchor);
    if (state.search?.barOpen && state.search.originChatFocus !== "btw") {
      state.search.savedHistoryCursor = move(state.search.savedHistoryCursor);
    }
  }
  state.historyLines = result.lines;
  state.historyWrapContinuation = result.wrapContinuation;
  state.historyWrapJoiners = result.wrapJoiners;
  state.historyCopyLines = result.copyLines;
  state.historyMessageBounds = result.messageBounds;
  state.historyLineAnchors = result.lineAnchors;
  return result;
}

/** A prompt shortcut or search can arrive before the first frame's
 * suffix has grown to include all loaded turns. Keep that full layout as
 * the next frame's baseline as well as using it for this jump. */
export function completeHistoryForNavigation(state: RenderState): void {
  if (!hasDeferredHistoryRenderWork(state)) return;
  const width = Math.max(1, state.cols - (state.sidebar.open ? SIDEBAR_WIDTH : 0));
  const previous = state.historyLines.length;
  invalidateHistoryRenderCache(state);
  markHistoryRenderComplete(state, width);
  const { lines } = layoutHistory(state, width, state.layout.messageAreaHeight);
  const delta = lines.length - previous;
  state.historyCursor = { ...state.historyCursor, row: state.historyCursor.row + delta };
  state.historyVisualAnchor = { ...state.historyVisualAnchor, row: state.historyVisualAnchor.row + delta };
  state.layout.totalLines = lines.length;
}

/** For a daemon event, call before applying it so the previous sidebar summary is still available. */
export function invalidateHistoryRenderCache(state: RenderState, event?: Event): void {
  // Drawings come many times a second: the frame draws them over the rows there are.
  if (event?.type === "machine_resources" || event?.type === "attached_drawing" || event?.type === "scratchpad_updated") return;
  // Only appends to an existing hidden text/thinking block survive the
  // pending checks above. Structural changes still need a new plan.
  if ((event?.type === "text_chunk" || event?.type === "thinking_chunk" || event?.type === "tokens_update")
    && historyRenderCache.get(state)?.pending) return;
  if (event?.type === "conversation_updated" && event.summary && event.summary.id !== state.convId) {
    // Rows can name another conversation and fold messages from a child.
    // Its activity, unread count and other sidebar details do not change them.
    const previous = conversationById(state.sidebar, event.summary.id);
    if (previous && previous.title === event.summary.title
      && previous.parentConversationId === event.summary.parentConversationId) return;
  }
  historyRenderCache.delete(state);
}

export function hasDeferredHistoryRenderWork(state: RenderState): boolean {
  const deferred = state.deferredHistoryRender;
  return !!deferred && !deferred.complete && deferred.convId === state.convId;
}

/** What one slice of prepareLayout takes: a key pressed meanwhile waits no longer than this. */
const PREPARE_SLICE_MS = 8;
/** Short turns are laid out together up to this many messages: each call has work of its own. */
const PREPARE_MESSAGES = 24;
/** What prepareLayout has left of what a key object stands for, by view: a turn or a few short ones each. */
const prepared = new WeakMap<object, Map<string, Array<{ messages: Message[]; newest: boolean }>>>();

/** Without those that still have their rows from when the view was last shown. */
function turnsToLayOut(messages: Message[], kept: (message: Message) => boolean): Array<{ messages: Message[]; newest: boolean }> {
  const turns: Array<{ messages: Message[]; newest: boolean }> = [];
  for (let start = 0, end; start < messages.length; start = end) {
    end = start + 1;
    while (end < messages.length && messages[end]!.role !== "user") end++;
    const turn = messages.slice(start, end);
    if (turn.every(kept)) continue;
    const newest = end === messages.length, last = turns.at(-1);
    if (last && !newest && last.messages.length + turn.length <= PREPARE_MESSAGES) last.messages.push(...turn);
    else turns.push({ messages: turn, newest });
  }
  return turns.reverse();
}

/**
 * Lay out the messages `about` stands for as `view` shows them, a slice per
 * call. Returns whether they all are: showing them then only puts cached rows
 * together. Nothing on screen changes.
 */
export function prepareLayout(state: RenderState, view: Partial<RenderState>, about: object, messagesOf: () => Message[]): boolean {
  const width = Math.max(1, state.cols - (state.sidebar.open ? SIDEBAR_WIDTH : 0));
  const deadline = performance.now() + PREPARE_SLICE_MS;
  const views = prepared.get(about) ?? new Map<string, Array<{ messages: Message[]; newest: boolean }>>();
  prepared.set(about, views);
  const key = JSON.stringify([width, view]);
  let turns = views.get(key);
  if (!turns) views.set(key, turns = turnsToLayOut(messagesOf(), keptIn(state, view, width)));
  while (turns.length > 0) {
    // Whole turns (folding looks at all of one), on a copy: the rows on screen and what is cached for them stay.
    const { messages, newest } = turns.at(-1)!;
    const turn = { ...state, ...view, messages, pendingAI: newest ? state.pendingAI : null };
    if (!layoutUntil(deadline, () => { buildMessageLines(turn, width); })) return false;
    turns.pop();
    if (turns.length > 0 && performance.now() >= deadline) return false;
  }
  return true;
}

export function advanceDeferredHistoryRender(state: RenderState): boolean {
  const deferred = state.deferredHistoryRender;
  if (!deferred || deferred.complete || deferred.convId !== state.convId) return false;
  // A scroll forces the next build to finish the suffix. Leave its current
  // start intact until render can distinguish that prepend from new output.
  if (state.scrollOffset > 0) {
    historyRenderCache.delete(state);
    return true;
  }
  // Each step rebuilds the rows it includes, so grow the suffix geometrically:
  // one turn per step made extending to a long loaded history quadratic.
  let includedTurns = 0;
  for (let index = deferred.startMessageIndex; index < state.messages.length; index++) {
    if (state.messages[index]?.role === "user") includedTurns++;
  }
  let nextStart = deferred.startMessageIndex;
  for (let step = 0; step < Math.max(1, includedTurns); step++) {
    const previous = previousHistoryTurnStart(state, nextStart);
    if (previous === nextStart) break;
    nextStart = previous;
  }
  if (nextStart === deferred.startMessageIndex) return false;
  deferred.startMessageIndex = nextStart;
  deferred.complete = nextStart === 0;
  historyRenderCache.delete(state);
  return true;
}
