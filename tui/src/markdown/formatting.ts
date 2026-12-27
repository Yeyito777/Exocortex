import { paintRefs, projectChats, type ChatRef, type ChatTitles } from "../chatrefs";
import { hexToAnsiBg, theme } from "../theme";
import { inlineLinkAt, type LinkSpan } from "../links";
import { hardBreak } from "../textwidth";

export { hardBreak, sliceByWidth, termWidth, visibleLength } from "../textwidth";

/** A slice kept for the next frame can pin a whole superseded reply.
 * Join makes a separate backing string in Bun. Concatenation can stay a rope. */
export function independentText(text: string): string {
  return ["\n", text].join("").slice(1);
}

/** Push complete rows directly, leaving the last chunk open for the next word. */
export function wrapLongWord(word: string, width: number, firstJoin: string, lines: string[], joins: string[]) {
  const before = lines.length;
  const line = hardBreak(word, width, lines);
  for (let i = before; i < lines.length; i++) joins.push(i === before ? firstJoin : "");
  return { line, lineJoin: lines.length === before ? firstJoin : "" };
}

// Markdown-specific background not in the theme system
const BG_CODE = hexToAnsiBg("#162030"); // subtle tint for inline code

// --- Horizontal rule detection ---
// Matches CommonMark horizontal rules: 3+ of -, *, or _ with optional
// spaces/tabs between them.
export function isHorizontalRule(line: string): boolean {
  return /^\s*([-*_])([ \t]*\1){2,}\s*$/.test(line);
}

function countRun(src: string, from: number, ch: string): number {
  let i = from;
  while (i < src.length && src[i] === ch) i++;
  return i - from;
}

interface InlineStyle {
  bold: boolean;
  italic: boolean;
  code: boolean;
  link?: string;
}

interface StyledToken {
  refs?: ChatRef[];
  text: string;
  chunk: number;
  style: InlineStyle;
}

const PLAIN_STYLE: InlineStyle = { bold: false, italic: false, code: false };

function withStyle(style: InlineStyle, patch: Partial<InlineStyle>): InlineStyle {
  return { ...style, ...patch };
}

function sameStyle(a: InlineStyle, b: InlineStyle): boolean {
  return a.bold === b.bold && a.italic === b.italic && a.code === b.code && a.link === b.link;
}

function hasValidEmphasisContent(src: string, from: number, close: number, marker: string): boolean {
  if (close <= from || /\s/.test(src[from] ?? "")) return false;

  // Avoid treating consecutive `* item` list bullets as one multi-line italic
  // span.  This renderer does not implement list syntax, but a lone `*` at
  // the start of a line followed by whitespace is much more likely to be a
  // bullet marker than an emphasis closer.
  if (marker === "*" && (close === 0 || src[close - 1] === "\n") && /\s/.test(src[close + 1] ?? "")) {
    return false;
  }

  return true;
}

// Single-pass recursive scanner for all inline markdown formatting.
// Builds `text` (with ANSI codes) and `plain` (markers stripped) in
// lockstep so they always consume the exact same characters.
function scan(src: string, bgRestore: string): { text: string; plain: string } {
  const tokens: StyledToken[] = [];
  scanStyledTokens(src, 0, src.length, null, PLAIN_STYLE, tokens);
  return { text: renderStyledTokens(tokens, bgRestore), plain: tokens.map(token => token.text).join("") };
}

/** Top-level openers on a hard line can acquire a closer in a later line.
 * An inner scan is already bounded by its enclosing link or emphasis. */
interface LineBoundary { closed: boolean }

function findClosingInRange(src: string, from: number, marker: string, end: number, line?: LineBoundary): number {
  let i = from;
  while (i < end) {
    if (src[i] === '`') {
      const span = codeSpanAt(src, i, end);
      // A later run can close an unmatched opener, or fit more of its
      // ticks, hiding the emphasis closer we can see right now.
      if (line && span.ticks < span.from - i) line.closed = false;
      i = span.close < 0 ? span.from : span.close + span.ticks;
      continue;
    }
    if (i > from && i + marker.length <= end && src.startsWith(marker, i)) return i;
    i++;
  }
  return -1;
}

// If the full run doesn't close, the scanner treats its first tick as
// literal and tries again. Find the longest suffix that closes in one pass.
function codeSpanAt(src: string, start: number, end: number) {
  const length = countRun(src, start, '`');
  const from = start + length;
  let ticks = 0;
  let close = -1;
  for (let i = src.indexOf('`', from); i >= 0 && i < end;) {
    const closeTicks = countRun(src, i, '`');
    if (closeTicks <= length && closeTicks > ticks && i + closeTicks <= end) {
      ticks = closeTicks;
      close = i;
      if (ticks === length) break;
    }
    i = src.indexOf('`', i + closeTicks);
  }
  return { from, ticks, close };
}

/** Emit a run per visual row, skipping separators used only for parsing. */
function emitText(src: string, start: number, end: number, owner: Int32Array | null, style: InlineStyle, out: StyledToken[]): void {
  if (!owner) {
    out.push({ text: src.slice(start, end), chunk: 0, style });
    return;
  }
  while (start < end) {
    const chunk = owner[start];
    let next = start + 1;
    while (next < end && owner[next] === chunk) next++;
    if (chunk >= 0) out.push({ text: src.slice(start, next), chunk, style });
    start = next;
  }
}

/** Record any opener that might still find a higher-priority closer. */
function scanStyledTokens(
  src: string,
  start: number,
  end: number,
  owner: Int32Array | null,
  style: InlineStyle,
  out: StyledToken[],
  line?: LineBoundary,
): void {
  let i = start;
  // Between possible emphasis, code and link openers the style cannot change.
  const opener = /[*`\[<]|https?:\/\//gi;
  // A checkbox or a literal label without an immediate "(" cannot turn
  // into a link across a hard newline. Leave nesting and escapes to the full scan.
  const literalLabel = /\[[^\[\]\\]*\](?!\()/y;
  let linkEnds: Map<number, number> | undefined;
  while (i < end) {
    if (!style.link && src[i] === "[") linkEnds ??= new Map();
    const link = !style.link ? inlineLinkAt(src, i, end, linkEnds) : null;
    if (link) {
      const linkStyle = withStyle(style, { link: link.target });
      if (src[i] === "[") {
        scanStyledTokens(src, link.labelStart, link.labelEnd, owner, linkStyle, out);
      } else {
        // URL punctuation is data, not emphasis syntax.
        emitText(src, link.labelStart, link.labelEnd, owner, linkStyle, out);
      }
      i = link.end;
      continue;
    }

    if (i + 2 < end && src[i] === '*' && src[i + 1] === '*' && src[i + 2] === '*') {
      const close = findClosingInRange(src, i + 3, '***', end, line);
      if (close >= 0 && hasValidEmphasisContent(src, i + 3, close, '***')) {
        scanStyledTokens(src, i + 3, close, owner, withStyle(style, { bold: true, italic: true }), out);
        i = close + 3;
        continue;
      }
      if (line) line.closed = false;
    }

    // Try bold: **...**
    if (i + 1 < end && src[i] === '*' && src[i + 1] === '*') {
      const close = findClosingInRange(src, i + 2, '**', end, line);
      if (close >= 0 && hasValidEmphasisContent(src, i + 2, close, '**')) {
        scanStyledTokens(src, i + 2, close, owner, withStyle(style, { bold: true }), out);
        i = close + 2;
        continue;
      }
      if (line) line.closed = false;
    }

    // Try italic: *...*
    if (src[i] === '*') {
      const close = findClosingInRange(src, i + 1, '*', end, line);
      if (close >= 0 && hasValidEmphasisContent(src, i + 1, close, '*')) {
        scanStyledTokens(src, i + 1, close, owner, withStyle(style, { italic: true }), out);
        i = close + 1;
        continue;
      }
    }

    // Try inline code spans with 1+ backticks (leaf node — content not recursed)
    let searchFrom = i + 1;
    if (src[i] === '`') {
      const { from, ticks, close } = codeSpanAt(src, i, end);
      if (close >= 0) {
        if (i < from - ticks) {
          if (line) line.closed = false;
          emitText(src, i, from - ticks, owner, style, out);
        }
        emitText(src, from, close, owner, withStyle(style, { code: true }), out);
        i = close + ticks;
        continue;
      }
      searchFrom = from;
    }

    if (line?.closed && src[i] === "[") {
      literalLabel.lastIndex = i;
      if (!literalLabel.test(src)) line.closed = false;
    }
    if (line && (src[i] === "*" || src[i] === "`")) line.closed = false;
    opener.lastIndex = searchFrom;
    const next = Math.min(end, opener.exec(src)?.index ?? end);
    emitText(src, i, next, owner, style, out);
    i = next;
  }
}

function renderStyledTokens(tokens: StyledToken[], bgRestore: string): string {
  let text = "";
  let active = { ...PLAIN_STYLE };
  const setStyle = (desired: InlineStyle) => {
    if (sameStyle(active, desired)) return;
    if (active.code || desired.code) {
      if (active.bold || active.italic || active.code) text += bgRestore;
      if (active.bold && !desired.bold) text += theme.boldOff;
      if (active.italic && !desired.italic) text += theme.italicOff;
      if (desired.bold) text += theme.bold;
      if (desired.italic) text += theme.italic;
      if (desired.code) text += BG_CODE;
    } else {
      if (active.bold && !desired.bold) text += theme.boldOff;
      if (active.italic && !desired.italic) text += theme.italicOff;
      if (!active.bold && desired.bold) text += theme.bold;
      if (!active.italic && desired.italic) text += theme.italic;
    }
    if (active.link !== desired.link || active.code || desired.code) {
      if (desired.link) text += theme.link;
      else if (active.link) text += theme.text;
    }
    active = { ...desired };
  };

  for (const token of tokens) {
    setStyle(token.style);
    text += token.refs ? paintRefs(token.text, token.refs) : token.text;
  }
  setStyle(PLAIN_STYLE);
  return text;
}

function buildChunkSource(chunks: string[], joins: string[]): { src: string; owner: Int32Array } {
  const parts: string[] = [];
  for (let i = 0; i < chunks.length; i++) parts.push(i === 0 ? "" : joins[i] ?? "", chunks[i]);
  const src = parts.join("");
  const owner = new Int32Array(src.length);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    const start = offset + parts[2 * i].length;
    owner.fill(-1, offset, start);
    offset = start + chunks[i].length;
    owner.fill(i, start, offset);
  }
  return { src, owner };
}

// Light markdown formatting: **bold**, *italic*, `code`, and web/local links.
// Returns ANSI-formatted text and a plain version with markers stripped.
// bgRestore is the ANSI escape to restore after inline code spans.
//
// Uses a single recursive scanner.  Bold/italic are the outer layers and
// can wrap code spans; code spans are leaf nodes whose contents are
// protected from further formatting.  Priority: *** > ** > * > `.
export function formatMarkdown(line: string, bgRestore: string): { text: string; plain: string } {
  return scan(line, bgRestore);
}

// Format chunks that are rendered as separate visual lines but should be parsed
// as one markdown inline context.  `joins[i]` is the invisible source text to
// insert before chunks[i] while looking for closing delimiters (for example a
// soft-wrap space, a hard-newline, or "" for a hard break inside a long word).
export function formatMarkdownChunks(chunks: string[], joins: string[], bgRestore: string): string[] {
  return formatMarkdownChunksWithLinks(chunks, joins, bgRestore).lines;
}

export function formatMarkdownChunksWithLinks(chunks: string[], joins: string[], bgRestore: string, titles?: ChatTitles) {
  const { src, owner } = chunks.length === 1 ? { src: chunks[0], owner: null } : buildChunkSource(chunks, joins);
  const tokens: StyledToken[] = [];
  const line = chunks.length === 1 ? { closed: true } : undefined;
  scanStyledTokens(src, 0, src.length, owner, PLAIN_STYLE, tokens, line);

  const byChunk: StyledToken[][] = chunks.map(() => []);
  for (const token of tokens) {
    byChunk[token.chunk]?.push(token);
  }

  const refs: ChatRef[][] = [];
  const links = byChunk.map((chunkTokens, index) => {
    const spans: LinkSpan[] = [];
    let offset = 0;
    for (const token of chunkTokens) {
      if (titles && !token.style.link) {
        const projected = projectChats(token.text, titles);
        if (projected.refs.length) {
          token.text = projected.text;
          token.refs = projected.refs;
          for (const ref of token.refs) (refs[index] ??= []).push({ ...ref, start: offset + ref.start, end: offset + ref.end });
        }
      }
      const previous = spans.at(-1);
      if (token.style.link) {
        if (previous?.target === token.style.link && previous.end === offset) previous.end += token.text.length;
        else spans.push({ start: offset, end: offset + token.text.length, target: token.style.link });
      }
      offset += token.text.length;
    }
    return spans;
  });
  const selfContained = line?.closed === true;
  return { lines: byChunk.map(chunkTokens => renderStyledTokens(chunkTokens, bgRestore)), links, refs, selfContained };
}

// Strip markdown markers to get visible text.  Reuses the same scanner
// as formatMarkdown so width calculations always agree with rendering.
export function stripMarkdown(s: string): string {
  if (!/[*`\[<]|https?:\/\//i.test(s)) return s;
  return formatMarkdown(s, "").plain;
}
