import type { ChatTitles } from "../chatrefs";
import { theme } from "../theme";
import { formatMarkdownChunks, independentText, stripMarkdown, termWidth, wrapLongWord, isHorizontalRule } from "./formatting";
import { FENCE_OPEN_RE, isFenceClose, renderCodeBlockWrapped, stripFenceIndent, type StreamingFence } from "./codeblocks";
import { isTableLine, renderTableBlock, type StreamingTable } from "./tables";
import { DISPLAY_PLACEHOLDER, extractDisplayMath, mathFenceTex, renderDisplayMath, renderInlineMathLines, type ExtractedDisplayMath, type InlineMathCache } from "./math";
import { rowFlow, type RowFlow, type WrapCopyLine, type WrapImage, type WrapImageRow } from "../textwrap";
import type { LinkSpan } from "../links";
import { wrapLinkedParagraphs, type LinkedLine } from "./linkwrap";

/** Settled rows are keyed on Markdown *after* display math extraction. */
export interface MarkdownPrefix {
  text: string;
  rows: number;
  /** A following line that separated this paragraph or ended a run of table rows. */
  nextLine?: string;
  blocks?: ExtractedDisplayMath["blocks"];
}

function matchesPrefix(prefix: MarkdownPrefix, text: string, display: ExtractedDisplayMath | null): boolean {
  if (!text.startsWith(prefix.text)) return false;
  if (prefix.nextLine !== undefined && !text.startsWith(prefix.nextLine + "\n", prefix.text.length)) return false;
  // Identical placeholder lines can now refer to different expressions.
  // Literal placeholder characters also disable extraction for the whole text.
  if (!display || !prefix.blocks) return !display && !prefix.blocks;
  return prefix.blocks.every((old, i) => {
    const block = display.blocks[i];
    return block && old.tex === block.tex && old.source === block.source
      && old.prefix === block.prefix && old.trailing === block.trailing;
  });
}

export interface MarkdownWrapResult {
  lines: string[];
  links?: LinkSpan[][];
  /** true for visual lines that are continuations of the previous logical line. */
  cont: boolean[];
  /** separator to reinsert before each continuation line when reconstructing plain text. */
  join: string[];
  /** Optional per-row plain source projection for vim yanks/copies. */
  copy?: Array<WrapCopyLine | null>;
  /** How each paragraph row joins its paragraph (see WrapResult.flow). */
  flow: Array<RowFlow | undefined>;
  /** Rows covered by a display-math image (see MarkdownWrapOptions.displayMath). */
  images?: Array<WrapImageRow | undefined>;
  /** When streaming, the caller prepends these rows from the previous result. */
  reusedRows?: number;
  prefix?: MarkdownPrefix;
}

/** Reusable measurements for the last paragraph under the same layout and theme. */
export interface StreamingParagraph {
  inlineMath?: ReadonlyMap<string, string>;
  linked?: LinkedLine[];
  rows?: Array<{ source: string; width: number; wrapped: RawWrapResult }>;
}

export interface MarkdownWrapOptions {
  titles?: ChatTitles;
  /** Track rows through the last complete paragraph boundary. */
  trackPrefix?: boolean;
  /** Supply only when retaining the old rows for the same layout and theme. */
  previousPrefix?: MarkdownPrefix;
  /** Independent source lines for the unfinished part of a streamed reply. */
  previousLines?: readonly string[];
  onStreamingLines?: (lines: string[]) => void;
  previousFence?: StreamingFence;
  onStreamingFence?: (fence: StreamingFence) => void;
  previousTable?: StreamingTable;
  onStreamingTable?: (table: StreamingTable) => void;
  previousParagraph?: StreamingParagraph;
  onStreamingParagraph?: (paragraph: StreamingParagraph) => void;
  /**
   * Renders a display block (`tex` without delimiters, `source` the original
   * delimited fragment) as image rows, or returns null to keep the Unicode text.
   */
  displayMath?: (tex: string, width: number, source: string) => {
    lines: string[];
    cont: boolean[];
    join: string[];
    copy: Array<WrapCopyLine | null>;
    images: Array<WrapImageRow | undefined>;
  } | null;
}

function pushStandaloneLines(result: string[], cont: boolean[], join: string[], copy: Array<WrapCopyLine | null>, lines: string[]): void {
  for (const line of lines) {
    result.push(line);
    cont.push(false);
    join.push("");
    copy.push(null);
  }
}

/**
 * Main markdown-aware word wrapping function.
 *
 * Processes text line by line and:
 * 1. Detects fenced code blocks and renders them with syntax highlighting
 * 2. Renders display TeX math (`$$`, `\\[`, math environments, ```math
 *    fences) as indented Unicode blocks; inline math renders within its
 *    paragraph
 * 3. Detects table blocks and renders with box-drawing (pipe lines that
 *    are not a renderable table wrap like a paragraph)
 * 4. Detects horizontal rules and renders them as box-drawing lines
 * 5. For regular paragraph text, word-wraps to fit within width and
 *    applies inline markdown formatting (bold/italic/code)
 *
 * Output lines are fully formatted — the caller only needs to indent them.
 *
 * @param text The markdown text to wrap
 * @param width The width to wrap to
 * @param bgRestore Controls markdown formatting:
 *   - When provided (non-null), means we're rendering an assistant message — apply formatMarkdown
 *   - When null/undefined, it's a user message — keep text plain
 * @returns Wrapped, formatted lines plus continuation flags
 */
export function markdownWordWrap(text: string, width: number, bgRestore?: string, options: MarkdownWrapOptions = {}): MarkdownWrapResult {
  if (width < 1) return { lines: [text], cont: [false], join: [""], flow: [] };

  // Display math becomes placeholder lines first, so a display expression in
  // the middle of a paragraph (or list item, or blockquote) renders as a block.
  const displayMath = bgRestore != null ? extractDisplayMath(text, isTableLine) : null;
  const input = displayMath?.text ?? text;
  // Reuse layouts across the reply, without retaining them after the wrap.
  const formulas: InlineMathCache = {};
  // A closer can span blank lines and replace previously rendered text.
  // Compare *after* extraction so these replacements invalidate old rows.
  // Image indices and pending rasterizations require visiting every display.
  const trackPrefix = options.trackPrefix && !(displayMath && options.displayMath);
  let prefix = trackPrefix && options.previousPrefix && matchesPrefix(options.previousPrefix, input, displayMath)
    ? options.previousPrefix : undefined;
  const reusedRows = prefix?.rows ?? 0;
  const inputLines = input.slice(prefix?.text.length ?? 0).split("\n");
  if (options.onStreamingLines && inputLines.length > 1) {
    // Bun can keep a split line as a slice of the entire input. Reusing
    // paragraphs, code chunks or table cells from many frames then pins
    // every intermediate reply. Only changed lines need a new copy.
    for (let i = 0; i < inputLines.length; i++) {
      const line = inputLines[i];
      if (!line) continue;
      const old = options.previousLines?.[i];
      inputLines[i] = old === line ? old : independentText(line);
    }
  }
  const result: string[] = [];
  const cont: boolean[] = [];
  const join: string[] = [];
  const copy: Array<WrapCopyLine | null> = [];
  const links: LinkSpan[][] = [];
  const flow: Array<RowFlow | undefined> = [];
  const images: Array<WrapImageRow | undefined> = [];
  /** One display block: an image when options.displayMath provides one, else Unicode rows. */
  const pushDisplayMath = (block: ExtractedDisplayMath["blocks"][number]) => {
    // A block inside a list item or blockquote keeps that line prefix.
    const prefixWidth = termWidth(block.prefix);
    const blockWidth = Math.max(1, width - prefixWidth);
    const image = options.displayMath?.(block.tex, blockWidth, block.source) ?? null;
    if (image) {
      const shifted = new Map<WrapImage, WrapImage>();
      image.images.forEach((row, index) => {
        if (!row) return;
        let moved = shifted.get(row.image);
        if (!moved) {
          moved = prefixWidth > 0 ? { ...row.image, col: row.image.col + prefixWidth } : row.image;
          shifted.set(row.image, moved);
        }
        images[result.length + index] = { image: moved, row: row.row };
      });
    }
    const rendered = image ?? renderDisplayMath(block.tex, blockWidth, { source: block.source, trailing: block.trailing });
    for (let i = 0; i < rendered.lines.length; i++) {
      const line = rendered.lines[i];
      const row = rendered.copy[i];
      result.push(image || line || block.prefix.includes(">") ? block.prefix + line : line);
      cont.push(rendered.cont[i]);
      join.push(rendered.join[i]);
      copy.push(row && prefixWidth > 0 ? { ...row, displayStart: row.displayStart + prefixWidth } : row);
    }
  };

  let stableEnd = 0;
  let stableRows = 0;
  let stableDisplays = prefix?.blocks?.length ?? 0;
  let nextLine: string | undefined;
  let sawImageMathFence = false;
  let i = 0;
  // A rule, display or closed fence ends the preceding paragraph just
  // like a blank line. Its final line can still change until a newline.
  const settle = (boundary?: string) => {
    if (trackPrefix && !sawImageMathFence && i < inputLines.length) {
      stableEnd = i;
      stableRows = result.length;
      nextLine = boundary;
    }
  };
  while (i < inputLines.length) {
    // The start of a table or fence can settle the preceding prose,
    // and the first non-table line can settle a table. A rewrite of
    // that line could make the two blocks one again.
    if (trackPrefix && i > stableEnd && i + 1 < inputLines.length) settle(inputLines[i]);
    // Detect fenced code blocks: ```language ... ```
    // Only for assistant messages (bgRestore is the markdown-mode signal)
    const fenceMatch = bgRestore != null ? inputLines[i].match(FENCE_OPEN_RE) : null;
    if (fenceMatch) {
      const openingIndent = fenceMatch[1] || "";
      const fenceLen = fenceMatch[2].length;
      const language = (fenceMatch[3] || "").trim().split(/\s+/, 1)[0] || "";
      const codeLines: string[] = [];
      i++; // skip opening fence
      while (i < inputLines.length && !isFenceClose(inputLines[i], fenceLen)) {
        codeLines.push(stripFenceIndent(inputLines[i], openingIndent));
        i++;
      }
      const closed = i < inputLines.length;
      if (closed) i++; // skip closing fence
      // A closed ```math fence is display math (an unclosed one is still streaming).
      const tex = closed ? mathFenceTex(language, codeLines) : null;
      if (tex) {
        sawImageMathFence = !!options.displayMath;
        const fence = "`".repeat(fenceLen);
        pushDisplayMath({ tex, source: [fence + language, ...codeLines, fence].join("\n"), prefix: openingIndent, trailing: "" });
        settle();
        continue;
      }
      // Until a newline follows the closing ticks they could become code again.
      const stable = closed && i < inputLines.length;
      const rendered = renderCodeBlockWrapped(codeLines, language, width, options.previousFence, stable ? undefined : options.onStreamingFence);
      for (let row = 0; row < rendered.lines.length; row++) {
        result.push(rendered.lines[row]);
        cont.push(rendered.cont[row]);
        join.push(rendered.join[row]);
        copy.push(rendered.copy[row]);
      }
      if (stable) settle();
      continue;
    }

    const placeholder = displayMath ? displayMathBlock(inputLines[i], displayMath) : null;
    if (placeholder) {
      pushDisplayMath(placeholder.block);
      i++;
      settle();
      if (stableEnd === i) stableDisplays = placeholder.index + 1;
      continue;
    }

    // Detect table blocks: consecutive lines matching markdown table syntax
    if (isTableLine(inputLines[i])) {
      const start = i;
      while (i < inputLines.length && isTableLine(inputLines[i])) {
        i++;
      }
      const tableLines = inputLines.slice(start, i);
      const tableLinks: LinkSpan[][] = [];
      const rendered = renderTableBlock(tableLines, width, bgRestore, tableLinks, options.previousTable, options.onStreamingTable);
      if (!rendered) {
        wrapParagraphBlock(tableLines, width, result, cont, join, copy, flow, formulas, bgRestore, links, options.titles);
        continue;
      }
      for (let row = 0; row < rendered.length; row++) links[result.length + row] = tableLinks[row] ?? [];
      pushStandaloneLines(result, cont, join, copy, rendered);
      continue;
    }

    // Detect horizontal rules
    if (bgRestore != null && isHorizontalRule(inputLines[i])) {
      // Render as a thin box-drawing line
      const hrWidth = Math.min(width, 40); // cap at 40 chars
      result.push(theme.muted + "─".repeat(hrWidth) + theme.reset);
      cont.push(false);
      join.push("");
      copy.push(null);
      i++;
      settle();
      continue;
    }

    // Regular paragraph text.  Collect consecutive non-special physical lines
    // so inline markdown can span hard newlines while preserving those line
    // breaks in the rendered output.
    const paragraphLines: string[] = [];
    while (i < inputLines.length) {
      const line = inputLines[i];
      if (line === "") break;
      if (bgRestore != null && line.match(FENCE_OPEN_RE)) break;
      if (displayMath && displayMathBlock(line, displayMath)) break;
      if (isTableLine(line)) break;
      if (bgRestore != null && isHorizontalRule(line)) break;
      paragraphLines.push(line);
      i++;
    }

    if (paragraphLines.length > 0) {
      // A hard newline can still continue this paragraph. Blank lines
      // and complete block separators already settle its rows.
      const stream = i + 1 >= inputLines.length && options.onStreamingParagraph ? options : undefined;
      wrapParagraphBlock(paragraphLines, width, result, cont, join, copy, flow, formulas, bgRestore, links, options.titles, stream);
      continue;
    }

    wrapParagraphBlock([inputLines[i]], width, result, cont, join, copy, flow, formulas, bgRestore, links, options.titles);
    i++;
    settle();
  }

  if (options.onStreamingLines && inputLines.length > 1) {
    options.onStreamingLines(stableEnd ? inputLines.slice(stableEnd) : inputLines);
  }
  if (trackPrefix && stableEnd) {
    let offset = input.length;
    for (let line = inputLines.length - 1; line >= stableEnd; line--) {
      offset -= inputLines[line].length + (line === stableEnd ? 0 : 1);
    }
    // A final display can still lose its trailing punctuation when more
    // prose arrives. Only compare formulas whose rows will be reused.
    const blocks = displayMath?.blocks.slice(0, stableDisplays);
    prefix = { text: input.slice(0, offset), rows: reusedRows + stableRows, nextLine, blocks };
  }
  return {
    lines: result, cont, join, copy, links, flow,
    ...(images.length > 0 ? { images } : {}),
    ...(prefix ? { prefix, reusedRows } : {}),
  };
}

function displayMathBlock(line: string, extracted: ExtractedDisplayMath): { index: number; block: ExtractedDisplayMath["blocks"][number] } | null {
  if (!line.includes("\uE0F0")) return null;
  const index = line.trimStart().replace(/^(?:>[ \t]?)*/, "").match(DISPLAY_PLACEHOLDER)?.[1];
  const block = index === undefined ? undefined : extracted.blocks[Number(index)];
  return block ? { index: Number(index), block } : null;
}

interface RawWrapResult {
  lines: string[];
  join: string[];
  /** Went through word measurement, including short non-ASCII lines. */
  measured?: boolean;
}

/**
 * Wraps one physical paragraph line to fit within width, but leaves markdown
 * markers in place. Formatting is applied later across all related visual
 * chunks so spans can cross soft wraps and hard newlines.
 */
function wrapParagraphRaw(paragraph: string, width: number, bgRestore?: string): RawWrapResult {
  if (paragraph === "") return { lines: [""], join: [""] };
  // If even the markers fit, later formatting can only make an ASCII
  // line shorter. Leave whitespace normalization to the word loop.
  if (paragraph.length <= width && !/[^\x20-\x7e]|^ |  | $/.test(paragraph)) {
    return { lines: [paragraph], join: [""] };
  }

  // In markdown mode, measure visible width excluding markers.
  // In plain mode, measure raw terminal width.
  const hasInlineMarkdown = bgRestore != null && /[*`]/.test(paragraph);
  const measure = hasInlineMarkdown
    ? (s: string) => termWidth(stripMarkdown(s))
    : termWidth;
  const measuredWidths = new Map<string, number>();
  const measureCached = (s: string): number => {
    const cached = measuredWidths.get(s);
    if (cached !== undefined) return cached;
    const width = measure(s);
    measuredWidths.set(s, width);
    return width;
  };

  const wrapped: string[] = [];
  const wrappedJoin: string[] = [];
  // No-break spaces (used inside rendered math) keep their words together.
  const words = paragraph.split(/[^\S\u00A0]+/);
  let line = "";
  let lineJoin = "";
  let lineWidth = 0;

  const startLineWithWord = (word: string, firstJoin: string) => {
    const wordWidth = measureCached(word);
    if (wordWidth <= width) {
      line = word;
      lineJoin = firstJoin;
      lineWidth = wordWidth;
      return;
    }
    ({ line, lineJoin } = wrapLongWord(word, width, firstJoin, wrapped, wrappedJoin));
    lineWidth = measureCached(line);
  };

  for (const word of words) {
    if (line === "") {
      startLineWithWord(word, wrapped.length > 0 ? " " : "");
    } else {
      const wordWidth = measureCached(word);
      if (lineWidth + 1 + wordWidth <= width) {
        line += " " + word;
        lineWidth += 1 + wordWidth;
      } else {
        wrapped.push(line);
        wrappedJoin.push(lineJoin);
        startLineWithWord(word, " ");
      }
    }
  }
  if (line !== "") {
    wrapped.push(line);
    wrappedJoin.push(lineJoin);
  }

  return { lines: wrapped, join: wrappedJoin, measured: true };
}

/**
 * A reply line's block shape: a heading, a list item, a quote or an indented
 * line. `first` is drawn before its first visual row and `rest` before the
 * rows it wraps onto (same width); `marker` is the source marker its first
 * row's copy keeps.
 */
interface LineShape {
  content: string;
  first: string;
  rest: string;
  width: number;
  marker: string;
  heading: boolean;
}

const QUOTE_BAR = "┃ ";

function lineShape(line: string): LineShape | null {
  const heading = line.match(/^ {0,3}#{1,6}[ \t]+/);
  if (heading && !/[\r\n\u2028\u2029]/.test(line)) {
    // Only try the optional closing hashes at the start of a whitespace
    // run. Trying every suffix of long interior padding is quadratic.
    const content = line.slice(heading[0].length).replace(/(?<![ \t])[ \t]+(?:#+[ \t]*)?$/, "");
    return { content, first: "", rest: "", width: 0, marker: "", heading: true };
  }
  const quote = line.match(/^ {0,3}((?:>[ \t]?)+)(.*)$/);
  if (quote) {
    const depth = (quote[1]!.match(/>/g) ?? []).length;
    const bar = theme.muted + QUOTE_BAR.repeat(depth) + theme.text;
    return { content: quote[2]!, first: bar, rest: bar, width: depth * termWidth(QUOTE_BAR), marker: "", heading: false };
  }
  const item = line.match(/^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/);
  if (item) {
    const indent = item[1]!.replace(/\t/g, "    ");
    const first = `${indent}${item[2]} `;
    const width = termWidth(first);
    return { content: item[3]!, first, rest: " ".repeat(width), width, marker: `${item[2]} `, heading: false };
  }
  const indented = line.match(/^([ \t]+)(\S.*)$/);
  if (indented) {
    const indent = indented[1]!.replace(/\t/g, "    ");
    return { content: indented[2]!, first: indent, rest: indent, width: termWidth(indent), marker: "", heading: false };
  }
  return null;
}

function wrapParagraphBlock(
  paragraphs: string[],
  width: number,
  result: string[],
  cont: boolean[],
  join: string[],
  copy: Array<WrapCopyLine | null>,
  flow: Array<RowFlow | undefined>,
  formulas: InlineMathCache,
  bgRestore?: string,
  links: LinkSpan[][] = [],
  titles?: ChatTitles,
  stream?: MarkdownWrapOptions,
): void {
  const previous = stream?.previousParagraph;
  // Only the unfinished paragraph survives to the next streaming frame.
  const inlineMath: InlineMathCache = stream ? { previous: previous?.inlineMath } : formulas;
  const math = bgRestore != null ? renderInlineMathLines(paragraphs, inlineMath) : null;
  let rows: StreamingParagraph["rows"];
  let linked: StreamingParagraph["linked"];
  const shapedParagraphs = math?.lines ?? paragraphs;
  // A reply's headings, list items, quotes and indented lines wrap inside their shape.
  const shapes = bgRestore != null ? shapedParagraphs.map(lineShape) : shapedParagraphs.map(() => null);
  const sourceParagraphs = shapedParagraphs.map((paragraph, p) => shapes[p]?.content ?? paragraph);
  const widths = shapes.map(shape => Math.max(1, width - (shape?.width ?? 0)));
  const from = result.length;
  /** The paragraph of each pushed row, and whether it opens it. */
  const rowParagraph: number[] = [];
  const rowOpens: boolean[] = [];
  const pushFlow = (row: number, paragraph: number, join: string | null) => {
    if (bgRestore != null) flow[row] = rowFlow(shapes[paragraph]?.rest ?? "", join);
  };

  if (bgRestore != null && (titles || sourceParagraphs.some(paragraph => /\]\(|https?:\/\//i.test(paragraph)))) {
    const inputs = sourceParagraphs.map(line => line.trim().replace(/\s+/g, " "));
    if (stream && inputs.length > 1) linked = [];
    const cache = linked ? { previous: previous?.linked, current: linked } : undefined;
    const wrapped = wrapLinkedParagraphs(inputs, widths, bgRestore, titles, cache);
    let paragraph = -1;
    // Keep row counts out of the argument list. A single long reply can
    // exceed the stack limit when spread into push().
    for (let row = 0; row < wrapped.lines.length; row++) {
      const continued = wrapped.cont[row];
      if (!continued) paragraph++;
      rowParagraph.push(paragraph);
      rowOpens.push(!continued);
      links[result.length] = wrapped.links[row];
      pushFlow(result.length, paragraph, continued ? wrapped.breaks[row] : null);
      result.push(wrapped.lines[row]);
      cont.push(continued);
      join.push(wrapped.join[row]);
      const source = math?.sources[paragraph];
      const projection = wrapped.copy[row];
      copy.push(source == null ? projection : {
        text: stripAnsi(wrapped.lines[row]!), displayStart: 0, ...projection,
        source: continued ? null : source,
      });
    }
  } else {
    const rawLines: string[] = [];
    const parseJoin: string[] = [];

    // Whole-line copies of a line with math yield its TeX source.
    const copySources: Array<string | null | undefined> = [];
    for (let p = 0; p < sourceParagraphs.length; p++) {
      // Wrapping a physical line depends only on its body and available
      // width. Bold and code spans may close in the new tail, so always
      // run the formatter over all chunks below.
      const source = sourceParagraphs[p];
      const available = widths[p]!;
      const prior = previous?.rows?.[p];
      const same = prior?.source === source && prior.width === available;
      const wrapped = same ? prior.wrapped : wrapParagraphRaw(source, available, bgRestore);
      if (stream && sourceParagraphs.length > 1 && wrapped.measured) {
        // Keep normalized spaces and tabs as rendered. A word sliced from
        // a joined math paragraph could pin the entire old reply per row.
        if (!same) wrapped.lines = wrapped.lines.map(independentText);
        (rows ??= [])[p] = { source, width: available, wrapped };
      }
      const mathSource = math?.sources[p] ?? null;
      for (let i = 0; i < wrapped.lines.length; i++) {
        copySources.push(mathSource === null ? undefined : i === 0 ? mathSource : null);
        rawLines.push(wrapped.lines[i]);
        parseJoin.push(i === 0 ? (rawLines.length === 1 ? "" : "\n") : wrapped.join[i]);
        cont.push(i > 0);
        join.push(i > 0 ? wrapped.join[i] : "");
        rowParagraph.push(p);
        rowOpens.push(i === 0);
        pushFlow(from + rawLines.length - 1, p, i === 0 ? null : wrapped.join[i]);
      }
    }

    const shouldFormatMarkdown = bgRestore != null && sourceParagraphs.some(paragraph => /[*`]/.test(paragraph));
    const rendered = shouldFormatMarkdown
      ? formatMarkdownChunks(rawLines, parseJoin, bgRestore)
      : rawLines;

    for (let index = 0; index < rendered.length; index++) {
      const row = rendered[index];
      const source = copySources[index];
      result.push(row);
      copy.push(source === undefined ? null : { text: stripAnsi(row).replace(/ /g, " "), displayStart: 0, source });
    }
  }

  if (rows || linked || inlineMath?.current) stream?.onStreamingParagraph?.({ rows, linked, inlineMath: inlineMath?.current });
  if (!shapes.some(Boolean)) return;
  for (let row = 0; row < rowParagraph.length; row++) {
    const shape = shapes[rowParagraph[row]!];
    if (!shape) continue;
    const at = from + row;
    const body = result[at]!;
    const text = copy[at]?.text ?? stripAnsi(body).replace(/ /g, " ");
    result[at] = (rowOpens[row] ? shape.first : shape.rest)
      + (shape.heading ? theme.bold + body.split(theme.boldOff).join("") + theme.boldOff : body);
    // Link spans are relative to the rendered row, including its list or quote prefix.
    for (const link of links[at] ?? []) {
      link.start += shape.width;
      link.end += shape.width;
    }
    // Copies leave the bar and the hanging indent out; an item's first row keeps its marker.
    const keepsMarker = rowOpens[row] && shape.marker !== "";
    const projected = keepsMarker ? shape.marker + text : text;
    const displayStart = keepsMarker ? shape.width - termWidth(shape.marker) : shape.width;
    const projection = copy[at];
    if (keepsMarker && projection?.refs) {
      for (const ref of projection.refs) {
        ref.start += shape.marker.length;
        ref.end += shape.marker.length;
      }
    }
    copy[at] = { ...projection, text: projected, displayStart };
  }
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}
