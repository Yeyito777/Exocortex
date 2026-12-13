/** Thumbnail geometry shared by TUI layout and history page sizing. */
export interface CellSize {
  width: number;
  height: number;
}

export interface InlineImageBox {
  cols: number;
  rows: number;
}

/** Fit an image into at most maxCols × maxRows cells, never enlarging it past its pixels. */
export function fitImageBox(
  image: { width: number; height: number },
  maxCols: number,
  maxRows: number,
  cell: CellSize,
): InlineImageBox {
  const cols = Math.max(1, Math.floor(maxCols));
  const rows = Math.max(1, Math.floor(maxRows));
  const scale = Math.min(1, (cols * cell.width) / image.width, (rows * cell.height) / image.height);
  return {
    cols: Math.max(1, Math.min(cols, Math.round((image.width * scale) / cell.width))),
    rows: Math.max(1, Math.min(rows, Math.round((image.height * scale) / cell.height))),
  };
}

/** Inline images are thumbnails; Enter or a click opens the full-size viewer. */
export const INLINE_IMAGE_MAX_COLUMNS = 56;
export const INLINE_IMAGE_MAX_ROWS = 12;

/** Box limits for history thumbnails, from the chat width and terminal height. */
export function historyImageLimits(availableWidth: number, terminalRows: number): InlineImageBox {
  return {
    cols: Math.max(4, Math.min(availableWidth - 4, INLINE_IMAGE_MAX_COLUMNS)),
    rows: Math.max(3, Math.min(INLINE_IMAGE_MAX_ROWS, Math.floor((terminalRows - 8) / 2))),
  };
}
