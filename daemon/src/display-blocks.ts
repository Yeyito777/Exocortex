/**
 * Answers to load_display_blocks: blocks of display entries, by reference, up
 * to a size. Only what goes out is read, and an answer ends where a stored part
 * does (display-parts.ts), so the request that goes on reads none of it again.
 */
import { PART_BYTES } from "./display-parts";
import { foldedWorkBlock, type DisplayBlockRange } from "./history-pagination";
import type { Block } from "./messages";

export interface DisplayBlocksRequest {
  ranges: readonly DisplayBlockRange[];
  /** Without tool inputs and thinking. */
  folded: boolean;
  maxBytes: number;
}
export interface DisplayBlocksAnswer {
  /** The items of display_blocks_loaded's `ranges`, as JSON, comma-separated. */
  ranges: string;
  /** Full: later ranges, or the end of the last one, are missing. */
  truncated: boolean;
}
/** Blocks of an entry from `from` on, as many as can be had at once (at least one); null past its last one, or if it has none. */
export type BlocksFrom = (entry: number, from: number, end: number, remainingBytes: number) => Block[] | null;

/**
 * An answer goes this much past its limit rather than leave out blocks that are
 * read already. A part is up to a tool round longer than PART_BYTES, and twice
 * that with the summaries it leaves out.
 */
const SLACK_BYTES = 4 * PART_BYTES;

export function answerDisplayBlocks({ ranges, folded, maxBytes }: DisplayBlocksRequest, blocksFrom: BlocksFrom): DisplayBlocksAnswer {
  const most = maxBytes + Math.min(maxBytes, SLACK_BYTES);
  const answered: string[] = [];
  let bytes = 0;
  for (const { entry, start, end } of ranges) {
    const blocks: string[] = [];
    let full = false;
    while (start + blocks.length < end) {
      if (bytes >= maxBytes) { full = true; break; }
      const at = start + blocks.length, read = blocksFrom(entry, at, end, maxBytes - bytes);
      if (!read) break;
      const json = read.slice(0, end - at).map((block, i) => JSON.stringify(folded ? foldedWorkBlock(block, entry, at + i) : block));
      const size = json.reduce((sum, block) => sum + block.length, 0);
      if (bytes > 0 && bytes + size > most) { full = true; break; }
      for (const block of json) blocks.push(block);
      bytes += size;
    }
    if (blocks.length) answered.push(`{"entry":${entry},"start":${start},"blocks":[${blocks.join(",")}]}`);
    if (full) return { ranges: answered.join(","), truncated: true };
  }
  return { ranges: answered.join(","), truncated: false };
}
