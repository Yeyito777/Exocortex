/** Copies the write-ahead log into the database file, with its syncs, off the daemon's main thread. */
import { Database } from "bun:sqlite";
import type { WalCheckpointEvent, WalCheckpointRequest } from "./wal-checkpointer";

type Progress = { busy: number; log: number; checkpointed: number };

const post = (event: WalCheckpointEvent) => globalThis.postMessage(event);
let db: Database | undefined;
let timer: ReturnType<typeof setInterval> | undefined;

const checkpoint = (mode: "NOOP" | "PASSIVE" | "RESTART") =>
  db!.query<Progress, []>(`PRAGMA wal_checkpoint(${mode})`).get()!;

function tick(startFrames: number, boundFrames: number): void {
  // An SQLite without NOOP (before 3.51) checkpoints here instead: earlier, not wrong.
  let state = checkpoint("NOOP");
  if (state.log < startFrames || state.checkpointed >= state.log) return;
  // PASSIVE never blocks a writer, but what is written meanwhile keeps the log
  // from restarting: go again while it is only that short tail.
  for (let pass = 0; pass < 5; pass++) {
    checkpoint("PASSIVE");
    state = checkpoint("NOOP");
    if (state.checkpointed >= state.log) return;
  }
  // Never a gap between writes: take one, holding writers up for the tail only.
  if (state.log >= boundFrames) checkpoint("RESTART");
}

globalThis.onmessage = (event: MessageEvent<WalCheckpointRequest>) => {
  const request = event.data;
  if (request.type === "stop") {
    clearInterval(timer);
    db?.close();
    db = undefined;
    post({ type: "stopped" });
    return;
  }
  db = new Database(request.path, { create: false, readwrite: true });
  db.exec("PRAGMA busy_timeout=250");
  db.exec("PRAGMA synchronous=NORMAL");
  db.exec("PRAGMA wal_autocheckpoint=0");
  timer = setInterval(() => {
    try { tick(request.startFrames, request.boundFrames); }
    catch (error) { post({ type: "failed", error: error instanceof Error ? error.message : String(error) }); }
  }, request.intervalMs);
  post({ type: "ready" });
};
