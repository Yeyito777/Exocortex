/**
 * The main thread's side of the conversation database's one writer.
 *
 * A commit waits for the disk, so conversation-writer-worker.ts makes them. It
 * stores what it is handed strictly in order, and says so once it is committed.
 * This thread can post a write and go on, or block until everything it sent is
 * stored (call, settle), which is what a write used to cost every time.
 */
import { existsSync } from "node:fs";
import { MessageChannel, receiveMessageOnPort, type MessagePort } from "node:worker_threads";
import { readAheadSlot } from "./chat-read-ahead";
import { log } from "./log";

/** One method of the store to run there. `alone`: outside the transaction writes under way share. */
export interface WriterOp { n: number; method: string; args: unknown[]; alone: boolean }
export interface WriterResult { n: number; value?: unknown; error?: { message: string; name: string; code?: string } }
export interface WriterStart { type: "start"; path: string; port: MessagePort; progress: SharedArrayBuffer; readAhead: Int32Array }
export type WriterRequest = WriterStart | { type: "op"; op: WriterOp };
/** What `progress` holds. */
export const DONE = 0, BROKEN = 1;

interface Pending {
  n: number;
  chats: readonly string[];
  resolve(value: unknown): void;
  reject(error: Error): void;
}

export interface ConversationWriterOptions {
  path: string;
  /** Tests. */
  createWorker?: () => Worker;
  restartMs?: number;
}

function defaultWorker(): Worker {
  const source = new URL("./conversation-writer-worker.ts", import.meta.url);
  // Bun embeds explicit worker entrypoints as .js; source installs use .ts.
  const entry = existsSync(source) ? source : new URL("./conversation-writer-worker.js", import.meta.url);
  return new Worker(entry.href, { type: "module" });
}

const SLOW_MS = 10_000;
const START_MS = 30_000;
const DOWN = "Not saved: the database writer is not running";

/** The commit may have succeeded even though the worker never answered. */
export class WriterLost extends Error {}

export class ConversationWriter {
  readonly path: string;
  /** Told, before anything else is sent, which writes were under way when the worker was lost. Answers which of them are stored. */
  onLost: (unanswered: number[]) => Set<number> = () => new Set();
  private worker: Worker | null = null;
  private port: MessagePort | null = null;
  private progress = new Int32Array(new SharedArrayBuffer(8));
  private readonly pending = new Map<number, Pending>();
  /** The last write under way for each conversation. */
  private readonly lastOf = new Map<string, number>();
  private last = 0;
  private restart: ReturnType<typeof setTimeout> | undefined;
  private slow: ReturnType<typeof setTimeout> | undefined;
  private stopping = false;
  /** Whether this worker has answered at all: one that never does is not started again at once. */
  private works = false;

  constructor(private readonly options: ConversationWriterOptions) {
    this.path = options.path;
    this.start();
  }

  private start(): void {
    this.restart = undefined;
    this.works = false;
    const { port1, port2 } = new MessageChannel();
    const progress = new SharedArrayBuffer(8);
    this.progress = new Int32Array(progress);
    // Numbers go on across workers, and none before this one is still waited for.
    Atomics.store(this.progress, DONE, this.last);
    const worker = (this.options.createWorker ?? defaultWorker)();
    this.worker = worker;
    this.port = port1;
    port1.on("message", (results: WriterResult[]) => { if (this.port === port1) this.answered(results); });
    // The process stays for writes under way (send), not for an idle writer.
    port1.unref();
    (worker as Worker & { unref?: () => void }).unref?.();
    worker.onerror = event => { if (this.worker === worker) this.lost(event.message); };
    worker.addEventListener("close", () => { if (this.worker === worker) this.lost("worker exited"); });
    // The DOM's Worker type does not know Node's ports.
    worker.postMessage({ type: "start", path: this.path, port: port2, progress, readAhead: readAheadSlot(this.path) } satisfies WriterStart, [port2 as unknown as Transferable]);
  }

  private lost(reason: string): void {
    this.drain();
    this.worker?.terminate();
    this.port?.close();
    this.worker = null;
    this.port = null;
    log("error", `sqlite: the writer stopped (${reason}) with ${this.pending.size} write(s) under way${this.stopping ? "" : "; starting another"}`);
    const unanswered = [...this.pending.values()];
    this.pending.clear();
    this.lastOf.clear();
    clearTimeout(this.slow);
    const stored = this.onLost(unanswered.map(write => write.n));
    if (this.works && !this.stopping) this.start();
    else if (!this.stopping) this.restart = setTimeout(() => this.start(), this.options.restartMs ?? 1000);
    for (const write of unanswered) {
      if (stored.has(write.n)) write.resolve(undefined);
      else write.reject(new WriterLost(`Not saved: the database writer stopped (${reason})`));
    }
  }

  private answered(results: WriterResult[]): void {
    this.works = true;
    for (const { n, value, error } of results) {
      const write = this.pending.get(n);
      if (!write) continue;
      this.pending.delete(n);
      for (const chat of write.chats) if (this.lastOf.get(chat) === n) this.lastOf.delete(chat);
      if (error) write.reject(Object.assign(new Error(error.message), { name: error.name }, error.code ? { code: error.code } : {}));
      else write.resolve(value);
    }
    clearTimeout(this.slow);
    if (this.pending.size) this.watch();
    else this.port?.unref();
  }

  private watch(): void {
    this.slow = setTimeout(() => {
      log("warn", `sqlite: ${this.pending.size} write(s) have waited for the disk for ${SLOW_MS / 1000} s`);
    }, SLOW_MS);
    this.slow.unref?.();
  }

  /** Copied as it is now; `settled` is called, in order, when it is stored or refused. */
  send(method: string, args: unknown[], chat: string | readonly string[] | null, settled: { resolve(value: unknown): void; reject(error: Error): void }, alone = false): number {
    if (!this.worker) {
      queueMicrotask(() => settled.reject(new Error(DOWN)));
      return 0;
    }
    const op: WriterOp = { n: this.last + 1, method, args, alone };
    this.worker.postMessage({ type: "op", op } satisfies WriterRequest);
    this.last = op.n;
    if (this.pending.size === 0) { this.watch(); this.port!.ref(); }
    const chats = chat === null ? [] : typeof chat === "string" ? [chat] : chat;
    this.pending.set(op.n, { n: op.n, chats, ...settled });
    for (const id of chats) this.lastOf.set(id, op.n);
    return op.n;
  }

  /** Resolves once the database is open there. */
  ready(): Promise<void> {
    return new Promise((resolve, reject) => { this.send("sqliteVersion", [], null, { resolve: () => resolve(), reject }, true); });
  }

  /** Resolves once every write sent so far has been answered. */
  settled(): Promise<void> {
    return this.pending.size === 0 ? Promise.resolve() : this.ready().catch(() => {});
  }

  /** Run a method there and block until it has answered. */
  call(method: string, args: unknown[], chat: string | null = null): unknown {
    if (!this.worker) throw new Error(DOWN);
    let value: unknown, failure: Error | undefined;
    const n = this.send(method, args, chat, { resolve: result => { value = result; }, reject: error => { failure = error; } }, true);
    this.block(n);
    if (failure) throw failure;
    return value;
  }

  /** Whether a write to this conversation (or any write) is still under way. */
  busy(chat?: string): boolean {
    return chat === undefined ? this.pending.size > 0 : this.lastOf.has(chat);
  }

  /** Block until every write to this conversation (or every write) is answered. */
  settle(chat?: string): void {
    const n = chat === undefined ? (this.pending.size ? this.last : 0) : this.lastOf.get(chat) ?? 0;
    if (n) this.block(n);
  }

  private block(n: number): void {
    const started = performance.now();
    for (;;) {
      const done = Atomics.load(this.progress, DONE);
      if (done >= n) { this.drain(); return; }
      if (Atomics.load(this.progress, BROKEN)) { this.lost("it failed"); return; }
      if (!this.works && performance.now() - started > START_MS) { this.lost("it did not start"); return; }
      Atomics.wait(this.progress, DONE, done, 1000);
    }
  }

  private drain(): void {
    for (let message; this.port && (message = receiveMessageOnPort(this.port));) this.answered(message.message as WriterResult[]);
  }

  /** Store what was sent, then close the database. */
  async stop(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.restart);
    if (this.worker) await new Promise<void>(resolve => {
      try { this.send("close", [], null, { resolve: () => resolve(), reject: () => resolve() }, true); } catch { resolve(); }
    });
    const worker = this.worker;
    this.worker = null;
    this.port?.close();
    this.port = null;
    clearTimeout(this.slow);
    worker?.terminate();
  }
}
