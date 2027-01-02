/**
 * Plain terminal word wrapping helpers.
 *
 * Wrap results retain continuation metadata so history yanks can reconstruct
 * logical text without adding or losing separators at soft-wrap boundaries.
 */
import type { ChatRef } from "./chatrefs";
import { fitWrappedRow } from "./textwidth";
import type { LinkSpan } from "./links";
import type { KittyImageData } from "./kittyimages";

export interface WrapResult {
  lines: string[];
  links?: LinkSpan[][];
  /** true for visual lines that are continuations of the previous logical line. */
  cont: boolean[];
  /** separator to reinsert before each continuation line when reconstructing plain text. */
  join: string[];
  /**
   * Optional per-rendered-row projection used for vim yanks/copies.
   *
   * Most rendered rows are copied by stripping ANSI and trimming display padding.
   * Rows with markdown-only decoration (for example fenced-code gutters and
   * language labels) can provide their source text here so clipboard output does
   * not include those display-only markers.
   */
  copy?: Array<WrapCopyLine | null>;
  /** How each row of prose joins its paragraph, so it can be wrapped again at another width. */
  flow?: Array<RowFlow | undefined>;
  /** Rows covered by a terminal image (display math), and which of its rows each is. */
  images?: Array<WrapImageRow | undefined>;
  /** Some content rendered as text only because its image is not ready yet. */
  mathPending?: boolean;
}

/** A row of a paragraph (a list item, a quote…): absent on rows that keep their own shape, like code and tables. */
export interface RowFlow {
  /** What is drawn before the paragraph's wrapped rows (every row but its first); the first row's own lead is as wide. */
  readonly prefix: string;
  /** What the wrap took out before this row; null on the paragraph's first row. */
  readonly join: string | null;
}

const rowFlows = new Map<string, RowFlow>();

/** The same few prefixes repeat over a whole history: one object for each. */
export function rowFlow(prefix: string, join: string | null): RowFlow {
  const key = `${join ?? "\n"}|${prefix}`;
  let flow = rowFlows.get(key);
  if (!flow) rowFlows.set(key, flow = { prefix, join });
  return flow;
}

/** An image drawn over blank rows of a wrap result; presentation data only. */
export interface WrapImage {
  kitty: KittyImageData;
  /** 0-based column of the image's left edge within the row. */
  col: number;
  cols: number;
  rows: number;
  /** Ordinal among the images of one render, for a stable placement id. */
  index: number;
}

export interface WrapImageRow {
  image: WrapImage;
  row: number;
}

export interface WrapCopyLine {
  /** Inline chat titles, relative to text. */
  refs?: ChatRef[];
  /** Plain text represented by this visual row. */
  text: string;
  /** Column in the ANSI-stripped rendered row where `text` begins. */
  displayStart: number;
  /** Omit this display-only row entirely from yanks/copies. */
  skip?: boolean;
  /**
   * Whole-row copies (line, message and visual-line yanks) use this instead
   * of `text`; `null` omits the row from them. Rendered math sets it so those
   * copies yield the original TeX.
   */
  source?: string | null;
  /**
   * Rows sharing this object form one unit (a display-math image): a
   * charwise copy touching any of them yields their `text` once, whole.
   */
  atomic?: object;
}

function trimStartIndex(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const cp = text.codePointAt(i)!;
    const char = String.fromCodePoint(cp);
    if (char.trimStart() !== "") break;
    i += cp > 0xFFFF ? 2 : 1;
  }
  return i;
}

export function wordWrap(text: string, width: number): WrapResult {
  if (width <= 0) return { lines: [text], cont: [false], join: [""] };
  const lines: string[] = [];
  const cont: boolean[] = [];
  const join: string[] = [];

  for (const rawLine of text.split("\n")) {
    if (rawLine.length === 0) {
      lines.push(rawLine);
      cont.push(false);
      join.push("");
      continue;
    }

    let lineStart = 0;
    let first = true;
    let pendingJoin = "";
    for (;;) {
      const [fitEnd] = fitWrappedRow(rawLine, lineStart, width);
      if (fitEnd >= rawLine.length) break;

      const fit = rawLine.slice(lineStart, fitEnd);
      const breakRel = fit.lastIndexOf(" ");
      let breakAt = breakRel > 0 ? lineStart + breakRel : -1;
      let nextJoin = breakAt > 0 ? " " : "";

      if (fitEnd > lineStart && rawLine[fitEnd] === " " && rawLine[fitEnd - 1] !== " ") {
        // A space just past the width is the best break: the row is full. The
        // space is omitted visually but preserved as the copy/yank joiner for
        // the continuation row.
        breakAt = fitEnd;
        nextJoin = " ";
      }

      if (breakAt <= lineStart) breakAt = fitEnd;

      lines.push(rawLine.slice(lineStart, breakAt));
      cont.push(!first);
      join.push(first ? "" : pendingJoin);
      first = false;
      lineStart = trimStartIndex(rawLine, breakAt);
      pendingJoin = nextJoin;
    }
    if (lineStart < rawLine.length) {
      lines.push(rawLine.slice(lineStart));
      cont.push(!first);
      join.push(first ? "" : pendingJoin);
    }
  }

  return { lines, cont, join };
}
