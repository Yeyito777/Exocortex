import { describe, expect, test } from "bun:test";
import { buildMessageLines } from "./conversation";
import { handleFocusedKey } from "./focus";
import type { Message } from "./messages";
import { createInitialState, type RenderState } from "./state";

// k on the prompt's first row carries on up into the chat history, at its
// visible bottom; j on the history's last row comes back down to the prompt.

const k = { type: "char" as const, char: "k" };
const j = { type: "char" as const, char: "j" };
const up = { type: "up" as const };

function chat(promptText = ""): RenderState {
  const state = createInitialState();
  state.cols = 80;
  state.rows = 40;
  state.convId = "jk";
  state.sidebar.open = false;
  state.showTurnWork = false;
  state.layout.messageAreaHeight = 20;
  state.messages = [
    { role: "user", text: "go", metadata: null },
    { role: "assistant", blocks: [{ type: "text", text: Array.from({ length: 30 }, (_, i) => `reply line ${i}`).join("\n") }], metadata: null },
  ] as Message[];
  const built = buildMessageLines(state, state.cols);
  state.historyLines = built.lines;
  state.historyWrapContinuation = built.wrapContinuation;
  state.historyWrapJoiners = built.wrapJoiners;
  state.historyCopyLines = built.copyLines;
  state.historyMessageBounds = built.messageBounds;
  state.historyLineAnchors = built.lineAnchors;
  state.layout.totalLines = built.lines.length;
  state.panelFocus = "chat";
  state.chatFocus = "prompt";
  state.vim.mode = "normal";
  state.inputBuffer = promptText;
  state.cursorPos = promptText.length > 0 ? promptText.length - 1 : 0;
  return state;
}

describe("j and k between the prompt and the chat history", () => {
  test("k on a one-row prompt goes up into the history, at its bottom row, in normal mode", () => {
    const state = chat("hello");
    handleFocusedKey(k, state);
    expect(state.chatFocus).toBe("history");
    expect(state.vim.mode).toBe("normal");
    expect(state.historyCursor.row).toBe(state.historyLines.length - 1);
    expect(state.inputBuffer).toBe("hello");
  });

  test("k inside a multi-row prompt moves up a row first; only the top row leaves", () => {
    const state = chat("first\nsecond");
    handleFocusedKey(k, state);
    expect(state.chatFocus).toBe("prompt");
    expect(state.cursorPos).toBeLessThan("first".length + 1);
    handleFocusedKey(k, state);
    expect(state.chatFocus).toBe("history");
  });

  test("j on the history's last row comes back to the prompt in normal mode; k takes it up again", () => {
    const state = chat("draft");
    handleFocusedKey(k, state);
    const bottom = state.historyLines.length - 1;
    handleFocusedKey(k, state);
    expect(state.historyCursor.row).toBe(bottom - 1);
    handleFocusedKey(j, state);
    expect(state.chatFocus).toBe("history");
    expect(state.historyCursor.row).toBe(bottom);
    handleFocusedKey(j, state);
    expect(state.chatFocus).toBe("prompt");
    expect(state.vim.mode).toBe("normal");
    expect(state.inputBuffer).toBe("draft");
    handleFocusedKey(k, state);
    expect(state.chatFocus).toBe("history");
  });

  test("the Up arrow on the prompt's first row still scrolls the chat instead, and insert-mode k types", () => {
    const state = chat("hello");
    handleFocusedKey(up, state);
    expect(state.chatFocus).toBe("prompt");
    const typing = chat("");
    typing.vim.mode = "insert";
    handleFocusedKey(k, typing);
    expect(typing.chatFocus).toBe("prompt");
    expect(typing.inputBuffer).toBe("k");
  });

  test("visual-mode j on the history's last row stays in the history", () => {
    const state = chat("");
    handleFocusedKey(k, state);
    handleFocusedKey({ type: "char", char: "v" }, state);
    handleFocusedKey(j, state);
    expect(state.chatFocus).toBe("history");
  });
});
