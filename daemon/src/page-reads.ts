/**
 * Pages of a chat's display, read off the main thread.
 *
 * Opening a chat takes up to a thousand reads that may each wait for the disk,
 * and unpacking what they give takes tens of milliseconds; so does the hidden
 * work of a long turn. A worker of its own does both, so that an open waits
 * neither for whole-chat reads
 * (stored-reads.ts) nor for a worker to start. The main thread uses the pages
 * only if the chat is still what the worker read (conversations.ts).
 */
import { existsSync } from "node:fs";
import { readAheadSlot } from "./chat-read-ahead";
import type { DisplayBlocksRequest } from "./display-blocks";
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
export interface PageAnswer { request: PageRequest; page: StoredDisplayHistoryPage | null }
export interface FirstPage extends PageAnswer {
  revision: string | null;
  /** The page before it follows. */
  olderFollows: boolean;
}
/** Both pages are of one snapshot. The first does not wait for the older one; that is null if it could not be read. */
export interface StoredPages extends FirstPage { older: Promise<PageAnswer | null> | null }
/** What load_display_blocks answers with. */
export interface ReadBlocks {
  /** DisplayBlocksAnswer.ranges as UTF-8. */
  ranges: Uint8Array;
  truncated: boolean;
  /** Of the chat it was read from; both null when the worker's store has no such chat. */
  revision: string | null;
  storedMessageCount: number | null;
}
export type PageWorkerRequest = { type: "start"; path: string; readAhead: Int32Array } | { type: "read"; read: number; request: PagesRequest }
  | { type: "blocks"; read: number; id: string; request: DisplayBlocksRequest };
export type PageWorkerResponse = { ready: true } | { read: number; first: FirstPage } | { read: number; older: PageAnswer }
  | { read: number; blocks: ReadBlocks } | { read: number; error: string };

export function pageRequest(turns: number, beforeEntryIndex: number | undefined, windowOptions: HistoryWindowOptions = {}): PageRequest {
  const { isOwnSubagent, ...options } = windowOptions;
  return { turns, ...(beforeEntryIndex === undefined ? {} : { beforeEntryIndex }), options, asksForSubagents: isOwnSubagent !== undefined };
}

/** The page read for exactly this request, or undefined. */
export function pageFor(answer: PageAnswer, request: PageRequest): StoredDisplayHistoryPage | null | undefined {
  return Bun.deepEquals(answer.request, request) ? answer.page : undefined;
}

/** How long the worker may take over one read before the main thread reads for itself. */
const ANSWER_MS = 2000;
/** On a very busy machine a worker needs seconds to start; past this it never will. */
const START_MS = 15_000;

type Answered = (answer: Exclude<PageWorkerResponse, { ready: true }> | null) => void;

export class PageReader {
  private worker: Worker | null = null;
  /** Until when the worker may be starting; 0 once it has. */
  private startsUntil = 0;
  private last = 0;
  private limit: ReturnType<typeof setTimeout> | undefined;
  /** Who waits for each read's next answer; null when there will be none. */
  private readonly waiting = new Map<number, Answered>();

  constructor(private readonly path: string, private readonly answerMs = ANSWER_MS, private readonly createWorker = defaultWorker) {
    this.start();
  }

  /** Null when the worker failed or took too long. */
  read(request: PagesRequest): Promise<StoredPages | null> {
    const { promise, resolve } = Promise.withResolvers<StoredPages | null>();
    const read = this.ask(read => ({ type: "read", read, request }), answer => {
      if (!answer || !("first" in answer)) return resolve(null);
      let older: Promise<PageAnswer | null> | null = null;
      if (answer.first.olderFollows) older = new Promise(done => {
        this.waiting.set(read, next => done(next && "older" in next ? next.older : null));
      });
      resolve({ ...answer.first, older });
    });
    return promise;
  }

  /** Null when the worker failed or took too long. */
  readBlocks(id: string, request: DisplayBlocksRequest): Promise<ReadBlocks | null> {
    return new Promise(resolve => {
      this.ask(read => ({ type: "blocks", read, id, request }), answer => resolve(answer && "blocks" in answer ? answer.blocks : null));
    });
  }

  private ask(request: (read: number) => PageWorkerRequest, answered: Answered): number {
    const worker = this.worker ?? this.start();
    const read = ++this.last;
    this.waiting.set(read, answered);
    if (this.waiting.size === 1) this.watch();
    worker.postMessage(request(read));
    return read;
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
      const answered = this.waiting.get(data.read);
      this.waiting.delete(data.read);
      answered?.(data);
      this.watch();
    };
    worker.onerror = event => { if (this.worker === worker) this.end(event.message); };
    worker.addEventListener("close", () => { if (this.worker === worker) this.end("worker exited"); });
    worker.postMessage({ type: "start", path: this.path, readAhead: readAheadSlot(this.path) } satisfies PageWorkerRequest);
    return worker;
  }

  private watch(): void {
    clearTimeout(this.limit);
    if (this.waiting.size) this.limit = setTimeout(() => {
      // After a main-thread stall this timer can run before worker replies
      // already in the queue. Give them a turn to cancel the timeout.
      this.limit = setTimeout(() => {
        if (performance.now() >= this.startsUntil) this.end(`no answer in ${this.answerMs} ms`);
        else this.giveUp("starting");
      }, 0);
    }, this.answerMs);
  }

  private giveUp(state: string): void {
    if (this.waiting.size) log("warn", `sqlite: ${this.waiting.size} page read(s) done on the main thread: the page reader is ${state}`);
    const waiting = [...this.waiting.values()];
    this.waiting.clear();
    for (const answered of waiting) answered(null);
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

type Reader = Pick<PageReader, "read" | "readBlocks" | "stop">;
let reader: Reader | null = null;
/** At daemon start: starting a worker takes a few hundred milliseconds, which the first open would wait for. */
export function startPageReader(): Reader { return reader ??= new PageReader(sqliteConversationStorePath()); }
export function stopPageReader(): void { reader?.stop(); reader = null; }
export function readPages(request: PagesRequest): Promise<StoredPages | null> { return startPageReader().read(request); }
export function readBlocks(id: string, request: DisplayBlocksRequest): Promise<ReadBlocks | null> { return startPageReader().readBlocks(id, request); }
/** Returns the one used before. */
export function usePageReaderForTest(next: Reader): Reader | null {
  const previous = reader;
  reader = next;
  return previous;
}
