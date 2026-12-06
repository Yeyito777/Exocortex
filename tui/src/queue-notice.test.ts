import { describe, expect, test } from "bun:test";

import { handleEvent, type DaemonActions } from "./events";
import { createInitialState } from "./state";

const daemon: DaemonActions = {
  subscribe() {}, unsubscribe() {}, sendMessage() {}, setSystemInstructions() {}, loadToolOutputs() {},
};

const systemTexts = (state: ReturnType<typeof createInitialState>) =>
  state.messages.filter(message => message.role === "system").map(message => (message as { text: string }).text);

describe("queue_notice", () => {
  test("shows in the conversation it is about", () => {
    const state = createInitialState();
    state.convId = "a";
    handleEvent({ type: "queue_notice", queueId: "q", convId: "a", message: "Queued send failed: gone", level: "error" }, state, daemon);
    expect(systemTexts(state)).toEqual(["✗ Queued send failed: gone"]);
  });

  test("is not shown in another open conversation", () => {
    const state = createInitialState();
    state.convId = "a";
    handleEvent({ type: "queue_notice", queueId: "q", convId: "b", message: "Queued send failed: gone", level: "error" }, state, daemon);
    expect(systemTexts(state)).toEqual([]);
  });

  test("without a conversation it shows wherever the user is", () => {
    const state = createInitialState();
    state.convId = "a";
    handleEvent({ type: "queue_notice", queueId: "q", message: "Queued send failed: gone", level: "warning" }, state, daemon);
    expect(systemTexts(state)).toEqual(["✗ Queued send failed: gone"]);
  });
});
