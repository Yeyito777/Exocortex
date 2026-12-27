import { splitPendingAI, type AIMessage, type Block } from "../messages";
import type { RenderState } from "../state";
import { clonePendingAI } from "./streaming-snapshot";

export function markPendingAILive(state: RenderState): AIMessage | null {
  if (!state.pendingAI) return null;
  state.pendingAIHydratedFromSnapshot = false;
  state.suppressPendingAIMetadataStartedAt = null;
  return state.pendingAI;
}

export function hydratePendingAIFromSnapshot(
  state: RenderState,
  snapshot: Pick<AIMessage, "blocks" | "metadata">,
  blockOffset = 0,
): void {
  state.pendingAI = clonePendingAI(snapshot);
  state.pendingAIBlockOffset = Math.max(0, blockOffset);
  state.pendingAIHydratedFromSnapshot = true;
  state.suppressPendingAIMetadataStartedAt = null;
}

/** Move the live segment into history and remember it for canonical completion. */
export function commitPendingAISegment(state: RenderState): AIMessage | null {
  if (!state.pendingAI) return null;
  const finalized = splitPendingAI(state.pendingAI);
  // splitPendingAI moves these blocks out of the stream. Keep their identity
  // so a later repair can only touch the segment that actually displayed them.
  if (finalized) state.pendingAIPartialCommittedBlocks.push(...finalized.blocks);
  return finalized;
}

function sameCanonicalBlock(committed: Block, canonical: Block): boolean {
  if (committed.type !== canonical.type) return false;
  if (committed.type === "tool_call" && canonical.type === "tool_call") return committed.toolCallId === canonical.toolCallId;
  if (committed.type === "tool_result" && canonical.type === "tool_result") return committed.toolCallId === canonical.toolCallId;
  return true;
}

/** Insert missing tool events only if every anchor is still in this display. */
function repairToolGaps(state: RenderState, gaps: Map<Block, Block[]>): boolean {
  const edits = new Map<number, AIMessage>();
  for (let i = state.messages.length - 1; i >= 0 && gaps.size; i--) {
    const message = state.messages[i];
    if (message.role !== "assistant" || !message.blocks.some(block => gaps.has(block))) continue;
    const blocks = message.blocks.flatMap(block => {
      const before = gaps.get(block);
      if (!before) return [block];
      gaps.delete(block);
      return [...before, block];
    });
    edits.set(i, { ...message, blocks });
  }
  if (gaps.size) return false;
  for (const [index, message] of edits) state.messages[index] = message;
  return true;
}

/**
 * Remove visual segments split around notices from a canonical completion tail.
 * A notice may land halfway through one text/thinking block, so those segments
 * cannot be represented by the integer canonical block offset alone.
 */
export function subtractPartialCommittedBlocks(
  state: RenderState,
  canonicalBlocks: AIMessage["blocks"],
  committedBlocks: AIMessage["blocks"] = state.pendingAIPartialCommittedBlocks,
): AIMessage["blocks"] {
  const remaining = structuredClone(canonicalBlocks);
  const gaps = new Map<Block, Block[]>();
  let canonicalIndex = 0;

  for (const block of committedBlocks) {
    // An empty live block (e.g. a reasoning summary that never produced text)
    // has no canonical counterpart; the daemon drops it when it commits a
    // preempted or interrupted partial reply.
    if ((block.type === "text" || block.type === "thinking") && block.text.length === 0) continue;
    // A lost tool event before a retry/notice belongs in its original
    // segment. Wait for the whole prefix to match before changing history.
    const start = canonicalIndex;
    let canonical = remaining[canonicalIndex];
    while ((canonical?.type === "tool_call" || canonical?.type === "tool_result")
      && !sameCanonicalBlock(block, canonical)) canonical = remaining[++canonicalIndex];
    if (!canonical || !sameCanonicalBlock(block, canonical)) return structuredClone(canonicalBlocks);
    if (canonicalIndex > start) gaps.set(block, remaining.slice(start, canonicalIndex));
    if ((block.type === "text" || block.type === "thinking")
        && (canonical.type === "text" || canonical.type === "thinking")) {
      if (!canonical.text.startsWith(block.text)) return structuredClone(canonicalBlocks);
      canonical.text = canonical.text.slice(block.text.length);
      // Consecutive visual segments can belong to the same canonical block.
      if (canonical.text.length === 0) canonicalIndex += 1;
    } else {
      canonicalIndex += 1;
    }
  }

  if (gaps.size && !repairToolGaps(state, gaps)) return structuredClone(canonicalBlocks);
  return remaining.slice(canonicalIndex).filter((block) =>
    (block.type !== "text" && block.type !== "thinking") || block.text.length > 0
  );
}
