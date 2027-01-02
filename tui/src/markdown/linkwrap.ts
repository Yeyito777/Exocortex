import { rowRefs, rowSpans, type ChatRef, type ChatTitles } from "../chatrefs";
import type { WrapCopyLine } from "../textwrap";
import { wrapAnsiLine } from "../ansiwrap";
import type { LinkSpan } from "../links";
import { stripAnsi } from "../historymotions";
import { formatMarkdownChunksWithLinks, independentText } from "./formatting";

export interface LinkedLine {
  source: string;
  width: number;
  wrapped: ReturnType<typeof wrapAnsiLine>;
  links: LinkSpan[];
  refs?: ChatRef[];
}

/** Format before wrapping: hidden destinations must not consume display width. */
export function wrapLinkedParagraphs(
  paragraphs: string[],
  width: number | readonly number[],
  bgRestore: string,
  titles?: ChatTitles,
  stream?: { previous?: LinkedLine[]; current: LinkedLine[] },
) {
  const lines: string[] = [];
  const copy: Array<WrapCopyLine | null> = [];
  const cont: boolean[] = [];
  const join: string[] = [];
  /** What each break took out of the drawn text; `join` leaves it out inside a chat title. */
  const breaks: string[] = [];
  const links: LinkSpan[][] = [];
  const push = (wrapped: LinkedLine["wrapped"], paragraphLinks: LinkSpan[], paragraphRefs?: ChatRef[]) => {
    let offset = 0;
    for (let row = 0; row < wrapped.lines.length; row++) {
      offset += wrapped.joins[row].length;
      const text = paragraphRefs || paragraphLinks.length ? stripAnsi(wrapped.lines[row]) : "";
      const length = text.length;
      const refs = paragraphRefs && rowRefs(paragraphRefs, offset, length);
      copy.push(refs?.length ? { text, refs, displayStart: 0 } : null);
      links.push(paragraphLinks.length ? rowSpans(paragraphLinks, offset, length)
        .map(span => ({ target: span.target, start: Math.max(0, span.start - offset), end: Math.min(length, span.end - offset) })) : []);
      lines.push(wrapped.lines[row]);
      cont.push(row > 0);
      breaks.push(wrapped.joins[row]);
      join.push((refs?.[0]?.start ?? 0) < 0 ? "" : wrapped.joins[row]);
      offset += length;
    }
  };
  const available = (p: number) => typeof width === "number" ? width : width[p]!;
  // A hard newline ends a URL but need not end a label, code span or
  // emphasis. From the first ambiguous line, parse the rest together.
  let p = 0;
  for (; stream && p + 1 < paragraphs.length; p++) {
    const cols = available(p);
    let line = stream.previous?.[p];
    if (!line || line.source !== paragraphs[p] || line.width !== cols) {
      const source = independentText(paragraphs[p]);
      const part = formatMarkdownChunksWithLinks([source], [""], bgRestore, titles);
      if (!part.selfContained) break;
      line = { source, width: cols, wrapped: wrapAnsiLine(part.lines[0], cols), links: part.links[0], refs: part.refs[0] };
    }
    stream.current.push(line);
    push(line.wrapped, line.links, line.refs);
  }
  const tail = p ? paragraphs.slice(p) : paragraphs;
  const formatted = formatMarkdownChunksWithLinks(tail, tail.map((_, i) => i ? "\n" : ""), bgRestore, titles);
  for (let i = 0; i < tail.length; i++) {
    push(wrapAnsiLine(formatted.lines[i], available(p + i)), formatted.links[i], formatted.refs[i]);
  }
  return { lines, cont, join, breaks, links, copy };
}
