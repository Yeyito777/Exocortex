/**
 * How long display entries are stored.
 *
 * A long agent turn is one assistant entry of up to many megabytes, nearly all
 * of it tool inputs, tool summaries and thinking that a folded client leaves
 * out. Such an entry keeps only its head in display_entries; its blocks go to
 * display_parts, cut between tool rounds into parts of about PART_BYTES. Each
 * part holds the blocks twice: folded (as foldedWorkBlock sends them, which is
 * what an open reads) and whole. An append rewrites the last part, not the turn.
 *
 * Entries stored before schema v16 stay whole in display_entries. Their parts,
 * added in the background (display-fold-worker.ts), hold the folded blocks and,
 * except for the last part, no whole ones (full_json is NULL). A part numbered
 * -1 holds their head; for a prompt, all of it but its pasted images' bytes.
 */
import type { DisplayEntry } from "./display";
import type { Block } from "./messages";
import { exoMessageOf } from "./messages";
import { foldedWorkBlock } from "./history-pagination";

type AIEntry = Extract<DisplayEntry, { type: "ai" }>;
type ToolCall = Extract<Block, { type: "tool_call" }>;

/** An assistant entry whose blocks take more than this is stored in parts of about this size. */
export const PART_BYTES = 32 * 1024;

export interface DisplayPart {
  firstBlock: number;
  /** Folded blocks as JSON. */
  fold: string;
  /** Whole blocks as JSON (packBlock). */
  full: string;
}

/** Most tool summaries repeat one of the call's inputs (its command, its path): name that input instead. */
type PackedToolCall = Omit<ToolCall, "summary"> & { summaryOf: string };

function packBlock(block: Block): Block | PackedToolCall {
  if (block.type !== "tool_call" || block.summary.length < 16) return block;
  for (const key in block.input) {
    if (block.input[key] !== block.summary) continue;
    const { summary: _summary, ...rest } = block;
    return { ...rest, summaryOf: key };
  }
  return block;
}

export function unpackBlocks(blocks: Array<Block | PackedToolCall>): Block[] {
  for (let index = 0; index < blocks.length; index++) {
    const block = blocks[index]!;
    if (!("summaryOf" in block)) continue;
    const { type, toolCallId, toolName, input, summaryOf, ...rest } = block;
    // The key order buildDisplayData gives: clients compare entries by their JSON.
    blocks[index] = { type, toolCallId, toolName, input, summary: String(input[summaryOf]), ...rest };
  }
  return blocks as Block[];
}

/** A block as a folded open reads it. Exo messages stay whole: Chat shows them. */
function foldBlock(block: Block, entry: number, index: number): Block {
  return exoMessageOf(block) ? block : foldedWorkBlock(block, entry, index);
}

/** Whether a part may start at blocks[index]: between tool rounds, where windows are cut too. */
const startsRound = (blocks: readonly Block[], index: number): boolean =>
  index > 0 && blocks[index]!.type !== "tool_result" && blocks[index - 1]!.type === "tool_result";

/** Cut `blocks`, the entry's from `firstBlock` on, into parts. Earlier parts never depend on later blocks. */
export function buildParts(blocks: readonly Block[], entryIndex: number, firstBlock = 0): DisplayPart[] {
  const parts: DisplayPart[] = [];
  let start = 0;
  let full: string[] = [];
  let bytes = 0;
  const flush = (end: number) => {
    parts.push({
      firstBlock: firstBlock + start,
      fold: JSON.stringify(blocks.slice(start, end).map((block, i) => foldBlock(block, entryIndex, firstBlock + start + i))),
      full: `[${full.join(",")}]`,
    });
    start = end; full = []; bytes = 0;
  };
  for (let index = 0; index < blocks.length; index++) {
    if (bytes >= PART_BYTES && startsRound(blocks, index)) flush(index);
    const json = JSON.stringify(packBlock(blocks[index]!));
    full.push(json);
    bytes += json.length;
  }
  flush(blocks.length);
  return parts;
}

/** An assistant entry's row and, when it is long, its parts. */
export function storedAIEntry(entry: AIEntry, entryIndex: number): { payload: string; parts: DisplayPart[] } {
  const parts = buildParts(entry.blocks, entryIndex);
  if (parts.length === 1 && parts[0]!.full.length <= PART_BYTES) {
    return { payload: `{"type":"ai","blocks":${parts[0]!.full},"metadata":${JSON.stringify(entry.metadata)}}`, parts: [] };
  }
  return { payload: storedAIHead(entry), parts };
}

/** `parts` counts the blocks the parts hold together. */
export function storedAIHead(entry: AIEntry, blockCount = entry.blocks.length): string {
  return JSON.stringify({ type: "ai", blocks: [], metadata: entry.metadata, parts: blockCount });
}

/** The folded parts of an entry stored whole before schema v16. Only the last one, which opens may show, repeats its blocks. */
export function foldPartsOfWholeEntry(entry: DisplayEntry, entryIndex: number): Array<Omit<DisplayPart, "full"> & { full: string | null }> {
  if (entry.type !== "ai") return [];
  const parts = buildParts(entry.blocks, entryIndex);
  return parts.map((part, i) => i === parts.length - 1 ? part : { ...part, full: null });
}

/** A user entry without its pasted images' base64, which message_blobs holds. */
export function withoutImageBytes(entry: DisplayEntry): DisplayEntry {
  if (entry.type !== "user" || !entry.images?.some(image => image.base64)) return entry;
  return { ...entry, images: entry.images.map(image => ({ ...image, base64: "" })) };
}
