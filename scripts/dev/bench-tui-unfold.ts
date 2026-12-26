// Owner chat with work already loaded. Time each key through the first frame of
// its target view, including layout slices and visible-fetch checks, without
// event-loop delays, daemon round trips or subsequent background fills.
// Scrolled samples are null if the transcript fits. Row counts are after layout.
//
//   EXOCORTEX_CONFIG_DIR=$(mktemp -d) bun scripts/dev/bench-tui-unfold.ts DATABASE CONV_ID [--turns N] [--cols C] [--rows R] [--runs N]
import { spyOn } from "bun:test";
import { SqliteConversationStore } from "../../daemon/src/sqlite-conversation-store";
import { chatViewActive, createInitialState, type RenderState } from "../../tui/src/state";
import { scrollBy } from "../../tui/src/chat";
import * as configFile from "../../tui/src/configfile";
import { pushDisplayEntries } from "../../tui/src/events/display";
import { requestElidedBlocksIfNeeded, requestVisibleFoldedCalls } from "../../tui/src/events/elided-blocks";
import { handleToolOutputsLoaded, requestToolOutputs, requestVisibleToolOutputs } from "../../tui/src/events/tool-outputs";
import { handleFocusedKey } from "../../tui/src/focus";
import { advanceDeferredHistoryRender } from "../../tui/src/historylayout";
import { render } from "../../tui/src/render";

const args = process.argv.slice(2);
const flag = (name: string, fallback: number) => { const i = args.indexOf(name); return i >= 0 ? Number(args[i + 1]) : fallback; };
const [path, convId] = args;
if (!path || !convId) throw new Error("Usage: bun scripts/dev/bench-tui-unfold.ts DATABASE CONV_ID [--turns N] [--cols C] [--rows R] [--runs N]");
const store = new SqliteConversationStore({ path, readonly: true });
const summary = store.getSummary(convId);
const page = store.loadDisplayPage(convId, flag("--turns", 100));
if (!summary || !page) throw new Error("Conversation not found");
// The real keys save sticky preferences. Never queue a write from the benchmark.
spyOn(configFile, "updateConfigInBackground").mockImplementation(() => {});
const realWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = (() => true) as typeof process.stdout.write;

const fresh = () => {
  const state = createInitialState();
  state.cols = flag("--cols", 200);
  state.rows = flag("--rows", 50);
  state.convId = convId;
  state.historyStartIndex = page.startIndex;
  state.historyStartUserIndex = page.startUserIndex;
  state.historyHasOlder = page.hasOlder;
  state.historyTotalEntries = page.totalEntries;
  state.sidebar.conversations = [{ ...summary, ownerChat: true, streaming: false, unread: false }];
  state.showAllMessages = state.showTurnWork = state.showToolOutput = false;
  pushDisplayEntries(state, JSON.parse(JSON.stringify([...page.pinnedEntries, ...page.entries])));
  render(state);
  return state;
};
function finishLayout(state: RenderState) {
  while (advanceDeferredHistoryRender(state)) render(state);
  return state.historyLines.length;
}

const keys = {
  ctrlO: "ctrl-o", ctrlOScrolled: "ctrl-o", ctrlI: "ctrl-i", ctrlIScrolled: "ctrl-i", ctrlShiftI: "ctrl-shift-i", fold: "ctrl-o",
} as const;
type Scenario = keyof typeof keys;
const results: Record<Scenario, number[]> = { ctrlO: [], ctrlOScrolled: [], ctrlI: [], ctrlIScrolled: [], ctrlShiftI: [], fold: [] };
const daemon = { loadDisplayBlocks() { throw new Error("Expected fully loaded work"); }, loadToolOutputs() {} };
function frame(state: RenderState) {
  render(state);
  requestVisibleToolOutputs(state, daemon);
  requestVisibleFoldedCalls(state, daemon);
  requestElidedBlocksIfNeeded(state, daemon);
}
const time = (name: Scenario, state: RenderState) => {
  const start = performance.now();
  const result = handleFocusedKey({ type: keys[name] }, state);
  let readMs = 0;
  if (result.type === "load_tool_outputs") {
    requestToolOutputs(state, daemon, result.toolCallIds);
    const read = performance.now();
    const outputs = store.loadToolOutputs(convId, result.toolCallIds);
    readMs = performance.now() - read;
    if (!outputs) throw new Error("Conversation not found");
    handleToolOutputsLoaded(state, { type: "tool_outputs_loaded", convId, outputs });
  }
  // A scrolled key can return with a pending switch. main.ts advances the
  // first slice after the waiting frame and the rest on subsequent ticks.
  if (state.preparingLayout) frame(state);
  while (state.preparingLayout) requestElidedBlocksIfNeeded(state, daemon);
  frame(state);
  const ms = performance.now() - start - readMs;
  const view = state.showToolOutput ? "ctrlShiftI" : state.showTurnWork ? "ctrlI"
    : state.showAllMessages ? "ctrlO" : chatViewActive(state) ? "fold" : "unknown";
  if (view !== name.replace("Scrolled", "")) throw new Error(`${name} failed to switch views`);
  results[name].push(ms);
};

let chatLines = 0, allMessagesLines = 0, unfoldedLines = 0;
for (let run = 0; run < flag("--runs", 5); run++) {
  let state = fresh();
  time("ctrlO", state);
  allMessagesLines = finishLayout(state);
  state = fresh();
  time("ctrlI", state);
  unfoldedLines = finishLayout(state);
  time("fold", state);
  time("ctrlShiftI", fresh());
  for (const scenario of ["ctrlOScrolled", "ctrlIScrolled"] as const) {
    state = fresh();
    chatLines = finishLayout(state);
    scrollBy(state, 200);
    if (!state.scrollOffset) continue;
    render(state);
    time(scenario, state);
  }
}
store.close();
const stat = (values: number[]) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return { p50: +sorted[Math.floor(sorted.length / 2)]!.toFixed(1), max: +sorted.at(-1)!.toFixed(1) };
};
realWrite(JSON.stringify({ convId, entries: page.entries.length, chatLines, allMessagesLines, unfoldedLines,
  ...Object.fromEntries(Object.entries(results).map(([name, values]) => [name, stat(values)])) }) + "\n");
