/**
 * Retained terminal frame flushing.
 *
 * The high-level renderer builds a desired row payload for every terminal row.
 * This module compares that desired frame with the previously flushed frame and
 * emits only the terminal operations needed to reach it.
 *
 * When the message area's content moved by a few rows, the flush asks the
 * terminal to scroll just that band (DECSTBM + SU/SD) and then draws only the
 * rows the scroll could not supply. `tui.scrollRegions: false` in config.json
 * restores the older, narrower optimization (no sidebar, no images, LF/RI).
 */

import { readExocortexConfig } from "@exocortex/shared/config";

export const ESC = "\x1b[";
export const clearLine = `${ESC}2K`;
export const moveTo = (row: number, col: number) => `${ESC}${row};${col}H`;

const beginSynchronizedUpdate = `${ESC}?2026h`;
const endSynchronizedUpdate = `${ESC}?2026l`;
const hideCursor = `${ESC}?25l`;

export interface ScrollRegion {
  start: number;
  end: number;
}

/** Range of a left-aligned sidebar write within a row payload, and its text without the cursor move. */
export interface PinnedSegment {
  start: number;
  end: number;
  body: string;
}

/** A positioned, opaque write covering the right edge of a row. */
export interface RowTail {
  start: number;
  end: number;
  left: number;
  right: number;
}

export interface RenderFrame {
  /** A new conversation replaces the old viewport, even when their rows overlap. */
  convId?: string | null;
  /** Full-row redraw payloads, indexed by zero-based screen row. */
  rows: string[];
  /**
   * Per-row segment, already part of `rows[i]`, that paints columns beside the
   * scrolled content (the sidebar). A region scroll moves whole rows (st has
   * no left/right margins), so rows whose other content moved intact get only
   * this segment repainted. Nothing else in the row may draw over its columns.
   */
  pinned?: (PinnedSegment | undefined)[];
  /** A right-hand segment can repaint alone if it was the final write in both frames. */
  tails?: (RowTail | undefined)[];
  /**
   * Rows of an attached drawing, by which of its rows they show. Its file may
   * redraw it in every frame, so how far the content moved is found from
   * these, not from what the rows look like.
   */
  drawn?: (string | undefined)[];
  /** Cursor position/shape/visibility payload emitted after row updates. */
  cursor: string;
  /** Optional message-area region eligible for terminal scroll optimization. */
  scrollRegion: ScrollRegion | null;
  /** First history line visible in the message area. Used to detect scrolls. */
  viewStart: number;
  /** The first line of a reply gliding up beside a panel from a short chat. */
  topGlide?: number;
  /**
   * Rows of the scroll region whose text re-wraps as it moves (beside the
   * Tasks panel, narrower than the rows below it). They never match the rows
   * they came from, so finding how far the content moved, and whether it
   * moved intact, looks only at the other rows; they are drawn in full.
   */
  reflowRows?: ScrollRegion | null;
  /** A paragraph beside the panel goes on below it: `reflowRows` reaches down to its last row. */
  reflowsBelowPanel?: boolean;
  /**
   * First screen row (1-based) of the live turn: its Working row, newest step
   * and streamed text change as they move (a new step replaces the last one),
   * so only the rows above it must move intact for the move to count as the
   * bottom growing or shrinking by itself.
   */
  liveFrom?: number | null;
  /**
   * Terminal graphics commands (image placements) applied with this frame. A
   * function learns whether the message region scrolled first: terminals move
   * or drop placements with the rows they sit on.
   */
  graphics?: string | ((regionScrolled: boolean) => string);
  /**
   * Sent first inside the synchronized update, before the region scroll:
   * app-driven smooth scrolling's rectangles when they changed (smoothscroll.ts
   * declare), so st keeps what the scroll pushes out of their edges.
   */
  beforeScroll?: () => string;
  /**
   * Sent last inside the same synchronized update, given how far the region
   * scroll moved the content (up positive, 0 without one) and whether every
   * row it moved arrived intact (nothing else changed): app-driven smooth
   * scrolling's rectangles and offset (smoothscroll.ts).
   */
  afterScroll?: (regionShift: number, intact: boolean) => string;
}

interface RetainedFrame extends RenderFrame {
  /** Lazily computed content keys (see `contentKey`), by row. */
  keys?: (string | undefined)[];
}

const lastRenderedFrames = new WeakMap<object, RetainedFrame>();

// ── tui.scrollRegions ───────────────────────────────────────────────

let scrollRegionsSetting: boolean | null = null;

/** config.json `tui.scrollRegions`; anything but `false` means on. */
export function resolveScrollRegionsSetting(
  readConfig: () => { tui?: { scrollRegions?: unknown } } = readExocortexConfig,
): boolean {
  try {
    return readConfig().tui?.scrollRegions !== false;
  } catch {
    return true;
  }
}

/** Whether message-area scrolls use full region scrolls (read once per process). */
export function scrollRegionsEnabled(): boolean {
  return scrollRegionsSetting ??= resolveScrollRegionsSetting();
}

/** Override the setting (tests); null re-reads config.json on next use. */
export function setScrollRegionsEnabled(enabled: boolean | null): void {
  scrollRegionsSetting = enabled;
}

/**
 * Forget the retained frame for an owner so the next flush repaints every row.
 *
 * This is required after terminal resize/expose events: even if a row's desired
 * payload bytes are unchanged, the terminal backing grid may contain newly
 * exposed stale cells that only get cleared if we re-emit the row's clear-line
 * sequence at the new geometry.
 */
export function invalidateFrame(owner: object): void {
  lastRenderedFrames.delete(owner);
}

export function createFrameRows(totalRows: number, clearPayload: string): string[] {
  return Array.from({ length: totalRows }, (_, i) => moveTo(i + 1, 1) + clearPayload);
}

export function appendRowWrite(frameRows: string[], row: number, col: number, text: string): void {
  if (row < 1 || row > frameRows.length) return;
  frameRows[row - 1] += moveTo(row, col) + text;
}

/**
 * Adapt legacy overlay renderers that already return cursor-positioned ANSI.
 * Splits the payload by absolute cursor moves and appends each span to the
 * corresponding retained row.
 */
export function appendPositionedPayload(frameRows: string[], payload: string): void {
  const moveRe = /\x1b\[(\d+);(\d+)H/g;
  let currentRow: number | null = null;
  let currentCol: number | null = null;
  let lastEnd = 0;

  for (let match = moveRe.exec(payload); match !== null; match = moveRe.exec(payload)) {
    if (currentRow !== null && currentCol !== null && currentRow >= 1 && currentRow <= frameRows.length) {
      frameRows[currentRow - 1] += moveTo(currentRow, currentCol) + payload.slice(lastEnd, match.index);
    }
    currentRow = Number(match[1]);
    currentCol = Number(match[2]);
    lastEnd = moveRe.lastIndex;
  }

  if (currentRow !== null && currentCol !== null && currentRow >= 1 && currentRow <= frameRows.length) {
    frameRows[currentRow - 1] += moveTo(currentRow, currentCol) + payload.slice(lastEnd);
  }
}

function normalizeRowMoves(row: string | undefined): string | undefined {
  return row?.replace(/\x1b\[\d+;(\d+)H/g, "\x1b[ROW;$1H");
}

function sameRowContent(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && b !== undefined && normalizeRowMoves(a) === normalizeRowMoves(b);
}

function sameScrollRegion(a: ScrollRegion | null, b: ScrollRegion | null): a is ScrollRegion {
  return !!a && !!b && a.start === b.start && a.end === b.end;
}

function scrollRegionBy(region: ScrollRegion, amount: number, singleSequence: boolean): string {
  // DECSTBM confines the scroll to the message region. SU/SD move it by
  // `amount` rows in one operation, which a smooth-scrolling terminal can
  // animate as one glide. The Linux console lacks SU/SD, so it (and the legacy
  // mode) use LF at the bottom margin / reverse index (RI) at the top margin.
  const scroll = singleSequence
    ? `${ESC}${Math.abs(amount)}${amount > 0 ? "S" : "T"}`
    : amount > 0
      ? moveTo(region.end, 1) + "\n".repeat(amount)
      : moveTo(region.start, 1) + "\x1bM".repeat(-amount);
  return `${ESC}${region.start};${region.end}r${scroll}${ESC}r`;
}

function terminalHasScrollSequences(): boolean {
  return !(process.env.TERM ?? "").startsWith("linux");
}

/** A row's payload without its pinned segment, with absolute row numbers removed. */
function contentKey(frame: RetainedFrame, index: number): string | undefined {
  const keys = frame.keys ??= [];
  if (index in keys) return keys[index];
  const row = frame.rows[index];
  const pinned = frame.pinned?.[index];
  const key = normalizeRowMoves(row && pinned ? row.slice(0, pinned.start) + row.slice(pinned.end) : row);
  keys[index] = key;
  return key;
}

/**
 * What row `i` of a scrolled region needs: nothing, only its pinned segment
 * (the content beside it moved intact), or the whole row.
 */
function scrolledRowUpdate(
  prevFrame: RetainedFrame,
  nextFrame: RetainedFrame,
  region: ScrollRegion,
  index: number,
  shift: number,
): string | null {
  const nextRow = nextFrame.rows[index];
  const source = index + shift;
  if (source < region.start - 1 || source > region.end - 1) return nextRow;
  const key = contentKey(nextFrame, index);
  if (key === undefined || key !== contentKey(prevFrame, source)) return nextRow;
  const nextPinned = nextFrame.pinned?.[index];
  const prevPinned = prevFrame.pinned?.[source];
  if (!nextPinned && !prevPinned) return null;
  if (!nextPinned || !prevPinned) return nextRow;
  return prevPinned.body === nextPinned.body ? null : nextRow.slice(nextPinned.start, nextPinned.end);
}

/**
 * Rows the message region's content moved since the previous frame: positive
 * when it moved up (viewport toward newer history), negative when it moved down
 * (scrolling back), 0 when terminal scrolling would not save enough redraws.
 * `same(prevIndex, nextIndex)` says whether two rows count as the same content.
 * The move must equal the change of the first visible history line.
 */
function detectRegionScroll(
  prevFrame: RenderFrame,
  nextFrame: RenderFrame,
  same: (prevIndex: number, nextIndex: number) => boolean,
  reflows: (prevIndex: number, nextIndex: number) => boolean = () => false,
): number {
  if (!sameScrollRegion(prevFrame.scrollRegion, nextFrame.scrollRegion)) return 0;
  const region = nextFrame.scrollRegion;
  if (!region) return 0;

  const viewportShift = nextFrame.viewStart - prevFrame.viewStart;
  if (viewportShift === 0) return 0;
  const direction = Math.sign(viewportShift);

  const height = region.end - region.start + 1;
  if (height < 4) return 0;

  // Half-page jumps still reuse the other half of the region.
  const maxShift = Math.min(height - 3, Math.abs(viewportShift));
  // On a top-aligned arrival, the rows beside the panel lead the move.
  // As another line wraps there, the full-width rows can stay still for
  // a step. Scroll by the top and redraw those rows in the same update.
  if (nextFrame.topGlide !== undefined && nextFrame.topGlide === prevFrame.topGlide
    && viewportShift > 0 && viewportShift <= maxShift) return viewportShift;
  let bestShift = 0;
  let bestMatches = 0;
  /** Rows that could show whether the content moved as far as the viewport did. */
  let comparable = 0;

  for (let shift = Math.abs(viewportShift); shift <= maxShift; shift++) {
    let matches = 0;
    let comparableRows = 0;
    for (let row = region.start - 1; row <= region.end - 1 - shift; row++) {
      const [prevIndex, nextIndex] = direction > 0 ? [row + shift, row] : [row, row + shift];
      if (reflows(prevIndex, nextIndex)) continue;
      comparableRows++;
      if (same(prevIndex, nextIndex)) matches++;
    }

    comparable = Math.max(comparable, comparableRows);
    const threshold = Math.max(3, Math.floor(comparableRows * 0.6));
    if (matches >= threshold && matches > bestMatches) {
      bestShift = shift;
      bestMatches = matches;
    }
  }

  // A paragraph that runs down to the end of the pane from beside the panel
  // leaves nothing to compare, but its rows below the panel move with the viewport.
  if (!bestShift && comparable < 3 && Math.abs(viewportShift) <= maxShift
    && (prevFrame.reflowsBelowPanel || nextFrame.reflowsBelowPanel)) return viewportShift;
  return bestShift * direction;
}

/**
 * How far the message region's content moved, found from the rows themselves:
 * the shift that explains the most rows that changed. Used when the
 * viewport's own move does not explain the frame: the first visible line's
 * index also jumps when older history is prepended (pages loaded over /ssh)
 * or more of it is laid out, while the content on screen moved by just the
 * scroll step. Sign as above.
 */
function detectContentScroll(
  prevFrame: RenderFrame,
  nextFrame: RenderFrame,
  same: (prevIndex: number, nextIndex: number) => boolean,
  reflows: (prevIndex: number, nextIndex: number) => boolean = () => false,
): number {
  if (!sameScrollRegion(prevFrame.scrollRegion, nextFrame.scrollRegion)) return 0;
  const region = nextFrame.scrollRegion;
  if (!region) return 0;
  const height = region.end - region.start + 1;
  if (height < 4) return 0;

  // Unchanged rows (blank lines, a still sidebar-only row) say nothing.
  const first = region.start - 1;
  const last = region.end - 1;
  // Cursor, status and small streaming updates rarely touch three rows.
  // Check the raw payloads first so those frames need no normalized keys.
  const candidates: number[] = [];
  for (let row = first; row <= last; row++) {
    if (prevFrame.rows[row] === nextFrame.rows[row]
      && prevFrame.pinned?.[row]?.start === nextFrame.pinned?.[row]?.start
      && prevFrame.pinned?.[row]?.end === nextFrame.pinned?.[row]?.end) continue;
    if (!reflows(row, row)) candidates.push(row);
  }
  if (candidates.length < 3) return 0;
  const changed = candidates.filter(row => !same(row, row));
  if (changed.length < 3) return 0;

  const hint = nextFrame.viewStart - prevFrame.viewStart;
  let best = 0;
  let bestMatches = 0;
  for (let distance = 1; distance <= height - 3; distance++) {
    for (const direction of [1, -1]) {
      const shift = distance * direction;
      let comparable = 0;
      let matches = 0;
      for (const row of changed) {
        const source = row + shift;
        if (source < first || source > last || reflows(source, row)) continue;
        comparable++;
        if (same(source, row)) matches++;
      }
      if (matches < Math.max(3, Math.floor(comparable * 0.6))) continue;
      // Most rows explained wins; on a tie the viewport's own move, else the shorter one.
      if (matches > bestMatches || (matches === bestMatches && shift === hint)) {
        best = shift;
        bestMatches = matches;
      }
    }
  }
  return best;
}

let heldFrames: string[] | null = null;

/**
 * Hold what frames write until `releaseFrames`, then send it in one write:
 * frames laid out back to back reach the terminal together, so it never
 * draws the first one alone (it parses everything waiting before it draws).
 */
export function holdFrames(): void {
  heldFrames ??= [];
}

export function releaseFrames(): void {
  const held = heldFrames;
  heldFrames = null;
  if (held && held.length > 0) process.stdout.write(held.join(""));
}

function writeFrame(payload: string): void {
  if (heldFrames) heldFrames.push(payload);
  else process.stdout.write(payload);
}

/** The last write fills its columns, by padding or erasing first. A later
 * overlay in either frame, or a change to the columns, needs the whole row. */
function tailOnly(prev: RenderFrame, next: RenderFrame, index: number): string | null {
  const tail = next.tails?.[index];
  const prior = prev.tails?.[index];
  if (!tail || !prior || tail.left !== prior.left || tail.right !== prior.right || tail.start !== prior.start) return null;
  const row = next.rows[index], old = prev.rows[index];
  if (row.length !== tail.end || old.length !== prior.end || row.slice(0, tail.start) !== old.slice(0, prior.start)) return null;
  return row.slice(tail.start);
}

/** Flush only the rows/cursor state that changed since the previous frame. */
export function flushFrame(owner: object, nextFrame: RenderFrame): void {
  const prevFrame = lastRenderedFrames.get(owner);
  const next: RetainedFrame = { ...nextFrame };
  const out: string[] = [];
  const rowCount = Math.max(prevFrame?.rows.length ?? 0, nextFrame.rows.length);
  const regions = scrollRegionsEnabled();
  // Compare without the sidebar, which stays put while the content moves.
  const sameContent = (prevIndex: number, nextIndex: number) => {
    const key = contentKey(next, nextIndex);
    return key !== undefined && key === contentKey(prevFrame!, prevIndex);
  };
  const movedContent = (prevIndex: number, nextIndex: number) => {
    const drawn = next.drawn?.[nextIndex];
    return drawn === undefined ? sameContent(prevIndex, nextIndex) : drawn === prevFrame!.drawn?.[prevIndex];
  };
  // Rows that re-wrap as they move (beside the Tasks panel), in either frame.
  const inReflow = (frame: RenderFrame | undefined, index: number) => {
    const reflow = frame?.reflowRows;
    return !!reflow && index >= reflow.start - 1 && index <= reflow.end - 1;
  };
  const reflows = (prevIndex: number, nextIndex: number) =>
    inReflow(prevFrame, prevIndex) || inReflow(next, prevIndex) || inReflow(prevFrame, nextIndex) || inReflow(next, nextIndex);
  // Only search for a scroll within one conversation. Looking for matching
  // rows across chats costs a full region comparison on most switches and
  // can animate a clone as if the user had scrolled.
  const scrollShift = !prevFrame || prevFrame.convId !== next.convId ? 0 : regions
    ? detectRegionScroll(prevFrame, next, movedContent, reflows) || detectContentScroll(prevFrame, next, movedContent, reflows)
    : detectRegionScroll(prevFrame, next, (prevIndex, nextIndex) => sameRowContent(prevFrame.rows[prevIndex], next.rows[nextIndex]));
  const scrollRegion = scrollShift !== 0 ? nextFrame.scrollRegion : null;
  // In the same unobstructed band, a sidebar scroll or activity update
  // can also leave the entire history column in place.
  const stationaryBand = !scrollShift && regions && prevFrame && prevFrame.convId === next.convId
    && sameScrollRegion(prevFrame.scrollRegion, next.scrollRegion) ? next.scrollRegion : null;
  let hasDrawingUpdates = false;
  /** Every row the region scroll supplied matches this frame (near the bottom edge aside). */
  let scrolledIntact = scrollRegion !== null;

  const declared = nextFrame.beforeScroll?.();
  if (declared) out.push(declared);
  if (scrollRegion) {
    out.push(scrollRegionBy(scrollRegion, scrollShift, regions && terminalHasScrollSequences()));
    hasDrawingUpdates = true;
  }

  for (let i = 0; i < rowCount; i++) {
    const nextRow = nextFrame.rows[i];
    if (nextRow === undefined) continue;

    if (scrollRegion && regions && prevFrame && i >= scrollRegion.start - 1 && i <= scrollRegion.end - 1) {
      const update = scrolledRowUpdate(prevFrame, next, scrollRegion, i, scrollShift);
      const source = i + scrollShift;
      // The two rows above the ones it exposed may change with it (the
      // footer of what was the last message, a streamed reply's live rows).
      if (update === nextRow && source >= scrollRegion.start - 1 && source <= scrollRegion.end - 1
        && i < scrollRegion.end - 1 - Math.abs(scrollShift) - 2 && !reflows(source, i)
        && (nextFrame.liveFrom == null || i < nextFrame.liveFrom - 1) && !movedContent(source, i)) scrolledIntact = false;
      if (update !== null) {
        out.push(update);
        hasDrawingUpdates = true;
      }
      continue;
    }

    let unchanged = prevFrame?.rows[i] === nextRow;
    if (scrollRegion && i >= scrollRegion.start - 1 && i <= scrollRegion.end - 1) {
      // The terminal now shows the previous frame's row i + shift here (or a
      // blank row where scrolling exposed one).
      const source = i + scrollShift;
      const shiftedPrevRow = source >= scrollRegion.start - 1 && source <= scrollRegion.end - 1
        ? prevFrame?.rows[source]
        : undefined;
      unchanged = sameRowContent(shiftedPrevRow, nextRow);
    }

    if (!unchanged) {
      const pinned = next.pinned?.[i];
      const previous = prevFrame?.pinned?.[i];
      if (stationaryBand && i >= stationaryBand.start - 1 && i <= stationaryBand.end - 1
          && pinned && previous && pinned.body !== previous.body && sameContent(i, i)) {
        out.push(nextRow.slice(pinned.start, pinned.end));
      } else if (regions && !scrollShift && prevFrame && next.tails?.[i]
          && prevFrame.convId === next.convId && prevFrame.rows.length === next.rows.length) {
        out.push(tailOnly(prevFrame, next, i) ?? nextRow);
      } else {
        out.push(nextRow);
      }
      hasDrawingUpdates = true;
    }
  }

  // Images draw above text, so placing them after the rows is equivalent and
  // keeps both inside the same synchronized update.
  const graphics = typeof nextFrame.graphics === "function"
    ? nextFrame.graphics(scrollRegion !== null)
    : nextFrame.graphics;
  if (graphics) {
    out.push(graphics);
    hasDrawingUpdates = true;
  }

  const smooth = nextFrame.afterScroll?.(scrollShift, scrolledIntact);
  if (smooth) out.push(smooth);

  if (out.length > 0 || !prevFrame || prevFrame.cursor !== nextFrame.cursor) {
    out.push(nextFrame.cursor);
  }

  if (out.length > 0) {
    const payload = out.join("");
    // Terminals that support synchronized updates (most modern GUI emulators)
    // will present multi-row diffs atomically. Unsupported terminals, including
    // the Linux virtual console, ignore the DEC private mode sequences.
    writeFrame(hasDrawingUpdates ? beginSynchronizedUpdate + hideCursor + payload + endSynchronizedUpdate : payload);
  }

  next.graphics = undefined;
  next.afterScroll = undefined;
  next.beforeScroll = undefined;
  lastRenderedFrames.set(owner, next);
}
