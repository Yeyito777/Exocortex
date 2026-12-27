import { canOpenLinkTarget, findOpenableTargetMatches } from "./openable";
import { activeHistorySurface } from "./historysurface";
import { contentBounds, stripAnsi } from "./historymotions";
import { nextGraphemeEnd } from "./graphemes";
import type { RenderState } from "./state";
import type { HistorySurface } from "./historysurface";
import type { HistoryCursor } from "./historycursor";
import { imageHitAt, type InlineImageTarget } from "./inlineimages";

/** The inline image (thumbnail, caption, or a strip's `› +N`) under the history cursor. */
export function imageAtHistoryCursor(state: RenderState): InlineImageTarget | null {
  const surface = activeHistorySurface(state);
  return imageAtHistoryPosition(surface, surface.cursor);
}

/** `exact` (clicks) requires the column to be on the image; the cursor takes the nearest one in a strip. */
export function imageAtHistoryPosition(
  surface: Pick<HistorySurface, "lineAnchors">,
  position: HistoryCursor,
  exact = false,
): InlineImageTarget | null {
  return imageHitAt(surface.lineAnchors[position.row]?.openImages, position.col, exact)?.target ?? null;
}

/**
 * Return the configured-openable target currently under the history cursor.
 *
 * Rendered history may hard-wrap long paths/URLs across multiple visual rows,
 * so this joins the rows through which a target could run.
 */
export function openableTargetAtHistoryCursor(state: RenderState): string | null {
  const surface = activeHistorySurface(state);
  return openableTargetAtHistoryPosition(surface, surface.cursor);
}

export function openableTargetAtHistoryPosition(
  surface: Pick<HistorySurface, "lines" | "wrapContinuation" | "wrapJoiners" | "lineAnchors" | "copyLines">,
  position: HistoryCursor,
): string | null {
  const row = position.row;
  const lines = surface.lines;
  if (row < 0 || row >= lines.length) return null;

  const link = surface.lineAnchors[row]?.links?.find(span => position.col >= span.start && position.col < span.end);
  if (link) return canOpenLinkTarget(link.target) ? link.target : null;

  const hit = surface.copyLines[row];
  if (hit && (hit.skip || position.col < hit.displayStart || position.col >= hit.displayStart + hit.text.length)) return null;
  // Neither bare URLs nor paths can cross whitespace. A pasted paragraph
  // can wrap to thousands of rows, and a still pointer checks every frame.
  // A skipped row contributes neither its text nor its own joiner.
  const connected = (r: number) => {
    if (!surface.wrapContinuation[r]) return false;
    const joiner = surface.wrapJoiners[r] ?? " ";
    return joiner === "" || surface.copyLines[r]?.skip || /\S/.test(joiner);
  };
  // Code wraps at the cell limit. Its spaces stay inside the projected
  // source instead of becoming joiners between rows.
  const hasSpace = (r: number, before: boolean) => {
    const source = surface.copyLines[r];
    if (!source || source.skip) return false;
    if (r !== row) return /\s/.test(source.text);
    const offset = position.col - source.displayStart;
    return /\s/.test(before ? source.text.slice(0, offset + 1) : source.text.slice(offset));
  };
  let first = row, last = row;
  while (first > 0 && connected(first) && !hasSpace(first, true)) first--;
  while (last + 1 < lines.length && connected(last + 1) && !hasSpace(last, false)) last++;

  let logicalText = "";
  let cursorOffset: number | null = null;
  for (let r = first; r <= last; r++) {
    const projection = surface.copyLines[r];
    if (projection?.skip) continue;
    // Source projections omit code-block gutters and preserve source whitespace.
    let segment = projection?.text;
    let displayStart = projection?.displayStart ?? 0;
    if (segment === undefined) {
      const plain = stripAnsi(lines[r] ?? "");
      const bounds = contentBounds(plain);
      displayStart = bounds.start;
      segment = plain.slice(bounds.start, nextGraphemeEnd(plain, bounds.end));
    }
    const joiner = r === first ? "" : (surface.wrapJoiners[r] ?? " ");
    logicalText += joiner;
    const segmentStart = logicalText.length;
    logicalText += segment;

    if (r !== row) continue;
    const col = position.col;
    if (col < displayStart || col >= displayStart + segment.length) return null;
    cursorOffset = segmentStart + col - displayStart;
  }

  if (cursorOffset == null || !logicalText.includes("/")) return null;
  for (const match of findOpenableTargetMatches(logicalText)) {
    if (cursorOffset >= match.start && cursorOffset < match.end) return match.target;
  }
  return null;
}
