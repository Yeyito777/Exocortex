/**
 * An .ansi drawing (a scratchpad.ansi, docs/scratchpad.md, or an attached one,
 * docs/inline-images.md): read as a terminal would show it, onto a grid that
 * grows with what is written.
 *
 * Characters, colors, text styles and cursor moves work; a line never wraps.
 * Whatever could reach past the grid (titles, links, images, modes) is
 * dropped, so a drawing only ever fills its own cells.
 */

import { nextGrapheme } from "./textwidth";

/** Cursor moves past these stop there. */
const MAX_COLS = 1000;
const MAX_ROWS = 2000;

export interface DrawingStyle {
  /** SGR parameters, "" for the default. */
  fg: string;
  bg: string;
  /** SGR parameters of the text styles on, in order. */
  attrs: string;
}

export interface DrawingCell {
  text: string;
  /** 0 is the second column of a wide character. */
  width: 0 | 1 | 2;
  style: DrawingStyle;
}

export interface Drawing {
  width: number;
  height: number;
  /** By row, then column; what was never written, or erased, is undefined. */
  rows: Array<Array<DrawingCell | undefined> | undefined>;
}

const PLAIN: DrawingStyle = { fg: "", bg: "", attrs: "" };
export const BLANK_CELL: DrawingCell = { text: " ", width: 1, style: PLAIN };
/** Text styles by the SGR parameter that turns them on, and the ones each "off" parameter ends. */
const ATTRS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 21, 53];
const ATTRS_OFF: Record<number, number[]> = { 22: [1, 2], 23: [3], 24: [4, 21], 25: [5, 6], 27: [7], 28: [8], 29: [9], 55: [53] };

const byte = (value: number | undefined) => Math.max(0, Math.min(255, value || 0));

function withAttrs(attrs: string, on: number, off: readonly number[]): string {
  const set = new Set(attrs ? attrs.split(";").map(Number) : []);
  if (on) set.add(on);
  for (const code of off) set.delete(code);
  return [...set].sort((a, b) => a - b).join(";");
}

/** Parameters that hold lists (38:2::r:g:b, 4:3) the other way, with semicolons. Only those two kinds are known. */
function withoutLists(source: string): string {
  return source.split(";").flatMap(field => {
    const parts = field.split(":");
    if (parts.length === 1) return field;
    if (parts[0] === "4") return Number(parts[1]) === 0 ? "24" : "4";
    if (!["38", "48", "58"].includes(parts[0])) return [];
    if (parts[1] === "2" && parts.length > 5) parts.splice(2, 1);  // the color space
    return parts;
  }).join(";");
}

/** The parameters of the SGR being read, and where each starts in it. */
const values: number[] = [];
const starts: number[] = [];

/** `style` after the SGR with these parameters. Big drawings have thousands, so this takes few steps and makes few strings. */
function withSgr(style: DrawingStyle, source: string): DrawingStyle {
  let count = 0;
  let value = 0;
  starts[0] = 0;
  for (let i = 0; i < source.length; i++) {
    const code = source.charCodeAt(i);
    if (code === 0x3b) {
      values[count++] = value;
      starts[count] = i + 1;
      value = 0;
    } else if (code === 0x3a) return withSgr(style, withoutLists(source));
    else value = value * 10 + code - 0x30;
  }
  values[count++] = value;
  starts[count] = source.length + 1;

  let { fg, bg, attrs } = style;
  for (let i = 0; i < count; i++) {
    const code = values[i];
    if (code === 38 || code === 48 || code === 58) {
      const kind = i + 1 < count ? values[i + 1] : 0;
      const size = kind === 5 ? 3 : kind === 2 ? 5 : 0;
      if (!size) break;
      let plain = i + size <= count;
      for (let part = i + 2; plain && part < i + size; part++) plain = values[part] <= 255 && starts[part + 1] > starts[part] + 1;
      const color = plain ? source.slice(starts[i], starts[i + size] - 1)
        : [code, kind, ...Array.from({ length: size - 2 }, (_, part) => byte(i + 2 + part < count ? values[i + 2 + part] : 0))].join(";");
      if (code === 38) fg = color;
      else if (code === 48) bg = color;  // underline colors (58) aren't drawn
      i += size - 1;
    } else if (code === 0) fg = bg = attrs = "";
    else if (code === 39) fg = "";
    else if (code === 49) bg = "";
    else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) fg = String(code);
    else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) bg = String(code);
    else if (ATTRS.includes(code)) attrs = withAttrs(attrs, code, []);
    else if (ATTRS_OFF[code]) attrs = withAttrs(attrs, 0, ATTRS_OFF[code]);
  }
  return { fg, bg, attrs };
}

/** Escape sequences: CSI, then strings (OSC, DCS, SOS, PM, APC) up to their end, then the short ones. */
const ESCAPE_RE = /\x1b(?:\[([0-?]*)([ -/]*)([@-~])|[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)?|([ -/]*[0-~]))/y;

export function parseDrawing(content: string): Drawing {
  const rows: Drawing["rows"] = [];
  let height = 0;
  let style = PLAIN;
  let row = 0;
  let col = 0;
  let saved = { row, col, style };

  const moveTo = (toRow: number, toCol: number) => {
    row = Math.max(0, Math.min(MAX_ROWS - 1, toRow));
    col = Math.max(0, Math.min(MAX_COLS, toCol));
  };
  /** Empty columns `from` up to `to`, with any wide character they cut through. */
  const erase = (cells: Array<DrawingCell | undefined> | undefined, from: number, to: number) => {
    if (!cells || from >= cells.length) return;
    if (cells[from]?.width === 0) cells[from - 1] = undefined;
    if (cells[to]?.width === 0) cells[to] = undefined;
    if (to >= cells.length) cells.length = from;
    else cells.fill(undefined, from, to);
  };
  const csi = (params: string, final: string) => {
    const [first, second] = params.split(";").map(part => Number(part) || 0);
    const count = Math.max(1, first);
    switch (final) {
      case "A": return moveTo(row - count, col);
      case "B": case "e": return moveTo(row + count, col);
      case "C": case "a": return moveTo(row, col + count);
      case "D": return moveTo(row, col - count);
      case "E": return moveTo(row + count, 0);
      case "F": return moveTo(row - count, 0);
      case "G": case "`": return moveTo(row, count - 1);
      case "d": return moveTo(count - 1, col);
      case "H": case "f": return moveTo(count - 1, Math.max(1, second ?? 1) - 1);
      case "X": return erase(rows[row], col, col + count);
      case "K": return erase(rows[row], first === 0 ? col : 0, first === 1 ? col + 1 : MAX_COLS + 2);
      case "J":
        if (first >= 2) {
          rows.length = height = 0;
          return;
        }
        erase(rows[row], first === 0 ? col : 0, first === 1 ? col + 1 : MAX_COLS + 2);
        if (first === 1) rows.fill(undefined, 0, Math.min(row, rows.length));
        else {
          rows.length = Math.min(rows.length, row + 1);
          height = Math.min(height, row + 1);
        }
        return;
      case "s": saved = { row, col, style }; return;
      case "u": return moveTo(saved.row, saved.col);
    }
  };

  for (let i = 0; i < content.length;) {
    const code = content.charCodeAt(i);
    if (code === 0x1b) {
      // Nearly all are colors: these without the expression below.
      if (content.charCodeAt(i + 1) === 0x5b) {
        let end = i + 2;
        for (let param = content.charCodeAt(end); param >= 0x30 && param <= 0x3b; param = content.charCodeAt(end)) end++;
        if (content.charCodeAt(end) === 0x6d) {
          style = withSgr(style, content.slice(i + 2, end));
          i = end + 1;
          continue;
        }
      }
      ESCAPE_RE.lastIndex = i;
      const match = ESCAPE_RE.exec(content);
      if (!match) { i++; continue; }
      i = ESCAPE_RE.lastIndex;
      const [, params, intermediate, final, short] = match;
      if (final) {
        if (intermediate || /^[<-?]/.test(params)) continue;  // modes and queries
        if (final === "m") style = withSgr(style, params);
        else csi(params, final);
      } else if (short === "7") saved = { row, col, style };
      else if (short === "8") {
        moveTo(saved.row, saved.col);
        style = saved.style;
      }
      continue;
    }
    if (code < 0x20 || (code >= 0x7f && code < 0xa0)) {
      i++;
      if (code === 0x0a) {
        height = Math.max(height, row + 1);
        moveTo(row + 1, 0);
      } else if (code === 0x0d) col = 0;
      else if (code === 0x08) moveTo(row, col - 1);
      else if (code === 0x09) moveTo(row, col + 8 - col % 8);
      continue;
    }
    const [width, end] = nextGrapheme(content, i);
    const text = content.slice(i, end);
    i = end;
    if (width === 0 || col + width > MAX_COLS) continue;
    while (rows.length <= row) rows.push(undefined);
    const cells = rows[row] ??= [];
    erase(cells, col, col + width);
    while (cells.length < col) cells.push(undefined);
    cells[col] = { text, width: width as 1 | 2, style };
    if (width === 2) cells[col + 1] = { text: "", width: 0, style };
    col += width;
    height = Math.max(height, row + 1);
  }
  return { width: rows.reduce((widest, cells) => Math.max(widest, cells?.length ?? 0), 0), height, rows };
}

/** `80×32 cells, 90 KB`: what a model or a caption says about an attached one. */
export function describeDrawing(drawing: { width: number; height: number; sizeBytes: number }): string {
  return `${drawing.width}×${drawing.height} cells, ${Math.max(1, Math.round(drawing.sizeBytes / 1024))} KB`;
}
