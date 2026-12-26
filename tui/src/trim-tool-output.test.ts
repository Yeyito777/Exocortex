import { expect, test } from "bun:test";

import { handleEvent, type DaemonActions } from "./events";
import { buildMessageLines } from "./conversation";
import { requestElidedBlocksIfNeeded } from "./events/elided-blocks";
import { requestToolOutputs } from "./events/tool-outputs";
import { createInitialState } from "./state";

const daemon: DaemonActions = {
  subscribe() {}, unsubscribe() {}, sendMessage() {}, setSystemInstructions() {}, loadToolOutputs() {},
};

const entries = (output: string) => [
  { type: "user", text: "run it", metadata: null },
  { type: "ai", metadata: null, blocks: [
    { type: "tool_call", toolCallId: "t1", toolName: "bash", input: { command: "cat big.log" }, summary: "cat big.log" },
    { type: "tool_result", toolCallId: "t1", toolName: "bash", output, isError: false },
    { type: "text", text: "done" },
  ] },
];

test("tool output removed by /trim is not restored from the local copy", () => {
  const state = createInitialState();
  state.convId = "c";
  state.showToolOutput = true;
  handleEvent({
    type: "conversation_loaded", convId: "c", reqId: "o", entries: entries("FULL LOG ".repeat(500)),
    historyStartIndex: 0, historyStartUserIndex: 0, historyTotalEntries: 2, hasOlderHistory: false,
    contextTokens: 0, toolOutputsIncluded: true,
  } as never, state, daemon);

  state.requestedToolOutputIds.add("t1");

  // The trim's compact refresh: outputs omitted, window reset (daemon handler trim_conversation).
  handleEvent({
    type: "history_updated", convId: "c", entries: entries(""), historyStartIndex: 0,
    historyStartUserIndex: 0, historyTotalEntries: 2, hasOlderHistory: false, contextTokens: 0,
    toolOutputsIncluded: false, pendingAI: null, resetHistoryWindow: true,
  } as never, state, daemon);

  const block = (state.messages[1] as { blocks: Array<{ output?: string }> }).blocks[1]!;
  expect(block.output).toBe("");
  // The viewport loader may ask again for the daemon's current (placeholder) output.
  expect(state.requestedToolOutputIds.has("t1")).toBe(false);
});

test("a late tool output response cannot undo /trim even after a new request for the same id", () => {
  const state = createInitialState();
  state.convId = "c";
  state.showTurnWork = true;
  state.showToolOutputAfterLoad = true;
  state.messages = [{ role: "assistant", blocks: [
    { type: "tool_result", toolCallId: "t1", toolName: "bash", output: "", isError: false },
  ], metadata: null }];
  requestToolOutputs(state, { loadToolOutputs: () => "before" }, ["t1"]);
  handleEvent({
    type: "history_updated", convId: "c", entries: entries(""), historyStartIndex: 0,
    historyStartUserIndex: 0, historyTotalEntries: 2, hasOlderHistory: false, contextTokens: 0,
    toolOutputsIncluded: false, pendingAI: null, resetHistoryWindow: true,
  } as never, state, daemon);

  expect(state.toolOutputsLoading).toBe(false);
  expect(state.unfoldAfterElidedLoad).toBe("tool_output");
  const rendered = buildMessageLines(state, state.cols);
  state.historyLineAnchors = rendered.lineAnchors;
  state.historyLines = rendered.lines;
  state.layout.totalLines = rendered.lines.length;
  state.layout.messageAreaHeight = 20;
  requestElidedBlocksIfNeeded(state, { loadToolOutputs: () => "after" });
  expect(state.toolOutputsRequestId).toBe("after");
  const reply = (reqId: string, output: string) => handleEvent({
    type: "tool_outputs_loaded", convId: "c", reqId, outputs: [{ toolCallId: "t1", output }],
  }, state, daemon);
  reply("after", "trimmed");
  reply("before", "old log");
  expect(state.showToolOutput).toBe(true);
  expect(state.messages[1]).toMatchObject({ blocks: [{}, { output: "trimmed" }, {}] });
});
