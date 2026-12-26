import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import * as chats from "./conversations";
import * as persistence from "./persistence";
import { refuseWrites, stopDisk, storedTexts } from "./slow-disk-test-helper";

const path = persistence.sqliteConversationStorePath();
const cache = chats.conversationCacheInternalsForTest;
chats.requireAsyncConversationLoading();
afterEach(() => cache.resetLimits());

test("a folder move behind a refused append allows the append to be saved again", async () => {
  const id = "wal-move";
  const target = chats.createFolder("destination")!;
  chats.create(id, "openai", "gpt-6.1-sol", "moving");
  cache.evictClean();
  // Installing or dropping a trigger changes the schema version and would
  // invalidate a cold read on its own. Switch the fault off with a row.
  const db = new Database(path);
  db.exec("CREATE TABLE blocked(flag INTEGER); INSERT INTO blocked VALUES (1)");
  const drop = refuseWrites(path, "INSERT ON messages", "EXISTS (SELECT 1 FROM blocked)");
  expect(await chats.getAsync(id)).toBeDefined();
  const lock = await stopDisk(path);
  try {
    chats.appendMessages(id, [{ role: "assistant", content: "late", metadata: null }]);
    chats.moveConversationToFolder(id, target.id);
    cache.setLimits({ maxEntries: 0, maxFileBytes: 0 });
    expect(chats.getCached(id)).toBeDefined();
  } finally {
    lock.release();
    await chats.allStored();
    db.exec("DELETE FROM blocked");
    db.close();
  }
  expect(storedTexts(path, id)).toEqual([]);
  expect(chats.reloadStoreChanges([id], []).skipped).toEqual([id]);
  chats.flush(id);
  await chats.saved(id);
  expect(storedTexts(path, id)).toEqual(["late"]);
  cache.evictClean();
  expect((await chats.getAsync(id))?.folderId).toBe(target.id);
  drop();
});

test("a move after an unwrap undo starts wins even when the child is cold", async () => {
  const id = "undo-move";
  const source = chats.createFolder("source")!;
  const destination = chats.createFolder("other")!;
  chats.create(id, "openai", "gpt-6.1-sol", "cold", undefined, false, source.id);
  expect(chats.deleteFolder(source.id, "unwrap")).toBe(true);
  cache.evictClean();

  // A second client issues a move as soon as the undo has taken its entry.
  const pop = persistence.popUndoEntry;
  const hook = spyOn(persistence, "popUndoEntry").mockImplementationOnce(() => {
    const entry = pop();
    queueMicrotask(() => chats.moveConversationToFolder(id, destination.id));
    return entry;
  });
  try {
    expect((await chats.undoDeleteAsync())?.type).toBe("sidebar_state");
    await chats.allStored();
    expect(chats.getIndexedSummary(id)?.folderId).toBe(destination.id);
    expect(chats.getCached(id)).toBeUndefined();
    expect(await chats.redoDeleteAsync()).toBeNull();
    expect((await chats.getAsync(id))?.folderId).toBe(destination.id);
  } finally { hook.mockRestore(); }
});

test("a refused recursive delete stays deleted during cold loading and explicit reload until undo", async () => {
  const folder = chats.createFolder("pending removal")!;
  const reading = "folder-loading", reloading = "folder-reloading";
  for (const id of [reading, reloading]) chats.create(id, "openai", "gpt-6.1-sol", "child", undefined, false, folder.id);
  cache.evictClean();
  persistence.loadConversationIndex(); // Initialize the writer's trash index as at startup.
  const allow = refuseWrites(path, "UPDATE ON conversations", "NEW.deleted_at IS NOT NULL");
  const pending = chats.getAsync(reading);
  expect(chats.deleteFolder(folder.id)).toBe(true);
  await chats.allStored();
  const loaded = await pending;
  const result = chats.reloadStoreChanges([reloading], []);
  allow();
  expect(loaded).toBeUndefined();
  expect(chats.hasConversation(reading)).toBe(false);
  expect(chats.hasConversation(reloading)).toBe(false);
  expect(result).toEqual({ changed: [], removed: [], skipped: [reloading] });
  expect((await chats.undoDeleteAsync())?.type).toBe("sidebar_state");
  for (const id of [reading, reloading]) expect((await chats.getAsync(id))?.folderId).toBe(folder.id);
});

test("a backlogged move of an evicted chat cannot undo a later move", async () => {
  const id = "wal-move-cold";
  const a = chats.createFolder("first")!;
  const b = chats.createFolder("second")!;
  const original = chats.create(id, "openai", "gpt-6.1-sol", "moving");
  cache.evictClean();
  const allow = refuseWrites(path, "UPDATE ON conversations", "NEW.folder_id='" + a.id + "'");
  const lock = await stopDisk(path);
  try {
    chats.moveConversationToFolder(id, a.id);
    chats.moveConversationToFolder(id, b.id);
  } finally {
    lock.release();
    await chats.allStored();
    allow();
  }
  expect(chats.getCached(id)).toBeUndefined();
  expect(chats.getSummary(id)?.folderId).toBe(b.id);
  expect((await chats.getAsync(id))?.folderId).toBe(b.id);
  // Retain a reference to the old object so collection cannot hide a stale cache lookup.
  expect(chats.getCached(id)).not.toBe(original);
  await chats.allStored();
  expect(persistence.loadConversationIndex().summaries.find(row => row.id === id)?.folderId).toBe(b.id);
});

test("two moves of a chat that is not loaded, once stored, do not undo a later move by another program", async () => {
  const id = "wal-moves-outside";
  const a = chats.createFolder("near")!, b = chats.createFolder("far")!;
  chats.create(id, "openai", "gpt-6.1-sol", "moving");
  await chats.allStored();
  cache.evictClean();
  const lock = await stopDisk(path);
  try {
    chats.moveConversationToFolder(id, a.id);
    chats.moveConversationToFolder(id, b.id);
  } finally { lock.release(); }
  await chats.allStored();

  const db = new Database(path);
  const stored = () => db.query<{ folder_id: string | null }, [string]>("SELECT folder_id FROM conversations WHERE id=?").get(id)!.folder_id;
  try {
    expect(stored()).toBe(b.id);
    db.query("UPDATE conversations SET folder_id=NULL, storage_generation=storage_generation+1 WHERE id=?").run(id);
    expect(chats.reloadStoreChanges([id], []).changed).toEqual([id]);
    expect((await chats.getAsync(id))?.folderId).toBeNull();
    await chats.allStored();
    expect(stored()).toBeNull();
  } finally { db.close(); }
});
