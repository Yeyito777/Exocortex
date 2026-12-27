import type { WrapCopyLine } from "../textwrap";
import { termWidth } from "../textwidth";
import { FENCE_OPEN_RE, isFenceClose } from "./codeblocks";
import { stripMarkdown } from "./formatting";
import { layoutDisplay, layoutInline } from "./mathlayout";
import { BARE_MATH_ENVIRONMENTS, parseMath } from "./mathparse";

/**
 * Terminal math rendering.
 *
 * Delimited TeX in assistant Markdown is found once per message
 * (findMathFragments), parsed with a forgiving TeX parser (mathparse.ts) and
 * laid out as Unicode text (mathlayout.ts): inline math on one line, display
 * math as its own indented block with stacked fractions and aligned
 * environments where the terminal is wide enough. Copies of rendered math
 * yield the original TeX source.
 */

const MAX_TEX_LENGTH = 20_000;

/** Render TeX source (without delimiters) as terminal text. */
export function convertLatexMath(source: string, display = false): string {
  if (!source.trim()) return "";
  if (source.length > MAX_TEX_LENGTH) return source.trim();
  try {
    const nodes = parseMath(source);
    return display ? layoutDisplay(nodes).rows.join("\n") : layoutInline(nodes);
  } catch {
    // Rendering is presentation-only: never let malformed TeX hide a message.
    return source.trim();
  }
}

function inlineMath(source: string, nbsp: boolean): string {
  if (!source.trim()) return "";
  if (source.length > MAX_TEX_LENGTH) return source.trim();
  try {
    return layoutInline(parseMath(source), nbsp);
  } catch {
    return source.trim();
  }
}

function displayRows(source: string, width: number): { rows: string[]; lastBase: number } {
  const plain = { rows: [source.trim()], lastBase: 0 };
  if (!source.trim()) return { rows: [], lastBase: 0 };
  if (source.length > MAX_TEX_LENGTH) return plain;
  try {
    return layoutDisplay(parseMath(source), width);
  } catch {
    return plain;
  }
}

// ── Fragment detection ─────────────────────────────────────────────────

export type MathDelimiter = "$" | "$$" | "\\(" | "\\[" | "env";

/** One delimited TeX expression in a Markdown text. */
export interface MathFragment {
  /**
   * TeX between the delimiters (for "env", the whole `\begin…\end`). Lines
   * inside a blockquote have their `>` markers removed.
   */
  tex: string;
  /** Display math: `$$…$$`, `\[…\]`, or a bare math environment. */
  display: boolean;
  delimiter: MathDelimiter;
  /** Offset of the opening delimiter in the scanned text. */
  start: number;
  /** Offset just past the closing delimiter; `text.slice(start, end)` is the source. */
  end: number;
}

interface MathScan {
  fragments: MathFragment[];
  /** Offsets of the backslash in `\$` escapes outside code and math. */
  escapedDollars: number[];
}

const QUOTE_PREFIX = /^[ \t]*(?:>[ \t]?)+/;
// Only check a second run of padding when a punctuation mark separates
// it from the first. Splitting one long run every way is quadratic.
const DISPLAY_TRAILING = /^[ \t]*(?:[.,;:!?][ \t]*)?$/;

function isEscaped(input: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && input[i] === "\\"; i--) backslashes++;
  return backslashes % 2 === 1;
}

function countRun(input: string, from: number, char: string): number {
  let i = from;
  while (input[i] === char) i++;
  return i - from;
}

/** Fenced code block ranges [start, end) by character offset. */
function fencedRanges(text: string): Array<[number, number]> {
  if (!text.includes("```")) return [];
  const ranges: Array<[number, number]> = [];
  const lines = text.split("\n");
  let offset = 0;
  for (let index = 0; index < lines.length; index++) {
    const match = lines[index].match(FENCE_OPEN_RE);
    if (!match) {
      offset += lines[index].length + 1;
      continue;
    }
    const start = offset;
    const fenceLength = match[2].length;
    offset += lines[index].length + 1;
    index++;
    while (index < lines.length && !isFenceClose(lines[index], fenceLength)) {
      offset += lines[index].length + 1;
      index++;
    }
    if (index < lines.length) offset += lines[index].length + 1;
    ranges.push([start, Math.min(offset, text.length)]);
  }
  return ranges;
}

/** `after` is the character just past the closing `$` ("" at the end). */
function likelyDollarMath(content: string, after: string): boolean {
  if (!content || /^\s|\s$/.test(content) || content.includes("\n")) return false;
  // Currency in prose: "$5 and $10", "$33,055 and ... $33,055", "$5,$10". A
  // tight number ("takes $10$ steps", "$2.5$.") and a number list with TeX in
  // it ("$12,\ 6,\ 3$", "$2^{3}, 4$") are math.
  if (/^\d[\d,.]*$/.test(content)) return /\d$/.test(content) && /^(?:$|[\s.,;:!?)\]}'"*~\-–—])/.test(after);
  const tex = /\\[A-Za-z,;:! ]|[\^_{=]/.test(content);
  if (/^\d/.test(content) && /,/.test(content) && !tex) return false;
  // Plain words ("$HOME and $PATH") and shell/quoted text are not math.
  if (/^[A-Za-z]+(?:\s+[A-Za-z0-9]+)+$/.test(content) || /["`]/.test(content)) return false;
  // Shell paths: "$HOME/bin:$PATH", $A:$B, "$DIR/$FILE".
  if (/[/:]$/.test(content)) return false;
  // TeX uses an ASCII hyphen for a standalone minus sign, as in "$-$ to $+$".
  if (content === "-") return true;
  return /[A-Za-z0-9α-ωΑ-Ω\\_^=+*/<>()[\]{}|−∞∑∫]/u.test(content);
}

/** Prose rather than TeX between two `$$` that are not on their own lines. */
function likelyProse(content: string): boolean {
  return /^\s*[A-Za-z]+(?:[\s,.'’]+[A-Za-z]+){2,}[\s,.]*$/.test(content);
}

class Scanner {
  private readonly blankLines: number[] = [];
  private readonly fences: Array<[number, number]>;
  private blankIndex = 0;
  private fenceIndex = 0;
  private environmentEnds?: Map<number, number | null>;
  private readonly searches = new Map<string, { from: number; found: number }>();

  constructor(private readonly text: string) {
    this.fences = fencedRanges(text);
    for (const match of text.matchAll(/\n[ \t]*(?=\n)/g)) this.blankLines.push(match.index);
  }

  /** End of the paragraph containing `index` (the next blank line or fence). */
  paragraphEnd(index: number): number {
    // scanMath queries only its current cursor, always moving forward.
    while (this.blankIndex < this.blankLines.length && this.blankLines[this.blankIndex] < index) this.blankIndex++;
    return Math.min(this.blankLines[this.blankIndex] ?? this.text.length, this.nextFenceStart(index));
  }

  /** The first fence which hasn't ended at the scan cursor. */
  private currentFence(index: number): [number, number] | undefined {
    while (this.fenceIndex < this.fences.length && this.fences[this.fenceIndex][1] <= index) this.fenceIndex++;
    return this.fences[this.fenceIndex];
  }

  nextFenceStart(index: number): number {
    const fence = this.currentFence(index);
    return fence && fence[0] >= index ? fence[0] : this.fences[this.fenceIndex + 1]?.[0] ?? this.text.length;
  }

  fenceAt(index: number): [number, number] | null {
    const fence = this.currentFence(index);
    return fence && fence[0] <= index ? fence : null;
  }

  environmentEnd(index: number): number | null {
    return readBareEnvironment(this.text, index, this.nextFenceStart(index), this.environmentEnds ??= new Map());
  }

  /** Next unescaped `token` at or after `from`, cached so repeated misses stay linear. */
  nextUnescaped(token: string, from: number): number {
    const cached = this.searches.get(token);
    if (cached && from >= cached.from && (cached.found < 0 || cached.found >= from)) return cached.found;
    let found = this.text.indexOf(token, from);
    while (found >= 0 && isEscaped(this.text, found)) found = this.text.indexOf(token, found + 1);
    this.searches.set(token, { from, found });
    return found;
  }

  isStandaloneOpener(start: number): boolean {
    const lineStart = this.text.lastIndexOf("\n", start - 1) + 1;
    return /^[ \t]*(?:(?:>[ \t]?)+[ \t]*)?$/.test(this.text.slice(lineStart, start));
  }

  isStandaloneCloser(end: number): boolean {
    const lineEnd = this.text.indexOf("\n", end);
    return DISPLAY_TRAILING.test(this.text.slice(end, lineEnd < 0 ? this.text.length : lineEnd));
  }
}

function blockquoteClean(text: string, start: number, tex: string): string {
  if (!tex.includes("\n")) return tex;
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  if (!QUOTE_PREFIX.test(text.slice(lineStart, start)) || !text.slice(lineStart, start).includes(">")) return tex;
  return tex.split("\n").map((current, index) => index === 0 ? current : current.replace(QUOTE_PREFIX, "")).join("\n");
}

function scanMath(text: string): MathScan {
  const fragments: MathFragment[] = [];
  const escapedDollars: number[] = [];
  if (!/[$\\]/.test(text)) return { fragments, escapedDollars };
  const scanner = new Scanner(text);
  const push = (start: number, contentStart: number, contentEnd: number, end: number, delimiter: MathDelimiter, display: boolean) => {
    const raw = delimiter === "env" ? text.slice(start, end) : text.slice(contentStart, contentEnd);
    fragments.push({ tex: blockquoteClean(text, start, raw), display, delimiter, start, end });
  };

  let i = 0;
  while (i < text.length) {
    const fence = text[i] === "`" || i === 0 || text[i - 1] === "\n" ? scanner.fenceAt(i) : null;
    if (fence) {
      i = fence[1];
      continue;
    }
    const char = text[i];

    if (char === "`") {
      const ticks = countRun(text, i, "`");
      const limit = scanner.paragraphEnd(i);
      let close = -1;
      for (let j = i + ticks; j < limit;) {
        if (text[j] !== "`") {
          j++;
          continue;
        }
        const run = countRun(text, j, "`");
        if (run === ticks) {
          close = j;
          break;
        }
        j += run;
      }
      i = close >= 0 ? close + ticks : i + ticks;
      continue;
    }

    if (char === "\\") {
      const next = text[i + 1];
      if (next === "$") {
        escapedDollars.push(i);
        i += 2;
        continue;
      }
      if (next === "(" || next === "[") {
        const display = next === "[";
        const closer = display ? "\\]" : "\\)";
        const close = scanner.nextUnescaped(closer, i + 2);
        const limit = display ? scanner.nextFenceStart(i) : scanner.paragraphEnd(i);
        if (close >= 0 && close <= limit && text.slice(i + 2, close).trim()) {
          const crossesParagraph = display && close > scanner.paragraphEnd(i);
          if (!crossesParagraph || (scanner.isStandaloneOpener(i) && scanner.isStandaloneCloser(close + 2))) {
            push(i, i + 2, close, close + 2, display ? "\\[" : "\\(", display);
            i = close + 2;
            continue;
          }
        }
        i += 2;
        continue;
      }
      if (text.startsWith("\\begin{", i)) {
        const environment = scanner.environmentEnd(i);
        if (environment) {
          push(i, i, environment, environment, "env", true);
          i = environment;
          continue;
        }
      }
      i += 2;
      continue;
    }

    if (char === "$") {
      if (text[i + 1] === "$") {
        if (text[i + 2] === "$") {
          i += countRun(text, i, "$");
          continue;
        }
        const close = scanner.nextUnescaped("$$", i + 2);
        if (close >= 0 && close < scanner.nextFenceStart(i)) {
          const content = text.slice(i + 2, close);
          const standalone = scanner.isStandaloneOpener(i) && scanner.isStandaloneCloser(close + 2);
          const crossesParagraph = close > scanner.paragraphEnd(i);
          if (content.trim() && (standalone || (!crossesParagraph && !likelyProse(content)))) {
            push(i, i + 2, close, close + 2, "$$", true);
            i = close + 2;
            continue;
          }
        }
        i += 2;
        continue;
      }
      // Stop at the next dollar or newline. Looking up the line end
      // separately would rescan the whole tail for each shell argument.
      let close = -1;
      for (let j = i + 1; j < text.length && text[j] !== "\n"; j++) {
        if (text[j] === "$" && !isEscaped(text, j)) {
          close = j;
          break;
        }
      }
      // Shell and template text (PATH=$JAVA_HOME/bin:$PATH, US$5) puts the
      // dollar right after a word or `=`. A quote may open math ("$n$"), but
      // not when the same quote sits inside the span ('$HOME' and '$PATH').
      const before = text[i - 1] ?? "";
      const opensWord = /[A-Za-z0-9=/]/.test(before);
      if (close >= 0 && !opensWord && text[close + 1] !== "$" && !/[0-9_]/.test(text[close + 1] ?? "")) {
        const content = text.slice(i + 1, close);
        if (likelyDollarMath(content, text[close + 1] ?? "") && !(/["']/.test(before) && content.includes(before))) {
          push(i, i + 1, close, close + 1, "$", false);
          i = close + 1;
          continue;
        }
      }
      i++;
      continue;
    }
    i++;
  }
  return { fragments, escapedDollars };
}

/** End offset of a bare `\begin{env}…\end{env}` math environment, or null. */
function readBareEnvironment(text: string, start: number, limit: number, ends: Map<number, number | null>): number | null {
  const opening = /^\\begin\{([A-Za-z]+\*?)\}/.exec(text.slice(start, start + 40));
  if (!opening || !BARE_MATH_ENVIRONMENTS.test(opening[1])) return null;
  const cached = ends.get(start);
  if (cached !== undefined) return cached;
  const boundaries = /\\(begin|end)\{([^}\n]+)\}/g;
  boundaries.lastIndex = start + opening[0].length;
  // If the outer environment is incomplete, the scan visits its nested
  // openers next. Save their matches and misses while looking for ours.
  const stack = [{ start, name: opening[1] }];
  for (let match; (match = boundaries.exec(text));) {
    if (match.index >= limit) break;
    if (isEscaped(text, match.index)) continue;
    if (match[1] === "begin") {
      stack.push({ start: match.index, name: match[2] });
    } else {
      const open = stack.pop()!;
      const end = match[2] === open.name ? boundaries.lastIndex : null;
      if (!stack.length) return end;
      ends.set(open.start, end);
    }
  }
  for (const open of stack) ends.set(open.start, null);
  return null;
}

/**
 * Find delimited math in an assistant Markdown message: `$…$`, `$$…$$`,
 * `\(…\)`, `\[…\]` and bare math environments. Fenced code blocks and inline
 * code spans are skipped, `\$` is an escaped dollar, and prose prices such as
 * "$5 and $10" are not math.
 */
export function findMathFragments(markdown: string): MathFragment[] {
  return scanMath(markdown).fragments;
}

// ── Inline rendering ───────────────────────────────────────────────────

interface InlineRender {
  /** Rendered lines; a fragment spanning a newline joins its lines. */
  lines: string[];
  /**
   * Per rendered line: the copy text with math as its original TeX (and
   * Markdown markers stripped like the rendered line), or null when the line
   * has no math.
   */
  sources: Array<string | null>;
}

// Carry source indices through Markdown stripping (which can drop whole
// link destinations). Double literal opening markers in the copy string,
// so private-use symbols survive and the number of formulas is unbounded.
const INLINE_PLACEHOLDER = /\uE100(?:\uE100|(\d+)\uE101)/g;

/** Only the current paragraph survives to the next streaming frame. */
export interface StreamingInlineMath {
  previous?: ReadonlyMap<string, string>;
  current?: Map<string, string>;
}

function renderInline(text: string, nbsp: boolean, stream?: StreamingInlineMath): InlineRender {
  const { fragments, escapedDollars } = scanMath(text);
  if (fragments.length === 0 && escapedDollars.length === 0) {
    const lines = text.split("\n");
    return { lines, sources: lines.map(() => null) };
  }

  const rendered: string[] = [""];
  const raw: string[] = [""];
  const mathSources: string[][] = [[]];
  // The scanner reports escapes and fragments in source order. An escape
  // inside a fragment belongs to its TeX and is never in escapedDollars.
  let nextEscape = 0;
  const appendText = (from: number, to: number) => {
    let cursor = from;
    while (nextEscape < escapedDollars.length && escapedDollars[nextEscape]! < to) {
      const escape = escapedDollars[nextEscape++]!;
      appendPlain(text.slice(cursor, escape) + "$");
      cursor = escape + 2;
    }
    appendPlain(text.slice(cursor, to));
  };
  const appendPlain = (piece: string) => {
    const parts = piece.split("\n");
    parts.forEach((part, index) => {
      if (index > 0) {
        rendered.push("");
        raw.push("");
        mathSources.push([]);
      }
      rendered[rendered.length - 1] += part;
      raw[raw.length - 1] += part.replaceAll("\uE100", "\uE100\uE100");
    });
  };

  let cursor = 0;
  for (const fragment of fragments) {
    appendText(cursor, fragment.start);
    const sources = mathSources[mathSources.length - 1];
    const placeholder = "\uE100" + sources.length + "\uE101";
    sources.push(text.slice(fragment.start, fragment.end).replace(/(?<!\s)\s*\n\s*/g, " "));
    // Re-scan the delimiters and copy source on every edit. The Unicode
    // layout of an identical TeX expression is independent of its neighbors.
    const tex = fragment.tex;
    const formula = stream?.current?.get(tex) ?? stream?.previous?.get(tex) ?? inlineMath(tex, nbsp);
    if (stream) (stream.current ??= new Map()).set(tex, formula);
    rendered[rendered.length - 1] += formula;
    raw[raw.length - 1] += placeholder;
    cursor = fragment.end;
  }
  appendText(cursor, text.length);

  const sources = raw.map((line, index) => {
    const math = mathSources[index];
    if (math.length === 0) return null;
    const plain = stripMarkdown(line).trim();
    return plain.replace(INLINE_PLACEHOLDER, (_, id) => id === undefined ? "\uE100" : math[Number(id)]);
  });
  return { lines: rendered, sources };
}

/** Convert inline math while leaving Markdown code spans and ordinary currency alone. */
export function renderInlineMath(input: string): string {
  if (!input || !/[$\\]/.test(input)) return input;
  return renderInline(input, false).lines.join("\n");
}

/**
 * Render the physical lines of one paragraph as a single inline context, so
 * code spans and `\(…\)` may cross hard newlines. A fragment spanning lines
 * joins them.
 */
export function renderInlineMathChunks(lines: string[]): string[] {
  return renderInlineMathLines(lines).lines;
}

/**
 * renderInlineMathChunks plus per-line copy sources with math as TeX. Math
 * uses no-break spaces so wrapping only splits it after relations/operators.
 */
export function renderInlineMathLines(lines: string[], stream?: StreamingInlineMath): InlineRender {
  if (!lines.some(current => /[$\\]/.test(current))) return { lines, sources: lines.map(() => null) };
  return renderInline(lines.join("\n"), true, stream);
}

// ── Display blocks ─────────────────────────────────────────────────────

export interface DisplayMathBlock {
  source: string;
  nextLine: number;
}

/** Read a standalone `\[ ... \]` or `$$ ... $$` block from physical lines. */
export function takeDisplayMathBlock(lines: string[], start: number): DisplayMathBlock | null {
  const line = lines[start] ?? "";
  const leading = line.match(/^\s*/)?.[0].length ?? 0;
  const opener = line.startsWith("\\[", leading) ? "\\["
    : line.startsWith("$$", leading) && line[leading + 2] !== "$" ? "$$" : null;
  if (!opener) return null;
  const closer = opener === "\\[" ? "\\]" : "$$";

  const chunks: string[] = [];
  let current = line.slice(leading + opener.length);
  for (let index = start; index < lines.length; index++) {
    if (index > start) current = lines[index];
    let close = current.indexOf(closer);
    while (close >= 0 && isEscaped(current, close)) close = current.indexOf(closer, close + 1);
    if (close >= 0) {
      if (current.slice(close + closer.length).trim() !== "") return null;
      chunks.push(current.slice(0, close));
      return { source: chunks.join("\n"), nextLine: index + 1 };
    }
    chunks.push(current);
  }
  return null;
}

/**
 * TeX of a ```math fenced block (GitHub's display math fence), without a
 * `$$…$$` or `\[…\]` the model may have wrapped it in, or null for any
 * other fence or an empty one.
 */
export function mathFenceTex(language: string, lines: string[]): string | null {
  if (language.toLowerCase() !== "math") return null;
  const tex = lines.join("\n").trim();
  const wrapped = /^(?:\$\$([^]*)\$\$|\\\[([^]*)\\\])$/.exec(tex);
  const body = (wrapped ? wrapped[1] ?? wrapped[2] : tex).trim();
  return body || null;
}

export interface LocatedDisplayMathBlock extends DisplayMathBlock {
  startLine: number;
}

/** Display fragments of `lines[start..end)` that begin and end on their own lines. */
export function findDisplayMathBlocks(lines: string[], start: number, end: number): LocatedDisplayMathBlock[] {
  const text = lines.slice(start).join("\n");
  const lineOf = (offset: number) => start + text.slice(0, offset).split("\n").length - 1;
  const paragraphEnd = lines.slice(start, end).join("\n").length;
  const blocks: LocatedDisplayMathBlock[] = [];
  for (const fragment of findMathFragments(text)) {
    if (!fragment.display || fragment.start > paragraphEnd || fragment.delimiter === "env") continue;
    const lineStart = text.lastIndexOf("\n", fragment.start - 1) + 1;
    const lineEnd = text.indexOf("\n", fragment.end);
    if (text.slice(lineStart, fragment.start).trim() || text.slice(fragment.end, lineEnd < 0 ? text.length : lineEnd).trim()) continue;
    blocks.push({ startLine: lineOf(fragment.start), source: fragment.tex, nextLine: lineOf(fragment.end) + 1 });
  }
  return blocks;
}

export interface RenderedDisplayMath {
  lines: string[];
  cont: boolean[];
  join: string[];
  copy: Array<WrapCopyLine | null>;
}

export interface DisplayMathOptions {
  /** Original delimited source; whole-line copies of the block yield it. */
  source?: string;
  /** Punctuation that followed the closing delimiter, kept after the last row. */
  trailing?: string;
}

/**
 * Render a display expression as an indented block. Rows after the first are
 * continuations of one logical line, so a line yank copies the whole block
 * (as its TeX source when `options.source` is given).
 */
export function renderDisplayMath(source: string, width: number, options: DisplayMathOptions = {}): RenderedDisplayMath {
  const safeWidth = Math.max(1, width);
  const indent = safeWidth >= 24 ? 2 : 0;
  const trailing = options.trailing ?? "";
  const layout = displayRows(source, safeWidth - indent - termWidth(trailing));
  const rows = layout.rows.length > 0 ? layout.rows : [""];
  if (trailing) {
    const base = Math.min(layout.lastBase, rows.length - 1);
    const end = Math.max(...rows.map(row => termWidth(row)));
    // Align after the widest row so stacked fractions keep their columns.
    rows[base] += " ".repeat(Math.max(0, end - termWidth(rows[base]))) + trailing;
  }

  const pad = " ".repeat(indent);
  const lines = rows.map(row => (row ? pad + row : row));
  const copy = rows.map((row, index): WrapCopyLine => ({
    text: row,
    displayStart: row ? indent : 0,
    ...(options.source !== undefined ? { source: index === 0 ? options.source : null } : {}),
  }));
  return {
    lines,
    cont: rows.map((_, index) => index > 0),
    join: rows.map((_, index) => (index > 0 ? "\n" : "")),
    copy,
  };
}

export interface ExtractedDisplayMath {
  /** Markdown with each display fragment replaced by one placeholder line. */
  text: string;
  blocks: Array<{
    tex: string;
    /** Original delimited source (list indentation removed) for copies. */
    source: string;
    /** Indentation or blockquote markers to repeat before each rendered row. */
    prefix: string;
    trailing: string;
  }>;
}

/** A block's source lines without the indentation they share with its opening line (a list item's). */
function blockSource(source: string, prefix: string): string {
  if (!source.includes("\n") || prefix.includes(">")) return source;
  const lines = (prefix + source).split("\n");
  const indent = Math.min(...lines.filter(current => current.trim()).map(current => /^[ \t]*/.exec(current)![0].length));
  return lines.map(current => current.slice(Math.min(indent, /^[ \t]*/.exec(current)![0].length)).trimEnd()).join("\n");
}

export const DISPLAY_PLACEHOLDER = /^(\d+)$/;

/** The openers scanMath can match across paragraphs, even if not yet closed. */
function mayContainDisplayMath(text: string): boolean {
  return text.includes("$$") || text.includes("\\[") || text.includes("\\begin{");
}

/**
 * Move every display fragment onto its own line so the Markdown wrapper can
 * render it as a block, even when it appears mid-paragraph. `keepInline`
 * vetoes lines (such as table rows) where blocks cannot be placed.
 */
export function extractDisplayMath(text: string, keepInline: (line: string) => boolean = () => false): ExtractedDisplayMath | null {
  if (!mayContainDisplayMath(text) || /[]/.test(text)) return null;
  // The table veto depends on the opening line. Share it across every
  // expression there, even when the last one closes several lines later.
  let checkedThrough = -1;
  let inline = false;
  const fragments = findMathFragments(text).filter(fragment => {
    if (!fragment.display) return false;
    if (fragment.start > checkedThrough) {
      const lineStart = text.lastIndexOf("\n", fragment.start - 1) + 1;
      const lineEnd = text.indexOf("\n", fragment.start);
      checkedThrough = lineEnd < 0 ? text.length : lineEnd;
      inline = keepInline(text.slice(lineStart, checkedThrough));
    }
    return !inline;
  });
  if (fragments.length === 0) return null;

  const blocks: ExtractedDisplayMath["blocks"] = [];
  // Checking the last piece avoids flattening all output so far to see
  // whether adjacent expressions need a newline between them.
  const parts: string[] = [];
  let cursor = 0;
  let prefix = "";
  /** The cursor is in the middle of the line a display fragment closed on. */
  let afterFragment = false;
  const newline = () => {
    if (parts.length && !parts.at(-1)!.endsWith("\n")) parts.push("\n");
  };
  /** Copy source text, starting any rest-of-line after a fragment on its own line. */
  const emit = (lead: string, quote: string) => {
    let rest = lead;
    if (afterFragment) {
      const lineBreak = rest.indexOf("\n");
      const sameLine = lineBreak < 0 ? rest : rest.slice(0, lineBreak);
      if (sameLine.trim()) {
        newline();
        parts.push(prefix + sameLine.trim());
      }
      if (lineBreak < 0) return;
      rest = rest.slice(lineBreak);
    }
    const lastBreak = rest.lastIndexOf("\n");
    if (lastBreak >= 0) parts.push(rest.slice(0, lastBreak + 1));
    const sameLine = rest.slice(lastBreak + 1);
    if (sameLine.trim() && sameLine.trim() !== quote.trim()) parts.push(sameLine.trimEnd());
  };
  // On the same closing line the next fragment keeps its predecessor's
  // prefix. Only a new line needs another indentation and quote check.
  let lineEnd = -1;
  fragments.forEach((fragment, index) => {
    if (fragment.start > lineEnd) {
      const lineStart = text.lastIndexOf("\n", fragment.start - 1) + 1;
      const lineLead = text.slice(lineStart, fragment.start);
      const quote = lineLead.match(QUOTE_PREFIX)?.[0] ?? "";
      emit(text.slice(cursor, fragment.start), quote);
      prefix = quote.includes(">") ? quote : lineLead.match(/^[ \t]*/)?.[0] ?? "";
    } else {
      emit(text.slice(cursor, fragment.start), "");
    }
    if (fragment.end > lineEnd) {
      const lineEndIndex = text.indexOf("\n", fragment.end);
      lineEnd = lineEndIndex < 0 ? text.length : lineEndIndex;
    }
    newline();
    parts.push(`${prefix}\uE0F0${blocks.length}\uE0F1`);

    const nextOnLine = fragments[index + 1] !== undefined && fragments[index + 1].start < lineEnd;
    const after = nextOnLine ? "" : text.slice(fragment.end, lineEnd);
    const trailing = !nextOnLine && DISPLAY_TRAILING.test(after) ? after.trim() : "";
    blocks.push({ tex: fragment.tex, source: blockSource(text.slice(fragment.start, fragment.end), prefix), prefix, trailing });
    afterFragment = nextOnLine || after.trim() !== "" && !trailing;
    cursor = afterFragment ? fragment.end : lineEnd;
  });
  emit(text.slice(cursor), "");
  return { text: parts.join(""), blocks };
}
