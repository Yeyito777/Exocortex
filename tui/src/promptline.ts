/**
 * Prompt keys edit the buffer and drive completion. The painter and the
 * instruction editors need only the shared layout in promptrows.ts.
 */

import type { KeyEvent } from "./input";
import type { RenderState } from "./state";
import { clearReplyTarget } from "./chatreply";
import { resolveAction } from "./keybinds";
import { updateAutocomplete, cycleAutocomplete, tryPathComplete, type PathCompletionProvider } from "./autocomplete";
import { getSymbol } from "./symbols";
import { graphemeBoundaryAtOrAfter, nextGraphemeEnd, previousGraphemeStart } from "./graphemes";
import { sanitizePromptTextForInsertion } from "./prompttext";
import { PROMPT_TAB, promptDeleteStart, promptDeleteEnd } from "./prompttabs";
import { lineStartOf } from "./vim/buffer";
import { movePromptCursorVerticalWithCurswant } from "./promptrows";

export type PromptKeyResult =
  | { type: "handled" }
  | { type: "submit" }
  | { type: "unhandled" };

const SUBMIT: PromptKeyResult = { type: "submit" };
const HANDLED: PromptKeyResult = { type: "handled" };
const UNHANDLED: PromptKeyResult = { type: "unhandled" };

function resetPromptCurswant(state: RenderState): void {
  state.promptCurswant = null;
}

/** Handle a key event in the prompt. Returns a typed result object. */
export function handlePromptKey(
  state: RenderState,
  key: KeyEvent,
  pathCompletionProvider?: PathCompletionProvider,
): PromptKeyResult {
  const action = resolveAction(key);

  // Tab → cycle autocomplete, complete a path, or insert a four-space soft tab.
  if (key.type === "tab") {
    if (state.autocomplete) {
      cycleAutocomplete(state, 1);
    } else if (!tryPathComplete(state, pathCompletionProvider) && state.vim.mode === "insert") {
      const pos = graphemeBoundaryAtOrAfter(state.inputBuffer, state.cursorPos);
      state.inputBuffer =
        state.inputBuffer.slice(0, pos) + PROMPT_TAB + state.inputBuffer.slice(pos);
      state.cursorPos = pos + PROMPT_TAB.length;
      updateAutocomplete(state);
    }
    resetPromptCurswant(state);
    return HANDLED;
  }

  // Shift+Tab → cycle autocomplete backward
  if (key.type === "backtab") {
    if (state.autocomplete) {
      cycleAutocomplete(state, -1);
    }
    resetPromptCurswant(state);
    return HANDLED;
  }

  // Up/Down choose from the visible autocomplete popup when it is open.
  if (state.autocomplete && (key.type === "up" || key.type === "down")) {
    cycleAutocomplete(state, key.type === "down" ? 1 : -1);
    resetPromptCurswant(state);
    return HANDLED;
  }

  // Symbol keys (Ctrl+number row → F14-F24 from st)
  const sym = getSymbol(key);
  if (sym) {
    const pos = graphemeBoundaryAtOrAfter(state.inputBuffer, state.cursorPos);
    state.inputBuffer =
      state.inputBuffer.slice(0, pos) +
      sym +
      state.inputBuffer.slice(pos);
    state.cursorPos = pos + sym.length;
    resetPromptCurswant(state);
    updateAutocomplete(state);
    return HANDLED;
  }

  // Char input — in insert mode every char is typed.
  // Non-prompt actions (e.g. sidebar_next bound to Shift+J/K) are already
  // handled by focus.ts before we get here; the vim engine passthroughs all
  // chars in insert mode, so we don't gate on resolveAction.
  if (key.type === "char") {
    if (!key.char) return HANDLED;
    const text = sanitizePromptTextForInsertion(key.char);
    if (!text) return HANDLED;
    const pos = graphemeBoundaryAtOrAfter(state.inputBuffer, state.cursorPos);
    state.inputBuffer =
      state.inputBuffer.slice(0, pos) +
      text +
      state.inputBuffer.slice(pos);
    state.cursorPos = pos + text.length;
    resetPromptCurswant(state);
    updateAutocomplete(state);
    return HANDLED;
  }

  switch (action) {
    case "submit":
      state.autocomplete = null;
      return SUBMIT;

    case "newline": {
      const pos = graphemeBoundaryAtOrAfter(state.inputBuffer, state.cursorPos);
      state.inputBuffer =
        state.inputBuffer.slice(0, pos) +
        "\n" +
        state.inputBuffer.slice(pos);
      state.cursorPos = pos + 1;
      resetPromptCurswant(state);
      state.autocomplete = null;
      return HANDLED;
    }

    case "delete_back": {
      const pos = graphemeBoundaryAtOrAfter(state.inputBuffer, state.cursorPos);
      if (pos > 0) {
        const start = promptDeleteStart(state.inputBuffer, pos);
        state.inputBuffer =
          state.inputBuffer.slice(0, start) +
          state.inputBuffer.slice(pos);
        state.cursorPos = start;
      } else if (state.pendingImages.length > 0) {
        // Backspace at position 0 pops the last pending image
        state.pendingImages.pop();
      } else {
        // Then the reply the prompt carries (chatreply.ts), as in Record.
        clearReplyTarget(state);
      }
      resetPromptCurswant(state);
      updateAutocomplete(state);
      return HANDLED;
    }

    case "delete_forward": {
      const pos = graphemeBoundaryAtOrAfter(state.inputBuffer, state.cursorPos);
      if (pos < state.inputBuffer.length) {
        const end = promptDeleteEnd(state.inputBuffer, pos);
        state.inputBuffer =
          state.inputBuffer.slice(0, pos) +
          state.inputBuffer.slice(end);
        state.cursorPos = pos;
      }
      resetPromptCurswant(state);
      updateAutocomplete(state);
      return HANDLED;
    }

    case "cursor_left":
      state.cursorPos = previousGraphemeStart(state.inputBuffer, state.cursorPos);
      resetPromptCurswant(state);
      return HANDLED;

    case "cursor_right":
      state.cursorPos = nextGraphemeEnd(state.inputBuffer, state.cursorPos);
      resetPromptCurswant(state);
      return HANDLED;

    case "cursor_home": {
      state.cursorPos = lineStartOf(state.inputBuffer, state.cursorPos);
      resetPromptCurswant(state);
      return HANDLED;
    }

    case "cursor_end": {
      const nextNl = state.inputBuffer.indexOf("\n", state.cursorPos);
      state.cursorPos = nextNl === -1 ? state.inputBuffer.length : nextNl;
      // Like Vim's <End>/$: later vertical moves stick to the end of each row.
      state.promptCurswant = Infinity;
      return HANDLED;
    }

    case "cursor_up":
      return movePromptCursorVerticalWithCurswant(state, -1) ? HANDLED : UNHANDLED;

    case "cursor_down":
      return movePromptCursorVerticalWithCurswant(state, 1) ? HANDLED : UNHANDLED;

    default:
      return UNHANDLED;
  }
}

export { clearPrompt } from "./promptstate";
