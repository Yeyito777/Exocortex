import { describe, expect, test } from "bun:test";

import { handleEvent, type DaemonActions } from "./events";
import { createMessageMetadata, type AIMessage, type Block, type Message } from "./messages";
import { restoreHistoryAboveView } from "./events/history-trim";
import { createInitialState, pushSystemMessage } from "./state";

const daemon: DaemonActions = {
  subscribe() {}, unsubscribe() {}, sendMessage() {}, setSystemInstructions() {}, loadToolOutputs() {},
};

function label(message: Message): string {
  if (message.role === "user") return `U:${message.text}`;
  if (message.role === "assistant") return `A:${message.blocks.map(block => block.type === "text" ? block.text : block.type).join("|")}`;
  return `${message.role}:${message.text}`;
}

const user = (text: string, startedAt: number) => ({ type: "user", text, metadata: createMessageMetadata(startedAt, "m") });
const ai = (...texts: string[]) => ({ type: "ai", blocks: texts.map(text => ({ type: "text", text })), metadata: null });

function openWithLocalNoticeThenTurn() {
  const state = createInitialState();
  state.convId = "c";
  handleEvent({
    type: "conversation_loaded", convId: "c", reqId: "open",
    entries: [user("u0", 1), ai("a1"), user("u2", 3), ai("a3")],
    historyStartIndex: 0, historyStartUserIndex: 0, historyTotalEntries: 4, hasOlderHistory: false, contextTokens: 0,
  } as never, state, daemon);
  // An idle local notice, e.g. the confirmation after /effort or /model.
  pushSystemMessage(state, "Effort set to high");
  state.messages.push({ role: "user", text: "u4", metadata: createMessageMetadata(5, "m") });
  state.messages.push({ role: "assistant", blocks: [{ type: "text", text: "a5" }, { type: "text", text: "a5b" }], metadata: null });
  return state;
}

describe("history_updated keeps the loaded prefix by daemon entry, not by row", () => {
  test("a local notice does not push a canonical entry out of the kept prefix", () => {
    const state = openWithLocalNoticeThenTurn();
    // A byte-budgeted turn-end refresh that starts at the reply (entry 5),
    // as when the prompt carried a large image.
    handleEvent({
      type: "history_updated", convId: "c", entries: [ai("a5", "a5b")], contextTokens: 0, toolOutputsIncluded: true,
      historyStartIndex: 5, historyStartBlockIndex: 0, historyStartUserIndex: 3, hasOlderHistory: true,
    } as never, state, daemon);
    expect(state.messages.map(label)).toEqual(["U:u0", "A:a1", "U:u2", "A:a3", "system:Effort set to high", "U:u4", "A:a5|a5b"]);
    expect(state.historyStartIndex).toBe(0);
  });

  test("a refresh starting inside an AI entry still joins the right message", () => {
    const state = openWithLocalNoticeThenTurn();
    handleEvent({
      type: "history_updated", convId: "c", entries: [ai("a5b")], contextTokens: 0, toolOutputsIncluded: true,
      historyStartIndex: 5, historyStartBlockIndex: 1, historyStartUserIndex: 3, hasOlderHistory: true,
    } as never, state, daemon);
    expect(state.messages.map(label)).toEqual(["U:u0", "A:a1", "U:u2", "A:a3", "system:Effort set to high", "U:u4", "A:a5|a5b"]);
  });
});

describe("a partial history refresh after switching between Chat and work", () => {
  const text = (text: string): Block => ({ type: "text", text });
  const result = (toolCallId: string): Block => ({ type: "tool_result", toolName: "read", toolCallId, output: "", isError: false });
  const range = (block: number, end: number): Block => ({ type: "thinking", text: "", elided: { entry: 5, block, end, tool: true } });
  const refresh = (old: Block[], start: number, next: Block[], previousStart = 0, oldTime?: number, newTime = oldTime, trimmed = false) => {
    const state = createInitialState();
    state.convId = "c";
    const meta = (at?: number) => at === undefined ? null : createMessageMetadata(at, "m");
    state.historyStartIndex = 5;
    state.historyStartBlockIndex = previousStart;
    state.historyStartUserIndex = 3;
    state.historyHasOlder = true;
    state.messages = [{ role: "assistant", blocks: old, metadata: meta(oldTime) }];
    if (trimmed) state.historyTrimmedAboveView = {
      convId: "c", cutIndex: 5, cutBlockIndex: previousStart, startIndex: 5, startBlockIndex: 0,
      startUserIndex: 3, hasOlder: true, split: true,
      messages: [{ role: "assistant", blocks: [range(0, previousStart)], metadata: meta(oldTime) }],
    };
    handleEvent({
      type: "history_updated", convId: "c", entries: [{ type: "ai", blocks: next, metadata: meta(newTime) }],
      historyStartIndex: 5, historyStartBlockIndex: start, historyStartUserIndex: 3, historyTotalEntries: 6,
      hasOlderHistory: true, contextTokens: 0, toolOutputsIncluded: false,
    }, state, daemon);
    if (trimmed) restoreHistoryAboveView(state);
    expect(state.messages).toHaveLength(1);
    return { start: state.historyStartBlockIndex, blocks: (state.messages[0] as AIMessage).blocks };
  };

  test("keeps the real block count of a hidden run, replacing the visible tail only once", () => {
    const old = [range(2, 4), text("old"), text("tail")];
    expect(refresh(old, 4, [text("new")], 2)).toEqual({ start: 2, blocks: [range(2, 4), text("new")] });
    expect(refresh([range(0, 8), text("old")], 8, [text("new")])).toEqual({ start: 0, blocks: [range(0, 8), text("new")] });
  });

  test("work loaded from inside a run replaces only its suffix", () => {
    const old = range(0, 5);
    const tail = [result("last"), text("done")];
    expect(refresh([old, text("done")], 4, tail)).toEqual({ start: 0, blocks: [range(0, 4), ...tail] });
    expect(old).toEqual(range(0, 5));
  });

  test("does not join a replacement answer onto the work of the previous turn", () => {
    const tail = [text("new")];
    expect(refresh([text("stale"), text("old")], 1, tail, 0, 11, 12)).toEqual({ start: 1, blocks: tail });
  });

  test("folding again at the same cursor only restores work from this reply", () => {
    const tail = [result("current"), text("corrected")];
    const loaded = [result("current"), text("draft")];
    expect(refresh(loaded, 4, tail, 4, 1, 2, true)).toEqual({ start: 4, blocks: tail });
    expect(refresh([result("previous")], 4, tail, 4, 1, 1, true)).toEqual({ start: 4, blocks: tail });
    expect(refresh(loaded, 4, tail, 4, 1, 1, true)).toEqual({ start: 0, blocks: [range(0, 4), ...tail] });
  });

  for (const clock of [undefined, 42]) test(`checks overlapping tool identities with clock ${clock}`, () => {
    const tail = [result("new"), text("corrected")];
    const old = [text("before"), result("old"), text("draft")];
    expect(refresh(old, 3, tail, 2, clock)).toEqual({ start: 3, blocks: tail });
    expect(refresh([text("before"), result("new"), text("draft")], 3, tail, 2, clock))
      .toEqual({ start: 2, blocks: [text("before"), ...tail] });
    expect(refresh([text("before")], 3, tail, 2, clock)).toEqual({ start: 2, blocks: [text("before"), ...tail] });
  });
});
