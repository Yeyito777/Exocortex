import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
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
