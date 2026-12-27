import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as conversations from "../conversations";
import { sqliteConversationStorePath } from "../persistence";
import { refuseWrites } from "../slow-disk-test-helper";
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

test.each(["policy", "child notice", "new parent notice"])("a refused %s after reparent reports the move and still tells the other recipients", async mode => {
  const runtime = createExocortexToolRuntime({
    server: { broadcast() {}, sendToSubscribers() {}, hasSubscribers: () => false } as never,
    runTurn: async () => { throw new Error("unexpected turn"); },
  });
  const ids = Array.from({ length: 5 }, () => conversations.generateId());
  const [caller, old, manager, first, second] = ids;
  for (const id of ids) conversations.create(id, "openai", "gpt-6.3-astra");
  for (const child of [first, second]) conversations.setSubagentPolicy(child, {
    parentConversationId: old, allowEdits: true, parentSystemInstructions: "", depth: 1,
  });
  conversations.setActiveJob(first, new AbortController(), Date.now());
  conversations.flushAll();
  await Promise.all(ids.map(id => conversations.saved(id)));
  const refused = mode === "new parent notice" ? manager : first;
  const path = sqliteConversationStorePath();
  const restore = mode === "policy"
    ? refuseWrites(path, "UPDATE ON conversations", `NEW.id='${refused}'`)
    : refuseWrites(path, "INSERT ON queued_messages", `NEW.conversation_id='${refused}'`);
  try {
    const reply = await runtime.execute({ reparent: { conversations: [first, second], parent: manager } }, caller);
    expect(reply.isError, reply.output).toBe(false);
    const result = JSON.parse(reply.output);
    expect(result.status).toBe(mode === "policy" ? "moved_in_memory" : "moved");
    expect(result.warning).toContain(refused);
    if (mode === "policy") expect(result.warning).toContain("lost on restart");
    else expect(result.warning).toContain("notify");
    if (mode === "new parent notice") expect(result.note).not.toContain("has been told");
    for (const child of [first, second]) {
      expect(conversations.getPolicyMetadata(child)?.subagentPolicy?.parentConversationId).toBe(manager);
      expect(conversations.getIndexedSummary(child)?.parentConversationId).toBe(manager);
    }
    expect(conversations.countQueuedMessages(first)).toBe(mode === "child notice" ? 0 : 1);
    expect(conversations.countQueuedMessages(manager)).toBe(mode === "new parent notice" ? 0 : 1);
    expect(conversations.countQueuedMessages(old)).toBe(1);
    // Inspect the committed rows before allowing a retry.
    const db = new Database(path, { readonly: true });
    try {
      const owner = db.query<{ parent: string }, [string]>(
        "SELECT json_extract(subagent_policy_json, '$.parentConversationId') AS parent FROM conversations WHERE id=?",
      );
      expect(owner.get(first)?.parent).toBe(mode === "policy" ? old : manager);
      expect(owner.get(second)?.parent).toBe(manager);
      expect(db.query("SELECT id FROM queued_messages WHERE conversation_id=?").get(old)).not.toBeNull();
    } finally { db.close(); }
  } finally {
    restore();
    conversations.clearActiveJob(first);
    conversations.flushAll();
    await Promise.all(ids.map(id => conversations.saved(id)));
    for (const id of ids) conversations.remove(id);
  }
});
