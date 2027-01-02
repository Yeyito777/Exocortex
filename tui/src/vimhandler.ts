/**
 * Vim result interpreter.
 *
 * Takes a key event, runs it through the vim engine, and applies the
 * resulting state mutations (buffer edits, cursor moves, mode changes,
 * undo/redo, clipboard, visual anchoring). Returns a KeyResult for
 * the caller (focus.ts) or null if vim didn't consume the key.
 *
 * Separated from focus.ts because this is purely about interpreting
 * VimResult → RenderState, whereas focus.ts is about routing keys
 * to the right handler based on panel focus.
 */

import { promptChatRange } from "./chatrefs";
import { resetPending } from "./vim/types";
import type { KeyEvent } from "./input";
import type { RenderState } from "./state";
import { focusHistory, focusPrompt, noteUnreadMarked, sidebarChatView } from "./state";
import type { Action } from "./keybinds";
import type { KeyResult } from "./focus";
import {
  scrollUp, scrollDown,
  scrollLineUp, scrollLineDown,
  scrollHalfUp, scrollHalfDown,
  scrollPageUp, scrollPageDown,
  scrollToTop, scrollToBottom,
} from "./chat";
import { handleSidebarAction, handleSidebarScrollAction, type SidebarKeyResult } from "./sidebar";
import { processKey, copyToClipboard, pasteFromClipboard, type VimContext } from "./vim";
import { isLinewiseClipboardText } from "./vim/clipboard";
import { clampNormal, nextGraphemeEnd, previousGraphemeStart } from "./vim/buffer";
import { putLines } from "./vim/operators";
import { sanitizePromptTextForInsertion } from "./prompttext";
import { pushUndo, markInsertEntry, commitInsertSession, undo as undoFn, redo as redoFn } from "./undo";
import {
  ensureCursorVisible,
  applyHistoryAction,
  handleHistoryFind as historyFindHandler,
  handleHistoryTextObject as historyTextObjectHandler,
  handleHistoryCursorAction,
  placeAtVisibleBottom,
  scrollHalfPageWithCursor, scrollFullPageWithCursor, scrollLineWithStickyCursor,
  shiftHlCols,
} from "./historycursor";
import { movePromptCursorVerticalWithCurswant } from "./promptrows";
import { handleMessageTextObject } from "./vim/message";
import { activeHistorySurface, isAnyHistoryFocused } from "./historysurface";

export type AsyncUiMutationCallback = () => void;

/** Arrow/Home/End keys act as their Vim motions in prompt normal/visual mode. */
const PROMPT_ARROW_MOTIONS: Partial<Record<KeyEvent["type"], string>> = {
  left: "h", right: "l", up: "k", down: "j", home: "0", end: "$",
};

// ── Vim context resolver ──────────────────────────────────────────

export function getVimContext(state: RenderState): VimContext {
  if (state.panelFocus === "sidebar") return "sidebar";
  return state.chatFocus === "prompt" ? "prompt" : "history";
}

// ── Vim key processing ────────────────────────────────────────────

/**
 * Run the key through the vim engine.
 * Returns a KeyResult if vim consumed the key, or null for passthrough.
 */
export function processVimKey(
  key: KeyEvent,
  state: RenderState,
  onAsyncUiMutation?: AsyncUiMutationCallback,
): KeyResult | null {
  const context = getVimContext(state);
  const prevMode = state.vim.mode;

  const resetPromptCurswant = () => {
    if (context === "prompt") state.promptCurswant = null;
  };

  // Outside insert mode, prompt arrows are h/j/k/l/0/$ — clamped like Vim
  // and usable after an operator (d<Down>) — unless a find/replace awaits
  // its character, which a non-character key cancels.
  const arrowKey = key.type;
  const arrowMotion = context === "prompt" && prevMode !== "insert"
    && !state.vim.pendingFind && !state.vim.pendingReplace
    ? PROMPT_ARROW_MOTIONS[arrowKey]
    : undefined;
  if (arrowMotion) {
    if (arrowMotion === "0") state.vim.count = null; // else 0 extends a count
    key = { type: "char", char: arrowMotion };
  }

  // History-specific find handling: f/F/;/, operate on history lines, not prompt buffer
  if (context === "history" && state.vim.mode !== "insert") {
    if (historyFindHandler(key, state)) return { type: "handled" };
  }

  // Message text object (im/am) — intercept before engine for all contexts
  const msgResult = handleMessageTextObject(key, state, context);
  if (msgResult) return msgResult;

  // History text objects (iw, aw, i", a", vi(, etc.) — resolve against
  // history lines instead of the prompt buffer the engine receives
  if (context === "history" && state.vim.pendingTextObjectModifier) {
    const htResult = historyTextObjectHandler(key, state);
    if (htResult) return htResult;
  }

  // An inner-word selection covers the whole reference.
  if (context === "prompt" && state.vim.pendingTextObjectModifier === "i"
      && key.type === "char" && (key.char === "w" || key.char === "W")
      && prevMode === "visual") {
    const range = promptChatRange(state, state.cursorPos, state.cursorPos + 1);
    if (range) {
      resetPending(state.vim);
      state.vim.visualAnchor = range.start;
      state.cursorPos = range.end - 1;
      return { type: "handled" };
    }
  }

  state.vim.sideJump = shiftHlCols(state);
  const result = processKey(key, state.vim, context, state.inputBuffer, state.cursorPos);

  switch (result.type) {
    case "passthrough":
      return null;

    case "noop":
    case "pending":
      return { type: "handled" };

    case "cursor_move":
      if (context === "prompt" && (result.motion === "line_up" || result.motion === "line_down")) {
        const moved = movePromptCursorVerticalWithCurswant(
          state, result.motion === "line_up" ? -1 : 1, result.count ?? 1, true,
        );
        // Like insert mode, Up/Down past the prompt's first/last row scroll the chat.
        if (!moved && arrowKey === "up") scrollUp(state);
        else if (!moved && arrowKey === "down") scrollDown(state);
        // A plain k on the prompt's first row carries on up into the chat history,
        // at its visible bottom row (j on the history's last row comes back).
        else if (!moved && result.motion === "line_up" && prevMode === "normal") {
          focusHistory(state);
          state.historyCursor = placeAtVisibleBottom(state);
          state.historyCurswant = null;
        }
      } else {
        state.cursorPos = result.cursor;
        resetPromptCurswant();
        // $ keeps later j/k at the end of each line
        if (context === "prompt" && result.motion === "line_end") state.promptCurswant = Infinity;
      }
      return { type: "handled" };

    case "buffer_edit":
      if (result.mode === "insert") {
        // Commands that edit + enter insert (o, O, c, C, cc):
        // Mark insert entry with state BEFORE the edit — the entire
        // edit + insert session is one undo unit (like vim).
        markInsertEntry(state.undo, state.inputBuffer, state.cursorPos);
      } else {
        // Pure normal-mode edit (dd, x, D, etc) — standalone undo unit
        pushUndo(state.undo, state.inputBuffer, state.cursorPos);
      }
      state.inputBuffer = result.buffer;
      state.cursorPos = result.cursor;
      resetPromptCurswant();
      if (result.mode) {
        state.vim.mode = result.mode;
      } else {
        state.cursorPos = clampNormal(state.inputBuffer, state.cursorPos);
      }
      return { type: "handled" };

    case "yank": {
      const range = context === "prompt" && result.start !== undefined
        ? promptChatRange(state, result.start, result.start + result.text.length) : undefined;
      copyToClipboard(range ? state.inputBuffer.slice(range.start, range.end) : result.text, result.linewise);
      return { type: "handled" };
    }

    case "paste":
      handlePaste(result.position, result.count, state, onAsyncUiMutation);
      return { type: "handled" };

    case "visual_edit":
      if (result.mode === "insert") {
        // visual c — edit + insert is one undo unit
        markInsertEntry(state.undo, state.inputBuffer, state.cursorPos);
      } else {
        // visual d — standalone undo unit
        pushUndo(state.undo, state.inputBuffer, state.cursorPos);
      }
      state.inputBuffer = result.buffer;
      state.cursorPos = result.cursor;
      resetPromptCurswant();
      state.vim.mode = result.mode;
      if (result.yankText !== undefined) copyToClipboard(result.yankText, result.yankLinewise);
      return { type: "handled" };

    case "undo": {
      const snap = undoFn(state.undo, state.inputBuffer, state.cursorPos);
      if (snap) {
        state.inputBuffer = snap.buffer;
        state.cursorPos = clampNormal(snap.buffer, snap.cursor);
        resetPromptCurswant();
      }
      return { type: "handled" };
    }

    case "redo": {
      const snap = redoFn(state.undo, state.inputBuffer, state.cursorPos);
      if (snap) {
        state.inputBuffer = snap.buffer;
        state.cursorPos = clampNormal(snap.buffer, snap.cursor);
        resetPromptCurswant();
      }
      return { type: "handled" };
    }

    case "mode_change":
      // Commit insert session when leaving insert mode
      // (prevMode needed because engine mutates vim.mode before returning)
      if (prevMode === "insert" && result.mode !== "insert") {
        commitInsertSession(state.undo, state.inputBuffer);
      }
      state.vim.mode = result.mode;
      if (result.cursor !== undefined) {
        state.cursorPos = result.cursor;
        resetPromptCurswant();
      }
      // Mark insert entry when entering insert mode
      if (result.mode === "insert") {
        markInsertEntry(state.undo, state.inputBuffer, state.cursorPos);
      }
      // Set visual anchor for history when entering visual mode
      if ((result.mode === "visual" || result.mode === "visual-line")
          && isAnyHistoryFocused(state)) {
        const surface = activeHistorySurface(state);
        surface.setVisualAnchor({ ...surface.cursor });
      }
      // If switching to insert from sidebar/history, also focus prompt
      if (result.mode === "insert" && state.chatFocus !== "prompt") {
        state.chatFocus = "prompt";
      }
      return { type: "handled" };

    case "action":
      return handleVimAction(result.action, state);
  }
}

/** The prompt in normal mode, its cursor where it was: where j off the history's last row lands. */
function focusPromptNormal(state: RenderState): void {
  state.panelFocus = "chat";
  state.chatFocus = "prompt";
  state.vim.mode = "normal";
  state.cursorPos = clampNormal(state.inputBuffer, state.cursorPos);
  state.promptCurswant = null;
}

// ── Vim action dispatch ───────────────────────────────────────────

/** Handle an action produced by the vim engine. */
function handleVimAction(action: string, state: RenderState): KeyResult {
  // History cursor actions (including visual yank)
  if ((action as Action).startsWith("history_")) {
    const focusHistoryAfterMessageJump = state.chatFocus === "prompt"
      && (action === "history_prev_message"
        || action === "history_next_message"
        || action === "history_prev_ai_message"
        || action === "history_next_ai_message");
    if (focusHistoryAfterMessageJump) {
      state.historyCursor = placeAtVisibleBottom(state);
      state.historyCurswant = null;
    }
    // j on the chat history's last row carries on down into the prompt (k on
    // the prompt's first row goes back up), staying in normal mode.
    const downFromHistory = action === "history_down" && state.chatFocus === "history" && state.vim.mode === "normal";
    const rowBefore = state.historyCursor.row;
    const result = handleHistoryCursorAction(action as Action, state);
    if (focusHistoryAfterMessageJump) focusHistory(state);
    if (action === "history_append_selection") focusPrompt(state);
    if (downFromHistory && state.historyCursor.row === rowBefore) focusPromptNormal(state);
    return result;
  }

  switch (action) {
    case "quit":
      return { type: "quit" };
    case "focus_prompt":
      // Vim i/a in sidebar/history → focus prompt + enter insert
      focusPrompt(state);
      return { type: "handled" };
    case "nav_up":
      return handleContextNavigation("up", state);
    case "nav_down":
      return handleContextNavigation("down", state);
    case "nav_select":
    case "delete":
    case "undo_delete":
    case "redo_delete":
    case "mark":
    case "toggle_unread":
    case "pin":
    case "move_up":
    case "move_down":
    case "clone":
      return trySidebarAction(action, state);
    case "scroll_top":
    case "scroll_bottom":
      handleScrollAction(action as Action, state);
      return { type: "handled" };
    case "open_accounts":
      return { type: "open_accounts" };
    case "open_instructions":
      return { type: "open_instructions" };
    case "toggle_resources":
      return { type: "toggle_resources" };
    default:
      return { type: "handled" };
  }
}

// ── Sidebar result mapping ────────────────────────────────────────

/**
 * Dispatch an action to the sidebar if focused, mapping the result
 * to a KeyResult. Returns "handled" if sidebar isn't focused.
 */
function trySidebarAction(action: string, state: RenderState): KeyResult {
  if (state.panelFocus !== "sidebar") return { type: "handled" };
  const result = handleSidebarAction(action, state.sidebar, undefined, action === "toggle_unread" && sidebarChatView(state));
  if (result.type === "set_conversation_unread") noteUnreadMarked(state, result.convId, result.unread);
  return mapSidebarResult(result);
}

/** Map a SidebarKeyResult to a KeyResult. */
export function mapSidebarResult(result: SidebarKeyResult): KeyResult {
  switch (result.type) {
    case "select":
      return { type: "load_conversation", convId: result.convId };
    case "handled":
    case "unhandled":
      return { type: "handled" };
    default:
      // Remaining variants (delete_conversation, undo_delete, mark_conversation,
      // mute_conversation, set_conversation_unread, rename_conversation, pin_conversation, mute_folder, pin_sidebar_items, move_conversation,
      // clone_conversation) are directly valid KeyResult types — forward as-is.
      return result;
  }
}

/** Handle j/k vim actions in sidebar or history context. */
function handleContextNavigation(dir: "up" | "down", state: RenderState): KeyResult {
  if (state.panelFocus === "sidebar") {
    const result = handleSidebarAction(dir === "up" ? "nav_up" : "nav_down", state.sidebar);
    if (result.type === "select") {
      return { type: "load_conversation", convId: result.convId };
    }
    return { type: "handled" };
  }
  // History scroll
  if (isAnyHistoryFocused(state)) {
    applyHistoryAction(dir === "up" ? "history_up" : "history_down", state);
  }
  return { type: "handled" };
}

// ── Paste handling ────────────────────────────────────────────────

/**
 * Async paste from clipboard. Reads clipboard, inserts `count` copies into
 * the buffer — as whole lines below/above the cursor's line when it holds
 * our last linewise yank (yy, yj, Vy), like Vim's p/P.
 */
function handlePaste(
  position: "after" | "before",
  count: number,
  state: RenderState,
  onAsyncUiMutation?: AsyncUiMutationCallback,
): void {
  pasteFromClipboard().then((raw) => {
    // Same cleanup as a bracketed paste: no terminal controls, CRs or tabs
    const text = sanitizePromptTextForInsertion(raw);
    if (!text) return;

    pushUndo(state.undo, state.inputBuffer, state.cursorPos);
    const buf = state.inputBuffer;
    const cursor = state.cursorPos;

    if (isLinewiseClipboardText(text)) {
      const lines = text.endsWith("\n") ? text : text + "\n";
      const edit = putLines(buf, cursor, lines.repeat(count), position === "after");
      state.inputBuffer = edit.buffer;
      state.cursorPos = edit.cursor;
    } else {
      // On an empty line there is no character to put after
      const insertAt = position === "after" && buf[cursor] !== "\n" ? nextGraphemeEnd(buf, cursor) : cursor;
      const pos = Math.min(insertAt, buf.length);
      const pasted = text.repeat(count);
      state.inputBuffer = buf.slice(0, pos) + pasted + buf.slice(pos);
      // Cursor on the last pasted character
      state.cursorPos = clampNormal(state.inputBuffer, previousGraphemeStart(state.inputBuffer, pos + pasted.length));
    }
    state.promptCurswant = null;
    onAsyncUiMutation?.();
  });
}

// ── Scroll dispatch ───────────────────────────────────────────────

/**
 * Route scroll actions. When history cursor is active, uses vim-style
 * cursor-aware scrolling. Otherwise falls back to viewport-only scroll.
 */
export function handleScrollAction(action: Action, state: RenderState): void {
  const inSidebar = state.panelFocus === "sidebar" && state.sidebar.open;
  if (inSidebar) {
    handleSidebarScrollAction(action, state.sidebar, state.rows);
    return;
  }

  const inHistory = isAnyHistoryFocused(state);

  if (inHistory) {
    // Vim-style: cursor moves with scroll
    switch (action) {
      case "scroll_line_up":   scrollLineWithStickyCursor(state, 1);  return;
      case "scroll_line_down": scrollLineWithStickyCursor(state, -1); return;
      case "scroll_half_up":   scrollHalfPageWithCursor(state, 1);    return;
      case "scroll_half_down": scrollHalfPageWithCursor(state, -1);   return;
      case "scroll_page_up":   scrollFullPageWithCursor(state, 1);    return;
      case "scroll_page_down": scrollFullPageWithCursor(state, -1);   return;
      case "scroll_top": {
        const surface = activeHistorySurface(state);
        surface.setScrollOffset(Math.max(0, surface.lines.length - surface.viewportHeight));
        ensureCursorVisible(state);
        return;
      }
      case "scroll_bottom": {
        activeHistorySurface(state).setScrollOffset(0);
        ensureCursorVisible(state);
        return;
      }
    }
  }

  // Viewport-only (prompt focused, sidebar, etc.)
  switch (action) {
    case "scroll_line_up":   scrollLineUp(state);   break;
    case "scroll_line_down": scrollLineDown(state);  break;
    case "scroll_half_up":   scrollHalfUp(state);    break;
    case "scroll_half_down": scrollHalfDown(state);  break;
    case "scroll_page_up":   scrollPageUp(state);    break;
    case "scroll_page_down": scrollPageDown(state);  break;
    case "scroll_top":       scrollToTop(state);     break;
    case "scroll_bottom":    scrollToBottom(state);  break;
  }
}
