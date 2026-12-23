import { expect, test } from "bun:test";
import { graphemeBoundaryAtOrAfter, graphemeStartAtOrAfter, nextGraphemeEnd, previousGraphemeStart } from "./graphemes";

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
