import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createStartingBtw } from "../btw/state";
import { handleFocusedKey } from "../focus";
import { handleEvent } from "../events";
import { handleSearchBarKey, jumpToSearchMatch, openCommandBar, openSearchBar } from "../search";
import { render } from "../render";
import { olderHistoryDue, olderHistoryDueAfterLayout } from "../historypagination";
import { getViewStart } from "../chatscroll";
import { buildMessageLines } from "../conversation";
import { layOutFoldedWork } from "../testhelpers/foldedwork";
import { createInitialState, focusPrompt, focusSidebar, resetToolOutputState, type RenderState } from "../state";
import type { Block } from "../messages";
import type { DaemonActions } from "./types";
import { planHistoryTrimAboveView, topInView } from "./history-trim";
import { bottomScreenFilledIn, elidedBlockRanges, hasElidedBlocks, prefetchBottomScreen, PREFETCH_SCREEN_BYTES, requestElidedBlocksIfNeeded, requestVisibleFoldedCalls } from "./elided-blocks";

const ENTRY = 4;

/** The full blocks of a tool-heavy turn, as the daemon stores them. */
function fullBlocks(rounds: number): Block[] {
  const blocks: Block[] = [];
  for (let round = 0; round < rounds; round++) {
    blocks.push(
      { type: "thinking", text: `Plan ${round}` },
      { type: "tool_call", toolCallId: `call-${round}`, toolName: "bash", input: { command: `echo needle-${round}` }, summary: `echo needle-${round}` },
      { type: "tool_result", toolCallId: `call-${round}`, toolName: "bash", output: "", isError: false },
    );
  }
  blocks.push({ type: "text", text: "Done." });
  return blocks;
}

/** The same turn as a folded page sends it (daemon elideFoldedWork). */
function elidedBlocks(rounds: number): Block[] {
  const full = fullBlocks(rounds);
  const lastCall = full.findLastIndex(block => block.type === "tool_call");
  return full.map((block, index): Block => {
    if (index >= lastCall) return block;
    if (block.type === "tool_call") return { type: "tool_call", toolCallId: block.toolCallId, toolName: block.toolName, input: {}, summary: "", elided: { entry: ENTRY, block: index } };
    if (block.type === "thinking") return { type: "thinking", text: "", elided: { entry: ENTRY, block: index } };
    return block;
  });
}

function foldedState(rounds = 3): RenderState {
  const state = createInitialState();
  state.convId = "conv-1";
  state.cols = 80;
  state.rows = 30;
  state.showTurnWork = false;
  state.messages.push(
    { role: "user", text: "Do it.", metadata: null },
    { role: "assistant", blocks: elidedBlocks(rounds), metadata: null },
  );
  layOut(state);
  return state;
}

function layOut(state: RenderState): void {
  const rendered = buildMessageLines(state, state.cols);
  state.historyLines = rendered.lines;
  state.historyLineAnchors = rendered.lineAnchors;
  state.layout.totalLines = rendered.lines.length;
  state.layout.messageAreaHeight = 20;
}

function fakeDaemon() {
  const requests: Array<Array<{ entry: number; start: number; end: number }>> = [];
  const limits: Array<number | undefined> = [];
  const folded: boolean[] = [];
  const daemon = {
    loadDisplayBlocks: (_convId: string, ranges: Array<{ entry: number; start: number; end: number }>, maxBytes?: number, fold?: boolean) => {
      folded.push(!!fold);
      requests.push(ranges);
      limits.push(maxBytes);
      return `blocks-${requests.length}`;
    },
    loadToolOutputs: () => "outputs",
  };
  return { daemon: daemon as unknown as DaemonActions, requests, limits, folded };
}

function answer(state: RenderState, daemon: DaemonActions, reqId: string, ranges: Array<{ entry: number; start: number; end: number }>, options: { truncated?: boolean; limit?: number; rounds?: number } = {}) {
  const full = fullBlocks(options.rounds ?? 3);
  let left = options.limit ?? Number.POSITIVE_INFINITY;
  const loaded = ranges.map(range => {
    const blocks = full.slice(range.start, Math.min(range.end, range.start + left));
    left -= blocks.length;
    return { entry: range.entry, start: range.start, blocks };
  }).filter(range => range.blocks.length > 0);
  handleEvent({ type: "display_blocks_loaded", reqId, convId: "conv-1", ranges: loaded, ...(options.truncated ? { truncated: true } : {}) }, state, daemon);
}

describe("elided history blocks", () => {
  test("asks for one range per entry, from its first elided block to its last", () => {
    const state = foldedState();
    expect(hasElidedBlocks(state)).toBe(true);
    // Rounds 0 and 1 (thinking + call), and round 2's thinking; its call is the newest step.
    expect(elidedBlockRanges(state)).toEqual([{ entry: ENTRY, start: 0, end: 7 }]);
  });

  test("folded, nothing is fetched until the work is shown", () => {
    const state = foldedState();
    const { daemon, requests } = fakeDaemon();
    requestElidedBlocksIfNeeded(state, daemon);
    expect(requests).toEqual([]);
  });

  test("Ctrl+I shows the work once its content is in, with the blocks it stood for", () => {
    const state = foldedState();
    const { daemon, requests } = fakeDaemon();
    const pageBlocks = (state.messages[1] as { blocks: Block[] }).blocks;

    expect(handleFocusedKey({ type: "ctrl-i" }, state)).toEqual({ type: "handled" });
    expect(state.showTurnWork).toBe(false);
    expect(state.unfoldAfterElidedLoad).toBe("turn_work");

    requestElidedBlocksIfNeeded(state, daemon);
    expect(requests).toHaveLength(1);
    // One request in flight at a time.
    requestElidedBlocksIfNeeded(state, daemon);
    expect(requests).toHaveLength(1);

    answer(state, daemon, "blocks-1", requests[0]!);
    expect(state.showTurnWork).toBe(true);
    expect(hasElidedBlocks(state)).toBe(false);
    expect((state.messages[1] as { blocks: Block[] }).blocks).toEqual(fullBlocks(3));
    // The page's own array (shared with the history cache) is left as it was.
    expect(pageBlocks).toEqual(elidedBlocks(3));
    expect(buildMessageLines(state, state.cols).lines.join("\n")).toContain("needle-0");
  });

  test("Ctrl+I fetches only the work near the view; the history above it goes and pages back in", () => {
    const state = foldedState(200);
    state.historyStartIndex = ENTRY - 1;
    state.historyStartUserIndex = 2;
    const { daemon, requests } = fakeDaemon();
    handleFocusedKey({ type: "ctrl-i" }, state);
    requestElidedBlocksIfNeeded(state, daemon);
    // Still folded while the work loads: the folded history stays as it was.
    expect(state.messages).toHaveLength(2);
    expect(state.historyStartIndex).toBe(ENTRY - 1);
    const asked = Math.min(...requests[0]!.map(range => range.start));

    answer(state, daemon, "blocks-1", requests[0]!, { rounds: 200 });
    expect(state.showTurnWork).toBe(true);
    // At the bottom: the prompt goes, and the turn is kept from a round start
    // about UNFOLD_KEEP_BLOCKS above its end; only that much was fetched.
    expect(state.messages).toHaveLength(1);
    expect(state.historyStartIndex).toBe(ENTRY);
    expect(state.historyStartUserIndex).toBe(3);
    expect(state.historyHasOlder).toBe(true);
    const start = state.historyStartBlockIndex;
    expect(start % 3).toBe(0);
    expect(start).toBeGreaterThan(400);
    expect(start).toBeLessThanOrEqual(601 - 90);
    expect(asked).toBe(start);
    expect(requests[0]!.every(range => range.entry === ENTRY)).toBe(true);
    expect((state.messages[0] as { blocks: Block[] }).blocks).toEqual(fullBlocks(200).slice(start));
  });

  test("the cut names the right entry where the window has entries with no message, or notices with no entry", () => {
    const refs = (entry: number, rounds: number) => elidedBlocks(rounds).map((block): Block => "elided" in block && block.elided ? { ...block, elided: { ...block.elided, entry } } : block);
    const turn = (entry: number, rounds: number) => ({ role: "assistant" as const, blocks: refs(entry, rounds), metadata: null });
    const prompt = { role: "user" as const, text: "Go on.", metadata: null };
    const cutOf = (messages: RenderState["messages"], startIndex = 0) => {
      const state = foldedState();
      state.messages = messages;
      state.historyStartIndex = startIndex;
      layOut(state);
      const cut = planHistoryTrimAboveView(state);
      return cut && { at: cut.at, keepFrom: cut.keepFrom > 0, entry: cut.entry };
    };
    // Entries 0 to 3, all with a message.
    expect(cutOf([prompt, turn(1, 60), prompt, turn(3, 60)])).toEqual({ at: 3, keepFrom: true, entry: 3 });
    // Entry 2 has none: the last turn names itself.
    expect(cutOf([prompt, turn(1, 60), prompt, turn(4, 60)])).toEqual({ at: 3, keepFrom: true, entry: 4 });
    // A notice between: a cut among the short turns could be either side of it, so it falls at the turn before.
    const notice = { role: "system" as const, text: "Model changed", metadata: null };
    const short = { role: "assistant" as const, blocks: [{ type: "text" as const, text: "Fine." }], metadata: null };
    const tail = Array.from({ length: 24 }, () => [prompt, short]).flat();
    expect(cutOf([prompt, turn(1, 9), prompt, ...tail])).toEqual({ at: 5, keepFrom: false, entry: 5 });
    expect(cutOf([prompt, turn(1, 9), prompt, turn(3, 9), notice, ...tail, turn(52, 9)])).toEqual({ at: 3, keepFrom: false, entry: 3 });
  });

  test("a second Ctrl+I while the content loads stays folded", () => {
    const state = foldedState();
    const { daemon, requests } = fakeDaemon();
    handleFocusedKey({ type: "ctrl-i" }, state);
    requestElidedBlocksIfNeeded(state, daemon);
    handleFocusedKey({ type: "ctrl-i" }, state);
    expect(state.unfoldAfterElidedLoad).toBeNull();

    answer(state, daemon, "blocks-1", requests[0]!);
    expect(state.showTurnWork).toBe(false);
    // The fetched content still fills in.
    expect(hasElidedBlocks(state)).toBe(false);
  });

  test("a reply cut at its size limit is continued; blocks the daemon no longer has are not asked for again", () => {
    const state = foldedState();
    const { daemon, requests } = fakeDaemon();
    handleFocusedKey({ type: "ctrl-i" }, state);
    requestElidedBlocksIfNeeded(state, daemon);
    answer(state, daemon, "blocks-1", requests[0]!, { truncated: true, limit: 4 });
    expect(state.showTurnWork).toBe(false);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual([{ entry: ENTRY, start: 4, end: 7 }]);

    // The history changed under the client: block 6 is gone.
    answer(state, daemon, "blocks-2", [{ entry: ENTRY, start: 4, end: 6 }]);
    expect(requests).toHaveLength(2);
    expect(hasElidedBlocks(state)).toBe(false);
    expect(state.showTurnWork).toBe(true);
  });

  test("a changed tool at the same history position cannot keep Ctrl+I fetching forever", () => {
    const state = foldedState();
    const { daemon, requests } = fakeDaemon();
    handleFocusedKey({ type: "ctrl-i" }, state);
    requestElidedBlocksIfNeeded(state, daemon);
    // A rewrite can leave every requested index in range but change its contents.
    const blocks = fullBlocks(3).slice(0, 7);
    blocks[1] = { type: "tool_call", toolCallId: "different", toolName: "bash", input: {}, summary: "changed" };
    blocks[3] = { type: "text", text: "replaced" };
    // Only the current answer can establish that these blocks are gone.
    handleEvent({ type: "display_blocks_loaded", reqId: "superseded", convId: "conv-1",
      ranges: [{ entry: ENTRY, start: 1, blocks: [blocks[1]!] }] }, state, daemon);
    expect(state.elidedBlocksUnavailable.size).toBe(0);
    handleEvent({ type: "display_blocks_loaded", reqId: "blocks-1", convId: "conv-1",
      ranges: [{ entry: ENTRY, start: 0, blocks }] }, state, daemon);
    requestElidedBlocksIfNeeded(state, daemon);
    expect(requests).toHaveLength(1);
    expect(state.showTurnWork).toBe(true);
    expect(hasElidedBlocks(state)).toBe(false);
    const message = state.messages[1]!;
    if (message.role !== "assistant") throw new Error("missing reply");
    expect(message.blocks[1]).toEqual(elidedBlocks(3)[1]);
    expect(message.blocks[3]).toEqual(elidedBlocks(3)[3]);
    expect(message.blocks[4]).toEqual(fullBlocks(3)[4]);
  });

  test("a late range cannot replace the new tool at the same coordinates after history replacement", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.showTurnWork = true;
    const { daemon, requests } = fakeDaemon();
    const refresh = (text: string) => handleEvent({
      type: "history_updated", convId: "conv-1", contextTokens: 0, pendingAI: null, toolOutputsIncluded: false,
      entries: [{ type: "ai", metadata: null, blocks: [
        { type: "thinking", text: "", elided: { entry: 0, block: 0, end: 2, tool: true } },
        { type: "text", text },
      ] }],
    }, state, daemon);
    const reply = (reqId: string, id: string) => handleEvent({
      type: "display_blocks_loaded", reqId, convId: "conv-1", ranges: [{ entry: 0, start: 0, blocks: [
        { type: "tool_call", toolCallId: id, toolName: "bash", input: {}, summary: id },
        { type: "tool_result", toolCallId: id, toolName: "bash", output: "", isError: false },
      ] }],
    }, state, daemon);

    refresh("old reply");
    requestElidedBlocksIfNeeded(state, daemon);
    refresh("new reply");
    requestElidedBlocksIfNeeded(state, daemon);
    expect(requests).toHaveLength(2);
    reply("blocks-1", "old");
    reply("blocks-2", "new");
    expect(state.messages[0]).toMatchObject({ blocks: [
      { toolCallId: "new" }, { toolCallId: "new" }, { text: "new reply" },
    ] });
  });

  for (const late of [false, true]) {
    test(`a replacement tool is fetchable when the old reply arrives ${late ? "after" : "before"} a history refresh`, () => {
      const state = createInitialState();
      state.convId = "conv-1";
      state.showTurnWork = true;
      const { daemon, requests } = fakeDaemon();
      const tool = (id: string): Block => ({ type: "tool_call", toolCallId: id, toolName: "bash", input: {}, summary: "loaded" });
      const refresh = (id: string) => handleEvent({
        type: "history_updated", convId: "conv-1", contextTokens: 0, pendingAI: null, toolOutputsIncluded: false,
        entries: [{ type: "user", text: "Do it." }, { type: "ai", metadata: null, blocks: [
          { type: "tool_call", toolCallId: id, toolName: "bash", input: {}, summary: "", elided: { entry: 1, block: 0 } },
          { type: "tool_result", toolCallId: id, toolName: "bash", output: "", isError: false },
          { type: "text", text: "Done." },
        ] }],
      }, state, daemon);
      const reply = (reqId: string, id: string) => handleEvent({
        type: "display_blocks_loaded", reqId, convId: "conv-1", ranges: [{ entry: 1, start: 0, blocks: [tool(id)] }],
      }, state, daemon);
      refresh("old");
      requestElidedBlocksIfNeeded(state, daemon);
      expect(requests).toHaveLength(1);
      if (!late) reply("blocks-1", "new");
      refresh("new");
      if (late) reply("blocks-1", "old");
      requestElidedBlocksIfNeeded(state, daemon);
      expect(requests).toHaveLength(2);
      reply("blocks-2", "new");
      expect(state.messages[1]).toMatchObject({ blocks: [tool("new"), expect.anything(), expect.anything()] });
      expect(hasElidedBlocks(state)).toBe(false);
    });
  }

  test("a failed fetch shows the work with what is loaded", () => {
    const state = foldedState();
    const { daemon, requests } = fakeDaemon();
    handleFocusedKey({ type: "ctrl-i" }, state);
    requestElidedBlocksIfNeeded(state, daemon);
    handleEvent({ type: "error", reqId: "blocks-1", convId: "conv-1", message: "Unknown command" }, state, daemon);
    expect(state.showTurnWork).toBe(true);
    requestElidedBlocksIfNeeded(state, daemon);
    expect(requests).toHaveLength(1);
  });

  test("Ctrl+Shift+I waits for the content too, then expands as before", () => {
    const state = foldedState();
    const { daemon, requests } = fakeDaemon();
    expect(handleFocusedKey({ type: "ctrl-shift-i" }, state)).toEqual({ type: "handled" });
    expect(state.unfoldAfterElidedLoad).toBe("tool_output");
    requestElidedBlocksIfNeeded(state, daemon);
    answer(state, daemon, "blocks-1", requests[0]!);
    expect(state.showToolOutput || state.showToolOutputAfterLoad).toBe(true);
  });

  test.each(["command", "BTW search", "history search"])("only a history search fetches folded work while typing (%s)", bar => {
    const state = foldedState();
    const { daemon, requests } = fakeDaemon();
    if (bar === "BTW search") {
      state.btw = createStartingBtw("conv-1", "aside", "why?", state.provider, state.model, 100);
      state.chatFocus = "btw";
    }
    if (bar === "command") openCommandBar(state);
    else openSearchBar(state, "forward");
    handleSearchBarKey(state, { type: "paste", text: "noh" });
    requestElidedBlocksIfNeeded(state, daemon);
    expect(requests).toHaveLength(bar === "history search" ? 1 : 0);
  });

  test("a folded search that may land in elided work runs once it is in", () => {
    const state = foldedState();
    const { daemon, requests } = fakeDaemon();
    state.search = {
      barOpen: false, barMode: "search", direction: "backward", query: "needle-1", barInput: "", barCursorPos: 0,
      highlightsVisible: false, savedScrollOffset: 0, savedViewportHeight: 0, savedHistoryCursor: { row: 0, col: 0 }, originChatFocus: "prompt",
    };
    expect(jumpToSearchMatch(state, "backward")).toBe(true);
    expect(state.searchAfterElidedLoad?.direction).toBe("backward");
    expect(state.showTurnWork).toBe(false);
    requestElidedBlocksIfNeeded(state, daemon);
    answer(state, daemon, "blocks-1", requests[0]!);
    // The match is in folded work: the search switches to the Ctrl+I view to land on it.
    expect(state.showTurnWork).toBe(true);
    expect(state.searchAfterElidedLoad).toBeNull();
  });

  test("search in expanded work waits for tool calls still arriving below the view", () => {
    const state = foldedState();
    state.showTurnWork = true;
    layOut(state);
    const { daemon, requests } = fakeDaemon();
    requestElidedBlocksIfNeeded(state, daemon);
    openSearchBar(state, "forward");
    handleSearchBarKey(state, { type: "paste", text: "needle-1" });
    handleSearchBarKey(state, { type: "enter" });
    answer(state, daemon, "blocks-1", requests[0]!);
    expect(state.historyLines[state.historyCursor.row]).toContain("needle-1");
    expect(state.searchAfterElidedLoad).toBeNull();
  });

  test("a backward search from the prompt still starts at the bottom after the fetch", () => {
    const state = foldedState();
    const { daemon, requests } = fakeDaemon();
    state.chatFocus = "prompt";
    state.vim.mode = "normal";
    state.messages[0] = { role: "user", text: "needle-older", metadata: null };
    state.messages.push({ role: "user", text: "needle-latest", metadata: null });
    layOut(state);
    state.historyCursor = { row: state.historyLines.findIndex(line => line.includes("Done.")), col: 0 };
    expect(state.historyCursor.row).toBeGreaterThan(0);
    openSearchBar(state, "backward");
    handleSearchBarKey(state, { type: "paste", text: "needle-" });
    handleSearchBarKey(state, { type: "enter" });
    requestElidedBlocksIfNeeded(state, daemon);
    answer(state, daemon, "blocks-1", requests[0]!);
    expect(state.historyLines[state.historyCursor.row]).toContain("needle-latest");
  });

  test.each(["new query", ":noh", "prompt edit", "insert key", "j into prompt", "visual selection", "history movement", "sidebar selection"])("a late folded result leaves a subsequent %s alone", action => {
    const state = foldedState();
    const { daemon, requests } = fakeDaemon();
    openSearchBar(state, "forward");
    handleSearchBarKey(state, { type: "paste", text: "needle-1" });
    handleSearchBarKey(state, { type: "enter" });
    expect(state.searchAfterElidedLoad?.direction).toBe("forward");
    requestElidedBlocksIfNeeded(state, daemon);
    if (action === "prompt edit") focusPrompt(state);
    else if (action === "insert key") {
      handleFocusedKey({ type: "char", char: "i" }, state);
      expect(state.chatFocus).toBe("prompt");
      expect(state.vim.mode).toBe("insert");
    } else if (action === "j into prompt") {
      state.historyCursor = { row: state.historyLines.length - 1, col: 0 };
      handleFocusedKey({ type: "char", char: "j" }, state);
      expect(state.chatFocus).toBe("prompt");
    } else if (action === "visual selection") {
      handleFocusedKey({ type: "char", char: "v" }, state);
      expect(state.vim.mode).toBe("visual");
    } else if (action === "history movement") {
      handleFocusedKey({ type: "char", char: "k" }, state);
    } else if (action === "sidebar selection") focusSidebar(state);
    else if (action === ":noh") {
      openCommandBar(state);
      handleSearchBarKey(state, { type: "paste", text: "noh" });
      handleSearchBarKey(state, { type: "enter" });
    } else {
      openSearchBar(state, "backward");
      handleSearchBarKey(state, { type: "paste", text: "Done" });
    }
    const cursor = { ...state.historyCursor };
    const focus = [state.panelFocus, state.chatFocus, state.vim.mode];
    answer(state, daemon, "blocks-1", requests[0]!);
    expect([state.panelFocus, state.chatFocus, state.vim.mode]).toEqual(focus);
    expect(state.showTurnWork).toBe(false);
    expect(state.historyCursor).toEqual(cursor);
    expect(state.search?.highlightsVisible).toBe(false);
    expect(state.searchAfterElidedLoad).toBeNull();
  });

  test("chat and Ctrl+O need no tool inputs, Ctrl+I still fetches them", () => {
    const state = foldedState();
    state.showAllMessages = state.showToolOutput = false;
    state.sidebar.conversations = [{
      id: state.convId!, ownerChat: true, provider: state.provider, model: state.model, effort: state.effort,
      fastMode: false, createdAt: 1, updatedAt: 2, messageCount: 2, title: "chat", marked: false,
      pinned: false, streaming: false, unread: false, sortOrder: 0,
    }];
    const { daemon, requests } = fakeDaemon();
    prefetchBottomScreen(state, daemon);
    handleFocusedKey({ type: "ctrl-o" }, state);
    requestElidedBlocksIfNeeded(state, daemon);
    expect(state.showAllMessages).toBe(true);
    expect(requests).toHaveLength(0);
    handleFocusedKey({ type: "ctrl-o" }, state);
    handleFocusedKey({ type: "ctrl-i" }, state);
    requestElidedBlocksIfNeeded(state, daemon);
    expect(requests).toHaveLength(1);
    answer(state, daemon, "blocks-1", requests[0]!);
    expect(state.showTurnWork).toBe(true);
  });

  test("Chat waits for Ctrl+O, then Ctrl+I expands the folded range", () => {
    const state = foldedState();
    state.showAllMessages = state.showToolOutput = false;
    state.sidebar.conversations = [{
      id: state.convId!, ownerChat: true, provider: state.provider, model: state.model, effort: state.effort,
      fastMode: false, createdAt: 1, updatedAt: 2, messageCount: 2, title: "chat", marked: false,
      pinned: false, streaming: false, unread: false, sortOrder: 0,
    }];
    const msg = state.messages[1]!;
    if (msg.role !== "assistant") throw new Error("expected assistant");
    const compact: Block[] = [{ type: "thinking", text: "", elided: { entry: ENTRY, block: 0, end: 9, tool: true } },
      fullBlocks(3).at(-1)!];
    msg.blocks = compact;
    const { daemon, requests, folded } = fakeDaemon();
    prefetchBottomScreen(state, daemon);
    requestVisibleFoldedCalls(state, daemon);
    requestElidedBlocksIfNeeded(state, daemon);
    expect(requests).toHaveLength(0);
    handleFocusedKey({ type: "ctrl-o" }, state);
    requestVisibleFoldedCalls(state, daemon);
    expect(requests[0]).toEqual([{ entry: ENTRY, start: 0, end: 9 }]);
    expect(folded).toEqual([true]);
    handleEvent({ type: "display_blocks_loaded", reqId: "blocks-1", convId: "conv-1",
      ranges: [{ entry: ENTRY, start: 0, blocks: elidedBlocks(3).slice(0, 9) }] }, state, daemon);
    expect(msg.blocks).toEqual(elidedBlocks(3));
    expect(compact).toHaveLength(2);
    handleFocusedKey({ type: "ctrl-i" }, state);
    requestElidedBlocksIfNeeded(state, daemon);
    expect(folded).toEqual([true, false]);
    answer(state, daemon, "blocks-2", requests[1]!);
    expect(state.showTurnWork).toBe(true);
    expect(msg.blocks).toEqual(fullBlocks(3));
  });

  test("Ctrl+O from Chat resumes a truncated range at the original block index", () => {
    const state = foldedState();
    const msg = state.messages[1]!;
    if (msg.role !== "assistant") throw new Error("expected assistant");
    msg.blocks = [{ type: "thinking", text: "", elided: { entry: ENTRY, block: 0, end: 9, tool: true } },
      fullBlocks(3).at(-1)!];
    const { daemon, requests } = fakeDaemon();
    state.showAllMessages = true;
    requestVisibleFoldedCalls(state, daemon);
    answer(state, daemon, "blocks-1", requests[0]!, { truncated: true, limit: 4 });
    requestVisibleFoldedCalls(state, daemon);
    expect(requests[1]).toEqual([{ entry: ENTRY, start: 4, end: 9 }]);
    answer(state, daemon, "blocks-2", requests[1]!);
    expect(msg.blocks).toEqual(fullBlocks(3));
  });

  test("Ctrl+I fills the bottom screen of short runs in one newest-first request", () => {
    const state = foldedState();
    state.messages = Array.from({ length: 20 }, (_, turn) => [
      { role: "user" as const, text: "Prompt " + turn, metadata: null },
      { role: "assistant" as const, blocks: [
        { type: "thinking" as const, text: "", elided: { entry: 2 * turn + 1, block: 0, end: 3, tool: true } },
        { type: "text" as const, text: "Done." },
      ], metadata: null },
    ]).flat();
    layOut(state);
    const { daemon, requests, limits } = fakeDaemon();
    handleFocusedKey({ type: "ctrl-i" }, state);
    requestElidedBlocksIfNeeded(state, daemon);
    const asked = requests[0]!;
    expect(asked[0]).toEqual({ entry: 39, start: 2, end: 3 });
    expect(asked[3]).toEqual({ entry: 37, start: 2, end: 3 });
    expect(asked.length).toBeLessThanOrEqual(2 * state.rows);
    expect(limits[0]).toBeLessThanOrEqual(128 * 1024);
    answer(state, daemon, "blocks-1", asked, { rounds: 1 });
    expect(state.showTurnWork).toBe(true);
  });

  test("Ctrl+I at the bottom of Chat asks for the end of a long run first, and shows a screen of it at once", () => {
    const state = foldedState(400), stored = fullBlocks(400);
    const run = { type: "thinking" as const, text: "", elided: { entry: ENTRY, block: 0, end: 1200, tool: true } };
    state.messages[1] = { role: "assistant", blocks: [run, stored.at(-1)!], metadata: null };
    state.messages = state.messages.slice();
    state.historyStartIndex = ENTRY - 1;
    layOut(state);
    const { daemon, requests, limits } = fakeDaemon();
    handleFocusedKey({ type: "ctrl-i" }, state);
    requestElidedBlocksIfNeeded(state, daemon);
    const asked = requests[0]!;
    expect(asked[0]).toEqual({ entry: ENTRY, start: 1199, end: 1200 });
    expect(asked).toHaveLength(2 * state.rows);
    expect(limits[0]).toBeLessThanOrEqual(128 * 1024);

    // Cut at its limit, a screen of it is in all the same.
    answer(state, daemon, "blocks-1", asked, { rounds: 400, limit: 50, truncated: true });
    expect(state.showTurnWork).toBe(true);
    expect(requests).toHaveLength(1);
    // The window starts at the first whole round of what came; the rest pages in from there.
    expect(state.historyStartIndex).toBe(ENTRY);
    expect(state.historyStartBlockIndex).toBe(1152);
    expect(state.historyHasOlder).toBe(true);
    expect((state.messages[0] as { blocks: Block[] }).blocks).toEqual(stored.slice(1152));
    expect(buildMessageLines(state, state.cols).lines.join("\n")).toContain("needle-399");

    // Folded again it is the turn it was, with the rest of the run still left out.
    handleFocusedKey({ type: "ctrl-i" }, state);
    expect(state.messages).toHaveLength(2);
    expect((state.messages[1] as { blocks: Block[] }).blocks).toEqual([{ ...run, elided: { ...run.elided, end: 1150 } }, ...stored.slice(1150)]);
    expect([state.historyStartIndex, state.historyStartBlockIndex]).toEqual([ENTRY - 1, 0]);
  });

  test("the top of a scrolled view skips loading and pinned rows to find the same block", () => {
    const state = foldedState();
    const message = state.messages[1]!;
    if (message.role !== "assistant") throw new Error("missing reply");
    const pinned = { role: "system_instructions" as const, text: "Pinned", metadata: null };
    state.messages.unshift(pinned);
    state.historyLineAnchors = [
      { owner: state, segment: "history_loading", index: 0, subIndex: 0 },
      { owner: pinned, segment: "system_message", index: 0, subIndex: 0 },
      { owner: message.blocks[4]!, segment: "assistant_block", index: 0, subIndex: 0 },
      { owner: message, segment: "assistant_metadata", index: 0, subIndex: 0 },
    ];
    state.layout.totalLines = 4;
    state.layout.messageAreaHeight = 1;
    for (const offset of [3, 2, 1]) {
      state.scrollOffset = offset;
      expect(topInView(state, 1)).toEqual({ message: 2, block: 4 });
    }
    state.scrollOffset = 0;
    expect(topInView(state, 1)).toEqual({ message: 2, block: 0 });
  });

  test("Ctrl+I far up in Chat asks for the first screen of the runs in view only, and shows it with the first row where it was", () => {
    const state = foldedState(), stored = fullBlocks(400);
    const run = (entry: number, end: number): Block => ({ type: "thinking", text: "", elided: { entry, block: 0, end, tool: true } });
    state.messages = Array.from({ length: 40 }, (_, turn) => [
      { role: "user" as const, text: `Prompt ${turn}`, metadata: null },
      { role: "assistant" as const, blocks: [run(2 * turn + 1, 1200), stored.at(-1)!], metadata: null },
    ]).flat();
    render(state);
    state.scrollOffset = Math.floor(state.layout.totalLines / 2);
    render(state);
    const top = state.historyLines[getViewStart(state)];
    const entry = topInView(state)!.message;
    const { daemon, requests, limits } = fakeDaemon();
    handleFocusedKey({ type: "ctrl-i" }, state);
    requestElidedBlocksIfNeeded(state, daemon);
    expect(requests[0]).toEqual([{ entry: entry % 2 ? entry : entry + 1, start: 0, end: 2 * state.rows }]);
    expect(limits[0]).toBeLessThanOrEqual(128 * 1024);

    // Cut at its limit, a screen of it is in all the same; the rest is asked for once it shows.
    answer(state, daemon, "blocks-1", requests[0]!, { rounds: 400, limit: 50, truncated: true });
    layOutFoldedWork(state, daemon);
    expect(state.showTurnWork).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.length).toBeGreaterThan(1);
    render(state);
    expect(state.historyLines[getViewStart(state)]).toBe(top!);
    expect(state.historyLines.slice(getViewStart(state), getViewStart(state) + 20).join("\n")).toContain("needle-3");
  });

  test("a run the daemon no longer has is asked for once more, whole, and then left", () => {
    const state = foldedState();
    state.messages[1] = { role: "assistant", blocks: [{ type: "thinking", text: "", elided: { entry: ENTRY, block: 0, end: 900, tool: true } }], metadata: null };
    const { daemon, requests } = fakeDaemon();
    handleFocusedKey({ type: "ctrl-i" }, state);
    requestElidedBlocksIfNeeded(state, daemon);
    answer(state, daemon, "blocks-1", []);
    expect(requests[1]).toEqual([{ entry: ENTRY, start: 0, end: 900 }]);
    answer(state, daemon, "blocks-2", []);
    expect(requests).toHaveLength(2);
    expect(state.showTurnWork).toBe(true);
  });

  test("Ctrl+O far up fills in the runs in view before those below", () => {
    const state = foldedState();
    const run = (entry: number): Block => ({ type: "thinking", text: "", elided: { entry, block: 0, end: 9, tool: true } });
    state.messages = Array.from({ length: 40 }, (_, turn) => [
      { role: "user" as const, text: `Prompt ${turn}`, metadata: null },
      { role: "assistant" as const, blocks: [run(turn), { type: "text" as const, text: "Done." }], metadata: null },
    ]).flat();
    state.showAllMessages = true;
    layOut(state);
    state.scrollOffset = Math.floor(state.layout.totalLines / 2);
    const { daemon, requests, limits, folded } = fakeDaemon();
    requestVisibleFoldedCalls(state, daemon);
    const order = requests[0]!.map(range => range.entry);
    expect([...order].sort((a, b) => a - b)).toEqual(Array.from({ length: 40 }, (_, turn) => turn));
    expect(order[0]).toBeGreaterThan(5);
    expect(order[0]).toBeLessThan(30);
    expect(order[1]).toBe(order[0]! - 1);
    expect(order.at(-1)).toBe(order[0]! + 1);
    expect([folded[0], limits[0]! < 2 ** 20]).toEqual([true, true]);
  });

  test("Messages only fetches the elided calls revealed inside a visible split reply", () => {
    const state = foldedState();
    const { daemon, requests } = fakeDaemon();
    state.showAllMessages = true;
    const message = state.messages[1]!;
    if (message.role !== "assistant") throw new Error("missing reply");
    message.blocks = [...message.blocks.slice(0, 3), { type: "text", text: "First paragraph. ".repeat(20) },
      ...message.blocks.slice(4, 6), { type: "text", text: "Done." }];
    const write = process.stdout.write;
    process.stdout.write = (() => true) as typeof write;
    try { render(state); } finally { process.stdout.write = write; }
    requestVisibleFoldedCalls(state, daemon);
    expect(requests).toEqual([[{ entry: ENTRY, start: 4, end: 5 }]]);
    answer(state, daemon, "blocks-1", requests[0]!);
    expect(message.blocks[4]).toEqual(fullBlocks(3)[4]);
    expect(hasElidedBlocks(state)).toBe(true);
  });

  test("an open prefetches the newest screen's folded work, newest first, so Ctrl+I at the bottom shows at once", () => {
    const state = foldedState(200);
    state.historyStartIndex = ENTRY - 1;
    const { daemon, requests, limits } = fakeDaemon();
    prefetchBottomScreen(state, daemon);
    expect(requests).toHaveLength(1);
    expect(limits[0]).toBe(PREFETCH_SCREEN_BYTES);
    const asked = requests[0]!;
    // Newest first, about a screen (one row each at most), not the whole turn.
    // The last call (598) was never elided; its thinking is the newest.
    expect(asked[0]).toEqual({ entry: ENTRY, start: 597, end: 598 });
    expect(asked.length).toBeLessThanOrEqual(state.layout.messageAreaHeight);
    expect(asked.every((range, index) => index === 0 || range.start < asked[index - 1]!.start)).toBe(true);
    // Folded, nothing shows or waits on it; a second prefetch does not stack.
    prefetchBottomScreen(state, daemon);
    expect(requests).toHaveLength(1);
    answer(state, daemon, "blocks-1", asked, { rounds: 200 });
    expect(state.showTurnWork).toBe(false);
    expect(bottomScreenFilledIn(state)).toBe(true);

    handleFocusedKey({ type: "ctrl-i" }, state);
    expect(requestElidedBlocksIfNeeded(state, daemon)).toBe(true);
    expect(state.showTurnWork).toBe(true);
    // The work above the screen follows, out of view.
    expect(requests).toHaveLength(2);
    expect(requests[1]!.every(range => range.end <= asked.at(-1)!.start)).toBe(true);
  });

  test("a prefetch cut short by its byte limit leaves Ctrl+I to fetch the rest, and nothing is given up", () => {
    const state = foldedState(200);
    state.historyStartIndex = ENTRY - 1;
    const { daemon, requests } = fakeDaemon();
    prefetchBottomScreen(state, daemon);
    answer(state, daemon, "blocks-1", requests[0]!.slice(0, 1), { rounds: 200, truncated: true });
    expect(state.elidedBlocksUnavailable.size).toBe(0);
    expect(bottomScreenFilledIn(state)).toBe(false);
    handleFocusedKey({ type: "ctrl-i" }, state);
    expect(requestElidedBlocksIfNeeded(state, daemon)).toBe(false);
    expect(state.showTurnWork).toBe(false);
    expect(requests).toHaveLength(2);
  });

  test("nothing is prefetched unfolded or without elided work", () => {
    const shown = foldedState(200);
    shown.showTurnWork = true;
    const { daemon, requests } = fakeDaemon();
    prefetchBottomScreen(shown, daemon);
    const plain = createInitialState();
    plain.convId = "conv-1";
    plain.messages.push({ role: "assistant", blocks: fullBlocks(3), metadata: null });
    prefetchBottomScreen(plain, daemon);
    expect(requests).toEqual([]);
  });
});

describe("laying out work below a scrolled-up reader", () => {
  const slow = { restore: () => {} };
  afterEach(() => slow.restore());

  /** A turn of 60 rounds, read from its first rows, on a clock where laying out one block takes 5 ms. */
  function readingFromTheTop(messages: "elided" | "loaded"): RenderState {
    const state = foldedState(60);
    if (messages === "loaded") (state.messages[1] as { blocks: Block[] }).blocks = fullBlocks(60);
    // Rows to read below the turn, folded or not.
    state.messages.push({ role: "user", text: Array.from({ length: 100 }, (_, line) => `line ${line}`).join("\n"), metadata: null });
    render(state);
    state.scrollOffset = state.layout.totalLines - state.layout.messageAreaHeight - 1;
    render(state);
    let clock = 0;
    const now = spyOn(performance, "now").mockImplementation(() => (clock += 5));
    slow.restore = () => now.mockRestore();
    return state;
  }
  const topRow = (state: RenderState) => state.historyLines[getViewStart(state)];

  for (const key of ["ctrl-i", "ctrl-shift-i"] as const) {
    test(`${key} takes a slice per tick, the folded rows staying until all is laid out`, () => {
      const state = readingFromTheTop("loaded");
      const { daemon, requests } = fakeDaemon();
      const rows = state.historyLines;
      const before = [...rows];
      const top = topRow(state);
      handleFocusedKey({ type: key }, state);
      for (let tick = 0; tick < 5; tick++) {
        requestElidedBlocksIfNeeded(state, daemon);
        expect(state.showTurnWork || state.showToolOutput).toBe(false);
        expect(state.historyLines).toBe(rows);
        expect(state.historyLines).toEqual(before);
      }
      expect(layOutFoldedWork(state, daemon)).toBeGreaterThan(10);
      expect(state.showTurnWork || state.showToolOutput).toBe(true);
      expect(requests).toHaveLength(0);
      render(state);
      expect(state.historyLines.length).toBeGreaterThan(before.length + 50);
      expect(topRow(state)).toBe(top!);

      // Folding, and showing again what is laid out, take effect at once.
      handleFocusedKey({ type: key }, state);
      expect(state.showTurnWork || state.showToolOutput).toBe(false);
      handleFocusedKey({ type: key }, state);
      expect(state.showTurnWork || state.showToolOutput).toBe(true);
    });
  }

  describe("Ctrl+O", () => {
    /** A chat whose 40 quiet turns only Messages shows, read from its first rows. */
    function chatFromTheTop(): RenderState {
      const state = foldedState();
      state.showAllMessages = state.showToolOutput = false;
      state.sidebar.conversations = [{
        id: state.convId!, ownerChat: true, provider: state.provider, model: state.model, effort: state.effort,
        fastMode: false, createdAt: 1, updatedAt: 2, messageCount: 2, title: "chat", marked: false,
        pinned: false, streaming: false, unread: false, sortOrder: 0,
      }];
      const lines = (name: string) => Array.from({ length: 60 }, (_, line) => `${name} ${line}`).join("\n");
      state.messages = [{ role: "user", text: lines("first"), metadata: null }];
      for (let turn = 0; turn < 40; turn++) state.messages.push(
        { role: "user", text: `wake ${turn}`, metadata: { startedAt: turn + 1, endedAt: turn + 2, model: state.model, tokens: 0, automation: { kind: "chrono_wake", sourceId: "w" } } },
        { role: "assistant", blocks: [{ type: "text", text: `quiet answer ${turn}` }], metadata: null },
      );
      state.messages.push({ role: "user", text: lines("last"), metadata: null });
      render(state);
      state.scrollOffset = state.layout.totalLines - state.layout.messageAreaHeight - 1;
      render(state);
      let clock = 0;
      const now = spyOn(performance, "now").mockImplementation(() => (clock += 5));
      slow.restore = () => now.mockRestore();
      return state;
    }
    const press = (state: RenderState, key: "ctrl-o" | "ctrl-i" = "ctrl-o") => { handleFocusedKey({ type: key }, state); };

    test("takes a slice per tick, the chat staying until the messages are laid out", () => {
      const state = chatFromTheTop();
      const { daemon, requests } = fakeDaemon();
      const rows = state.historyLines, top = topRow(state);
      press(state);
      for (let tick = 0; tick < 5; tick++) {
        requestElidedBlocksIfNeeded(state, daemon);
        expect(state.showAllMessages).toBe(false);
        expect(state.historyLines).toBe(rows);
      }
      expect(layOutFoldedWork(state, daemon)).toBeGreaterThan(5);
      expect(state.showAllMessages).toBe(true);
      expect(requests).toHaveLength(0);
      render(state);
      expect(state.historyLines.length).toBeGreaterThan(rows.length + 40);
      expect(topRow(state)).toBe(top!);
    });

    test("deferred Ctrl+O back to a short Chat requests older history after the switch", () => {
      const state = chatFromTheTop();
      state.messages = state.messages.slice(1, -1).map((message, i) => message.role === "assistant"
        ? { ...message, metadata: { startedAt: i, endedAt: i + 1, model: state.model, tokens: 0, ownerReply: false } }
        : { ...message });
      state.messages.push({ role: "user", text: "latest prompt", metadata: null });
      state.historyHasOlder = true;
      state.historyStartIndex = 100;
      state.historyStartUserIndex = 50;
      state.historyTotalEntries = 100 + state.messages.length;
      state.showAllMessages = true;
      state.scrollOffset = 1;
      render(state);
      press(state);
      // The key handler checks against the old, full Messages layout.
      expect(state.preparingLayout).toBe(true);
      expect(olderHistoryDue(state)).toBe(false);
      layOutFoldedWork(state);
      render(state);
      expect(state.showAllMessages).toBe(false);
      expect(state.layout.totalLines).toBeLessThan(state.layout.messageAreaHeight);
      expect(olderHistoryDueAfterLayout(state)).toBe(true);
      expect(olderHistoryDueAfterLayout(state)).toBe(false);
    });

    test("back to a view shown before is at once", () => {
      const state = chatFromTheTop();
      const { daemon } = fakeDaemon();
      press(state);
      expect(layOutFoldedWork(state, daemon)).toBeGreaterThan(5);
      render(state);
      for (const shown of [false, true, false]) {
        press(state);
        expect([state.preparingLayout, state.showAllMessages]).toEqual([false, shown]);
        render(state);
      }
      // Also with a turn more than it had then: that alone is laid out.
      state.messages = [...state.messages, { role: "user", text: "And this?", metadata: null }, { role: "assistant", blocks: [{ type: "text", text: "Done too." }], metadata: null }];
      press(state);
      expect(layOutFoldedWork(state, daemon)).toBeLessThan(3);
      expect(state.showAllMessages).toBe(true);
    });

    test("again before it shows, or another chat, gives it up", () => {
      const state = chatFromTheTop();
      const { daemon } = fakeDaemon();
      for (const giveUp of [() => press(state), () => resetToolOutputState(state)]) {
        press(state);
        requestElidedBlocksIfNeeded(state, daemon);
        expect(state.preparingLayout).toBe(true);
        giveUp();
        expect(requestElidedBlocksIfNeeded(state, daemon)).toBe(false);
        expect([state.preparingLayout, state.showAllMessages]).toEqual([false, false]);
      }
    });

    test("Ctrl+I right after it finds it done", () => {
      const state = chatFromTheTop();
      const { daemon } = fakeDaemon();
      press(state);
      press(state, "ctrl-i");
      expect(state.showAllMessages).toBe(true);
      layOutFoldedWork(state, daemon);
      expect(state.showTurnWork).toBe(true);
      press(state);
      layOutFoldedWork(state, daemon);
      expect([state.showTurnWork, state.showAllMessages]).toEqual([false, false]);
    });
  });

  test("a remembered copy shows its loaded work without waiting for the open's answer", () => {
    const state = readingFromTheTop("loaded");
    const { daemon, requests } = fakeDaemon();
    state.provisionalOpen = { convId: state.convId, current: false } as RenderState["provisionalOpen"];
    handleFocusedKey({ type: "ctrl-i" }, state);
    expect(state.showTurnWork).toBe(false);
    expect(layOutFoldedWork(state, daemon)).toBeGreaterThan(10);
    expect(state.showTurnWork).toBe(true);
    expect(requests).toHaveLength(0);
  });

  test("a second press, or another chat, gives it up", () => {
    const state = readingFromTheTop("loaded");
    const { daemon } = fakeDaemon();
    handleFocusedKey({ type: "ctrl-i" }, state);
    requestElidedBlocksIfNeeded(state, daemon);
    expect(state.preparingLayout).toBe(true);
    handleFocusedKey({ type: "ctrl-i" }, state);
    requestElidedBlocksIfNeeded(state, daemon);
    expect(state.preparingLayout).toBe(false);
    expect(state.showTurnWork).toBe(false);
  });

  test("fetched work goes in once laid out; until then its request is still under way", () => {
    const state = readingFromTheTop("elided");
    const { daemon, requests } = fakeDaemon();
    state.showTurnWork = true;
    render(state);
    requestElidedBlocksIfNeeded(state, daemon);
    expect(requests).toHaveLength(1);
    const top = topRow(state);
    const rows = state.historyLines;
    answer(state, daemon, "blocks-1", requests[0]!, { rounds: 60 });
    expect(state.preparingBlocks).not.toBeNull();
    expect(hasElidedBlocks(state)).toBe(true);
    expect(state.historyLines).toBe(rows);
    expect(layOutFoldedWork(state, daemon)).toBeGreaterThan(10);
    expect(hasElidedBlocks(state)).toBe(false);
    expect(state.preparingBlocks).toBeNull();
    expect(requests).toHaveLength(1);
    render(state);
    expect(topRow(state)).toBe(top!);
    expect(state.messages[1]).toMatchObject({ blocks: fullBlocks(60) });
  });

  test("an answer still being laid out goes with its chat", () => {
    const state = readingFromTheTop("elided");
    const { daemon, requests } = fakeDaemon();
    state.showTurnWork = true;
    requestElidedBlocksIfNeeded(state, daemon);
    answer(state, daemon, "blocks-1", requests[0]!, { rounds: 60 });
    expect(state.preparingBlocks).not.toBeNull();
    resetToolOutputState(state);
    expect(state.preparingBlocks).toBeNull();
    expect(state.preparingLayout).toBe(false);
  });
});
