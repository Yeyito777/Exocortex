import { rowRefs, rowSpans, type ChatTitles } from "../chatrefs";
import type { WrapCopyLine } from "../textwrap";
import { wrapAnsiLine } from "../ansiwrap";
import type { LinkSpan } from "../links";
import { stripAnsi } from "../historymotions";
import { formatMarkdownChunksWithLinks } from "./formatting";

/** Format before wrapping: hidden destinations must not consume display width. */
export function wrapLinkedParagraphs(paragraphs: string[], width: number | readonly number[], bgRestore: string, titles?: ChatTitles) {
  const formatted = formatMarkdownChunksWithLinks(paragraphs, paragraphs.map((_, i) => i ? "\n" : ""), bgRestore, titles);
  const lines: string[] = [];
  const copy: Array<WrapCopyLine | null> = [];
  const cont: boolean[] = [];
  const join: string[] = [];
  const links: LinkSpan[][] = [];
  for (let p = 0; p < formatted.lines.length; p++) {
    const wrapped = wrapAnsiLine(formatted.lines[p], typeof width === "number" ? width : width[p]!);
    const paragraphLinks = formatted.links[p];
    const paragraphRefs = formatted.refs[p];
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
      join.push((refs?.[0]?.start ?? 0) < 0 ? "" : wrapped.joins[row]);
      offset += length;
    }
  }
  return { lines, cont, join, links, copy };
}
