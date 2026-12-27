/** Shared hard wrap and cursor placement for the chat and instruction editors. */
import { chatOffset, projectPrompt } from "./chatrefs";
import type { RenderState } from "./state";
import { graphemeStartAtOrAfter, nextGraphemeEnd, previousGraphemeStart } from "./graphemes";
import { sliceByWidthFrom, termWidth } from "./textwidth";
import { SIDEBAR_WIDTH } from "./sidebar/layout";

/** Visible width of the vim mode + prompt prefix (e.g. "N > "). */
export const PROMPT_PREFIX_WIDTH = 4;

/** Prompt wrap width for the current terminal and sidebar layout. */
export function promptInputWidth(state: RenderState): number {
  const sidebarW = state.sidebar.open ? SIDEBAR_WIDTH : 0;
  return Math.max(1, state.cols - sidebarW) - PROMPT_PREFIX_WIDTH;
}

function offsetForPromptVCol(line: string, desiredCol: number): number {
  let offset = 0;
  let col = 0;

  while (offset < line.length) {
    const end = nextGraphemeEnd(line, offset);
    const cluster = line.slice(offset, end);
    const width = termWidth(cluster);
    if (col + width > desiredCol) return offset;
    if (col + width === desiredCol) return end;
    col += width;
    offset = end;
  }

  return line.length;
}

/** Where a vertical move by display rows lands, and the preferred column it keeps. */
export interface VerticalCursorMove {
  cursor: number;
  curswant: number;
  /** False when the cursor was already on the first/last row. */
  moved: boolean;
}

/**
 * Move a cursor by display rows (Vim `gj`/`gk`) in a buffer hard-wrapped at
 * `maxWidth`, so a wrapped line's continuation rows are reachable with j/k.
 * The preferred column is a display column within the row; Infinity sticks
 * to the end of each row (after `$`/End).
 */
export function moveCursorVerticalByRows(
  buffer: string,
  cursor: number,
  curswant: number | null,
  maxWidth: number,
  direction: -1 | 1,
  count: number = 1,
  normalMode: boolean = false,
  cacheOwner?: object,
): VerticalCursorMove {
  maxWidth = Math.max(1, maxWidth);
  const rows = promptRowsForCursor(buffer, maxWidth, cursor, cacheOwner);
  const cell = promptCursorCell(buffer, rows, cursor);
  // An insert cursor just past a full-width line is drawn at column 0 of its
  // own row below it, so moving up first lands on the line's own last row.
  const onPhantomRow = cell.col >= maxWidth;
  const desiredCol = curswant ?? (onPhantomRow ? 0 : cell.col);
  const upFromPhantomRow = onPhantomRow && direction < 0;
  const steps = Math.max(1, count) - (upFromPhantomRow ? 1 : 0);
  const target = Math.max(0, Math.min(rows.length - 1, cell.row + direction * steps));

  if (target === cell.row && !upFromPhantomRow) return { cursor, curswant: desiredCol, moved: false };

  const row = rows[target];
  // End keeps an infinite preferred column. On a full row, the offset
  // past the last cell would put the cursor back on the phantom row.
  const targetCol = Math.min(desiredCol, maxWidth - 1);
  let pos = row.start + offsetForPromptVCol(buffer.slice(row.start, row.end), targetCol);
  // A wrapped row's end offset is drawn at the start of its continuation row,
  // and normal mode never rests past a line's last character.
  const continues = target + 1 < rows.length && rows[target + 1].start === row.end;
  if (pos >= row.end && row.end > row.start && (continues || normalMode)) {
    pos = previousGraphemeStart(buffer, row.end);
  }
  // On a terminal narrower than a single cluster, a continuation can
  // consist of only part of it. Never give an edit that interior offset.
  const start = graphemeStartAtOrAfter(buffer, pos);
  if (direction > 0 && (pos < row.start || start < pos)) {
    pos = nextGraphemeEnd(buffer, start);
    if (normalMode && buffer[pos] === "\n") pos++;
    if (normalMode && pos === buffer.length && buffer[pos - 1] !== "\n") pos = start;
  } else {
    pos = start;
  }
  return { cursor: pos, curswant: desiredCol, moved: pos !== cursor };
}

/**
 * Apply one or more vertical prompt moves, preserving/setting `state.promptCurswant`.
 * See moveCursorVerticalByRows.
 */
export function movePromptCursorVerticalWithCurswant(
  state: RenderState,
  direction: -1 | 1,
  count: number = 1,
  normalMode: boolean = false,
): boolean {
  const display = projectPrompt(state);
  const move = moveCursorVerticalByRows(
    display.text, display.cursor, state.promptCurswant, promptInputWidth(state), direction, count, normalMode, state,
  );
  state.promptCurswant = move.curswant;
  if (move.moved) {
    // Down into a continuation of the title we're on must make progress.
    // Otherwise snapping to its opening bracket would trap the cursor.
    const crossing = direction > 0 && display.refs.find(ref => ref.start <= display.cursor && move.cursor < ref.end);
    const target = crossing ? crossing.end : move.cursor;
    state.cursorPos = chatOffset(display.refs, target, true);
    if (crossing && normalMode && (state.cursorPos === state.inputBuffer.length || state.inputBuffer[state.cursorPos] === "\n")) {
      state.cursorPos--;
    }
  }
  return move.moved;
}

// ── Display rows (vim-style hard wrap) ──────────────────────────────

/** One hard-wrapped prompt row: buffer offsets [start, end), excluding "\n". */
export interface PromptRow {
  start: number;
  end: number;
}

/**
 * Hard-wrap the buffer into terminal-width display rows (vim-style, no word
 * boundaries) without splitting grapheme clusters. Every logical line,
 * including an empty one, yields at least one row.
 */
export function promptDisplayRows(buffer: string, maxWidth: number): PromptRow[] {
  // Guard against zero/negative width — would cause infinite loop in hard-wrap
  if (maxWidth < 1) maxWidth = 1;
  return wrapPromptRows(buffer, maxWidth, 0, []);
}

function wrapPromptRows(buffer: string, maxWidth: number, lineStart: number, rows: PromptRow[], limit = buffer.length): PromptRow[] {
  for (const line of buffer.slice(lineStart, limit).split("\n")) {
    let rel = 0;
    let splitUntil = 0;
    do {
      const [chunkEnd] = sliceByWidthFrom(line, rel, maxWidth);
      let end = chunkEnd > rel || line.length === 0 ? chunkEnd : nextGraphemeEnd(line, rel);
      // A terminal can count a modifier or the second half of a ZWJ
      // emoji as another glyph. Wrap the whole cluster onto the next
      // row when possible. Split only clusters wider than a full row.
      // sliceByWidthFrom already pairs flags. Seeking inside a long
      // run of regional indicators recounts it from the start each time.
      const next = line.codePointAt(end);
      if (end >= splitUntil && next !== undefined && (next < 0x1f1e6 || next > 0x1f1ff)) {
        const start = graphemeStartAtOrAfter(line, end);
        if (start > rel) end = start;
        else splitUntil = nextGraphemeEnd(line, end);
      }
      rows.push({ start: lineStart + rel, end: lineStart + end });
      rel = end;
    } while (rel < line.length);
    lineStart += line.length + 1; // +1 for the \n
  }

  return rows;
}

// The painter and vertical motions use the same hard wrap. Only keep the
// latest one per composer. Cursor position and scroll never change these rows.
const promptWraps = new WeakMap<object, { buffer: string; maxWidth: number; rows: PromptRow[] }>();

/** Last row starting at or before the offset. A soft wrap belongs to the continuation. */
function promptRowAt(rows: PromptRow[], offset: number): number {
  let low = 0, high = rows.length;
  while (low + 1 < high) {
    const middle = (low + high) >>> 1;
    if (rows[middle].start <= offset) low = middle;
    else high = middle;
  }
  return low;
}

// Keep the editor's private prefix and suffix in place. Spreading a pasted
// replacement into splice would exceed the argument limit on large edits.
function replaceWrappedRows(rows: PromptRow[], prefix: number, suffix: number, edit: PromptRow[], shift: number): void {
  const next = prefix + edit.length;
  const count = rows.length;
  const growth = next - suffix;
  if (growth > 0) rows.length += growth;
  if (growth) rows.copyWithin(next, suffix, count);
  if (growth < 0) rows.length += growth;
  for (let i = 0; i < edit.length; i++) rows[prefix + i] = edit[i];
  if (shift) {
    for (let i = next; i < rows.length; i++) {
      rows[i].start += shift;
      rows[i].end += shift;
    }
  }
}

function promptRowsForCursor(buffer: string, maxWidth: number, cursor: number, owner?: object): PromptRow[] {
  if (!owner) return promptDisplayRows(buffer, maxWidth);
  const cached = promptWraps.get(owner);
  let start = 0;
  let prefix = 0;
  if (cached?.maxWidth === maxWidth) {
    if (cached.buffer === buffer) return cached.rows;
    // A new glyph can join the one before it or change which row it fits
    // on. Start two whole rows inside a verified prefix. At width one a
    // wide glyph overflows and uses the grapheme fallback, so restart at a newline.
    const inserted = Math.max(0, buffer.length - cached.buffer.length);
    const near = promptRowAt(cached.rows, cursor - inserted);
    if (maxWidth >= 2 && near > 2 && buffer.startsWith(cached.buffer.slice(0, cached.rows[near].start))) {
      start = cached.rows[near - 2].start;
      prefix = near - 2;
    } else {
      const lineStart = cursor > 0 ? buffer.lastIndexOf("\n", cursor - 1) + 1 : 0;
      if (lineStart && cached.buffer.startsWith(buffer.slice(0, lineStart))) {
        start = lineStart;
        prefix = promptRowAt(cached.rows, start);
      }
    }
    // A matching suffix starting with a newline wraps independently of the edit.
    const newline = buffer.indexOf("\n", cursor);
    const rows = cached.rows;
    if (newline >= 0 && cached.buffer.endsWith(buffer.slice(newline))) {
      const shift = buffer.length - cached.buffer.length;
      const suffix = promptRowAt(rows, newline + 1 - shift);
      // With repeated lines the matching old prefix and suffix can overlap.
      // If so, just rewrap from the end of the prefix.
      if (suffix >= prefix) {
        const edit = wrapPromptRows(buffer, maxWidth, start, [], newline);
        replaceWrappedRows(rows, prefix, suffix, edit, shift);
        cached.buffer = buffer;
        return rows;
      }
    }
    // The cached rows are private to this editor. Keep the verified prefix
    // in place even when the last line changes on every keystroke.
    rows.length = prefix;
    wrapPromptRows(buffer, maxWidth, start, rows);
    cached.buffer = buffer;
    return rows;
  }
  const rows = promptDisplayRows(buffer, maxWidth);
  promptWraps.set(owner, { buffer, maxWidth, rows });
  return rows;
}

/**
 * Row and display column of a buffer offset. A wrapped row's end offset is
 * also its continuation row's start; the continuation row wins. An insert
 * cursor just past a full-width line reports a column of `maxWidth`.
 */
function promptCursorCell(buffer: string, rows: PromptRow[], pos: number): { row: number; col: number } {
  const row = pos > buffer.length ? 0 : promptRowAt(rows, pos);
  return { row, col: termWidth(buffer.slice(rows[row].start, Math.max(rows[row].start, pos))) };
}

// ── Input line wrapping + scroll ────────────────────────────────────

export interface InputLinesResult {
  /** Visible lines after wrapping + scroll. */
  lines: string[];
  /** Buffer offset where each visible line starts. */
  lineStarts: number[];
  /** true if this wrapped line starts a new buffer line (after a \n). */
  isNewLine: boolean[];
  /** Cursor row within the visible lines. */
  cursorLine: number;
  /** Cursor column within its visible line. */
  cursorCol: number;
  /** Updated scroll offset (persist this for the next call). */
  scrollOffset: number;
}

/**
 * Split the input buffer into display lines with hard-wrapping.
 * Long lines are broken at maxWidth (vim-style, no word boundaries).
 * Returns the visible slice (scrolled to keep cursor in view)
 * plus cursor position within that slice.
 *
 * Scrolling is vim-style: the viewport only moves when the cursor
 * would leave the visible area (top or bottom), not on every movement.
 * Pass the previous scrollOffset to preserve the viewport position.
 */
export function getInputLines(
  buffer: string,
  cursorPos: number,
  maxWidth: number,
  maxRows: number,
  prevScrollOffset: number = 0,
  cacheOwner?: object,
): InputLinesResult {
  if (maxWidth < 1) maxWidth = 1;
  const rows = promptRowsForCursor(buffer, maxWidth, cursorPos, cacheOwner);
  let { row: cursorWrappedLine, col: cursorColInLine } = promptCursorCell(buffer, rows, cursorPos);

  // Cursor at the right edge of a full-width line → its own empty
  // continuation row, so it never overlaps the next line's first character.
  const extraRow = cursorColInLine >= maxWidth;
  if (extraRow) {
    cursorWrappedLine++;
    cursorColInLine = 0;
  }

  // Vim-style scroll: keep previous offset, only adjust when cursor
  // would leave the visible area.
  let scrollStart = prevScrollOffset;

  // Clamp to valid range first
  const maxScroll = rows.length + Number(extraRow) - maxRows;
  scrollStart = Math.max(0, Math.min(scrollStart, maxScroll));

  // Cursor above viewport → scroll up so cursor is at the top
  if (cursorWrappedLine < scrollStart) {
    scrollStart = cursorWrappedLine;
  }
  // Cursor below viewport → scroll down so cursor is at the bottom
  else if (cursorWrappedLine >= scrollStart + maxRows) {
    scrollStart = cursorWrappedLine - maxRows + 1;
  }

  // The cursor is in view. Insert its continuation into the visible slice
  // only, so a redraw never clones an entire multiline paste.
  const visible = rows.slice(scrollStart, scrollStart + maxRows - Number(extraRow));
  if (extraRow && maxRows > 0) {
    visible.splice(cursorWrappedLine - scrollStart, 0, { start: cursorPos, end: cursorPos });
  }
  return {
    lines: visible.map(row => buffer.slice(row.start, row.end)),
    lineStarts: visible.map(row => row.start),
    isNewLine: visible.map(row => row.start > 0 && buffer[row.start - 1] === "\n"),
    cursorLine: cursorWrappedLine - scrollStart,
    cursorCol: cursorColInLine,
    scrollOffset: scrollStart,
  };
}
