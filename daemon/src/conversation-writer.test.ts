import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConversationWriter } from "./conversation-writer";
import { createConversation, type Conversation } from "./messages";
import { refuseMessages, refuseWrites, stopDisk, storedTexts } from "./slow-disk-test-helper";
import type { TrashStackEntry } from "./persistence";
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

test("a posted write that is refused is made again with its newest value, by itself", async () => {
  const { store, writer, path, failed } = await open();
  chat(store, "a");
  await writer.settled();
  const allow = refuseWrites(path, "INSERT ON store_metadata", "NEW.key LIKE '%unread%'");
  store.saveUnreadCounts({ a: 1 });
  await writer.settled();
  expect(store.loadUnreadCounts()).toEqual({});
  store.saveUnreadCounts({ a: 2 });
  await writer.settled();
  allow();
  for (let i = 0; i < 400 && store.loadUnreadCounts().a !== 2; i++) await Bun.sleep(5);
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
  await Bun.sleep(20);
  expect(performance.now() - at).toBeLessThan(1_000);
  expect(stored).toBe(false);
  disk.release();
  await saved;
  expect([store.saving("a"), store.getSummary("a")!.title]).toEqual([false, "new"]);
});

test("columns of a conversation that is not loaded, refused and made again, do not undo what was set since", async () => {
  const { store, writer, path } = await open();
  for (const id of ["a", "b"]) chat(store, id);
  await writer.settled();
  const row = (id: string) => { const { title, pinned, sortOrder, marked } = store.getSummary(id)!; return { title, pinned, sortOrder, marked }; };
  const set = (id: string, fields: Parameters<typeof store.updateChatColumns>[1]) => store.updateChatColumns(id, fields, null);
  const before = row("a");
  const allow = refuseWrites(path, "UPDATE ON conversations", "NEW.title='old name' OR NEW.sort_order=77");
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
  for (let i = 0; i < 400 && !row("a").pinned; i++) await Bun.sleep(5);
  await writer.settled();
  expect([row("a"), row("b")]).toEqual(["new name", "newest name"].map(title => ({ title, pinned: true, sortOrder: 2, marked: true })));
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
  const allowed = setTimeout(allow, 150);
  store.saveUnreadCounts({ a: 3 });
  expect(store.updateChatColumns("a", { title: "last" }, null)).toBe(true);
  await store.finish(() => {});
  await writer.stop();
  clearTimeout(allowed);
  expect([store.loadUnreadCounts(), store.getSummary("a")!.title]).toEqual([{ a: 3 }, "last"]);
});

test("stopping stores what is still queued", async () => {
  const { store, writer, path } = await open();
  const a = chat(store, "a");
  await writer.settled();
  const disk = await stopDisk(path);
  for (let i = 0; i < 5; i++) say(store, a, `${i}`);
  const stopped = writer.stop();
  setTimeout(disk.release, 50);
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
