/**
 * Runs the conversation database's checkpoints in a worker.
 *
 * A checkpoint syncs the disk twice. On the main thread that froze the daemon
 * for as long as another program's writes kept the disk busy.
 */
import { existsSync } from "node:fs";
import { log } from "./log";

export type WalCheckpointRequest =
  | { type: "start"; path: string; startFrames: number; boundFrames: number; intervalMs: number }
  | { type: "stop" };
export type WalCheckpointEvent = { type: "ready" } | { type: "stopped" } | { type: "failed"; error: string };

/**
 * Whether this SQLite may checkpoint on one connection while another writes.
 * Up to 3.51.2 a log restarted between the two could corrupt the database
 * (https://www.sqlite.org/wal.html#walresetbug). Bun brings its own SQLite on
 * Linux and Windows but uses the system's on macOS: 3.43.2 on macOS 15.
 */
export function checkpointsBesideWriters(version: string): boolean {
  const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
  if (major !== 3 || minor > 51) return major >= 3;
  return patch >= ({ 51: 3, 50: 7, 44: 6 }[minor] ?? Infinity);
}

export interface WalCheckpointerOptions {
  path: string;
  /** Whether the worker has the log; when it does not, the store checkpoints by itself. */
  onActive(active: boolean): void;
  /** 4 KB frames of log before a checkpoint, and before writers are held up to finish one. */
  startFrames?: number;
  boundFrames?: number;
  intervalMs?: number;
  retryMs?: number;
  /** Tests. */
  createWorker?: () => Worker;
}

function defaultWorker(): Worker {
  const source = new URL("./wal-checkpoint-worker.ts", import.meta.url);
  // Bun embeds explicit worker entrypoints as .js; source installs use .ts.
  const entry = existsSync(source) ? source : new URL("./wal-checkpoint-worker.js", import.meta.url);
  return new Worker(entry.href, { type: "module" });
}

export class WalCheckpointer {
  private worker: Worker | null = null;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private stopped: (() => void) | null = null;
  private lastError = "";

  constructor(private readonly options: WalCheckpointerOptions) { this.start(); }

  private start(): void {
    const { path, startFrames = 4096, boundFrames = 16_384, intervalMs = 2000 } = this.options;
    let worker: Worker;
    try { worker = (this.options.createWorker ?? defaultWorker)(); }
    catch (error) { this.lost(error instanceof Error ? error.message : String(error)); return; }
    this.worker = worker;
    (worker as Worker & { unref?: () => void }).unref?.();
    worker.onmessage = (event: MessageEvent<WalCheckpointEvent>) => {
      if (this.worker !== worker) return;
      if (event.data.type === "ready") this.options.onActive(true);
      else if (event.data.type === "stopped") this.stopped?.();
      else if (event.data.error !== this.lastError) {
        this.lastError = event.data.error;
        log("warn", `sqlite: background checkpoint failed: ${event.data.error}`);
      }
    };
    worker.onerror = event => { if (this.worker === worker) this.lost(event.message); };
    worker.addEventListener("close", () => { if (this.worker === worker) this.lost("worker exited"); });
    worker.postMessage({ type: "start", path, startFrames, boundFrames, intervalMs } satisfies WalCheckpointRequest);
  }

  private lost(reason: string): void {
    this.worker?.terminate();
    this.worker = null;
    if (this.stopped) { this.stopped(); return; }
    this.options.onActive(false);
    log("warn", `sqlite: checkpoint worker stopped (${reason}); checkpointing on the main thread until it is back`);
    this.retry = setTimeout(() => this.start(), this.options.retryMs ?? 60_000);
    this.retry.unref?.();
  }

  /** Let a running checkpoint finish, up to a limit, so closing the store does not wait for its lock. */
  async stop(limitMs = 3000): Promise<void> {
    clearTimeout(this.retry);
    const worker = this.worker;
    if (!worker) return;
    let limit: ReturnType<typeof setTimeout> | undefined;
    await new Promise<void>(resolve => {
      this.stopped = resolve;
      limit = setTimeout(resolve, limitMs);
      worker.postMessage({ type: "stop" } satisfies WalCheckpointRequest);
    });
    clearTimeout(limit);
    this.worker = null;
    worker.terminate();
    this.options.onActive(false);
  }
}
