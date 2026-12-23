import { log } from "../log";
import type { Block } from "../messages";
import type { RenderState } from "../state";
import { blockStats } from "./streaming-snapshot";

type DiskSyncSource = "conversation_loaded" | "history_updated";

interface PreservedToolResultOutput {
  toolCallId: string;
  toolName: string;
  output: string;
  isError: boolean;
}

interface ToolOutputPreserveResult {
  patchedOutputs: number;
  patchedToolNames: number;
}

function collectToolOutputsFromBlocks(blocks: Block[], out: Map<string, PreservedToolResultOutput>): void {
  for (const block of blocks) {
    if (block.type !== "tool_result") continue;
    out.set(block.toolCallId, {
      toolCallId: block.toolCallId,
      toolName: block.toolName,
      output: block.output,
      isError: block.isError,
    });
  }
}

function applyToolOutputsToBlocks(blocks: Block[], preserved: Map<string, PreservedToolResultOutput>): ToolOutputPreserveResult {
  let patchedOutputs = 0;
  let patchedToolNames = 0;
  for (const block of blocks) {
    if (block.type !== "tool_result") continue;
    const local = preserved.get(block.toolCallId);
    if (!local || local.isError !== block.isError) continue;
    if (local.output && (!block.output || local.output.length > block.output.length)) {
      block.output = local.output;
      patchedOutputs += 1;
    }
    if (!block.toolName && local.toolName) {
      block.toolName = local.toolName;
      patchedToolNames += 1;
    }
  }
  return { patchedOutputs, patchedToolNames };
}

function cloneBlock(block: Block): Block {
  return structuredClone(block);
}

function toolResultOutputsCompatible(local: Extract<Block, { type: "tool_result" }>, applied: Extract<Block, { type: "tool_result" }>): boolean {
  return local.output === ""
    || applied.output === ""
    || local.output === applied.output
    || local.output.startsWith(applied.output)
    || applied.output.startsWith(local.output);
}

function localBlockCanCoverApplied(local: Block, applied: Block): boolean {
  if (local.type !== applied.type) return false;
  switch (local.type) {
    case "text":
    case "thinking":
      return applied.type === local.type && local.text.startsWith(applied.text);
    case "tool_call":
      return applied.type === "tool_call" && local.toolCallId === applied.toolCallId;
    case "tool_result":
      return applied.type === "tool_result"
        && local.toolCallId === applied.toolCallId
        && local.isError === applied.isError
        && toolResultOutputsCompatible(local, applied);
  }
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
    if (!localBlockCanCoverApplied(local, applied)) return null;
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

/** The live turn's blocks as shown before a disk sync, for preserveLocalAssistantExtensionAfterDiskSync. */
export function capturePendingBlocks(state: RenderState): Block[] | null {
  return state.pendingAI ? state.pendingAI.blocks.map(block => ({ ...block })) : null;
}

export function collectDisplayedToolResultOutputs(state: RenderState): Map<string, PreservedToolResultOutput> {
  const preserved = new Map<string, PreservedToolResultOutput>();
  for (const msg of state.messages) {
    if (msg.role === "assistant") collectToolOutputsFromBlocks(msg.blocks, preserved);
  }
  if (state.pendingAI) collectToolOutputsFromBlocks(state.pendingAI.blocks, preserved);
  return preserved;
}

export function applyPreservedToolResultOutputs(
  state: RenderState,
  preserved: Map<string, PreservedToolResultOutput>,
): ToolOutputPreserveResult {
  let patchedOutputs = 0;
  let patchedToolNames = 0;
  for (const msg of state.messages) {
    if (msg.role !== "assistant") continue;
    const result = applyToolOutputsToBlocks(msg.blocks, preserved);
    patchedOutputs += result.patchedOutputs;
    patchedToolNames += result.patchedToolNames;
  }
  if (state.pendingAI) {
    const result = applyToolOutputsToBlocks(state.pendingAI.blocks, preserved);
    patchedOutputs += result.patchedOutputs;
    patchedToolNames += result.patchedToolNames;
  }
  return { patchedOutputs, patchedToolNames };
}

export function preserveLocalAssistantExtensionAfterDiskSync(
  source: DiskSyncSource,
  convId: string,
  before: Block[] | null,
  state: RenderState,
): void {
  if (!before || !state.pendingAI || state.convId !== convId) return;
  const after = state.pendingAI.blocks;
  const merged = mergeLocalAssistantExtension(before, after);
  if (!merged) return;
  state.pendingAI.blocks = merged;
  log("warn", `tui: preserved local pending assistant extension across disk sync ${JSON.stringify({
    source,
    convId,
    preservedBlocks: Math.max(0, merged.length - after.length),
    before: blockStats(before),
    after: blockStats(after),
    merged: blockStats(merged),
  })}`);
}
