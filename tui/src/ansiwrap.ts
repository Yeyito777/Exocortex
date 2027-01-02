/** Visible-width wrapping for already-rendered ANSI lines. */

import { nextGrapheme } from "./textwidth";

const ANSI_RESET = "\x1b[0m";

/** Remove visible leading spaces while retaining any SGR styling before them. */
export function trimAnsiLeadingSpaces(line: string, maxSpaces: number): { line: string; removed: number } {
  let cursor = 0;
  let removed = 0;
  let prefix = "";

  while (cursor < line.length) {
    if (line[cursor] === "\x1b") {
      const match = line.slice(cursor).match(/^\x1b\[[0-9;]*m/);
      if (!match) break;
      prefix += match[0];
      cursor += match[0].length;
      continue;
    }
    if (line[cursor] !== " " || removed >= maxSpaces) break;
    cursor++;
    removed++;
  }

  return { line: prefix + line.slice(cursor), removed };
}

/**
 * The SGR state after `sequence`. A 0 (or empty) parameter resets; the
 * arguments of an extended color (38/48/58 followed by `5;n` or `2;r;g;b`)
 * are not parameters, and a colon-form color (`38:2::0:5:15`) is one.
 */
function updateActiveSgr(active: string, sequence: string): string {
  const params = sequence.slice(2, -1).split(";");
  let lastReset = -1;
  for (let i = 0; i < params.length; i++) {
    const param = params[i];
    if (param === "38" || param === "48" || param === "58") {
      i += params[i + 1] === "5" ? 2 : params[i + 1] === "2" ? 4 : 0;
    } else if (Number(param) === 0) {
      lastReset = i;
    }
  }
  if (lastReset === -1) return active + sequence;
  return lastReset === params.length - 1 ? "" : sequence;
}

/**
 * Reopen a long run of Markdown styles without replaying every color change
 * since the last reset. Replaying each link's colors on every subsequent row
 * made the wrapped text quadratic. Leave compound or unfamiliar codes intact.
 */
function compactSgr(active: string): string {
  if (active.length < 96) return active;
  const sequences = active.match(/\x1b\[[0-9;]*m/g)!;
  const seen = new Set<string>();
  for (let i = sequences.length - 1; i >= 0; i--) {
    const sequence = sequences[i]!;
    const color = /^\x1b\[(38|48|58);(5;\d+|2;\d+;\d+;\d+)m$/.exec(sequence);
    let key: string;
    if (color && color[2]!.split(";").every(n => Number(n) <= 255)) {
      key = color[1]!;
    } else if (/^\x1b\[(?:[1-9]|2[2-9]|[34][0-7]|39|49|9[0-7]|10[0-7])m$/.test(sequence)) {
      // Drop only exact repeats. E.g. 22 clears faint as well as bold.
      key = sequence;
    } else {
      seen.clear();
      continue;
    }
    if (seen.has(key)) sequences[i] = "";
    else seen.add(key);
  }
  return sequences.join("");
}

interface AnsiRowTake {
  /** End of this row's text in the input. */
  lineEnd: number;
  /** Where the next row resumes, or -1 when this row ends the input. */
  restStart: number;
  /** SGR state the next row reopens with. */
  activeSgr: string;
  join: string;
}

const SGR_RE = /\x1b\[[0-9;]*m/y;
/** No-break spaces (inside rendered math) keep their words together. */
const WHITESPACE_RE = /^[^\S\u00A0]+$/u;

/**
 * Take one row starting at `start`. Works on offsets into the original line:
 * slicing the remainder for every row (or every escape) made wrapping a long
 * streamed paragraph quadratic in its length.
 */
function takeAnsiRow(input: string, start: number, width: number, carriedSgr: string): AnsiRowTake {
  let cursor = start;
  let visibleWidth = 0;
  let activeSgr = carriedSgr;
  let lastBreak: AnsiRowTake | null = null;

  while (cursor < input.length) {
    const code = input.charCodeAt(cursor);
    if (code === 0x1b) {
      SGR_RE.lastIndex = cursor;
      const match = SGR_RE.exec(input);
      if (match) {
        activeSgr = updateActiveSgr(activeSgr, match[0]);
        cursor += match[0].length;
        continue;
      }
    }

    // Most formatted prose is printable ASCII. An ASCII base followed by
    // a non-ASCII code unit can still have a combining mark attached.
    let glyphWidth = 1;
    let end = cursor + 1;
    let space: string | null = null;
    if (code >= 0x20 && code <= 0x7e && (end === input.length || input.charCodeAt(end) < 0x80)) {
      if (code === 0x20) space = " ";
    } else {
      [glyphWidth, end] = nextGrapheme(input, cursor);
      const glyph = input.slice(cursor, end);
      if (WHITESPACE_RE.test(glyph)) space = glyph;
    }
    if (visibleWidth + glyphWidth > width && visibleWidth > 0) {
      // Whitespace just past the width is the best break: the row is full.
      if (space) return { lineEnd: cursor, restStart: end, activeSgr, join: space };
      return lastBreak ?? { lineEnd: cursor, restStart: cursor, activeSgr, join: "" };
    }

    visibleWidth += glyphWidth;
    if (space && visibleWidth > glyphWidth) lastBreak = { lineEnd: cursor, restStart: end, activeSgr, join: space };
    cursor = end;
  }

  return { lineEnd: input.length, restStart: -1, activeSgr: "", join: "" };
}

/** Word-wrap an ANSI-authored line without splitting escape sequences. */
export function wrapAnsiLine(line: string, width: number): { lines: string[]; joins: string[] } {
  // At most two columns per code unit, one for ASCII. When even the
  // escapes fit there is no line break to carry their styling across.
  if (line.length * 2 <= width || (line.length <= width && !/[^\x00-\x7f]/.test(line))) {
    return { lines: [line], joins: [""] };
  }
  const lines: string[] = [];
  const joins: string[] = [];
  let row: AnsiRow = { text: "", next: 0, sgr: "", join: "" };
  while (row.next >= 0) {
    joins.push(row.join);
    row = ansiRowAt(line, row.next, Math.max(1, width), row.sgr);
    lines.push(row.text);
  }
  return { lines, joins };
}

/** One wrapped row of a longer line. */
export interface AnsiRow {
  /** Complete by itself: it opens with the styling in force and closes it. */
  text: string;
  /** Where the next row starts in the line, or -1 after the last one. */
  next: number;
  /** The styling the next row opens with. */
  sgr: string;
  /** The space the break took out. */
  join: string;
}

/**
 * The row of `line` that starts at `start`, with `sgr` in force there. A row
 * opens with the state active where the previous one broke; parsing that
 * prefix again would yield the same state, so it seeds the scan.
 */
export function ansiRowAt(line: string, start: number, width: number, sgr: string): AnsiRow {
  const taken = takeAnsiRow(line, start, width, sgr);
  const text = sgr + line.slice(start, taken.lineEnd);
  return {
    text: taken.restStart !== -1 && taken.activeSgr ? text + ANSI_RESET : text,
    next: taken.restStart,
    sgr: compactSgr(taken.activeSgr),
    join: taken.join,
  };
}

/** The styling sequences `line` has at `start`, before any text. */
export function leadingSgr(line: string, start = 0): string {
  let end = start;
  for (;;) {
    SGR_RE.lastIndex = end;
    const match = SGR_RE.exec(line);
    if (!match) return line.slice(start, end);
    end += match[0].length;
  }
}

/** The styling sequences `line` ends with, after all its text. */
export function trailingSgr(line: string): string {
  return /(?:\x1b\[[0-9;]*m)+$/.exec(line)?.[0] ?? "";
}

/** What the styling in `text` adds up to: two pieces of text drawn alike give the same string. */
export function sgrAttributes(text: string): string {
  const on = new Map<string, string>();
  for (const [, body] of text.matchAll(/\x1b\[([0-9;]*)m/g)) {
    const params = body!.split(";");
    for (let i = 0; i < params.length; i++) {
      const n = Number(params[i]);
      if (n === 38 || n === 48 || n === 58) {
        const length = params[i + 1] === "5" ? 3 : params[i + 1] === "2" ? 5 : 1;
        on.set(n === 38 ? "fg" : n === 48 ? "bg" : "underline color", params.slice(i, i + length).join(";"));
        i += length - 1;
      } else if (n === 0) on.clear();
      else if (n === 39) on.delete("fg");
      else if (n === 49) on.delete("bg");
      else if (n === 59) on.delete("underline color");
      else if (n === 22) { on.delete("1"); on.delete("2"); }
      else if (n >= 23 && n <= 29) on.delete(String(n - 20));
      else if ((n >= 30 && n <= 37) || (n >= 90 && n <= 97)) on.set("fg", String(n));
      else if ((n >= 40 && n <= 47) || (n >= 100 && n <= 107)) on.set("bg", String(n));
      else on.set(params[i]!, "");
    }
  }
  return [...on].sort(([a], [b]) => a < b ? -1 : 1).map(([key, value]) => `${key}=${value}`).join(" ");
}
