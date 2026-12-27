import { describe, expect, test } from "bun:test";
import { createInitialState, type RenderState } from "./state";
import {
  beginOlderHistoryLoad,
  copyBackfillTurns,
  INITIAL_BUFFER_ADDITIONAL_TURNS,
  MAX_HISTORY_REQUEST_TURNS,
  olderHistoryDue,
  olderHistoryDueAfterLayout,
  openingHistoryTurns,
  openingViewport,
  shouldLoadOlderHistory,
} from "./historypagination";
import { applyConversationUnwound, applyOptimisticEditMessageUnwind } from "./editmessage";
import { handleEvent, type DaemonActions } from "./events";
import { inlineImageCellSize, inlineImagesActive } from "./inlineimages";
import { render } from "./render";
import { buildMessageLines } from "./conversation";
import type { DisplayEntry, Event } from "./protocol";

const daemon: DaemonActions = {
  subscribe() {},
  unsubscribe() {},
  sendMessage() {},
  setSystemInstructions() {},
  loadToolOutputs() {},
};

/** Render without writing to the test runner's terminal; returns whether a frame was presented. */
function renderQuietly(state: RenderState): boolean {
  const write = process.stdout.write;
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    return render(state);
  } finally {
    process.stdout.write = write;
  }
}

/** The shortest ordinary turns: a one-line prompt and a one-line reply. */
function shortTurns(count: number, withMetadata: boolean): DisplayEntry[] {
  return Array.from({ length: count }, (_, index): DisplayEntry[] => [
    { type: "user", text: `q${index}` },
    {
      type: "ai",
      blocks: [{ type: "text", text: `a${index}` }],
      metadata: withMetadata ? { startedAt: 1, endedAt: 2, model: "gpt-5.5", tokens: 3 } : null,
    },
  ]).flat();
}

/** Agent turns as Claude Code produces them: thinking, a run of tool calls, a short answer. */
function toolHeavyTurns(count: number): DisplayEntry[] {
  return Array.from({ length: count }, (_, index): DisplayEntry[] => [
    { type: "user", text: `q${index}` },
    {
      type: "ai",
      blocks: [
        { type: "thinking", text: `Checking ${index}.` },
        ...Array.from({ length: 6 }, (_, call) => [
          { type: "tool_call" as const, toolCallId: `c${index}-${call}`, toolName: "Bash", input: { command: "x".repeat(2000) }, summary: `ls src/${call}` },
          { type: "tool_result" as const, toolCallId: `c${index}-${call}`, toolName: "Bash", output: "", isError: false },
        ]).flat(),
        { type: "text", text: `Done ${index}.` },
      ],
      metadata: { startedAt: 1, endedAt: 2, model: "claude-opus-5-5", tokens: 3 },
    },
  ]).flat();
}

function openedWindow(rows: number, entries: DisplayEntry[], hasOlderHistory = true): RenderState {
  const state = createInitialState();
  state.convId = "conv-1";
  state.rows = rows;
  state.cols = 200;
  const event: Extract<Event, { type: "conversation_loaded" }> = {
    type: "conversation_loaded",
    convId: "conv-1",
    provider: "openai",
    model: "gpt-5.5",
    effort: "high",
    fastMode: false,
    entries,
    historyStartIndex: hasOlderHistory ? 400 : 0,
    historyStartUserIndex: hasOlderHistory ? 200 : 0,
    historyTotalEntries: 400 + entries.length,
    hasOlderHistory,
    contextTokens: 100,
    toolOutputsIncluded: false,
  };
  handleEvent(event, state, daemon);
  return state;
}

describe("conversation history pagination", () => {
  test("starts one request at the current absolute cursor", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.historyStartIndex = 40;
    state.historyHasOlder = true;

    expect(beginOlderHistoryLoad(state, 10)).toEqual({
      convId: "conv-1",
      beforeEntryIndex: 40,
      beforeBlockIndex: 0,
      turns: 10,
    });
    expect(state.historyLoadingOlder).toBe(true);
    expect(beginOlderHistoryLoad(state, 10)).toBeNull();
  });

  test("continues from a block cursor inside the first loaded entry", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.historyStartIndex = 0;
    state.historyStartBlockIndex = 12;
    state.historyHasOlder = true;

    expect(beginOlderHistoryLoad(state, 15)).toEqual({
      convId: "conv-1",
      beforeEntryIndex: 0,
      beforeBlockIndex: 12,
      turns: 15,
    });
  });

  for (const target of [195, 200, 201]) {
    test(`unwind to prompt ${target} refills a shortened window without another key`, () => {
      const state = openedWindow(40, shortTurns(30, false));
      renderQuietly(state);
      expect(olderHistoryDue(state)).toBe(false);
      if (target === 200) expect(applyOptimisticEditMessageUnwind(state, target)).toBe(true);
      applyConversationUnwound(state, {
        type: "conversation_unwound", status: "applied", operationId: "cut", convId: "conv-1",
        userMessageIndex: target, historyTotalEntries: target * 2, contextTokens: 0, summary: {} as never,
      });
      renderQuietly(state);
      expect(state.messages.length).toBe(Math.max(0, target - 200) * 2);
      expect(olderHistoryDueAfterLayout(state)).toBe(true);
      expect(beginOlderHistoryLoad(state, 15)?.beforeEntryIndex).toBe(Math.min(400, target * 2));
    });
  }

  test("keeps paging through folded tools and compaction markers outside owner chat", () => {
    const state = openedWindow(40, [{
      type: "system", text: "Context compacted",
      metadata: { startedAt: 1, endedAt: 2, model: "m", tokens: 0, kind: "context_compaction_finished" },
    }]);
    state.showAllMessages = true;
    renderQuietly(state);
    expect(state.layout.totalLines).toBe(0);
    expect(olderHistoryDue(state)).toBe(true);
    expect(beginOlderHistoryLoad(state, 15)?.beforeEntryIndex).toBe(400);
    state.historyLoadingRequestId = "older";
    handleEvent({
      type: "conversation_history_loaded", reqId: "older", convId: "conv-1",
      entries: [{
        type: "ai", metadata: null, blocks: [
          { type: "tool_call", toolCallId: "c", toolName: "Bash", input: {}, summary: "", elided: { entry: 399, block: 0 } },
          { type: "tool_result", toolCallId: "c", toolName: "Bash", output: "", isError: false },
        ],
      }],
      historyStartIndex: 399, historyStartUserIndex: 200, historyEndIndex: 400,
      historyTotalEntries: 401, hasOlderHistory: true,
    }, state, daemon);
    renderQuietly(state);
    expect(state.layout.totalLines).toBe(0);
    expect(olderHistoryDue(state)).toBe(true);
    expect(state.historyFillAwaitsLayout).toBe(false);
    expect(beginOlderHistoryLoad(state, 15)?.beforeEntryIndex).toBe(399);
  });

  test("requests on demand when scrolling within four viewports of the top", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.historyStartIndex = 20;
    state.historyHasOlder = true;
    state.layout = { ...state.layout, totalLines: 200, messageAreaHeight: 20 };

    state.scrollOffset = 99; // viewStart = 81
    expect(shouldLoadOlderHistory(state)).toBe(false);
    state.scrollOffset = 100; // viewStart = 80
    expect(shouldLoadOlderHistory(state)).toBe(true);
  });

  test("scrolling over SSH requests enough Chat rows to stay ahead of the next round trip", () => {
    const state = openedWindow(45, shortTurns(10, true));
    state.showTurnWork = state.showToolOutput = state.showAllMessages = false;
    state.sidebar.conversations = [{
      id: state.convId!, provider: state.provider, model: state.model, effort: state.effort, fastMode: state.fastMode,
      createdAt: 1, updatedAt: 2, messageCount: 500, title: "Chat", marked: false, pinned: false,
      streaming: false, unread: false, sortOrder: 0, ownerChat: true,
    }];
    state.layout.messageAreaHeight = 36;
    state.layout.totalLines = 78;
    const request = () => {
      state.historyLoadingOlder = false;
      return beginOlderHistoryLoad(state, 15);
    };
    state.sshRemote = { alias: "remote", connected: true };
    expect(request()).not.toHaveProperty("viewport");
    state.scrollOffset = 3;
    expect(request()).toMatchObject({ turns: 40, viewport: { rows: 72, chat: true, folded: true } });
    expect(openingViewport(state).rows).toBe(36);
    state.showTurnWork = true;
    expect(request()).not.toHaveProperty("viewport");
    state.showTurnWork = false;
    state.sshRemote = null;
    expect(request()).not.toHaveProperty("viewport");
  });

  test("sizes the opening request to the terminal height within the daemon's limit", () => {
    expect(openingHistoryTurns(24)).toBe(10);
    expect(openingHistoryTurns(51)).toBe(15);
    expect(openingHistoryTurns(86)).toBe(25);
    expect(openingHistoryTurns(150)).toBe(40);
    // Older daemons reject more than 100 turns; never ask for fewer than 5.
    expect(openingHistoryTurns(2_000)).toBe(MAX_HISTORY_REQUEST_TURNS);
    expect(openingHistoryTurns(0)).toBe(5);
    expect(openingHistoryTurns(Number.NaN)).toBe(10);
    // Coarse buckets keep the SSH history-cache key stable across small resizes.
    expect(openingHistoryTurns(77)).toBe(openingHistoryTurns(80));
  });

  for (const rows of [40, 86, 150]) {
    for (const withMetadata of [true, false]) {
      test(`one opening response of the shortest turns fills a ${rows}-row screen${withMetadata ? "" : " (no metadata)"}`, () => {
        const state = openedWindow(rows, shortTurns(openingHistoryTurns(rows), withMetadata));

        // The first paint is presented immediately and is already full: later
        // pages only extend scrollback above the viewport.
        expect(renderQuietly(state)).toBe(true);
        expect(state.layout.totalLines).toBeGreaterThanOrEqual(state.layout.messageAreaHeight);
      });
    }
  }

  test("reports the history viewport for the opening request", () => {
    const state = createInitialState();
    state.rows = 62;
    state.cols = 200;
    // Before the first layout: the terminal less the rows around history.
    // An owner chat shows as the chat: the daemon (which knows which ones are) sizes its window by what that shows.
    const images = inlineImagesActive() ? { imageCell: inlineImageCellSize() } : {};
    expect(openingViewport(state)).toEqual({ rows: 56, cols: 200, folded: true, chat: true, ...images });
    renderQuietly(state);
    expect(openingViewport(state)).toEqual({ rows: state.layout.messageAreaHeight, cols: state.layout.chatWidth, folded: true, chat: true, ...images });
    // Ctrl+O shows every message.
    state.showAllMessages = true;
    expect(openingViewport(state)).toEqual({ rows: state.layout.messageAreaHeight, cols: state.layout.chatWidth, folded: true });
    state.layout.messageAreaHeight = 0;
    state.layout.chatWidth = 0;
    state.rows = 3;
    state.cols = 9_000;
    // Clamped to what the daemon accepts.
    state.showTurnWork = true;
    expect(openingViewport(state)).toEqual({ rows: 1, cols: 4000 });
  });

  for (const rows of [40, 86]) {
    for (const folded of [false, true]) {
      test(`a viewport-sized window of tool-heavy turns fills a ${rows}-row screen on its first paint${folded ? " (folded)" : ""}`, () => {
        const probe = createInitialState();
        probe.rows = rows;
        probe.cols = 200;
        probe.showTurnWork = !folded;
        renderQuietly(probe);
        const viewport = openingViewport(probe);
        expect(viewport.folded === true).toBe(folded);
        // The daemon estimates each of these turns at 12 rows (prompt and the gap
        // below it 2; thinking 1, six collapsed calls, answer 1, metadata and gap
        // 2), or 5 folded (the calls and thinking fold into one summary row it
        // does not count), and sends turns until they cover two viewports.
        const turns = Math.ceil((2 * viewport.rows) / (folded ? 5 : 12));
        const state = openedWindow(rows, toolHeavyTurns(turns));
        state.showTurnWork = !folded;

        expect(renderQuietly(state)).toBe(true);
        expect(state.layout.totalLines).toBeGreaterThanOrEqual(state.layout.messageAreaHeight);
        // The estimate never exceeds what the TUI renders, so the screen above is buffered too.
        expect(buildMessageLines(state, viewport.cols).lines.length).toBeGreaterThanOrEqual(2 * viewport.rows);
      });
    }
  }

  test("paints a short opening window immediately and continues paging", () => {
    const state = openedWindow(86, shortTurns(2, true));
    expect(renderQuietly(state)).toBe(true);
    expect(state.layout.totalLines).toBeLessThan(state.layout.messageAreaHeight);
    expect(shouldLoadOlderHistory(state)).toBe(true);

    state.historyLoadingOlder = true;
    state.historyLoadingRequestId = "history-1";
    handleEvent({
      type: "conversation_history_loaded",
      reqId: "history-1",
      convId: "conv-1",
      requestSource: "initial-backfill",
      entries: shortTurns(40, true),
      historyStartIndex: 320,
      historyStartUserIndex: 160,
      historyEndIndex: 400,
      historyTotalEntries: 404,
      hasOlderHistory: true,
    }, state, daemon);

    expect(renderQuietly(state)).toBe(true);
    expect(state.layout.totalLines).toBeGreaterThanOrEqual(state.layout.messageAreaHeight);
  });

  test("never holds a conversation whose whole history is on screen", () => {
    const state = openedWindow(86, shortTurns(2, true), false);

    expect(renderQuietly(state)).toBe(true);
  });

});

test("reopening a chat asks for the pages its kept copy has, unless the copy is replaced anyway", () => {
  const state = createInitialState();
  const one = {}, both = { backfill: {} };
  expect(copyBackfillTurns(state, "c", one, true)).toBe(0);
  expect(copyBackfillTurns(state, "c", both, true)).toBe(INITIAL_BUFFER_ADDITIONAL_TURNS);
  expect(copyBackfillTurns(state, "c", both, false)).toBeUndefined();
  expect(copyBackfillTurns(state, "c", null, true)).toBeUndefined();
  state.conversationScroll.positions.set("c", 1);
  expect(copyBackfillTurns(state, "c", one, true)).toBe(0);
  state.conversationScroll.positions.set("c", 0.4);
  expect(copyBackfillTurns(state, "c", one, true)).toBeUndefined();
});
