import { log } from "../log";
import { matchToolOutputs, type Block, type ToolResultBlock } from "../messages";
import type { AIMessagePayload } from "../protocol";
import type { RenderState } from "../state";
import { blockCanCover, blockStats } from "./streaming-snapshot";

type DiskSyncSource = "conversation_loaded" | "history_updated";

function cloneBlock(block: Block): Block {
  return structuredClone(block);
}

function localBlockStrictlyNewerThanApplied(local: Block, applied: Block): boolean {
  if (local.type !== applied.type) return false;
  switch (local.type) {
    case "text":
    case "thinking":
      return applied.type === local.type && local.text.length > applied.text.length;
    case "tool_result":
      // Compact snapshots routinely omit hidden tool output. That is handled by
      // applyPreservedToolResultOutputs when output is expanded/loaded; by
      // itself it must not make a disk snapshot look stale or we would clobber
      // canonical regenerated tool-call summaries/inputs with older local ones.
      return false;
    case "tool_call":
      return false;
  }
}

function mergeLocalAssistantExtension(
  beforeBlocks: Block[],
  afterBlocks: Block[],
): Block[] | null {
  if (beforeBlocks.length === 0 || beforeBlocks.length < afterBlocks.length) return null;

  let strictlyNewer = beforeBlocks.length > afterBlocks.length;
  for (let i = 0; i < afterBlocks.length; i++) {
    const local = beforeBlocks[i];
    const applied = afterBlocks[i];
    if (!blockCanCover(local, applied)) return null;
    if (localBlockStrictlyNewerThanApplied(local, applied)) strictlyNewer = true;
  }
  if (!strictlyNewer) return null;

  const merged = beforeBlocks.map(cloneBlock);
  for (let i = 0; i < afterBlocks.length; i++) {
    const local = merged[i];
    const applied = afterBlocks[i];
    if (local.type !== "tool_result" || applied.type !== "tool_result") continue;
    if (applied.output && (!local.output || applied.output.length > local.output.length)) {
      local.output = applied.output;
    }
    if (!local.toolName && applied.toolName) local.toolName = applied.toolName;
  }
  return merged;
}

interface PendingSnapshot {
  blocks: Block[];
  blockOffset: number;
  startedAt: number | undefined;
  streamTurnId: string | undefined;
}

/** Local blocks can extend a snapshot only within the same turn and history boundary. */
export function capturePendingBlocks(state: RenderState): PendingSnapshot | null {
  if (!state.pendingAI) return null;
  return {
    blocks: state.pendingAI.blocks.map(block => ({ ...block })),
    blockOffset: state.pendingAIBlockOffset,
    startedAt: state.pendingAI.metadata?.startedAt,
    streamTurnId: state.pendingAI.metadata?.streamTurnId,
  };
}

export function forEachToolResult(state: RenderState, visit: (block: ToolResultBlock, liveIndex?: number) => void): void {
  for (const message of state.messages) {
    if (message.role !== "assistant") continue;
    for (const block of message.blocks) if (block.type === "tool_result") visit(block);
  }
  const pending = state.pendingAI?.blocks;
  if (pending) for (let i = 0; i < pending.length; i++) {
    const block = pending[i];
    if (block.type === "tool_result") visit(block, i);
  }
}

export function collectDisplayedToolResultOutputs(
  state: RenderState, next?: AIMessagePayload | null, legacyPrefix = 0,
): ToolResultBlock[] {
  const results: ToolResultBlock[] = [];
  // Inline results may move into the committed page as the same turn
  // advances. A later live round with the same ID must keep its own body.
  const local = state.pendingAI?.metadata;
  const sameTurn = local && next?.metadata && local.startedAt === next.metadata.startedAt
    && (!local.streamTurnId || !next.metadata.streamTurnId || local.streamTurnId === next.metadata.streamTurnId);
  const committed = next?.blockOffset === undefined ? legacyPrefix : sameTurn
    ? next.blockOffset - state.pendingAIBlockOffset - state.pendingAIPartialCommittedBlocks.length : 0;
  forEachToolResult(state, (block, liveIndex) => {
    if (liveIndex === undefined || block.outputRef !== undefined || liveIndex < committed) results.push(block);
  });
  return results;
}

export function applyPreservedToolResultOutputs(state: RenderState, preserved: ToolResultBlock[]) {
  let patchedOutputs = 0;
  let patchedToolNames = 0;
  matchToolOutputs(collectDisplayedToolResultOutputs(state), preserved, (block, local) => {
    // A live call can have the same ID as a stored result outside the window.
    if (local.isError !== block.isError || local.outputRef !== block.outputRef) return;
    if (local.output && !block.output) {
      block.output = local.output;
      patchedOutputs++;
    }
    if (!block.toolName && local.toolName) {
      block.toolName = local.toolName;
      patchedToolNames++;
    }
  });
  return { patchedOutputs, patchedToolNames };
}

export function preserveLocalAssistantExtensionAfterDiskSync(
  source: DiskSyncSource,
  convId: string,
  before: PendingSnapshot | null,
  state: RenderState,
): void {
  if (!before || !state.pendingAI || state.convId !== convId) return;
  // A round may have moved from pendingAI into the page. The new live tail
  // can be empty, which would otherwise make every old block look newer.
  if (before.blockOffset !== state.pendingAIBlockOffset || before.startedAt !== state.pendingAI.metadata?.startedAt) return;
  const turnId = state.pendingAI.metadata?.streamTurnId;
  if (before.streamTurnId && turnId && before.streamTurnId !== turnId) return;
  const after = state.pendingAI.blocks;
  const merged = mergeLocalAssistantExtension(before.blocks, after);
  if (!merged) return;
  state.pendingAI.blocks = merged;
  log("warn", `tui: preserved local pending assistant extension across disk sync ${JSON.stringify({
    source,
    convId,
    preservedBlocks: Math.max(0, merged.length - after.length),
    before: blockStats(before.blocks),
    after: blockStats(after),
    merged: blockStats(merged),
  })}`);
}
