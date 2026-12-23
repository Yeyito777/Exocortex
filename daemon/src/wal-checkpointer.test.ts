import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WalCheckpointer, checkpointsBesideWriters, type WalCheckpointRequest } from "./wal-checkpointer";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const undo of cleanup.splice(0).reverse()) await undo(); });

async function until(check: () => boolean): Promise<void> {
  const end = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(2);
  }
}

function database(): { dir: string; path: string; db: Database } {
  const dir = mkdtempSync(join(tmpdir(), "exo-wal-"));
  const path = join(dir, "test.sqlite3");
  const db = new Database(path);
  db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE rows(n INTEGER, body BLOB)");
  cleanup.push(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, path, db };
}

const write = (db: Database, n: number) => db.query("INSERT INTO rows VALUES (?, randomblob(8000))").run(n);
const progress = (db: Database) => db.query<{ log: number; checkpointed: number }, []>("PRAGMA wal_checkpoint(NOOP)").get()!;

test("the worker checkpoints a long log and the next write starts it over", async () => {
  const { path, db } = database();
  const active: boolean[] = [];
  const checkpointer = new WalCheckpointer({ path, startFrames: 40, intervalMs: 5, onActive: on => active.push(on) });
  cleanup.push(() => checkpointer.stop());
  await until(() => active.length > 0);
  // At once: a checkpoint halfway would leave a rest too short for another.
  db.transaction(() => { for (let n = 0; n < 40; n++) write(db, n); })();
  await until(() => { const { log, checkpointed } = progress(db); return log === checkpointed; });
  write(db, 40);
  expect(progress(db).log).toBeLessThan(10);
  await checkpointer.stop();
  expect(active).toEqual([true, false]);
  expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM rows").get()!.n).toBe(41);
});

test("a copy of the files taken at any moment holds every commit made before it", async () => {
  const { dir, path, db } = database();
  let ready = false;
  const checkpointer = new WalCheckpointer({ path, startFrames: 8, boundFrames: 16, intervalMs: 1, onActive: on => { ready = on; } });
  cleanup.push(() => checkpointer.stop());
  await until(() => ready);
  for (let round = 0; round < 12; round++) {
    for (let n = 0; n < 10; n++) { write(db, round * 10 + n); await Bun.sleep(0); }
    // What a killed daemon leaves behind. A held read lock keeps the copy to one moment.
    const copy = join(dir, `copy-${round}.sqlite3`);
    db.exec("BEGIN IMMEDIATE");
    copyFileSync(`${path}-wal`, `${copy}-wal`);
    copyFileSync(path, copy);
    db.exec("COMMIT");
    const reopened = new Database(copy);
    expect(Object.values(reopened.query<Record<string, string>, []>("PRAGMA integrity_check").get()!)).toEqual(["ok"]);
    expect(reopened.query<{ n: number }, []>("SELECT COUNT(DISTINCT n) AS n FROM rows").get()!.n).toBe((round + 1) * 10);
    reopened.close();
  }
});

test("a worker that dies gives checkpoints back to the store until a new one is ready", async () => {
  const { path } = database();
  const active: boolean[] = [];
  let made = 0;
  const createWorker = () => {
    const broken = made++ === 0;
    const worker = {
      terminate() {}, unref() {}, addEventListener() {},
      postMessage(request: WalCheckpointRequest) {
        queueMicrotask(() => {
          worker.onmessage?.({ data: { type: request.type === "start" ? "ready" : "stopped" } });
          if (broken) worker.onerror?.({ message: "gone" });
        });
      },
    } as unknown as Worker & { onmessage: ((event: unknown) => void) | null; onerror: ((event: unknown) => void) | null };
    return worker;
  };
  const checkpointer = new WalCheckpointer({ path, retryMs: 5, createWorker, onActive: on => active.push(on) });
  await until(() => active.length === 3);
  expect(active).toEqual([true, false, true]);
  await checkpointer.stop();
  expect(active).toEqual([true, false, true, false]);
});

test("only an SQLite without the log-reset bug checkpoints beside a writer", () => {
  for (const version of ["3.51.3", "3.53.4", "3.50.7", "3.44.6", "4.0.0"]) expect(checkpointsBesideWriters(version)).toBe(true);
  for (const version of ["3.43.2", "3.51.2", "3.50.6", "3.45.9", "3.44.5", ""]) expect(checkpointsBesideWriters(version)).toBe(false);
});
