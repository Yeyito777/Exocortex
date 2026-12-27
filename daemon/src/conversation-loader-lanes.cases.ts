import { afterEach, expect, spyOn, test } from "bun:test";
import type { ConversationLoadPiece, ConversationLoadRequest, ConversationLoadResponse } from "./conversation-load-protocol";
import { askStoreOffThread, loadConversationOffThread, loadInstructionsOffThread, loadToolOutputsOffThread, prefetchConversation, prepareArchiveHashes, releaseArchiveWindow, stopConversationLoader } from "./conversation-loader";
import { openWholeDisplay, stopStoredReads } from "./stored-reads";
import { storedMessageCount } from "./conversation-window";
import { createConversation, currentReplayHistoryPrefix, isValidActiveContextCached } from "./messages";
import { buildConversationApiContext } from "./context-compaction";
import { cleanupLoaderFixtures, fixture, load, rejects, checkpointPrefix } from "./conversation-loader-test-helpers";

afterEach(cleanupLoaderFixtures);

test("urgent native tail hashing is serviced during a cooperative archive scan, and the archive can be prefetched", async () => {
  const { store, conv } = fixture(2048, 4000);
  const small = createConversation("hash-owner", "openai", "gpt-6.1-sol", 1);
  small.messages.push({ role: "user", content: "small", metadata: null });
  store.save(small);
  const owner = await load(store, small);
  owner.messages.push({ role: "user", content: "urgent", metadata: null });
  let completed = false;
  // A full load scans the whole archive in batches (~200 ms here); a sparse one
  // reads only the tail and finished within a millisecond or two of the hash,
  // so the test raced under load.
  const slow = loadConversationOffThread(conv.id, true, store.path).then(result => { completed = true; return result; });
  await prepareArchiveHashes(owner.messages);
  expect(completed).toBe(false);
  expect(currentReplayHistoryPrefix(owner.messages)).toEqual(currentReplayHistoryPrefix([...small.messages, owner.messages.at(-1)!]));
  expect(await slow).not.toBeNull();

  // Keep the large-archive prefetch and the load after it finishes on
  // this same 4,000-round fixture. The next test covers a join in flight.
  expect(await prefetchConversation(conv.id, store.path)).toBe(true);
  const cached = await loadConversationOffThread(conv.id, false, store.path);
  expect(cached!.loadDiagnostics).toMatchObject({ cacheHit: true, archiveRowsRead: 0, archivedBodiesRead: 0, archivedHeadersRead: 0 });
  expect(store.adoptLoadedConversation(cached!)).toBe(true);
  expect(currentReplayHistoryPrefix(cached!.conversation.messages)).toEqual(checkpointPrefix(conv));
}, 20_000);

test("foreground loads use a free lane, while same-chat admission joins a prefetch instead of rescanning", async () => {
  const { store, conv } = fixture(2048, 40);
  const small = createConversation("other-lane", "openai", "gpt-6.1-sol", 1);
  small.messages.push({ role: "user", content: "small", metadata: null });
  store.save(small);
  // Verify actual routing, not a race that requires cold loads to stay slower
  // than another worker's startup as the loader gets faster.
  stopConversationLoader(); // The next load must construct our Worker.
  const NativeWorker = globalThis.Worker;
  const requests: Array<{ worker: Worker; request: { type: string; id?: string } }> = [];
  globalThis.Worker = class extends NativeWorker {
    postMessage(message: any, transfer: Transferable[]): void;
    postMessage(message: any, options?: StructuredSerializeOptions): void;
    postMessage(message: any, options?: Transferable[] | StructuredSerializeOptions): void {
      requests.push({ worker: this, request: message });
      if (Array.isArray(options)) super.postMessage(message, options);
      else super.postMessage(message, options);
    }
  };
  try {
    const warming = prefetchConversation(conv.id, store.path);
    // Submit both before the worker can answer. Awaiting the small chat
    // first could let an already-warm cache hide a broken in-flight join.
    const [independent, joined] = await Promise.all([
      loadConversationOffThread(small.id, false, store.path),
      loadConversationOffThread(conv.id, false, store.path),
    ]);
    expect(independent).not.toBeNull();
    expect(await warming).toBe(true);
    const prefetch = requests.find(item => item.request.type === "prefetch" && item.request.id === conv.id)!;
    const foreground = requests.find(item => item.request.type === "load" && item.request.id === small.id)!;
    const sameChat = requests.find(item => item.request.type === "load" && item.request.id === conv.id)!;
    expect(foreground.worker).not.toBe(prefetch.worker);
    expect(sameChat.worker).toBe(prefetch.worker);
    expect(joined!.loadDiagnostics).toMatchObject({ cacheHit: true, archiveRowsRead: 0, archivedBodiesRead: 0, archivedHeadersRead: 0 });
    expect(store.adoptLoadedConversation(joined!)).toBe(true);
    expect(currentReplayHistoryPrefix(joined!.conversation.messages)).toEqual(checkpointPrefix(conv));
  } finally { globalThis.Worker = NativeWorker; stopConversationLoader(); }
}, 20_000);

test("a small chat never waits for large ones being read in both lanes", async () => {
  const { store, conv } = fixture(8, 3000);
  const other = { ...structuredClone(conv), id: "also-large" };
  store.save(other);
  const small = createConversation("small", "openai", "gpt-6.1-sol", 1);
  small.messages.push({ role: "user", content: "small", metadata: null });
  store.save(small);
  const finished: string[] = [];
  const results = await Promise.all([conv, other, small].map(async ({ id }) => {
    const result = await loadConversationOffThread(id, true, store.path);
    finished.push(id);
    return result!;
  }));
  // It shares the first lane with the first large one.
  expect(finished.indexOf(small.id)).toBeLessThan(finished.indexOf(conv.id));
  // The large ones arrive in pieces, all there and in order.
  expect(results[0].conversation.messages).toEqual(conv.messages);
  expect(results[1].conversation.messages).toEqual(other.messages);
  expect(store.adoptLoadedConversation(results[0])).toBe(true);
}, 20_000);

test("worker cache has a hard LRU entry bound and never retains full/uncompacted archives", async () => {
  const { store, conv } = fixture(1024, 2);
  for (let index = 0; index < 9; index++) {
    const id = `cache-lru-${index}`;
    store.save({ ...structuredClone(conv), id });
    const loaded = await loadConversationOffThread(id, false, store.path);
    releaseArchiveWindow(loaded!.conversation.messages, loaded!.window?.handle);
  }
  expect((await loadConversationOffThread("cache-lru-0", false, store.path))!.loadDiagnostics?.cacheHit).toBe(false);
  expect((await loadConversationOffThread("cache-lru-8", false, store.path))!.loadDiagnostics?.cacheHit).toBe(true);
  expect((await loadConversationOffThread(conv.id, true, store.path))!.loadDiagnostics?.cacheHit).toBe(false);
  const plain = createConversation("not-compacted", "openai", "gpt-6.1-sol", 2);
  plain.messages.push({ role: "user", content: "plain", metadata: null });
  store.save(plain);
  expect(await prefetchConversation(plain.id, store.path)).toBe(false);
});

test("checkpoint-tail fingerprints survive a new compaction, worker loss and cold restart", async () => {
  const { store, conv } = fixture();
  const loaded = await load(store, conv);
  const prefix = currentReplayHistoryPrefix(loaded.messages);
  loaded.activeContext = {
    ...loaded.activeContext!, historyHashMode: "checkpoint_tail_v1",
    transcriptHistoryCount: prefix.historyCount, transcriptPrefixHash: prefix.hash,
    compactionHistoryCount: prefix.historyCount, compactionPrefixHash: prefix.hash,
    windowId: `${conv.id}:2`, windowNumber: 2, compactionCount: 2,
  };
  expect(isValidActiveContextCached(loaded.activeContext, loaded.messages)).toBe(true);
  store.save(loaded);
  const length = storedMessageCount(loaded.messages);
  loaded.messages.push({ role: "user", content: "after newer checkpoint", metadata: null });
  await prepareArchiveHashes(loaded.messages);
  const before = currentReplayHistoryPrefix(loaded.messages);
  store.appendMessages(loaded, length);
  stopConversationLoader("restart after compaction");
  const restarted = await load(store, conv);
  expect(currentReplayHistoryPrefix(restarted.messages)).toEqual(before);
  expect(buildConversationApiContext(restarted)).toEqual(buildConversationApiContext(loaded));
  const canonical = store.load(conv.id)!;
  expect(currentReplayHistoryPrefix(canonical.messages)).toEqual(before);
  restarted.messages.at(-1)!.content = "changed after checkpoint";
  await prepareArchiveHashes(restarted.messages);
  expect(currentReplayHistoryPrefix(restarted.messages)).not.toEqual(before);
});

test("tail and required instructions are checked on cold resume; missing seals never get repaired", async () => {
  const { store, conv } = fixture();
  const last = conv.messages.length - 1;
  store.db.query("UPDATE messages SET content_json='\"changed tail\"' WHERE conversation_id=? AND sequence=?").run(conv.id, last);
  await rejects(loadConversationOffThread(conv.id, false, store.path), /content checksum/);
  store.db.query("UPDATE messages SET content_json=? WHERE conversation_id=? AND sequence=?").run(JSON.stringify("recent answer"), conv.id, last);
  store.db.query("DELETE FROM message_integrity WHERE conversation_id=? AND sequence=?").run(conv.id, last);
  await rejects(loadConversationOffThread(conv.id, false, store.path), /envelope checksum/);
  expect(store.db.query("SELECT 1 FROM message_integrity WHERE conversation_id=? AND sequence=?").get(conv.id, last)).toBeNull();
  store.db.query("UPDATE messages SET content_json='\"changed instructions\"' WHERE conversation_id=? AND sequence=0").run(conv.id);
  await rejects(loadConversationOffThread(conv.id, false, store.path), /message 0.*content checksum/);
});

test("checkpoint range receipts fail closed and readonly restart does not enroll removed checksums", async () => {
  const { store, conv } = fixture();
  store.db.query("UPDATE checkpoint_integrity SET sequence_floor=sequence_floor-1 WHERE conversation_id=?").run(conv.id);
  await rejects(loadConversationOffThread(conv.id, false, store.path), /Checkpoint integrity/);
  store.db.query("DELETE FROM checkpoint_integrity WHERE conversation_id=?").run(conv.id);
  stopConversationLoader();
  await rejects(loadConversationOffThread(conv.id, false, store.path), /Checkpoint integrity/);
  expect(store.db.query("SELECT 1 FROM checkpoint_integrity WHERE conversation_id=?").get(conv.id)).toBeNull();
});

test("scroll checks only requested projection chunks; expansion separately checks canonical bodies", async () => {
  const { store, conv } = fixture();
  const page = store.loadDisplayPage(conv.id, 1)!;
  expect(page.hasOlder).toBe(true);
  store.db.query("UPDATE display_entries SET payload_json='{}' WHERE conversation_id=? AND pinned=0 AND entry_index=0").run(conv.id);
  expect(store.loadDisplayPage(conv.id, 1)?.entries).toEqual(page.entries);
  expect(() => store.loadDisplayPage(conv.id, 1, page.startIndex)).toThrow(/display chunk/);
  expect((await load(store, conv)).activeContext).toBeDefined();
  expect((await loadToolOutputsOffThread(conv.id, ["tool-0"], store.path))?.[0].toolCallId).toBe("tool-0");
  store.db.query("DELETE FROM display_integrity WHERE conversation_id=? AND pinned=0 AND entry_index=?").run(conv.id, page.startIndex);
  expect(() => store.loadDisplayPage(conv.id, 1)).toThrow(/display chunk/);
});

test("clone refuses corrupt checkpoints but rebuilds display solely from its verified tail", async () => {
  const { store, conv } = fixture();
  const target = { id: "not-blessed", title: "clone", sortOrder: 1, createdAt: 1, updatedAt: 1 };
  store.db.query("UPDATE active_contexts SET payload_json='{}' WHERE conversation_id=?").run(conv.id);
  expect(() => store.cloneConversation(conv.id, target)).toThrow(/Checkpoint integrity/);
  expect(store.has(target.id)).toBe(false);
  store.db.query("UPDATE active_contexts SET payload_json=? WHERE conversation_id=?").run(JSON.stringify(conv.activeContext), conv.id);
  store.db.query("UPDATE display_entries SET payload_json='{}' WHERE conversation_id=? AND pinned=0 AND entry_index=0").run(conv.id);
  expect(store.cloneConversation(conv.id, target)?.id).toBe(target.id);
  expect(store.loadDisplayPage(target.id, 20)?.entries.find(entry => entry.type === "user"))
    .toMatchObject({ text: "recent editable task" });
});

test("requested blob ordinal corruption cannot pass an unchanged payload/content checksum", async () => {
  const { store, conv } = fixture();
  store.db.query("UPDATE message_blobs SET ordinal=42 WHERE conversation_id=? AND message_sequence=3 AND kind='tool_result'").run(conv.id);
  expect(buildConversationApiContext(await load(store, conv)).usedActiveContext).toBe(true);
  await rejects(loadToolOutputsOffThread(conv.id, ["tool-0"], store.path), /blob block mapping/);
});

test("full-window instruction insertion/removal preserves replay proofs, but covered replay edits do not", async () => {
  const { store, conv } = fixture();
  const result = (await loadConversationOffThread(conv.id, true, store.path))!;
  expect(store.adoptLoadedConversation(result)).toBe(true);
  const loaded = result.conversation;
  const before = currentReplayHistoryPrefix(loaded.messages);
  loaded.messages.shift();
  store.save(loaded, { forceMessages: true });
  await prepareArchiveHashes(loaded.messages);
  expect(currentReplayHistoryPrefix(loaded.messages)).toEqual(before);
  loaded.messages.unshift({ role: "system_instructions", content: "new instruction", metadata: null });
  store.save(loaded, { forceMessages: true });
  await prepareArchiveHashes(loaded.messages);
  expect(currentReplayHistoryPrefix(loaded.messages)).toEqual(before);
  stopConversationLoader();
  expect(currentReplayHistoryPrefix((await load(store, conv)).messages)).toEqual(before);
  loaded.messages[1].content = "cannot replace checkpoint-covered user";
  await rejects(prepareArchiveHashes(loaded.messages), /Checkpoint-covered/);
});

test("ordinary writes cannot seal a structurally valid checkpoint with an unproved replay root", async () => {
  const { store, conv } = fixture();
  conv.activeContext = { ...conv.activeContext!, transcriptPrefixHash: "a".repeat(24) };
  store.save(conv);
  await rejects(loadConversationOffThread(conv.id, false, store.path), /Checkpoint integrity/);
  expect(store.db.query("SELECT 1 FROM checkpoint_integrity WHERE conversation_id=?").get(conv.id)).toBeNull();
});

test("oversize tails skip speculative verification and retention, but foreground reads still verify", async () => {
  const { store, conv } = fixture();
  const { tail, checkpoint } = store.db.query<{ tail: number; checkpoint: string }, [string]>(`
    SELECT c.content_bytes-i.archived_bytes AS tail, a.payload_json AS checkpoint
    FROM conversations c JOIN checkpoint_integrity i ON i.conversation_id=c.id
    JOIN active_contexts a ON a.conversation_id=c.id WHERE c.id=?
  `).get(conv.id)!;
  const bytes = tail + Buffer.byteLength(checkpoint);
  expect(store.runtimeArchiveFitsCache(conv.id, bytes)).toBe(true);
  expect(store.runtimeArchiveFitsCache(conv.id, bytes - 1)).toBe(false);
  // Simulate an oversize tail without allocating a giant fixture. The counter
  // influences cache eligibility only, never the underlying validity proof.
  store.db.query("UPDATE conversations SET content_bytes=content_bytes+? WHERE id=?").run(16 * 1024 * 1024, conv.id);
  expect(await prefetchConversation(conv.id, store.path)).toBe(false);
  for (let i = 0; i < 2; i++) {
    const read = (await loadConversationOffThread(conv.id, false, store.path))!;
    expect(read.loadDiagnostics?.cacheHit).toBe(false);
    expect(store.adoptLoadedConversation(read)).toBe(true);
    releaseArchiveWindow(read.conversation.messages, read.window?.handle);
  }
  store.db.query("UPDATE messages SET content_json=? WHERE conversation_id=? AND sequence=?")
    .run(JSON.stringify("damaged"), conv.id, conv.messages.length - 1);
  // Skipping speculation must happen before touching even the last row.
  expect(await prefetchConversation(conv.id, store.path)).toBe(false);
  await rejects(loadConversationOffThread(conv.id, false, store.path), /content checksum/);
});

test("instruction reads verify the sealed prefix, requested bytes and revision without loading unrelated history", async () => {
  const { store, conv } = fixture();
  const read = () => loadInstructionsOffThread(conv.id, store.path);
  const initial = await read();
  expect(initial).toEqual({ text: "instructions", readRevision: store.runtimeCacheToken(conv.id)! });
  // Unrelated payload damage is still caught on admission. A targeted lookup
  // doesn't fetch it, and a foreground cache entry wasn't installed.
  store.db.query("UPDATE messages SET content_json=? WHERE conversation_id=? AND sequence=?")
    .run(JSON.stringify("damaged"), conv.id, conv.messages.length - 1);
  expect((await read())!.readRevision).not.toBe(initial!.readRevision);
  expect((await read())!.text).toBe("instructions");
  await rejects(loadConversationOffThread(conv.id, false, store.path), /content checksum/);
  store.db.query("UPDATE messages SET content_json=? WHERE conversation_id=? AND sequence=0")
    .run(JSON.stringify("tampered"), conv.id);
  await rejects(read(), /content checksum/);
  store.db.query("UPDATE checkpoint_integrity SET prefix_summary_json='{}' WHERE conversation_id=?").run(conv.id);
  await rejects(read(), /Checkpoint integrity/);
  store.db.query("DELETE FROM active_contexts WHERE conversation_id=?").run(conv.id);
  await rejects(read(), /checkpoint is missing/);
});

test("instruction reads distinguish missing and empty chats and select the first canonical instruction", async () => {
  const { store, conv } = fixture();
  const plain = createConversation("plain-instructions", "openai", "gpt-6.1-sol", 1);
  const read = () => loadInstructionsOffThread(plain.id, store.path);
  expect(await read()).toBeNull();
  store.save(plain);
  expect((await read())!.text).toBe("");
  plain.messages.push(
    { role: "user", content: "older", metadata: null },
    { role: "system_instructions", content: "first", metadata: null },
    { role: "system_instructions", content: "second", metadata: null },
  );
  store.save(plain);
  expect((await read())!.text).toBe("first");
  store.db.query("UPDATE messages SET role='system' WHERE conversation_id=? AND sequence=1").run(plain.id);
  await rejects(read(), /instruction is missing/);
  store.db.query("UPDATE messages SET role='system' WHERE conversation_id=? AND role='system_instructions'").run(plain.id);
  await rejects(read(), /instruction is missing/);
  // Instructions may also occur after the sealed prefix, not at sequence 0.
  const tail = structuredClone(conv);
  tail.id = "tail-instructions";
  tail.messages.push(tail.messages.shift()!);
  store.save(tail);
  expect((await loadInstructionsOffThread(tail.id, store.path))!.text).toBe("instructions");
});

test("an idle worker drains unrelated questions while one chat keeps its order", async () => {
  stopConversationLoader();
  const posted: Array<{ worker: Worker; request: Extract<ConversationLoadRequest, { type: "ask" }> }> = [];
  const post = spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, request: ConversationLoadRequest) {
    if (request.type === "ask") posted.push({ worker: this, request });
  });
  const finish = (index: number, answer = true) => {
    const { worker, request } = posted[index]!;
    worker.onmessage?.(new MessageEvent("message", { data: { requestId: request.requestId, answer } }));
  };
  const ask = (id: string, path = "test", fields = { startedAt: 1 }) => askStoreOffThread("hasMessageMetadata", [id, fields], path);
  try {
    const names = Array.from({ length: 32 }, (_, i) => String(i));
    const [busy, peer] = names.filter(name => Bun.hash.crc32(name) % 2 === 0);
    const other = names.find(name => Bun.hash.crc32(name) % 2 === 1)!;
    const free = ask(other), first = ask(busy!), second = ask(busy!);
    const fields = { startedAt: 2 };
    const unrelated = ask(peer!, "test", fields), anotherFile = ask(busy!, "elsewhere");
    fields.startedAt = 3;
    expect(posted).toHaveLength(2);
    finish(0);
    await free;
    expect(posted[2]!.worker).toBe(posted[0]!.worker);
    expect(posted[2]!.request.args).toEqual([peer!, { startedAt: 2 }]);
    finish(2);
    await unrelated;
    expect(posted[3]!.request.path).toBe("elsewhere");
    finish(3);
    await anotherFile;
    expect(posted).toHaveLength(4);
    finish(1, false);
    await expect(first).resolves.toBe(false);
    expect(posted[4]!.request.args[0]).toBe(busy!);
    finish(4);
    await expect(second).resolves.toBe(true);

    const waiting = Promise.allSettled(Array.from({ length: 128 }, () => ask(busy!)));
    await rejects(ask(peer!), /queue is full/);
    const terminate = Worker.prototype.terminate;
    const stop = spyOn(Worker.prototype, "terminate").mockImplementation(function (this: Worker) {
      if (this === posted[5]!.worker) finish(5);
      terminate.call(this);
    });
    try { stopConversationLoader("cancel questions"); }
    finally { stop.mockRestore(); }
    expect((await waiting).every(r => r.status === "rejected" && r.reason.message === "cancel questions")).toBe(true);
    expect(posted).toHaveLength(6);
    const next = ask(busy!);
    finish(5); // Late answer from the old worker.
    expect(posted[6]!.worker).not.toBe(posted[5]!.worker);
    finish(6, false);
    await expect(next).resolves.toBe(false);
  } finally { post.mockRestore(); stopConversationLoader(); }
});

test("asking for another piece yields to other clients and stops with its request", async () => {
  // A busy worker can have its next piece ready before this turn ends.
  const rows = Array.from({ length: 40 }, (_, i) => String(i));
  let credits = 0;
  const post = spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, request: ConversationLoadRequest) {
    const reply = (data: ConversationLoadPiece | ConversationLoadResponse) => this.onmessage?.(new MessageEvent("message", { data }));
    if (request.type === "instructions") return reply({ requestId: request.requestId, instructions: null });
    if (request.type !== "load" && request.type !== "more") return;
    const { requestId } = request;
    const index = request.type === "load" ? 0 : ++credits;
    queueMicrotask(() => {
      if (index === rows.length) {
        reply({ requestId, result: { conversation: createConversation("busy", "openai", "gpt-6.1-sol", 0), generation: 1, hashes: [], receipt: null } });
      } else {
        reply({ requestId, piece: { messages: [{ role: "user", content: rows[index], metadata: null }], hashes: [[index, rows[index]]] } });
      }
    });
  });
  try {
    const busy = loadConversationOffThread("busy", false, "test");
    await loadInstructionsOffThread("urgent", "test");
    const beforeYield = credits;
    const loaded = await busy;
    expect(beforeYield).toBe(0);
    expect(loaded!.conversation.messages.map(m => m.content)).toEqual(rows);
    expect(loaded!.hashes).toEqual(rows.map((text, i) => [i, text]));
    const stopping = loadConversationOffThread("stop", false, "test");
    await Promise.resolve(); // first piece delivered, credit still pending
    stopConversationLoader("cancel between pieces");
    await rejects(stopping, /cancel between pieces/);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(credits).toBe(rows.length);
  } finally { post.mockRestore(); }
});

test("a burst of completed loads yields in order, lets urgent replies through, and stops promptly", async () => {
  // Deliver both lanes' replies on this very turn, independent of worker speed.
  const post = spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, request: ConversationLoadRequest) {
    const reply = (data: ConversationLoadPiece | ConversationLoadResponse) => this.onmessage?.(new MessageEvent("message", { data }));
    if (request.type === "prefetch") return reply({ requestId: request.requestId, warmed: true });
    if (request.type === "instructions") return reply({ requestId: request.requestId, instructions: null });
    if (request.type !== "load") return;
    const { requestId, id } = request;
    if (id === "fail") return reply({ requestId, error: "read failed" });
    reply({ requestId, piece: { messages: [{ role: "user", content: id, metadata: null }], hashes: [[1, id]] } });
    reply({ requestId, result: { conversation: createConversation(id, "openai", "gpt-6.1-sol", 0), generation: 1, hashes: [], receipt: null } });
  });
  try {
    const ids = Array.from({ length: 24 }, (_, index) => String(index));
    const completed: string[] = [];
    const burst = () => ids.map(async id => {
      const loaded = await loadConversationOffThread(id, false, "test");
      completed.push(loaded!.conversation.id);
      return [loaded!.conversation.messages[0].content, loaded!.hashes[0][1]];
    });
    const all = Promise.all(burst());
    expect(await prefetchConversation("warm", "test")).toBe(true);
    expect(await loadInstructionsOffThread("urgent", "test")).toBeNull();
    await rejects(loadConversationOffThread("fail", false, "test"), /read failed/);
    expect(completed.length).toBeGreaterThan(0);
    expect(completed.length).toBeLessThan(ids.length);
    expect(await all).toEqual(ids.map(id => [id, id]));
    expect(completed).toEqual(ids);

    const stopping = Promise.allSettled(burst());
    stopConversationLoader("cancel pending loads");
    const results = await stopping;
    expect(results.at(-1)).toMatchObject({ status: "rejected", reason: new Error("cancel pending loads") });
  } finally { post.mockRestore(); }
});

test("a reader exiting without an error releases pending and paused reads and permits a fresh worker", async () => {
  const { store, conv } = fixture(32, 1);
  stopConversationLoader(); // The next load must construct our Worker.
  const NativeWorker = globalThis.Worker;
  const exits: Promise<void>[] = [];
  const url = URL.createObjectURL(new Blob([`
    onmessage = ({ data }) => {
      if (data.type === "open") postMessage({ type: "head", read: data.read, head: {} });
      else process.exit(1);
    };
  `], { type: "application/javascript" }));
  globalThis.Worker = class extends NativeWorker {
    constructor() {
      super(url, { type: "module" });
      exits.push(new Promise(resolve => this.addEventListener("close", () => resolve())));
    }
  };
  try {
    const first = (await openWholeDisplay(conv.id, store.path))!;
    const paused = (await openWholeDisplay(conv.id, store.path))!;
    const ask = () => askStoreOffThread("hasMessageMetadata", [conv.id, { startedAt: 0 }], store.path);
    const pending = Promise.allSettled([first.next(), loadConversationOffThread(conv.id, false, store.path), ask(), ask()]);
    await Promise.all(exits);
    // Fail on the next turn if either reader is still waiting for its watchdog.
    expect(await Promise.race([pending, new Promise<void>(resolve => setImmediate(resolve))])).toMatchObject([
      { status: "rejected", reason: new Error("Stored read worker exited") },
      { status: "rejected", reason: new Error("Conversation loader exited") },
      { status: "rejected", reason: new Error("Conversation loader exited") },
      { status: "rejected", reason: new Error("Conversation loader exited") },
    ]);
    globalThis.Worker = NativeWorker;
    const fresh = (await openWholeDisplay(conv.id, store.path))!;
    await rejects(paused.next(), /worker exited/);
    expect(await fresh.next()).not.toBeNull();
    fresh.close();
    expect((await loadConversationOffThread(conv.id, false, store.path))?.conversation.id).toBe(conv.id);
    expect(typeof await ask()).toBe("boolean");
  } finally {
    globalThis.Worker = NativeWorker;
    stopStoredReads();
    URL.revokeObjectURL(url);
  }
});
