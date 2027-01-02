/**
 * A scratchpad.ansi (docs/scratchpad.md): read as a terminal would show it,
 * onto a grid that grows with what is written, then drawn back row by row.
 *
 * Characters, colors, text styles and cursor moves work; a line never wraps.
 * Whatever could reach past the grid (titles, links, images, modes) is
 * dropped, so a drawing only ever fills its own cells. Cells and colors left
 * alone take the app's own text color and background.
 */

import { terminalColorLevel, theme } from "./theme";
import { adaptAnsiTruecolor } from "./terminalcolors";
import { nextGrapheme } from "./textwidth";

/** Cursor moves past these stop there. */
const MAX_COLS = 1000;
const MAX_ROWS = 2000;

interface Style {
  /** SGR parameters, "" for the default. */
  fg: string;
  bg: string;
  /** SGR parameters of the text styles on, in order. */
  attrs: string;
}

interface Cell {
  text: string;
  /** 0 is the second column of a wide character. */
  width: 0 | 1 | 2;
  style: Style;
}

export interface Drawing {
  width: number;
  height: number;
  /** By row, then column; what was never written, or erased, is undefined. */
  rows: Array<Array<Cell | undefined> | undefined>;
}

const PLAIN: Style = { fg: "", bg: "", attrs: "" };
const BLANK: Cell = { text: " ", width: 1, style: PLAIN };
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

/** SGR parameters as numbers. A field may hold its own list (38:2::r:g:b, 4:3); only those two kinds are known. */
function sgrParams(source: string): number[] {
  const params: number[] = [];
  if (!source.includes(":")) {
    let value = 0;
    for (let i = 0; i < source.length; i++) {
      const code = source.charCodeAt(i);
      if (code === 0x3b) {
        params.push(value);
        value = 0;
      } else value = value * 10 + code - 0x30;
    }
    params.push(value);
    return params;
  }
  for (const field of source.split(";")) {
    const parts = field.split(":");
    if (parts.length === 1) params.push(Number(field) || 0);
    else if (parts[0] === "4") params.push(Number(parts[1]) === 0 ? 24 : 4);
    else if (["38", "48", "58"].includes(parts[0])) {
      if (parts[1] === "2" && parts.length > 5) parts.splice(2, 1);  // the color space
      params.push(...parts.map(part => Number(part) || 0));
    }
  }
  return params;
}

function withSgr(style: Style, source: string): Style {
  let { fg, bg, attrs } = style;
  const params = sgrParams(source);
  for (let i = 0; i < params.length; i++) {
    const code = params[i];
    if (code === 38 || code === 48 || code === 58) {
      let color = "";
      if (params[i + 1] === 5) {
        color = `${code};5;${byte(params[i + 2])}`;
        i += 2;
      } else if (params[i + 1] === 2) {
        color = `${code};2;${byte(params[i + 2])};${byte(params[i + 3])};${byte(params[i + 4])}`;
        i += 4;
      } else break;
      if (code === 38) fg = color;
      else if (code === 48) bg = color;  // underline colors (58) aren't drawn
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
  const erase = (cells: Array<Cell | undefined> | undefined, from: number, to: number) => {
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

const sgr = (params: string) => params ? `\x1b[${params}m` : "";

/** One row of the drawing, its first `width` columns, ending in the default style. */
export function drawingRow(drawing: Drawing, row: number, width: number): string {
  const cells = drawing.rows[row] ?? [];
  const plainBg = theme.appBg || "\x1b[49m";
  let out = "";
  let on: Style | null = null;
  for (let col = 0; col < width; col++) {
    let cell = cells[col] ?? BLANK;
    if (cell.width === 0) continue;
    if (col + cell.width > width) cell = { ...BLANK, style: cell.style };  // half of a wide character
    const { style } = cell;
    if (style !== on) {
      if (!on || style.attrs !== on.attrs) out += `${theme.reset}${sgr(style.attrs)}${sgr(style.fg) || theme.text}${sgr(style.bg) || plainBg}`;
      else {
        if (style.fg !== on.fg) out += sgr(style.fg) || theme.text;
        if (style.bg !== on.bg) out += sgr(style.bg) || plainBg;
      }
      on = style;
    }
    out += cell.text;
  }
  return adaptAnsiTruecolor(out, terminalColorLevel) + theme.reset;
}
