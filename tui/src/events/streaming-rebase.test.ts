import { expect, test } from "bun:test";
import { handleEvent, type DaemonActions } from "../events";
import type { Block } from "../messages";
import type { Event } from "../protocol";
import { clearPendingAI, createInitialState } from "../state";
import { commitPendingAISegment, subtractPartialCommittedBlocks } from "./pending-ai";

const daemon: DaemonActions = {
  subscribe() {}, unsubscribe() {}, sendMessage() {}, setSystemInstructions() {}, loadToolOutputs() {},
};

const convId = "stream";
const turn = { convId, provider: "openai" as const, model: "gpt-5.5", startedAt: 100 };
const metadata = { startedAt: turn.startedAt, model: turn.model, tokens: 5, endedAt: null };

// A tool round leaves the daemon accumulator at onRoundComplete without a
// corresponding stream event. It moves out of the TUI tail with the next page.
for (const source of ["history_updated", "conversation_loaded", "reconnect"] as const) {
  for (const stop of ["interrupt", "complete"] as const) {
    test(`${source} shows each committed round once through retry and ${stop}`, () => {
      const state = createInitialState();
      state.convId = convId;
      let seq = 0;
      const send = (event: Event) => handleEvent(structuredClone(event), state, daemon);
      const committed: Block[] = [];
      const visible: Block[] = [];
      function check(...tail: Block[]) {
        const history = state.messages.flatMap(m => m.role === "assistant" ? m.blocks : []);
        expect([...history, ...(state.pendingAI?.blocks ?? [])]).toEqual([...visible, ...tail]);
      }

      send({ type: "streaming_started", ...turn, snapshotKind: "start", streamSeq: ++seq });
      for (const toolCallId of ["a", "b"]) {
        const call = { type: "tool_call" as const, toolCallId, toolName: "read", input: {}, summary: "Read" };
        const result = { type: "tool_result" as const, toolCallId, toolName: "read", output: "ok", isError: false };
        send({ ...call, convId, streamSeq: ++seq });
        send({ ...result, convId, streamSeq: ++seq });
        committed.push(call, result);
        visible.push(call, result);
        check();

        const compact = committed.map(block => block.type === "tool_result"
          ? { ...block, output: "", toolName: "" } : block);
        const page = {
          convId, historyStartIndex: 0, historyStartUserIndex: 0, historyTotalEntries: 1, hasOlderHistory: false,
          entries: [{ type: "ai" as const, blocks: compact, metadata: { ...metadata, endedAt: 200 } }],
          pendingAI: { blocks: [], blockOffset: committed.length, metadata },
          contextTokens: null, toolOutputsIncluded: false,
        };
        if (source === "history_updated") {
          send({ type: source, ...page });
        } else {
          if (source === "reconnect") {
            clearPendingAI(state);
            // Only this round’s local tool output was lost with the connection.
            visible[visible.length - 1] = compact[compact.length - 1];
          }
          send({ type: "conversation_loaded", ...page, provider: turn.provider, model: turn.model, effort: "high", fastMode: false });
          // history-push clients already got the blocks with the page.
          send({ type: "streaming_started", ...turn, snapshotKind: "catchup", blockOffset: committed.length, streamSeq: seq });
        }
        check();
        expect(state.pendingAIBlockOffset).toBe(committed.length);
      }

      send({ type: "text_chunk", convId, text: "discard", streamSeq: ++seq });
      check({ type: "text", text: "discard" });
      send({ type: "stream_retry", convId, attempt: 1, maxAttempts: 3, delaySec: 1, errorMessage: "retry", streamSeq: ++seq });
      check();
      const reply = { type: "text" as const, text: "reply" };
      send({ type: "text_chunk", convId, text: reply.text, streamSeq: ++seq });
      check(reply);
      if (stop === "interrupt") {
        send({ type: "system_message", convId, text: "✗ Interrupted", color: "error", streamSeq: ++seq });
        send({ type: "streaming_stopped", convId, persistedBlocks: [...committed, reply], streamSeq: ++seq });
      } else {
        send({ type: "message_complete", convId, blocks: [...committed, reply], endedAt: 300, tokens: 10, streamSeq: ++seq });
        send({ type: "streaming_stopped", convId, streamSeq: ++seq });
      }
      check(reply);
      expect(state.pendingAI).toBeNull();
    });
  }
}

for (const stop of ["complete", "interrupt"] as const) {
  for (const missed of ["tool_call", "tool_result"] as const) {
    test(`${stop} fills a missed ${missed} inside a round already split off by a retry`, () => {
      const state = createInitialState();
      state.convId = convId;
      let seq = 0;
      const send = (event: Event) => handleEvent(structuredClone(event), state, daemon);
      const calls = ["a", "b"].map(toolCallId => ({
        type: "tool_call" as const, toolCallId, toolName: "read", input: {}, summary: "Read",
      }));
      const results = ["a", "b"].map(toolCallId => ({
        type: "tool_result" as const, toolCallId, toolName: "read", output: toolCallId, isError: false,
      }));
      const round = [...calls, ...results];
      const prefix = [{ type: "text" as const, text: "already loaded" }];
      state.messages.push({ role: "assistant", blocks: structuredClone(prefix), metadata: null });
      send({ type: "streaming_started", ...turn, snapshotKind: "start", blockOffset: prefix.length, streamSeq: ++seq });
      for (const block of round) {
        ++seq;
        if (block.type === missed && block.toolCallId === "a") continue;
        send({ ...block, convId, streamSeq: seq });
      }
      send({ type: "stream_retry", convId, attempt: 1, maxAttempts: 3, delaySec: 1, errorMessage: "retry", streamSeq: ++seq });
      send({ type: "text_chunk", convId, text: "partial", streamSeq: ++seq });
      const reply = { type: "text" as const, text: "final" };
      const blocks = [...prefix, ...round, reply];
      if (stop === "complete") {
        send({ type: "message_complete", convId, blocks, endedAt: 300, tokens: 10, streamSeq: ++seq });
        send({ type: "streaming_stopped", convId, streamSeq: ++seq });
      } else {
        send({ type: "system_message", convId, text: "✗ Interrupted", color: "error", streamSeq: ++seq });
        send({ type: "streaming_stopped", convId, persistedBlocks: blocks, streamSeq: ++seq });
      }
      expect(state.messages.flatMap(m => m.role === "assistant" ? m.blocks : [])).toEqual(blocks);
      expect(state.messages[1]).toMatchObject({ role: "assistant", blocks: round });
      expect(state.messages[2]).toMatchObject({ role: "system" });
      expect(state.messages[3]).toMatchObject({ role: "assistant", blocks: [reply] });
      expect(state.pendingAI).toBeNull();
    });
  }
}

for (const conflict of ["detached", "changed"] as const) {
  test(`a ${conflict} second segment prevents a partial repair of the first`, () => {
    const state = createInitialState();
    const canonical: Block[] = [];
    for (const toolCallId of ["a", "b"]) {
      const result = { type: "tool_result" as const, toolCallId, toolName: "read", output: toolCallId, isError: false };
      state.pendingAI = { role: "assistant", blocks: [result], metadata };
      const segment = commitPendingAISegment(state)!;
      state.messages.push(conflict === "detached" && toolCallId === "b" ? structuredClone(segment) : segment);
      canonical.push({ type: "tool_call", toolCallId, toolName: "read", input: {}, summary: "Read" }, {
        ...result, toolCallId: conflict === "changed" && toolCallId === "b" ? "different" : toolCallId,
      });
    }
    const original = structuredClone(state.messages);
    expect(subtractPartialCommittedBlocks(state, canonical)).toEqual(canonical);
    expect(state.messages).toEqual(original);
  });
}

test("a shorter snapshot at the same offset still keeps local progress", () => {
  const state = createInitialState();
  state.convId = convId;
  handleEvent({ type: "streaming_started", ...turn, snapshotKind: "start" }, state, daemon);
  handleEvent({ type: "text_chunk", convId, text: "progress" }, state, daemon);
  handleEvent({
    type: "history_updated", convId, contextTokens: null, toolOutputsIncluded: false, entries: [],
    pendingAI: { blocks: [{ type: "text", text: "pro" }], blockOffset: 0, metadata },
  }, state, daemon);
  expect(state.pendingAI?.blocks).toEqual([{ type: "text", text: "progress" }]);
});
