import { isSpace, isWordChar } from "./chars";
import { graphemeBoundaryAtOrAfter, graphemeStartAtOrAfter, nextGraphemeEnd } from "./graphemes";

export function lineBreakAt(text: string, pos: number): boolean {
  return text[pos] === "\n" || (text[pos] === "\r" && text[pos + 1] === "\n");
}

export function wordSpaceAt(text: string, pos: number): boolean {
  return isSpace(text[pos]) || lineBreakAt(text, pos);
}

/** Classify a cluster by its first code point. A variation selector is a
 * combining mark but must not turn its preceding symbol into a word. */
function kind(text: string, pos: number, big: boolean) {
  if (isSpace(text[pos])) return "space";
  if (lineBreakAt(text, pos)) return big ? "space" : "newline";
  if (big) return "word";
  const cp = text.codePointAt(pos)!;
  return isWordChar(cp > 0xffff ? String.fromCodePoint(cp) : text[pos]) ? "word" : "punctuation";
}

// Keep iw's existing behavior on an empty line. It can take adjacent punctuation,
// but a run starting on punctuation never consumes a line break.
function runKind(text: string, pos: number, big: boolean) {
  const current = kind(text, pos, big);
  return current === "newline" ? "punctuation" : current;
}

/** First grapheme of the word, punctuation or whitespace run containing pos. */
export function wordRunStart(text: string, pos: number, big = false): number {
  const current = runKind(text, pos, big);
  while (pos > 0) {
    // Seek over runs of the same kind before asking the segmenter. A
    // different code unit can still be inside a cluster of the same kind.
    pos--;
    if (kind(text, pos, big) === current) continue;
    const start = graphemeStartAtOrAfter(text, pos);
    if (start === pos || kind(text, start, big) !== current) return nextGraphemeEnd(text, start);
    pos = start;
  }
  return pos;
}

/** Exclusive end of the run containing pos. */
export function wordRunEnd(text: string, pos: number, big = false): number {
  const current = runKind(text, pos, big);
  let end = pos + 1;
  while (end < text.length) {
    if (kind(text, end, big) === current) {
      end++;
      continue;
    }
    // A change of kind only ends the word at a grapheme boundary.
    const boundary = graphemeBoundaryAtOrAfter(text, end);
    if (boundary === end) break;
    end = boundary;
  }
  return end;
}
