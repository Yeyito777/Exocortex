/**
 * Shared chat viewport helpers.
 */

import { markRelayout } from "./smoothscroll";
import { buildMessageLines, type BuildMessageLinesResult, type RenderLineAnchor, type RenderLineSegment } from "./conversation";
import { computeBottomLayout } from "./chatlayout";
import { invalidateHistoryRenderCache, layoutHistory, rememberHistoryRender } from "./historylayout";
import { SIDEBAR_WIDTH } from "./sidebar";
import type { RenderState } from "./state";
import { isVisuallyBlankLine } from "./terminaltext";

/**
 * First historyLines index visible in the message area.
 *
 * scrollOffset === 0 means "pinned to bottom" (auto-scroll), so we
 * snap to the tail of the buffer. Any positive offset scrolls up.
 * Always clamped to ≥ 0 so callers never get a negative index.
 */
export function getViewStartFor(totalLines: number, messageAreaHeight: number, scrollOffset: number): number {
  if (scrollOffset === 0) return Math.max(0, totalLines - messageAreaHeight);
  return Math.max(0, totalLines - messageAreaHeight - scrollOffset);
}

/** Convert a desired viewport start row back into a scrollOffset. */
export function getScrollOffsetForViewStart(totalLines: number, messageAreaHeight: number, viewStart: number): number {
  const maxViewStart = Math.max(0, totalLines - messageAreaHeight);
  const clampedViewStart = Math.max(0, Math.min(viewStart, maxViewStart));
  return Math.max(0, totalLines - messageAreaHeight - clampedViewStart);
}

export function getViewStart(state: RenderState): number {
  return getViewStartFor(state.layout.totalLines, state.layout.messageAreaHeight, state.scrollOffset);
}

type AnchorRowMap = Map<number, number>;
type OwnerAnchorRows = Map<RenderLineSegment, Map<number, AnchorRowMap>>;
/** Rows of each owner's anchors, looked up by owner. */
type AnchorIndex = (owner: object) => OwnerAnchorRows | undefined;

function addAnchorRow(byOwner: OwnerAnchorRows, anchor: RenderLineAnchor, row: number): void {
  let byIndex = byOwner.get(anchor.segment);
  if (!byIndex) {
    byIndex = new Map();
    byOwner.set(anchor.segment, byIndex);
  }
  let bySubIndex = byIndex.get(anchor.index);
  if (!bySubIndex) {
    bySubIndex = new Map();
    byIndex.set(anchor.index, bySubIndex);
  }
  bySubIndex.set(anchor.subIndex, row);
}

/** Content-match fallback index, built only if an anchor lookup misses. */
type RenderedLineIndex = () => Map<string, number[]>;

/** Owners scanned individually before indexing every row at once. */
const LAZY_ANCHOR_OWNER_SCANS = 8;

function buildAnchorIndex(anchors: RenderLineAnchor[]): AnchorIndex {
  // A remap usually resolves a few anchors from one or two owners. Indexing
  // every row of a long history up front dominated each page prepend, so scan
  // for the first few owners and index everything only past that.
  const scanned = new Map<object, OwnerAnchorRows | undefined>();
  let full: WeakMap<object, OwnerAnchorRows> | null = null;
  return (owner) => {
    if (full) return full.get(owner);
    if (scanned.has(owner)) return scanned.get(owner);
    if (scanned.size >= LAZY_ANCHOR_OWNER_SCANS) {
      const index = new WeakMap<object, OwnerAnchorRows>();
      for (let row = 0; row < anchors.length; row++) {
        const anchor = anchors[row];
        let byOwner = index.get(anchor.owner);
        if (!byOwner) {
          byOwner = new Map();
          index.set(anchor.owner, byOwner);
        }
        addAnchorRow(byOwner, anchor, row);
      }
      full = index;
      return full.get(owner);
    }
    let byOwner: OwnerAnchorRows | undefined;
    for (let row = 0; row < anchors.length; row++) {
      const anchor = anchors[row];
      if (anchor.owner !== owner) continue;
      byOwner ??= new Map();
      addAnchorRow(byOwner, anchor, row);
    }
    scanned.set(owner, byOwner);
    return byOwner;
  };
}

function buildRenderedLineIndex(lines: string[]): RenderedLineIndex {
  // Stripping every row of a long history dominated each viewport-preserving
  // mutation, while exact anchors almost always resolve without it.
  let index: Map<string, number[]> | null = null;
  return () => {
    if (index) return index;
    index = new Map();
    for (let row = 0; row < lines.length; row++) {
      const line = lines[row];
      if (isVisuallyBlankLine(line)) continue;
      const rows = index.get(line);
      if (rows) rows.push(row);
      else index.set(line, [row]);
    }
    return index;
  };
}

/**
 * Match a rendered row by its visible content when a canonical history rebuild
 * replaced all message/block objects and therefore invalidated owner anchors.
 * Nearby rows disambiguate repeated lines; the closest position is only a
 * tiebreaker so insertions before the viewport can still be followed.
 */
function findRenderedLineRow(
  oldRow: number,
  oldLines: string[],
  newLines: string[],
  newLineIndex: RenderedLineIndex,
): number {
  if (oldLines.length === 0 || newLines.length === 0) return -1;
  const clamped = Math.max(0, Math.min(oldRow, oldLines.length - 1));

  for (let distance = 0; distance < oldLines.length; distance++) {
    const sourceRows = distance === 0
      ? [clamped]
      : [clamped + distance, clamped - distance];

    for (const sourceRow of sourceRows) {
      if (sourceRow < 0 || sourceRow >= oldLines.length) continue;
      const sourceLine = oldLines[sourceRow];
      if (isVisuallyBlankLine(sourceLine)) continue;
      const candidates = newLineIndex().get(sourceLine);
      if (!candidates) continue;

      let bestRow = -1;
      let bestContextScore = -1;
      let bestPositionDistance = Number.POSITIVE_INFINITY;
      for (const candidate of candidates) {
        let contextScore = 0;
        for (let delta = -4; delta <= 4; delta++) {
          const oldContextRow = sourceRow + delta;
          const newContextRow = candidate + delta;
          if (oldContextRow < 0 || oldContextRow >= oldLines.length) continue;
          if (newContextRow < 0 || newContextRow >= newLines.length) continue;
          if (oldLines[oldContextRow] === newLines[newContextRow]) contextScore++;
        }
        const positionDistance = Math.abs(candidate - sourceRow);
        if (contextScore > bestContextScore
          || (contextScore === bestContextScore && positionDistance < bestPositionDistance)) {
          bestRow = candidate;
          bestContextScore = contextScore;
          bestPositionDistance = positionDistance;
        }
      }

      if (bestRow !== -1) {
        const mapped = bestRow - (sourceRow - clamped);
        return Math.max(0, Math.min(mapped, newLines.length - 1));
      }
    }
  }
  return -1;
}

function findAnchorRow(index: AnchorIndex, anchor: RenderLineAnchor | undefined): number {
  if (!anchor) return -1;
  const bySubIndex = index(anchor.owner)?.get(anchor.segment)?.get(anchor.index);
  if (!bySubIndex) return -1;

  const exact = bySubIndex.get(anchor.subIndex);
  if (exact !== undefined) return exact;

  let closestRow = -1;
  let closestDist = Number.POSITIVE_INFINITY;
  for (const [subIndex, row] of bySubIndex) {
    const dist = Math.abs(subIndex - anchor.subIndex);
    if (dist < closestDist || (dist === closestDist && subIndex < anchor.subIndex)) {
      closestDist = dist;
      closestRow = row;
    }
  }
  return closestRow;
}

/**
 * Map an old rendered row to the nearest surviving row after a re-render.
 *
 * Exact line anchors are preferred. If the exact line vanished (for example,
 * a tool_result line that was just hidden), walk outward to find the nearest
 * still-rendered neighbor so the viewport stays near the same content.
 *
 * `sameObjects`: the two renders show the same message objects at another
 * depth (Chat, Messages, Ctrl+I, Ctrl+Shift+I). The anchor walk then comes
 * before the content match, whose row distance is the old render's: across a
 * view that folds hundreds of rows of work it lands far from the place, at the
 * top or bottom of history. The content match is for a canonical rebuild,
 * whose new objects no anchor finds.
 */
function remapRenderedRow(
  oldRow: number,
  oldLines: string[],
  oldAnchors: RenderLineAnchor[],
  newLines: string[],
  newAnchorIndex: AnchorIndex,
  newLineIndex: RenderedLineIndex,
  sameObjects = false,
): number {
  if (oldAnchors.length === 0) return Math.max(0, Math.min(oldRow, newLines.length - 1));
  const clamped = Math.max(0, Math.min(oldRow, oldAnchors.length - 1));
  const exact = findAnchorRow(newAnchorIndex, oldAnchors[clamped]);
  if (exact !== -1) return exact;

  if (!sameObjects) {
    const contentMatch = findRenderedLineRow(clamped, oldLines, newLines, newLineIndex);
    if (contentMatch !== -1) return contentMatch;
  }

  for (let row = clamped + 1; row < oldAnchors.length; row++) {
    const mapped = findAnchorRow(newAnchorIndex, oldAnchors[row]);
    if (mapped !== -1) return mapped;
  }
  for (let row = clamped - 1; row >= 0; row--) {
    const mapped = findAnchorRow(newAnchorIndex, oldAnchors[row]);
    if (mapped !== -1) return mapped;
  }
  if (sameObjects) {
    const contentMatch = findRenderedLineRow(clamped, oldLines, newLines, newLineIndex);
    if (contentMatch !== -1) return contentMatch;
  }
  return Math.max(0, Math.min(clamped, newLines.length - 1));
}

type RenderedHistory = Pick<ReturnType<typeof buildMessageLines>, "lines" | "lineAnchors">;

/**
 * Where a row of one render of the history lands in another (the folded view
 * and Ctrl+I's): its row there, and whether that render has the very same row
 * rather than only a nearby one.
 */
export function mapHistoryRow(from: RenderedHistory, to: RenderedHistory, row: number): { row: number; exact: boolean } {
  const anchors = buildAnchorIndex(to.lineAnchors);
  const exact = findAnchorRow(anchors, from.lineAnchors[row]);
  if (exact !== -1) return { row: exact, exact: true };
  return { row: remapRenderedRow(row, from.lines, from.lineAnchors, to.lines, anchors, buildRenderedLineIndex(to.lines), true), exact: false };
}

/** The history as it renders under Ctrl+I, at the width it is laid out at now. */
export function historyWithTurnWork(state: RenderState): RenderedHistory {
  const sidebarW = state.sidebar.open ? SIDEBAR_WIDTH : 0;
  const width = state.layout.chatWidth > 0 ? state.layout.chatWidth : Math.max(1, state.cols - sidebarW);
  const shown = state.showTurnWork;
  state.showTurnWork = true;
  try {
    return buildMessageLines(state, width);
  } finally {
    state.showTurnWork = shown;
  }
}

/** The search preview moves the live cursor. Escape and Enter both still
 * need the original row and scroll position, even if a page arrives meanwhile. */
function remapSearchOrigin(
  state: RenderState,
  before: RenderedHistory,
  after: RenderedHistory,
  mapRow: (row: number) => number,
  resizedHeight?: number,
): void {
  const search = state.search;
  if (!search?.barOpen || search.originChatFocus === "btw") return;
  search.savedHistoryCursor.row = mapRow(search.savedHistoryCursor.row);
  // The viewport we are restoring has no search bar.
  const oldHeight = search.savedViewportHeight;
  if (resizedHeight !== undefined) search.savedViewportHeight = resizedHeight + 1;
  if (search.savedScrollOffset === 0) return;
  const top = getViewStartFor(before.lines.length, oldHeight, search.savedScrollOffset);
  const first = firstMovableHistoryRowInViewport(top, before, oldHeight);
  search.savedScrollOffset = getScrollOffsetForViewStart(
    after.lines.length, search.savedViewportHeight, mapRow(first) - (first - top),
  );
}

export function preserveViewportAcrossResize(state: RenderState, nextCols: number, nextRows: number): void {
  markRelayout(state);
  const oldMessageAreaHeight = state.layout.messageAreaHeight;
  const sidebarW = state.sidebar.open ? SIDEBAR_WIDTH : 0;
  // Thumbnail heights depend on terminal rows. Capture both dimensions
  // of the old layout before updating either one.
  const oldRender = oldMessageAreaHeight > 0 && state.layout.totalLines > 0
    ? buildMessageLines(state, Math.max(1, state.cols - sidebarW))
    : null;
  state.cols = nextCols;
  state.rows = nextRows;
  if (!oldRender) return;

  const newChatW = Math.max(1, nextCols - sidebarW);
  const { messageAreaHeight: newMessageAreaHeight } = computeBottomLayout(state, newChatW, nextRows);
  const newRender = buildMessageLines(state, newChatW);
  const newAnchorIndex = buildAnchorIndex(newRender.lineAnchors);
  const newLineIndex = buildRenderedLineIndex(newRender.lines);
  remapSearchOrigin(state, oldRender, newRender, row =>
    remapRenderedRow(row, oldRender.lines, oldRender.lineAnchors, newRender.lines, newAnchorIndex, newLineIndex),
    newMessageAreaHeight);

  if (state.scrollOffset > 0) {
    const oldViewStart = getViewStartFor(oldRender.lines.length, oldMessageAreaHeight, state.scrollOffset);
    const newViewStart = remapRenderedRow(
      oldViewStart,
      oldRender.lines,
      oldRender.lineAnchors,
      newRender.lines,
      newAnchorIndex,
      newLineIndex,
    );
    state.scrollOffset = getScrollOffsetForViewStart(newRender.lines.length, newMessageAreaHeight, newViewStart);
  }

  state.historyCursor = {
    ...state.historyCursor,
    row: remapRenderedRow(state.historyCursor.row, oldRender.lines, oldRender.lineAnchors, newRender.lines, newAnchorIndex, newLineIndex),
  };
  state.historyVisualAnchor = {
    ...state.historyVisualAnchor,
    row: remapRenderedRow(state.historyVisualAnchor.row, oldRender.lines, oldRender.lineAnchors, newRender.lines, newAnchorIndex, newLineIndex),
  };

  state.historyLines = newRender.lines;
  state.historyWrapContinuation = newRender.wrapContinuation;
  state.historyWrapJoiners = newRender.wrapJoiners;
  state.historyCopyLines = newRender.copyLines;
  state.historyMessageBounds = newRender.messageBounds;
  state.historyLineAnchors = newRender.lineAnchors;
  state.layout.totalLines = newRender.lines.length;
  state.layout.messageAreaHeight = newMessageAreaHeight;
}

/**
 * Toggle the sidebar without losing the user's semantic position in history.
 *
 * Opening or closing the sidebar changes the chat width and can rewrap nearly
 * every message. Treat it like a resize rather than relying on the generic
 * line-count adjustment performed during render, which cannot tell which newly
 * wrapped row corresponds to the content that was at the top of the viewport.
 * A bottom-pinned viewport deliberately remains bottom-pinned.
 */
export function toggleSidebarPreservingViewport(state: RenderState): void {
  markRelayout(state);
  const oldMessageAreaHeight = state.layout.messageAreaHeight;
  const oldSidebarW = state.sidebar.open ? SIDEBAR_WIDTH : 0;
  const oldChatW = Math.max(1, state.cols - oldSidebarW);
  const oldRender = oldMessageAreaHeight > 0 && state.layout.totalLines > 0
    ? buildMessageLines(state, oldChatW)
    : null;
  const oldViewStart = oldRender
    ? getViewStartFor(oldRender.lines.length, oldMessageAreaHeight, state.scrollOffset)
    : 0;
  const oldCursorRow = state.historyCursor.row;
  const oldVisualAnchorRow = state.historyVisualAnchor.row;

  state.sidebar.open = !state.sidebar.open;

  if (!oldRender) return;

  const newSidebarW = state.sidebar.open ? SIDEBAR_WIDTH : 0;
  const newChatW = Math.max(1, state.cols - newSidebarW);
  const { messageAreaHeight: newMessageAreaHeight } = computeBottomLayout(state, newChatW, state.rows);
  const newRender = buildMessageLines(state, newChatW);
  const newAnchorIndex = buildAnchorIndex(newRender.lineAnchors);
  const newLineIndex = buildRenderedLineIndex(newRender.lines);
  remapSearchOrigin(state, oldRender, newRender, row =>
    remapRenderedRow(row, oldRender.lines, oldRender.lineAnchors, newRender.lines, newAnchorIndex, newLineIndex),
    newMessageAreaHeight);

  if (state.scrollOffset > 0) {
    const newViewStart = remapRenderedRow(
      oldViewStart,
      oldRender.lines,
      oldRender.lineAnchors,
      newRender.lines,
      newAnchorIndex,
      newLineIndex,
    );
    state.scrollOffset = getScrollOffsetForViewStart(newRender.lines.length, newMessageAreaHeight, newViewStart);
  }

  state.historyCursor = {
    ...state.historyCursor,
    row: remapRenderedRow(oldCursorRow, oldRender.lines, oldRender.lineAnchors, newRender.lines, newAnchorIndex, newLineIndex),
  };
  state.historyVisualAnchor = {
    ...state.historyVisualAnchor,
    row: remapRenderedRow(oldVisualAnchorRow, oldRender.lines, oldRender.lineAnchors, newRender.lines, newAnchorIndex, newLineIndex),
  };

  // Prime the render caches so the next frame does not also apply its generic
  // total-line delta adjustment.
  state.historyLines = newRender.lines;
  state.historyWrapContinuation = newRender.wrapContinuation;
  state.historyWrapJoiners = newRender.wrapJoiners;
  state.historyCopyLines = newRender.copyLines;
  state.historyMessageBounds = newRender.messageBounds;
  state.historyLineAnchors = newRender.lineAnchors;
  state.layout.totalLines = newRender.lines.length;
  state.layout.messageAreaHeight = newMessageAreaHeight;
}

/**
 * At the bottom with the cursor elsewhere, the only place to keep is the
 * bottom, and for that the newest rows are enough. Laying the whole history
 * out before and after instead took 50-190 ms in long chats. (A search needs
 * every row at once.)
 */
function mutateAtBottom(state: RenderState, mutate: () => void): boolean {
  if (state.layout.messageAreaHeight <= 0 || state.scrollOffset > 0 || (state.panelFocus === "chat" && state.chatFocus === "history")
    || state.search || state.searchAfterElidedLoad) return false;
  mutate();
  // As after an open: whoever moves into the history places its cursor.
  state.historyCursor = { row: Number.MAX_SAFE_INTEGER, col: 0 };
  state.deferredHistoryRender = null;
  invalidateHistoryRenderCache(state);
  const chatW = Math.max(1, state.cols - (state.sidebar.open ? SIDEBAR_WIDTH : 0));
  state.layout.totalLines = layoutHistory(state, chatW, state.layout.messageAreaHeight).lines.length;
  return true;
}

/**
 * Apply a history mutation while preserving the user's semantic position.
 *
 * The mutation may add/remove/wrap lines (for example toggling tool output or
 * filling in previously omitted tool_result payloads). We therefore anchor the
 * viewport/cursor to rendered line identities and remap them afterward.
 */
export function preserveViewportAcrossHistoryMutation(state: RenderState, mutate: () => void): void {
  markRelayout(state);
  if (mutateAtBottom(state, mutate)) return;
  preserveViewportAcrossHistoryMutationFromRow(state, mutate, (oldViewStart) => oldViewStart);
}

/**
 * Switch the view's depth (Ctrl+O, Ctrl+I, Ctrl+Shift+I) keeping the place:
 * a top row or cursor in work the new view folds away lands on the nearest
 * row it still shows, after it (else before it).
 */
export function preserveViewportAcrossViewChange(state: RenderState, mutate: () => void): void {
  markRelayout(state);
  if (mutateAtBottom(state, mutate)) return;
  preserveViewportAcrossHistoryMutationFromRow(state, mutate, (oldViewStart) => oldViewStart, false, true);
}

type HistoryMutationViewportAnchor = (
  oldViewStart: number,
  oldRender: Pick<ReturnType<typeof buildMessageLines>, "lines" | "lineAnchors">,
  messageAreaHeight: number,
) => number;

function preserveViewportAcrossHistoryMutationFromRow(
  state: RenderState,
  mutate: () => void,
  selectViewportAnchorRow: HistoryMutationViewportAnchor,
  useRenderedHistory = false,
  sameObjects = false,
): { width: number; result: BuildMessageLinesResult } | undefined {
  const { messageAreaHeight } = state.layout;
  if (messageAreaHeight <= 0) {
    mutate();
    return;
  }

  const sidebarW = state.sidebar.open ? SIDEBAR_WIDTH : 0;
  const chatW = Math.max(1, state.cols - sidebarW);
  // A page can arrive before the loading-spinner frame is painted. Cursor
  // coordinates still refer to the last rendered rows, not a fresh projection
  // with an extra loading row inserted ahead of them.
  const oldRender = useRenderedHistory && state.historyLines.length > 0
    ? { lines: state.historyLines, lineAnchors: state.historyLineAnchors }
    : buildMessageLines(state, chatW);
  const oldViewStart = getViewStartFor(oldRender.lines.length, messageAreaHeight, state.scrollOffset);
  const selectedAnchorRow = selectViewportAnchorRow(oldViewStart, oldRender, messageAreaHeight);
  const oldViewportAnchorRow = Math.max(
    oldViewStart,
    Math.min(selectedAnchorRow, Math.max(oldViewStart, oldRender.lines.length - 1)),
  );
  const oldViewportAnchorOffset = oldViewportAnchorRow - oldViewStart;
  const oldCursorRow = state.historyCursor.row;
  const oldVisualAnchorRow = state.historyVisualAnchor.row;
  // A view switch with the history cursor on screen keeps the cursor's row
  // where it is on screen, also from the bottom (which would otherwise stay
  // the new view's bottom and leave the cursor out of view).
  const anchorOnCursor = sameObjects
    && state.panelFocus === "chat" && state.chatFocus === "history"
    && oldCursorRow >= oldViewStart && oldCursorRow < oldViewStart + messageAreaHeight;

  mutate();

  const newRender = buildMessageLines(state, chatW);
  const newAnchorIndex = buildAnchorIndex(newRender.lineAnchors);
  const newLineIndex = buildRenderedLineIndex(newRender.lines);
  remapSearchOrigin(state, oldRender, newRender, row =>
    remapRenderedRow(row, oldRender.lines, oldRender.lineAnchors, newRender.lines, newAnchorIndex, newLineIndex, sameObjects));

  if (anchorOnCursor) {
    const newCursorRow = remapRenderedRow(oldCursorRow, oldRender.lines, oldRender.lineAnchors, newRender.lines, newAnchorIndex, newLineIndex, sameObjects);
    const newViewStart = newCursorRow - (oldCursorRow - oldViewStart);
    state.scrollOffset = getScrollOffsetForViewStart(newRender.lines.length, messageAreaHeight, newViewStart);
  } else if (state.scrollOffset > 0) {
    const newViewportAnchorRow = remapRenderedRow(
      oldViewportAnchorRow,
      oldRender.lines,
      oldRender.lineAnchors,
      newRender.lines,
      newAnchorIndex,
      newLineIndex,
      sameObjects,
    );
    const newViewStart = newViewportAnchorRow - oldViewportAnchorOffset;
    state.scrollOffset = getScrollOffsetForViewStart(newRender.lines.length, messageAreaHeight, newViewStart);
  }

  state.historyCursor = {
    ...state.historyCursor,
    row: remapRenderedRow(oldCursorRow, oldRender.lines, oldRender.lineAnchors, newRender.lines, newAnchorIndex, newLineIndex, sameObjects),
  };
  state.historyVisualAnchor = {
    ...state.historyVisualAnchor,
    row: remapRenderedRow(oldVisualAnchorRow, oldRender.lines, oldRender.lineAnchors, newRender.lines, newAnchorIndex, newLineIndex, sameObjects),
  };

  // Prime render caches so the next frame doesn't apply the generic
  // total-line delta adjustment on top of this semantic remap.
  state.historyLines = newRender.lines;
  state.historyWrapContinuation = newRender.wrapContinuation;
  state.historyWrapJoiners = newRender.wrapJoiners;
  state.historyCopyLines = newRender.copyLines;
  state.historyMessageBounds = newRender.messageBounds;
  state.historyLineAnchors = newRender.lineAnchors;
  state.layout.totalLines = newRender.lines.length;
  return { width: chatW, result: newRender };
}

function firstMovableHistoryRowInViewport(
  oldViewStart: number,
  oldRender: Pick<ReturnType<typeof buildMessageLines>, "lines" | "lineAnchors">,
  messageAreaHeight: number,
): number {
  const viewEnd = Math.min(oldRender.lines.length, oldViewStart + messageAreaHeight);
  for (let row = oldViewStart; row < viewEnd; row++) {
    const segment = oldRender.lineAnchors[row]?.segment;
    if (segment === "history_loading" || segment === "conversation_loading") continue;
    return row;
  }
  return oldViewStart;
}

/**
 * Prepend older history without anchoring the viewport to the transient
 * loading row.
 *
 * At the oldest loaded boundary that row can occupy the top of the viewport,
 * but it does not move with the existing conversation suffix when a page is
 * inserted. Anchor the first visible conversation row at the same screen row so
 * the newly loaded page appears above it instead of replacing the viewport.
 */
export function preserveViewportAcrossHistoryPrepend(state: RenderState, mutate: () => void): void {
  const remapped = preserveViewportAcrossHistoryMutationFromRow(state, mutate, firstMovableHistoryRowInViewport, true);
  // Scrolling or navigating needs this exact full layout, including
  // between pages of a gg jump that started from the bottom.
  if (remapped && (state.scrollOffset > 0 || (state.panelFocus === "chat" && state.chatFocus === "history"))) {
    rememberHistoryRender(state, remapped.width, remapped.result);
  }
}

/**
 * Finish the live turn (message_complete, streaming_stopped) without moving
 * the rows a scrolled-up reader is looking at.
 *
 * Finishing drops the Working row and the newest step under it and swaps the
 * streamed blocks for canonical ones, above or below the viewport. Left to
 * the next frame, the render-time pin keeps only the top row's index (rows
 * removed above shifted everything up); when the history_updated that follows
 * arrives in the same read, as over /ssh, it anchored on a projection the
 * screen never showed (rows removed below shifted it down). Anchor on the
 * frame on screen instead. Following the bottom, or a response the stream
 * policy holds in place, stays with render.
 */
export function preserveViewportAcrossTurnEnd(state: RenderState, mutate: () => void): void {
  const stream = state.conversationScroll.streamingResponse;
  const placedByResponse = stream !== null && stream.mode !== "dismissed" && stream.lastScrollOffset === state.scrollOffset;
  if (state.scrollOffset <= 0 || placedByResponse || state.historyLines.length === 0) {
    mutate();
    return;
  }
  markRelayout(state);
  preserveViewportAcrossHistoryMutationFromRow(state, mutate, (oldViewStart) => oldViewStart, true);
}

/** Toggle tool output while preserving the user's semantic position in history. */
export function toggleToolOutputPreservingViewport(state: RenderState): void {
  preserveViewportAcrossViewChange(state, () => {
    state.showToolOutput = !state.showToolOutput;
  });
}
