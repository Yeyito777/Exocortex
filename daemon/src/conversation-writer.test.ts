import { Database } from "bun:sqlite";
import { afterEach, expect, jest, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConversationWriter } from "./conversation-writer";
import { createConversation, type Conversation } from "./messages";
import { refuseMessages, refuseWrites, stopDisk, storedTexts } from "./slow-disk-test-helper";
import type { TrashStackEntry } from "./persistence";
import { SqliteConversationStore } from "./sqlite-conversation-store";
import { WriterConversationStore } from "./writer-conversation-store";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** `dies`: the first worker does, at a save of a conversation titled so (test/dying-writer-worker.ts). */
async function open(dies = false) {
  const dir = mkdtempSync(join(tmpdir(), "exo-writer-"));
  const path = join(dir, "store.sqlite3");
  let workers = 0;
  const writer = new ConversationWriter({ path, restartMs: 10, ...(dies ? { createWorker: () =>
    new Worker(new URL(workers++ ? "./conversation-writer-worker.ts" : "../test/dying-writer-worker.ts", import.meta.url).href, { type: "module" }) } : {}) });
  await writer.ready();
  const saved: string[] = [], failed: string[] = [];
  const store = new WriterConversationStore(writer, { saved: id => { saved.push(id); }, failed: (conv, error) => { failed.push(`${conv.id}: ${error.message}`); return true; } });
  cleanups.push(async () => { await writer.settled(); store.close(); await writer.stop(); rmSync(dir, { recursive: true, force: true }); });
  return { store, writer, path, saved, failed };
}

function chat(store: WriterConversationStore, id: string): Conversation {
  const conv = createConversation(id, "openai", "gpt-6.1-sol", 1, id);
  store.save(conv);
  return conv;
}

function say(store: WriterConversationStore, conv: Conversation, content: string): void {
  conv.messages.push({ role: "user", content, metadata: null });
  store.appendMessages(conv, conv.messages.length - 1);
}

test("saves are posted, stored in order, and seen by the next read", async () => {
  const { store, writer, path, failed } = await open();
  const a = chat(store, "a"), b = chat(store, "b");
  await writer.settled();
  const disk = await stopDisk(path);
  for (let i = 0; i < 20; i++) { say(store, a, `a${i}`); if (i % 2) say(store, b, `b${i}`); }
  // Edited and then saved whole, behind the appends.
  a.messages[3]!.content = "edited";
  store.save(a, { forceMessages: true });
  a.messages[3]!.content = "edited after its save";
  // Another conversation, or one with nothing under way, does not wait.
  expect([store.saving("a"), store.saving("c"), store.has("c"), storedTexts(path, "a")]).toEqual([true, false, false, []]);

  disk.release();
  const expected = Array.from({ length: 20 }, (_, i) => i === 3 ? "edited" : `a${i}`);
  expect(store.load("a")!.messages.map(message => message.content)).toEqual(expected);
  expect(store.saving("a")).toBe(false);
  await Promise.all([store.saved("a"), store.saved("b")]);
  expect(storedTexts(path, "a")).toEqual(expected);
  expect(storedTexts(path, "b")).toEqual(b.messages.map(message => message.content as string));
  expect(failed).toEqual([]);
});

for (const how of ["ABORT", "ROLLBACK"] as const) {
  test(`a refused save is reported once, takes nothing else with it (${how}), and can be made again`, async () => {
    const { store, writer, path, failed } = await open();
    const [a, b, c] = ["a", "b", "c"].map(id => chat(store, id)) as [Conversation, Conversation, Conversation];
    say(store, b, "b first");
    await writer.settled();
    const allow = refuseMessages(path, "bad", how);
    // All of these share a commit.
    const disk = await stopDisk(path);
    say(store, a, "a one");
    say(store, b, "b bad");
    say(store, c, "c one");
    say(store, b, "b on top of it");
    const refused = store.saved("b");
    disk.release();
    await expect(refused).rejects.toThrow();
    await Promise.all([store.saved("a"), store.saved("c")]);
    expect(failed).toEqual(["b: the disk is full"]);
    expect([storedTexts(path, "a"), storedTexts(path, "b"), storedTexts(path, "c")]).toEqual([["a one"], ["b first"], ["c one"]]);

    allow();
    store.save(b);
    say(store, b, "b last");
    await store.saved("b");
    expect(storedTexts(path, "b")).toEqual(["b first", "b bad", "b on top of it", "b last"]);
    expect(failed).toHaveLength(1);
  });
}

test("saves under way when the writer dies are reported, and the next one goes on from what is stored", async () => {
  const { store, writer, path, failed } = await open(true);
  const a = chat(store, "a"), b = chat(store, "b");
  say(store, a, "a one");
  await writer.settled();
  const disk = await stopDisk(path);
  say(store, a, "a two");
  b.title = "die before";
  say(store, b, "b one");
  say(store, a, "a three");
  const lost = Promise.allSettled([store.saved("a"), store.saved("b")]);
  disk.release();
  expect((await lost).map(result => result.status)).toEqual(["rejected", "rejected"]);
  expect(failed.map(line => line.slice(0, 1)).sort()).toEqual(["a", "b"]);
  // "a two" may have had a commit of its own before that; what is stored is never out of order.
  expect([["a one"], ["a one", "a two"]]).toContainEqual(storedTexts(path, "a"));
  expect(storedTexts(path, "b")).toEqual([]);

  store.save(a);
  store.save(b);
  say(store, a, "a four");
  await Promise.all([store.saved("a"), store.saved("b")]);
  expect([storedTexts(path, "a"), storedTexts(path, "b")]).toEqual([["a one", "a two", "a three", "a four"], ["b one"]]);
  expect(failed).toHaveLength(2);
});

test("a save that was stored when the writer died is not made again", async () => {
  const { store, writer, path, failed } = await open(true);
  const a = chat(store, "a");
  await writer.settled();
  a.title = "die after";
  say(store, a, "one");
  await store.saved("a");
  expect([failed, storedTexts(path, "a")]).toEqual([[], ["one"]]);
  a.title = "goes on";
  say(store, a, "two");
  await store.saved("a");
  expect([failed, storedTexts(path, "a")]).toEqual([[], ["one", "two"]]);
});

for (const change of ["start", "close", "refusal"] as const) {
  for (const when of ["die before", "die after"] as const) {
    test(`a writer lost at an aside ${change} confirms exactly the committed change (${when})`, async () => {
      const { store } = await open(true);
      const panel = {
        sessionId: "panel", provider: "deepseek" as const, model: "deepseek-v4-pro" as const, phase: "running" as const,
        startedAt: 1, endedAt: null, status: "", text: "", query: "why?",
      };
      // A close repeats the session id and a refusal can require two
      // receipts. Seeing just one of those cannot prove this change stuck.
      if (change !== "start") {
        await store.later("saveConversationBtwState", [{
          btws: new Map([[when, panel]]), seenSessionIds: new Map([[when, new Set(["panel"])]]),
        }]);
      }
      const next = change === "start" ? panel : change === "close" ? null : undefined;
      const ids = change === "refusal" ? ["panel", "btw:refused:panel"] : ["panel"];
      const result = await store.applyBtwChange(when, next, ids).then(() => "committed", () => "failed");
      const saved = store.loadConversationBtwState();
      const committed = when === "die after";
      expect(saved.btws.get(when)).toEqual(change === "refusal" || (change === "start") === committed ? panel : undefined);
      if (change === "refusal") expect(saved.seenSessionIds.get(when)?.has(ids[1]!)).toBe(committed);
      expect(result).toBe(committed ? "committed" : "failed");
    });
  }
}

test("a write that blocks outlives the writer: it throws, and the next one is made", async () => {
  const { store, writer, path } = await open(true);
  const a = chat(store, "a");
  await writer.settled();
  const disk = await stopDisk(path, 300);
  a.title = "die before";
  say(store, a, "one");
  store.saveUnreadCounts({ a: 1 });
  expect(() => store.popUndoEntry()).toThrow(/writer stopped/);
  disk.release();
  expect(store.popUndoEntry()).toBeNull();
  // What was posted goes ahead of it.
  expect(store.loadUnreadCounts()).toEqual({ a: 1 });
});

const renamed = (id: string, title: string): TrashStackEntry => ({ type: "rename", convId: id, title } as unknown as TrashStackEntry);

test("a write that blocks goes behind everything posted before it", async () => {
  const { store, writer, path } = await open();
  chat(store, "a");
  await writer.settled();
  const disk = await stopDisk(path, 300);
  store.pushTrashEntry(renamed("a", "a"));
  expect(store.updateChatColumns("a", { title: "new" }, null)).toBe(true);
  store.pushUndoEntry(renamed("a", "second"));
  const at = performance.now();
  expect(store.popUndoEntry()).toEqual(renamed("a", "second"));
  expect(performance.now() - at).toBeGreaterThan(50);
  disk.release();
  expect(store.popUndoEntry()).toEqual(renamed("a", "a"));
  expect(store.getSummary("a")!.title).toBe("new");
});

/** Only the retry clock is advanced. The real worker must answer each
 * write before the next change to the database's refusal trigger. */
function useRetryClock() {
  jest.useFakeTimers({ now: Date.now() });
  cleanups.push(() => { jest.useRealTimers(); });
}

test("a posted write that is refused is made again with its newest value, by itself", async () => {
  const { store, writer, path, failed } = await open();
  chat(store, "a");
  await writer.settled();
  const allow = refuseWrites(path, "INSERT ON store_metadata", "NEW.key LIKE '%unread%'");
  useRetryClock();
  store.saveUnreadCounts({ a: 1 });
  await writer.settled();
  expect(store.loadUnreadCounts()).toEqual({});
  store.saveUnreadCounts({ a: 2 });
  await writer.settled();
  allow();
  jest.advanceTimersByTime(499);
  await writer.settled();
  expect(store.loadUnreadCounts()).toEqual({});
  jest.advanceTimersByTime(1);
  await writer.settled();
  expect([store.loadUnreadCounts(), failed]).toEqual([{ a: 2 }, []]);
});

test("a rename under way holds up neither what does not read it nor who waits for it properly", async () => {
  const { store, writer, path } = await open();
  chat(store, "a");
  await writer.settled();
  const disk = await stopDisk(path);
  store.updateChatColumns("a", { title: "new" }, null);
  const at = performance.now();
  expect([store.saving("a"), store.hasMessageMetadata("a", { queueEntryId: "none" })]).toEqual([true, false]);
  let stored = false;
  const saved = store.saved("a").then(() => { stored = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(performance.now() - at).toBeLessThan(1_000);
  expect(stored).toBe(false);
  disk.release();
  await saved;
  expect([store.saving("a"), store.getSummary("a")!.title]).toEqual([false, "new"]);
});

test("a refused unread badge rolls back the mark and retries the latest set once", async () => {
  const { store, writer, path } = await open();
  for (const id of ["a", "b", "c"]) chat(store, id);
  await writer.settled();
  let snapshots = 0;
  const snapshot = () => {
    snapshots++;
    return { ids: ["b", "c"], counts: { b: 3, c: 0 } };
  };
  const allow = refuseWrites(path, "INSERT ON store_metadata", "NEW.key = 'unread_counts'");
  try {
    store.postUnreadState(snapshot, { id: "a", count: 2, previousCount: null });
    store.postUnreadState(snapshot, { id: "b", count: 3, previousCount: null });
    await writer.settled();
    expect(store.loadUnreadConversationIds()).toEqual([]);
  } finally { allow(); }
  store.postUnreadState(snapshot, { id: "a", count: null, previousCount: 2 });
  store.postUnreadState(snapshot, { id: "c", count: 0, previousCount: null });
  // A blocking call first retries refused writes. Neither should replay its old count.
  store.popUndoEntry();
  expect(snapshots).toBe(1);
  expect(store.loadUnreadConversationIds()).toEqual(["b", "c"]);
  expect(store.loadUnreadCounts()).toEqual({ b: 3, c: 0 });
});

test("columns of a conversation that is not loaded, refused and made again, do not undo what was set since", async () => {
  const { store, writer, path } = await open();
  for (const id of ["a", "b"]) chat(store, id);
  await writer.settled();
  const row = (id: string) => { const { title, pinned, sortOrder, marked } = store.getSummary(id)!; return { title, pinned, sortOrder, marked }; };
  const set = (id: string, fields: Parameters<typeof store.updateChatColumns>[1]) => store.updateChatColumns(id, fields, null);
  const before = row("a");
  const allow = refuseWrites(path, "UPDATE ON conversations", "NEW.title='old name' OR NEW.sort_order=77");
  useRetryClock();
  // One refused, the next stored, then the first is made again.
  for (const id of ["a", "b"]) {
    set(id, { title: "old name", marked: true });
    set(id, { folder_id: null, pinned: true, sort_order: 77 });
  }
  await writer.settled();
  expect(row("a")).toEqual(before);
  for (const id of ["a", "b"]) { set(id, { title: "new name" }); set(id, { sort_order: 2 }); }
  await writer.settled();
  expect(row("a")).toEqual({ ...before, title: "new name", sortOrder: 2 });
  allow();
  // b is loaded meanwhile, renamed there, and saved.
  const b = store.load("b")!;
  expect([b.title, b.pinned, b.sortOrder, b.marked]).toEqual(["new name", true, 2, true]);
  b.title = "newest name";
  store.save(b);
  jest.advanceTimersByTime(500);
  await writer.settled();
  expect([row("a"), row("b")]).toEqual(["new name", "newest name"].map(title => ({ title, pinned: true, sortOrder: 2, marked: true })));
});

test("which chats are in the trash is known without a read, and stays true when a write is refused", async () => {
  const { store, writer, path } = await open();
  for (const id of ["a", "b", "c", "old"]) chat(store, id);
  store.remove("trashConversations", [["old"], true], ["old"]);
  const inTrash = () => { using db = new Database(path, { readonly: true }); return db.query<{ id: string }, []>("SELECT id FROM conversations WHERE deleted_at IS NOT NULL ORDER BY id").all().map(row => row.id); };
  const known = () => ["a", "b", "c", "old", "new"].filter(id => store.hasDeleted(id));
  expect(store.hasDeleted("old")).toBe(true); // Read: the list was not loaded yet.
  store.loadConversationIndex();
  const read = spyOn(SqliteConversationStore.prototype, "hasDeleted");
  try {
    expect(known()).toEqual(["old"]);
    // At once, before it is stored.
    const disk = await stopDisk(path), at = performance.now();
    store.remove("trashConversations", [["a"], true], ["a"]);
    expect([known(), inTrash()]).toEqual([["a", "old"], ["old"]]);
    expect(performance.now() - at).toBeLessThan(1_000);
    disk.release();
    expect(store.restoreConversationSummariesFromTrash(["a"]).map(summary => summary.id)).toEqual(["a"]);
    expect([known(), inTrash()]).toEqual([["old"], ["old"]]);
    // A folder with all in it.
    const folder: TrashStackEntry = { type: "folder_recursive", folderId: "f", folders: [], conversationIds: ["a", "b"] };
    store.remove("trashFolderRecursive", [folder, true], folder.conversationIds);
    expect(known()).toEqual(["a", "b", "old"]);
    store.restoreConversationSummariesFromTrash(["a", "b"]);
    expect([known(), inTrash()]).toEqual([["old"], ["old"]]);

    // Refused: it is made again, and nobody gets the id meanwhile, also not after the list was read again.
    useRetryClock();
    let allow = refuseWrites(path, "UPDATE ON conversations", "NEW.deleted_at IS NOT NULL");
    store.remove("trashConversations", [["a"], true], ["a"]);
    await writer.settled();
    expect([known(), inTrash()]).toEqual([["a", "old"], ["old"]]);
    store.loadConversationIndex();
    expect(known()).toEqual(["a", "old"]);
    allow();
    jest.advanceTimersByTime(500);
    await writer.settled();
    expect(inTrash()).toEqual(["a", "old"]);
    // It cannot be restored: it is still there.
    allow = refuseWrites(path, "UPDATE ON conversations", "NEW.deleted_at IS NULL");
    expect(() => store.restoreConversationSummariesFromTrash(["a"])).toThrow("the disk is full");
    allow();
    expect([known(), inTrash()]).toEqual([["a", "old"], ["a", "old"]]);

    // For good: its id is free once that is stored, not before.
    allow = refuseWrites(path, "DELETE ON conversations", "1");
    store.remove("purgeConversations", [["b"]], ["b"]);
    expect(known()).toEqual(["a", "b", "old"]);
    await writer.settled();
    expect(store.hasDeleted("b")).toBe(true);
    allow();
    jest.advanceTimersByTime(500);
    await writer.settled();
    expect(store.hasDeleted("b")).toBe(false);
    store.remove("purgeConversations", [["c"]], ["c"]);
    expect(store.hasDeleted("c")).toBe(false);
    using other = new Database(path);
    expect(other.query("SELECT id FROM conversations ORDER BY id").values().flat()).toEqual(["a", "old"]);

    // What another process did is known when the list is read again.
    other.run("UPDATE conversations SET deleted_at=NULL WHERE id='old'");
    store.loadConversationIndex();
    expect(known()).toEqual(["a"]);
    store.remove("purgeConversations", [["a"]], ["a"]);
    await writer.settled();
    expect(store.hasDeleted("a")).toBe(false);
    expect(read).not.toHaveBeenCalled();
  } finally { read.mockRestore(); }
});

test("steps of the undo history that are refused are made again in order, before one that blocks", async () => {
  const { store, writer, path } = await open();
  const allow = refuseWrites(path, "INSERT ON sidebar_history", "1");
  store.pushTrashEntry(renamed("a", "one"));
  store.pushTrashEntry(renamed("a", "two"));
  await writer.settled();
  allow();
  expect([store.popUndoEntry(), store.popUndoEntry(), store.popUndoEntry()]).toEqual([renamed("a", "two"), renamed("a", "one"), null]);
});

test("the last write before a stop, refused, is made again before the writer closes", async () => {
  const { store, writer, path } = await open();
  chat(store, "a");
  await writer.settled();
  const allow = refuseWrites(path, "INSERT ON store_metadata", "NEW.key LIKE '%unread%'");
  let retries = 0;
  store.saveUnreadCounts({ a: 3 });
  expect(store.updateChatColumns("a", { title: "last" }, null)).toBe(true);
  // Refuse the original and the first shutdown retry, however slowly the worker runs.
  await store.finish(() => { if (++retries === 2) allow(); });
  expect(retries).toBe(2);
  await writer.stop();
  expect([store.loadUnreadCounts(), store.getSummary("a")!.title]).toEqual([{ a: 3 }, "last"]);
});

test("stopping stores what is still queued", async () => {
  const { store, writer, path } = await open();
  const a = chat(store, "a");
  await writer.settled();
  const disk = await stopDisk(path);
  for (let i = 0; i < 5; i++) say(store, a, `${i}`);
  let finished = false;
  const stopped = writer.stop().then(() => { finished = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(finished).toBe(false);
  disk.release();
  await stopped;
  expect(storedTexts(path, "a")).toEqual(["0", "1", "2", "3", "4"]);
});

const flags = (path: string) => Bun.spawnSync(["lsattr", path], { stderr: "ignore" }).stdout.toString().split(" ")[0]!;
const hasAccessTimeFlag = process.platform === "linux" && Bun.which("lsattr") !== null && Bun.which("chattr") !== null && (() => {
  const dir = mkdtempSync(join(tmpdir(), "exo-flags-"));
  try { return Bun.spawnSync(["chattr", "+A", dir], { stderr: "ignore" }).exitCode === 0; }
  finally { rmSync(dir, { recursive: true, force: true }); }
})();

test.skipIf(!hasAccessTimeFlag)("the store's files, and nothing beside them, keep no access times", async () => {
  const { path } = await open();
  const files = [path, `${path}-wal`, `${path}-shm`];
  while (!files.every(file => flags(file).includes("A"))) await Bun.sleep(10);
  await Bun.write(`${path}.other`, "");
  expect(flags(`${path}.other`)).not.toContain("A");
});

test("a process with nothing else to do stays until the writer has opened, stored and closed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "exo-writer-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  // As the daemon's main() does at startup. A top-level await would keep the process by itself.
  const script = `
    import { ConversationWriter } from ${JSON.stringify(join(import.meta.dir, "conversation-writer.ts"))};
    async function main() {
      const writer = new ConversationWriter({ path: ${JSON.stringify(join(dir, "store.sqlite3"))} });
      await writer.ready();
      await writer.stop();
      console.log("stopped");
    }
    void main();`;
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe", timeout: 10_000, env: { ...process.env, EXOCORTEX_CONFIG_DIR: dir } });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect([out.trim(), err, code]).toEqual(["stopped", "", 0]);
}, 12_000);

test.each(["message", "rename", "refusal", "external change"])("a replacement writer still checks the revision of an idle chat (%s)", async mode => {
  const { store, writer, path } = await open(true);
  chat(store, "idle");
  const other = chat(store, "other");
  await writer.settled();
  const allow = mode === "refusal" ? refuseMessages(path, "bad") : undefined;
  const { result } = store.loadRuntimeWindow("idle", "test", true)!;
  expect(store.adoptLoadedConversation(result)).toBe(true);
  const idle = result.conversation;
  say(store, idle, "first");
  if (mode === "rename") store.updateConversationPresentation(idle.id, { title: "new" });
  if (allow) {
    say(store, idle, "bad");
    await expect(store.saved(idle.id)).rejects.toThrow("disk is full");
    idle.messages.pop();
  } else await store.saved(idle.id);

  if (mode === "external change") {
    using db = new Database(path);
    db.run("UPDATE messages SET content_json=? WHERE conversation_id='idle'", [JSON.stringify("external")]);
  }
  other.title = "die before";
  say(store, other, "interrupted");
  await expect(store.saved(other.id)).rejects.toThrow(/writer stopped/);
  say(store, idle, "second");
  if (mode === "external change") {
    await expect(store.saved(idle.id)).rejects.toThrow("Stale conversation revision");
    expect(storedTexts(path, idle.id)).toEqual(["external"]);
  } else {
    await store.saved(idle.id);
    expect(storedTexts(path, idle.id)).toEqual(["first", "second"]);
  }
  allow?.();
});

test.each(["die before", "die after"])("a first prompt survives a lost writer exactly when committed (%s)", async when => {
  const { store, path } = await open(true);
  const conv = createConversation("new", "openai", "gpt-6.1-sol", 1, when);
  conv.messages.push({ role: "user", content: "first", metadata: null });
  store.save(conv);
  const receipt = store.saved(conv.id, { newChat: true });
  if (when === "die before") {
    await expect(receipt).rejects.toThrow(/writer stopped/);
    expect(storedTexts(path, conv.id)).toEqual([]);
  } else {
    await receipt;
    expect(storedTexts(path, conv.id)).toEqual(["first"]);
    say(store, conv, "next");
    await store.saved(conv.id);
    expect(storedTexts(path, conv.id)).toEqual(["first", "next"]);
  }
});
