import { Database } from "bun:sqlite";
import { expect, test as anyTest } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTableAhead } from "./table-read-ahead";

const test = anyTest.skipIf(process.platform !== "linux");

test("asks for every page of the table and none of the others", () => {
  const dir = mkdtempSync(join(tmpdir(), "exo-read-ahead-")), path = join(dir, "store.sqlite3");
  try {
    using db = new Database(path);
    db.run("PRAGMA page_size=1024");
    db.run("PRAGMA journal_mode=WAL");
    db.run("CREATE TABLE list (id TEXT PRIMARY KEY, body TEXT)");
    db.run("CREATE TABLE other (body TEXT)");
    expect(readTableAhead(path, "list", "body")).toBe(0); // Only in the log so far.
    // Enough rows for upper pages above upper pages.
    db.transaction(() => { for (let i = 0; i < 20_000; i++) { db.run("INSERT INTO list VALUES (?, ?)", [`id-${i}`, "x".repeat(200)]); db.run("INSERT INTO other VALUES (?)", ["y".repeat(200)]); } })();
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    const pages = db.query<{ n: number }, []>("SELECT count(*) AS n FROM dbstat WHERE name='list'").get()!.n;
    expect(pages).toBeGreaterThan(4_000);
    expect(readTableAhead(path, "list", "body")).toBe(pages - 1); // The top page itself is read to learn the others.
    expect(readTableAhead(path, "missing", "body")).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the locks this process holds on the database stay", () => {
  const dir = mkdtempSync(join(tmpdir(), "exo-read-ahead-")), path = join(dir, "store.sqlite3");
  try {
    using db = new Database(path);
    db.run("PRAGMA journal_mode=WAL");
    db.run("CREATE TABLE list (id TEXT PRIMARY KEY, body TEXT)");
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    const inode = statSync(path).ino;
    const locks = () => readFileSync("/proc/locks", "utf8").split("\n").filter(line => line.includes(` ${process.pid} `) && line.includes(`:${inode} `)).length;
    expect(locks()).toBe(1);
    readTableAhead(path, "list", "body");
    expect(locks()).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
