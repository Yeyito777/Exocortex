/**
 * Historical tool-result bodies.
 *
 * Compact history carries every tool_result with `output: ""`. Expanding with
 * Ctrl+I must not fetch (and wrap) every body in the materialized window — a
 * long agentic chat holds thousands — so bodies are requested only for results
 * rendered around the viewport and filled in lazily as the viewport moves.
 * Loaded bodies usually survive canonical refreshes via
 * applyPreservedToolResultOutputs. A folded range or a paged-out result may
 * return without its body, so only empty or failed lookups need a retry guard.
 */
import { getViewStart, preserveViewportAcrossHistoryMutation } from "../chatscroll";
import { matchToolOutputs, type Block, type ToolResultBlock } from "../messages";
import type { Event, ToolOutputInfo } from "../protocol";
import type { RenderState } from "../state";
import { forEachToolResult } from "./disk-sync";
import { trimHistoryAboveView } from "./history-trim";
import type { DaemonActions } from "./types";

/**
 * Omitted bodies for tool calls/results in the last rendered frame, within one
 * viewport above and below the visible rows. Works collapsed (rows are tool
 * calls) and expanded (rows include the results themselves). Ids already
 * requested are skipped unless `retry` is set, so empty or failed bodies are not
 * re-fetched on every frame.
 */
export function omittedToolOutputIdsNearViewport(state: RenderState, { retry = false } = {}): string[] {
  const height = state.layout.messageAreaHeight;
  const anchors = state.historyLineAnchors;
  if (height <= 0 || anchors.length === 0) return [];
  const viewStart = getViewStart(state);
  const nearby = new Set<string>();
  for (let row = Math.max(0, viewStart - height); row < Math.min(anchors.length, viewStart + height * 2); row++) {
    if (anchors[row].segment !== "assistant_block") continue;
    const block = anchors[row].owner as Block;
    if (block.type === "tool_call" || block.type === "tool_result") nearby.add(block.toolCallId);
  }
  if (nearby.size === 0) return [];
  const omitted = new Set<string>();
  forEachToolResult(state, (block) => {
    if (block.output !== "" || !nearby.has(block.toolCallId)) return;
    const requested = block.outputRef === undefined
      ? state.requestedLegacyOutputBlocks.has(block) : state.requestedToolOutputIds.has(block.outputRef);
    if (retry || !requested) omitted.add(block.toolCallId);
  });
  return [...omitted];
}

/** Issue one fetch. Only the newest request clears the in-flight gate. */
export function requestToolOutputs(state: RenderState, daemon: Pick<DaemonActions, "loadToolOutputs">, toolCallIds: string[]): void {
  if (!state.convId || toolCallIds.length === 0) return;
  const requested = new Set(toolCallIds);
  forEachToolResult(state, block => {
    if (block.output !== "" || !requested.has(block.toolCallId)) return;
    if (block.outputRef === undefined) state.requestedLegacyOutputBlocks.add(block);
    else state.requestedToolOutputIds.add(block.outputRef);
  });
  if (state.toolOutputsRequestId) state.supersededToolOutputRequests.add(state.toolOutputsRequestId);
  state.toolOutputsLoading = true;
  state.toolOutputsRequestId = daemon.loadToolOutputs(state.convId, toolCallIds) ?? null;
}

/** After each frame: fetch bodies scrolled into (or near) view while expanded. */
export function requestVisibleToolOutputs(state: RenderState, daemon: Pick<DaemonActions, "loadToolOutputs">): void {
  if (!state.showToolOutput || state.toolOutputsLoading || !state.convId) return;
  requestToolOutputs(state, daemon, omittedToolOutputIdsNearViewport(state));
}

export function applyToolOutputs(state: RenderState, outputs: ToolOutputInfo[]): void {
  const requested = new Set(outputs.map(body => body.toolCallId));
  const results: ToolResultBlock[] = [];
  const legacy = outputs.some(body => body.outputRef === undefined);
  forEachToolResult(state, (block, liveIndex) => {
    if (!requested.has(block.toolCallId)) return;
    // A position-aware server marks compact live blocks too. An unmarked
    // streaming result has its actual body, which can legitimately be empty.
    if (liveIndex !== undefined && block.outputRef === undefined && (!legacy || block.output)) return;
    results.push(block);
  });
  matchToolOutputs(results, outputs, (block, body) => {
    // A streamed result that arrived during the fetch is already authoritative.
    if (block.output || !body.output) return;
    block.output = body.output;
    // After folding or paging it out, the compact copy needs another lookup.
    if (block.outputRef === undefined) state.requestedLegacyOutputBlocks.delete(block);
    else state.requestedToolOutputIds.delete(block.outputRef);
  });
}

export function handleToolOutputsLoaded(state: RenderState, event: Extract<Event, { type: "tool_outputs_loaded" }>): void {
  // An older fetch may still supply bodies in the same transcript, but a
  // rewrite such as /trim invalidates even replies with matching tool ids.
  const { reqId } = event;
  const superseded = reqId !== undefined && reqId !== state.toolOutputsRequestId;
  if (superseded && !state.supersededToolOutputRequests.delete(reqId)) return;
  const apply = () => applyToolOutputs(state, event.outputs);
  if (state.showToolOutput) preserveViewportAcrossHistoryMutation(state, apply);
  else apply();
  if (superseded) return;
  state.toolOutputsLoading = false;
  state.toolOutputsRequestId = null;
  if (state.showToolOutputAfterLoad) {
    state.showToolOutputAfterLoad = false;
    if (!state.showToolOutput) {
      preserveViewportAcrossHistoryMutation(state, () => {
        trimHistoryAboveView(state);
        state.showToolOutput = true;
      });
    }
  }
}

/** Release the in-flight gate when the daemon rejects the current fetch. Returns whether it did. */
export function handleToolOutputsError(state: RenderState, reqId: string | undefined): boolean {
  if (!reqId) return false;
  if (reqId !== state.toolOutputsRequestId) {
    state.supersededToolOutputRequests.delete(reqId);
    return false;
  }
  state.toolOutputsLoading = false;
  state.toolOutputsRequestId = null;
  state.showToolOutputAfterLoad = false;
  return true;
}
