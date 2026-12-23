/**
 * Splits the long display entries stored whole before schema v16 into parts
 * (display-parts.ts), once, in the background. A worker reads and splits;
 * what it sends is stored by the database's one writer. Stopped
 * at any point, it goes on at the next start: display_splits_pending is what
 * is left, and an entry is read whole until all its parts are stored.
 */
import { existsSync } from "node:fs";
import { log } from "./log";
import type { SplitEntry, SqliteConversationStore } from "./sqlite-conversation-store";

export type DisplaySplitRequest = { type: "start"; path: string } | { type: "answer"; stored: boolean };
export type DisplaySplitEvent =
  | { type: "store"; id: string; index: number; split: { payloadHash: string; firstPart: number; parts: SplitEntry["parts"]; payload?: string } }
  | { type: "finished"; ids: string[] }
  | { type: "done"; entries: number; failed: number; ms: number }
  | { type: "failed"; error: string };

type SplitWrites = Pick<SqliteConversationStore, "storeSplitEntry" | "finishSplitting">;
/** Runs one of the store's two writes, here or on the thread that has the database's writer. */
export type SplitWrite = <M extends keyof SplitWrites>(method: M, args: Parameters<SplitWrites[M]>) => Promise<ReturnType<SplitWrites[M]>>;

/** Returns a function that stops it. `onEnd` is told whether every entry was done. */
export function splitStoredDisplay(
  store: SqliteConversationStore,
  onEnd: (done: boolean) => void = () => {},
  write: SplitWrite = async (method, args) => (store[method] as (...args: unknown[]) => never)(...args),
): () => void {
  const source = new URL("./display-split-worker.ts", import.meta.url);
  // Bun embeds explicit worker entrypoints as .js; source installs use .ts.
  const worker = new Worker((existsSync(source) ? source : new URL("./display-split-worker.js", import.meta.url)).href, { type: "module" });
  (worker as Worker & { unref?: () => void }).unref?.();
  let running = true, slowestMs = 0;
  const stop = () => { running = false; worker.terminate(); };
  const failed = (reason: string) => {
    if (!running) return;
    stop();
    log("warn", `display pages: splitting long entries stopped, and goes on at the next start: ${reason}`);
    onEnd(false);
  };
  const post = (request: DisplaySplitRequest) => worker.postMessage(request);
  worker.onmessage = async ({ data }: MessageEvent<DisplaySplitEvent>) => {
    if (!running) return;
    if (data.type === "failed") { failed(data.error); return; }
    if (data.type === "done") {
      stop();
      log("info", `display pages: split ${data.entries} long entries in ${Math.round(data.ms / 1000)} s, at most ${Math.round(slowestMs)} ms at a time${data.failed ? `; ${data.failed} unreadable` : ""}`);
      onEnd(true);
      return;
    }
    const at = performance.now();
    let stored = true;
    try {
      if (data.type === "store") stored = await write("storeSplitEntry", [data.id, data.index, data.split]);
      else await write("finishSplitting", [data.ids]);
    } catch (error) { failed(error instanceof Error ? error.message : String(error)); return; }
    slowestMs = Math.max(slowestMs, performance.now() - at);
    if (running) post({ type: "answer", stored });
  };
  worker.onerror = event => failed(event.message);
  post({ type: "start", path: store.path });
  return stop;
}
