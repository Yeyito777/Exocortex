/**
 * Pages of a chat's display, read off the main thread.
 *
 * Opening a chat takes up to a thousand reads that may each wait for the disk,
 * and unpacking what they give takes tens of milliseconds. A worker of its own
 * does both, so that an open waits neither for whole-chat reads
 * (stored-reads.ts) nor for a worker to start. The main thread uses the pages
 * only if the chat is still what the worker read (conversations.ts).
 */
import { existsSync } from "node:fs";
import type { HistoryWindowOptions } from "./history-pagination";
import { log } from "./log";
import type { StoredDisplayHistoryPage } from "./display-page-store";
import { sqliteConversationStorePath } from "./sqlite-conversation-store";

/** One page as the store reads it; functions do not cross to a worker, so its own store answers isOwnSubagent. */
export interface PageRequest {
  turns: number;
  beforeEntryIndex?: number;
  options: Omit<HistoryWindowOptions, "isOwnSubagent">;
  asksForSubagents: boolean;
}
export interface PagesRequest {
  id: string;
  first: PageRequest;
  /** Also the page before the first one. */
  older?: PageRequest;
}
export interface StoredPages {
  revision: string | null;
  pages: Array<{ request: PageRequest; page: StoredDisplayHistoryPage | null }>;
}
export type PageWorkerRequest = { type: "start"; path: string } | { type: "read"; read: number; request: PagesRequest };
export type PageWorkerResponse = { ready: true } | { read: number; pages: StoredPages } | { read: number; error: string };

export function pageRequest(turns: number, beforeEntryIndex: number | undefined, windowOptions: HistoryWindowOptions = {}): PageRequest {
  const { isOwnSubagent, ...options } = windowOptions;
  return { turns, ...(beforeEntryIndex === undefined ? {} : { beforeEntryIndex }), options, asksForSubagents: isOwnSubagent !== undefined };
}

/** The page read for exactly this request, or undefined. */
export function pageFor(stored: StoredPages, request: PageRequest): StoredDisplayHistoryPage | null | undefined {
  return stored.pages.find(({ request: read }) => Bun.deepEquals(read, request))?.page;
}

/** How long the worker may take over one read before the main thread reads for itself. */
const ANSWER_MS = 2000;
/** On a very busy machine a worker needs seconds to start; past this it never will. */
const START_MS = 15_000;

export class PageReader {
  private worker: Worker | null = null;
  /** Until when the worker may be starting; 0 once it has. */
  private startsUntil = 0;
  private last = 0;
  private limit: ReturnType<typeof setTimeout> | undefined;
  private readonly waiting = new Map<number, (pages: StoredPages | null) => void>();

  constructor(private readonly path: string, private readonly answerMs = ANSWER_MS, private readonly createWorker = defaultWorker) {
    this.start();
  }

  /** Null when the worker failed or took too long. */
  read(request: PagesRequest): Promise<StoredPages | null> {
    const worker = this.worker ?? this.start();
    const read = ++this.last;
    return new Promise(resolve => {
      this.waiting.set(read, resolve);
      if (this.waiting.size === 1) this.watch();
      worker.postMessage({ type: "read", read, request } satisfies PageWorkerRequest);
    });
  }

  stop(): void { this.end(); }

  private start(): Worker {
    const worker = this.createWorker();
    this.worker = worker;
    this.startsUntil = performance.now() + START_MS;
    (worker as Worker & { unref?: () => void }).unref?.();
    worker.onmessage = ({ data }: MessageEvent<PageWorkerResponse>) => {
      if (this.worker !== worker) return;
      this.startsUntil = 0;
      if ("ready" in data) return this.watch();
      if ("error" in data) log("warn", `sqlite: reading a page failed: ${data.error}`);
      this.waiting.get(data.read)?.("error" in data ? null : data.pages);
      this.waiting.delete(data.read);
      this.watch();
    };
    worker.onerror = event => { if (this.worker === worker) this.end(event.message); };
    worker.addEventListener("close", () => { if (this.worker === worker) this.end("worker exited"); });
    worker.postMessage({ type: "start", path: this.path } satisfies PageWorkerRequest);
    return worker;
  }

  private watch(): void {
    clearTimeout(this.limit);
    if (this.waiting.size) this.limit = setTimeout(() => {
      if (performance.now() >= this.startsUntil) this.end(`no answer in ${this.answerMs} ms`);
      else this.giveUp("starting");
    }, this.answerMs);
  }

  private giveUp(state: string): void {
    if (this.waiting.size) log("warn", `sqlite: ${this.waiting.size} page read(s) done on the main thread: the page reader is ${state}`);
    for (const resolve of this.waiting.values()) resolve(null);
    this.waiting.clear();
  }

  /** The next read starts another worker. */
  private end(reason?: string): void {
    clearTimeout(this.limit);
    this.worker?.terminate();
    this.worker = null;
    this.giveUp(reason ?? "stopped");
  }
}

function defaultWorker(): Worker {
  const source = new URL("./page-read-worker.ts", import.meta.url);
  // Bun embeds explicit worker entrypoints as .js; source installs use .ts.
  return new Worker((existsSync(source) ? source : new URL("./page-read-worker.js", import.meta.url)).href, { type: "module" });
}

let reader: PageReader | null = null;
/** At daemon start: starting a worker takes a few hundred milliseconds, which the first open would wait for. */
export function startPageReader(create = () => new PageReader(sqliteConversationStorePath())): void { reader ??= create(); }
export function stopPageReader(): void { reader?.stop(); reader = null; }
export function readPages(request: PagesRequest): Promise<StoredPages | null> {
  startPageReader();
  return reader!.read(request);
}
