/** What a slow, full or lost disk does to the conversation database, for tests of its writer. */
import { Database } from "bun:sqlite";

/** Another connection has the database's write lock, as a disk that has stopped would: nothing commits until `release`, or for `maxMs`. */
export const stopDisk = (path: string, maxMs = 4_000) => holdDisk(path, maxMs, false);

/** As stopDisk, but on and off until `release`, `ms` each: half the commits wait. */
export const slowDisk = (path: string, ms: number) => holdDisk(path, ms, true);

type LockWorker = Worker & { ref(): void; unref(): void };
let idle: LockWorker | undefined;

async function holdDisk(path: string, maxMs: number, repeat: boolean): Promise<{ release(): void }> {
  const flag = new Int32Array(new SharedArrayBuffer(4));
  // In a thread of its own, so that the main thread may block on a write meanwhile.
  const source = `
    import { Database } from "bun:sqlite";
    onmessage = ({ data: { path, flag, maxMs, repeat } }) => {
      const db = new Database(path);
      db.exec("PRAGMA busy_timeout=5000");
      db.exec("BEGIN IMMEDIATE");
      postMessage("held");
      for (;;) {
        Atomics.wait(flag, 0, 0, maxMs);
        db.exec("COMMIT");
        if (!repeat || Atomics.wait(flag, 0, 0, maxMs) !== "timed-out") break;
        db.exec("BEGIN IMMEDIATE");
      }
      db.close();
      postMessage("done");
    };`;
  // Reuse one idle thread only after it closes its database. A second
  // lock may need to start while the first one is still held.
  const url = idle ? undefined : URL.createObjectURL(new Blob([source], { type: "application/javascript" }));
  const worker = idle ?? new Worker(url!, { type: "module" }) as LockWorker;
  idle = undefined;
  worker.ref();
  try {
    await new Promise<void>((resolve, reject) => {
      worker.onmessage = ({ data }) => {
        if (data === "held") resolve();
        else if (idle) worker.terminate();
        else idle = worker;
      };
      worker.onerror = error => {
        worker.terminate();
        reject(error);
      };
      worker.postMessage({ path, flag, maxMs, repeat });
    });
  } finally {
    if (url) URL.revokeObjectURL(url);
  }
  worker.unref();
  return { release() { Atomics.store(flag, 0, 1); Atomics.notify(flag, 0); } };
}

/** Make the database refuse to store messages whose text contains `text`, until the returned function is called. */
export const refuseMessages = (path: string, text: string, how: "ABORT" | "ROLLBACK" = "ABORT") =>
  refuseWrites(path, "INSERT ON messages", `instr(NEW.content_json, '${text}')`, how);

/**
 * Make the database refuse the writes that match, until the returned function
 * is called. ROLLBACK undoes the whole transaction around the write as well,
 * as a full disk can.
 */
export function refuseWrites(path: string, what: string, when: string, how: "ABORT" | "ROLLBACK" = "ABORT"): () => void {
  const run = (sql: string) => {
    const db = new Database(path);
    try { db.exec(`PRAGMA busy_timeout=5000; ${sql}`); } finally { db.close(); }
  };
  run(`CREATE TRIGGER refuse_writes BEFORE ${what} WHEN ${when} BEGIN SELECT RAISE(${how}, 'the disk is full'); END`);
  return () => run("DROP TRIGGER refuse_writes");
}

/** What another process finds stored. */
export function storedTexts(path: string, id: string): string[] {
  const db = new Database(path, { readonly: true });
  try {
    return db.query<{ content_json: string }, [string]>("SELECT content_json FROM messages WHERE conversation_id=? ORDER BY sequence").all(id)
      .map(({ content_json }) => {
        const content = JSON.parse(content_json) as string | Array<{ text?: string }>;
        return typeof content === "string" ? content : content.map(block => block.text ?? "").join("");
      });
  } finally { db.close(); }
}
