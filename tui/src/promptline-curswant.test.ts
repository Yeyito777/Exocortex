import { describe, expect, spyOn, test } from "bun:test";
import * as textwidth from "./textwidth";
import { handleFocusedKey } from "./focus";
import { getInputLines } from "./promptrows";
import { handlePromptKey } from "./promptline";
import { createInitialState } from "./state";

describe("prompt curswant", () => {
  test("insert-mode up/down preserve preferred column across short lines", () => {
    const state = createInitialState();
    state.inputBuffer = "abcdef\nx\n123456789";
    state.cursorPos = 5;

    expect(handlePromptKey(state, { type: "down" })).toEqual({ type: "handled" });
    expect(state.cursorPos).toBe(8); // end of the short middle line

    expect(handlePromptKey(state, { type: "down" })).toEqual({ type: "handled" });
    expect(state.cursorPos).toBe(14); // third line, original column 5
    expect(state.promptCurswant).toBe(5);
  });

  test("horizontal prompt motion resets the preferred column", () => {
    const state = createInitialState();
    state.inputBuffer = "abcdef\nx\n123456789";
    state.cursorPos = 5;

    handlePromptKey(state, { type: "down" });
    handlePromptKey(state, { type: "down" });
    expect(state.cursorPos).toBe(14);

    handlePromptKey(state, { type: "left" });
    expect(state.cursorPos).toBe(13);
    expect(state.promptCurswant).toBeNull();

    handlePromptKey(state, { type: "up" });
    expect(state.cursorPos).toBe(8);
    handlePromptKey(state, { type: "down" });
    expect(state.cursorPos).toBe(13); // new column 4, not stale column 5
  });

  test("normal-mode j/k preserve preferred column in the prompt", () => {
    const state = createInitialState();
    state.inputBuffer = "abcdef\nx\n123456789";
    state.cursorPos = 5;
    state.vim.mode = "normal";

    expect(handleFocusedKey({ type: "char", char: "j" }, state)).toEqual({ type: "handled" });
    expect(state.cursorPos).toBe(7); // on the short line's last char, not past it

    expect(handleFocusedKey({ type: "char", char: "j" }, state)).toEqual({ type: "handled" });
    expect(state.cursorPos).toBe(14);
  });

  test("normal-mode j/k do not land past the last character of a prompt line", () => {
    const state = createInitialState();
    state.inputBuffer = "abcdef\nx\n123456789";
    state.cursorPos = 5;
    state.vim.mode = "normal";

    handleFocusedKey({ type: "char", char: "j" }, state);
    expect(state.inputBuffer[state.cursorPos]).toBe("x");
    expect(state.inputBuffer[state.cursorPos + 1]).toBe("\n");
  });

  test("normal-mode h/l do not treat newline delimiters as prompt characters", () => {
    const state = createInitialState();
    state.inputBuffer = "ab\ncd";
    state.vim.mode = "normal";

    state.cursorPos = 1; // b, last character before the newline
    expect(handleFocusedKey({ type: "char", char: "l" }, state)).toEqual({ type: "handled" });
    expect(state.cursorPos).toBe(1);
    expect(state.inputBuffer[state.cursorPos]).toBe("b");

    state.cursorPos = 3; // c, first character after the newline
    expect(handleFocusedKey({ type: "char", char: "h" }, state)).toEqual({ type: "handled" });
    expect(state.cursorPos).toBe(3);
    expect(state.inputBuffer[state.cursorPos]).toBe("c");
  });
});

describe("prompt wrap reuse", () => {
  test("editing between a long paragraph and a paste wraps only the rows at the edit", () => {
    const owner = {};
    const paragraph = "éabcdef".repeat(500);
    const paste = "\n" + "試しに入力\n".repeat(500);
    getInputLines(paragraph + paste, paragraph.length, 32, 5, 0, owner);
    const edited = paragraph + "👩‍💻";
    const expected = getInputLines(edited + paste, edited.length, 32, 5);
    const wrap = spyOn(textwidth, "sliceByWidthFrom");
    try {
      expect(getInputLines(edited + paste, edited.length, 32, 5, 0, owner)).toEqual(expected);
      expect(wrap.mock.calls.length).toBeLessThan(10);
    } finally {
      wrap.mockRestore();
    }
  });

  test("edits reuse the wrapped prefix and shift later rows across added lines", () => {
    const owner = {};
    const paste = "abcdef\n".repeat(1_000);
    getInputLines(paste, 0, 6, 3, 0, owner);
    for (const at of [paste.length, 3_500, 0]) {
      for (const text of ["a", "a\nbc", "a\nxyz1234", ""]) {
        const buffer = paste.slice(0, at) + text + paste.slice(at);
        const cursor = at + text.length;
        const slice = spyOn(Array.prototype, "slice");
        try {
          const view = getInputLines(buffer, cursor, 6, 3, 1_000, owner);
          const sizes = slice.mock.results.map(({ value }) => Array.isArray(value) ? value.length : 0);
          expect(Math.max(0, ...sizes)).toBeLessThanOrEqual(3);
          expect(view).toEqual(getInputLines(buffer, cursor, 6, 3, 1_000));
        } finally {
          slice.mockRestore();
        }
        for (const offset of [0, buffer.length]) {
          expect(getInputLines(buffer, offset, 6, 4, 0, owner)).toEqual(getInputLines(buffer, offset, 6, 4));
        }
      }
    }
  });

  test("wrap boundaries follow changes to flags, combining marks and hard lines", () => {
    const owner = {};
    const prefix = "abcd".repeat(12);
    const suffix = "\n\nsome more text\n";
    for (const width of [1, 2, 5, 10]) {
      for (const edit of ["🇨", "🇨🇦", "🇨🇦!", "e", "é", "é\n", "\n", "", "a".repeat(100)]) {
        const buffer = prefix + edit + suffix;
        const cursor = prefix.length + edit.length;
        expect(getInputLines(buffer, cursor, width, 200, 0, owner)).toEqual(getInputLines(buffer, cursor, width, 200));
      }
    }
  });

  test("a full-width cursor only inserts a row into the visible part of a paste", () => {
    const owner = {};
    const paste = "abcdef\n".repeat(1_000) + "uvwxyz";
    getInputLines(paste, 0, 6, 3, 0, owner);
    const copy = spyOn(Array.prototype, "toSpliced");
    try {
      const middle = getInputLines(paste, 7 * 500 + 6, 6, 3, 500, owner);
      const last = getInputLines(paste, paste.length, 6, 1, 0, owner);
      const largestCopy = Math.max(0, ...copy.mock.results.map(result => Array.isArray(result.value) ? result.value.length : 0));
      expect(middle.lines).toEqual(["abcdef", "", "abcdef"]);
      expect(middle.lineStarts).toEqual([3500, 3506, 3507]);
      expect(middle.isNewLine).toEqual([true, false, true]);
      expect(last.lines).toEqual([""]);
      expect(last.scrollOffset).toBe(1_001);
      expect(largestCopy).toBeLessThanOrEqual(3);
    } finally {
      copy.mockRestore();
    }
  });

  test("the cursor's extra row never becomes a navigation row", () => {
    const state = createInitialState();
    state.sidebar.open = false;
    state.cols = 8; // four cells after the prompt prefix
    state.inputBuffer = "abcd\nxyz";
    state.cursorPos = 4;
    const view = () => getInputLines(state.inputBuffer, state.cursorPos, 4, 3, 0, state);
    expect(view().lines).toEqual(["abcd", "", "xyz"]);
    expect(view().lines).toEqual(["abcd", "", "xyz"]);
    handlePromptKey(state, { type: "down" });
    expect(state.cursorPos).toBe(5);
    expect(view().lines).toEqual(["abcd", "xyz"]);
  });

  test("a scrolled draft agrees with a fresh wrap across edits, replacement and resize", () => {
    const state = createInitialState();
    let scroll = 0;
    function check(text: string, width: number) {
      const view = getInputLines(text, text.length, width, 3, scroll, state);
      expect(view).toEqual(getInputLines(text, text.length, width, 3, scroll));
      scroll = view.scrollOffset;
    }
    const paste = "一二三\n\nabcdefghi\n";
    check(paste, 4);
    check(paste + "xy", 4);
    check(paste + "xy\n", 4);
    check(paste + "xy", 4);
    check("一二三\n\na\nbcdefghixy", 4);
    check("一二三\n\na\nbcdefghixy", 6);
    check("", 6);
  });
});
