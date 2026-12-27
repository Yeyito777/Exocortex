/**
 * Grapheme-cluster cursor helpers.
 *
 * The prompt buffer stores cursor positions as UTF-16 string offsets because
 * that is what String#slice uses. These helpers make sure movement and edits
 * only land on grapheme boundaries, so surrogate pairs, emoji modifiers,
 * variation selectors, combining marks, and ZWJ emoji are treated as a single
 * user-visible character.
 */

const graphemeSegmenter: Intl.Segmenter | null = typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
  : null;

function charLengthAt(buffer: string, pos: number): number {
  const codePoint = buffer.codePointAt(pos);
  return codePoint !== undefined && codePoint > 0xffff ? 2 : 1;
}

function isCombiningMark(codePoint: number): boolean {
  return (codePoint >= 0x0300 && codePoint <= 0x036f)
    || (codePoint >= 0x1ab0 && codePoint <= 0x1aff)
    || (codePoint >= 0x1dc0 && codePoint <= 0x1dff)
    || (codePoint >= 0x20d0 && codePoint <= 0x20ff)
    || (codePoint >= 0xfe20 && codePoint <= 0xfe2f);
}

function isVariationSelector(codePoint: number): boolean {
  return (codePoint >= 0xfe00 && codePoint <= 0xfe0f)
    || (codePoint >= 0xe0100 && codePoint <= 0xe01ef);
}

function isEmojiModifier(codePoint: number): boolean {
  return codePoint >= 0x1f3fb && codePoint <= 0x1f3ff;
}

function fallbackNextGraphemeEnd(buffer: string, pos: number): number {
  let end = Math.min(buffer.length, pos + charLengthAt(buffer, pos));

  while (end < buffer.length) {
    const cp = buffer.codePointAt(end);
    if (cp === undefined) break;

    if (isVariationSelector(cp) || isCombiningMark(cp) || isEmojiModifier(cp)) {
      end += charLengthAt(buffer, end);
      continue;
    }

    // Zero-width-joiner emoji sequences: include the joiner and the next code
    // point, then keep consuming any trailing marks/modifiers/selectors.
    if (cp === 0x200d && end < buffer.length - 1) {
      end += charLengthAt(buffer, end);
      end += charLengthAt(buffer, end);
      continue;
    }

    break;
  }

  return end;
}

function previousGraphemeStartFallback(buffer: string, pos: number): number {
  if (pos <= 0) return 0;
  let previous = 0;
  let index = 0;
  while (index < buffer.length) {
    const end = fallbackNextGraphemeEnd(buffer, index);
    if (index >= pos) return previous;
    if (end >= pos) return index;
    previous = index;
    index = end;
  }
  return previous;
}

function nextGraphemeEndFallback(buffer: string, pos: number): number {
  if (pos >= buffer.length) return buffer.length;
  let index = 0;
  while (index < buffer.length) {
    const end = fallbackNextGraphemeEnd(buffer, index);
    if (index <= pos && pos < end) return end;
    if (index >= pos) return end;
    index = end;
  }
  return buffer.length;
}

function graphemeStartAtOrAfterFallback(buffer: string, pos: number): number {
  if (pos <= 0) return 0;
  if (pos >= buffer.length) return pos;
  let index = 0;
  while (index < buffer.length) {
    const end = fallbackNextGraphemeEnd(buffer, index);
    if (index >= pos) return index;
    if (end > pos) return index;
    index = end;
  }
  return pos;
}

function graphemeBoundaryAtOrAfterFallback(buffer: string, pos: number): number {
  if (pos <= 0) return 0;
  if (pos >= buffer.length) return buffer.length;
  let index = 0;
  while (index < buffer.length) {
    const end = fallbackNextGraphemeEnd(buffer, index);
    if (index === pos) return pos;
    if (index > pos) return index;
    if (end > pos) return end;
    index = end;
  }
  return buffer.length;
}

/**
 * Printable ASCII and "\n": between two of these there is always a grapheme
 * boundary, so ordinary text needs no segmenting. (Only "\r\n" joins ASCII.)
 */
function isPlain(buffer: string, pos: number): boolean {
  const code = buffer.charCodeAt(pos);
  return code === 0x0a || (code >= 0x20 && code <= 0x7e);
}

// A find motion, counted edit or input read can walk thousands of adjacent
// clusters. Keep only the last line's segmenter view for this synchronous
// work. Neither the line nor its backing prompt should outlive the turn.
let currentLine: { buffer: string; from: number; end: number; segments: Intl.Segments } | undefined;
function releaseLine(): void {
  currentLine = undefined;
}

/**
 * Only segment the line containing this UTF-16 code unit. A grapheme never
 * reaches past "\n". Ask for the enclosing cluster directly so a key near
 * the end of a long wrapped paragraph doesn't visit every preceding cluster.
 */
function graphemeContaining(segmenter: Intl.Segmenter, buffer: string, index: number): { start: number; end: number } {
  if (currentLine?.buffer !== buffer || index < currentLine.from || index >= currentLine.end) {
    const from = index === 0 ? 0 : buffer.lastIndexOf("\n", index - 1) + 1;
    const newline = buffer.indexOf("\n", index);
    const end = newline === -1 ? buffer.length : newline + 1;
    const segments = segmenter.segment(buffer.slice(from, end));
    if (!currentLine) queueMicrotask(releaseLine);
    currentLine = { buffer, from, end, segments };
  }
  const part = currentLine.segments.containing(index - currentLine.from)!;
  const start = currentLine.from + part.index;
  return { start, end: start + part.segment.length };
}

export function previousGraphemeStart(buffer: string, pos: number): number {
  const clamped = Math.max(0, Math.min(pos, buffer.length));
  if (clamped <= 0) return 0;
  if (isPlain(buffer, clamped - 1) && (clamped === 1 || isPlain(buffer, clamped - 2))) return clamped - 1;
  if (!graphemeSegmenter) return previousGraphemeStartFallback(buffer, clamped);

  return graphemeContaining(graphemeSegmenter, buffer, clamped - 1).start;
}

export function nextGraphemeEnd(buffer: string, pos: number): number {
  const clamped = Math.max(0, Math.min(pos, buffer.length));
  if (clamped >= buffer.length) return buffer.length;
  if (isPlain(buffer, clamped) && (clamped + 1 === buffer.length || isPlain(buffer, clamped + 1))) return clamped + 1;
  if (!graphemeSegmenter) return nextGraphemeEndFallback(buffer, clamped);

  return graphemeContaining(graphemeSegmenter, buffer, clamped).end;
}

/** Return the start offset of the grapheme containing `pos`, or the next start. */
export function graphemeStartAtOrAfter(buffer: string, pos: number): number {
  const clamped = Math.max(0, Math.min(pos, buffer.length));
  if (clamped === 0 || clamped >= buffer.length) return clamped;
  if (isPlain(buffer, clamped - 1) && isPlain(buffer, clamped)) return clamped;
  if (!graphemeSegmenter) return graphemeStartAtOrAfterFallback(buffer, clamped);

  return graphemeContaining(graphemeSegmenter, buffer, clamped).start;
}

/** Return a safe insertion boundary at `pos`, or the end of the containing grapheme. */
export function graphemeBoundaryAtOrAfter(buffer: string, pos: number): number {
  const clamped = Math.max(0, Math.min(pos, buffer.length));
  if (clamped === 0 || clamped >= buffer.length) return clamped;
  if (isPlain(buffer, clamped - 1) && isPlain(buffer, clamped)) return clamped;
  if (!graphemeSegmenter) return graphemeBoundaryAtOrAfterFallback(buffer, clamped);

  const { start, end } = graphemeContaining(graphemeSegmenter, buffer, clamped);
  return start === clamped ? start : end;
}

export function graphemeAt(buffer: string, pos: number): string {
  if (pos < 0 || pos >= buffer.length) return "";
  const start = graphemeStartAtOrAfter(buffer, pos);
  return buffer.slice(start, nextGraphemeEnd(buffer, start));
}
