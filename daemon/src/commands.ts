/**
 * Commands whose output is only collected. Starting a process stops the thread
 * that starts it until the program is loaded from disk (Bun uses vfork; seconds
 * were seen), so the daemon does it in a worker. Without startCommandWorker()
 * (command line, tests) they start in the calling thread.
 *
 * Not for programs the daemon talks to while they run, or whose output may be
 * too big to hold: those keep their own Bun.spawn, named with job("start …").
 * If the worker itself fails, its commands go on but are reported as failed.
 */

import { existsSync } from "node:fs";
import { basename } from "node:path";
import { job } from "./freeze-monitor";
import { startCommand, type CommandResult, type CommandSpec } from "./command-run";
import type { CommandReply, CommandRequest } from "./command-worker";
import { createLinuxReader, type CgroupSelection, type ProcessReading } from "./linux-processes";
import { log } from "./log";

export type { CommandResult } from "./command-run";

type Answer = Exclude<CommandReply, { error: unknown }>;
const pending = new Map<number, { resolve(answer: Answer): void; reject(error: Error): void }>();
let nextId = 0;
let enabled = false;
let worker: Worker | null = null;

export function startCommandWorker(): void {
  enabled = true;
  worker ??= createWorker();
}

export function stopCommandWorker(): void {
  enabled = false;
  lose("the daemon is stopping");
}

function lose(reason: string): void {
  worker?.terminate();
  worker = null;
  for (const request of pending.values()) request.reject(new Error(`Command result lost: ${reason}`));
  pending.clear();
}

function createWorker(): Worker {
  const source = new URL("./command-worker.ts", import.meta.url);
  // Bun embeds explicit worker entrypoints as .js; source installs use .ts.
  const created = new Worker((existsSync(source) ? source : new URL("./command-worker.js", import.meta.url)).href, { type: "module" });
  (created as Worker & { unref?: () => void }).unref?.();
  created.onmessage = ({ data }: MessageEvent<CommandReply>) => {
    const request = pending.get(data.id);
    pending.delete(data.id);
    if (!request) return;
    if ("error" in data) return request.reject(Object.assign(new Error(data.error.message), { code: data.error.code }));
    request.resolve(data);
  };
  created.onerror = event => {
    if (worker !== created) return;
    log("error", `commands: the worker failed: ${event.message}`);
    lose(event.message);
  };
  return created;
}

function ask(worker: Worker, request: Exclude<CommandRequest, { kill: true }>): Promise<Answer> {
  const answer = new Promise<Answer>((resolve, reject) => pending.set(request.id, { resolve, reject }));
  worker.postMessage(request);
  return answer;
}

/** Have the worker bring a table into the file cache (table-read-ahead.ts). Only ever a help: resolves whatever happens. */
export async function readTableAhead(path: string, table: string, column: string): Promise<void> {
  if (!enabled) return;
  try { await ask(worker ??= createWorker(), { id: ++nextId, readAhead: { path, table, column } }); }
  catch (error) { log("debug", `reading ${table} ahead failed: ${error instanceof Error ? error.message : error}`); }
}

let processes: ReturnType<typeof createLinuxReader> | null = null;

/** Every process of this machine and the selected cgroup CPU counters (linux-processes.ts). */
export async function readLinuxProcesses(cgroups: CgroupSelection): Promise<ProcessReading> {
  if (!enabled) return (processes ??= createLinuxReader()).read(cgroups);
  const answer = await ask(worker ??= createWorker(), { id: ++nextId, readProcesses: cgroups });
  return (answer as Extract<Answer, { processes: unknown }>).processes;
}

const asBuffer = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/**
 * Run a command to its end. Rejects when it cannot be started; an abort kills
 * it, and the result is then that of a killed command. `env` defaults to this
 * process's.
 */
export async function runCommand(argv: string[], options: Omit<CommandSpec, "argv" | "env"> & { env?: CommandSpec["env"]; signal?: AbortSignal } = {}): Promise<CommandResult> {
  const { signal, ...rest } = options;
  const spec: CommandSpec = { ...rest, argv, env: { ...(options.env ?? process.env) } };
  let kill: () => void;
  let done: Promise<CommandResult>;
  if (enabled) {
    const to = worker ??= createWorker();
    const id = ++nextId;
    done = ask(to, { id, run: spec }).then(answer => {
      const { stdout, stderr, ...rest } = (answer as Extract<Answer, { result: unknown }>).result;
      return { ...rest, stdout: asBuffer(stdout), stderr: asBuffer(stderr) };
    });
    kill = () => { if (worker === to) to.postMessage({ id, kill: true } satisfies CommandRequest); };
  } else {
    ({ kill, done } = job(`start ${basename(argv[0]!)}`, () => startCommand(spec)));
  }
  if (signal?.aborted) kill();
  signal?.addEventListener("abort", kill, { once: true });
  try { return await done; } finally { signal?.removeEventListener("abort", kill); }
}
