/**
 * The .ansi drawings attached to messages (docs/inline-images.md). History
 * keeps a drawing's rows as its text; the frame writes what the drawing holds
 * now into the ones on screen (paintDrawings), so a script redrawing it many
 * times a second never lays history out again. Only a drawing that gets
 * taller, or stays shorter for a while, does.
 *
 * The daemon sends what is on screen and follows its file (watch_drawings),
 * and fetches once what is a screen away. Only a file's newest attachment in a
 * chat follows it: earlier ones show the copy made when they were attached.
 */

import type { DrawingRef } from "@exocortex/shared/messages";
import type { AttachedDrawingEvent, WatchedDrawing } from "@exocortex/shared/protocol";
import { drawingRow, drawingText, parseDrawing, type Drawing } from "./drawing";
import { inlineImageLayoutChanged } from "./inlineimages";
import { terminalColorLevel, theme } from "./theme";
import type { WrapCopyLine } from "./textwrap";

interface DrawnRow {
  line: string;
  plain: string;
}

interface Held {
  /** Null when the daemon has neither the file nor its copy. */
  drawing: Drawing | null;
  hash: string;
  /** Rows as drawn for `look` (width and colors), filled as they are needed. */
  rows: DrawnRow[];
  look: string;
}

/** Drawings kept, most recently on screen last. */
const MAX_HELD = 48;
/** How long a drawing has to stay shorter than its rows before they go. */
const SHRINK_MS = 1_000;

const held = new Map<string, Held>();
/** Rows each drawing has in history. */
const heights = new Map<string, number>();
const shrinking = new Map<string, { tallest: number; timer: ReturnType<typeof setTimeout> }>();
/** When each file was last attached, by chat and path. */
const newest = new Map<string, number>();
const chatFiles = new WeakMap<DrawingRef, string>();
let wanted: WatchedDrawing[] = [];

function follows(ref: DrawingRef): boolean {
  const file = chatFiles.get(ref);
  return !!ref.path && (file === undefined || newest.get(file) === ref.attachedAt);
}

function keyOf(ref: DrawingRef): string {
  return follows(ref) ? `${ref.path}#${ref.id}` : ref.id;
}

/** The drawing has a place in the history of `convId`; returns its rows there. */
export function placeDrawing(ref: DrawingRef, convId: string | null): number {
  if (ref.path) {
    const file = `${convId}\n${ref.path}`;
    chatFiles.set(ref, file);
    const before = newest.get(file);
    if (before === undefined || before < ref.attachedAt) {
      newest.set(file, ref.attachedAt);
      // The one that followed the file until now goes back to its copy.
      if (before !== undefined) inlineImageLayoutChanged();
    }
  }
  const key = keyOf(ref);
  let height = heights.get(key);
  if (height === undefined) heights.set(key, height = held.get(key)?.drawing?.height ?? ref.height);
  return height;
}

function setHeight(key: string, height: number): void {
  const pending = shrinking.get(key);
  if (pending) clearTimeout(pending.timer);
  shrinking.delete(key);
  if (heights.get(key) === height) return;
  heights.set(key, height);
  inlineImageLayoutChanged();
}

export function receiveAttachedDrawing(event: AttachedDrawingEvent): void {
  const { key, content, hash } = event;
  const first = !held.has(key);
  const drawing = content === null ? null : parseDrawing(content);
  held.delete(key);
  held.set(key, { drawing, hash, rows: [], look: "" });
  for (const old of held.keys()) {
    if (held.size <= MAX_HELD) break;
    held.delete(old);
  }
  const placed = heights.get(key);
  if (placed === undefined || !drawing) return;
  const height = Math.max(1, drawing.height);
  if (first || height >= placed) {
    setHeight(key, height);
    return;
  }
  const pending = shrinking.get(key);
  if (pending) {
    pending.tallest = Math.max(pending.tallest, height);
    return;
  }
  const state = { tallest: height, timer: setTimeout(() => setHeight(key, state.tallest), SHRINK_MS) };
  state.timer.unref?.();
  shrinking.set(key, state);
}

/** What the drawing holds now; its size when attached until it arrives. */
export function drawingSize(ref: DrawingRef): { width: number; height: number } {
  return held.get(keyOf(ref))?.drawing ?? ref;
}

const EMPTY: DrawnRow = { line: "", plain: "" };

/** One row of the drawing, at most `width` columns. */
export function attachedDrawingRow(ref: DrawingRef, row: number, width: number): DrawnRow {
  const entry = held.get(keyOf(ref));
  if (!entry) return EMPTY;
  const { drawing } = entry;
  if (!drawing) {
    const plain = row === 0 ? "drawing unavailable".slice(0, width) : "";
    return plain ? { line: `${theme.dim}${plain}${theme.reset}`, plain } : EMPTY;
  }
  if (row >= drawing.height) return EMPTY;
  const look = `${width} ${theme.name} ${terminalColorLevel}`;
  if (entry.look !== look) Object.assign(entry, { look, rows: [] });
  const cols = Math.min(width, drawing.width);
  return entry.rows[row] ??= { line: drawingRow(drawing, row, cols), plain: drawingText(drawing, row, cols) };
}

/** A place in history: `row` of the drawing `ref`, starting at `col`, in `cols` columns. */
export interface DrawingRowAnchor {
  ref: DrawingRef;
  row: number;
  col: number;
  cols: number;
}

export function drawingHistoryRow({ ref, row, col, cols }: DrawingRowAnchor): DrawnRow & { copy: WrapCopyLine } {
  const { line, plain } = attachedDrawingRow(ref, row, cols);
  const indent = " ".repeat(col);
  return { line: indent + line, plain: indent + plain, copy: { text: plain.trimEnd(), displayStart: col } };
}

interface HistoryRows {
  lines: string[];
  copyLines: Array<WrapCopyLine | null>;
  lineAnchors: ReadonlyArray<{ drawing?: DrawingRowAnchor } | undefined>;
}

/**
 * Bring the drawings among the rows on screen up to date, in the history and
 * in `viewport`, and note which drawings the daemon should send. Row `index`
 * of the viewport has `widthAt(index)` columns; `viewing` is the one open in
 * the viewer.
 */
export function paintDrawings<Row extends { line: string; lineIndex: number }>(
  history: HistoryRows,
  viewport: Row[],
  widthAt: (index: number) => number,
  viewing?: DrawingRef,
): Array<Row & { plain?: string; drawn?: string }> {
  const now = new Map<string, DrawingRef>();
  if (viewing) now.set(keyOf(viewing), viewing);
  const painted = viewport.map((row, index) => {
    const anchor = history.lineAnchors[row.lineIndex]?.drawing;
    if (!anchor) return row;
    const key = keyOf(anchor.ref);
    now.set(key, anchor.ref);
    const { line, plain, copy } = drawingHistoryRow(anchor);
    if (history.lines[row.lineIndex] !== line) {
      history.lines[row.lineIndex] = line;
      history.copyLines[row.lineIndex] = copy;
    }
    const room = Math.max(0, widthAt(index) - anchor.col);
    const cut = room < anchor.cols ? drawingHistoryRow({ ...anchor, cols: room }) : { line, plain };
    return { ...row, line: cut.line, plain: cut.plain, drawn: `${anchor.row} ${key}` };
  });
  // What scrolling reaches next, once: it is followed when it gets here.
  const first = (viewport[0]?.lineIndex ?? 0) - viewport.length;
  const last = (viewport.at(-1)?.lineIndex ?? 0) + viewport.length;
  for (let index = Math.max(0, first); index <= last && index < history.lineAnchors.length; index++) {
    const ref = history.lineAnchors[index]?.drawing?.ref;
    if (ref && !held.has(keyOf(ref))) now.set(keyOf(ref), ref);
  }
  wanted = [...now].map(([key, ref]) => {
    const entry = held.get(key);
    // Shown again: among the last to be let go.
    if (entry) {
      held.delete(key);
      held.set(key, entry);
    }
    return { key, id: ref.id, ...(follows(ref) ? { path: ref.path } : {}), ...(entry ? { have: entry.hash } : {}) };
  });
  return painted;
}

/** The drawings the last frame wants from the daemon. */
export function wantedDrawings(): readonly WatchedDrawing[] {
  return wanted;
}

export function resetAttachedDrawingsForTest(): void {
  for (const { timer } of shrinking.values()) clearTimeout(timer);
  for (const map of [held, heights, shrinking, newest]) map.clear();
  wanted = [];
}
