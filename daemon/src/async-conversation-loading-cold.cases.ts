import { afterEach, expect, test } from "bun:test";
import * as convStore from "./conversations";
import * as persistence from "./persistence";
import { stopConversationLoader } from "./conversation-loader";
import { isRealUserMessage } from "./messages";
import { orchestrateSendMessage, orchestrateGoalCycle } from "./orchestrator";
import { cancelDeferredChronoSleep, configureChronoService, deferChronoSleep, interruptDeferredChronoSleep, listDeferredChronoSleeps, startChronoService, stopChronoService } from "./chrono-service";
import type { streamMessage } from "./api";
import { cleanupAsyncLoadingCase, ids, seed, server, response, callbacks } from "./async-conversation-loading-test-helpers";
import { withoutChatId } from "./chat-id-test-helpers";

convStore.requireAsyncConversationLoading();
afterEach(cleanupAsyncLoadingCase);

test("an unwound conversation gone cold is deleted, alone or with its folder, without loading", async () => {
  const alone = seed();
  const inFolder = seed();
  for (const id of [alone, inFolder]) expect((await convStore.unwindTo(id, 1, `cold-delete-${id}`))?.status).toBe("applied");
  const kept = persistence.load(alone)!.messages;
  const folder = convStore.createFolder(`cold unwound ${Date.now()}`, null, [{ type: "conversation", id: inFolder }])!;
  convStore.conversationCacheInternalsForTest.evictClean();
  for (const id of [alone, inFolder]) {
    expect(convStore.getCached(id)).toBeUndefined();
    expect(persistence.hasConversationUnwindReceipt(id)).toBe(true);
  }

  expect(convStore.remove(alone)).toBe(true);
  expect(convStore.hasConversation(alone)).toBe(false);
  expect(persistence.hasConversationUnwindReceipt(alone)).toBe(false);
  expect(convStore.deleteFolder(folder.id)).toBe(true);
  expect(convStore.hasConversation(inFolder)).toBe(false);
  expect(convStore.getCached(alone) ?? convStore.getCached(inFolder)).toBeUndefined();

  expect((await convStore.undoDeleteAsync())?.type).toBe("sidebar_state");
  expect(convStore.getSummary(inFolder)?.folderId).toBe(folder.id);
  expect((await convStore.undoDeleteAsync())?.type).toBe("conversation");
  expect(persistence.load(alone)!.messages).toEqual(kept);
});

test("undoing a folder unwrap restores every child without warming the cache", async () => {
  const first = seed();
  const second = seed();
  const folder = convStore.createFolder("unwrap fixture")!;
  expect(convStore.moveConversationToFolder(first, folder.id)).toBe(true);
  expect(convStore.moveConversationToFolder(second, folder.id)).toBe(true);
  expect(convStore.deleteFolder(folder.id, "unwrap")).toBe(true);
  convStore.conversationCacheInternalsForTest.evictClean();
  convStore.conversationCacheInternalsForTest.setLimits({ maxEntries: 1, maxFileBytes: Number.MAX_SAFE_INTEGER });
  try {
    expect(await convStore.undoDeleteAsync()).not.toBeNull();
    expect(convStore.getIndexedSummary(first)?.folderId).toBe(folder.id);
    expect(convStore.getIndexedSummary(second)?.folderId).toBe(folder.id);
    expect(convStore.getCached(first)).toBeUndefined();
    expect(convStore.getCached(second)).toBeUndefined();
  } finally {
    convStore.conversationCacheInternalsForTest.resetLimits();
    convStore.deleteFolder(folder.id, "unwrap", false);
  }
});

test("undoing a folder delete stores its instructions again, also after a restart before the undo", async () => {
  for (const mode of ["recursive", "unwrap"] as const) {
    const parent = convStore.createFolder(`rules ${mode}`)!;
    const child = convStore.createFolder("nested rules", parent.id)!;
    expect(convStore.setFolderInstructions(parent.id, "Write in Spanish.")).toBe(true);
    expect(convStore.setFolderInstructions(child.id, "Include references.")).toBe(true);
    const before = convStore.getEffectiveFolderInstructions(child.id);
    expect(convStore.deleteFolder(parent.id, mode)).toBe(true);
    // Redo deletes it again: that entry's undo must bring them back, too.
    for (const step of [convStore.undoDeleteAsync, convStore.redoDeleteAsync, convStore.undoDeleteAsync]) {
      convStore.loadFromDisk(); // what startup reads
      expect((await step())?.type).toBe("sidebar_state");
    }
    convStore.loadFromDisk();
    expect(convStore.getEffectiveFolderInstructions(child.id)).toBe(before);
    convStore.deleteFolder(parent.id, "recursive", false);
  }
});

test("undo and redo of a cold rename or mark apply without loading, and older entries stay reachable", async () => {
  const a = seed();
  const b = seed();
  convStore.conversationCacheInternalsForTest.evictClean();
  const titleB = convStore.getSummary(b)!.title;
  expect(convStore.rename(b, "B renamed")).toBe(true);
  expect(convStore.mark(a, true)).toBe(true);
  expect((await convStore.undoDeleteAsync())?.type).toBe("sidebar_state");
  expect(convStore.getSummary(a)?.marked).toBe(false);
  expect((await convStore.undoDeleteAsync())?.type).toBe("sidebar_state");
  expect(convStore.getSummary(b)?.title).toBe(titleB);
  expect(convStore.getCached(a)).toBeUndefined();
  expect(convStore.getCached(b)).toBeUndefined();
  expect((await convStore.redoDeleteAsync())?.type).toBe("sidebar_state");
  expect(convStore.getSummary(b)?.title).toBe("B renamed");
  expect((await convStore.getAsync(b))!.title).toBe("B renamed");
});

test("a deleted conversation's slow-to-stop turn never touches it after undo and a new turn", async () => {
  const id = seed();
  // The provider can finish a tool round while it is handling cancellation.
  // Hold it until the next turn has begun streaming under the same id.
  const started = Promise.withResolvers<void>();
  const finishRound = Promise.withResolvers<void>();
  const slow: typeof streamMessage = async (_p, _m, _model, cb) => {
    started.resolve();
    await finishRound.promise;
    cb.onText("late output");
    cb.onProviderRound?.({
      blocks: [], outputTokens: 1,
      messages: [
        { role: "assistant", content: [{ type: "tool_use", id: "late", name: "bash", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "late", content: "done" }] },
      ],
    });
    throw Object.assign(new Error("aborted"), { name: "AbortError" });
  };
  const first = orchestrateSendMessage(server() as never, null, undefined, id, "first", Date.now(), callbacks(slow));
  await started.promise;
  expect(convStore.remove(id)).toBe(true);
  expect((await convStore.undoDeleteAsync())?.type).toBe("conversation");

  const streaming = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const held: typeof streamMessage = async (_p, _m, _model, cb) => {
    cb.onText("second");
    streaming.resolve();
    await release.promise;
    return response("second answer");
  };
  const second = orchestrateSendMessage(server() as never, null, undefined, id, "second", Date.now(), callbacks(held));
  await streaming.promise;
  const secondJob = convStore.getActiveJob(id);
  expect(secondJob).toBeDefined();
  const seq = convStore.getStreamSeq(id);
  finishRound.resolve();
  const interrupted = await first;
  const live = convStore.getTurnCatchup(id);
  const job = convStore.getActiveJob(id);
  release.resolve();
  expect((await second).ok).toBe(true);
  expect(interrupted.aborted).toBe(true);
  expect(job).toBe(secondJob);
  const tail = (await convStore.getAsync(id))!.messages.slice(-3).map(m => [m.role, typeof m.content === "string" ? withoutChatId(m.content) : "blocks"]);
  // "first" was saved before the delete; nothing of turn 1's was written after it.
  expect(tail).toEqual([["user", "first"], ["user", "second"], ["assistant", "blocks"]]);
  expect(live?.blocks).toEqual([{ type: "text", text: "second" }]);
  expect(live?.streamSeq).toBe(seq);
});

test("a turn in a subagent whose parent is cold loads the parent instead of failing", async () => {
  const parent = seed();
  const child = seed();
  await convStore.getAsync(child);
  convStore.setSubagentPolicy(child, { parentConversationId: parent, allowEdits: false, parentSystemInstructions: "" });
  convStore.conversationCacheInternalsForTest.evictClean();
  expect(convStore.getCached(parent)).toBeUndefined();
  expect(convStore.getCached(child)).toBeUndefined();

  const outcome = await orchestrateSendMessage(
    server() as never, null, undefined, child, "[chrono wake: chrono:test]\ncheck the run", Date.now(),
    callbacks(async () => response("checked")), undefined, { automation: { kind: "chrono_wake", sourceId: "chrono:test" } },
  );

  expect(outcome.error).toBeUndefined();
  expect(outcome.ok).toBe(true);
  const stored = persistence.load(child)!.messages;
  expect(stored.some(message => message.role === "system" && String(message.content).startsWith("✗"))).toBe(false);
  expect(stored.some(message => isRealUserMessage(message) && String(message.content).includes("check the run"))).toBe(true);
});

/** A conversation holding an unanswered Chrono sleep call, gone cold as after a restart. */
async function seedColdSleeper(toolCallId: string): Promise<string> {
  const id = seed();
  await convStore.getAsync(id);
  convStore.appendMessages(id, [{
    role: "assistant",
    content: [{ type: "tool_use", id: toolCallId, name: "chrono", input: { action: "sleep", duration: "10m" } }],
    metadata: null,
  }]);
  convStore.conversationCacheInternalsForTest.evictClean();
  expect(convStore.getCached(id)).toBeUndefined();
  return id;
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for the condition");
    await Bun.sleep(5);
  }
}

test("a deferred Chrono sleep ending on a cold conversation loads it, attaches its result and replays", async () => {
  const id = await seedColdSleeper("cold-sleep-elapsed");
  let replayed = false;
  configureChronoService(null, () => { replayed = true; });
  await startChronoService();
  try {
    const durationMs = 10 * 60_000;
    expect(deferChronoSleep({ conversationId: id, toolCallId: "cold-sleep-elapsed", startedAt: Date.now() - durationMs + 20, durationMs }).error).toBeUndefined();
    await until(() => replayed && listDeferredChronoSleeps(id).length === 0);
    expect(convStore.hasToolBlock(id, "tool_result", "cold-sleep-elapsed")).toBe(true);
  } finally {
    stopChronoService();
    configureChronoService(null);
  }
});

test("cancelling a cold conversation's deferred sleep answers at once and attaches the result after loading", async () => {
  const id = await seedColdSleeper("cold-sleep-stop");
  let replayed = false;
  const historyChanged: string[] = [];
  configureChronoService(null, () => { replayed = true; }, changed => { historyChanged.push(changed); });
  await startChronoService();
  try {
    expect(deferChronoSleep({ conversationId: id, toolCallId: "cold-sleep-stop", startedAt: Date.now(), durationMs: 10 * 60_000 }).error).toBeUndefined();
    expect(cancelDeferredChronoSleep(id)).toBe(true);
    expect(convStore.getCached(id)).toBeUndefined();
    await until(() => listDeferredChronoSleeps(id).length === 0);
    expect(convStore.hasToolBlock(id, "tool_result", "cold-sleep-stop")).toBe(true);
    expect(historyChanged).toEqual([id]);
    expect(replayed).toBe(false);
  } finally {
    stopChronoService();
    configureChronoService(null);
  }
});

test("a user turn right after a cold Stop finds the cancelled sleep's result already attached", async () => {
  const id = await seedColdSleeper("cold-sleep-stop-turn");
  // The scheduler is not running here: the turn has to attach the result itself.
  expect(deferChronoSleep({ conversationId: id, toolCallId: "cold-sleep-stop-turn", startedAt: Date.now(), durationMs: 10 * 60_000 }).error).toBeUndefined();
  expect(cancelDeferredChronoSleep(id)).toBe(true);
  expect(convStore.hasToolBlock(id, "tool_result", "cold-sleep-stop-turn")).toBe(false);
  await convStore.getAsync(id);
  expect(interruptDeferredChronoSleep(id)).toBeNull();
  expect(convStore.hasToolBlock(id, "tool_result", "cold-sleep-stop-turn")).toBe(true);
  expect(listDeferredChronoSleeps(id)).toEqual([]);
});

test("Stop can persist a cold active-goal pause without loading its history", async () => {
  const id = seed();
  await convStore.getAsync(id);
  convStore.setGoal(id, "continue");
  convStore.conversationCacheInternalsForTest.evictClean();
  let calls = 0;
  const pending = orchestrateGoalCycle(server() as never, id, callbacks(async () => { calls++; return response("wrong"); }));
  convStore.clearStreamHandoff(id);
  expect(convStore.updateGoalStatus(id, "paused", { reason: "Paused by user." })?.status).toBe("paused");
  expect(convStore.getCached(id)).toBeUndefined();
  expect((await pending).ok).toBe(false);
  expect(calls).toBe(0);
  expect(persistence.load(id)?.goal?.status).toBe("paused");
});

test("pinned cache owners survive cache pressure and dirty window paging stays indexed", async () => {
  const id = seed({ largeOutputs: true });
  const conv = (await convStore.getAsync(id))!;
  const release = convStore.pinConversationCache(id);
  convStore.conversationCacheInternalsForTest.evictClean();
  expect(convStore.getCached(id)).toBe(conv);
  conv.lastContextTokens = 42;
  convStore.markContextAttributionDirty(id);
  expect(convStore.getStoredDisplayPage(id, 10)?.contextTokens).toBe(42);
  expect(convStore.getRenderSnapshot(id, false)).not.toBeNull();
  release();
  convStore.conversationCacheInternalsForTest.evictClean();
  expect(convStore.getCached(id)).toBeUndefined();
});

test("a context-attribution mark does not downgrade a pending full save", async () => {
  const id = `async-attribution-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  ids.push(id);
  convStore.create(id, "openai", "gpt-6.1-sol", "attribution fixture");
  convStore.appendMessages(id, [
    { role: "user", content: "hi", metadata: null },
    { role: "assistant", content: "hello", metadata: { startedAt: 1, endedAt: null, model: "gpt-6.1-sol", tokens: 0 } },
  ]);
  const conv = (await convStore.getAsync(id))!;
  // The aborted turn's reply is stamped and flushed later; a
  // context update lands in between.
  conv.messages[1].metadata = { ...conv.messages[1].metadata!, endedAt: 99 };
  convStore.markDirty(id);
  convStore.markContextAttributionDirty(id);
  convStore.flush(id);
  expect(persistence.load(id)!.messages[1].metadata?.endedAt).toBe(99);
});

test("commands on cold unwound conversations: delete_conversation and save_tool_instructions", async () => {
  const { createHandler } = await import("./handler");
  const sent: Array<{ type: string; reqId?: string; message?: string }> = [];
  const handle = createHandler({
    ...server(),
    sendTo: (_client: unknown, event: { type: string; reqId?: string; message?: string }) => { sent.push(event); return 0; },
    broadcastExcept() {}, subscribe() {}, unsubscribe() {}, setHiddenConversationFilter() {},
    onClientClosed: () => () => {}, broadcastSidebarStatePatched() {}, broadcastSidebarItemsReordered() {},
  } as never);
  const client = { id: "cold-commands", socket: { destroyed: false }, subscriptions: new Set(), capabilities: new Set() };
  const run = (command: Record<string, unknown>) => handle(client as never, command as never);
  try {
    const deleted = seed();
    const routed = seed();
    for (const id of [deleted, routed]) expect((await convStore.unwindTo(id, 1, `cold-command-${id}`))?.status).toBe("applied");
    convStore.conversationCacheInternalsForTest.evictClean();

    await run({ type: "delete_conversation", reqId: "delete", convId: deleted });
    expect(convStore.hasConversation(deleted)).toBe(false);
    // Empty edits stop at validation, after the route is known: nothing is written.
    await run({ type: "save_tool_instructions", reqId: "save", convId: routed, edits: [] });
    for (let i = 0; i < 100 && !sent.some(event => event.reqId === "save"); i++) await Bun.sleep(5);
    expect(sent.filter(event => event.type === "error")).toEqual([{ type: "error", reqId: "save", message: "Nothing to save" }]);
  } finally {
    await handle.stop();
  }
});

test("cold instruction lookups honor persisted pending text and clears without admitting the chat", async () => {
  const first = seed();
  const second = seed();
  await convStore.getFullAsync(second, "test");
  expect(convStore.setSystemInstructions(second, "stored")).toBe(true);
  convStore.conversationCacheInternalsForTest.evictClean();
  persistence.savePendingConversationInstructions(new Map([[first, "pending"], [second, ""]]));
  convStore.loadFromDisk();
  expect(await convStore.loadSystemInstructions(first)).toBe("pending");
  expect(await convStore.loadSystemInstructions(second)).toBe("");
  for (const id of [first, second]) expect(convStore.getCached(id)).toBeUndefined();
  expect(convStore.remove(second)).toBe(true);
  expect(await convStore.loadSystemInstructions(second)).toBeNull();
});

test("load_instructions stays cold and follows same-chat save order even when commands arrive together", async () => {
  const { createHandler } = await import("./handler");
  const sent: Array<{ type: string; reqId?: string; conversation?: string }> = [];
  const handle = createHandler({
    ...server(),
    sendTo: (_client: unknown, event: typeof sent[number]) => { sent.push(event); return 0; },
    broadcastExcept() {}, subscribe() {}, unsubscribe() {}, setHiddenConversationFilter() {},
    onClientClosed: () => () => {}, broadcastSidebarStatePatched() {}, broadcastSidebarItemsReordered() {},
  } as never);
  const client = { id: "instruction-commands", socket: { destroyed: false }, subscriptions: new Set(), capabilities: new Set() };
  const id = seed();
  const load = (reqId: string, convId = id) => handle(client as never, { type: "load_instructions", reqId, convId });
  const save = (reqId: string, text: string) => handle(client as never, { type: "set_system_instructions", reqId, convId: id, text });
  try {
    await load("missing", "absent-conversation");
    expect(sent.shift()).toMatchObject({ type: "error", reqId: "missing" });
    await load("empty");
    expect(sent.shift()).toMatchObject({ type: "instructions_loaded", reqId: "empty", conversation: "" });
    expect(convStore.getCached(id)).toBeUndefined();
    await Promise.all([load("before"), save("set", "new"), load("after"), save("clear", ""), load("cleared")]);
    expect(sent.map(event => [event.reqId, event.type, event.conversation])).toEqual([
      ["before", "instructions_loaded", ""], ["set", "ack", undefined], ["after", "instructions_loaded", "new"],
      ["clear", "ack", undefined], ["cleared", "instructions_loaded", ""],
    ]);
  } finally {
    await handle.stop();
  }
});

test("a cold instruction snapshot superseded before delivery is retried without admitting a runtime", async () => {
  const id = `instruction-change-${Date.now()}`;
  ids.push(id);
  convStore.create(id, "openai", "gpt-6.1-sol");
  convStore.setSystemInstructions(id, "before");
  convStore.conversationCacheInternalsForTest.evictClean();
  const replacement = persistence.load(id)!;
  replacement.messages[0].content = "after";
  stopConversationLoader();
  const NativeWorker = globalThis.Worker;
  let replies = 0;
  // Change durable history after the worker has captured its read token but
  // before the RPC continuation can consume it. No timing race or sleep.
  globalThis.Worker = class extends NativeWorker {
    constructor(...args: ConstructorParameters<typeof NativeWorker>) {
      super(...args);
      this.addEventListener("message", event => {
        if ("instructions" in event.data && ++replies === 1) persistence.save(replacement, { forceMessages: true });
      });
    }
  };
  try {
    expect(await convStore.loadSystemInstructions(id)).toBe("after");
    expect(replies).toBe(2);
    expect(convStore.getCached(id)).toBeUndefined();
  } finally {
    globalThis.Worker = NativeWorker;
    stopConversationLoader();
  }
});

test("a loaded copy still takes messages after its original is edited, rewritten or purged", async () => {
  const id = convStore.generateId();
  ids.push(id);
  convStore.create(id, "openai", "gpt-6.1-sol", "original");
  const toolRound = (tool: string) => [
    { role: "user" as const, content: `run ${tool}`, metadata: null },
    { role: "assistant" as const, content: [{ type: "tool_use" as const, id: tool, name: "exec_command", input: {} }], metadata: null },
    { role: "user" as const, content: [{ type: "tool_result" as const, tool_use_id: tool, content: `output of ${tool}, long enough to trim` }], metadata: null },
    { role: "assistant" as const, content: "done", metadata: null },
  ];
  convStore.appendMessages(id, ["one", "two", "three"].flatMap(toolRound));
  const copies = [(await convStore.clone(id))!.id, (await convStore.clone(id))!.id];
  ids.push(...copies);
  for (const copy of copies) await convStore.getAsync(copy);
  // Each of these deletes stored tool outputs the copies share.
  const edits: Array<[string, () => unknown]> = [
    ["edited", () => convStore.unwindTo(id, 2, "edit-original")],
    ["trimmed", async () => { await convStore.getFullAsync(id, "test"); return convStore.trimConversation(id, "toolresults", 1)?.changed; }],
    ["purged", () => convStore.purge(id)],
  ];
  for (const [text, edit] of edits) {
    expect(await edit()).toBeTruthy();
    for (const copy of copies) expect(convStore.appendMessages(copy, [{ role: "user", content: text, metadata: null }])).toBe(true);
  }
  for (const copy of copies) {
    expect(convStore.getToolOutputs(copy)?.map(tool => tool.toolCallId)).toEqual(["one", "two", "three"]);
    expect(persistence.load(copy)!.messages.slice(-3).map(message => message.content)).toEqual(["edited", "trimmed", "purged"]);
  }
});
