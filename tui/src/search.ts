/**
 * Chat-history search state and helpers.
 *
 * Implements vim-style / and ? search over the rendered chat history, plus a
 * small ":" command bar used for :noh.
 *
 * Both highlighting and navigation use the rendered lines. The bar accepts
 * one line of input, so a hit always lies within one row.
 */

import type { KeyEvent } from "./input";
import { graphemeBoundaryAtOrAfter, nextGraphemeEnd, previousGraphemeStart } from "./graphemes";
import type { RenderState, SearchState } from "./state";
import { focusBtw, focusHistory } from "./state";
import { ensureCursorVisible, stripAnsi, type HistoryCursor } from "./historycursor";
import { theme } from "./theme";
import { countCaseInsensitiveMatches, findCaseInsensitiveMatches } from "./searchutil";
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

interface SearchRow {
  rendered: string;
  lower: string;
  /** Only needed to map offsets when lowercasing changes the length. */
  expandedSource?: string;
}

// Retain just the rows visited while typing. Check each row as we reach it:
// a streaming render can replace rows in place.
const liveRows = new WeakMap<SearchState, SearchRow[]>();

function searchRow(rendered: string, row: number, cache?: SearchRow[]): SearchRow {
  const cached = cache?.[row];
  if (cached && cached.rendered === rendered) return cached;
  const plain = stripAnsi(rendered);
  const lower = plain.toLowerCase();
  const result = { rendered, lower, expandedSource: lower.length !== plain.length ? plain : undefined };
  if (cache) cache[row] = result;
  return result;
}

/** Stop at the first hit in reading order. Wrap once, including the starting hit last. */
function findNextMatch(
  lines: readonly string[], query: string, cursor: HistoryCursor | null, direction: SearchDirection, cache?: SearchRow[],
): HistoryCursor | null {
  if (!lines.length || !query) return null;
  const needle = query.toLowerCase();
  const forward = direction === "forward";
  let row = cursor ? Math.max(0, Math.min(cursor.row, lines.length - 1)) : forward ? 0 : lines.length - 1;
  for (let step = 0; step < lines.length + (cursor ? 1 : 0); step++) {
    const { lower, expandedSource } = searchRow(lines[row]!, row, cache);
    const start = step === 0 && cursor ? Math.max(0, cursor.col) : forward ? -1 : Infinity;
    let col: number;
    // Reject misses with the fast forward scan before a more costly reverse or Unicode search.
    if ((!forward || expandedSource !== undefined) && !lower.includes(needle)) col = -1;
    else if (expandedSource !== undefined) {
      const hits = findCaseInsensitiveMatches(expandedSource, query);
      const hit = forward ? hits.find(m => m.from > start) : hits.findLast(m => m.from < start);
      col = hit?.from ?? -1;
    } else {
      col = forward ? lower.indexOf(needle, start + 1) : start > 0 ? lower.lastIndexOf(needle, start - 1) : -1;
    }
    if (col !== -1) return { row, col };
    row = (row + (forward ? 1 : lines.length - 1)) % lines.length;
  }
  return null;
}

/**
 * Folded, the nearest match in `direction` may be in work the view hides (a
 * turn's tool calls, a notification): then switch to the Ctrl+I view, as if
 * Ctrl+I were pressed (it stays on), so the search lands on it. Returns
 * whether it switched.
 */
function showFoldedMatch(
  state: RenderState, query: string, cursor: HistoryCursor | null, direction: SearchDirection, visible: HistoryCursor | null,
): boolean {
  if (state.chatFocus === "btw" || state.showTurnWork || state.showToolOutput) return false;
  const folded = { lines: state.historyLines, lineAnchors: state.historyLineAnchors };
  const full = historyWithTurnWork(state);
  let from: HistoryCursor | null = null;
  if (cursor && folded.lines.length) {
    const row = Math.max(0, Math.min(cursor.row, folded.lines.length - 1));
    from = { row: mapHistoryRow(folded, full, row).row, col: cursor.col };
  }
  const match = findNextMatch(full.lines, query, from, direction);
  if (!match) return false;
  if (visible) {
    const mapped = mapHistoryRow(full, folded, match.row);
    // A clipped notification can have an "exact" anchor on the same logical
    // line even though the match is past its last visible wrap.
    const hits = (line: string) => countCaseInsensitiveMatches(stripAnsi(line), query);
    if (mapped.exact && full.lineAnchors[match.row]?.subIndex === folded.lineAnchors[mapped.row]?.subIndex) {
      if (mapped.row === visible.row && match.col === visible.col) return false;
      if (hits(full.lines[match.row]!) <= hits(folded.lines[mapped.row]!)) return false;
    }
    // Different views can lay out the same text under different anchors.
    // Only count hits in this ambiguous case, without collecting them all.
    const count = (lines: string[]) => lines.reduce((n, line) => n + hits(line), 0);
    if (count(full.lines) <= count(folded.lines)) return false;
  }
  preserveViewportAcrossViewChange(state, () => {
    state.showTurnWork = true;
  });
  saveTurnWorkPreference(true);
  return true;
}

function moveHistoryCursorToMatch(state: RenderState, match: HistoryCursor): void {
  activeHistorySurface(state).setCursor(match);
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

  const { lines } = activeHistorySurface(state);
  let cache = liveRows.get(search);
  if (!cache) liveRows.set(search, cache = new Array(lines.length));
  const from = search.originChatFocus === "prompt" ? null : search.savedHistoryCursor;
  const match = findNextMatch(lines, search.barInput, from, search.direction, cache);
  if (match) moveHistoryCursorToMatch(state, match);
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

  liveRows.delete(search);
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
  const cursor = () => fromPrompt ? null : activeHistorySurface(state).cursor;
  let match = findNextMatch(activeHistorySurface(state).lines, search.query, cursor(), direction, liveRows.get(search));
  if (showFoldedMatch(state, search.query, cursor(), direction, match)) {
    // Unfolding can remap the history cursor to a different row.
    match = findNextMatch(activeHistorySurface(state).lines, search.query, cursor(), direction);
  }
  if (!match) return false;

  search.highlightsVisible = true;
  focusSearchSurface(state);
  moveHistoryCursorToMatch(state, match);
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
