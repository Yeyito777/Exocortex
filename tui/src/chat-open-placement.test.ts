import { formatDividerDate } from "./metadata";
import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import * as conversation from "./conversation";
import { advanceDeferredHistoryRender, invalidateHistoryRenderCache, layoutHistory } from "./historylayout";
import { render } from "./render";
import { recallWaitingMessage, showLoginRequired, waitForSignIn } from "./pendingauth";
import { beginOlderHistoryLoad, olderHistoryDue, olderHistoryDueAfterLayout } from "./historypagination";
import { scrollBy, scrollToTop } from "./chat";
import { applyHistoryAction } from "./historycursor";
import { closeSearchBar, openSearchBar } from "./search";
import { createInitialState, type RenderState } from "./state";
import { createPendingAI, type Message, type MessageMetadata } from "./messages";
import { handleEvent, type DaemonActions } from "./events";
import type { DisplayEntry, Event } from "./protocol";

const daemon: DaemonActions = { subscribe() {}, unsubscribe() {}, sendMessage() {}, setSystemInstructions() {}, loadToolOutputs() {} };

// Opening a chat whose newest window is short (most of its history is quiet
// work, folded away) and filling it with older pages must not move what is on
// screen: like a messaging app, the newest message sits above the prompt from
// the first frame and older ones come in above it.

const meta = (startedAt: number, extra: Partial<MessageMetadata> = {}): MessageMetadata =>
  ({ startedAt, endedAt: startedAt + 2_000, model: "gpt-6-astra", tokens: 10, ...extra });
const user = (text: string, startedAt = 500): Message => ({ role: "user", text, metadata: { ...meta(startedAt), tokens: 0 } });
const reply = (text: string, ownerReply?: boolean, startedAt = 1_000): Message =>
  ({ role: "assistant", blocks: [{ type: "text", text }], metadata: meta(startedAt, ownerReply === undefined ? {} : { ownerReply }) });

function renderSilently(state: RenderState): void {
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try { render(state); } finally { process.stdout.write = write as typeof process.stdout.write; }
}
const plain = (line: string | undefined) => (line ?? "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").trimEnd();
const visibleRows = (state: RenderState) => state.layout.historyViewportRows.map(row => row ? plain(state.historyLines[row.lineIndex]) : "");
const rowOf = (state: RenderState, text: string) => visibleRows(state).findIndex(row => row.includes(text));

function chat(ownerChat = true): RenderState {
  const state = createInitialState();
  state.cols = 100;
  state.rows = 30;
  state.sidebar.open = false;
  state.showTurnWork = false;
  state.showAllMessages = false;
  state.convId = "conv-open";
  state.sidebar.conversations = [{
    id: state.convId, provider: state.provider, model: state.model, effort: state.effort, fastMode: state.fastMode,
    createdAt: 1, updatedAt: 2, messageCount: 1, title: "Chat", marked: false, pinned: false, streaming: false,
    unread: false, sortOrder: 0, ...(ownerChat ? { ownerChat: true as const } : {}),
  }];
  return state;
}

const older = (): Message[] => Array.from({ length: 12 }, (_, i) => [user(`older question ${i}`), reply(`older answer ${i}`, true)]).flat();

describe("scrolling through chat pages", () => {
  test("streamed text in Chat updates just the Working row until the answer arrives", () => {
    const state = chat();
    const convId = state.convId!;
    const start = Date.now();
    state.messages = [...older(), user("new question", start)];
    state.pendingAI = createPendingAI(start, state.model);
    state.pendingAI.blocks.push({ type: "text", text: "" });
    const paint = (event?: Event) => {
      if (event) {
        invalidateHistoryRenderCache(state, event);
        handleEvent(event, state, daemon);
      }
      return layoutHistory(state, 100, 30);
    };
    setSystemTime(start);
    const build = spyOn(conversation, "buildMessageLines");
    try {
      const before = paint();
      expect(plain(before.lines.at(-1))).toContain("Working");
      build.mockClear();
      expect(paint({ type: "text_chunk", convId, text: "hidden" }).revision).toBe(before.revision);
      setSystemTime(start + 2_000);
      const tick = paint({ type: "tokens_update", convId, tokens: 42 });
      expect(tick.revision).not.toBe(before.revision);
      expect(plain(tick.lines.at(-1))).toContain("Working · 2s");
      expect(tick.lines.join("")).not.toContain("hidden");
      expect(build).not.toHaveBeenCalled();
      const done = paint({ type: "message_complete", convId, tokens: 42, endedAt: start + 2_000,
        ownerReply: true, blocks: [{ type: "text", text: "final reply" }] });
      expect(done.lines.join("")).toContain("final reply");
      expect(done.lines.join("")).not.toContain("Working");
    } finally {
      build.mockRestore();
      setSystemTime();
    }
  });

  test("a quiet stream stays hidden until an owner message waits on it", () => {
    const state = chat();
    const convId = state.convId!;
    const start = Date.now();
    state.messages = [...older(), { role: "user", text: "wake", metadata: meta(start, { automation: { kind: "chrono_wake" } }) }];
    state.pendingAI = createPendingAI(start, state.model);
    state.pendingAI.blocks.push({ type: "thinking", text: "" });
    const before = layoutHistory(state, 100, 30);
    const event: Event = { type: "thinking_chunk", convId, text: "private notes" };
    invalidateHistoryRenderCache(state, event);
    handleEvent(event, state, daemon);
    const quiet = layoutHistory(state, 100, 30);
    expect(quiet.revision).toBe(before.revision);
    expect(quiet.lines.join("")).not.toMatch(/Working|private notes/);
    state.queuedMessages.push({ convId, id: "q", text: "owner question", timing: "next-turn", createdAt: start });
    const queued = layoutHistory(state, 100, 30);
    expect(queued.lines.join("")).toContain("owner question");
    expect(queued.lines.join("")).toContain("Working");
  });

  test("recalling a wait at the top refreshes a later replay's duration", () => {
    const state = chat();
    const waiting = { role: "user" as const, text: "waiting for sign-in", metadata: meta(1_000) };
    waitForSignIn(state, waiting);
    showLoginRequired(state);
    state.messages.push(user("sent from another client", 12_000),
      { role: "system", text: "✗ Interrupted", metadata: null }, reply("replayed", true, 20_000));
    layoutHistory(state, 100, 30);

    expect(recallWaitingMessage(state, waiting)).toBe(true);
    const rows = layoutHistory(state, 100, 30).lines.map(plain);
    expect(rows.at(-1)).toContain("| 10s |");
    expect(rows).toEqual(conversation.buildMessageLines({ ...state }, 100).lines.map(plain));
  });

  test("a live chat releases cached rows for waits, work and scrolling", () => {
    const state = chat();
    state.messages = [...older(), ...older(), ...older(), user("keep going")];
    state.pendingAI = createPendingAI(Date.now(), state.model);
    state.pendingAI.blocks.push({ type: "thinking", text: "private" });
    const before = layoutHistory(state, 100, 10);
    expect(before.partial).toBe(true);
    state.scrollOffset = 20;
    expect(layoutHistory(state, 100, 10).partial).toBeUndefined();
    state.connectionWaitStartedAt = Date.now();
    expect(layoutHistory(state, 100, 10).lines.join("")).toContain("Waiting for connection");
    state.connectionWaitStartedAt = null;
    state.showTurnWork = true;
    state.pendingAI.blocks.push({ type: "text", text: "now visible" });
    expect(layoutHistory(state, 100, 10).lines.join("")).toContain("now visible");
  });

  test("background activity and resource samples keep the layout while referenced titles and parent changes refresh it", () => {
    const state = chat();
    const other = { ...state.sidebar.conversations[0]!, id: "1797300000000-000000", title: "Other" };
    state.sidebar.conversations.push(other);
    state.messages = [user("See " + other.id), reply("OK", true)];
    const before = layoutHistory(state, 100, 30);
    const after = (event: Event) => {
      invalidateHistoryRenderCache(state, event);
      handleEvent(event, state, daemon);
      return layoutHistory(state, 100, 30);
    };
    expect(after({ type: "conversation_updated", summary: { ...other, streaming: true } }).revision).toBe(before.revision);
    expect(after({ type: "machine_resources", resources: {
      sampledAt: Date.now(), cpuPercent: 15, memory: null, gpuPercent: null, vram: null,
    } }).revision).toBe(before.revision);
    const renamed = { ...other, title: "Changed" };
    const updated = after({ type: "conversation_updated", summary: renamed });
    expect(updated.lines.join("")).toContain("Changed");
    expect(after({ type: "conversation_updated", summary: { ...renamed, parentConversationId: state.convId! } })
      .revision).not.toBe(updated.revision);
  });

  test("the opening page paints a saved prompt without waiting for older history", () => {
    for (const userIndex of [38, 42]) {
      const state = chat();
      state.convId = null;
      state.conversationScroll.positions.set("conv-open", { userIndex, rowOffset: 0 });
      const entries: DisplayEntry[] = Array.from({ length: 48 }, (_, i) => ({
        type: "user", text: `prompt ${40 + i}`, metadata: meta(i * 5000),
      }));
      handleEvent({ type: "conversation_loaded", convId: "conv-open", provider: state.provider, model: state.model,
        effort: state.effort, fastMode: false, contextTokens: 0, toolOutputsIncluded: false, entries,
        historyStartIndex: 80, historyStartUserIndex: 40, historyTotalEntries: 128, hasOlderHistory: true }, state, daemon);
      expect(state.conversationScroll.pendingRestore?.waitForInitialBackfill).toBe(userIndex < 40);
      if (userIndex === 42) {
        renderSilently(state);
        expect(rowOf(state, "prompt 42")).toBe(0);
      }
    }
  });

  function openLongChat() {
    const state = chat();
    state.messages = [...older(), ...older(), ...older()];
    state.historyHasOlder = true;
    state.historyStartIndex = 80;
    renderSilently(state);
    return state;
  }

  function bufferedChat() {
    const state = openLongChat();
    for (let i = 0; i < 8 && advanceDeferredHistoryRender(state); i++) renderSilently(state);
    expect(state.deferredHistoryRender?.complete).toBe(true);
    return state;
  }

  test("scrolling before the opening layout finishes keeps the same rows as it fills in", () => {
    const state = openLongChat();
    expect(state.deferredHistoryRender?.complete).toBe(false);
    scrollBy(state, 3);
    renderSilently(state);
    const before = visibleRows(state);
    if (advanceDeferredHistoryRender(state)) renderSilently(state);
    expect(state.deferredHistoryRender?.complete).toBe(true);
    expect(state.scrollOffset).toBe(3);
    expect(visibleRows(state)).toEqual(before);
  });

  test("requests history with four screens left, then chains through quiet work", () => {
    const state = bufferedChat();
    const height = state.layout.messageAreaHeight;
    scrollBy(state, state.layout.totalLines - 5 * height - 1);
    expect(olderHistoryDue(state)).toBe(false);
    scrollBy(state, 1);
    expect(olderHistoryDue(state)).toBe(true);
    beginOlderHistoryLoad(state, 15);
    state.historyLoadingRequestId = "quiet";
    scrollBy(state, 3);
    renderSilently(state);
    expect(olderHistoryDue(state)).toBe(false);
    const before = visibleRows(state);
    handleEvent({
      type: "conversation_history_loaded", reqId: "quiet", convId: state.convId!, requestSource: "viewport",
      entries: [{ type: "ai", blocks: [{ type: "text", text: "quiet" }], metadata: meta(1, { ownerReply: false }) }],
      historyStartIndex: 79, historyEndIndex: 80, historyStartUserIndex: 40, historyTotalEntries: 152, hasOlderHistory: true,
    }, state, daemon);
    renderSilently(state);
    expect(visibleRows(state)).toEqual(before);
    expect(olderHistoryDue(state)).toBe(true);
    beginOlderHistoryLoad(state, 15);
    state.historyLoadingRequestId = "visible";
    handleEvent({
      type: "conversation_history_loaded", reqId: "visible", convId: state.convId!, requestSource: "viewport",
      entries: Array.from({ length: 8 }, (_, i) => ({ type: "user" as const, text: `earlier ${i}` })),
      historyStartIndex: 71, historyEndIndex: 79, historyStartUserIndex: 32, historyTotalEntries: 152, hasOlderHistory: true,
    }, state, daemon);
    // The prepend already laid out every row to remap the viewport.
    const remapped = state.historyLines;
    renderSilently(state);
    expect(state.historyLines === remapped).toBe(true);
    expect(visibleRows(state)).toEqual(before);
    expect(olderHistoryDue(state)).toBe(false);
  });

  test("a slow offscreen fetch leaves the viewport and cached rows alone until the edge", () => {
    const state = bufferedChat();
    scrollBy(state, state.layout.totalLines - state.layout.messageAreaHeight - 6);
    renderSilently(state);
    const before = visibleRows(state);
    const lines = state.historyLines;
    const offset = state.scrollOffset;
    beginOlderHistoryLoad(state, 15);
    state.historyLoadingStartedAt = Date.now() - 2000;
    renderSilently(state);
    expect(state.scrollOffset).toBe(offset);
    expect(visibleRows(state)).toEqual(before);
    expect(state.historyLines).toBe(lines);
    scrollToTop(state);
    renderSilently(state);
    expect(rowOf(state, "Loading...")).toBe(0);
  });

  test("paging towards gg keeps the cursor on its line until the jump, even when interrupted", () => {
    for (const showTurnWork of [false, true]) {
      const state = bufferedChat();
      state.showTurnWork = showTurnWork;
      state.panelFocus = "chat";
      state.chatFocus = "history";
      renderSilently(state);
      state.historyCursor = { row: state.historyLines.findLastIndex(line => line.includes("older answer 11")), col: 0 };
      const cursorLine = () => state.historyLines[state.historyCursor.row];
      const before = cursorLine();
      expect(before).toContain("older answer 11");
      state.pendingHistoryNavigation = "history_gg";
      beginOlderHistoryLoad(state, 100);
      state.historyLoadingRequestId = "page";
      renderSilently(state);
      expect(cursorLine()).toBe(before);
      handleEvent({
        type: "conversation_history_loaded", reqId: "page", convId: state.convId!, requestSource: "viewport",
        entries: [{ type: "user", text: "middle" }],
        historyStartIndex: 79, historyEndIndex: 80, historyStartUserIndex: 39, historyTotalEntries: 152, hasOlderHistory: true,
      }, state, daemon);
      expect(state.pendingHistoryNavigation).toBe("history_gg");
      const remapped = state.historyLines;
      beginOlderHistoryLoad(state, 100);
      renderSilently(state);
      state.pendingHistoryNavigation = null;
      renderSilently(state);
      expect(cursorLine()).toBe(before);
      expect(state.historyLines === remapped).toBe(true);
    }
  });

  test("jumping to the previous prompt at a page edge includes the adjacent grouped prompt", () => {
    const state = chat();
    state.panelFocus = "chat";
    state.chatFocus = "history";
    state.messages = [user("newest", 3_000), reply("answer", true, 3_000)];
    state.historyStartIndex = state.historyStartUserIndex = 2;
    state.historyHasOlder = true;
    renderSilently(state);
    state.historyCursor = { row: state.historyMessageBounds[0]!.contentStart, col: 0 };
    applyHistoryAction("history_prev_message", state);
    expect(state.pendingHistoryNavigation).toBe("history_prev_message");
    beginOlderHistoryLoad(state, 15);
    state.historyLoadingRequestId = "page";
    renderSilently(state);
    expect(rowOf(state, "Loading...")).toBe(0);
    handleEvent({
      type: "conversation_history_loaded", reqId: "page", convId: state.convId!, requestSource: "viewport",
      entries: [{ type: "user", text: "first", metadata: meta(1_000) }, { type: "user", text: "middle", metadata: meta(2_000) }],
      historyStartIndex: 0, historyEndIndex: 2, historyStartUserIndex: 0, historyTotalEntries: 4, hasOlderHistory: false,
    }, state, daemon);
    expect(plain(state.historyLines[state.historyCursor.row])).toContain("middle");
  });

  test("a loading row at the top keeps the visual selection and search origin on their messages", () => {
    const state = bufferedChat();
    state.panelFocus = "chat";
    state.chatFocus = "history";
    scrollToTop(state);
    renderSilently(state);
    state.historyCursor = { row: state.historyMessageBounds[0]!.contentStart, col: 0 };
    state.historyVisualAnchor = { row: state.historyMessageBounds[1]!.contentStart, col: 0 };
    const anchor = () => state.historyLines[state.historyVisualAnchor.row];
    const before = anchor();
    openSearchBar(state, "forward");
    renderSilently(state);
    scrollToTop(state);
    beginOlderHistoryLoad(state, 15);
    renderSilently(state);
    expect(rowOf(state, "Loading...")).toBe(0);
    closeSearchBar(state, true);
    expect(plain(state.historyLines[state.historyCursor.row])).toContain("older question 0");
    expect(anchor()).toBe(before);
    state.historyLoadingOlder = false;
    renderSilently(state);
    expect(plain(state.historyLines[state.historyCursor.row])).toContain("older question 0");
    expect(anchor()).toBe(before);
  });

  test("the extra gap below Loading before a notice also moves the cursor", () => {
    const state = chat();
    state.panelFocus = "chat";
    state.chatFocus = "history";
    state.historyStartIndex = 4;
    state.historyHasOlder = true;
    state.messages = [{ role: "system", text: "aborted", metadata: null }, user("again")];
    renderSilently(state);
    state.historyCursor = { row: 0, col: 0 };
    expect(plain(state.historyLines[0])).toContain("aborted");
    beginOlderHistoryLoad(state, 15);
    state.historyLoadingStartedAt = Date.now() - 1000;
    renderSilently(state);
    expect(plain(state.historyLines[state.historyCursor.row])).toContain("aborted");
  });
});

describe("opening a chat", () => {
  test.each([false, true])("lays out a page of short exchanges in one pass (streaming: %s)", streaming => {
    const state = chat();
    state.messages = older().slice(0, 16);
    if (streaming) {
      state.messages.push(user("new question"));
      state.pendingAI = createPendingAI(Date.now(), state.model);
      state.pendingAI.blocks.push({ type: "text", text: "hidden work ".repeat(2_000) });
    }
    const layout = spyOn(conversation, "buildMessageLines");
    try {
      renderSilently(state);
      expect(layout).toHaveBeenCalledTimes(1);
      expect(rowOf(state, "older answer 7")).toBeGreaterThan(0);
      if (streaming) {
        expect(rowOf(state, "Working")).toBeGreaterThan(0);
        expect(rowOf(state, "hidden work")).toBe(-1);
      }
    } finally {
      layout.mockRestore();
    }
  });

  test.each([false, true])("leaves a long answer above two screens for later (unread: %s)", unread => {
    const state = chat();
    state.historyHasOlder = true;
    state.historyStartIndex = 41;
    state.messages = [reply("older report\n".repeat(120), true)];
    // The opening page ends partway through an older turn. Doubling a
    // four-turn batch crosses the five complete turns and takes that too.
    for (let i = 0; i < 5; i++) {
      state.messages.push(user(`question ${i}`), reply(`answer ${i}\n`.repeat(5).trim(), true));
    }
    if (unread) state.conversationScroll.pendingRestore = {
      convId: state.convId!, mode: "unread-response", waitForInitialBackfill: false,
    };
    renderSilently(state);
    expect(state.historyLines.length).toBeGreaterThanOrEqual(2 * state.layout.messageAreaHeight);
    expect(state.historyLines.some(line => line.includes("older report"))).toBe(false);
    expect(state.scrollOffset).toBe(0);
    expect(olderHistoryDue(state)).toBe(false);
    expect(rowOf(state, "answer 4")).toBeGreaterThan(0);
    const before = visibleRows(state);
    expect(advanceDeferredHistoryRender(state)).toBe(true);
    renderSilently(state);
    expect(state.historyLines.some(line => line.includes("older report"))).toBe(true);
    expect(visibleRows(state)).toEqual(before);
  });

  test.each([8, 120])("an unread open lays out a needed or short leading reply in one pass (%i rows)", rows => {
    const state = chat();
    state.historyHasOlder = true;
    state.historyStartIndex = 41;
    state.messages = [reply("earlier answer\n".repeat(rows), true), ...older().slice(0, rows === 8 ? 16 : 4)];
    state.conversationScroll.pendingRestore = {
      convId: state.convId!, mode: "unread-response", waitForInitialBackfill: false,
    };
    const layout = spyOn(conversation, "buildMessageLines");
    try {
      renderSilently(state);
      expect(layout).toHaveBeenCalledTimes(1);
      expect(state.historyLines.some(line => line.includes("earlier answer"))).toBe(true);
    } finally {
      layout.mockRestore();
    }
  });

  test.each([false, true])("a quiet wake leaves a long report offscreen (prompt loaded: %s)", withPrompt => {
    const state = chat();
    state.historyHasOlder = true;
    state.historyStartIndex = 90;
    state.messages = [reply("older report\n".repeat(480), true)];
    if (withPrompt) state.messages.unshift(user("earlier question"));
    for (let i = 0; i < 4; i++) {
      const prompt = user(`q${i}`);
      if (i === 1) prompt.metadata!.automation = { kind: "chrono_hard_wake" };
      state.messages.push(prompt, i === 1
        ? reply("quiet\n".repeat(20), false)
        : reply(`a${i}\n`.repeat(13).trim(), true));
    }
    renderSilently(state);
    expect(state.historyLines.length).toBeGreaterThanOrEqual(state.layout.messageAreaHeight * 2);
    expect(state.historyLines.some(line => line.includes("older report"))).toBe(false);
    expect(rowOf(state, "a3")).toBeGreaterThan(0);
  });

  test.each([30, 120])("a first wheel tick counts the %i loaded rows above the opening suffix before prefetch", rows => {
    const state = chat();
    state.historyHasOlder = true;
    state.historyStartIndex = 41;
    state.messages = [reply("older report\n".repeat(rows), true)];
    for (let i = 0; i < 5; i++) {
      state.messages.push(user(`question ${i}`), reply(`answer ${i}\n`.repeat(5).trim(), true));
    }
    renderSilently(state);
    expect(state.deferredHistoryRender?.complete).toBe(false);
    scrollBy(state, 3);
    expect(olderHistoryDue(state)).toBe(false);
    expect(advanceDeferredHistoryRender(state)).toBe(true);
    renderSilently(state);
    expect(state.deferredHistoryRender?.complete).toBe(true);
    expect(olderHistoryDueAfterLayout(state)).toBe(rows === 30);
    expect(olderHistoryDue(state)).toBe(rows === 30);
  });

  test("an overflowing unread reply still opens at its prompt with the loaded scrollback above it", () => {
    const state = chat();
    state.historyHasOlder = true;
    state.historyStartIndex = 41;
    state.messages = [
      reply("older report\n".repeat(120), true),
      user("earlier question"), reply("earlier answer\n".repeat(20), true),
      user("last question"), reply("long answer\n".repeat(30), true),
    ];
    state.conversationScroll.pendingRestore = {
      convId: state.convId!, mode: "unread-response", waitForInitialBackfill: false,
    };
    renderSilently(state);
    expect(rowOf(state, "last question")).toBe(0);
    expect(olderHistoryDue(state)).toBe(false);
  });

  test("a short newest window sits above the prompt and stays put while older pages come in", () => {
    const state = chat();
    state.messages = [user("what's the balance?"), reply("About $2,319.", true)];
    state.historyHasOlder = true;
    renderSilently(state);
    const first = rowOf(state, "About $2,319.");
    const height = state.layout.historyViewportRows.length;
    expect(first).toBeGreaterThan(height / 2);
    expect(visibleRows(state).slice(first + 1).some(row => row.includes("|"))).toBe(true);

    state.messages = [...older(), ...state.messages];
    state.historyHasOlder = false;
    renderSilently(state);
    expect(rowOf(state, "About $2,319.")).toBe(first);
  });

  test("a whole chat shorter than the pane starts at the top, like the messages view", () => {
    const state = chat();
    state.messages = [user("hi"), reply("hello", true)];
    renderSilently(state);
    expect(rowOf(state, "hello")).toBeLessThan(8);

    const other = chat(false);
    other.messages = [user("hi"), reply("hello")];
    renderSilently(other);
    expect(rowOf(other, "hi")).toBeLessThan(3);
  });

  test("asking for earlier messages makes an in-flight background load visible immediately", () => {
    const state = chat();
    state.messages = [user("hi"), reply("hello", true)];
    state.historyHasOlder = state.historyLoadingOlder = true;
    state.historyLoadingStartedAt = Date.now();
    renderSilently(state);
    expect(rowOf(state, "Loading...")).toBe(-1);
    const first = rowOf(state, "hello");
    state.pendingHistoryNavigation = "history_gg";
    renderSilently(state);
    expect(rowOf(state, "Loading...")).toBe(0);
    expect(rowOf(state, "hello")).toBe(first);
  });

  test("a page of quiet work keeps the loading spinner until there is something to read", () => {
    const state = chat();
    state.messages = [reply("quiet sweep", false)];
    state.historyHasOlder = state.historyLoadingOlder = true;
    state.historyStartIndex = 10;
    state.historyLoadingStartedAt = Date.now();
    renderSilently(state);
    expect(rowOf(state, "Loading...")).toBe(0);
    state.historyLoadingOlder = false;
    renderSilently(state);
    expect(rowOf(state, "Loading...")).toBe(-1);
  });

  test("older pages chained in right after the open show no spinner; a slow one does, under no day row of its own", () => {
    const state = chat();
    const day = 86_400_000;
    const yesterday = Date.now() - day;
    state.messages = [
      reply("quiet sweep", false, yesterday),
      user("what's the balance?", Date.now() - 60_000),
      reply("About $2,319.", true, Date.now() - 50_000),
    ];
    state.historyHasOlder = true;
    state.historyLoadingOlder = true;
    state.historyLoadingStartedAt = Date.now();
    renderSilently(state);
    expect(visibleRows(state).some(row => row.includes("Loading"))).toBe(false);
    expect(visibleRows(state).some(row => row.includes(formatDividerDate(yesterday)))).toBe(false);

    state.historyLoadingStartedAt = Date.now() - 2_000;
    renderSilently(state);
    const rows = visibleRows(state);
    const loading = rows.findIndex(row => row.includes("Loading"));
    expect(loading).toBe(0);
    expect(rows.filter(row => row.includes("Loading"))).toHaveLength(1);
    expect(rows.some(row => row.includes(formatDividerDate(yesterday)))).toBe(false);
  });
});

describe("the history cursor across an open", () => {
  test("opening another conversation with the history focused puts the cursor on its newest row, not the old one's row number", () => {
    const state = chat();
    state.convId = "conv-short";
    state.messages = [user("hi"), reply("hello", true)];
    renderSilently(state);
    state.panelFocus = "chat";
    state.chatFocus = "history";
    state.historyCursor = { row: 1, col: 0 };

    const day = Date.now() - 3_600_000;
    const entries: DisplayEntry[] = Array.from({ length: 12 }, (_, i): DisplayEntry[] => [
      { type: "user", text: `question ${i}`, metadata: { ...meta(day + i * 60_000), tokens: 0 } },
      { type: "ai", blocks: [{ type: "text", text: `answer ${i}` }], metadata: meta(day + i * 60_000 + 1_000, { ownerReply: true }) },
    ]).flat();
    handleEvent({
      type: "conversation_loaded", convId: "conv-open", provider: state.provider, model: state.model, effort: state.effort,
      fastMode: state.fastMode, entries, historyStartIndex: 0, historyStartUserIndex: 0, historyTotalEntries: entries.length,
      hasOlderHistory: false, contextTokens: 10, toolOutputsIncluded: false,
    }, state, daemon);
    renderSilently(state);
    const lines = state.historyLines.map(plain);
    const newest = lines.findLastIndex(line => line.trim() !== "");
    expect(lines[newest]).toContain("|");
    expect(state.historyCursor.row).toBeGreaterThanOrEqual(lines.findIndex(line => line.includes("answer 11")));
  });
});

describe("day rows while older pages are still to come", () => {
  // Yesterday at noon: every message in the test falls on one day whatever the clock or time zone says now.
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const morning = startOfToday.getTime() - 12 * 3_600_000;
  const isTodayDivider = (row: string) => row.includes("─") && row.includes(formatDividerDate(morning));
  test("the final page adds its day row without laying out the whole transcript again", () => {
    const state = chat();
    for (let i = 0; i < 12; i++) {
      state.messages.push(user("check " + i, morning + i * 60_000), reply("OK", true, morning + i * 60_000 + 1_000));
    }
    state.historyHasOlder = true;
    state.historyStartIndex = 2;
    const before = conversation.buildMessageLines(state, 100);
    expect(before.lines.some(isTodayDivider)).toBe(false);

    state.messages.unshift(user("start", morning - 60_000), reply("Ready", true, morning - 59_000));
    state.historyHasOlder = false;
    state.historyStartIndex = 0;
    const after = conversation.buildMessageLines(state, 100);
    expect(after.lines.filter(isTodayDivider)).toHaveLength(1);
    expect(after.lineAnchors.at(-1) === before.lineAnchors.at(-1)).toBe(true);
    conversation.invalidateCommittedHistoryCache(state);
    const cold = conversation.buildMessageLines(state, 100);
    expect(after.lines).toEqual(cold.lines);
    expect(after.messageBounds).toEqual(cold.messageBounds);
    expect(after.lineAnchors).toEqual(cold.lineAnchors);
  });

  test("finishing on a quiet first prompt adds the day row to the first visible reply", () => {
    const state = chat();
    const wake = user("quiet", morning);
    wake.metadata!.automation = { kind: "chrono_hard_wake" };
    state.messages = [wake, reply("A result", true, morning + 1_000), user("ok", morning + 4_000)];
    state.historyHasOlder = true;
    state.historyStartIndex = 1;
    expect(conversation.buildMessageLines(state, 100).lines.some(isTodayDivider)).toBe(false);
    state.historyHasOlder = false;
    state.historyStartIndex = 0;
    expect(conversation.buildMessageLines(state, 100).lines.filter(isTodayDivider)).toHaveLength(1);
  });

  test("the oldest loaded message gets no day row until the page before it shows where its day starts", () => {
    const state = chat();
    state.messages = [user("what's the balance?", morning), reply("About $2,319.", true, morning + 1_000)];
    state.historyHasOlder = true;
    state.historyStartIndex = 40;
    renderSilently(state);
    expect(visibleRows(state).some(isTodayDivider)).toBe(false);

    // The older page is the same day: still no row above the first message.
    state.messages = [user("morning check", morning - 60_000), reply("All fine.", true, morning - 50_000), ...state.messages];
    state.historyStartIndex = 38;
    renderSilently(state);
    expect(visibleRows(state).some(isTodayDivider)).toBe(false);

    // The start of the history: the day row is above the first message.
    state.historyHasOlder = false;
    state.historyStartIndex = 0;
    renderSilently(state);
    const rows = visibleRows(state);
    const today = rows.findIndex(isTodayDivider);
    expect(today).toBeGreaterThanOrEqual(0);
    expect(today).toBeLessThan(rows.findIndex(row => row.includes("morning check")));
  });
});

describe("opening a chat not loaded yet", () => {
  test.each([true, false])("shows progress on the first frame (owner chat: %s)", ownerChat => {
    const state = chat(ownerChat);
    state.historyHasOlder = true;
    state.conversationLoading = { convId: state.convId!, startedAt: Date.now() };
    renderSilently(state);
    expect(rowOf(state, "Loading...")).toBe(0);
  });
});
