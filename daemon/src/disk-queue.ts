/**
 * Small files the daemon writes about itself (state, logs, diagnostics),
 * without the main thread waiting for the disk: under another program's heavy
 * writes a single rename or append can stop for seconds.
 *
 * Work on one path runs in the order it was asked for. A state file is replaced
 * whole (written beside, then renamed), and only its newest content is written.
 * What was asked for last can be lost if the process is killed before the disk
 * takes it: a caller that promises something durable awaits diskSettled first.
 *
 * A state file often says that something is over whose result a conversation
 * has (a sleep, a notification). It is never on the disk before that: it waits
 * for the database writes made before its content was taken.
 */
import { appendFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { appendFile, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

interface State { content: (() => string) | null; mode?: number; waiting: Waiting[] }
interface Waiting { stored: () => void; failed: (error: unknown) => void }

interface Queue {
  /** The newest state to put in the file; null removes it. */
  state?: State;
  /** The state now on its way to the file. */
  writing?: State;
  append: string;
  appendMode?: number;
  /** Runs before the next append with its size, e.g. to rotate the file. */
  beforeAppend?: (bytes: number) => Promise<void>;
  running: Promise<void> | null;
  error: unknown;
  onError?: (error: unknown) => void;
}

const queues = new Map<string, Queue>();

/** The database's writes, when they are made elsewhere: `settled` resolves once those sent so far are stored, `settle` blocks until they are. */
let database: { settled(): Promise<void>; settle(): void } | null = null;
export function writeStateAfter(writes: typeof database): void { database = writes; }

function queueFor(path: string, onError?: (error: unknown) => void): Queue {
  let queue = queues.get(path);
  if (!queue) queues.set(path, queue = { append: "", running: null, error: null });
  if (onError) queue.onError = onError;
  return queue;
}

const temporary = (path: string) => `${path}.${process.pid}.tmp`;

/** The directory is nearly always there: make it only when a write says it is not. */
async function inDirectory(path: string, write: () => Promise<void>): Promise<void> {
  try { await write(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await write();
  }
}

async function drain(path: string, queue: Queue): Promise<void> {
  // Let the rest of this tick add to the same write.
  await Promise.resolve();
  while (queue.state || queue.append) {
    const { state, append } = queue;
    queue.state = undefined;
    queue.writing = state;
    if (!state) queue.append = "";
    try {
      if (state?.content) {
        const text = state.content(), tmp = temporary(path);
        await database?.settled();
        await inDirectory(path, () => writeFile(tmp, text, { mode: state.mode }));
        // Unless flushDiskSync has put it, or something newer, there meanwhile.
        if (queue.writing) await rename(tmp, path).catch(error => { if (queue.writing) throw error; });
        else await rm(tmp, { force: true });
      } else if (state) {
        await database?.settled();
        if (queue.writing) await rm(path, { force: true });
      } else {
        await queue.beforeAppend?.(Buffer.byteLength(append));
        await inDirectory(path, () => appendFile(path, append, { mode: queue.appendMode }));
      }
      queue.error = null;
      answer(state);
    } catch (error) {
      queue.error = error;
      queue.onError?.(error);
      answer(state, error);
    }
  }
  queue.writing = undefined;
  queue.running = null;
  if (!queue.error) queues.delete(path);
}

/** Tell who waits for this content. A second answer changes nothing. */
function answer(state: State | undefined, error?: unknown): void {
  for (const { stored, failed } of state?.waiting ?? []) error === undefined ? stored() : failed(error);
}

function run(path: string, queue: Queue): void {
  queue.running ??= drain(path, queue);
}

/** Replace a state file. `content` is called when the write starts, so a burst of changes is written once. */
export function writeFileSoon(path: string, content: () => string, options: { mode?: number; onError?: (error: unknown) => void } = {}): void {
  const queue = queueFor(path, options.onError);
  // Newer content includes what the replaced one had, for who waits for that.
  queue.state = { content, mode: options.mode, waiting: queue.state?.waiting ?? [] };
  run(path, queue);
}

/** Like writeFileSoon; resolves once this content, or newer, is in the file, and rejects when it could not be written. */
export function writeFileStored(path: string, content: () => string, options: { mode?: number } = {}): Promise<void> {
  writeFileSoon(path, content, options);
  return new Promise((stored, failed) => queues.get(path)!.state!.waiting.push({ stored, failed }));
}

export function removeFileSoon(path: string, onError?: (error: unknown) => void): void {
  const queue = queueFor(path, onError);
  queue.state = { content: null, waiting: queue.state?.waiting ?? [] };
  run(path, queue);
}

export function appendFileSoon(
  path: string,
  text: string,
  options: { mode?: number; beforeAppend?: (bytes: number) => Promise<void>; onError?: (error: unknown) => void } = {},
): void {
  const queue = queueFor(path, options.onError);
  queue.append += text;
  queue.appendMode = options.mode;
  queue.beforeAppend = options.beforeAppend;
  run(path, queue);
}

/**
 * Everything asked for so far, on this path or all, is in its file. Throws the path's last error.
 * A repeated command may have nothing left to change in memory after a failed
 * save. It can reissue its current snapshot here, only for a prior failure.
 */
export async function diskSettled(path?: string, retryFailed?: () => void): Promise<void> {
  if (path === undefined) {
    while ([...queues.values()].some(queue => queue.running)) await Promise.all([...queues.values()].map(queue => queue.running));
    return;
  }
  const queue = queues.get(path);
  if (!queue) return;
  if (!queue.running && queue.error) retryFailed?.();
  while (queue.running) await queue.running;
  if (queue.error) throw queue.error;
}

function flushQueue(path: string, queue: Queue, throwOnError = false): void {
  const state = queue.state ?? queue.writing, { append } = queue;
  const waiting = [...queue.writing?.waiting ?? [], ...queue.state?.waiting ?? []];
  queue.state = queue.writing = undefined;
  queue.append = "";
  try {
    // First, so that a write on its way can no longer put its older version in place.
    if (state) rmSync(temporary(path), { force: true });
    if (state?.content) {
      const tmp = `${temporary(path)}.now`;
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const text = state.content();
      database?.settle();
      writeFileSync(tmp, text, { mode: state.mode });
      renameSync(tmp, path);
    } else if (state) {
      database?.settle();
      rmSync(path, { force: true });
    }
    for (const { stored } of waiting) stored();
    if (append) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      appendFileSync(path, append, { mode: queue.appendMode });
    }
  } catch (error) {
    queue.error = error;
    queue.onError?.(error);
    for (const { failed } of waiting) failed(error);
    if (throwOnError) throw error;
  }
}

/**
 * Write what is still waiting, now, blocking on the disk: before reading a file
 * back in the process that writes it (and before clearing the state it is made from), and for an exit that cannot await
 * diskSettled (an append already on its way finishes or is lost with the process).
 */
export function flushDiskSync(path?: string, options?: { throwOnError?: boolean }): void {
  if (path === undefined) for (const [each, queue] of queues) flushQueue(each, queue, options?.throwOnError);
  else if (queues.has(path)) flushQueue(path, queues.get(path)!, options?.throwOnError);
}

process.on("exit", () => flushDiskSync());
