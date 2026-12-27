/**
 * Reads of a whole chat, or of all its tool output, off the main thread.
 *
 * They can be a hundred megabytes. A worker reads and serializes them; the
 * main thread only passes its bytes on, a piece at a time, each asked for when
 * the client has taken the one before (DaemonServer.sendRead).
 */
import { existsSync, open as openFile } from "node:fs";
import type { WholeDisplayHead } from "./sqlite-conversation-store";
import { sqliteConversationStorePath } from "./sqlite-conversation-store";

export type StoredReadRequest =
  | { type: "open"; read: number; what: "display" | "tools"; path: string; id: string; file?: number }
  | { type: "next"; read: number }
  | { type: "close"; read: number };
export type StoredReadResponse =
  | { read: number; type: "head"; head: unknown }
  | { read: number; type: "piece"; bytes: Uint8Array | null }
  | { read: number; type: "error"; error: string };

export interface StoredRead<Head = unknown> {
  head: Head;
  /** It holds no database snapshot open, so a client that takes nothing has it buffered like any event. */
  inMemory?: true;
  /** More array items as JSON, comma-separated; null after the last. */
  next(): Promise<Uint8Array | null>;
  /** Give up the rest. Needed unless next() returned null or failed. */
  close(): void;
}

const ANSWER_MS = 120_000;
const IDLE_MS = 60_000;
let worker: Worker | null = null;
let nextRead = 0;
let idle: ReturnType<typeof setTimeout> | undefined;
const open = new Map<number, { failure?: string }>();
const waiting = new Map<number, { resolve(response: StoredReadResponse): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();

export function stopStoredReads(reason = "Stored reads stopped"): void {
  clearTimeout(idle);
  worker?.terminate();
  worker = null;
  // A read paused for socket drain (or queued behind another reply) has no
  // pending worker request. Its next piece must fail too, never look like EOF.
  for (const state of open.values()) state.failure = reason;
  open.clear();
  for (const { reject, timer } of waiting.values()) { clearTimeout(timer); reject(new Error(reason)); }
  waiting.clear();
}

function getWorker(): Worker {
  clearTimeout(idle);
  if (worker) return worker;
  const source = new URL("./stored-read-worker.ts", import.meta.url);
  // Bun embeds explicit worker entrypoints as .js; source installs use .ts.
  const current = new Worker((existsSync(source) ? source : new URL("./stored-read-worker.js", import.meta.url)).href, { type: "module" });
  (current as Worker & { unref?: () => void }).unref?.();
  current.onmessage = ({ data }: MessageEvent<StoredReadResponse>) => {
    const request = waiting.get(data.read);
    if (!request || worker !== current) return;
    waiting.delete(data.read);
    clearTimeout(request.timer);
    if (data.type === "error") { ended(data.read); request.reject(new Error(data.error)); }
    else request.resolve(data);
  };
  current.onerror = event => { if (worker === current) stopStoredReads(`Stored read worker failed: ${event.message}`); };
  current.addEventListener("close", () => { if (worker === current) stopStoredReads("Stored read worker exited"); });
  return worker = current;
}

/** The worker goes a minute after the last read: they are rare, and it holds memory. */
function ended(read: number): void {
  open.delete(read);
  if (open.size) return;
  clearTimeout(idle);
  idle = setTimeout(() => stopStoredReads(), IDLE_MS);
  idle.unref?.();
}

function ask(request: Extract<StoredReadRequest, { type: "open" | "next" }>): Promise<StoredReadResponse> {
  const target = getWorker();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => stopStoredReads("Stored read timed out"), ANSWER_MS);
    waiting.set(request.read, { resolve, reject, timer });
    target.postMessage(request);
  });
}

// Workers share process descriptors, but each replacement loses its JS map.
// Keep one here: closing even a read-only descriptor drops SQLite's POSIX
// locks, and opening another on every idle restart leaks them.
const files = new Map<string, Promise<number | undefined>>();
function readAheadFile(path: string): Promise<number | undefined> {
  let file = files.get(path);
  if (!file) {
    file = new Promise(resolve => openFile(path, "r", (error, fd) => {
      if (error) files.delete(path);
      resolve(error ? undefined : fd);
    }));
    files.set(path, file);
  }
  return file;
}

async function openRead<Head>(what: "display" | "tools", id: string, path: string): Promise<StoredRead<Head> | null> {
  clearTimeout(idle);
  const read = ++nextRead;
  const state: { failure?: string } = {};
  open.set(read, state);
  const file = process.platform === "linux" && what === "display" ? await readAheadFile(path) : undefined;
  if (state.failure !== undefined) throw new Error(state.failure);
  const answer = await ask({ type: "open", read, what, path, id, file });
  if (answer.type !== "head" || answer.head === null) { ended(read); return null; }
  return {
    head: answer.head as Head,
    next: async () => {
      if (state.failure !== undefined) throw new Error(state.failure);
      if (!open.has(read)) return null;
      const piece = await ask({ type: "next", read });
      const bytes = piece.type === "piece" ? piece.bytes : null;
      if (!bytes) ended(read);
      return bytes;
    },
    close: () => {
      if (!open.has(read)) return;
      worker?.postMessage({ type: "close", read } satisfies StoredReadRequest);
      ended(read);
    },
  };
}

export const openWholeDisplay = (id: string, path = sqliteConversationStorePath()) => openRead<WholeDisplayHead>("display", id, path);
export const openAllToolOutputs = (id: string, path = sqliteConversationStorePath()) => openRead<true>("tools", id, path);
