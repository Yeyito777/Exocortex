/**
 * Chat-history search state and helpers.
 *
 * Implements vim-style / and ? search over the rendered chat history, plus a
 * small ":" command bar used for :noh.
 *
 * Search highlighting is line-based for rendering, while navigation uses a
 * flattened virtual buffer so matches map back to the history cursor cleanly.
 */

import type { KeyEvent } from "./input";
import { graphemeBoundaryAtOrAfter, nextGraphemeEnd, previousGraphemeStart } from "./graphemes";
import type { RenderState, SearchState } from "./state";
import { focusBtw, focusHistory } from "./state";
import { ensureCursorVisible, stripAnsi } from "./historycursor";
import { theme } from "./theme";
import { findAllCaseInsensitiveMatchStarts, findCaseInsensitiveMatches, findNextSortedMatch } from "./searchutil";
import { getViewportByWidth, padRightToWidth } from "./textwidth";
import { resetPending } from "./vim/types";
import { completeHistoryForNavigation } from "./historylayout";
import { activeHistorySurface } from "./historysurface";
import { historyWithTurnWork, mapHistoryRow, preserveViewportAcrossViewChange } from "./chatscroll";
import { saveTurnWorkPreference } from "./diagnostics";
import { hasElidedBlocks } from "./events/elided-blocks";

export type SearchDirection = "forward" | "backward";
export type SearchBarMode = "search" | "command";

export type SearchKeyResult =
  | { type: "handled" }
  | { type: "abort" };

interface SearchIndex {
  lines: string[];
  buffer: string;
  lowerBuffer?: string;
  lineStarts: number[];
}

// History renders may reuse and mutate a row array. Retain a shallow
// snapshot only while typing, so streaming and reflow still invalidate it.
const liveIndexes = new WeakMap<SearchState, { rows: string[]; index: SearchIndex }>();

function buildSearchIndex(state: RenderState): SearchIndex {
  const { lines } = activeHistorySurface(state);
  const search = state.search;
  if (!search?.barOpen) return indexOf(lines);
  const cached = liveIndexes.get(search);
  if (cached && lines.length === cached.rows.length && lines.every((line, i) => line === cached.rows[i])) return cached.index;
  const index = indexOf(lines);
  liveIndexes.set(search, { rows: lines.slice(), index });
  return index;
}

function indexOf(rendered: readonly string[]): SearchIndex {
  const lines = rendered.map((line) => stripAnsi(line));
  const lineStarts: number[] = [];
  let offset = 0;

  for (let i = 0; i < lines.length; i++) {
    lineStarts.push(offset);
    offset += lines[i].length + 1; // joined newline
  }

  return { lines, buffer: lines.join("\n"), lineStarts };
}

function rowColToPos(index: SearchIndex, row: number, col: number): number {
  if (index.lines.length === 0) return 0;
  const safeRow = Math.max(0, Math.min(row, index.lines.length - 1));
  const safeCol = Math.max(0, Math.min(col, index.lines[safeRow].length));
  return index.lineStarts[safeRow] + safeCol;
}

function posToRowCol(index: SearchIndex, pos: number): { row: number; col: number } {
  if (index.lines.length === 0) return { row: 0, col: 0 };

  const clamped = Math.max(0, Math.min(pos, Math.max(0, index.buffer.length - 1)));
  let row = 0;
  for (let i = 1; i < index.lineStarts.length; i++) {
    if (index.lineStarts[i] > clamped) break;
    row = i;
  }

  const col = Math.max(0, Math.min(clamped - index.lineStarts[row], index.lines[row].length));
  return { row, col };
}

function findNextMatch(
  index: SearchIndex,
  query: string,
  fromPos: number,
  direction: SearchDirection,
): number | null {
  const text = index.lowerBuffer ??= index.buffer.toLowerCase();
  // When lowercasing changes the offsets, use the shared source mapping.
  if (text.length !== index.buffer.length) {
    return findNextSortedMatch(findAllCaseInsensitiveMatchStarts(index.buffer, query), fromPos, direction);
  }
  // A live preview needs only one hit, even if the first letter occurs
  // hundreds of thousands of times.
  const needle = query.toLowerCase();
  const forward = direction === "forward";
  let match = forward ? text.indexOf(needle, fromPos + 1) : fromPos > 0 ? text.lastIndexOf(needle, fromPos - 1) : -1;
  if (match === -1) match = forward ? text.indexOf(needle) : text.lastIndexOf(needle);
  return match === -1 ? null : match;
}

/**
 * Folded, the nearest match in `direction` may be in work the view hides (a
 * turn's tool calls, a notification): then switch to the Ctrl+I view, as if
 * Ctrl+I were pressed (it stays on), so the search lands on it. Returns
 * whether it switched.
 */
function showFoldedMatch(
  state: RenderState, query: string, cursor: { row: number; col: number } | null, direction: SearchDirection, shownMatches: number,
): boolean {
  if (state.chatFocus === "btw" || state.showTurnWork || state.showToolOutput) return false;
  const folded = { lines: state.historyLines, lineAnchors: state.historyLineAnchors };
  const full = historyWithTurnWork(state);
  const fullIndex = indexOf(full.lines);
  const matches = findAllCaseInsensitiveMatchStarts(fullIndex.buffer, query);
  if (matches.length <= shownMatches) return false;
  // A page of just tools or notices has no visible row to map from.
  if (folded.lines.length) {
    // The prompt follows the full history, including any trailing hidden work.
    let from = fullIndex.buffer.length;
    if (cursor) {
      const row = mapHistoryRow(folded, full, Math.max(0, Math.min(cursor.row, folded.lines.length - 1))).row;
      from = rowColToPos(fullIndex, row, cursor.col);
    }
    const match = findNextSortedMatch(matches, from, direction);
    if (match == null || mapHistoryRow(full, folded, posToRowCol(fullIndex, match).row).exact) return false;
  }
  preserveViewportAcrossViewChange(state, () => {
    state.showTurnWork = true;
  });
  saveTurnWorkPreference(true);
  return true;
}

function moveHistoryCursorToMatch(state: RenderState, pos: number, index: SearchIndex): void {
  activeHistorySurface(state).setCursor(posToRowCol(index, pos));
  ensureCursorVisible(state);
}

function restoreSearchOrigin(state: RenderState, search: SearchState): void {
  const surface = activeHistorySurface(state);
  surface.setScrollOffset(search.savedScrollOffset);
  surface.setCursor({ ...search.savedHistoryCursor });
}

function buildBarState(
  state: RenderState,
  barMode: SearchBarMode,
  direction: SearchDirection,
): SearchState {
  const surface = activeHistorySurface(state);
  return {
    barOpen: true,
    barMode,
    direction,
    query: state.search?.query ?? "",
    barInput: "",
    barCursorPos: 0,
    highlightsVisible: state.search?.highlightsVisible ?? false,
    savedScrollOffset: surface.scrollOffset,
    savedViewportHeight: surface.viewportHeight,
    savedHistoryCursor: { ...surface.cursor },
    originChatFocus: state.chatFocus,
  };
}

function getSearchStartPos(search: SearchState, index: SearchIndex): number {
  if (search.originChatFocus === "history" || search.originChatFocus === "btw") {
    return rowColToPos(index, search.savedHistoryCursor.row, search.savedHistoryCursor.col);
  }
  return index.buffer.length;
}

function replaceBarInput(state: RenderState, nextInput: string, nextCursorPos: number): void {
  const search = state.search;
  if (!search) return;
  search.barInput = nextInput;
  search.barCursorPos = graphemeBoundaryAtOrAfter(nextInput, nextCursorPos);
  liveSearchToNearestMatch(state);
}

function insertIntoBar(state: RenderState, text: string): void {
  const search = state.search;
  if (!search || !text) return;
  replaceBarInput(
    state,
    search.barInput.slice(0, search.barCursorPos) + text + search.barInput.slice(search.barCursorPos),
    search.barCursorPos + text.length,
  );
}

function normalizeBarPaste(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n/g, " ");
}

function executeCommand(state: RenderState, command: string): void {
  const search = state.search;
  if (!search) return;

  switch (command) {
    case "noh":
      search.highlightsVisible = false;
      break;
    default:
      break;
  }
}

function liveSearchToNearestMatch(state: RenderState): void {
  const search = state.search;
  if (!search || !search.barOpen || search.barMode !== "search") return;

  if (!search.barInput) {
    restoreSearchOrigin(state, search);
    return;
  }

  const index = buildSearchIndex(state);
  if (!index.buffer.length) return;

  const matchPos = findNextMatch(index, search.barInput, getSearchStartPos(search, index), search.direction);
  if (matchPos == null) return;

  moveHistoryCursorToMatch(state, matchPos, index);
}

export function openSearchBar(state: RenderState, direction: SearchDirection): void {
  state.searchAfterElidedLoad = null;
  resetPending(state.vim);
  if (state.chatFocus !== "btw") completeHistoryForNavigation(state);
  state.search = buildBarState(state, "search", direction);
}

export function openCommandBar(state: RenderState): void {
  state.searchAfterElidedLoad = null;
  resetPending(state.vim);
  state.search = buildBarState(state, "command", state.search?.direction ?? "forward");
}

export function closeSearchBar(state: RenderState, cancel: boolean): void {
  const search = state.search;
  if (!search) return;

  if (cancel) {
    restoreSearchOrigin(state, search);
    state.panelFocus = "chat";
    state.chatFocus = search.originChatFocus;
    state.vim.mode = "normal";
  }

  liveIndexes.delete(search);
  search.barOpen = false;
  search.barInput = "";
  search.barCursorPos = 0;
}

function focusSearchSurface(state: RenderState): void {
  // Search bars do not change chatFocus, so the current focus identifies the
  // document being searched. This also lets the shared n/N search register move
  // cleanly from chat history to BTW when the user focuses the card later.
  if (state.chatFocus === "btw" && state.btw) focusBtw(state);
  else focusHistory(state);
}

export function jumpToSearchMatch(state: RenderState, direction: SearchDirection, fromPrompt = state.chatFocus === "prompt"): boolean {
  const search = state.search;
  if (!search?.query) return false;

  // A page can still be arriving after Ctrl+I shows the first screen.
  if (state.chatFocus !== "btw" && hasElidedBlocks(state)) {
    // Enter moves focus to history before the fetch answers. Prompt searches still start at the bottom.
    state.searchAfterElidedLoad = { direction, fromPrompt };
    return true;
  }

  if (state.chatFocus !== "btw") completeHistoryForNavigation(state);
  let index = buildSearchIndex(state);
  let matches = findAllCaseInsensitiveMatchStarts(index.buffer, search.query);

  const cursor = () => fromPrompt ? null : activeHistorySurface(state).cursor;
  if (showFoldedMatch(state, search.query, cursor(), direction, matches.length)) {
    index = buildSearchIndex(state);
    matches = findAllCaseInsensitiveMatchStarts(index.buffer, search.query);
  }
  // Unfolding can remap the history cursor to a different row.
  const start = cursor();
  const matchPos = findNextSortedMatch(matches, start ? rowColToPos(index, start.row, start.col) : index.buffer.length, direction);
  if (matchPos == null) return false;

  search.highlightsVisible = true;
  focusSearchSurface(state);
  moveHistoryCursorToMatch(state, matchPos, index);
  return true;
}

export function handleSearchBarKey(state: RenderState, key: KeyEvent): SearchKeyResult {
  const search = state.search;
  if (!search?.barOpen) return { type: "handled" };

  if (key.type === "ctrl-q") return { type: "abort" };

  if (key.type === "escape") {
    closeSearchBar(state, true);
    return { type: "handled" };
  }

  if (key.type === "enter") {
    if (search.barMode === "command") {
      executeCommand(state, search.barInput.trim());
      closeSearchBar(state, false);
      return { type: "handled" };
    }

    if (search.barInput) {
      search.query = search.barInput;
      // From where the search started, so a nearer match in folded work counts.
      restoreSearchOrigin(state, search);
      if (!jumpToSearchMatch(state, search.direction)) search.highlightsVisible = true;
      focusSearchSurface(state);
    }
    closeSearchBar(state, false);
    return { type: "handled" };
  }

  if (key.type === "backspace") {
    if (search.barCursorPos > 0) {
      const start = previousGraphemeStart(search.barInput, search.barCursorPos);
      replaceBarInput(
        state,
        search.barInput.slice(0, start) + search.barInput.slice(search.barCursorPos),
        start,
      );
    } else if (search.barInput.length === 0) {
      closeSearchBar(state, true);
    }
    return { type: "handled" };
  }

  if (key.type === "delete") {
    if (search.barCursorPos < search.barInput.length) {
      replaceBarInput(
        state,
        search.barInput.slice(0, search.barCursorPos) + search.barInput.slice(nextGraphemeEnd(search.barInput, search.barCursorPos)),
        search.barCursorPos,
      );
    }
    return { type: "handled" };
  }

  if (key.type === "left") {
    search.barCursorPos = previousGraphemeStart(search.barInput, search.barCursorPos);
    return { type: "handled" };
  }

  if (key.type === "right") {
    search.barCursorPos = nextGraphemeEnd(search.barInput, search.barCursorPos);
    return { type: "handled" };
  }

  if (key.type === "home") {
    search.barCursorPos = 0;
    return { type: "handled" };
  }

  if (key.type === "end") {
    search.barCursorPos = search.barInput.length;
    return { type: "handled" };
  }

  if (key.type === "paste" && key.text) {
    insertIntoBar(state, normalizeBarPaste(key.text));
    return { type: "handled" };
  }

  if (key.type === "char" && key.char) {
    insertIntoBar(state, key.char);
    return { type: "handled" };
  }

  return { type: "handled" };
}

export function getActiveSearchQuery(state: RenderState): string | null {
  const search = state.search;
  if (!search) return null;
  if (search.barOpen && search.barMode === "search") return search.barInput || null;
  if (search.highlightsVisible && search.query) return search.query;
  return null;
}

export function findSearchMatches(text: string, query: string): { from: number; to: number }[] {
  return findCaseInsensitiveMatches(text, query);
}

export function getSearchBarViewport(search: SearchState, chatWidth: number): {
  line: string;
  cursorCol: number;
} {
  const prompt = search.barMode === "command"
    ? ":"
    : (search.direction === "forward" ? "/" : "?");
  const placeholder = search.barMode === "command" ? "command" : "search history";
  const prefix = `${theme.accent}${prompt}${theme.reset} `;
  const maxWidth = Math.max(0, chatWidth - 2);
  const viewport = getViewportByWidth(search.barInput, search.barCursorPos, maxWidth);
  const visibleText = viewport.visibleText;

  return {
    line: prefix + (visibleText
      ? padRightToWidth(visibleText, maxWidth)
      : `${theme.dim}${padRightToWidth(placeholder, maxWidth)}${theme.reset}`),
    cursorCol: 2 + viewport.cursorCol,
  };
}
