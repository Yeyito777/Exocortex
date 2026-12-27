/**
 * Shared cursor-aware viewport scrolling.
 *
 * This is the vim-style Ctrl+E/Y/D/U/F/B behavior used by chat history,
 * expressed in terms of a conventional top-based viewStart so other panes (like
 * the conversations sidebar) can use the same logic even if they store scroll
 * offsets differently.
 */

import type { RenderState } from "./state";

export interface CursorViewport {
  totalLines: number;
  viewportHeight: number;
  viewStart: number;
  cursorRow: number;
}

export function maxViewStartFor(totalLines: number, viewportHeight: number): number {
  return Math.max(0, totalLines - viewportHeight);
}

export function clampViewStart(totalLines: number, viewportHeight: number, viewStart: number): number {
  return Math.max(0, Math.min(viewStart, maxViewStartFor(totalLines, viewportHeight)));
}

/**
 * First historyLines index visible in the message area.
 *
 * scrollOffset === 0 means "pinned to bottom" (auto-scroll), so we
 * snap to the tail of the buffer. Any positive offset scrolls up.
 * Always clamped to ≥ 0 so callers never get a negative index.
 */
export function getViewStartFor(totalLines: number, messageAreaHeight: number, scrollOffset: number): number {
  if (scrollOffset === 0) return Math.max(0, totalLines - messageAreaHeight);
  return Math.max(0, totalLines - messageAreaHeight - scrollOffset);
}

/** Convert a desired viewport start row back into a scrollOffset. */
export function getScrollOffsetForViewStart(totalLines: number, messageAreaHeight: number, viewStart: number): number {
  const maxViewStart = Math.max(0, totalLines - messageAreaHeight);
  const clampedViewStart = Math.max(0, Math.min(viewStart, maxViewStart));
  return Math.max(0, totalLines - messageAreaHeight - clampedViewStart);
}

export function getViewStart(state: RenderState): number {
  return getViewStartFor(state.layout.totalLines, state.layout.messageAreaHeight, state.scrollOffset);
}

/**
 * Keep a scrolled-up, bottom-relative viewport on the same content when its
 * document grows or shrinks. Offset zero deliberately remains zero so a
 * bottom-pinned viewport continues following new output.
 */
export function pinBottomRelativeScrollOffset(
  scrollOffset: number,
  previousTotalLines: number,
  nextTotalLines: number,
): number {
  if (scrollOffset <= 0 || previousTotalLines <= 0 || nextTotalLines === previousTotalLines) {
    return scrollOffset;
  }
  return Math.max(0, scrollOffset + nextTotalLines - previousTotalLines);
}

export function ensureCursorRowVisibleInViewport(view: CursorViewport): CursorViewport {
  const viewportHeight = Math.max(0, view.viewportHeight);
  const totalLines = Math.max(0, view.totalLines);
  if (totalLines === 0 || viewportHeight <= 0 || totalLines <= viewportHeight) {
    return {
      ...view,
      totalLines,
      viewportHeight,
      viewStart: 0,
      cursorRow: Math.max(0, Math.min(view.cursorRow, Math.max(0, totalLines - 1))),
    };
  }

  const cursorRow = Math.max(0, Math.min(view.cursorRow, totalLines - 1));
  let viewStart = clampViewStart(totalLines, viewportHeight, view.viewStart);
  const viewEndExclusive = viewStart + viewportHeight;

  if (cursorRow < viewStart) {
    viewStart = cursorRow;
  } else if (cursorRow >= viewEndExclusive) {
    viewStart = cursorRow - viewportHeight + 1;
  }

  return {
    ...view,
    totalLines,
    viewportHeight,
    viewStart: clampViewStart(totalLines, viewportHeight, viewStart),
    cursorRow,
  };
}

/**
 * Ctrl+E / Ctrl+Y behavior: scroll the viewport by one row while the cursor
 * sticks to its buffer row, moving only if it would leave the visible viewport.
 * `dir`: positive = up/older, negative = down/newer.
 */
export function scrollLineWithStickyCursorInViewport(view: CursorViewport, dir: number): CursorViewport {
  const totalLines = Math.max(0, view.totalLines);
  if (totalLines === 0) return { ...view, totalLines, viewStart: 0, cursorRow: 0 };

  const viewportHeight = Math.max(0, view.viewportHeight);
  const viewStart = clampViewStart(totalLines, viewportHeight, view.viewStart - dir);
  const viewEnd = viewStart + viewportHeight - 1;
  let cursorRow = Math.max(0, Math.min(view.cursorRow, totalLines - 1));

  if (cursorRow < viewStart) cursorRow = viewStart;
  else if (cursorRow > viewEnd) cursorRow = viewEnd;
  cursorRow = Math.max(0, Math.min(cursorRow, totalLines - 1));

  return { ...view, totalLines, viewportHeight, viewStart, cursorRow };
}

/**
 * Ctrl+U / Ctrl+D behavior: scroll the viewport and move the cursor by the same
 * amount. `dir`: positive = up/older, negative = down/newer.
 */
export function scrollWithCursorInViewport(view: CursorViewport, dir: number, amount: number): CursorViewport {
  const totalLines = Math.max(0, view.totalLines);
  if (totalLines === 0) return { ...view, totalLines, viewStart: 0, cursorRow: 0 };

  const lines = dir * amount;
  const viewportHeight = Math.max(0, view.viewportHeight);
  const cursorRow = Math.max(0, Math.min(view.cursorRow - lines, totalLines - 1));
  const viewStart = clampViewStart(totalLines, viewportHeight, view.viewStart - lines);

  return ensureCursorRowVisibleInViewport({ ...view, totalLines, viewportHeight, viewStart, cursorRow });
}

/**
 * Ctrl+B / Ctrl+F behavior: scroll a page and place the cursor at the edge of
 * the new page, matching Vim's page-scroll feel. Vim uses roughly one window
 * minus two context lines.  `dir`: positive = up/older, negative = down/newer.
 *
 * Note: Exocortex viewports clamp to a full viewport of content at EOF/BOF (they
 * do not represent Vim's trailing blank rows after EOF), so EOF page placement is
 * Vim-like within that storage constraint.
 */
export function scrollPageWithCursorInViewport(view: CursorViewport, dir: number): CursorViewport {
  const totalLines = Math.max(0, view.totalLines);
  if (totalLines === 0) return { ...view, totalLines, viewStart: 0, cursorRow: 0 };

  const viewportHeight = Math.max(0, view.viewportHeight);
  if (viewportHeight <= 0 || totalLines <= viewportHeight) {
    return {
      ...view,
      totalLines,
      viewportHeight,
      viewStart: 0,
      cursorRow: Math.max(0, Math.min(view.cursorRow, totalLines - 1)),
    };
  }

  const amount = Math.max(1, viewportHeight - 2);
  const viewStart = clampViewStart(totalLines, viewportHeight, view.viewStart - dir * amount);
  const cursorRow = dir < 0
    ? viewStart
    : Math.min(totalLines - 1, viewStart + viewportHeight - 1);

  return { ...view, totalLines, viewportHeight, viewStart, cursorRow };
}
