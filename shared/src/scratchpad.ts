/**
 * The Scratchpad panel's shared rules (docs/scratchpad.md): a conversation's
 * scratchpad.ansi (a drawing) or scratchpad.md travels as a short content hash
 * in its summary, and its contents separately, keyed by that hash, so a client
 * that holds them (in memory or on disk) paints the card with the summary.
 */

import { createHash } from "node:crypto";

/** The most of a file a client is sent; longer files are cut to their last whole line within it. */
export const SCRATCHPAD_MAX_BYTES = 16 * 1024;
/** The same for a drawing: room for one with its own two colors in every cell. */
export const DRAWING_MAX_BYTES = 256 * 1024;

/** What a drawing's hash starts with, so the hash also says how its contents are shown. */
const DRAWING_PREFIX = "ansi:";

/** The hash summaries carry for `content` (12 hex digits). */
export function scratchpadHash(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 12);
}

/** The hash summaries carry for a drawing. */
export function drawingHash(content: string): string {
  return DRAWING_PREFIX + scratchpadHash(content);
}

export function isDrawingHash(hash: string | null | undefined): boolean {
  return hash?.startsWith(DRAWING_PREFIX) ?? false;
}
