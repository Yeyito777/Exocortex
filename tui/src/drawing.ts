/**
 * Draws an .ansi drawing (shared/src/drawing.ts) row by row. Cells and colors
 * it leaves alone take the app's own text color and background.
 */

import { BLANK_CELL, parseDrawing, type Drawing, type DrawingStyle } from "@exocortex/shared/drawing";
import { terminalColorLevel, theme } from "./theme";
import { adaptAnsiTruecolor } from "./terminalcolors";

export { parseDrawing, type Drawing };

const sgr = (params: string) => params ? `\x1b[${params}m` : "";

/** One row of the drawing, its first `width` columns, ending in the default style. */
export function drawingRow(drawing: Drawing, row: number, width: number): string {
  const cells = drawing.rows[row] ?? [];
  const plainBg = theme.appBg || "\x1b[49m";
  let out = "";
  let on: DrawingStyle | null = null;
  for (let col = 0; col < width; col++) {
    let cell = cells[col] ?? BLANK_CELL;
    if (cell.width === 0) continue;
    if (col + cell.width > width) cell = { ...BLANK_CELL, style: cell.style };  // half of a wide character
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
