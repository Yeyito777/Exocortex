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
import { log } from "./log";

export type { CommandResult } from "./command-run";

const pending = new Map<number, { resolve(result: CommandResult): void; reject(error: Error): void }>();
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
    const { stdout, stderr, ...rest } = data.result;
    request.resolve({ ...rest, stdout: asBuffer(stdout), stderr: asBuffer(stderr) });
  };
  created.onerror = event => {
    if (worker !== created) return;
    log("error", `commands: the worker failed: ${event.message}`);
    lose(event.message);
  };
  return created;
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
    done = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    to.postMessage({ id, run: spec } satisfies CommandRequest);
    kill = () => { if (worker === to) to.postMessage({ id, kill: true } satisfies CommandRequest); };
  } else {
    ({ kill, done } = job(`start ${basename(argv[0]!)}`, () => startCommand(spec)));
  }
  if (signal?.aborted) kill();
  signal?.addEventListener("abort", kill, { once: true });
  try { return await done; } finally { signal?.removeEventListener("abort", kill); }
}
