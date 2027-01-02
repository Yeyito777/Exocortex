/**
 * Laying history rows out again at other widths, for the rows beside the side
 * cards. The history is wrapped once at the full chat width; a paragraph (a
 * list item, a quote…) is put back together here from its rows, and taken
 * again one row at a time at whatever width each row has. Every row it gives
 * knows which columns of the history's own rows it shows: cursor, selection,
 * links and the mouse all live in those.
 */

import { ansiRowAt, trailingSgr, leadingSgr, sgrAttributes } from "./ansiwrap";
import type { RenderLineAnchor } from "./conversation";
import { stripAnsi } from "./historymotions";
import { termWidth } from "./textwidth";

/** Columns of one history row shown in a drawn row. */
export interface RowSpan {
  lineIndex: number;
  /** First plain-text column of the history row shown. */
  col: number;
  /** Where it is in the drawn row's plain text. */
  at: number;
  length: number;
}

/** A drawn row wrapped from more than one history row. */
export interface ReflowedText {
  plain: string;
  spans: RowSpan[];
}

export interface FlowRow {
  line: string;
  /** Columns of hanging indent the drawn row repeats, which no history row holds. */
  prefixLength: number;
  /** At least one, in order. What lies between two is a break the history's own wrap took out. */
  spans: RowSpan[];
}

/** A place a row of a paragraph can start at. */
export interface FlowPosition {
  /** In the paragraph's line, with its styling. */
  raw: number;
  /** In its plain text. */
  plain: number;
  /** Styling in force there. */
  sgr: string;
}

/** History rows [first, end) as the one line they were wrapped from. */
export interface HistoryParagraph {
  first: number;
  end: number;
  line: string;
  /** Plain offset where each history row's own text starts. */
  starts: number[];
  /** Plain length of each history row's own text. */
  lengths: number[];
  /** Columns in front of that text in rows after the first. */
  indent: number;
  prefix: string;
}

export const PARAGRAPH_START: FlowPosition = { raw: 0, plain: 0, sgr: "" };

/** Whether this history row goes on with the paragraph of the row above it. */
export function continuesParagraph(anchor: RenderLineAnchor | undefined): boolean {
  return anchor?.flow != null && anchor.flow.join !== null;
}

/** The paragraph a history row is part of; a row that is not prose is one by itself. */
export function paragraphAt(lines: readonly string[], anchors: readonly RenderLineAnchor[], lineIndex: number): HistoryParagraph {
  let first = lineIndex;
  while (first > 0 && continuesParagraph(anchors[first])) first--;
  const prefix = anchors[first]?.flow?.prefix;
  const firstLine = lines[first] ?? "";
  const plain = stripAnsi(firstLine);
  if (prefix === undefined) {
    const indent = /^ +(?=\S)/.exec(plain)?.[0] ?? "";
    return { first, end: first + 1, line: firstLine, starts: [0], lengths: [plain.length], indent: indent.length, prefix: indent };
  }

  const starts = [0];
  const lengths = [plain.length];
  let line = "";
  /** The last row added, whole, and where its text not in `line` yet starts. */
  let row = firstLine;
  let from = 0;
  let end = first + 1;
  for (; continuesParagraph(anchors[end]); end++) {
    const { join } = anchors[end]!.flow!;
    const body = lines[end]!.slice(prefix.length);
    // The wrap closed the styling at the end of a row and opened it again on
    // the next. Inside one styled run (inline code) the break is styled too.
    const text = row.length - trailingSgr(row).length;
    const opening = text < row.length ? leadingSgr(body) : "";
    const styled = opening !== "" && sgrAttributes(row.slice(0, text)) === sgrAttributes(opening);
    line += row.slice(from, styled ? text : row.length) + join;
    row = body;
    from = styled ? opening.length : 0;
    const last = starts.length - 1;
    starts.push(starts[last]! + lengths[last]! + join!.length);
    lengths.push(stripAnsi(body).length);
  }
  return { first, end, line: line + row.slice(from), starts, lengths, indent: stripAnsi(prefix).length, prefix };
}

/** Where history row `lineIndex` starts within its paragraph's plain text. */
export function paragraphOffset(paragraph: HistoryParagraph, lineIndex: number): number {
  return paragraph.starts[lineIndex - paragraph.first]!;
}

/** The raw end of the first `columns` plain characters of a line. */
function rawOffset(line: string, columns: number): number {
  let raw = 0;
  while (columns > 0 && raw < line.length) {
    const sgr = leadingSgr(line, raw);
    if (sgr) raw += sgr.length;
    else {
      raw++;
      columns--;
    }
  }
  return raw;
}

/** The history rows' columns shown by the paragraph's plain text from `start`, `length` long. */
function rowSpans(paragraph: HistoryParagraph, start: number, length: number, at: number): RowSpan[] {
  const { first, starts, lengths, indent } = paragraph;
  let index = starts.length - 1;
  while (index > 0 && starts[index]! > start) index--;
  const spans: RowSpan[] = [];
  for (; index < starts.length && (spans.length === 0 || starts[index]! < start + length); index++) {
    const from = Math.max(start, starts[index]!);
    const to = Math.min(start + length, starts[index]! + lengths[index]!);
    if (to <= from && !(length === 0 && spans.length === 0)) continue;
    spans.push({
      lineIndex: first + index,
      col: from - starts[index]! + (index > 0 ? indent : 0),
      at: at + from - start,
      length: Math.max(0, to - from),
    });
  }
  return spans;
}

/** Take one row of a paragraph, `width` columns wide at most, and where the next one starts (null after the last). */
export function takeParagraphRow(
  paragraph: HistoryParagraph,
  position: FlowPosition,
  width: number,
): { row: FlowRow; next: FlowPosition | null } {
  const { line, indent } = paragraph;
  // The indentation (with a list item's marker) is no place to break: the
  // first word stays with it, and breaks like any other word too long for a row.
  const opens = position.raw === 0;
  const fits = indent > 0 && termWidth(stripAnsi(paragraph.prefix)) < width;
  const lead = fits ? opens ? line.slice(0, rawOffset(line, indent)) : paragraph.prefix : "";
  const taken = ansiRowAt(
    line,
    opens ? lead.length : position.raw,
    Math.max(1, fits ? width - termWidth(stripAnsi(paragraph.prefix)) : width),
    opens ? "" : position.sgr,
  );
  const length = stripAnsi(taken.text).length + (opens && fits ? indent : 0);
  const prefixLength = opens || !fits ? 0 : indent;
  return {
    row: { line: lead + taken.text, prefixLength, spans: rowSpans(paragraph, position.plain, length, prefixLength) },
    next: taken.next < 0 ? null : { raw: taken.next, plain: position.plain + length + taken.join.length, sgr: taken.sgr },
  };
}
