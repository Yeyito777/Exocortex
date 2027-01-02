import { describe, expect, test } from "bun:test";
import { buildMessageLines } from "./conversation";
import { handleFocusedKey } from "./focus";
import { createInitialState, type RenderState } from "./state";

// Shift+H / Shift+L: h / l, an eighth of the chat's width at a time.

const text = Array.from({ length: 60 }, (_, i) => `word${i}`).join(" ");

function press(state: RenderState, keys: string): void {
  for (const char of keys) handleFocusedKey({ type: "char", char }, state);
}

function at(focus: "prompt" | "history"): RenderState {
  const state = createInitialState();
  state.cols = 80;
  state.rows = 40;
  state.convId = "side-jump";
  state.sidebar.open = false;
  state.panelFocus = "chat";
  state.chatFocus = focus;
  state.vim.mode = "normal";
  state.layout.chatWidth = 80;
  state.layout.messageAreaHeight = 20;
  return state;
}

describe("Shift+H / Shift+L in the prompt", () => {
  function prompt(buffer: string, cursor = 0): RenderState {
    const state = at("prompt");
    state.inputBuffer = buffer;
    state.cursorPos = cursor;
    return state;
  }

  test("move an eighth of the width and stop at the line's ends", () => {
    const state = prompt(`${text}\nbelow`);
    press(state, "L");
    expect(state.cursorPos).toBe(10);
    press(state, "3L");
    expect(state.cursorPos).toBe(40);
    press(state, "H");
    expect(state.cursorPos).toBe(30);
    press(state, "9H");
    expect(state.cursorPos).toBe(0);
    press(state, "99L");
    expect(state.cursorPos).toBe(text.length - 1);
    expect(state.inputBuffer).toBe(`${text}\nbelow`);
  });

  test("extend a selection and follow an operator", () => {
    const state = prompt("0123456789abcdefghij");
    press(state, "vL");
    expect([state.vim.visualAnchor, state.cursorPos]).toEqual([0, 10]);
    const deleting = prompt("0123456789abcdefghij");
    press(deleting, "dL");
    expect(deleting.inputBuffer).toBe("abcdefghij");
    press(deleting, "l");
    expect(deleting.cursorPos).toBe(1);
  });

  test("type as letters in insert mode", () => {
    const state = prompt("");
    state.vim.mode = "insert";
    press(state, "HL");
    expect(state.inputBuffer).toBe("HL");
  });
});

describe("Shift+H / Shift+L in the history", () => {
  function history(): RenderState {
    const state = at("history");
    state.messages = [
      { role: "user", text: "go", metadata: null },
      { role: "assistant", blocks: [{ type: "text", text }], metadata: null },
    ];
    const rendered = buildMessageLines(state, state.cols);
    state.historyLines = rendered.lines;
    state.historyWrapContinuation = rendered.wrapContinuation;
    state.historyWrapJoiners = rendered.wrapJoiners;
    state.historyCopyLines = rendered.copyLines;
    state.historyMessageBounds = rendered.messageBounds;
    state.historyLineAnchors = rendered.lineAnchors;
    state.layout.totalLines = rendered.lines.length;
    const row = rendered.lines.findIndex(line => line.includes("word0"));
    state.historyCursor = { row, col: 0 };
    press(state, "0");
    return state;
  }

  test.each(["", "v"])("land where ten presses of h / l do (after %p)", (before) => {
    const far = history(), near = history();
    press(far, before);
    press(near, before);
    for (let i = 0; i < 12; i++) {
      press(far, "L");
      press(near, "l".repeat(10));
      expect(far.historyCursor).toEqual(near.historyCursor);
    }
    expect(far.historyCursor.row).toBeGreaterThan(history().historyCursor.row);
    for (let i = 0; i < 20; i++) press(far, "H");
    expect(far.historyCursor).toEqual(history().historyCursor);
  });
});
