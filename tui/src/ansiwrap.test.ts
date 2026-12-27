import { describe, expect, spyOn, test } from "bun:test";
import * as textwidth from "./textwidth";
import { stripAnsi } from "./historycursor";
import { wrapAnsiLine } from "./ansiwrap";

describe("ANSI viewport wrapping", () => {
  test("short rows that must fit skip measuring individual glyphs", () => {
    const glyph = spyOn(textwidth, "nextGrapheme");
    try {
      const line = "\x1b[31m测试 🧮\x1b[0m";
      expect(wrapAnsiLine(line, line.length * 2)).toEqual({ lines: [line], joins: [""] });
      expect(glyph).not.toHaveBeenCalled();
      expect(wrapAnsiLine("测试", 3).lines).toEqual(["测", "试"]);
    } finally {
      glyph.mockRestore();
    }
  });

  test("an ASCII row edge keeps trailing accents and the exact whitespace that follows", () => {
    expect(wrapAnsiLine("abcd\u0301 next\tline\u2009here", 4)).toEqual({
      lines: ["abcd\u0301", "next", "line", "here"],
      joins: ["", " ", "\t", "\u2009"],
    });
    // A decorated space belongs to the text, not to the wrap boundary.
    expect(wrapAnsiLine("abcd \u0301next", 4)).toEqual({
      lines: ["abcd", " \u0301nex", "t"],
      joins: ["", "", ""],
    });
  });

  test("moves a whole trailing word instead of orphaning its last character", () => {
    const wrapped = wrapAnsiLine("\x1b[48;2;9;13;53malpha beta gamma\x1b[0m", 15);

    expect(wrapped.lines.map(stripAnsi)).toEqual(["alpha beta", "gamma"]);
    expect(wrapped.joins).toEqual(["", " "]);
  });

  test("breaks at a space just past the width rather than an earlier one", () => {
    const wrapped = wrapAnsiLine("\x1b[1malpha beta gamma\x1b[0m", 10);

    expect(wrapped.lines.map(stripAnsi)).toEqual(["alpha beta", "gamma"]);
    expect(wrapped.joins).toEqual(["", " "]);
  });

  test("does not start the next row with the space after a word filling the row", () => {
    const wrapped = wrapAnsiLine("\x1b[1mabcdefghij klm\x1b[0m", 10);

    expect(wrapped.lines.map(stripAnsi)).toEqual(["abcdefghij", "klm"]);
    expect(wrapped.joins).toEqual(["", " "]);
  });
});

describe("ANSI viewport wrapping SGR carry", () => {
  test("a long paragraph of links reopens the current colors without replaying every earlier change", () => {
    const background = "\x1b[48;2;0;5;15m";
    const link = "\x1b[38;2;35;120;180m";
    const text = "\x1b[38;2;220;230;240m";
    const input = background + "\x1b[1m" + (link + "abc" + text + " xyz ").repeat(256) + "end";
    const { lines, joins } = wrapAnsiLine(input, 7);
    expect(lines.map((row, i) => joins[i] + stripAnsi(row)).join("")).toBe(stripAnsi(input));
    expect(lines.at(-1)!.startsWith(background + "\x1b[1m")).toBe(true);
    expect(lines.at(-1)!.endsWith(text + "end")).toBe(true);
    expect(lines.join("").length).toBeLessThan(input.length * 6);
  });

  test("a zero truecolor component is not a reset", () => {
    const { lines } = wrapAnsiLine("\x1b[1m\x1b[48;2;0;5;15mhello world", 6);

    expect(lines[1]).toBe("\x1b[1m\x1b[48;2;0;5;15mworld");
  });

  test("256-color index 0 is not a reset", () => {
    const { lines } = wrapAnsiLine("\x1b[3m\x1b[38;5;0mhello world", 6);

    expect(lines[1]).toBe("\x1b[3m\x1b[38;5;0mworld");
  });

  test("a reset parameter drops earlier attributes", () => {
    expect(wrapAnsiLine("\x1b[1m\x1b[0;3mhello world", 6).lines[1]).toBe("\x1b[0;3mworld");
    expect(wrapAnsiLine("\x1b[1m\x1b[;3mhello world", 6).lines[1]).toBe("\x1b[;3mworld");
    expect(wrapAnsiLine("\x1b[1m\x1b[3;0mhello world", 6).lines[1]).toBe("world");
  });
});

