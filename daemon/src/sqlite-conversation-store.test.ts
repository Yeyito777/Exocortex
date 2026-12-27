import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTEXT_COMPACTION_FINISHED_KIND, LEGACY_CALL_STATUS_KIND, createConversation, historyPrefixHash, summarizeConversation, type MessageMetadata, type StoredMessage } from "./messages";
import { SqliteConversationStore, sqliteConversationStoreIsCurrent } from "./sqlite-conversation-store";
import { openEmptyTestStore } from "./sqlite-store-test-helper";
import { RowPages } from "./chat-read-ahead";
import { clonedConversationValue } from "./conversation-clone";
import { collectToolOutputs } from "./display";
import { buildConversationApiContext } from "./context-compaction";

const roots: string[] = [];
afterEach(() => {
  // Bun/SQLite may defer finalizing temporary statement wrappers until the test
  // frame unwinds. Force that finalization before Windows tries to remove WAL.
  if (process.platform === "win32") Bun.gc(true);
  for (const root of roots.splice(0)) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
    } catch (err) {
      // One large-result bun:sqlite statement remains locked until the test
      // process exits on Windows even after finalize/close/GC. The assertions
      // have completed; do not turn that runtime teardown quirk into a failure.
      if (process.platform !== "win32" || (err as NodeJS.ErrnoException).code !== "EBUSY") throw err;
    }
  }
});

function pathFor(name: string): { root: string; path: string } {
  const root = mkdtempSync(join(tmpdir(), `exocortex-sqlite-${name}-`));
  roots.push(root);
  return { root, path: join(root, "store.sqlite3") };
}

function savedFixture(store: SqliteConversationStore, id: string) {
  const conv = createConversation(id, "openai", "gpt-5.6-sol", 0, "before");
  conv.messages.push(
    { role: "user", content: "keep", metadata: null },
    { role: "assistant", content: "answer", metadata: null },
  );
  store.save(conv);
  return conv;
}

test("startup reads the live conversation list once for summaries, counts, and unread membership", () => {
  const store = new SqliteConversationStore({ path: pathFor("unread-index").path });
  for (const id of ["one", "two", "old"]) savedFixture(store, id);
  store.saveUnreadConversationIds(["two", "old", "one"]);
  // A stale unread marker must not bring a deleted chat back.
  store.db.run("UPDATE conversations SET deleted_at=1 WHERE id='old'");
  const queries = spyOn(store.db, "query");
  try {
    const index = store.loadConversationIndex();
    expect(index.reused).toBe(2);
    expect(store.loadUnreadConversationIds({ includeDeleted: true })).toEqual(["two", "old", "one"]);
    expect(queries.mock.calls.filter(([sql]) => /\b(?:FROM|JOIN)\s+conversations\b/i.test(sql))).toHaveLength(1);
  } finally { queries.mockRestore(); }
  expect(store.loadUnreadConversationIds()).toEqual(["two", "one"]);
  store.close();
});

test.skipIf(process.platform !== "linux")("cold receipt hints follow the exact prompt scan and never supply an answer", () => {
  const path = pathFor("prompt-hints").path;
  const writer = openEmptyTestStore({ path });
  const chat = createConversation("receipts", "openai", "gpt-5.6-sol", 0);
  for (let i = 0; i < 1200; i++) chat.messages.push({
    role: i % 2 ? "assistant" : "user", content: String(i),
    metadata: { model: chat.model, tokens: 0, startedAt: i, endedAt: null },
  });
  writer.save(chat);
  writer.close();
  const store = new SqliteConversationStore({ path, readonly: true, readAhead: true });
  let elapsed = 0, step = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => elapsed += step);
  const ask = spyOn(RowPages.prototype, "askPrompts");
  const has = (startedAt: number) => store.hasMessageMetadata(chat.id, { startedAt });
  try {
    expect(has(601)).toBe(false); // Warm scan, and an assistant is not a receipt.
    step = 2;
    expect(has(1198)).toBe(true);
    expect(has(64)).toBe(true);
    expect(ask).not.toHaveBeenCalled();
    expect(has(354)).toBe(true);
    expect(ask.mock.calls.map(([, keys]) => [keys[0]![1], keys.at(-1)![1]])).toEqual([[96, 350], [352, 606]]);
    ask.mockImplementation(() => { throw new Error("file was replaced"); });
    expect(store.hasUserTask(chat.id, 600, "600")).toBe(true);
    expect(has(601)).toBe(false);
  } finally {
    ask.mockRestore();
    clock.mockRestore();
    store.close();
  }
});

test.skipIf(process.platform !== "linux")("stored results remain readable if the hint file disappears", () => {
  const path = pathFor("moved-reader").path;
  const writer = openEmptyTestStore({ path });
  const chat = createConversation("moved", "openai", "gpt-5.6-sol", 0);
  chat.messages.push({ role: "user", metadata: null, content: Array.from({ length: 16 }, (_, i) =>
    ({ type: "tool_result" as const, tool_use_id: String(i), content: `body ${i}` })) });
  writer.save(chat);
  writer.close();
  const reader = new SqliteConversationStore({ path, readonly: true, readAhead: true });
  try {
    // The SQLite connection still has its file. A speculative open by path does not.
    renameSync(path, path + ".old");
    expect(reader.loadToolOutputs(chat.id)?.map(row => row.output)).toEqual(
      Array.from({ length: 16 }, (_, i) => `body ${i}`));
    expect([...reader.readAllToolOutputs(chat.id)]).toEqual([true, ...collectToolOutputs(chat.messages)]);
  } finally {
    renameSync(path + ".old", path);
    reader.close();
  }
});

test("a chat reply verifies the latest matching prompt or sent message even when ids and clocks repeat", () => {
  const path = pathFor("reply-id").path;
  const writer = openEmptyTestStore({ path });
  const chat = createConversation("replies", "openai", "gpt-5.6-sol", 0);
  const metadata = { startedAt: 7, endedAt: 7, model: chat.model, tokens: 0 };
  for (let i = 0; i < 300; i++) {
    const messageId = i === 1 || i === 50 ? "owner" : i === 2 ? "agent" : `prompt-${i}`;
    const id = i === 3 || i === 200 ? "agent" : i === 25 ? "owner" : `sent-${i}`;
    chat.messages.push(
      { role: "user", content: `prompt ${i}`, metadata: { ...metadata, messageId } },
      { role: "system", content: `sent ${i}`, metadata: { ...metadata, kind: "sent_message", sent: { route: "chat", id } } },
    );
  }
  writer.save(chat);
  const reader = new SqliteConversationStore({ path, readonly: true, readAhead: true });
  let elapsed = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => elapsed += 2);
  const ask = spyOn(RowPages.prototype, "askPrompts");
  const lookup = (id: string) => reader.findChatMessage(chat.id, id)?.content;
  try {
    expect(lookup("owner")).toBe("prompt 50");
    if (process.platform === "linux") {
      const batches = ask.mock.calls.map(([, keys]) => [keys[0]![1], keys.at(-1)![1]]);
      expect(batches).toEqual([[248, 502], [0, 246], [33, 287], [289, 543], [545, 599]]);
    }
    expect(lookup("agent")).toBe("sent 200");
    expect(lookup("missing")).toBeUndefined();
    writer.db.run("UPDATE messages SET content_json='null' WHERE sequence=401");
    expect(() => lookup("agent")).toThrow(/checksum/);
    // Stop at the newest owner match. Keep checking all sent candidates.
    writer.db.run("UPDATE messages SET metadata_json='{' WHERE sequence=0");
    expect(lookup("owner")).toBe("prompt 50");
    expect(() => lookup("missing")).toThrow(/malformed JSON/);
    writer.db.run("UPDATE messages SET metadata_json='{' WHERE sequence=1");
    expect(() => lookup("owner")).toThrow(/malformed JSON/);
  } finally {
    ask.mockRestore();
    clock.mockRestore();
    reader.close();
    writer.close();
  }
});

test("a queue change preserves the identical prefix and atomically replaces the remaining positions", () => {
  const store = new SqliteConversationStore({ path: pathFor("queue-prefix").path });
  const entry = (id: string) => ({ id, convId: "chat", text: id, timing: "message-end" as const, source: "daemon" as const, createdAt: 1 });
  const first = { ...entry("a"), text: "x".repeat(128 * 1024) };
  const b = entry("b"), c = entry("c");
  try {
    store.saveQueuedMessages([first, b]);
    store.db.exec(`
      CREATE TABLE touched (id TEXT);
      CREATE TRIGGER track_deleted AFTER DELETE ON queued_messages BEGIN INSERT INTO touched VALUES (OLD.id); END;
    `);
    store.saveQueuedMessages([{ ...first }, { ...b }, c]);
    store.saveQueuedMessages([first, b]);
    expect(store.db.query("SELECT id FROM touched").all()).toEqual([{ id: "c" }]);
    const edited = { ...b, subagentNotificationId: "receipt" };
    store.saveQueuedMessages([first, edited, c]);
    expect(store.loadQueuedMessages()).toEqual([first, edited, c]);
    expect(() => store.saveQueuedMessages([first, c, c])).toThrow(/UNIQUE/);
    expect(store.loadQueuedMessages()).toEqual([first, edited, c]);
    store.saveQueuedMessages([first, c, edited]);
    expect(store.loadQueuedMessages()).toEqual([first, c, edited]);
    // Recover even a stale duplicate position left in an old snapshot.
    store.db.run("UPDATE queued_messages SET position=1 WHERE id='b'");
    store.saveQueuedMessages([first, edited]);
    expect(store.loadQueuedMessages()).toEqual([first, edited]);
  } finally { store.close(); }
});

test("Ultrafast survives reopen, summaries, display pages, and direct clone", () => {
  const { path } = pathFor("ultrafast");
  let store = openEmptyTestStore({ path });
  const conv = savedFixture(store, "ultrafast");
  conv.fastMode = "ultrafast";
  store.save(conv);
  store.close();
  store = new SqliteConversationStore({ path });
  expect(store.load(conv.id)?.fastMode).toBe("ultrafast");
  expect(store.getSummary(conv.id)?.fastMode).toBe("ultrafast");
  expect(store.listSummaries()[0]?.fastMode).toBe("ultrafast");
  expect(store.loadDisplayPage(conv.id, 10)?.fastMode).toBe("ultrafast");
  store.cloneConversation(conv.id, { id: "ultrafast-clone", createdAt: 1, updatedAt: 1, sortOrder: 1, title: "clone" });
  expect(store.load("ultrafast-clone")?.fastMode).toBe("ultrafast");
  conv.fastMode = false;
  store.save(conv);
  expect(store.load(conv.id)?.fastMode).toBe(false);
  expect(store.integrityCheck().ok).toBe(true);
  store.close();
});

test("a subagent's summary names its parent; a top-level conversation's leaves it out", () => {
  const { path } = pathFor("parent-summary");
  let store = openEmptyTestStore({ path });
  const top = savedFixture(store, "top");
  const child = createConversation("child", "openai", "gpt-5.6-sol", 1, "child");
  child.subagentPolicy = { parentConversationId: "top", allowEdits: false, parentSystemInstructions: "", depth: 1 };
  store.save(child);
  const external = createConversation("external", "openai", "gpt-5.6-sol", 2, "external");
  external.subagentPolicy = { parentConversationId: null, allowEdits: false, parentSystemInstructions: "" };
  store.save(external);
  store.close();
  store = new SqliteConversationStore({ path });
  const listed = new Map(store.listSummaries().map(summary => [summary.id, summary]));
  expect(listed.get("child")?.parentConversationId).toBe("top");
  expect(store.getSummary("child")?.parentConversationId).toBe("top");
  expect(summarizeConversation(child).parentConversationId).toBe("top");
  const { parentSystemInstructions: _, ...subagentPolicy } = child.subagentPolicy;
  for (const summary of [listed.get("child")!, store.getSummary("child")!, summarizeConversation(child)]) {
    expect(summary.policy).toEqual({ subagentMaxDepth: null, subagentPolicy });
  }
  for (const id of [top.id, "external"]) {
    expect("parentConversationId" in listed.get(id)!).toBe(false);
    expect("parentConversationId" in store.getSummary(id)!).toBe(false);
  }
  expect("parentConversationId" in summarizeConversation(external)).toBe(false);
  store.close();
});

test("v9 migration preserves existing standard and Fast settings", () => {
  const { path } = pathFor("old-fast-modes");
  let store = new SqliteConversationStore({ path, targetSchemaVersion: 9 });
  for (const fast of [0, 1]) {
    store.db.query(`INSERT INTO conversations
      (id, provider, model, effort, fast_mode, created_at, updated_at, marked, pinned, sort_order, title, storage_generation)
      VALUES (?, 'openai', 'gpt-6-astra', 'low', ?, 1, 1, 0, 0, 0, 'old', 1)`).run(`old-${fast}`, fast);
  }
  store.close();
  store = new SqliteConversationStore({ path });
  expect(store.getSummary("old-0")?.fastMode).toBe(false);
  expect(store.getSummary("old-1")?.fastMode).toBe(true);
  expect(store.integrityCheck().ok).toBe(true);
  store.close();
});

test("Daybreak survives reopen, summaries, display pages, export and direct clone", () => {
  const { path } = pathFor("daybreak");
  let store = openEmptyTestStore({ path });
  const conv = savedFixture(store, "daybreak");
  conv.model = "gpt-6-sol-daybreak";
  conv.fastMode = true;
  store.save(conv);
  store.close();
  store = new SqliteConversationStore({ path });
  expect(store.load(conv.id)).toMatchObject({ model: "gpt-6-sol-daybreak", fastMode: true });
  expect(store.getSummary(conv.id)?.model).toBe("gpt-6-sol-daybreak");
  expect(store.listSummaries()[0]?.model).toBe("gpt-6-sol-daybreak");
  expect(store.loadDisplayPage(conv.id, 10)?.model).toBe("gpt-6-sol-daybreak");
  expect(store.exportConversation(conv.id)?.model).toBe("gpt-6-sol-daybreak");
  store.cloneConversation(conv.id, { id: "daybreak-clone", createdAt: 1, updatedAt: 1, sortOrder: 1, title: "clone" });
  expect(store.load("daybreak-clone")?.model).toBe("gpt-6-sol-daybreak");
  conv.model = "gpt-6-sol";
  store.save(conv);
  expect(store.load(conv.id)?.model).toBe("gpt-6-sol");
  expect(store.integrityCheck().ok).toBe(true);
  store.close();
});

test("v13 migration upgrades the retired Daybreak selection without rewriting history", () => {
  const { path } = pathFor("old-daybreak");
  let store = new SqliteConversationStore({ path, targetSchemaVersion: 13 });
  store.db.query(`INSERT INTO conversations
    (id, provider, model, effort, fast_mode, created_at, updated_at, marked, pinned, sort_order, title, storage_generation)
    VALUES ('old-daybreak', 'openai', 'gpt-daybreak-blue-latest', 'low', 0, 1, 1, 0, 0, 0, 'old', 1)`).run();
  store.close();
  store = new SqliteConversationStore({ path });
  expect(store.load("old-daybreak")).toMatchObject({ model: "gpt-6-sol-daybreak", effort: "low", fastMode: false });
  expect(store.getSummary("old-daybreak")).toMatchObject({ model: "gpt-6-sol-daybreak" });
  expect(store.integrityCheck().ok).toBe(true);
  store.close();
});

function logicalState(store: SqliteConversationStore, id: string) {
  const btw = store.loadConversationBtwState();
  return {
    exported: store.exportConversation(id),
    page: store.loadDisplayPage(id, 20),
    tools: store.loadToolOutputs(id),
    unread: store.loadUnreadConversationIds(),
    queue: store.loadQueuedMessages(),
    btw: {
      sessions: [...btw.btws].sort(([a], [b]) => a.localeCompare(b)),
      receipts: [...btw.seenSessionIds].map(([convId, ids]) => [convId, [...ids].sort()]).sort(([a], [b]) => String(a).localeCompare(String(b))),
    },
    history: store.db.query<Record<string, unknown>, []>("SELECT stack, position, entry_json FROM sidebar_history ORDER BY stack, position").all(),
    conversationRow: store.db.query<Record<string, unknown>, [string]>("SELECT * FROM conversations WHERE id=?").get(id),
    blobRows: store.db.query<Record<string, unknown>, [string]>("SELECT kind, ordinal, payload_bytes, content_hash FROM message_blobs WHERE conversation_id=? ORDER BY message_sequence, kind, ordinal").all(id),
    ftsRows: store.db.query<Record<string, unknown>, [string]>("SELECT conversation_id, title FROM conversation_title_fts WHERE conversation_id=?").all(id),
  };
}

describe("SQLite transaction fault boundaries", () => {
  test.skipIf(process.platform !== "linux")("only long checkpoints ask ahead and hint failures leave the receipt intact", () => {
    const path = pathFor("seal-ahead").path;
    const store = new SqliteConversationStore({ path, checkpointReadAhead: new Int32Array(new SharedArrayBuffer(4)) });
    const ask = spyOn(RowPages.prototype, "askIndex").mockImplementation(() => { throw new Error("unavailable"); });
    try {
      for (const length of [4, 600]) {
        const conv = createConversation(`checkpoint-${length}`, "openai", "gpt-5.6-sol", 0);
        for (let i = 0; i < length; i++) conv.messages.push({ role: i % 2 ? "assistant" : "user", content: String(i), metadata: null });
        conv.activeContext = {
          version: 1, kind: "openai_native", provider: "openai", model: conv.model,
          messages: [{ role: "assistant", content: [], providerData: { openai: { compactionItems: [{ encryptedContent: "opaque" }] } } }],
          transcriptHistoryCount: length, transcriptPrefixHash: historyPrefixHash(conv.messages, length),
          windowId: conv.id, windowNumber: 1, compactedAt: 1, compactionCount: 1,
        };
        store.save(conv);
        expect(ask.mock.calls).toHaveLength(length === 4 ? 0 : 2);
        expect(store.db.query<{ sequence_floor: number }, [string]>(
          "SELECT sequence_floor FROM checkpoint_integrity WHERE conversation_id=?",
        ).get(conv.id)?.sequence_floor).toBe(length);
        expect(store.load(conv.id)?.activeContext).toEqual(conv.activeContext);
      }
    } finally { ask.mockRestore(); store.close(); }
  });

  test("a checkpoint counts archived bytes during the summary scan, retaining SQLite overflow checks", () => {
    const store = openEmptyTestStore({ path: pathFor("checkpoint-bytes").path });
    try {
      const conv = savedFixture(store, "checkpoint-bytes");
      const sum = () => store.db.query<{ n: number }, []>("SELECT SUM(content_bytes) AS n FROM messages").get()!.n;
      const receipt = () => store.db.query<{ archived_bytes: number }, []>("SELECT archived_bytes FROM checkpoint_integrity").get()!;
      const save = (windowNumber: number) => {
        conv.activeContext = {
          version: 1, kind: "openai_native", provider: "openai", model: conv.model,
          messages: [{ role: "assistant", content: [], providerData: { openai: { compactionItems: [{ encryptedContent: "opaque" }] } } }],
          transcriptHistoryCount: 2, transcriptPrefixHash: historyPrefixHash(conv.messages, 2),
          windowId: `${conv.id}:${windowNumber}`, windowNumber, compactedAt: 1, compactionCount: 1,
        };
        store.saveContextAttribution(conv);
      };
      const queries = spyOn(store.db, "query");
      try {
        save(1);
        expect(queries.mock.calls.filter(([sql]) => /SUM\(content_bytes\)/i.test(sql))).toHaveLength(0);
      } finally { queries.mockRestore(); }
      expect(receipt().archived_bytes).toBe(sum());

      // SQLite can sum integers exactly where JavaScript would round an operand.
      store.db.run("UPDATE messages SET content_bytes=CASE sequence WHEN 0 THEN 9007199254740993 ELSE -9007199254740992 END");
      save(2);
      expect(receipt().archived_bytes).toBe(1);
      store.db.run("UPDATE messages SET content_bytes=9223372036854775807");
      expect(() => save(3)).toThrow(/integer overflow/);
      expect(receipt().archived_bytes).toBe(1);
    } finally { store.close(); }
  });

  test("retains invalid checkpoints across load/save so replay cannot silently rebuild the archive", () => {
    const { path } = pathFor("invalid-checkpoint");
    const store = openEmptyTestStore({ path });
    try {
      const conv = savedFixture(store, "invalid-checkpoint");
      conv.lastContextTokens = 42;
      conv.activeContext = {
        version: 1, kind: "openai_native", provider: "openai", model: conv.model,
        accountScope: "account-a",
        messages: [{role: "assistant", content: [], providerData: {openai: {
          compactionItems: [{encryptedContent: "preserve-me"}],
        }}}],
        transcriptHistoryCount: 2, transcriptPrefixHash: "invalid-prefix",
        windowId: `${conv.id}:1`, windowNumber: 1, compactedAt: 1, compactionCount: 1,
      };
      store.save(conv);
      const loaded = store.load(conv.id)!;
      expect(loaded.activeContext).toEqual(conv.activeContext);
      expect(loaded.lastContextTokens).toBeNull();
      expect(() => buildConversationApiContext(loaded, "account-a")).toThrow(/checkpoint is invalid/);
      loaded.title = "unrelated metadata update";
      store.save(loaded);
      const reloaded = store.load(conv.id)!;
      expect(reloaded.activeContext).toEqual(conv.activeContext);
      expect(() => buildConversationApiContext(reloaded, "account-a")).toThrow(/checkpoint is invalid/);
    } finally { store.close(); }
  });

  test("clones normalized rows atomically and rebinds clone-specific state", () => {
    const { path } = pathFor("direct-clone");
    const points: string[] = [];
    let throwAt: string | null = null;
    const store = openEmptyTestStore({
      path,
      faultInjection(point) {
        points.push(point);
        if (point === throwAt) throw new Error(`injected ${point}`);
      },
    });
    const source = createConversation("direct-clone-source", "openai", "gpt-5.6-sol", 3, "source");
    source.goal = {
      objective: "must not be inherited",
      status: "active",
      pausable: true,
      completable: true,
      createdAt: 1,
      updatedAt: 1,
      turns: 0,
    };
    source.subagentMaxDepth = 2;
    source.subagentPolicy = {
      parentConversationId: "parent",
      allowEdits: false,
      parentSystemInstructions: "parent constraints",
    };
    source.toolPolicy = false; // Opaque historical payloads are not capability configuration.
    source.messages.push(
      { role: "user", content: "first", metadata: null },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "clone-tool", name: "bash", input: { command: "printf ok" } }],
        metadata: null,
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "clone-tool", content: "large deferred result".repeat(10_000) }],
        metadata: null,
      },
      { role: "assistant", content: "first answer", metadata: null },
    );
    const compactedPrefixHash = historyPrefixHash(source.messages, 4);
    const sourceWindowId = `${source.id}:1`;
    source.activeContext = {
      version: 1,
      kind: "openai_native",
      provider: "openai",
      model: source.model,
      messages: [{
        role: "assistant",
        content: [],
        metadata: null,
        providerData: { openai: { compactionItems: [{ encryptedContent: "opaque" }] } },
        contextCheckpoint: {
          version: 1,
          provider: "openai",
          model: source.model,
          windowId: sourceWindowId,
          transcriptHistoryCount: 4,
          transcriptPrefixHash: compactedPrefixHash,
          contextTokens: 100,
        },
      }],
      transcriptHistoryCount: 4,
      transcriptPrefixHash: compactedPrefixHash,
      compactionHistoryCount: 4,
      compactionPrefixHash: compactedPrefixHash,
      windowId: sourceWindowId,
      windowNumber: 1,
      compactedAt: 123,
      compactionCount: 1,
    };
    source.messages.push({
      role: "user",
      content: "tail",
      metadata: null,
      contextCheckpoint: {
        version: 1,
        provider: "openai",
        model: source.model,
        windowId: sourceWindowId,
        transcriptHistoryCount: 4,
        transcriptPrefixHash: compactedPrefixHash,
        contextTokens: 200,
      },
    });
    store.save(source);

    const target = {
      id: "direct-clone-target",
      title: "source 📋",
      sortOrder: 3.5,
      createdAt: 500,
      updatedAt: 500,
    };
    points.length = 0;
    expect(store.cloneConversation(source.id, target)).toMatchObject({
      id: target.id,
      title: target.title,
      sortOrder: target.sortOrder,
      goal: null,
    });
    expect(points).toEqual([
      "clone.after-conversation",
      "clone.after-messages",
      "clone.after-display",
      "clone.before-commit",
    ]);
    expect(store.popUndoEntry()).toEqual({ type: "conversation_removed", id: target.id });

    const expected = clonedConversationValue(source, target);
    expect(expected.toolPolicy).toEqual(source.toolPolicy);
    const cloned = store.load(target.id)!;
    expect(cloned.messages).toEqual(expected.messages);
    expect(cloned.activeContext).toEqual(expected.activeContext);
    expect(cloned.goal ?? null).toBeNull();
    expect(cloned.subagentMaxDepth ?? null).toBeNull();
    expect(cloned.subagentPolicy ?? null).toBeNull();
    expect(cloned.toolPolicy).toEqual(source.toolPolicy);
    expect(store.loadToolOutputs(target.id)).toEqual([]);
    expect(store.loadToolOutputs(target.id, ["clone-tool"])).toEqual([]);

    const sourceUser = store.loadDisplayPage(source.id, 20)?.entries.find((entry) => entry.type === "user" && entry.text === "tail");
    const clonedUser = store.loadDisplayPage(target.id, 20)?.entries.find((entry) => entry.type === "user");
    expect(clonedUser).toMatchObject({ type: "user", text: "tail" });
    expect((clonedUser as any)?.unwindFingerprint).toMatch(/^page-v2:/);
    expect((clonedUser as any)?.unwindFingerprint).toBe((sourceUser as any)?.unwindFingerprint);

    // A forced verification save must find every copied/rebound message hash
    // current; otherwise it would rewrite the transcript suffix.
    points.length = 0;
    store.save(cloned, { forceMessages: true });
    expect(points).not.toContain("save.after-messages");

    throwAt = "clone.after-messages";
    expect(() => store.cloneConversation(source.id, {
      ...target,
      id: "direct-clone-rolled-back",
    })).toThrow("injected clone.after-messages");
    expect(store.has("direct-clone-rolled-back")).toBe(false);
    expect(store.popUndoEntry()).toBeNull();
    expect(store.integrityCheck().ok).toBe(true);
    store.close();
  });

  test("appends and pops sidebar history without rewriting older rows", () => {
    const { path } = pathFor("targeted-sidebar-history");
    const store = openEmptyTestStore({ path });
    store.pushUndoEntry({ type: "conversation_renamed", convId: "one", title: "before one" });
    store.pushUndoEntry({ type: "conversation_renamed", convId: "two", title: "before two" });
    store.pushRedoEntry({ type: "conversation_marked", convId: "redo", marked: false });
    store.db.exec(`
      CREATE TRIGGER reject_old_sidebar_history_delete
      BEFORE DELETE ON sidebar_history
      WHEN old.stack='undo' AND old.position < 2
      BEGIN SELECT RAISE(FAIL, 'rewrote old undo history'); END;
    `);

    expect(() => store.pushTrashEntry({ type: "conversation_marked", convId: "three", marked: false })).not.toThrow();
    expect(store.db.query<{ position: number }, []>("SELECT position FROM sidebar_history WHERE stack='undo' ORDER BY position").all())
      .toEqual([{ position: 0 }, { position: 1 }, { position: 2 }]);
    expect(store.db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM sidebar_history WHERE stack='redo'").get()?.count).toBe(0);
    expect(store.popUndoEntry()).toEqual({ type: "conversation_marked", convId: "three", marked: false });
    store.close();
  });

  test("recovers WAL after an abrupt process exit inside a transaction", () => {
    const { root, path } = pathFor("abrupt-wal");
    let store = new SqliteConversationStore({ path });
    savedFixture(store, "abrupt-wal");
    store.close();

    const modulePath = join(import.meta.dir, "sqlite-conversation-store.ts");
    const child = Bun.spawnSync([
      process.execPath,
      "-e",
      `const { SqliteConversationStore } = await import(${JSON.stringify(modulePath)});\n` +
      `const store = new SqliteConversationStore({ path: ${JSON.stringify(path)}, faultInjection(point) { if (point === "save.after-messages") process.exit(73); } });\n` +
      `const conv = store.load("abrupt-wal");\n` +
      `conv.messages.push({ role: "user", content: "uncommitted", metadata: null });\n` +
      `store.save(conv);`,
    ], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, EXOCORTEX_CONFIG_DIR: root },
    });
    expect(child.exitCode).toBe(73);

    store = new SqliteConversationStore({ path });
    expect(store.load("abrupt-wal")?.messages).toHaveLength(2);
    expect(store.integrityCheck().ok).toBe(true);
    store.close();
  });

  test("the WAL file shrinks when it starts over", () => {
    const { path } = pathFor("wal-limit");
    const store = new SqliteConversationStore({ path });
    const size = () => statSync(`${path}-wal`).size;
    store.db.exec("CREATE TABLE filler(body BLOB); INSERT INTO filler VALUES (randomblob(1000000))");
    expect(size()).toBeGreaterThan(1_000_000);
    store.checkpoint("PASSIVE");
    store.db.exec("CREATE TABLE later(n INTEGER)");
    expect(size()).toBeLessThan(200_000);
    store.close();
  });

  test("recovers a committed clone before its deferred WAL checkpoint", () => {
    const { root, path } = pathFor("clone-deferred-checkpoint");
    let store = new SqliteConversationStore({ path });
    const source = createConversation("clone-deferred-source", "openai", "gpt-5.6-sol", 0, "source");
    source.messages.push(
      { role: "user", content: "run", metadata: null },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "deferred-tool", name: "bash", input: {} }],
        metadata: null,
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "deferred-tool", content: "durable payload".repeat(1_000) }],
        metadata: null,
      },
    );
    store.save(source);
    store.close();

    const modulePath = join(import.meta.dir, "sqlite-conversation-store.ts");
    const child = Bun.spawnSync([
      process.execPath,
      "-e",
      `const { SqliteConversationStore } = await import(${JSON.stringify(modulePath)});\n` +
      `const store = new SqliteConversationStore({ path: ${JSON.stringify(path)} });\n` +
      `store.cloneConversation("clone-deferred-source", { id: "clone-deferred-target", title: "clone", sortOrder: 1, createdAt: 2, updatedAt: 2 });\n` +
      `process.exit(0);`,
    ], {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, EXOCORTEX_CONFIG_DIR: root },
    });
    expect(child.exitCode).toBe(0);

    store = new SqliteConversationStore({ path });
    expect(store.load("clone-deferred-target")?.messages).toEqual(source.messages);
    expect(store.loadToolOutputs("clone-deferred-target")).toEqual([{
      toolCallId: "deferred-tool",
      outputRef: "2",
      output: "durable payload".repeat(1_000),
    }]);
    expect(store.integrityCheck().ok).toBe(true);
    store.close();
  });

  test("metadata saves leave message rows untouched and append changes only the suffix", () => {
    const { path } = pathFor("targeted-save");
    const points: string[] = [];
    const store = openEmptyTestStore({ path, faultInjection(point) { points.push(point); } });
    const conv = savedFixture(store, "targeted-save");
    const before = store.db.query<Record<string, unknown>, [string]>(`
      SELECT sequence, content_json, metadata_json, provider_data_json,
             context_tokens_json, context_checkpoint_json, content_hash, message_hash
      FROM messages WHERE conversation_id=? ORDER BY sequence
    `).all(conv.id);

    points.length = 0;
    conv.marked = true;
    conv.updatedAt += 1;
    store.save(conv);
    expect(points).not.toContain("save.after-messages");
    expect(store.db.query<Record<string, unknown>, [string]>(`
      SELECT sequence, content_json, metadata_json, provider_data_json,
             context_tokens_json, context_checkpoint_json, content_hash, message_hash
      FROM messages WHERE conversation_id=? ORDER BY sequence
    `).all(conv.id)).toEqual(before);

    points.length = 0;
    conv.messages.push({ role: "user", content: "suffix only", metadata: null });
    conv.updatedAt += 1;
    store.save(conv);
    expect(points).toContain("save.after-messages");
    const after = store.db.query<Record<string, unknown>, [string]>(`
      SELECT sequence, content_json, metadata_json, provider_data_json,
             context_tokens_json, context_checkpoint_json, content_hash, message_hash
      FROM messages WHERE conversation_id=? ORDER BY sequence
    `).all(conv.id);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after).toHaveLength(before.length + 1);
    store.close();
  });

  test("removing a message right before a prompt or a compaction divider removes it from stored pages", () => {
    const { path } = pathFor("moved-display-boundary");
    const store = openEmptyTestStore({ path });
    const conv = createConversation("moved-boundary", "openai", "gpt-5.6-sol", 0, "Moved boundary");
    const divider = (startedAt: number): StoredMessage => ({ role: "system", content: `compacted ${startedAt}`, metadata: {
      startedAt, endedAt: startedAt, model: conv.model, tokens: 0, kind: CONTEXT_COMPACTION_FINISHED_KIND,
    } });
    const error = (text: string): StoredMessage => ({ role: "system", content: `✗ ${text}`, metadata: null });
    const texts = (page = store.loadDisplayPage(conv.id, 20)!) => page.entries.map(entry => (entry as { text?: string }).text);
    conv.messages.push(
      { role: "user", content: "continue", metadata: null },
      error("one"),
      { role: "user", content: "report", metadata: null },
      error("two"),
      divider(1),
      divider(2),
      error("three"),
    );
    store.save(conv);
    const shown = ["continue", "✗ one", "report", "✗ two", "compacted 1", "compacted 2", "✗ three"];
    expect(texts()).toEqual(shown);
    for (const removed of ["✗ one", "✗ two", "compacted 1"]) {
      conv.messages.splice(conv.messages.findIndex(message => message.content === removed), 1);
      store.save(conv, { forceMessages: true });
      shown.splice(shown.indexOf(removed), 1);
      expect(texts()).toEqual(shown);
    }
    expect(store.integrityCheck().ok).toBe(true);
    store.close();
  });

  test("unwind preserves prefix rows and deletes only the canonical suffix", () => {
    const { path } = pathFor("targeted-unwind");
    const store = openEmptyTestStore({ path });
    const conv = createConversation("targeted-unwind", "openai", "gpt-5.6-sol", 0, "targeted");
    conv.messages.push(
      { role: "user", content: "keep", metadata: null },
      { role: "assistant", content: [{ type: "tool_use", id: "keep-tool", name: "bash", input: {} }], metadata: null },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "keep-tool", content: "prefix payload".repeat(10_000) }], metadata: null },
      { role: "assistant", content: "kept answer", metadata: null },
      { role: "user", content: "remove", metadata: null },
      { role: "assistant", content: "removed answer", metadata: null },
    );
    const compactedPrefixHash = historyPrefixHash(conv.messages, 4);
    conv.activeContext = {
      version: 1,
      kind: "openai_native",
      provider: "openai",
      model: "gpt-5.6-sol",
      messages: [{
        role: "assistant",
        content: [],
        providerData: { openai: { compactionItems: [{ encryptedContent: "opaque" }] } },
      }],
      transcriptHistoryCount: 4,
      transcriptPrefixHash: compactedPrefixHash,
      compactionHistoryCount: 4,
      compactionPrefixHash: compactedPrefixHash,
      windowId: `${conv.id}:1`,
      windowNumber: 1,
      compactedAt: 123,
      compactionCount: 1,
    };
    store.save(conv);
    const targetEntryIndex = store.displayEntryCountBeforeUser(conv.id, 1);
    expect(targetEntryIndex).not.toBeNull();
    const prefixRows = store.db.query<Record<string, unknown>, [string, number]>(`
      SELECT sequence, content_json, content_hash, message_hash
      FROM messages WHERE conversation_id=? AND sequence<? ORDER BY sequence
    `).all(conv.id, 4);
    const prefixBlob = store.db.query<Record<string, unknown>, [string, number]>(`
      SELECT message_sequence, kind, ordinal, payload_bytes, content_hash
      FROM message_blobs WHERE conversation_id=? AND message_sequence<?
    `).all(conv.id, 4);
    expect(prefixBlob).toHaveLength(1);

    store.db.exec(`
      CREATE TEMP TABLE message_mutations(kind TEXT NOT NULL, sequence INTEGER NOT NULL);
      CREATE TEMP TABLE active_context_mutations(kind TEXT NOT NULL);
      CREATE TEMP TRIGGER profile_message_delete AFTER DELETE ON main.messages BEGIN
        INSERT INTO message_mutations(kind, sequence) VALUES ('delete', old.sequence);
      END;
      CREATE TEMP TRIGGER profile_message_insert AFTER INSERT ON main.messages BEGIN
        INSERT INTO message_mutations(kind, sequence) VALUES ('insert', new.sequence);
      END;
      CREATE TEMP TRIGGER profile_active_delete AFTER DELETE ON main.active_contexts BEGIN
        INSERT INTO active_context_mutations(kind) VALUES ('delete');
      END;
      CREATE TEMP TRIGGER profile_active_insert AFTER INSERT ON main.active_contexts BEGIN
        INSERT INTO active_context_mutations(kind) VALUES ('insert');
      END;
    `);
    const result = { ...conv, messages: conv.messages.slice(0, 4), updatedAt: conv.updatedAt + 1 };
    store.saveUnwind(conv, result, 4, {
      operationId: "targeted-unwind-operation",
      userMessageIndex: 1,
      historyTotalEntries: targetEntryIndex!,
      messageCount: 4,
      supersededQueueIds: [],
    });

    expect(store.db.query<{ kind: string; sequence: number }, []>(
      "SELECT kind, sequence FROM message_mutations ORDER BY sequence",
    ).all()).toEqual([
      { kind: "delete", sequence: 4 },
      { kind: "delete", sequence: 5 },
    ]);
    expect(store.db.query<{ kind: string }, []>(
      "SELECT kind FROM active_context_mutations",
    ).all()).toEqual([]);
    expect(store.db.query<Record<string, unknown>, [string, number]>(`
      SELECT sequence, content_json, content_hash, message_hash
      FROM messages WHERE conversation_id=? AND sequence<? ORDER BY sequence
    `).all(conv.id, 4)).toEqual(prefixRows);
    expect(store.db.query<Record<string, unknown>, [string, number]>(`
      SELECT message_sequence, kind, ordinal, payload_bytes, content_hash
      FROM message_blobs WHERE conversation_id=? AND message_sequence<?
    `).all(conv.id, 4)).toEqual(prefixBlob);
    expect(store.load(conv.id)?.messages).toHaveLength(4);
    const receipt = store.getLastUnwindReceipt(conv);
    expect(store.getLastUnwindReceipt({ ...conv })).toEqual(receipt);
    expect(receipt).toMatchObject({
      operationId: "targeted-unwind-operation",
      userMessageIndex: 1,
      historyTotalEntries: targetEntryIndex,
    });
    expect(store.integrityCheck().ok).toBe(true);
    store.close();
  });

  test("unwind folds pending retained context attribution into the same transaction", () => {
    const { path } = pathFor("unwind-context-attribution");
    const store = openEmptyTestStore({ path });
    const conv = createConversation("unwind-context-attribution", "openai", "gpt-5.6-sol", 0, "attribution");
    conv.messages.push(
      { role: "user", content: "keep", metadata: null },
      { role: "assistant", content: "kept answer", metadata: null },
      { role: "user", content: "remove", metadata: null },
      { role: "assistant", content: "removed answer", metadata: null },
    );
    store.save(conv);
    const before = store.db.query<{ content_json: string; content_hash: string }, [string, number]>(`
      SELECT content_json, content_hash FROM messages WHERE conversation_id=? AND sequence=?
    `).get(conv.id, 0)!;

    // Provider usage can arrive while the edit request is waiting for a stream
    // abort. It is the one permitted retained-prefix mutation during unwind.
    conv.messages[0].contextTokens = null;
    const result = { ...conv, messages: conv.messages.slice(0, 2), updatedAt: conv.updatedAt + 1 };
    store.saveUnwind(conv, result, 2, {
      operationId: "attribution-unwind-operation",
      userMessageIndex: 1,
      historyTotalEntries: 2,
      messageCount: 2,
      supersededQueueIds: [],
    });

    const retained = store.db.query<{
      content_json: string;
      content_hash: string;
      context_tokens_json: string | null;
      has_context_tokens: number;
    }, [string, number]>(`
      SELECT content_json, content_hash, context_tokens_json, has_context_tokens
      FROM messages WHERE conversation_id=? AND sequence=?
    `).get(conv.id, 0)!;
    expect(retained).toEqual({
      ...before,
      context_tokens_json: null,
      has_context_tokens: 1,
    });
    const loaded = store.load(conv.id)!;
    expect(Object.hasOwn(loaded.messages[0], "contextTokens")).toBe(true);
    expect(loaded.messages[0].contextTokens).toBeNull();
    expect(store.integrityCheck().ok).toBe(true);
    store.close();
  });

  test("rolls back every save fault boundary without blob or FTS divergence", () => {
    for (const faultPoint of ["save.after-conversation", "save.after-messages", "save.after-display", "save.before-commit"]) {
      const { path } = pathFor(faultPoint.replaceAll(".", "-"));
      let armed = false;
      let store = openEmptyTestStore({ path, faultInjection(point) {
        if (armed && point === faultPoint) throw new Error(`injected ${faultPoint}`);
      } });
      const conv = savedFixture(store, `fault-${faultPoint}`);
      const before = logicalState(store, conv.id);
      conv.title = `changed-${faultPoint}`;
      conv.messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `call-${faultPoint}`, content: "large".repeat(1_000) }], metadata: null });
      armed = true;
      expect(() => store.save(conv)).toThrow(`injected ${faultPoint}`);
      armed = false;
      expect(logicalState(store, conv.id)).toEqual(before);
      expect(store.integrityCheck().ok).toBe(true);
      store.close();

      store = new SqliteConversationStore({ path });
      expect(logicalState(store, conv.id)).toEqual(before);
      expect(store.integrityCheck().ok).toBe(true);
      store.close();
    }
  });

  test("rolls back every unwind fault boundary including queue and receipts", () => {
    for (const faultPoint of ["unwind.after-conversation", "unwind.after-messages", "unwind.before-commit"]) {
      const { path } = pathFor(faultPoint.replaceAll(".", "-"));
      let armed = false;
      let store = openEmptyTestStore({ path, faultInjection(point) {
        if (armed && point === faultPoint) throw new Error(`injected ${faultPoint}`);
      } });
      const conv = savedFixture(store, `fault-${faultPoint}`);
      conv.messages.push({ role: "user", content: "remove", metadata: null });
      store.save(conv);
      store.saveQueuedMessages([{ id: `queue-${faultPoint}`, convId: conv.id, text: "queued", timing: "message-end", source: "daemon", createdAt: 1 }]);
      const before = logicalState(store, conv.id);
      const result = { ...conv, messages: conv.messages.slice(0, 2), updatedAt: conv.updatedAt + 1 };
      armed = true;
      expect(() => store.saveUnwind(conv, result, 2, {
        operationId: `operation-${faultPoint}`, userMessageIndex: 1,
        historyTotalEntries: 2, messageCount: 2, supersededQueueIds: [`queue-${faultPoint}`],
      })).toThrow(`injected ${faultPoint}`);
      armed = false;
      expect(logicalState(store, conv.id)).toEqual(before);
      expect(store.hasConversationUnwindReceipt(conv.id)).toBe(false);
      store.close();

      store = new SqliteConversationStore({ path });
      expect(logicalState(store, conv.id)).toEqual(before);
      expect(store.integrityCheck().ok).toBe(true);
      store.close();
    }
  });

  test("rolls back every delete fault boundary including unread BTW and history stacks", () => {
    for (const faultPoint of ["delete.after-conversations", "delete.before-commit"]) {
      const { path } = pathFor(faultPoint.replaceAll(".", "-"));
      let armed = false;
      let store = openEmptyTestStore({ path, faultInjection(point) {
        if (armed && point === faultPoint) throw new Error(`injected ${faultPoint}`);
      } });
      const conv = savedFixture(store, `fault-${faultPoint}`);
      store.saveUnreadConversationIds([conv.id]);
      store.saveConversationBtwState({
        btws: new Map([[conv.id, { sessionId: `btw-${faultPoint}`, query: "q", provider: "openai", model: conv.model, startedAt: 1, endedAt: null, phase: "running", text: "", status: "streaming" }]]),
        seenSessionIds: new Map([[conv.id, new Set([`btw-${faultPoint}`])]]),
      });
      store.pushUndoEntry({ type: "conversation_renamed", convId: conv.id, title: "old" });
      store.pushRedoEntry({ type: "conversation_marked", convId: conv.id, marked: false });
      const before = logicalState(store, conv.id);
      armed = true;
      expect(() => store.trashConversations([conv.id], true)).toThrow(`injected ${faultPoint}`);
      armed = false;
      expect(logicalState(store, conv.id)).toEqual(before);
      expect(store.has(conv.id)).toBe(true);
      store.close();

      store = new SqliteConversationStore({ path });
      expect(logicalState(store, conv.id)).toEqual(before);
      expect(store.integrityCheck().ok).toBe(true);
      store.close();
    }
  });

  test("rolls back conversation, message, and display writes together", () => {
    const { path } = pathFor("save-fault");
    let store = openEmptyTestStore({ path });
    savedFixture(store, "save-fault");
    store.close();

    store = new SqliteConversationStore({ path, faultInjection(point) {
      if (point === "save.after-messages") throw new Error("injected save crash");
    } });
    const conv = store.load("save-fault")!;
    conv.title = "after";
    conv.messages.push({ role: "user", content: "must roll back", metadata: null });
    expect(() => store.save(conv)).toThrow("injected save crash");
    store.close();

    store = new SqliteConversationStore({ path });
    expect(store.load("save-fault")?.title).toBe("before");
    expect(store.load("save-fault")?.messages).toHaveLength(2);
    expect(store.loadDisplayPage("save-fault", 5)?.totalEntries).toBe(2);
    expect(store.integrityCheck().ok).toBe(true);
    store.close();
  });

  test("rolls back delete and undo-stack mutation together", () => {
    const { path } = pathFor("delete-fault");
    let store = openEmptyTestStore({ path });
    savedFixture(store, "delete-fault");
    store.close();

    store = new SqliteConversationStore({ path, faultInjection(point) {
      if (point === "delete.before-commit") throw new Error("injected delete crash");
    } });
    expect(() => store.trashConversations(["delete-fault"])).toThrow("injected delete crash");
    expect(store.has("delete-fault")).toBe(true);
    expect(store.popUndoEntry()).toBeNull();
    store.close();
  });

  test("rolls back unwind, receipt, and queue tombstone deletion together", () => {
    const { path } = pathFor("unwind-fault");
    let store = openEmptyTestStore({ path });
    const base = savedFixture(store, "unwind-fault");
    base.messages.push({ role: "user", content: "remove", metadata: null });
    store.save(base);
    store.saveQueuedMessages([{
      id: "unwind-queue", convId: base.id, text: "queued", timing: "message-end", source: "daemon", createdAt: 1,
    }]);
    store.close();

    store = new SqliteConversationStore({ path, faultInjection(point) {
      if (point === "unwind.before-commit") throw new Error("injected unwind crash");
    } });
    const loaded = store.load(base.id)!;
    const result = { ...loaded, messages: loaded.messages.slice(0, 2), updatedAt: loaded.updatedAt + 1 };
    expect(() => store.saveUnwind(loaded, result, 2, {
      operationId: "unwind-op", userMessageIndex: 1, historyTotalEntries: 2,
      messageCount: 2, supersededQueueIds: ["unwind-queue"],
    })).toThrow("injected unwind crash");
    expect(store.load(base.id)?.messages).toHaveLength(3);
    expect(store.loadQueuedMessages().map((entry) => entry.id)).toEqual(["unwind-queue"]);
    expect(store.hasConversationUnwindReceipt(base.id)).toBe(false);
    store.close();
  });
});

describe("SQLite maintenance", () => {
  test("round-trips conversation and folder mute state", () => {
    const { path } = pathFor("muting");
    const store = openEmptyTestStore({ path });
    const conv = createConversation("muting", "openai", "gpt-5.6-sol");
    conv.muted = true;
    store.save(conv);
    store.saveFolders([
      { id: "muted-folder", name: "Muted", parentId: null, createdAt: 1, updatedAt: 1, pinned: false, muted: true, sortOrder: 0 },
      { id: "child-folder", name: "Child", parentId: "muted-folder", createdAt: 2, updatedAt: 2, pinned: false, muted: false, sortOrder: 1 },
    ]);

    expect(store.getSummary(conv.id)?.muted).toBe(true);
    expect(store.load(conv.id)?.muted).toBe(true);
    expect(store.loadFolders()).toEqual([
      expect.objectContaining({ id: "muted-folder", muted: true }),
      expect.objectContaining({ id: "child-folder", muted: false }),
    ]);
    store.close();
  });

  test("retains opaque legacy tool metadata through saves and exports", () => {
    const { path } = pathFor("tool-policy");
    const store = openEmptyTestStore({ path });
    const conv = createConversation("tool-policy", "openai", "gpt-5.6-sol");
    conv.toolPolicy = {
      internal: ["read", "write"],
      external: ["google"],
      knownExternal: ["google", "duo"],
      customToolModules: [{ path: "/old/module.ts", digest: "old-digest", tools: [] }],
      unknownLegacyField: { keep: true },
    };
    store.save(conv);
    expect(store.load(conv.id)?.toolPolicy).toEqual(conv.toolPolicy);
    const loaded = store.load(conv.id)!;
    loaded.title = "Renamed without changing legacy metadata";
    store.save(loaded);
    expect(store.exportConversation(conv.id)?.toolPolicy).toEqual(conv.toolPolicy);
    expect(store.db.query<{ tool_policy_json: string | null }, [string]>("SELECT tool_policy_json FROM conversations WHERE id=?").get(conv.id)?.tool_policy_json).toBe(JSON.stringify(conv.toolPolicy));
    store.close();
  });

  test("restore includes committed messages still in the source WAL", () => {
    const { root, path } = pathFor("restore-wal");
    const source = new SqliteConversationStore({ path });
    const admin = new SqliteConversationStore({ inMemory: true });
    try {
      savedFixture(source, "checkpointed");
      source.checkpoint("TRUNCATE");
      savedFixture(source, "recent");
      expect(statSync(`${path}-wal`).size).toBeGreaterThan(0);
      const restored = admin.restoreToNewFile(path, join(root, "restored.sqlite3"));
      const snapshot = new SqliteConversationStore({ path: restored, readonly: true });
      try {
        expect(snapshot.load("checkpointed")?.messages).toHaveLength(2);
        expect(snapshot.load("recent")?.messages.map(message => message.content)).toEqual(["keep", "answer"]);
      } finally { snapshot.close(); }
    } finally {
      admin.close();
      source.close();
    }
  });

  test("backs up, checks, restores to a new file, and exports normalized JSON", () => {
    const { root, path } = pathFor("maintenance");
    const store = new SqliteConversationStore({ path });
    savedFixture(store, "maintenance");
    savedFixture(store, "maintenance-deleted");
    expect(store.trashConversations(["maintenance-deleted"])).toEqual(["maintenance-deleted"]);
    store.pushRedoEntry({ type: "conversation_removed", id: "maintenance" });
    const backup = store.backup(join(root, "backup.sqlite3"));
    const backupDb = new Database(backup, { readonly: true });
    const check = backupDb.query<Record<string, string>, []>("PRAGMA quick_check").get();
    expect(check && Object.values(check)[0]).toBe("ok");
    backupDb.close();

    expect(() => store.backup(backup)).toThrow("already exists");
    const restored = store.restoreToNewFile(backup, join(root, "restored.sqlite3"));
    expect(() => store.restoreToNewFile(backup, restored)).toThrow("already exists");
    const restoredStore = new SqliteConversationStore({ path: restored });
    expect(restoredStore.load("maintenance")?.messages).toHaveLength(2);
    expect(restoredStore.load("maintenance-deleted")).toBeNull();
    expect(restoredStore.load("maintenance-deleted", true)?.messages).toHaveLength(2);
    restoredStore.close();

    const exportRoot = join(root, "export");
    const manifest = store.exportAll(exportRoot);
    expect(manifest.conversations).toHaveLength(2);
    expect(manifest.conversations.find((entry) => entry.id === "maintenance-deleted")?.deleted).toBe(true);
    expect(JSON.parse(readFileSync(join(exportRoot, "conversations", "maintenance.json"), "utf8"))).toMatchObject({ version: 20, id: "maintenance" });
    expect(JSON.parse(readFileSync(join(exportRoot, "trash", "maintenance-deleted.json"), "utf8"))).toMatchObject({ version: 20, id: "maintenance-deleted" });
    expect(JSON.parse(readFileSync(join(exportRoot, "trash", "trash.json"), "utf8"))).toEqual([
      { type: "conversation", id: "maintenance-deleted" },
    ]);
    expect(JSON.parse(readFileSync(join(exportRoot, "trash", "redo.json"), "utf8"))).toEqual([
      { type: "conversation_removed", id: "maintenance" },
    ]);
    expect(store.diagnostics()).toMatchObject({
      schemaVersion: 16,
      liveConversations: 1,
      deletedConversations: 1,
      messages: 4,
      importStatus: "not-run",
    });
    store.close();
  });

  test("separates and reconstructs large tool/image payloads without orphans", () => {
    const { path } = pathFor("blobs");
    const store = openEmptyTestStore({ path });
    const conv = createConversation("blobs", "openai", "gpt-5.6-sol", 0, "blobs");
    const content: StoredMessage["content"] = [
      { type: "text", text: "payloads" },
      { type: "tool_result", tool_use_id: "tool-1", content: "tool-output".repeat(10_000), is_error: true },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "image-base64".repeat(10_000) } },
    ];
    conv.messages.push({ role: "user", content, metadata: null });
    store.save(conv);

    const storedContentStatement = store.db.query<{ content_json: string }, []>("SELECT content_json FROM messages");
    const storedContent = storedContentStatement.get()!.content_json;
    storedContentStatement.finalize();
    expect(storedContent).not.toContain("tool-output");
    expect(storedContent).not.toContain("image-base64");
    // Verifying the mapping and reconstructing the message share one
    // decoding of each row, even when the tool and image are interleaved.
    const payloads = store.db.query<{ payload_json: string }, []>("SELECT payload_json FROM message_blobs").all();
    const parse = spyOn(JSON, "parse");
    try {
      const verified = store.loadRuntimeWindow("blobs", "test", true)!.result.conversation.messages[0]!.content;
      expect(verified).toEqual(content);
      expect(verified).not.toBe(content);
      for (const value of [storedContent, ...payloads.map(row => row.payload_json)]) {
        expect(parse.mock.calls.filter(([text]) => text === value).length).toBe(1);
      }
    } finally { parse.mockRestore(); }
    expect(store.load("blobs")?.messages[0]?.content).toEqual(content);
    expect(store.loadToolOutputs("blobs")).toEqual([{
      toolCallId: "tool-1",
      outputRef: "0",
      output: "tool-output".repeat(10_000),
    }]);
    expect(store.diagnostics()).toMatchObject({ messageBlobs: 2, toolOutputReferences: 1 });

    const deleteStatement = store.db.query("DELETE FROM conversations WHERE id='blobs'");
    deleteStatement.run();
    deleteStatement.finalize();
    expect(store.diagnostics()).toMatchObject({ messageBlobs: 0, toolOutputReferences: 0, messages: 0 });
    expect(store.integrityCheck().ok).toBe(true);
    store.close();
  });

  test("re-homes copy-on-write clone blobs when owners are rewritten or deleted", () => {
    const { path } = pathFor("clone-blob-cow");
    const store = openEmptyTestStore({ path });
    const source = createConversation("clone-blob-source", "openai", "gpt-5.6-sol", 0, "source");
    source.messages.push(
      { role: "user", content: "run it", metadata: null },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "cow-tool", name: "bash", input: { command: "printf old" } }],
        metadata: null,
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "cow-tool", content: "old payload".repeat(10_000) }],
        metadata: null,
      },
      { role: "assistant", content: "done", metadata: null },
    );
    store.save(source);

    const targets = ["clone-blob-a", "clone-blob-b"];
    expect(store.cloneConversation(source.id, {
      id: targets[0], title: "a", sortOrder: 1, createdAt: 10, updatedAt: 10,
    })?.id).toBe(targets[0]);
    // Cloning an alias flattens directly to the immutable physical owner.
    expect(store.cloneConversation(targets[0], {
      id: targets[1], title: "b", sortOrder: 2, createdAt: 20, updatedAt: 20,
    })?.id).toBe(targets[1]);
    expect(store.db.query<{ count: number }, []>(`
      SELECT COUNT(*) AS count FROM message_blobs
      WHERE conversation_id IN ('clone-blob-source','clone-blob-a','clone-blob-b')
    `).get()!.count).toBe(1);
    expect(store.db.query<{ count: number }, []>(`
      SELECT COUNT(*) AS count FROM message_blob_aliases
      WHERE conversation_id IN ('clone-blob-a','clone-blob-b')
    `).get()!.count).toBe(2);

    const resultBlock = Array.isArray(source.messages[2].content) ? source.messages[2].content[0] : null;
    if (!resultBlock || resultBlock.type !== "tool_result") throw new Error("missing fixture tool result");
    resultBlock.content = "new payload";
    store.save(source, { forceMessages: true });
    expect(store.loadToolOutputs(source.id)).toEqual([{ toolCallId: "cow-tool", outputRef: "2", output: "new payload" }]);
    for (const id of targets) {
      expect(store.loadToolOutputs(id)).toEqual([{
        toolCallId: "cow-tool",
        outputRef: "2",
        output: "old payload".repeat(10_000),
      }]);
    }

    const cloneOwners = store.db.query<{ conversation_id: string }, []>(`
      SELECT conversation_id FROM message_blobs
      WHERE conversation_id IN ('clone-blob-a','clone-blob-b')
    `).all();
    expect(cloneOwners).toHaveLength(1);
    expect(store.db.query<{ count: number }, []>(`
      SELECT COUNT(*) AS count FROM message_blob_aliases
      WHERE conversation_id IN ('clone-blob-a','clone-blob-b')
    `).get()!.count).toBe(1);

    const ownerId = cloneOwners[0].conversation_id;
    const survivorId = targets.find((id) => id !== ownerId)!;
    store.db.query("DELETE FROM conversations WHERE id=?").run(ownerId);
    expect(store.loadToolOutputs(survivorId)).toEqual([{
      toolCallId: "cow-tool",
      outputRef: "2",
      output: "old payload".repeat(10_000),
    }]);
    expect(store.db.query<{ count: number }, [string]>(`
      SELECT COUNT(*) AS count FROM message_blobs WHERE conversation_id=?
    `).get(survivorId)!.count).toBe(1);
    expect(store.db.query<{ count: number }, [string]>(`
      SELECT COUNT(*) AS count FROM message_blob_aliases WHERE conversation_id=?
    `).get(survivorId)!.count).toBe(0);
    expect(store.integrityCheck().ok).toBe(true);
    store.close();
  });

  test("reused provider call IDs identify separate bodies across appends, pages and batches", () => {
    const { path } = pathFor("repeated-tool-outputs");
    const store = openEmptyTestStore({ path });
    const conv = createConversation("repeated", "openai", "gpt-5.6-sol", 0, "Repeated");
    const add = (label: string) => {
      conv.messages.push(
        { role: "user", content: label, metadata: null },
        { role: "assistant", content: [{ type: "tool_use", id: "call_0", input: {}, name: "read" }], metadata: null },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "call_0", content: label }], metadata: null },
      );
    };
    for (let i = 0; i < 33; i++) add(String(i));
    store.save(conv);
    add("last");
    store.save(conv);
    const all = store.loadToolOutputs(conv.id, ["call_0"])!;
    expect(all).toHaveLength(34);
    const refs = all.map(item => item.outputRef);
    expect(new Set(refs).size).toBe(all.length);
    expect(refs.every(Boolean)).toBe(true);
    expect(collectToolOutputs(conv.messages)).toEqual(all);
    expect([...store.readAllToolOutputs(conv.id)]).toEqual([true, ...all]);
    const pageRefs = (turns: number) => store.loadDisplayPage(conv.id, turns)!.entries.flatMap(entry =>
      entry.type === "ai" ? entry.blocks.flatMap(b => b.type === "tool_result" ? [b.outputRef] : []) : []);
    expect(pageRefs(1)).toEqual(refs.slice(-1));
    expect(pageRefs(40)).toEqual(refs);
    store.close();
  });

  test("loads only selected tool-result payloads", () => {
    const { path } = pathFor("selected-tool-outputs");
    const store = openEmptyTestStore({ path });
    const conv = createConversation("selected-tool-outputs", "openai", "gpt-5.6-sol", 0, "Selected outputs");
    conv.messages.push({
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "tool-1", content: "first output", is_error: false },
        { type: "tool_result", tool_use_id: "tool-2", content: "second output", is_error: false },
      ],
      metadata: null,
    });
    store.save(conv);

    expect(store.loadToolOutputs(conv.id, ["tool-2", "missing", "tool-2"])).toEqual([
      { toolCallId: "tool-2", outputRef: "0.1", output: "second output" },
    ]);
    expect(store.loadToolOutputs(conv.id, [])).toEqual([]);
    expect(store.loadToolOutputs(conv.id)).toEqual([
      { toolCallId: "tool-1", outputRef: "0", output: "first output" },
      { toolCallId: "tool-2", outputRef: "0.1", output: "second output" },
    ]);
    store.close();
  });

  test("round-trips stored messages from the retired realtime-call feature", () => {
    const { path } = pathFor("legacy-call-messages");
    let store = openEmptyTestStore({ path });
    const conv = createConversation("legacy-call-messages", "openai", "gpt-5.6-sol", 0, "Legacy call");
    // Old rows carry metadata fields the current schema no longer names.
    const legacy = (metadata: Record<string, unknown>) => metadata as unknown as MessageMetadata;
    const provenance = { realtimeCallId: "call-1", realtimeAdapterType: "external", realtimeAdapterId: "adapter-1" };
    conv.messages.push(
      {
        role: "user",
        content: "Inspect the repository",
        metadata: legacy({
          startedAt: 1, endedAt: 2, model: conv.model, tokens: 3, kind: "realtime_transcript", ...provenance,
          realtimeSpeaker: { kind: "single", participants: [{ id: "owner-id", displayName: "Owner", trust: "owner" }] },
        }),
      },
      {
        role: "system",
        content: "Realtime call started.",
        metadata: legacy({ startedAt: 3, endedAt: 3, model: conv.model, tokens: 0, kind: LEGACY_CALL_STATUS_KIND, ...provenance }),
      },
      {
        role: "assistant",
        content: "I can help with that.",
        metadata: legacy({ startedAt: 4, endedAt: 5, model: "gpt-live-1-boulder-alpha", tokens: 6, kind: "realtime_transcript", ...provenance }),
      },
    );
    store.save(conv);
    expect(store.getSummary(conv.id)?.messageCount).toBe(2);
    store.close();

    store = new SqliteConversationStore({ path });
    expect(store.load(conv.id)?.messages).toEqual(conv.messages);
    expect(store.getSummary(conv.id)?.messageCount).toBe(2);
    expect(store.integrityCheck().ok).toBe(true);
    store.close();
  });

  test("counts replay-history ordinals from an index, not message bodies", () => {
    const { path } = pathFor("replay-index");
    const store = openEmptyTestStore({ path });
    for (const sql of [
      "SELECT COUNT(*) AS n FROM messages WHERE conversation_id=? AND is_replay_history=1 AND sequence<?",
      "SELECT sequence FROM messages WHERE conversation_id=? AND is_replay_history=1 ORDER BY sequence LIMIT 1 OFFSET ?",
    ]) {
      const plan = store.db.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${sql.replaceAll("?", "1")}`).all()
        .map(row => row.detail).join("\n");
      expect(plan).toContain("COVERING INDEX messages_replay_idx");
    }
    store.close();
  });

  test("reindexes title search only when the title changes", () => {
    const { path } = pathFor("title-fts");
    const store = openEmptyTestStore({ path });
    const conv = savedFixture(store, "title-fts");
    savedFixture(store, "title-fts-later"); // a reinsert can no longer reuse the max rowid
    const ftsRowid = () => store.db.query<{ rowid: number }, [string]>(
      "SELECT rowid FROM conversation_title_fts WHERE conversation_id=?",
    ).get(conv.id)?.rowid;
    const before = ftsRowid();
    conv.messages.push({ role: "user", content: "more", metadata: null });
    store.appendMessages(conv, 2);
    expect(ftsRowid()).toBe(before!);
    conv.title = "Renamed zebra";
    store.save(conv);
    expect(ftsRowid()).not.toBe(before!);
    expect(store.searchTitles("zebra").map(summary => summary.id)).toEqual([conv.id]);
    store.close();
  });

  // Give each independent database its own timeout on a busy disk.
  for (let version = 1; version < 16; version++) {
    test(`migrates schema checkpoint v${version} through v16 transactionally`, () => {
      const { path } = pathFor(`schema-v${version}`);
      let store = new SqliteConversationStore({ path, targetSchemaVersion: version });
      expect(store.db.query<{ version: number }, []>("SELECT MAX(version) AS version FROM schema_migrations").get()?.version).toBe(version);
      expect(store.integrityCheck().ok).toBe(true);
      store.close();

      store = new SqliteConversationStore({ path });
      expect(store.diagnostics().schemaVersion).toBe(16);
      expect(store.integrityCheck().ok).toBe(true);
      store.close();
    });
  }

  test("keeps title FTS synchronized across rename, soft restore, and hard delete", () => {
    const { path } = pathFor("title-fts");
    const store = new SqliteConversationStore({ path });
    const conv = savedFixture(store, "title-fts");
    conv.title = "AlphaUnique title";
    store.save(conv);
    expect(store.searchTitles("AlphaUni", 10).map((entry) => entry.id)).toEqual([conv.id]);

    conv.title = "BetaUnique title";
    store.save(conv);
    expect(store.searchTitles("AlphaUni", 10)).toEqual([]);
    expect(store.searchTitles("BetaUni", 10).map((entry) => entry.id)).toEqual([conv.id]);

    store.trashConversations([conv.id], false);
    expect(store.searchTitles("BetaUni", 10)).toEqual([]);
    store.restoreConversationsFromTrash([conv.id]);
    expect(store.searchTitles("BetaUni", 10).map((entry) => entry.id)).toEqual([conv.id]);

    store.db.query("DELETE FROM conversations WHERE id=?").run(conv.id);
    expect(store.db.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM conversation_title_fts WHERE conversation_id=?").get(conv.id)?.count).toBe(0);
    expect(store.integrityCheck().ok).toBe(true);
    store.close();
  });

  test("uses indexes for scale-critical summary and page queries", () => {
    const { path } = pathFor("query-plan");
    const store = openEmptyTestStore({ path });
    savedFixture(store, "query-plan");
    const summaryPlan = store.explain("SELECT id FROM conversations WHERE deleted_at IS NULL ORDER BY updated_at DESC, id");
    const pagePlan = store.explain("SELECT sequence FROM messages WHERE conversation_id='query-plan' AND is_real_user=1 ORDER BY sequence");
    const details = [...summaryPlan, ...pagePlan].map((row) => String(row.detail ?? "")).join("\n");
    expect(details).toContain("conversations_live_updated_idx");
    expect(details).toContain("messages_page_idx");
    expect(() => store.explain("DELETE FROM conversations")).toThrow("SELECT statements only");
    store.close();
  });

  test("refuses a schema newer than the binary", () => {
    const { path } = pathFor("future");
    const db = new Database(path, { create: true });
    db.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL) STRICT");
    db.query("INSERT INTO schema_migrations VALUES (?, ?, ?)").run(999, "future", Date.now());
    db.close();
    expect(() => new SqliteConversationStore({ path })).toThrow("Unsupported future conversation database schema 999");
    const unchanged = new Database(path, { readonly: true });
    expect(unchanged.query<{ version: number }, []>("SELECT version FROM schema_migrations").get()?.version).toBe(999);
    expect(unchanged.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM sqlite_schema WHERE type='table' AND name<>'schema_migrations'").get()?.count).toBe(0);
    unchanged.close();
  });
});

describe("startup schema fast path", () => {
  test("is taken only for a current schema whose legacy import finished", () => {
    const { path } = pathFor("is-current");
    expect(sqliteConversationStoreIsCurrent(path, false)).toBe(false);

    const old = new SqliteConversationStore({ path, targetSchemaVersion: 13 });
    old.close();
    expect(sqliteConversationStoreIsCurrent(path, false)).toBe(false);

    const store = new SqliteConversationStore({ path });
    expect(sqliteConversationStoreIsCurrent(path, false)).toBe(true);
    expect(sqliteConversationStoreIsCurrent(path, true)).toBe(false);
    store.importLegacyIfNeeded();
    expect(sqliteConversationStoreIsCurrent(path, true)).toBe(true);
    store.close();
  });
});
