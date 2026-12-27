import { describe, expect, test } from "bun:test";
import { buildMessageLines } from "./conversation";
import { handleEvent, type DaemonActions } from "./events";
import { closeSearchBar, openSearchBar } from "./search";
import { handleMouseEvent } from "./mouse";
import { advanceDeferredHistoryRender, layoutHistory } from "./historylayout";
import { handleFocusedKey } from "./focus";
import { applyHistoryAction, stripAnsi } from "./historycursor";
import { beginOlderHistoryLoad, MAX_HISTORY_REQUEST_TURNS, olderHistoryPageTurns, shouldLoadOlderHistory } from "./historypagination";
import { createInitialState, type RenderState } from "./state";
import type { Event } from "./protocol";
import { createMessageMetadata } from "./messages";

const daemon: DaemonActions = {
  subscribe() {}, unsubscribe() {}, sendMessage() {}, setSystemInstructions() {}, loadToolOutputs() {},
};
type Page = Extract<Event, { type: "conversation_history_loaded" }>;
const automatedMetadata = {
  ...createMessageMetadata(1, "gpt-5.6-sol"),
  automation: { kind: "chrono_wake" as const, sourceId: "test" },
};

function renderHistory(state: RenderState) {
  const rendered = buildMessageLines(state, 80);
  state.historyLines = rendered.lines;
  state.historyWrapContinuation = rendered.wrapContinuation;
  state.historyWrapJoiners = rendered.wrapJoiners;
  state.historyCopyLines = rendered.copyLines;
  state.historyMessageBounds = rendered.messageBounds;
  state.historyLineAnchors = rendered.lineAnchors;
  state.layout.totalLines = rendered.lines.length;
}

function setup() {
  const state = createInitialState();
  state.convId = "history-test";
  state.cols = 80;
  state.sidebar.open = false;
  state.panelFocus = "chat";
  state.chatFocus = "history";
  state.vim.mode = "normal";
  state.layout.messageAreaHeight = 10;
  state.historyStartIndex = 60;
  state.historyHasOlder = true;
  state.messages = [
    { role: "user", text: "new prompt", metadata: null },
    { role: "assistant", blocks: [{ type: "text", text: Array(100).fill("long reply").join("\n") }], metadata: null },
  ];
  renderHistory(state);
  state.historyCursor = { row: state.historyMessageBounds[0].contentStart, col: 0 };
  return state;
}

function page(state: RenderState, entries: Page["entries"], start: number, hasOlder = true) {
  expect(beginOlderHistoryLoad(state, 15)).not.toBeNull();
  state.historyLoadingRequestId = "page";
  handleEvent({
    type: "conversation_history_loaded", convId: state.convId!, reqId: "page",
    entries, historyStartIndex: start, historyEndIndex: state.historyStartIndex,
    historyStartUserIndex: 0, historyTotalEntries: 62, hasOlderHistory: hasOlder,
  }, state, daemon);
}

function cursorText(state: RenderState) {
  return stripAnsi(state.historyLines[state.historyCursor.row]).trim();
}

describe("navigation beyond loaded history", () => {
  test.each(["ctrl-n", "k", "click"])("%s keeps its row when older loaded turns finish drawing", key => {
    const state = setup();
    state.chatFocus = "prompt";
    state.messages = [];
    for (let i = 0; i < 30; i++) {
      state.messages.push({ role: "user", text: "prompt " + i, metadata: null },
        { role: "assistant", blocks: [{ type: "text", text: "reply " + i }], metadata: null });
    }
    const layout = () => layoutHistory(state, state.cols, state.layout.messageAreaHeight);
    state.layout.totalLines = layout().lines.length;
    expect(state.deferredHistoryRender?.complete).toBe(false);
    if (key === "click") {
      state.layout.sepAbove = 13;
      state.layout.historyViewportRows[5] = { lineIndex: state.historyLines.length - 5, startCol: 0, displayPrefixWidth: 0 };
      handleMouseEvent({ type: "mouse", action: "press", button: 0, row: 8, col: 4, shift: false, meta: false, ctrl: false }, state);
    } else {
      handleFocusedKey(key === "k" ? { type: "char", char: key } : { type: "ctrl-n" }, state);
    }
    expect<RenderState["chatFocus"]>(state.chatFocus).toBe("history");
    while (advanceDeferredHistoryRender(state)) layout();
    expect(state.historyCursor.row).toBe(state.historyLines.length - (key === "click" ? 5 : 1));
    if (key === "click") expect(state.historyVisualAnchor).toEqual(state.historyCursor);
  });

  test.each(["/", "?", "{", "n"])("%s from the prompt before the second frame searches the loaded window and keeps its rows", key => {
    const state = setup();
    state.chatFocus = "prompt";
    const showWork = key === "?" || key === "n";
    state.showTurnWork = showWork;
    if (key === "n") {
      openSearchBar(state, "forward");
      state.search!.query = "needle";
      closeSearchBar(state, false);
    }
    state.messages.unshift({ role: "user", text: "older needle", metadata: null });
    const layout = () => layoutHistory(state, state.cols, state.layout.messageAreaHeight);
    state.layout.totalLines = layout().lines.length;
    expect(state.deferredHistoryRender?.complete).toBe(false);
    expect(state.historyLines.join(" ")).not.toContain("needle");
    handleFocusedKey({ type: "char", char: key }, state);
    if (key === "{") handleFocusedKey({ type: "char", char: key }, state);
    else if (key !== "n") {
      handleFocusedKey({ type: "paste", text: "needle" }, state);
      handleFocusedKey({ type: "enter" }, state);
    }
    expect(state.showTurnWork).toBe(showWork);
    expect(cursorText(state)).toBe("older needle");
    layout();
    expect(cursorText(state)).toBe("older needle");
  });

  test("prompt shortcut materializes a deferred suffix and focuses its target", () => {
    const state = setup();
    const full = buildMessageLines(state, 80);
    const suffixStart = full.messageBounds[1].contentStart + 20;
    state.historyLines = full.lines.slice(suffixStart);
    state.historyLineAnchors = full.lineAnchors.slice(suffixStart);
    state.historyMessageBounds = [];
    state.layout.totalLines = state.historyLines.length;
    state.deferredHistoryRender = {
      convId: state.convId!, width: 80, startMessageIndex: 1, generation: 1, complete: false,
    };
    state.chatFocus = "prompt";
    handleFocusedKey({ type: "char", char: "{" }, state);
    // The handler mutates focus; TypeScript cannot see through that call and
    // otherwise retains the preceding assignment's "prompt" narrowing.
    expect<RenderState["chatFocus"]>(state.chatFocus).toBe("history");
    expect(cursorText(state)).toBe("new prompt");
    expect(state.pendingHistoryNavigation).toBeNull();
    expect(state.deferredHistoryRender?.complete).toBe(true);
  });

  test("{ requests history far from the viewport boundary and lands on the older prompt", () => {
    const state = setup();
    state.messages[0] = { role: "user", text: "automated", metadata: automatedMetadata };
    renderHistory(state);
    state.historyCursor = { row: state.historyLines.length - 1, col: 0 };
    expect(shouldLoadOlderHistory(state)).toBe(false);
    applyHistoryAction("history_prev_message", state);
    expect(shouldLoadOlderHistory(state)).toBe(true);
    page(state, [{ type: "user", text: "older human prompt" }], 59);
    expect(cursorText(state)).toBe("older human prompt");
    expect(state.pendingHistoryNavigation).toBeNull();
    expect(state.scrollOffset).toBeGreaterThan(0);
  });

  test("skips entire automated pages and resumes after an already in-flight load", () => {
    const state = setup();
    beginOlderHistoryLoad(state, 15);
    state.historyLoadingRequestId = "page";
    applyHistoryAction("history_prev_message", state);
    expect(state.pendingHistoryNavigation).toBe("history_prev_message");
    handleEvent({
      type: "conversation_history_loaded", convId: state.convId!, reqId: "page",
      entries: [{ type: "user", text: "robot", metadata: automatedMetadata }],
      historyStartIndex: 59, historyEndIndex: 60, historyStartUserIndex: 0,
      historyTotalEntries: 62, hasOlderHistory: true,
    }, state, daemon);
    expect(state.pendingHistoryNavigation).toBe("history_prev_message");
    expect(cursorText(state)).toBe("new prompt");
    page(state, [{ type: "user", text: "human" }], 58);
    expect(cursorText(state)).toBe("human");
  });

  test("[ skips tool-only pages and lands on final assistant text", () => {
    const state = setup();
    applyHistoryAction("history_prev_ai_message", state);
    page(state, [{ type: "ai", blocks: [{ type: "thinking", text: "not a response" }], metadata: null }], 59);
    expect(state.pendingHistoryNavigation).toBe("history_prev_ai_message");
    page(state, [{ type: "ai", blocks: [{ type: "text", text: "older answer" }], metadata: null }], 58);
    expect(cursorText(state)).toBe("older answer");
  });

  test("gg keeps loading until the actual beginning", () => {
    const state = setup();
    applyHistoryAction("history_gg", state);
    page(state, [{ type: "user", text: "middle" }], 30);
    expect(state.pendingHistoryNavigation).toBe("history_gg");
    page(state, [{ type: "user", text: "first" }], 0, false);
    expect(state.historyCursor.row).toBe(0);
    expect(state.pendingHistoryNavigation).toBeNull();
  });

  test("gg asks for a bounded run of prompts across screens, including a split entry", () => {
    const state = setup();
    state.showAllMessages = state.showTurnWork = state.showToolOutput = false;
    state.sidebar.conversations = [{
      id: state.convId!, provider: state.provider, model: state.model, effort: state.effort, fastMode: state.fastMode,
      createdAt: 1, updatedAt: 2, messageCount: 1, title: "Chat", marked: false, pinned: false, streaming: false,
      unread: false, sortOrder: 0, ownerChat: true,
    }];
    state.historyStartIndex = 600;
    state.historyStartUserIndex = 220;
    state.historyStartBlockIndex = 3;
    const nextPage = () => beginOlderHistoryLoad(state, olderHistoryPageTurns(state));
    applyHistoryAction("history_gg", state);
    expect(nextPage()).toMatchObject({
      beforeEntryIndex: 600, beforeBlockIndex: 3, turns: MAX_HISTORY_REQUEST_TURNS, throughUserIndex: 220 - MAX_HISTORY_REQUEST_TURNS,
    });
    expect(nextPage()).toBeNull();
    state.historyLoadingOlder = false;
    state.historyStartIndex = 52;
    state.historyStartUserIndex = 20;
    state.historyStartBlockIndex = 0;
    expect(nextPage()).toMatchObject({ throughUserIndex: 0 });
    state.historyLoadingOlder = false;
    state.showTurnWork = true;
    expect(nextPage()).not.toHaveProperty("throughUserIndex");
    state.showTurnWork = false;
    state.historyLoadingOlder = false;
    handleFocusedKey({ type: "char", char: "l" }, state);
    expect(nextPage()).not.toHaveProperty("throughUserIndex");
  });

  test("exhausted history and non-progressing pages stop the jump", () => {
    for (const noProgress of [false, true]) {
      const state = setup();
      applyHistoryAction("history_prev_ai_message", state);
      page(state, [], noProgress ? 60 : 0, noProgress);
      expect(state.pendingHistoryNavigation).toBeNull();
    }
  });

  test("new input and request errors cancel pending jumps", () => {
    const state = setup();
    applyHistoryAction("history_prev_message", state);
    handleFocusedKey({ type: "char", char: "l" }, state);
    expect(state.pendingHistoryNavigation).toBeNull();
    applyHistoryAction("history_prev_message", state);
    beginOlderHistoryLoad(state, 15);
    state.historyLoadingRequestId = "page";
    handleEvent({ type: "error", convId: state.convId!, reqId: "page", message: "failed" }, state, daemon);
    expect(state.pendingHistoryNavigation).toBeNull();
    expect(state.historyLoadingOlder).toBe(false);
  });

  test("a page cannot steal focus after leaving history", () => {
    const state = setup();
    applyHistoryAction("history_prev_message", state);
    state.chatFocus = "prompt";
    page(state, [{ type: "user", text: "older prompt" }], 59);
    expect(state.chatFocus).toBe("prompt");
    expect(state.pendingHistoryNavigation).toBeNull();
    expect(cursorText(state)).toBe("new prompt");
  });

  test("visual selection stays anchored to the old message across a jump", () => {
    const state = setup();
    state.vim.mode = "visual";
    state.historyVisualAnchor = { ...state.historyCursor };
    applyHistoryAction("history_prev_message", state);
    page(state, [{ type: "user", text: "older prompt" }], 59);
    expect(cursorText(state)).toBe("older prompt");
    expect(stripAnsi(state.historyLines[state.historyVisualAnchor.row]).trim()).toBe("new prompt");
  });
});
