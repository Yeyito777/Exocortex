/**
 * Chat history cursor — state, dispatch, scroll, find, and visual selection.
 *
 * Pure motions live in historymotions.ts.
 * This file owns the stateful operations that depend on RenderState:
 * action dispatch, cursor-aware scrolling, find interception,
 * and visual selection extraction.
 */

import { copyRefs } from "./chatrefs";
import type { KeyEvent } from "./input";
import type { Action } from "./keybinds";
import type { RenderState } from "./state";
import { buildMessageLines } from "./conversation";
import { notificationLabel } from "./turncollapse";
import type { Message } from "./messages";
import { SIDEBAR_WIDTH } from "./sidebar";
import { getScrollOffsetForViewStart } from "./chatscroll";
import { hasOlderHistoryCursor } from "./historypagination";
import {
  ensureCursorRowVisibleInViewport,
  scrollLineWithStickyCursorInViewport,
  scrollPageWithCursorInViewport,
  scrollWithCursorInViewport,
} from "./viewportscroll";
import { copyToClipboard } from "./vim/clipboard";
import { keyString, resetPending } from "./vim/types";
import { isTextObjectKey } from "./vim/textobjects";
import { resolveHistoryTextObject } from "./historytextobjects";
import { appendPromptQuoteBlock } from "./promptstate";
import { nextGraphemeEnd } from "./graphemes";
import { findFinalAssistantTextRows } from "./historymessage";
import { activeHistorySurface, historySurfaceViewStart, type HistorySurface } from "./historysurface";
import { imageHitAt } from "./inlineimages";
import {
  stripAnsi, contentBounds, clampCol, clampCursor,
  logicalLineRange,
  charLeft, charRight, lineUp, lineDown, lineStart, lineEnd,
  bufferStart, bufferEnd,
  wordForward, wordBackward, wordEnd,
  wordForwardBig, wordBackwardBig, wordEndBig,
  findForward, findBackward,
} from "./historymotions";

// Re-export everything from historymotions so existing consumers don't break
export {
  stripAnsi, contentBounds, clampCol, clampCursor,
  logicalLineRange,
  charLeft, charRight, lineUp, lineDown, lineStart, lineEnd,
  bufferStart, bufferEnd,
  wordForward, wordBackward, wordEnd,
  wordForwardBig, wordBackwardBig, wordEndBig,
  findForward, findBackward, placeAtBottom,
} from "./historymotions";

// ── State ──────────────────────────────────────────────────────────

export interface HistoryCursor {
  row: number;
  col: number;
}

export function createHistoryCursor(): HistoryCursor {
  return { row: 0, col: 0 };
}

type RenderedMessageBound = RenderState["historyMessageBounds"][number];

function getUserMessageBounds(surface: HistorySurface): RenderedMessageBound[] {
  return surface.messageBounds.filter((bound) => {
    // A notification folded into its turn's work row has no rows to stop on.
    if (bound.role !== "user" || bound.contentEnd <= bound.contentStart) return false;
    const owner = surface.lineAnchors[bound.contentStart]?.owner as Message | undefined;
    // Brace navigation is a shortcut through prompts the human actually wrote
    // (or relayed, or a parent conversation sent). Notifications do not become stops.
    return !(owner?.role === "user" && notificationLabel(owner) !== null);
  });
}

type RenderedAIResponseBound = RenderedMessageBound & { responseStart: number };

/** The first row of a sent message's text (under its quote, if any), or -1. */
function sentMessageStart(surface: HistorySurface, bound: RenderedMessageBound): number {
  for (let row = bound.contentStart; row < bound.contentEnd; row++) {
    if (surface.lineAnchors[row]?.segment === "sent_message") return row;
  }
  return -1;
}

function getAIResponseBounds(surface: HistorySurface): RenderedAIResponseBound[] {
  const responses: RenderedAIResponseBound[] = [];
  for (const bound of surface.messageBounds) {
    // In the chat the replies are sent messages (send_user_message).
    if (bound.role === "system") {
      const start = sentMessageStart(surface, bound);
      if (start >= 0) responses.push({ ...bound, responseStart: start });
      continue;
    }
    if (bound.role !== "assistant") continue;
    const finalText = findFinalAssistantTextRows(surface, bound.contentStart, bound.contentEnd);
    if (finalText) responses.push({ ...bound, responseStart: finalText.startRow });
  }
  return responses;
}

function isMessageNavigationAction(action: Action): boolean {
  return action === "history_prev_message"
    || action === "history_next_message"
    || action === "history_prev_ai_message"
    || action === "history_next_ai_message";
}

/**
 * Prompt-focused message navigation has no visible history cursor to start from.
 * Start at the visible bottom, matching where explicitly focusing history would
 * place the cursor. Backward jumps use the position just after that row so a
 * message beginning on the bottom edge is included.
 */
function messageNavigationOriginRow(action: Action, state: RenderState, surface: HistorySurface, cursorRow: number): number {
  if (state.chatFocus !== "prompt" || !isMessageNavigationAction(action)) return cursorRow;
  if (surface.viewportHeight <= 0 || surface.lines.length === 0) return cursorRow;

  const viewStart = historySurfaceViewStart(surface);
  const viewEnd = Math.min(
    surface.lines.length - 1,
    viewStart + surface.viewportHeight - 1,
  );
  const movingBackward = action === "history_prev_message" || action === "history_prev_ai_message";
  return movingBackward ? viewEnd + 1 : viewEnd;
}

function jumpHistoryCursorToRow(surface: HistorySurface, row: number): void {
  surface.setCursor({ row, col: clampCol(0, surface.lines, row) });
  surface.setCurswant(null);
}

function isRowWithinBound(row: number, bound: RenderedMessageBound): boolean {
  return row >= bound.start && row < bound.end;
}

function resetHistoryCurswant(surface: HistorySurface): void {
  surface.setCurswant(null);
}

/**
 * h/l on a row of a strip of thumbnails: the cursor steps a whole thumbnail
 * (or onto the `› +N` label), landing on its left edge, so each press selects
 * the next image instead of crawling cell by cell across it. Null when the row
 * holds no strip; at either end it stays put.
 */
export function stripStep(surface: Pick<HistorySurface, "cursor" | "lines" | "lineAnchors">, direction: -1 | 1): HistoryCursor | null {
  const cur = surface.cursor;
  const hits = surface.lineAnchors[cur.row]?.openImages;
  if (!hits || hits.length < 2) return null;
  const { end } = contentBounds(stripAnsi(surface.lines[cur.row] ?? ""));
  // The `› +N` label sits on one row only; elsewhere its columns are trimmed away.
  const starts = hits.map(hit => hit.start).filter(start => start <= end).sort((a, b) => a - b);
  const current = imageHitAt(hits, cur.col)?.start ?? cur.col;
  const target = direction > 0
    ? starts.find(start => start > current)
    : [...starts].reverse().find(start => start < current) ?? starts[0];
  return { row: cur.row, col: target ?? cur.col };
}

function moveHistoryLine(surface: HistorySurface, direction: -1 | 1): void {
  const desiredCol = surface.curswant ?? surface.cursor.col;
  surface.setCursor(direction < 0
    ? lineUp(surface.cursor, surface.lines, desiredCol)
    : lineDown(surface.cursor, surface.lines, desiredCol));
  surface.setCurswant(desiredCol);
}

/** Shift+J/K's rows: a quarter of Ctrl+U/Ctrl+D's floor(height / 2) (an eighth of a page), at least 1. */
export function shiftJkRows(viewportHeight: number): number {
  return Math.max(1, Math.floor(Math.floor(viewportHeight / 2) / 4));
}

/**
 * Shift+K / Shift+J — the cursor moves a quarter of Ctrl+U/Ctrl+D's half page
 * (an eighth of a page), keeping its column like j/k. Like that many j/k presses, the
 * view stays put while the cursor is inside it and scrolls just enough to
 * follow it past the top or bottom edge. `dir`: positive = up, negative = down.
 */
function moveHistoryShiftJk(surface: HistorySurface, dir: number): void {
  const desiredCol = surface.curswant ?? surface.cursor.col;
  const last = Math.max(0, surface.lines.length - 1);
  const row = Math.max(0, Math.min(last, surface.cursor.row - dir * shiftJkRows(surface.viewportHeight)));
  surface.setCursor({ row, col: clampCol(desiredCol, surface.lines, row) });
  surface.setCurswant(desiredCol);
}

// ── Dispatch ───────────────────────────────────────────────────────

/**
 * Apply a history cursor action to state.
 * Returns true if the action was handled.
 */
export function applyHistoryAction(action: Action, state: RenderState): boolean {
  state.pendingHistoryNavigation = null;
  // Prompt-focused jumps can run before the deferred suffix has been rendered.
  // Materialize the loaded window first; suffix rows keep their bottom offsets.
  if (activeHistorySurface(state).kind === "chat" && state.deferredHistoryRender
      && !state.deferredHistoryRender.complete) {
    const rendered = buildMessageLines(state, Math.max(1, state.cols - (state.sidebar.open ? SIDEBAR_WIDTH : 0)));
    const delta = rendered.lines.length - state.historyLines.length;
    state.historyCursor = { ...state.historyCursor, row: state.historyCursor.row + delta };
    state.historyVisualAnchor = { ...state.historyVisualAnchor, row: state.historyVisualAnchor.row + delta };
    state.historyLines = rendered.lines;
    state.historyWrapContinuation = rendered.wrapContinuation;
    state.historyWrapJoiners = rendered.wrapJoiners;
    state.historyCopyLines = rendered.copyLines;
    state.historyMessageBounds = rendered.messageBounds;
    state.historyLineAnchors = rendered.lineAnchors;
    state.layout.totalLines = rendered.lines.length;
    state.deferredHistoryRender = null;
  }
  const surface = activeHistorySurface(state);
  const lines = surface.lines;
  const cur = surface.cursor;

  const defer = () => {
    if (surface.kind === "chat" && state.convId && hasOlderHistoryCursor(state)) {
      state.pendingHistoryNavigation = action;
      return true;
    }
    return false;
  };

  if (lines.length === 0) {
    if (action === "history_prev_message" || action === "history_prev_ai_message" || action === "history_gg") defer();
    return true;
  }

  const wrapCont = surface.wrapContinuation;
  const navigationRow = messageNavigationOriginRow(action, state, surface, cur.row);

  switch (action) {
    case "history_left":    surface.setCursor(stripStep(surface, -1) ?? charLeft(cur, lines, wrapCont)); resetHistoryCurswant(surface); break;
    case "history_right":   surface.setCursor(stripStep(surface, 1) ?? charRight(cur, lines, wrapCont)); resetHistoryCurswant(surface); break;
    case "history_up":      moveHistoryLine(surface, -1); break;
    case "history_down":    moveHistoryLine(surface, 1); break;
    case "history_half_up":   moveHistoryShiftJk(surface, 1); break;
    case "history_half_down": moveHistoryShiftJk(surface, -1); break;
    case "history_w":       surface.setCursor(wordForward(cur, lines)); resetHistoryCurswant(surface); break;
    case "history_b":       surface.setCursor(wordBackward(cur, lines)); resetHistoryCurswant(surface); break;
    case "history_e":       surface.setCursor(wordEnd(cur, lines)); resetHistoryCurswant(surface); break;
    case "history_W":       surface.setCursor(wordForwardBig(cur, lines)); resetHistoryCurswant(surface); break;
    case "history_B":       surface.setCursor(wordBackwardBig(cur, lines)); resetHistoryCurswant(surface); break;
    case "history_E":       surface.setCursor(wordEndBig(cur, lines)); resetHistoryCurswant(surface); break;
    case "history_0":       surface.setCursor(lineStart(cur, lines, wrapCont)); resetHistoryCurswant(surface); break;
    case "history_dollar":  surface.setCursor(lineEnd(cur, lines, wrapCont)); resetHistoryCurswant(surface); break;
    case "history_gg":
      if (!defer()) { surface.setCursor(bufferStart(lines)); resetHistoryCurswant(surface); }
      break;
    case "history_G":       surface.setCursor(bufferEnd(lines)); resetHistoryCurswant(surface); break;
    case "history_prev_message": {
      const bounds = getUserMessageBounds(surface);
      // Jump only among human-authored user messages.
      // Pressing { inside a user message goes to its start; pressing {
      // at that start goes to the previous user message's start.
      let target = -1;
      for (let i = bounds.length - 1; i >= 0; i--) {
        if (bounds[i].contentStart < navigationRow) { target = i; break; }
      }
      if (target >= 0) jumpHistoryCursorToRow(surface, bounds[target].contentStart);
      else defer();
      break;
    }
    case "history_next_message": {
      const bounds = getUserMessageBounds(surface);
      if (bounds.length === 0) break;
      // Jump only among human-authored user-message starts.
      // Pressing } moves to the next user-message start; if the cursor is
      // anywhere inside the last user message, jump to the conversation bottom.
      let target = -1;
      for (let i = 0; i < bounds.length; i++) {
        if (bounds[i].contentStart > navigationRow) { target = i; break; }
      }
      if (target >= 0) {
        jumpHistoryCursorToRow(surface, bounds[target].contentStart);
      } else {
        const lastBound = bounds[bounds.length - 1];
        if (isRowWithinBound(navigationRow, lastBound)) {
          surface.setCursor(bufferEnd(lines));
          resetHistoryCurswant(surface);
        }
      }
      break;
    }
    case "history_prev_ai_message": {
      const bounds = getAIResponseBounds(surface);
      let target = -1;
      for (let i = bounds.length - 1; i >= 0; i--) {
        if (bounds[i].responseStart < navigationRow) { target = i; break; }
      }
      if (target >= 0) jumpHistoryCursorToRow(surface, bounds[target].responseStart);
      else defer();
      break;
    }
    case "history_next_ai_message": {
      const bounds = getAIResponseBounds(surface);
      let target = -1;
      for (let i = 0; i < bounds.length; i++) {
        if (bounds[i].responseStart > navigationRow) { target = i; break; }
      }
      if (target >= 0) {
        jumpHistoryCursorToRow(surface, bounds[target].responseStart);
      } else {
        // Unlike forward user-message navigation, ] always falls through to
        // the conversation end when there is no later AI response text.
        surface.setCursor(bufferEnd(lines));
        resetHistoryCurswant(surface);
      }
      break;
    }
    case "history_yy":      return true; // caller handles clipboard
    default:                return false;
  }

  ensureCursorVisible(state);
  return true;
}

/** Called only after a matching page has remapped the cursor to its old content. */
export function resumeHistoryNavigation(state: RenderState): void {
  const action = state.pendingHistoryNavigation;
  state.pendingHistoryNavigation = null;
  if (action && state.panelFocus === "chat" && state.chatFocus === "history") {
    applyHistoryAction(action, state);
  }
}

// ── Cursor-aware scrolling (vim-style) ─────────────────────────────

/**
 * Ctrl+U / Ctrl+D — scroll half page AND move cursor by the same amount.
 * If there aren't enough lines, cursor takes the remainder.
 * `dir`: positive = up, negative = down.
 */
export function scrollHalfPageWithCursor(state: RenderState, dir: number): void {
  const amount = Math.floor(activeHistorySurface(state).viewportHeight / 2);
  scrollHistoryViewportWithCursor(state, dir, amount);
}

/**
 * Ctrl+B / Ctrl+F — Vim-style page scroll with cursor placed at the edge of the new page.
 */
export function scrollFullPageWithCursor(state: RenderState, dir: number): void {
  const surface = activeHistorySurface(state);
  const totalLines = surface.lines.length;
  if (totalLines === 0) return;

  const messageAreaHeight = surface.viewportHeight;
  const next = scrollPageWithCursorInViewport({
    totalLines,
    viewportHeight: messageAreaHeight,
    viewStart: historySurfaceViewStart(surface),
    cursorRow: surface.cursor.row,
  }, dir);

  surface.setCursor(clampCursor({ row: next.cursorRow, col: surface.cursor.col }, surface.lines));
  surface.setScrollOffset(getScrollOffsetForViewStart(totalLines, messageAreaHeight, next.viewStart));
}

/** Apply the shared cursor-aware page scroll logic to chat history's inverted scrollOffset. */
function scrollHistoryViewportWithCursor(state: RenderState, dir: number, amount: number): void {
  const surface = activeHistorySurface(state);
  const totalLines = surface.lines.length;
  if (totalLines === 0) return;

  const messageAreaHeight = surface.viewportHeight;
  const next = scrollWithCursorInViewport({
    totalLines,
    viewportHeight: messageAreaHeight,
    viewStart: historySurfaceViewStart(surface),
    cursorRow: surface.cursor.row,
  }, dir, amount);

  surface.setCursor(clampCursor({ row: next.cursorRow, col: surface.cursor.col }, surface.lines));
  surface.setScrollOffset(getScrollOffsetForViewStart(totalLines, messageAreaHeight, next.viewStart));
}

/**
 * Ctrl+E / Ctrl+Y — scroll viewport by 1 line, cursor stays on
 * same BUFFER LINE (sticks to the line). Only moves cursor if
 * it would go off-screen (clamped to nearest visible edge).
 * `dir`: positive = up (Ctrl+Y), negative = down (Ctrl+E).
 */
export function scrollLineWithStickyCursor(state: RenderState, dir: number): void {
  const surface = activeHistorySurface(state);
  const totalLines = surface.lines.length;
  if (totalLines === 0) return;

  const messageAreaHeight = surface.viewportHeight;
  const next = scrollLineWithStickyCursorInViewport({
    totalLines,
    viewportHeight: messageAreaHeight,
    viewStart: historySurfaceViewStart(surface),
    cursorRow: surface.cursor.row,
  }, dir);

  surface.setCursor(clampCursor({ row: next.cursorRow, col: surface.cursor.col }, surface.lines));
  surface.setScrollOffset(getScrollOffsetForViewStart(totalLines, messageAreaHeight, next.viewStart));
}

// ── Find interception for history ────────────────────────────────

/**
 * Handle f/F/;/, for history context. Returns true if the key was a find key
 * and was handled. Returns false if the key is not a find — caller should
 * fall through to the engine.
 */
export function handleHistoryFind(key: KeyEvent, state: RenderState): boolean {
  const vim = state.vim;
  const surface = activeHistorySurface(state);
  const lines = surface.lines;

  // Resolve pending find — waiting for the target character
  if (vim.pendingFind) {
    if (key.type !== "char" || !key.char) { vim.pendingFind = null; return true; }
    const dir = vim.pendingFind;
    vim.lastFind = { char: key.char, direction: dir };
    vim.pendingFind = null;
    surface.setCursor(dir === "f" || dir === "t"
      ? findForward(surface.cursor, lines, key.char)
      : findBackward(surface.cursor, lines, key.char));
    resetHistoryCurswant(surface);
    ensureCursorVisible(state);
    return true;
  }

  // Initiate find
  if (key.type === "char" && (key.char === "f" || key.char === "F")) {
    vim.pendingFind = key.char as "f" | "F";
    return true;
  }

  // Repeat last find
  if (key.type === "char" && (key.char === ";" || key.char === ",")) {
    // Visual `;` has a history-specific keymap action. Let the vim engine
    // dispatch it instead of treating it as repeat-find.
    if (key.char === ";" && (vim.mode === "visual" || vim.mode === "visual-line")) {
      return false;
    }
    if (!vim.lastFind) return true;
    // History has no till motions; a prompt t/T repeats as f/F here.
    const lastForward = vim.lastFind.direction === "f" || vim.lastFind.direction === "t";
    surface.setCursor(lastForward === (key.char === ";")
      ? findForward(surface.cursor, lines, vim.lastFind.char)
      : findBackward(surface.cursor, lines, vim.lastFind.char));
    resetHistoryCurswant(surface);
    ensureCursorVisible(state);
    return true;
  }

  return false;
}

// ── History text objects ──────────────────────────────────────────

/**
 * Handle standard text objects (iw, aw, iW, aW, i", a", i(, etc.)
 * in history context.
 *
 * Intercepts before the vim engine so text objects resolve against
 * logical history text (including display wraps), not the prompt buffer
 * that the engine receives.
 *
 * Returns { type: "handled" } if the key was consumed, null to
 * fall through to the engine.
 */
export function handleHistoryTextObject(
  key: KeyEvent,
  state: RenderState,
): { type: "handled" } | null {
  const vim = state.vim;
  const ks = keyString(key);
  if (!ks || !vim.pendingTextObjectModifier || !isTextObjectKey(ks)) return null;

  const modifier = vim.pendingTextObjectModifier;
  vim.pendingTextObjectModifier = null;

  const surface = activeHistorySurface(state);
  const range = resolveHistoryTextObject(surface, modifier, ks);
  if (!range) {
    resetPending(vim);
    return { type: "handled" };
  }

  const inVisual = vim.mode === "visual" || vim.mode === "visual-line";

  if (inVisual) {
    // Snap visual selection to the text object range
    surface.setVisualAnchor(range.start);
    surface.setCursor(range.end); // inclusive
    resetPending(vim);
    resetHistoryCurswant(surface);
    ensureCursorVisible(state);
    return { type: "handled" };
  }

  // Operator mode (yank only — history is read-only)
  if (vim.pendingOperator === "yank") {
    const text = extractHistoryCharwiseSelection(surface, range.start, range.end);
    if (text) copyToClipboard(text);
  }

  resetPending(vim);
  return { type: "handled" };
}

// ── Visual selection extraction ─────────────────────────────────

function normalizeHistorySelection(anchor: HistoryCursor, cursor: HistoryCursor): {
  start: HistoryCursor;
  end: HistoryCursor;
} {
  const forward = anchor.row < cursor.row
    || (anchor.row === cursor.row && anchor.col <= cursor.col);
  return {
    start: forward ? anchor : cursor,
    end: forward ? cursor : anchor,
  };
}

function extractHistoryCharwiseSelection(
  surface: HistorySurface,
  start: HistoryCursor,
  end: HistoryCursor,
): string {
  const lines = surface.lines;
  const wrapCont = surface.wrapContinuation;
  const wrapJoiners = surface.wrapJoiners;
  if (start.row === end.row) {
    const plain = stripAnsi(lines[start.row] ?? "");
    return copyLineSlice(surface, start.row, start.col, nextGraphemeEnd(plain, end.col)) ?? "";
  }

  const result: string[] = [];
  const copiedUnits = new Set<object>();
  for (let r = start.row; r <= end.row; r++) {
    // A unit (a display-math image) copies whole, once, from the first row touched.
    const unit = surface.copyLines?.[r]?.atomic;
    if (unit) {
      if (copiedUnits.has(unit)) continue;
      copiedUnits.add(unit);
    }
    const plain = stripAnsi(lines[r] ?? "");
    const { start: lineStart, end: lineEnd } = contentBounds(plain);
    const sliceStart = r === start.row ? start.col : lineStart;
    const sliceEnd = r === end.row
      ? nextGraphemeEnd(plain, end.col)
      : nextGraphemeEnd(plain, lineEnd);
    const text = copyLineSlice(surface, r, sliceStart, sliceEnd, r === start.row);
    if (text == null) continue;

    if (r === start.row || !wrapCont[r] || result.length === 0) {
      result.push(text);
    } else if (text) {
      result[result.length - 1] += `${wrapJoiners[r] ?? " "}${text}`;
    }
  }

  return result.join("\n");
}

/** Extract the selected text from history in visual/visual-line mode. */
export function getHistoryVisualSelection(state: RenderState): string {
  const surface = activeHistorySurface(state);
  const lines = surface.lines;
  const wrapCont = surface.wrapContinuation;
  const wrapJoiners = surface.wrapJoiners;
  const { start, end } = normalizeHistorySelection(surface.visualAnchor, surface.cursor);

  let startRow = start.row;
  let endRow = end.row;

  if (state.vim.mode === "visual-line") {
    // Expand to logical line groups
    if (wrapCont.length > 0) {
      startRow = logicalLineRange(startRow, wrapCont).first;
      endRow = logicalLineRange(endRow, wrapCont).last;
    }
    return joinLogicalLines(lines, wrapCont, startRow, endRow, wrapJoiners, surface.copyLines);
  }

  return extractHistoryCharwiseSelection(surface, start, end);
}

// ── History cursor action dispatch (yank, visual yank, motions) ───

/**
 * Handle a history cursor action. Dispatches yank/visual-yank and
 * delegates motion actions to applyHistoryAction.
 * Returns a KeyResult-compatible object.
 */
export function handleHistoryCursorAction(
  action: Action,
  state: RenderState,
): { type: "handled" } {
  const surface = activeHistorySurface(state);
  if (action === "history_yy") {
    const wrapCont = surface.wrapContinuation;
    const curRow = surface.cursor.row;
    const { first, last } = wrapCont.length > 0
      ? logicalLineRange(curRow, wrapCont)
      : { first: curRow, last: curRow };
    const plain = joinLogicalLines(surface.lines, wrapCont, first, last, surface.wrapJoiners, surface.copyLines);
    if (plain) copyToClipboard(plain);
    ensureCursorVisible(state);
    return { type: "handled" };
  }

  if (action === "history_visual_yank") {
    const text = getHistoryVisualSelection(state);
    if (text) copyToClipboard(text);
    state.vim.mode = "normal";
    ensureCursorVisible(state);
    return { type: "handled" };
  }

  if (action === "history_append_selection") {
    appendPromptQuoteBlock(state, getHistoryVisualSelection(state));
    state.vim.mode = "normal";
    resetPending(state.vim);
    ensureCursorVisible(state);
    return { type: "handled" };
  }

  applyHistoryAction(action, state);
  return { type: "handled" };
}

/**
 * Join visual rows into text, respecting wrap continuations.
 * Continuation rows reinsert their recorded wrap separator (usually a space,
 * but empty for hard-broken tokens like long paths/URLs).
 * Non-continuation rows start a new \n-delimited line.
 */
export function joinLogicalLines(
  lines: string[],
  wrapCont: boolean[],
  startRow: number,
  endRow: number,
  wrapJoiners: string[] = [],
  copyLines: RenderState["historyCopyLines"] = [],
): string {
  const parts: string[] = [];
  for (let r = startRow; r <= endRow; r++) {
    const text = wholeCopyLine(lines, copyLines, r, r === startRow);
    if (text == null) continue;
    if (r === startRow || !wrapCont[r] || parts.length === 0) {
      parts.push(text);
    } else {
      const joiner = wrapJoiners[r] ?? " ";
      parts[parts.length - 1] += (text ? joiner + text : "");
    }
  }
  return parts.join("\n");
}

function wholeCopyLine(
  lines: string[],
  copyLines: RenderState["historyCopyLines"],
  row: number,
  firstRow: boolean,
): string | null {
  const projection = copyLines?.[row] ?? null;
  if (projection?.skip) return null;
  if (projection?.source !== undefined) return projection.source;
  if (projection?.refs) return copyRefs(projection.text, projection.refs, 0, projection.text.length, firstRow);
  if (projection) return projection.text;
  return stripAnsi(lines[row] ?? "").trim();
}

function copyLineSlice(
  surface: HistorySurface,
  row: number,
  startCol: number,
  endCol: number,
  firstRow = true,
): string | null {
  const projection = surface.copyLines?.[row] ?? null;
  if (projection?.skip) return null;
  if (projection?.atomic) return projection.text;
  if (projection) {
    const start = Math.max(0, Math.min(projection.text.length, startCol - projection.displayStart));
    const end = Math.max(0, Math.min(projection.text.length, endCol - projection.displayStart));
    if (projection.refs) return copyRefs(projection.text, projection.refs, start, end, firstRow);
    return projection.text.slice(start, end);
  }

  const plain = stripAnsi(surface.lines[row] ?? "");
  return plain.slice(startCol, endCol);
}

/**
 * Place the cursor at the bottom of the currently *visible* viewport.
 * Unlike placeAtBottom (which always targets the absolute last line),
 * this respects scrollOffset so the user doesn't lose their scroll position.
 */
export function placeAtVisibleBottom(state: RenderState): HistoryCursor {
  const surface = activeHistorySurface(state);
  const lines = surface.lines;
  if (lines.length === 0) return { row: 0, col: 0 };

  const messageAreaHeight = surface.viewportHeight;

  const viewStart = historySurfaceViewStart(surface);
  const viewEnd = Math.min(lines.length - 1, viewStart + messageAreaHeight - 1);

  return { row: viewEnd, col: clampCol(0, lines, viewEnd) };
}

/** Adjust scrollOffset so the cursor row is within the visible message area. */
export function ensureCursorVisible(state: RenderState): void {
  const surface = activeHistorySurface(state);
  const totalLines = surface.lines.length;
  const messageAreaHeight = surface.viewportHeight;
  const next = ensureCursorRowVisibleInViewport({
    totalLines,
    viewportHeight: messageAreaHeight,
    viewStart: historySurfaceViewStart(surface),
    cursorRow: surface.cursor.row,
  });
  surface.setScrollOffset(getScrollOffsetForViewStart(totalLines, messageAreaHeight, next.viewStart));
}
