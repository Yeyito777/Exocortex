import type { MessageBound, RenderLineAnchor } from "../conversation";
import { getScrollOffsetForViewStart } from "../viewportscroll";
import { chatViewActive, isActiveConversationLoading, type RenderState } from "../state";
import { scrollOffsetForPercentage, viewStartForScrollAnchor } from "./position";
import { updateStreamingResponseAutoscroll } from "./response";

export interface RenderedTextRows {
  start: number;
  end: number;
}

interface RenderedTextBlockRows extends RenderedTextRows {
  owner: object;
  /** First row of the prompt that started this reply's turn, when it has rows. */
  promptStart: number | null;
}

/** Rows a placement covers; `start` is the row it keeps at the top when anchored. */
interface PlacedRows extends RenderedTextRows {
  owner: object;
  fromPrompt: boolean;
}

export interface ChatConversationScrollUpdate {
  /** Canonical row that viewport composition must keep at visual row zero. */
  topAnchorRow: number | null;
  /** A message just landed in the chat while he was at the bottom. */
  landed: boolean;
}

type FinalResponseViewportMode = "following" | "anchored";
/** Space needed to show the response's beginning while following the history tail. */
type MeasureResponseHeight = (startRow: number, endRow: number) => number;

function textRowsForOwner(
  lineAnchors: RenderLineAnchor[],
  owner: object,
  startRow: number,
  endRow: number,
): RenderedTextRows | null {
  let start = -1;
  let end = -1;
  for (let row = startRow; row < endRow; row++) {
    const anchor = lineAnchors[row];
    if (anchor?.owner !== owner || anchor.segment !== "assistant_block") continue;
    if (start === -1) start = row;
    end = row + 1;
  }
  return start >= 0 && end > start ? { start, end } : null;
}

/**
 * Rows of a pending block. The streaming message is the last assistant bound
 * (only system tail notices follow it), so search just its rows rather than
 * every row of a long conversation on each frame.
 */
function pendingTextRowsForOwner(
  lineAnchors: RenderLineAnchor[],
  messageBounds: MessageBound[],
  owner: object,
): RenderedTextRows | null {
  for (let boundIndex = messageBounds.length - 1; boundIndex >= 0; boundIndex--) {
    const bound = messageBounds[boundIndex];
    if (bound.role === "assistant") return textRowsForOwner(lineAnchors, owner, bound.start, bound.end);
  }
  return null;
}

/**
 * First row of the user message right before the assistant message at
 * `assistantIndex`, or null when that prompt shows no rows of its own (a
 * notification folded away or merged into the Working row).
 */
function promptStartBefore(messageBounds: MessageBound[], assistantIndex: number): number | null {
  for (let boundIndex = assistantIndex - 1; boundIndex >= 0; boundIndex--) {
    const bound = messageBounds[boundIndex];
    if (bound.role === "assistant") return null;
    if (bound.role !== "user") continue;
    return bound.contentEnd > bound.contentStart ? bound.contentStart : null;
  }
  return null;
}

/** Rows of a sent message's bubble (its quote row and text), owned by the message. */
function sentMessageRows(lineAnchors: RenderLineAnchor[], bound: MessageBound): (RenderedTextRows & { owner: object }) | null {
  let start = -1;
  let end = -1;
  let owner: object | null = null;
  for (let row = bound.contentStart; row < bound.contentEnd; row++) {
    const anchor = lineAnchors[row];
    if (anchor?.segment !== "sent_quote" && anchor?.segment !== "sent_message") continue;
    if (start === -1) start = row;
    end = row + 1;
    owner = anchor.owner as object;
  }
  return owner && end > start ? { start, end, owner } : null;
}

/**
 * Locate the latest reply: the final rendered text block of the latest
 * assistant message, or a later sent message (in the chat, the replies are
 * what send_user_message sent).
 */
function latestAssistantFinalTextBlockRows(
  lineAnchors: RenderLineAnchor[],
  messageBounds: MessageBound[],
): RenderedTextBlockRows | null {
  for (let boundIndex = messageBounds.length - 1; boundIndex >= 0; boundIndex--) {
    const bound = messageBounds[boundIndex];
    if (bound.role === "system") {
      const sent = sentMessageRows(lineAnchors, bound);
      if (sent) return { ...sent, promptStart: promptStartBefore(messageBounds, boundIndex) };
      continue;
    }
    if (bound.role !== "assistant") continue;

    let finalOwner: object | null = null;
    for (let row = bound.contentEnd - 1; row >= bound.contentStart; row--) {
      const anchor = lineAnchors[row];
      const owner = anchor?.owner as ({ type?: string } & object) | undefined;
      if (anchor?.segment === "assistant_block" && owner?.type === "text") {
        finalOwner = owner;
        break;
      }
    }
    if (finalOwner) {
      const rows = textRowsForOwner(lineAnchors, finalOwner, bound.contentStart, bound.contentEnd);
      if (rows) return { ...rows, owner: finalOwner, promptStart: promptStartBefore(messageBounds, boundIndex) };
    }
  }
  return null;
}

export function latestAssistantFinalTextRows(
  lineAnchors: RenderLineAnchor[],
  messageBounds: MessageBound[],
): RenderedTextRows | null {
  const response = latestAssistantFinalTextBlockRows(lineAnchors, messageBounds);
  return response ? { start: response.start, end: response.end } : null;
}

/**
 * An opened reply is read from the prompt that asked for it: when the turn
 * overflows, the prompt's first row is the top row.
 */
function openedTurnRows(response: RenderedTextBlockRows): PlacedRows {
  return {
    start: response.promptStart ?? response.start,
    end: response.end,
    owner: response.owner,
    fromPrompt: response.promptStart !== null,
  };
}

function replyRows(response: RenderedTextBlockRows): PlacedRows {
  return { start: response.start, end: response.end, owner: response.owner, fromPrompt: false };
}

interface PendingOpenRestoreResult {
  handled: boolean;
  response: PlacedRows | null;
  mode: FinalResponseViewportMode | null;
}

function responseViewportMode(
  response: RenderedTextRows,
  viewportHeight: number,
  measureResponseHeight: MeasureResponseHeight,
): FinalResponseViewportMode {
  return measureResponseHeight(response.start, response.end) > viewportHeight
    ? "anchored"
    : "following";
}

function applyPendingOpenRestore(
  state: RenderState,
  lineAnchors: RenderLineAnchor[],
  messageBounds: MessageBound[],
  totalLines: number,
  viewportHeight: number,
  measureResponseHeight: MeasureResponseHeight,
): PendingOpenRestoreResult {
  const pending = state.conversationScroll.pendingRestore;
  if (!pending || pending.convId !== state.convId || pending.waitForInitialBackfill || viewportHeight <= 0) {
    return { handled: false, response: null, mode: null };
  }

  let response: PlacedRows | null = null;
  let mode: FinalResponseViewportMode | null = null;
  if (pending.mode === "unread-response") {
    const latest = latestAssistantFinalTextBlockRows(lineAnchors, messageBounds);
    response = latest ? openedTurnRows(latest) : null;
    if (response) {
      mode = responseViewportMode(response, viewportHeight, measureResponseHeight);
      state.scrollOffset = mode === "anchored"
        ? getScrollOffsetForViewStart(totalLines, viewportHeight, response.start)
        : 0;
    } else {
      state.scrollOffset = 0;
    }
  } else if (pending.mode === "anchor" && pending.anchor) {
    // A prompt no longer loaded: older than the window shows its top, else the bottom.
    const viewStart = viewStartForScrollAnchor(state, lineAnchors, pending.anchor)
      ?? (pending.anchor.userIndex < state.historyStartUserIndex ? 0 : totalLines);
    state.scrollOffset = getScrollOffsetForViewStart(totalLines, viewportHeight, viewStart);
  } else {
    state.scrollOffset = scrollOffsetForPercentage(
      totalLines,
      viewportHeight,
      pending.percentage ?? 1,
    );
  }
  state.conversationScroll.pendingRestore = null;
  return { handled: true, response, mode };
}

function replyText(owner: object | undefined): string | undefined {
  const text = (owner as { text?: unknown } | undefined)?.text;
  return typeof text === "string" ? text : undefined;
}

/**
 * Whether the newest reply shown is not the one the last frame showed: a reply
 * just landed. Known by its text, as a canonical rebuild replaces the objects.
 */
function noteLatestChatReply(state: RenderState, lineAnchors: RenderLineAnchor[], messageBounds: MessageBound[]): boolean {
  const latest = latestAssistantFinalTextBlockRows(lineAnchors, messageBounds);
  const text = replyText(latest?.owner);
  if (text === undefined) {
    // A chat showing Working before its first reply has a baseline too.
    // An opening placeholder or a partial history might still load an old reply.
    if (chatViewActive(state) && lineAnchors.at(-1)?.segment === "turn_working"
      && !isActiveConversationLoading(state) && !state.historyHasOlder && state.deferredHistoryRender?.complete !== false) {
      state.conversationScroll.chatLatestReply = { convId: state.convId, text: null };
    }
    return false;
  }
  const previous = state.conversationScroll.chatLatestReply;
  state.conversationScroll.chatLatestReply = { convId: state.convId, text };
  return previous !== null && previous.convId === state.convId && previous.text !== text;
}

/** Apply open-time restoration and live final-response follow/hold behavior. */
export function applyChatConversationScroll(
  state: RenderState,
  lineAnchors: RenderLineAnchor[],
  messageBounds: MessageBound[],
  totalLines: number,
  viewportHeight: number,
  previousScrollOffset: number,
  measureResponseHeight: MeasureResponseHeight = (start) => totalLines - start,
): ChatConversationScrollUpdate {
  let retainedViewport = state.conversationScroll.finalResponseViewport;
  const retainedViewportDismissed = Boolean(retainedViewport && (
    retainedViewport.convId !== state.convId
    || previousScrollOffset !== retainedViewport.lastScrollOffset
  ));
  if (retainedViewportDismissed) retainedViewport = null;

  const previousStreamingState = state.conversationScroll.streamingResponse;
  const restore = applyPendingOpenRestore(
    state,
    lineAnchors,
    messageBounds,
    totalLines,
    viewportHeight,
    measureResponseHeight,
  );

  const landed = noteLatestChatReply(state, lineAnchors, messageBounds) && chatViewActive(state) && !restore.handled;

  const pending = state.pendingAI;
  const blockIndex = (pending?.blocks.length ?? 0) - 1;
  const block = blockIndex >= 0 ? pending?.blocks[blockIndex] : null;
  const hasActiveGoal = state.goal?.status === "active";
  const response = pending && block?.type === "text" && !hasActiveGoal
    ? pendingTextRowsForOwner(lineAnchors, messageBounds, block)
    : null;
  const logicalBlockIndex = state.pendingAIBlockOffset
    + state.pendingAIPartialCommittedBlocks.length
    + blockIndex;
  const responseId = response && pending
    ? `${state.convId ?? "draft"}:${pending.metadata?.startedAt ?? "unknown"}:${logicalBlockIndex}`
    : null;
  const responseHeight = response
    ? previousStreamingState?.responseId === responseId && previousStreamingState.mode === "anchored"
      ? viewportHeight + 1
      : measureResponseHeight(response.start, response.end)
    : 0;
  const update = updateStreamingResponseAutoscroll({
    state: state.conversationScroll.streamingResponse,
    responseId,
    responseStart: response?.start ?? -1,
    responseEnd: response?.end ?? -1,
    responseHeight,
    previousScrollOffset,
    scrollOffset: state.scrollOffset,
    totalLines,
    viewportHeight,
  });
  state.conversationScroll.streamingResponse = update.state;
  state.scrollOffset = update.scrollOffset;

  let placedResponse: PlacedRows | null = null;
  let placementMode: FinalResponseViewportMode | null = null;

  const latestResponse = latestAssistantFinalTextBlockRows(lineAnchors, messageBounds);
  // The chat shows a reply only once it is in: one taller than the pane opens
  // at its first row, as he would have read it streaming in. A sent message
  // lands while its turn goes on.
  const landedTall = landed && latestResponse !== null && previousScrollOffset === 0
    && measureResponseHeight(latestResponse.start, latestResponse.end) > viewportHeight;
  // A snapshot can replace the held reply's object as Working disappears.
  // Keep its anchor until we measure whether that same reply now fits.
  const stillPlaced = retainedViewport !== null && latestResponse !== null
    && (latestResponse.owner === retainedViewport.owner
      || (chatViewActive(state) && retainedViewport.mode === "anchored"
        && replyText(latestResponse.owner) !== undefined
        && replyText(latestResponse.owner) === replyText(retainedViewport.owner)));

  if (pending) {
    // Any in-flight turn supersedes the completed response placement. It earns a
    // retained viewport only while its final text is still being followed.
    if (response && (update.state?.mode === "following" || update.state?.mode === "anchored")) {
      placedResponse = { ...response, owner: block!, fromPrompt: false };
      placementMode = update.state.mode;
    } else if (chatViewActive(state) && (landedTall || stillPlaced)) {
      placedResponse = replyRows(latestResponse!);
      placementMode = landedTall ? "anchored" : retainedViewport!.mode;
    }
  } else if (restore.handled) {
    placedResponse = restore.response;
    placementMode = restore.mode;
  } else {
    if (landedTall) {
      placedResponse = replyRows(latestResponse!);
      placementMode = "anchored";
    } else if (retainedViewport && stillPlaced) {
      placedResponse = retainedViewport.fromPrompt ? openedTurnRows(latestResponse) : replyRows(latestResponse);
      placementMode = retainedViewport.mode === "following"
        ? responseViewportMode(latestResponse, viewportHeight, measureResponseHeight)
        : "anchored";
    } else if (!retainedViewportDismissed
      && latestResponse
      && (previousStreamingState?.mode === "following" || previousStreamingState?.mode === "anchored")
      && previousScrollOffset === previousStreamingState.lastScrollOffset) {
      // message_complete can replace every block object immediately before
      // clearing pendingAI. Transfer the stream placement to canonical history.
      placedResponse = replyRows(latestResponse);
      placementMode = previousStreamingState.mode === "following"
        ? responseViewportMode(latestResponse, viewportHeight, measureResponseHeight)
        : "anchored";
    }
  }

  // A top anchor is for a response taller than the viewport. One that fits
  // again (its equations typeset into fewer rows, the card beside it gone, a
  // wider pane) follows the bottom; held, the rows past its end stay blank.
  if (placedResponse && placementMode === "anchored"
    && measureResponseHeight(placedResponse.start, placedResponse.end) <= viewportHeight) {
    placementMode = "following";
  }

  if (placedResponse && placementMode) {
    state.scrollOffset = placementMode === "anchored"
      ? getScrollOffsetForViewStart(totalLines, viewportHeight, placedResponse.start)
      : 0;
    state.conversationScroll.finalResponseViewport = {
      convId: state.convId,
      owner: placedResponse.owner,
      mode: placementMode,
      fromPrompt: placedResponse.fromPrompt,
      lastScrollOffset: state.scrollOffset,
    };
  } else {
    state.conversationScroll.finalResponseViewport = null;
  }

  return {
    topAnchorRow: placementMode === "anchored" ? placedResponse?.start ?? null : null,
    landed: landed && previousScrollOffset === 0,
  };
}
