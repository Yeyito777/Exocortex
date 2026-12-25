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

for (const interruption of ["abort", "new child"] as const) {
  test(`reparent leaves the tree untouched on ${interruption} during a cold load`, async () => {
    const runtime = createExocortexToolRuntime({
      server: { broadcast() {}, sendToSubscribers() {} } as never,
      runTurn: async () => { throw new Error("unexpected turn"); },
    });
    const cache = conversations.conversationCacheInternalsForTest;
    const controller = new AbortController();
    const tag = interruption === "abort" ? "abort" : "join";
    const root = `root-${tag}`, target = `target-${tag}`, destination = `destination-${tag}`;
    const policy = { parentConversationId: root, allowEdits: true, parentSystemInstructions: "", depth: 1 };
    try {
      for (const id of [root, target, destination]) conversations.create(id, "openai", "gpt-6.3-astra");
      conversations.setSubagentPolicy(target, policy);
      conversations.flushAll();
      cache.evictClean();
      await conversations.getAsync(root);
      await conversations.getAsync(destination);
      const move = runtime.execute({ reparent: { conversations: [target], parent: destination } }, root, controller.signal);
      // Let execute resume after reading the warm caller. The destination
      // is now pinned and target still needs an off-thread SQLite read.
      await Promise.resolve();
      cache.evictClean();
      expect(conversations.needsAsyncLoad(destination)).toBe(false);
      expect(conversations.needsAsyncLoad(target)).toBe(true);
      if (interruption === "abort") {
        controller.abort();
        await expect(move).rejects.toMatchObject({ name: "AbortError" });
      } else {
        conversations.create("new-child", "openai", "gpt-6.3-astra");
        conversations.setSubagentPolicy("new-child", { ...policy, parentConversationId: target, depth: 2 });
        expect((await move).output).toContain("tree changed");
      }
      expect(conversations.getPolicyMetadata(target)?.subagentPolicy?.parentConversationId).toBe(root);
      cache.evictClean();
      expect(conversations.needsAsyncLoad(destination)).toBe(true);
    } finally {
      for (const id of ["new-child", target, destination, root]) conversations.remove(id);
    }
  });
}
