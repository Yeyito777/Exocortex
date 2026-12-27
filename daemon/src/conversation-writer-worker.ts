/** Owns the connection that writes the conversation database, and commits what conversation-writer.ts sends, in order. */
import { spawn } from "node:child_process";
import type { MessagePort } from "node:worker_threads";
import { BROKEN, DONE, type WriterOp, type WriterRequest, type WriterResult } from "./conversation-writer";
import { SqliteConversationStore } from "./sqlite-conversation-store";
import { checkpointsBesideWriters } from "./wal-checkpointer";

/** Another process may hold the database this long before a write is refused. */
const BUSY_MS = 30_000;
/** Writes that share a commit. */
const BATCH = 64;
const IDLE_MS = 500;
const TOOLS_AFTER_MS = 3_000;

let store: SqliteConversationStore;
let port: MessagePort;
let progress: Int32Array;
let checkpointsItself = false;
let idle: ReturnType<typeof setTimeout> | undefined;
let scheduled = false;
let unreadUntil = 0;
let unreadTimer: ReturnType<typeof setTimeout> | undefined;
const queue: WriterOp[] = [];

/** Whoever blocks on an answer sees this; the others get the worker's error or close event. */
function broken(): void {
  Atomics.store(progress, BROKEN, 1);
  Atomics.notify(progress, DONE);
}
process.on("exit", () => { if (progress) broken(); });

const busy = (error: unknown) => (error as { code?: string }).code?.startsWith("SQLITE_BUSY") === true;

function attempt<T>(body: () => T): T {
  for (const started = performance.now(); ;) {
    try { return body(); }
    catch (error) { if (!busy(error) || performance.now() - started > BUSY_MS) throw error; }
    // SQLite only waits by itself (5 s) where a transaction starts with a write.
    Bun.sleepSync(10);
  }
}

/**
 * No access times on the store's files. With relatime the first read after a
 * commit marks the file read, and so waits for the ext4 journal: main's reads
 * did, for up to 0.4 s. SQLite deletes the log and its index when the last
 * connection closes, so every start marks the new ones. Where chattr or the
 * file system cannot do it, reads are only slower.
 */
function withoutAccessTimes(path: string): void {
  if (process.platform !== "linux") return;
  const child = spawn("chattr", ["+A", path, `${path}-wal`, `${path}-shm`], { stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
}

const run = ({ method, args }: WriterOp): unknown =>
  (store as unknown as Record<string, (...args: unknown[]) => unknown>)[method]!(...args);

function answer(ops: WriterOp[], outcomes: Array<{ value?: unknown; error?: unknown }>): void {
  const results = ops.map(({ n }, index): WriterResult => {
    const { value, error } = outcomes[index]!;
    if (error === undefined) return { n, value };
    const { message = String(error), name = "Error", code } = error as Partial<Error> & { code?: string };
    return { n, error: { message, name, ...(typeof code === "string" ? { code } : {}) } };
  });
  port.postMessage(results);
  Atomics.store(progress, DONE, ops.at(-1)!.n);
  Atomics.notify(progress, DONE);
}

function work(): void {
  scheduled = false;
  unreadTimer = undefined;
  clearTimeout(idle);
  try {
    while (queue.length) {
      let end = 0;
      while (end < queue.length && end < BATCH && !queue[end]!.alone) end++;
      const ops = queue.splice(0, Math.max(end, 1));
      if (end > 1) answer(ops, attempt(() => store.together(ops.map(op => () => run(op)))));
      else {
        try { answer(ops, [{ value: attempt(() => run(ops[0]!)) }]); }
        catch (error) { answer(ops, [{ error }]); }
      }
    }
    if (checkpointsItself) idle = setTimeout(() => store.checkpointLongLog(), IDLE_MS);
  } catch (error) {
    broken();
    throw error;
  }
}

globalThis.onmessage = ({ data }: MessageEvent<WriterRequest>) => {
  if (data.type === "op") {
    queue.push(data.op);
    // After the first mark of a burst, let more share the same commit.
    // Single marks and all other writes use the usual schedule.
    if (data.op.method === "applyUnreadState") {
      const now = performance.now();
      if (!scheduled && now < unreadUntil) {
        scheduled = true;
        unreadTimer = setTimeout(work, 0);
      }
      unreadUntil = now + 2;
    } else if (unreadTimer) {
      clearTimeout(unreadTimer);
      unreadTimer = undefined;
      scheduled = false;
    }
    // After the messages already here, so that they can share a commit.
    if (!scheduled) { scheduled = true; setImmediate(work); }
    return;
  }
  ({ port } = data);
  progress = new Int32Array(data.progress);
  try {
    store = new SqliteConversationStore({ path: data.path, checkpointReadAhead: data.readAhead });
    withoutAccessTimes(data.path);
    // On an older SQLite nobody else may checkpoint: between writes, then, or they wait for it.
    checkpointsItself = !checkpointsBesideWriters(store.sqliteVersion());
    if (checkpointsItself) store.setBackgroundCheckpoints(true);
    // What the first save with a tool call needs; later, as the daemon waits for answers while it starts.
    setTimeout(() => void import("./tools/registry"), TOOLS_AFTER_MS);
  } catch (error) {
    broken();
    throw error;
  }
};
