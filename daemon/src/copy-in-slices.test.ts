import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentReplayHistoryPrefix, createConversation, createStoredUserContextCheckpoint, CONTEXT_COMPACTION_FINISHED_KIND, CONTEXT_COMPACTION_FINISHED_TEXT, type Conversation } from "./messages";
import type { CopySlice } from "./conversation-copy";
import { copyInSlices, discardUnfinishedCopies, type CopyWrite } from "./copy-in-slices";
import { refuseWrites } from "./slow-disk-test-helper";
import { SqliteConversationStore } from "./sqlite-conversation-store";

const target = { id: "copy", title: "copy", sortOrder: 1, createdAt: 200, updatedAt: 200 };
const TABLES = ["messages", "message_integrity", "tool_outputs", "message_blobs", "message_blob_aliases", "display_entries", "display_integrity",
  "display_parts", "display_splits_pending", "active_contexts", "checkpoint_integrity"];
const cleanup: Array<() => void> = [];
afterEach(() => { for (const step of cleanup.splice(0).reverse()) step(); });

function database(seed?: Buffer): SqliteConversationStore {
  const root = mkdtempSync(join(tmpdir(), "copy-in-slices-"));
  const path = join(root, "store.sqlite3");
  if (seed) writeFileSync(path, seed);
  const store = new SqliteConversationStore({ path });
  cleanup.push(() => rmSync(root, { recursive: true, force: true }), () => store.close());
  return store;
}

/** `rounds` of one prompt, a tool call with its output, now and then an image, and an answer. */
function talk(conv: Conversation, rounds: number): void {
  for (let i = 0; i < rounds; i++) {
    conv.messages.push(
      { role: "user", content: `task ${i}`, metadata: null, ...(conv.activeContext ? { contextCheckpoint: createStoredUserContextCheckpoint(conv) } : {}) },
      { role: "assistant", content: [{ type: "tool_use", id: `tool-${i}`, name: "bash", input: { command: "true" } }], metadata: null },
      { role: "user", content: [{ type: "tool_result", tool_use_id: `tool-${i}`, content: `output ${i} `.repeat(i % 40 === 0 ? 4_000 : 20) }], metadata: null },
      { role: "assistant", content: `answer ${i} `.repeat(i % 50 === 0 ? 8_000 : 3), metadata: null },
    );
    if (i % 60 === 0) conv.messages.push({ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" } }], metadata: null });
  }
}

function source(store: SqliteConversationStore, compacted = false, recentRounds = 150): Conversation {
  const conv = createConversation("source", "openai", "gpt-6.1-sol", 0, "source");
  conv.messages.push({ role: "system_instructions", content: "Keep these instructions", metadata: null });
  talk(conv, compacted ? 5 : 150);
  if (compacted) {
    const prefix = currentReplayHistoryPrefix(conv.messages);
    conv.activeContext = {
      version: 1, kind: "openai_native", provider: conv.provider, model: conv.model,
      messages: [{ role: "assistant", content: [], providerData: { openai: { compactionItems: [{ encryptedContent: "checkpoint" }] } } }],
      transcriptHistoryCount: prefix.historyCount, transcriptPrefixHash: prefix.hash,
      compactionHistoryCount: prefix.historyCount, compactionPrefixHash: prefix.hash,
      windowId: "source:2", windowNumber: 2, compactedAt: 100, compactionCount: 2,
    };
    conv.messages.push({
      role: "system", content: CONTEXT_COMPACTION_FINISHED_TEXT,
      metadata: { startedAt: 100, endedAt: 100, model: conv.model, tokens: 0, kind: CONTEXT_COMPACTION_FINISHED_KIND },
    });
    talk(conv, recentRounds);
  }
  store.save(conv);
  return conv;
}

// The equivalence checks below copy a freshly saved conversation. Give
// the interruption tests private copies of the same 150-round starting state.
let seed: { db: Buffer; conv: Conversation } | undefined;
function seededSource() {
  const store = database(seed?.db);
  if (seed) return { store, conv: structuredClone(seed.conv) };
  const conv = source(store);
  seed = { db: store.db.serialize(), conv: structuredClone(conv) };
  return { store, conv };
}

/** Copy with the store as its own writer; `at` runs before each piece. */
function copy(store: SqliteConversationStore, at: (piece: CopySlice, nth: number) => void = () => {}) {
  let nth = 0;
  const write: CopyWrite = async (method, args) => {
    if (method === "storeCopyPiece") at(args[1] as CopySlice, nth++);
    return (store[method] as (...args: unknown[]) => never)(...args);
  };
  return copyInSlices(store.path, "source", target, write);
}
const write = (store: SqliteConversationStore): CopyWrite => async (method, args) => (store[method] as (...args: unknown[]) => never)(...args);
const count = (store: SqliteConversationStore, table: string, id = target.id) =>
  store.db.query<{ n: number }, [string]>(`SELECT count(*) AS n FROM ${table} WHERE ${table === "conversations" ? "id" : "conversation_id"}=?`).get(id)!.n;
const byText = (a: unknown[], b: unknown[]) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1;
const rows = (store: SqliteConversationStore) => {
  const all: Record<string, unknown[][]> = { chat: store.db.query("SELECT * FROM conversations WHERE id=?").values(target.id) };
  for (const table of TABLES.filter(table => !table.startsWith("message_blob"))) {
    all[table] = store.db.query(`SELECT * FROM ${table} WHERE conversation_id=?`).values(target.id).sort(byText);
  }
  all.blobs = store.db.query("SELECT * FROM resolved_message_blobs WHERE conversation_id=?").values(target.id).sort(byText);
  return all;
};
const nothingLeft = (store: SqliteConversationStore) => {
  expect([...TABLES, "conversations"].filter(table => count(store, table))).toEqual([]);
  expect(store.unfinishedCopies()).toEqual([]);
  expect(store.integrityCheck().ok).toBe(true);
};

test.skipIf(process.platform !== "linux")("repeated compacted copies share their read-ahead descriptor", async () => {
  const store = database();
  source(store, true, 2);
  const descriptors = () => readdirSync("/proc/self/fd").filter(fd => {
    try { return readlinkSync(`/proc/self/fd/${fd}`) === store.path; } catch { return false; }
  }).length;
  expect((await copy(store))?.id).toBe(target.id);
  const first = descriptors();
  expect((await copyInSlices(store.path, "source", { ...target, id: "second" }, write(store)))?.id).toBe("second");
  expect(descriptors()).toBe(first);
});

for (const compacted of [false, true]) {
  test(`${compacted ? "a compacted" : "a whole"} conversation has the same rows as when it is copied at once`, async () => {
    const store = database();
    source(store, compacted);
    let pieces = 0;
    const summary = await copy(store, () => { pieces++; });
    expect(pieces).toBeGreaterThan(20);
    expect(summary).toMatchObject({ id: target.id, title: "copy" });
    const inSlices = rows(store);
    // What the source has is shared.
    expect(count(store, "message_blobs")).toBe(0);
    expect(count(store, "message_blob_aliases")).toBeGreaterThan(150);
    expect(store.popUndoEntry()).toEqual({ type: "conversation_removed", id: target.id });
    expect(store.popUndoEntry()).toBeNull();
    expect(store.integrityCheck().ok).toBe(true);

    store.purgeConversations([target.id]);
    expect(store.cloneConversation("source", target)).toEqual(summary);
    expect(rows(store)).toEqual(inSlices);
    // And without the source.
    store.purgeConversations(["source"]);
    expect(store.load(target.id)!.messages).toHaveLength(inSlices.messages!.length);
    expect(store.integrityCheck().ok).toBe(true);
  });
}

test("until it is finished it is nowhere to be seen, and the source and others go on", async () => {
  const { store, conv: original } = seededSource();
  let conv = original;
  const other = createConversation("other", "openai", "gpt-6.1-sol", 1, "other");
  const before = conv.messages.length;
  await copy(store, (_piece, nth) => {
    const inTrash = nth > 5 && nth <= 9;
    if (!inTrash) {
      conv.messages.push({ role: "assistant", content: `later ${nth}`, metadata: null });
      store.appendMessages(conv, conv.messages.length - 1);
    }
    other.messages.push({ role: "user", content: `prompt ${nth}`, metadata: null });
    store.save(other);
    expect([store.has(target.id), store.getSummary(target.id), store.deletedIds()]).toEqual([false, null, inTrash ? ["source"] : []]);
    expect(store.loadConversationIndex().summaries.map(summary => summary.id).sort()).toEqual(inTrash ? ["other"] : ["other", "source"]);
    expect(store.searchTitles("copy", 10)).toEqual([]);
    expect(store.diagnostics().deletedConversations).toBe(inTrash ? 1 : 0);
    // Moving the source to the trash and back changes nothing for it.
    if (nth === 5) store.trashConversations(["source"], false);
    if (nth === 9) {
      store.restoreConversationSummariesFromTrash(["source"]);
      conv = store.load("source")!;
    }
  });
  // As it was when the copy began.
  expect(store.load(target.id)!.messages.map(message => message.content)).toEqual(conv.messages.slice(0, before).map(message => message.content));
  expect(store.load("source")!.messages).toHaveLength(conv.messages.length);
  expect(store.integrityCheck().ok).toBe(true);
});

test("a source whose tail is taken back meanwhile is copied again, as it is then", async () => {
  const { store, conv } = seededSource();
  let starts = 0;
  await copy(store, piece => {
    if (piece.table !== "conversations" || ++starts > 1) return;
    conv.messages.splice(300);
    talk(conv, 20);
    store.save(conv);
  });
  expect(starts).toBe(2);
  expect(store.load(target.id)!.messages.map(message => message.content)).toEqual(conv.messages.map(message => message.content));
  expect(store.integrityCheck().ok).toBe(true);
});

test("a source deleted for good meanwhile: the copy has its outputs if it got that far, else there is none", async () => {
  for (const soon of [true, false]) {
    const { store, conv } = seededSource();
    let gone = false;
    const summary = await copy(store, piece => {
      if (gone || piece.table !== (soon ? "messages" : "display_entries")) return;
      gone = true;
      store.purgeConversations(["source"]);
    });
    expect(gone).toBe(true);
    if (soon) {
      expect(summary).toBeNull();
      nothingLeft(store);
    } else {
      expect(store.load(target.id)!.messages.map(message => message.content)).toEqual(conv.messages.map(message => message.content));
      expect(count(store, "message_blobs")).toBeGreaterThan(150);
      expect(store.integrityCheck().ok).toBe(true);
    }
  }
});

test("a copy that is refused leaves nothing, and can be made again", async () => {
  const { store } = seededSource();
  const allow = refuseWrites(store.path, "INSERT ON display_entries", "NEW.conversation_id='copy' AND NEW.entry_index=150");
  await expect(copy(store)).rejects.toThrow("the disk is full");
  nothingLeft(store);
  expect(store.popUndoEntry()).toBeNull();
  allow();
  expect(await copy(store)).not.toBeNull();
});

test("a copy whose conversation is gone stores no more rows", async () => {
  const { store } = seededSource();
  const pieces: CopySlice[] = [];
  await copy(store, piece => { pieces.push(piece); });
  store.purgeConversations([target.id]);
  await expect(copy(store, (_piece, nth) => { if (nth === 5) store.purgeConversations([target.id]); })).rejects.toThrow("given up");
  nothingLeft(store);

  for (const piece of pieces) store.storeCopyPiece(target.id, piece);
  store.purgeConversations([target.id]);
  expect(() => store.finishCopy(target.id, false)).toThrow("given up");
  expect(store.discardCopy(target.id)).toBe(false);
  nothingLeft(store);
  // Of the first copy only.
  expect(store.popUndoEntry()).toEqual({ type: "conversation_removed", id: target.id });
  expect(store.popUndoEntry()).toBeNull();
});

test("what an interrupted copy left is removed, a little at a time, and one under way is not", async () => {
  const { store } = seededSource();
  // A daemon that stops can neither go on nor clean up.
  let nth = 0;
  const stops: CopyWrite = async (method, args) => {
    if (nth++ > 25) throw new Error("stopped");
    return (store[method] as (...args: unknown[]) => never)(...args);
  };
  await expect(copyInSlices(store.path, "source", target, stops)).rejects.toThrow("stopped");
  expect(store.unfinishedCopies()).toEqual([target.id]);
  expect(count(store, "messages")).toBeGreaterThan(100);
  await discardUnfinishedCopies(store.unfinishedCopies(), write(store));
  nothingLeft(store);

  let waiting: Promise<void> | undefined;
  await copy(store, (_piece, nth) => { if (nth === 10) waiting = discardUnfinishedCopies(store.unfinishedCopies(), write(store)); });
  await waiting;
  expect(store.load(target.id)!.messages).toHaveLength(store.load("source")!.messages.length);
});
