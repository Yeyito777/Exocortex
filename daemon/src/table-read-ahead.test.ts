import { Database } from "bun:sqlite";
import { expect, spyOn, test as anyTest } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { heldLocks } from "./held-locks-test-helper";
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

test("asks for overflow pages of long policies in both small and multi-level tables", () => {
  const dir = mkdtempSync(join(tmpdir(), "exo-read-ahead-")), path = join(dir, "store.sqlite3");
  try {
    using db = new Database(path);
    db.run("PRAGMA page_size=1024");
    db.run("CREATE TABLE list (id TEXT PRIMARY KEY, body TEXT)");
    const pages = db.query<{ n: number }, []>("SELECT count(*) AS n FROM dbstat WHERE name='list'");
    const insert = db.prepare("INSERT INTO list VALUES (?, ?)");
    for (const count of [1, 600]) {
      db.transaction(() => {
        for (let i = 0; i < count; i++) insert.run(`id-${count}-${i}`, "x".repeat(8000 + i));
      })();
      expect(readTableAhead(path, "list", "body")).toBe(pages.get()!.n - 1);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reads long values from the opposite end to the startup table scan", () => {
  const dir = mkdtempSync(join(tmpdir(), "exo-read-ahead-")), path = join(dir, "store.sqlite3");
  const queries = spyOn(Database.prototype, "query");
  try {
    using db = new Database(path);
    db.run("CREATE TABLE list (id TEXT PRIMARY KEY, body TEXT)");
    db.run("INSERT INTO list VALUES ('first', ?), ('last', ?)", ["a".repeat(9000), "b".repeat(9000)]);
    readTableAhead(path, "list", "body");
    const scan = queries.mock.calls.find(([sql]) => sql.includes('FROM "list"'))!;
    // Sorting the result of a forward scan would leave both readers waiting on the same pages.
    const ops = db.query<{ opcode: string }, []>(`EXPLAIN ${scan[0]}`).all().map(row => row.opcode);
    expect(ops).toContain("Last");
    expect(ops).toContain("Prev");
    expect(ops).not.toContain("SorterOpen");
  } finally {
    queries.mockRestore();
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
    expect(heldLocks([path])).toHaveLength(1);
    readTableAhead(path, "list", "body");
    expect(heldLocks([path])).toHaveLength(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
