// Scroll to each loaded edge in owner Chat. Time TUI work only, with folded,
// viewport-sized pages from an explicit read-only database. spinnerFrameMs
// is null if the loading row was hidden. Never print transcript text.
//
//   EXOCORTEX_CONFIG_DIR=$(mktemp -d) bun scripts/dev/bench-tui-history-paging.ts DATABASE CONV_ID [--pages N]
import { SqliteConversationStore } from "../../daemon/src/sqlite-conversation-store";
import { HISTORY_PAGE_BYTE_BUDGET } from "../../daemon/src/history-pagination";
import { scrollToTop, getViewStart } from "../../tui/src/chat";
import { advanceDeferredHistoryRender } from "../../tui/src/historylayout";
import { chatViewActive, createInitialState } from "../../tui/src/state";
import { render } from "../../tui/src/render";
import { handleEvent } from "../../tui/src/events";
import {
  beginOlderHistoryLoad, MAX_HISTORY_REQUEST_TURNS, olderHistoryDue, olderHistoryPageTurns, openingViewport,
} from "../../tui/src/historypagination";

const args = process.argv.slice(2);
const [path, convId] = args;
if (!path || !convId) throw new Error("Usage: bun scripts/dev/bench-tui-history-paging.ts DATABASE CONV_ID [--pages N]");
const maxPages = args.includes("--pages") ? Number(args[args.indexOf("--pages") + 1]) : Infinity;
const store = new SqliteConversationStore({ path, readonly: true });
const realWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = (() => true) as typeof process.stdout.write;
const out = (line: object) => realWrite(JSON.stringify(line) + "\n");
const daemon = new Proxy({}, { get: () => () => undefined }) as never;

const state = createInitialState();
state.cols = 180;
state.rows = 50;
state.sidebar.open = false;
const summary = store.getSummary(convId);
if (!summary) throw new Error("Conversation not found");
state.sidebar.conversations = [{ ...summary, ownerChat: true, streaming: false, unread: false }];
state.showAllMessages = state.showTurnWork = state.showToolOutput = false;
const windowOptions = () => ({
  viewport: openingViewport(state), byteBudget: HISTORY_PAGE_BYTE_BUDGET, elideFoldedWork: true, chatRanges: true,
});
const first = store.loadDisplayPage(convId, MAX_HISTORY_REQUEST_TURNS, undefined, windowOptions())!;
handleEvent({
  type: "conversation_loaded", convId, provider: first.provider, model: first.model, effort: first.effort,
  fastMode: first.fastMode, entries: [...first.pinnedEntries, ...first.entries], historyStartIndex: first.startIndex,
  historyStartBlockIndex: first.startBlockIndex, historyStartUserIndex: first.startUserIndex,
  historyTotalEntries: first.totalEntries, hasOlderHistory: first.hasOlder,
  contextTokens: first.contextTokens, toolOutputsIncluded: false,
}, state, daemon);
state.conversationScroll.pendingRestore = null;
render(state);
if (!chatViewActive(state)) throw new Error("Expected owner Chat");

for (let page = 1; page <= maxPages && state.historyHasOlder; page++) {
  // Each prepend holds the old viewport. Scroll again before requesting more.
  while (advanceDeferredHistoryRender(state)) render(state);
  scrollToTop(state);
  render(state);
  const viewStart = getViewStart(state);
  if (!olderHistoryDue(state)) throw new Error("Older history not due at loaded edge");
  const request = beginOlderHistoryLoad(state, olderHistoryPageTurns(state));
  if (!request) throw new Error("Could not begin older page");
  const reqId = `page-${page}`;
  state.historyLoadingRequestId = reqId;
  let t = performance.now();
  render(state);
  const loadingMs = performance.now() - t;
  const spinner = state.layout.historyViewportRows.some(row => row && state.historyLineAnchors[row.lineIndex]?.segment === "history_loading");
  const older = store.loadDisplayPage(convId, request.turns, request.beforeEntryIndex, {
    ...windowOptions(), beforeBlockIndex: request.beforeBlockIndex,
  })!;
  t = performance.now();
  handleEvent({
    type: "conversation_history_loaded", reqId, convId, entries: older.entries,
    historyStartIndex: older.startIndex, historyStartUserIndex: older.startUserIndex,
    historyStartBlockIndex: older.startBlockIndex, historyEndIndex: older.endIndex, historyEndBlockIndex: older.endBlockIndex,
    historyTotalEntries: older.totalEntries, hasOlderHistory: older.hasOlder, requestSource: "viewport",
  }, state, daemon);
  const applyMs = performance.now() - t;
  if (state.historyLoadingOlder || state.historyStartIndex > request.beforeEntryIndex ||
      (state.historyStartIndex === request.beforeEntryIndex && state.historyStartBlockIndex >= request.beforeBlockIndex)) {
    throw new Error("History reply did not advance the cursor");
  }
  t = performance.now();
  render(state);
  const renderMs = performance.now() - t;
  if (page % 10 === 1 || page === maxPages || !state.historyHasOlder) {
    out({ page, viewStart, messages: state.messages.length, rows: state.layout.totalLines,
      spinnerFrameMs: spinner ? +loadingMs.toFixed(1) : null, applyMs: +applyMs.toFixed(1), renderMs: +renderMs.toFixed(1) });
  }
}
store.close();
