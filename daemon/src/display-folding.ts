/**
 * Gives the long display entries stored before schema v16 their folded copies
 * (display-parts.ts), once, in the background. A worker reads and folds; this
 * thread stores what it sends, so the database keeps its one writer. Stopped
 * at any point, it goes on at the next start: display_folds_pending is what is
 * left, and an entry whose copy is incomplete is read whole until it is made.
 */
import { existsSync } from "node:fs";
import { log } from "./log";
import type { FoldedCopy, SqliteConversationStore } from "./sqlite-conversation-store";

export type DisplayFoldRequest = { type: "start"; path: string } | { type: "answer"; stored: boolean };
export type DisplayFoldEvent =
  | { type: "store"; id: string; index: number; copy: { payloadHash: string; firstPart: number; parts: FoldedCopy["parts"]; head?: string } }
  | { type: "finished"; id: string }
  | { type: "done"; entries: number; failed: number; ms: number }
  | { type: "failed"; error: string };

/** Returns a function that stops it. `onEnd` is told whether every entry was done. */
export function foldStoredDisplay(store: SqliteConversationStore, onEnd: (done: boolean) => void = () => {}): () => void {
  const source = new URL("./display-fold-worker.ts", import.meta.url);
  // Bun embeds explicit worker entrypoints as .js; source installs use .ts.
  const worker = new Worker((existsSync(source) ? source : new URL("./display-fold-worker.js", import.meta.url)).href, { type: "module" });
  (worker as Worker & { unref?: () => void }).unref?.();
  let running = true, slowestMs = 0;
  const stop = () => { running = false; worker.terminate(); };
  const failed = (reason: string) => {
    if (!running) return;
    stop();
    log("warn", `display pages: adding folded copies stopped, and goes on at the next start: ${reason}`);
    onEnd(false);
  };
  const post = (request: DisplayFoldRequest) => worker.postMessage(request);
  worker.onmessage = ({ data }: MessageEvent<DisplayFoldEvent>) => {
    if (!running) return;
    if (data.type === "failed") { failed(data.error); return; }
    if (data.type === "done") {
      stop();
      log("info", `display pages: folded copies added to ${data.entries} long entries in ${Math.round(data.ms / 1000)} s, at most ${Math.round(slowestMs)} ms at a time${data.failed ? `; ${data.failed} unreadable` : ""}`);
      onEnd(true);
      return;
    }
    const at = performance.now();
    let stored = true;
    try {
      if (data.type === "store") stored = store.insertFoldedCopy(data.id, data.index, data.copy);
      else store.finishFolding(data.id);
    } catch (error) { failed(error instanceof Error ? error.message : String(error)); return; }
    slowestMs = Math.max(slowestMs, performance.now() - at);
    if (running) post({ type: "answer", stored });
  };
  worker.onerror = event => failed(event.message);
  post({ type: "start", path: store.path });
  return stop;
}
