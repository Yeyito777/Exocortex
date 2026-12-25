import { expect, test } from "bun:test";
import * as conversations from "../conversations";
import { createExocortexToolRuntime } from "../exocortex-tool-runtime";

conversations.requireAsyncConversationLoading();

test("reparent loads the entire move before applying it, even under cache pressure", async () => {
  const runtime = createExocortexToolRuntime({
    server: { broadcast() {}, sendToSubscribers() {} } as never,
    runTurn: async () => { throw new Error("unexpected turn"); },
  });
  const create = (id: string, parent?: string, depth = 1) => {
    conversations.create(id, "openai", "gpt-6.3-astra");
    if (parent) conversations.setSubagentPolicy(id, {
      parentConversationId: parent, allowEdits: true, parentSystemInstructions: "", depth,
    });
    return id;
  };
  const caller = create("caller");
  const manager = create("manager");
  conversations.setSystemInstructions(manager, "New project rules");
  const first = create("first", caller);
  const lead = create("lead", caller);
  const lane = create("lane", lead, 2);
  conversations.flushAll();
  const cache = conversations.conversationCacheInternalsForTest;
  cache.evictClean();
  expect(conversations.needsAsyncLoad(lane)).toBe(true);
  cache.setLimits({ maxEntries: 1, maxFileBytes: Number.MAX_SAFE_INTEGER });
  try {
    const response = await runtime.execute({ reparent: { conversations: [first, lead], parent: manager } }, caller);
    expect(response.isError, response.output).toBe(false);
    conversations.flushAll();
    cache.evictClean();
    for (const id of [first, lead]) {
      const child = await conversations.getAsync(id);
      expect(child?.subagentPolicy).toMatchObject({
        parentConversationId: manager, depth: 1, parentSystemInstructions: expect.stringContaining("New project rules"),
      });
    }
    expect((await conversations.getAsync(lane))?.subagentPolicy).toMatchObject({ parentConversationId: lead, depth: 2 });
  } finally {
    cache.resetLimits();
    for (const id of [lane, lead, first, manager, caller]) conversations.remove(id);
  }
});
