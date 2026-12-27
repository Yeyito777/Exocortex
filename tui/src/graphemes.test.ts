import { expect, spyOn, test } from "bun:test";
import { graphemeBoundaryAtOrAfter, graphemeStartAtOrAfter, nextGraphemeEnd, previousGraphemeStart } from "./graphemes";

test("a synchronous grapheme walk prepares each line once and releases it after the edit", async () => {
  const first = "é🇵🇦📍東海👩‍👧".repeat(40);
  const text = first + "\r\n" + "e\u0301";
  const segment = spyOn(Intl.Segmenter.prototype, "segment");
  try {
    let offset = 0;
    for (let i = 0; i < 6 * 40; i++) offset = nextGraphemeEnd(text, offset);
    expect(offset).toBe(first.length);
    expect(previousGraphemeStart(text, offset)).toBe(first.length - "👩‍👧".length);
    expect(segment).toHaveBeenCalledTimes(1);
    expect(nextGraphemeEnd(text, offset)).toBe(offset + 2);
    expect(nextGraphemeEnd(text, offset + 2)).toBe(text.length);
    expect(segment).toHaveBeenCalledTimes(2);

    // Replacing the text at the same offset must invalidate the previous boundaries.
    const edited = first + "\r\n" + "éa";
    expect(nextGraphemeEnd(edited, offset + 2)).toBe(edited.length - 1);
    expect(segment).toHaveBeenCalledTimes(3);
    await Promise.resolve();
    expect(nextGraphemeEnd(edited, offset + 2)).toBe(edited.length - 1);
    expect(segment).toHaveBeenCalledTimes(4);
  } finally {
    segment.mockRestore();
  }
});

test("the helpers agree with segmenting the whole text, across lines and next to marks and joiners", () => {
  const texts = [
    "ab\ncd", "a\r\nb\r\n\r\nc", "\n\n", "e\u0301\ne\u0301x", "x\u0301\n\u0301y", "a👩‍👩‍👧b\n👍🏽 ok", "🇵🇦🇨🇦\n🇵🇦", "\u0600a\nb", "z\u200dz\n\u200d", "a\tb\u0000c",
  ];
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  for (const text of texts) {
    const starts = [...segmenter.segment(text)].map(segment => segment.index);
    const bounds = [...starts, text.length];
    for (let pos = 1; pos < text.length; pos++) {
      expect([text, pos, previousGraphemeStart(text, pos)]).toEqual([text, pos, starts.findLast(start => start < pos)!]);
      expect([text, pos, nextGraphemeEnd(text, pos)]).toEqual([text, pos, bounds.find(end => end > pos)!]);
      expect([text, pos, graphemeStartAtOrAfter(text, pos)]).toEqual([text, pos, starts.findLast(start => start <= pos)!]);
      expect([text, pos, graphemeBoundaryAtOrAfter(text, pos)]).toEqual([text, pos, bounds.find(bound => bound >= pos)!]);
    }
  }
});
