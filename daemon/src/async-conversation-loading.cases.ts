import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { sqliteConversationStorePath } from "./sqlite-conversation-store";
import * as convStore from "./conversations";
import * as persistence from "./persistence";
import { prepareArchiveHashes } from "./conversation-loader";
import { archiveWindow, isArchivedMessage } from "./conversation-window";
import { createConversation, createStoredUserContextCheckpoint, currentReplayHistoryPrefix, historyPrefixHash, isRealUserMessage, type StoredMessage } from "./messages";
import { buildConversationApiContext } from "./context-compaction";
import { orchestrateCompactConversation, orchestrateReplayConversation } from "./orchestrator";
import type { streamMessage } from "./api";
import { cleanupAsyncLoadingCase, ids, seed, server, response, callbacks, send } from "./async-conversation-loading-test-helpers";
import { withoutChatId } from "./chat-id-test-helpers";

convStore.requireAsyncConversationLoading();
afterEach(cleanupAsyncLoadingCase);

test("startup repairs duplicate sort orders without loading the conversations", () => {
  const chats = ["a", "b", "pinned"].map(name => {
    const chat = createConversation(`duplicate-${name}`, "openai", "gpt-6.1-sol", 42, name);
    ids.push(chat.id);
    chat.pinned = name === "pinned";
    chat.messages.push({ role: "user", content: name, metadata: null });
    persistence.save(chat);
    return chat;
  });
  persistence.settleSaves();
  expect(convStore.loadFromDisk().deduplicatedSortOrders).toBe(1);
  persistence.settleSaves();
  for (const [i, chat] of chats.entries()) {
    expect(convStore.getCached(chat.id)).toBeUndefined();
    const sortOrder = i === 1 ? 42.001 : 42;
    expect(convStore.getIndexedSummary(chat.id)?.sortOrder).toBe(sortOrder);
    expect(persistence.load(chat.id)).toMatchObject({
      sortOrder, pinned: chat.pinned, updatedAt: chat.updatedAt, messages: chat.messages,
    });
  }
  expect(convStore.loadFromDisk().deduplicatedSortOrders).toBe(0);
});

test("native checkpoints and appended provider data count toward the resident cache limit", async () => {
  const checkpoint = seed();
  const chat = persistence.load(checkpoint)!;
  const opaque = "x".repeat(16_384);
  chat.activeContext = {
    ...chat.activeContext!,
    messages: [{ role: "assistant", content: [], providerData: { openai: { compactionItems: [{ encryptedContent: opaque }] } } }],
  };
  persistence.save(chat);
  persistence.settleSaves();
  const cache = convStore.conversationCacheInternalsForTest;
  cache.evictClean();
  const other = "cache-reasoning";
  ids.push(other);
  try {
    const loaded = (await convStore.getAsync(checkpoint))!;
    expect(archiveWindow(loaded.messages)?.sparse).toBeDefined();
    const tail = convStore.create(other, "openai", "gpt-6.1-sol");
    convStore.appendMessages(other, [{
      role: "assistant", content: "answer", metadata: null,
      providerData: { openai: { reasoningItems: [{ id: "item", encryptedContent: opaque, summaries: [] }] } },
    }]);
    persistence.settleSaves();
    cache.setLimits({ maxEntries: 8, maxFileBytes: 24_576 });
    expect(cache.snapshot().ids).toEqual([other]);
    expect(cache.snapshot().fileBytes).toBeGreaterThanOrEqual(opaque.length);
    delete tail.messages.at(-1)!.providerData;
    convStore.markDirty(other, "messages");
    convStore.flush(other);
    persistence.settleSaves();
    expect(cache.snapshot().fileBytes).toBeLessThan(opaque.length);
    expect((await convStore.getAsync(checkpoint))!.activeContext).toEqual(chat.activeContext);
    expect(cache.snapshot().ids).toEqual([other, checkpoint]);
  } finally { cache.resetLimits(); }
});

test("a chat's unread changes leave other rows alone and resume in marking order", async () => {
  const a = "unread-a", b = "unread-b", c = "unread-c";
  for (const id of [a, b, c]) {
    convStore.create(id, "openai", "gpt-6.1-sol");
    ids.push(id);
  }
  convStore.markUnread(b, 2);
  convStore.markUnread(a);
  persistence.settleSaves();
  const db = new Database(sqliteConversationStorePath());
  try {
    db.run("CREATE TABLE touched (id TEXT)");
    db.run("CREATE TRIGGER dropped AFTER DELETE ON unread_conversations BEGIN INSERT INTO touched VALUES (OLD.conversation_id); END");
    convStore.markUnread(c);
    convStore.markUnread(b);
    convStore.clearUnread(a);
    convStore.markUnread(a);
    persistence.settleSaves();
    expect(db.query("SELECT id FROM touched").all()).toEqual([{ id: a }]);
    expect(persistence.loadUnreadConversationIds()).toEqual([b, c, a]);
    expect(persistence.loadUnreadCounts()).toEqual({ [b]: 3 });
    convStore.loadFromDisk();
    expect(convStore.unreadCount(b)).toBe(3);
  } finally {
    db.run("DROP TRIGGER dropped");
    db.run("DROP TABLE touched");
    db.close();
  }
  expect(convStore.removeMany([a, b])).toEqual([a, b]);
  expect(persistence.loadUnreadConversationIds()).toEqual([c]);
  expect(persistence.loadUnreadCounts()).toEqual({});
  expect((await convStore.undoDeleteAsync())?.type).toBe("conversations");
  convStore.loadFromDisk();
  expect([a, b, c].map(convStore.unreadCount)).toEqual([0, 0, 1]);
  convStore.markUnread(a);
  expect((await convStore.redoDeleteAsync())?.type).toBe("sidebar_state");
  expect(persistence.loadUnreadConversationIds()).toEqual([c]);
  // A deleted row left behind by an older writer must not revive on undo.
  const stale = new Database(sqliteConversationStorePath());
  try {
    stale.run("INSERT INTO unread_conversations VALUES (?, 1)", [b]);
  } finally { stale.close(); }
  persistence.saveUnreadCounts({ [b]: 7, missing: 4 });
  convStore.loadFromDisk();
  expect(persistence.loadUnreadConversationIds({ includeDeleted: true })).toEqual([c]);
  expect(persistence.loadUnreadCounts()).toEqual({});
  expect((await convStore.undoDeleteAsync())?.type).toBe("conversations");
  expect([a, b, c].map(convStore.unreadCount)).toEqual([0, 0, 1]);
});

test("cold get coalesces and strict synchronous access cannot block IPC", async () => {
  const id = seed({ largeOutputs: true });
  expect(() => convStore.get(id)).toThrow(/asynchronous loading/);
  const [one, two] = await Promise.all([convStore.getAsync(id), convStore.getAsync(id)]);
  expect(one).toBe(two);
  expect(archiveWindow(one!.messages)?.sparse).toBeDefined();
  expect(one!.messages).toHaveLength(3);
  expect(convStore.get(id)).toBe(one);
});

test("cold paging, full compatibility snapshots, tool outputs and metadata dedupe need no canonical load", () => {
  const id = seed({ largeOutputs: true });
  // 64 archived tool rounds merge into one assistant entry. The compaction
  // status counts as a display entry, too, unlike the sidebar count.
  expect(convStore.getConversationInfo(id)).toMatchObject({ convId: id, title: "worker fixture", messageCount: 5 });
  expect(convStore.getCached(id)).toBeUndefined();
  expect(convStore.getStoredDisplayPage(id, 10)).not.toBeNull();
  expect(convStore.getRenderSnapshot(id, false)?.entries.length).toBeGreaterThan(0);
  expect(convStore.getToolOutputs(id, ["old-1"])).toEqual([{ toolCallId: "old-1", outputRef: "4", output: "x".repeat(16_384) }]);
  expect(convStore.hasToolBlock(id, "tool_use", "old-1", "exec_command")).toBe(true);
  expect(convStore.hasToolBlock(id, "tool_result", "old-1")).toBe(true);
  expect(convStore.getCached(id)).toBeUndefined();
});

test("sparse cached metadata dedupe and streaming boundaries retain absolute durable indices", async () => {
  const id = seed();
  const loaded = (await convStore.getAsync(id))!;
  expect(loaded.messages).toHaveLength(3);
  expect(await convStore.askOffThread("hasMessageMetadata", id, { queueEntryId: "archived-queue" })).toBe(true);
  expect(await convStore.askOffThread("hasMessageMetadata", id, { queueEntryId: "absent" })).toBe(false);
  const outcome = await send(id, "after sparse load", async () => {
    expect(convStore.getStreamingCommittedMessageCount(id)).toBe(persistence.load(id)!.messages.length);
    return response("after sparse response");
  });
  expect(outcome.ok, outcome.error).toBe(true);
  const canonical = persistence.load(id)!;
  expect(convStore.getStoredDisplayPage(id, 1)!.storedMessageCount).toBe(canonical.messages.length);
});

test("Stop during cold loading cancels admission without accepting user input", async () => {
  const id = seed();
  let calls = 0;
  const pending = send(id, "must not be committed", async () => { calls++; return response("wrong"); });
  expect(convStore.isStreamHandoffActive(id)).toBe(true);
  convStore.clearStreamHandoff(id);
  const outcome = await pending;
  expect(outcome.ok).toBe(false);
  expect(calls).toBe(0);
  expect(persistence.load(id)!.messages.some(message => message.content === "must not be committed")).toBe(false);
  expect(convStore.isStreaming(id)).toBe(false);
});

test("an old cold admission cannot consume a newer handoff", async () => {
  const id = seed();
  const old = send(id, "old cancelled input");
  convStore.clearStreamHandoff(id);
  const newer = send(id, "new authoritative input");
  expect((await old).ok).toBe(false);
  expect((await newer).ok).toBe(true);
  const users = persistence.load(id)!.messages.filter(isRealUserMessage).map(message => withoutChatId(message.content));
  expect(users).not.toContain("old cancelled input");
  expect(users.filter(text => text === "new authoritative input")).toHaveLength(1);
});

test("deletion wins over a pending cold read and never resurrects state", async () => {
  const id = seed();
  const pending = send(id, "deleted input");
  expect(convStore.remove(id)).toBe(true);
  expect((await pending).ok).toBe(false);
  expect(convStore.getCached(id)).toBeUndefined();
  expect(convStore.hasConversation(id)).toBe(false);
  expect(persistence.load(id)).toBeNull();
});

test("multiple queued prompts get exact preceding-prefix proofs and remain durable until commit", async () => {
  const id = seed();
  const first = await convStore.pushQueuedMessage(id, "queued one", "next-turn");
  const second = await convStore.pushQueuedMessage(id, "queued two", "next-turn");
  let calls = 0;
  const outcome = await send(id, "start a tool round", (async () => {
    if (++calls === 1) return {
      ...response(""), stopReason: "tool_use", blocks: [],
      toolCalls: [{ id: "new-tool", name: "exec_command", input: { cmd: "printf worker-integration", yield_time_ms: 1000 } }],
    };
    expect(convStore.getQueuedMessageById(first.id)).toBeUndefined();
    expect(convStore.getQueuedMessageById(second.id)).toBeUndefined();
    const canonical = persistence.load(id)!;
    for (const queueId of [first.id, second.id]) {
      const index = canonical.messages.findIndex(message => message.metadata?.queueEntryId === queueId);
      const historyCount = currentReplayHistoryPrefix(canonical.messages).historyCount
        - canonical.messages.slice(index).filter(message => message.role !== "system" && message.role !== "system_instructions" && message.metadata?.kind !== "context_warning").length;
      expect(canonical.messages[index].contextCheckpoint).toMatchObject({
        transcriptHistoryCount: historyCount, transcriptPrefixHash: historyPrefixHash(canonical.messages, historyCount),
      });
    }
    return response("finished after queues");
  }) as typeof streamMessage);
  expect(outcome.ok, outcome.error).toBe(true);
  expect(calls).toBe(2);
  expect(archiveWindow(convStore.get(id)!.messages)?.sparse).toBeDefined();
});

test("a fresh compaction installs a valid fixed boundary without serializing archive headers", async () => {
  const id = seed();
  const outcome = await orchestrateCompactConversation(server() as never, null, undefined, id, Date.now(), callbacks(async () => ({
    ...response(""), blocks: [], compactionItems: [{ encryptedContent: "new-opaque" }],
    compactionDoneCount: 1, responseCompleted: true,
  })));
  expect(outcome.ok, outcome.error).toBe(true);
  const canonical = persistence.load(id)!;
  const loaded = convStore.get(id)!;
  expect(canonical.activeContext?.windowNumber).toBe(2);
  expect(canonical.activeContext?.transcriptPrefixHash).toBe(
    historyPrefixHash(canonical.messages, canonical.activeContext!.transcriptHistoryCount),
  );
  expect(buildConversationApiContext(loaded)).toEqual(buildConversationApiContext(canonical));
  expect(archiveWindow(loaded.messages)?.sparse).toBeDefined();
});

test("replay checks the last reviewed prompt even when compaction archived every prompt", async () => {
  const id = seed();
  const chat = persistence.load(id)!;
  chat.messages.splice(-2); // Only the compaction divider remains after the checkpoint.
  persistence.save(chat);
  persistence.settleSaves();
  const page = convStore.getStoredDisplayPage(id, 1)!;
  const prompt = page.entries.find(entry => entry.type === "user")!;
  const expected = { index: page.startUserIndex, startedAt: prompt.metadata!.startedAt, fingerprint: prompt.unwindFingerprint };
  expect(expected.fingerprint).toMatch(/^page-v2:/);
  const loaded = (await convStore.getAsync(id))!;
  expect(archiveWindow(loaded.messages)?.sparse?.userCount).toBe(1);
  expect(loaded.messages.some(isRealUserMessage)).toBe(false);
  let calls = 0;
  const replay = (expectedLastUser: typeof expected) => orchestrateReplayConversation(
    server() as never, null, undefined, id, Date.now(),
    callbacks(async () => { calls++; return response("replayed"); }), { expectedLastUser },
  );
  for (const stale of [{ index: 1 }, { startedAt: 2 }, { messageId: "changed" }, { fingerprint: "page-v2:" + "0".repeat(24) }]) {
    expect((await replay({ ...expected, ...stale })).error).toBe(convStore.STALE_REVIEWED_PROMPT);
  }
  expect(calls).toBe(0);
  const result = await replay(expected);
  expect(result.ok, result.error).toBe(true);
  expect(calls).toBe(1);
  expect(convStore.get(id)!.messages.some(isRealUserMessage)).toBe(false);
  convStore.appendMessages(id, [{ role: "user", metadata: null, content: "new prompt" }]);
  expect((await replay(expected)).error).toBe(convStore.STALE_REVIEWED_PROMPT);
  expect(calls).toBe(1);
});

test("indexed tail unwind and explicit archive rewrite preserve canonical history", async () => {
  const id = seed({ largeOutputs: true });
  const original = persistence.load(id)!.messages as StoredMessage[];
  const result = await convStore.unwindTo(id, 1, "worker-tail-unwind");
  expect(result?.status).toBe("applied");
  expect(persistence.load(id)!.messages).toEqual(original.slice(0, -2));
  const loaded = await convStore.getFullAsync(id, "test");
  expect(loaded!.messages.some(isArchivedMessage)).toBe(false);
  expect(archiveWindow(loaded!.messages)?.prefixSequence).toBe(0);
  expect(convStore.setSystemInstructions(id, "new instructions")).toBe(true);
  expect(persistence.load(id)!.messages[0].content).toBe("new instructions");
  await prepareArchiveHashes(loaded!.messages);
  expect(createStoredUserContextCheckpoint(loaded!)).not.toBeNull();
  expect(convStore.trimConversation(id, "messages", 1)).not.toBeNull();
  expect(archiveWindow(loaded!.messages)).toBeNull();
});

test("a compacted conversation still loads after /trim and a restart, with all of its history editable", async () => {
  for (const mode of ["messages", "toolresults"] as const) {
    const id = seed({ largeOutputs: true });
    await convStore.getFullAsync(id, "test");
    expect(convStore.trimConversation(id, mode, 2)?.changed).toBe(true);
    const kept = convStore.get(id)!.messages.length;
    convStore.conversationCacheInternalsForTest.evictClean();
    expect(convStore.getCached(id)).toBeUndefined();
    expect((await convStore.getAsync(id))?.messages).toHaveLength(kept);
    expect((await convStore.unwindTo(id, 0, `trimmed-unwind-${mode}`))?.status).toBe("applied");
  }
});

test("an asynchronous full-read preparation cannot overwrite a new stream handoff", async () => {
  const id = `async-runtime-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  ids.push(id);
  // Zero-header windows need the same post-await busy guard as compacted ones.
  convStore.create(id, "openai", "gpt-6.1-sol", "noncompacted");
  const preparing = convStore.getFullAsync(id, "test");
  convStore.beginStreamHandoff(id);
  let error: unknown;
  try { await preparing; } catch (caught) { error = caught; }
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain("changing archive");
  expect(convStore.isStreamHandoffActive(id)).toBe(true);
});

test("trash undo/redo restores indexed metadata without synchronously loading an archive", async () => {
  const id = seed();
  expect(convStore.remove(id)).toBe(true);
  expect((await convStore.undoDeleteAsync())?.type).toBe("conversation");
  expect(convStore.hasConversation(id)).toBe(true);
  expect(convStore.getCached(id)).toBeUndefined();
  expect(convStore.getStoredDisplayPage(id, 10)).not.toBeNull();
  expect((await convStore.redoDeleteAsync())?.type).toBe("sidebar_state");
  expect(convStore.hasConversation(id)).toBe(false);
  expect((await convStore.undoDeleteAsync())?.type).toBe("conversation");
  expect(archiveWindow((await convStore.getAsync(id))!.messages)?.sparse).toBeDefined();
});

test("cold sidebar mutations, clones and undo do not hydrate canonical archives", async () => {
  const id = seed();
  expect(convStore.rename(id, "cold renamed")).toBe(true);
  expect(convStore.mark(id, true)).toBe(true);
  expect(convStore.pin(id, true)).toBe(true);
  expect(convStore.mute(id, true)).toBe(true);
  expect(convStore.getCached(id)).toBeUndefined();
  expect((await convStore.undoDeleteAsync())?.type).toBe("sidebar_state");
  expect(convStore.getCached(id)).toBeUndefined();
  const copy = (await convStore.clone(id))!;
  ids.push(copy.id);
  expect(copy.title).toContain("cold renamed");
  expect(convStore.getCached(copy.id)).toBeUndefined();
  const original = await convStore.getAsync(id);
  expect(original!.title).toBe("cold renamed");
  original!.messages.push({ role: "user", content: "after metadata-only writes", metadata: null });
  convStore.markDirty(id, "messages");
  convStore.flush(id);
});

test("a cold owner chat opens for a client that sizes its window by the chat", async () => {
  const { createHandler } = await import("./handler");
  const id = seed({ largeOutputs: true });
  const sent: Array<Record<string, unknown>> = [];
  const handle = createHandler({ ...server(), sendTo: (_client: unknown, event: Record<string, unknown>) => { sent.push(event); }, sendRead: async (_client: unknown, event: Record<string, unknown>) => { sent.push(event); }, subscribe() {}, unsubscribe() {} } as never);
  const client = { capabilities: new Set<string>(["history-block-pagination"]) };
  await handle(client as never, { type: "load_conversation", convId: id, viewport: { rows: 40, cols: 50, folded: true, chat: true } });
  expect(sent.find(event => event.type === "error")).toBeUndefined();
  expect(sent[0]).toMatchObject({ type: "conversation_loaded", convId: id });
  expect(convStore.getCached(id)).toBeUndefined();
});
