import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { sqliteConversationStorePath } from "./live-database";
import { edit } from "./tools/edit";
import { patch } from "./tools/patch";
import { read } from "./tools/read";
import { write } from "./tools/write";
import { storeAttachmentFile } from "./video-attachments";

test.skipIf(process.platform !== "linux")("no tool opens the live database, so its locks stay", async () => {
  const path = sqliteConversationStorePath(), dir = mkdtempSync(join(tmpdir(), "exo-live-db-"));
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  try {
    db.run("PRAGMA journal_mode=WAL");
    db.run("CREATE TABLE IF NOT EXISTS live_database_test (body TEXT)");
    const locks = () => readFileSync("/proc/locks", "utf8").split("\n")
      .filter(line => line.includes(` ${process.pid} `) && [path, `${path}-shm`].some(file => line.includes(`:${statSync(file).ino} `)))
      .map(line => line.slice(line.indexOf("POSIX"))).sort();
    const held = locks();
    expect(held.length).toBeGreaterThan(0);
    symlinkSync(path, join(dir, "link.txt"));
    symlinkSync(`${path}-shm`, join(dir, "shm.png"));
    linkSync(path, join(dirname(path), "hard-link.txt"));
    for (const file of [path, `${path}-shm`, `${path}-wal`, join(dir, "link.txt"), join(dir, "shm.png"), join(dirname(path), "hard-link.txt")]) {
      const results = await Promise.all([
        read.execute({ file_path: file }),
        write.execute({ file_path: file, content: "x" }),
        edit.execute({ path: file, edits: [{ oldText: "SQLite", newText: "x" }] }),
        patch.execute({ input: `*** Begin Patch\n*** Update File: ${basename(file)}\n@@\n-SQLite\n+x\n*** End Patch` }, { cwd: dirname(file) }),
        storeAttachmentFile(file).then(() => ({ isError: false, output: "" }), error => ({ isError: true, output: String(error) })),
      ]);
      for (const result of results) expect(result).toMatchObject({ isError: true, output: expect.stringContaining("live database") });
      expect(locks()).toEqual(held);
    }
  } finally {
    db.run("DROP TABLE IF EXISTS live_database_test");
    db.close();
    rmSync(join(dirname(path), "hard-link.txt"), { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});
