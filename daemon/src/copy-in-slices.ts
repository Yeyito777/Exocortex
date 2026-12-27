/**
 * Copies a large conversation without holding up other saves.
 *
 * All saves go through one writer. A copy that is one write kept them waiting
 * for as long as it took, up to half a minute, so a worker reads the source and
 * builds the rows, and the writer stores them in pieces (conversation-copy.ts).
 */
import { existsSync } from "node:fs";
import { readAheadFile } from "./chat-read-ahead";
import type { ConversationCloneTarget } from "./conversation-clone";
import type { CopySlice } from "./conversation-copy";
import { log } from "./log";
import type { PersistedConversationSummary } from "./messages";
import type { SqliteConversationStore } from "./sqlite-conversation-store";

export type CopyRequest = { type: "start"; path: string; sourceId: string; target: ConversationCloneTarget; file?: number } | { type: "next" };
export type CopyEvent = { type: "piece"; piece: CopySlice } | { type: "end"; unsplit: boolean } | { type: "gone" } | { type: "failed"; error: string };

type CopyWrites = Pick<SqliteConversationStore, "storeCopyPiece" | "finishCopy" | "discardCopy" | "uncheckpointedPages">;
/** Runs a method on the thread that has the database's writer. */
export type CopyWrite = <M extends keyof CopyWrites>(method: M, args: Parameters<CopyWrites[M]>) => Promise<ReturnType<CopyWrites[M]>>;

const TRIES = 3;
/** The log is brought into the database between writes: leave it a pause before it holds writers up (wal-checkpointer.ts). */
const LOOK_EVERY = 32, PAGES_MANY = 8192, PAGES_FEW = 1024, PAUSE_MS = 100, PAUSES = 100;
/** Being copied by this process: not left over. */
const underWay = new Set<string>();
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function defaultWorker(): Worker {
  const source = new URL("./conversation-copy-worker.ts", import.meta.url);
  // Bun embeds explicit worker entrypoints as .js; source installs use .ts.
  return new Worker((existsSync(source) ? source : new URL("./conversation-copy-worker.js", import.meta.url)).href, { type: "module" });
}

/** False when it does not: nothing can be waited for then. */
async function letTheLogDrain(write: CopyWrite): Promise<boolean> {
  let pages = await write("uncheckpointedPages", []);
  if (pages === null) { await pause(PAUSE_MS); return true; }
  if (pages < PAGES_MANY) return true;
  for (let i = 0; i < PAUSES && pages !== null && pages > PAGES_FEW; i++) {
    await pause(PAUSE_MS);
    pages = await write("uncheckpointedPages", []);
  }
  return pages === null || pages <= PAGES_FEW;
}

async function copyOnce(path: string, sourceId: string, target: ConversationCloneTarget, write: CopyWrite, createWorker: () => Worker): Promise<PersistedConversationSummary | null> {
  const file = process.platform === "linux" ? await readAheadFile(path) : undefined;
  const worker = createWorker();
  (worker as Worker & { unref?: () => void }).unref?.();
  let settle!: { resolve(event: CopyEvent): void; reject(error: Error): void };
  const ask = (request: CopyRequest) => {
    const answer = new Promise<CopyEvent>((resolve, reject) => { settle = { resolve, reject }; });
    answer.catch(() => {}); // it may fail while the piece before it is being stored
    worker.postMessage(request);
    return answer;
  };
  worker.onmessage = ({ data }: MessageEvent<CopyEvent>) => settle.resolve(data);
  worker.onerror = event => settle.reject(new Error(event.message));
  worker.addEventListener("close", () => settle.reject(new Error("The copy's worker stopped")));
  try {
    let event = await ask({ type: "start", path, sourceId, target, file });
    let drains = true;
    for (let stored = 1; event.type === "piece"; stored++) {
      const next = ask({ type: "next" });
      await write("storeCopyPiece", [target.id, event.piece]);
      if (drains && stored % LOOK_EVERY === 0) drains = await letTheLogDrain(write);
      event = await next;
    }
    if (event.type === "failed") throw new Error(event.error);
    return event.type === "end" ? await write("finishCopy", [target.id, event.unsplit]) : null;
  } finally { worker.terminate(); }
}

async function discard(id: string, write: CopyWrite): Promise<void> {
  while (await write("discardCopy", [id])) await pause(5);
}

/** Null when the source is gone. A copy that fails leaves nothing. */
export async function copyInSlices(path: string, sourceId: string, target: ConversationCloneTarget, write: CopyWrite, createWorker = defaultWorker): Promise<PersistedConversationSummary | null> {
  underWay.add(target.id);
  try {
    for (let attempt = 1; ; attempt++) {
      try { return await copyOnce(path, sourceId, target, write, createWorker); }
      catch (error) {
        // What cannot be removed now is at the next start.
        await discard(target.id, write).catch(() => {});
        if ((error as Error).name !== "CopySourceChangedError" || attempt === TRIES) throw error;
        log("info", `sqlite: ${sourceId} changed while it was copied; copying it again`);
      }
    }
  } finally { underWay.delete(target.id); }
}

/** What copies left that a stopped daemon was making. */
export async function discardUnfinishedCopies(ids: readonly string[], write: CopyWrite): Promise<void> {
  for (const id of ids) {
    if (underWay.has(id)) continue;
    await discard(id, write);
    log("info", `sqlite: removed an unfinished copy (${id})`);
  }
}
