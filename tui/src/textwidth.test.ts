import { describe, expect, test } from "bun:test";

import {
  getViewportByWidth,
  nextGrapheme,
  padRightToWidth,
  termWidth,
  truncateToWidth,
  visibleLength,
} from "./textwidth";

describe("textwidth", () => {
  test("measures terminal columns for wide unicode", () => {
    expect(termWidth("memes＆media")).toBe(12);
    expect(termWidth("【the🦋chat】")).toBe(13);
  });

  test("only the code point width repeats, never the extent of a previous cluster", () => {
    for (let i = 0; i < 2; i++) {
      expect(nextGrapheme("中x", 0)).toEqual([2, 1]);
      expect(nextGrapheme("中\u0301x", 0)).toEqual([2, 2]);
      expect(nextGrapheme("\u0301x", 0)).toEqual([0, 1]);
      expect(nextGrapheme("🇵", 0)).toEqual([1, 2]);
      expect(nextGrapheme("🇵🇦", 0)).toEqual([2, 4]);
      expect(termWidth("→ cafe\u0301 中 🇵🇦")).toBe(12);
    }
  });

  test("treats Unicode nonspacing marks outside common ranges as zero-width", () => {
    // U+0A48 GURMUKHI VOWEL SIGN AI is Mn. It regressed in sidebar names by
    // being counted as a visible column even though terminals render it as a
    // combining mark.
    expect(termWidth("ღ jättebög ੈ✩‧₊˚")).toBe(15);
    expect(termWidth("ੈ")).toBe(0);
  });

  test("truncates by terminal width instead of utf-16 length", () => {
    expect(truncateToWidth("【the🦋chat】", 8)).toBe("【the🦋…");
  });

  test("pads plain and ANSI text to exact display width", () => {
    expect(termWidth(padRightToWidth("memes＆media", 14))).toBe(14);
    expect(visibleLength("\x1b[31m🦋\x1b[0m ")).toBe(3);
  });

  test("builds a viewport that keeps the cursor visible by terminal width", () => {
    const viewport = getViewportByWidth("ab🦋cd", "ab🦋cd".length, 4);

    expect(viewport.visibleText).toBe("🦋cd");
    expect(viewport.cursorCol).toBe(4);
  });

  test("sliding a search viewport past a long paste measures the prefix only once", () => {
    const pasted = "🦋文e\u0301".repeat(200) + "tail";
    let measured = 0;
    // Count substring lengths locally, without timing the test or spying on other strings.
    const input = Object.assign(new String(pasted), {
      slice(start?: number, end?: number) {
        const part = pasted.slice(start, end);
        measured += part.length;
        return part;
      },
    });
    expect(getViewportByWidth(input as unknown as string, pasted.length - 2, 5)).toEqual({
      visibleText: "文e\u0301ta",
      startIndex: pasted.length - 7,
      cursorCol: 5,
    });
    expect(measured).toBeLessThanOrEqual(2 * pasted.length);
  });

  test("matches glibc wcwidth (what st uses) for newer wide and zero-width code points", () => {
    // Emoji and symbols from Unicode 13-17, trigrams, enclosed ideographs.
    for (const glyph of ["🩷", "🩵", "🫨", "🛜", "🪭", "🫟", "☰", "⚊", "🈀", "🈐", "🉠", "ꥠ", "𖿠", "𛀀", "𝌀"]) {
      expect(termWidth(glyph)).toBe(2);
    }
    expect(termWidth("\u303F")).toBe(1); // ideographic half fill space
    expect(termWidth("\u00AD")).toBe(1); // soft hyphen
    // Hangul conjoining vowels/finals and fillers, format controls.
    for (const glyph of ["\u1160", "\u11FF", "\uD7B0", "\u3164", "\uFFA0", "\u061C", "\u180E", "\u206A", "\u{1BCA0}", "\u{1D173}"]) {
      expect(termWidth(glyph)).toBe(0);
    }
    expect(termWidth("\u1100\u1161\u11A8")).toBe(2); // conjoining jamo syllable
  });

  test("keeps the base width for a narrow base with an emoji presentation selector", () => {
    // Terminals disagree here (st follows wcwidth: 1); left as is deliberately.
    expect(termWidth("⚠️")).toBe(1);
    expect(termWidth("❤️")).toBe(1);
  });
});

