import { spawn } from "child_process";
import { randomBytes } from "crypto";
import { existsSync, mkdirSync, readFileSync } from "fs";
import { readdir, rm, stat } from "fs/promises";
import { basename, join } from "path";
import { runtimeDir } from "@exocortex/shared/paths";
import { job } from "../freeze-monitor";
import { backgroundTasksDir, listBackgroundTaskRecordPathsAsync, readBackgroundTaskRecordAsync } from "../background-task-state";

// spawn() runs synchronously. Launching dozens of commands in one burst
// can block every IPC client for hundreds of milliseconds. Give sockets a
// turn between small groups, keeping launch order across both shell tools.
const STARTS_PER_TICK = 4;
let available = STARTS_PER_TICK;
const waiting: Array<() => void> = [];

function nextStarts(): void {
  const batch = waiting.splice(0, STARTS_PER_TICK);
  available = STARTS_PER_TICK - batch.length;
  if (batch.length) setImmediate(nextStarts);
  for (const start of batch) start();
}

/** No await in the usual case. Recheck cancellation and session limits after waiting. */
export function waitForShellStart(): Promise<void> | undefined {
  if (!available) return new Promise(resolve => waiting.push(resolve));
  if (available === STARTS_PER_TICK) setImmediate(nextStarts);
  available--;
}

/** Shared launch policy for both shell tool surfaces. Detached work must not
 * remain in the main daemon's systemd control group on Linux.
 *
 * Environment contract for every caller (legacy Bash and Codex exec alike):
 * pass the daemon's configured environment plus invocation overrides BOTH here
 * and in the runner's `start.env` protocol field. Under systemd, options.env is
 * the environment of the systemd-run client, NOT the launched service. Omitting
 * start.env silently loses external-tool PATH entries, Git/auth configuration,
 * and Exocortex routing variables even if direct-spawn tests pass.
 * Send that environment only through the private stdin protocol, not command
 * arguments or logs: it can contain credentials.
 */
export function spawnShellRunner(options: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  executionId: string;
  runnerPathOverride?: string | null;
}) {
  const windows = process.platform === "win32";
  const compiledWindows = windows && !/^bun(?:\.exe)?$/i.test(basename(process.execPath));
  const args = compiledWindows && !options.runnerPathOverride
    ? ["__exocortex_bash_runner"]
    : [options.runnerPathOverride ?? join(import.meta.dir, "bash-runner.ts")];
  const transient = process.platform === "linux" && Boolean(process.env.INVOCATION_ID)
    && process.env.EXOCORTEX_DISABLE_TRANSIENT_BASH_UNITS !== "1" && !options.runnerPathOverride;
  const unit = `exocortex-bash-${process.pid}-${options.executionId}`;
  const child = job("start command", () => spawn(transient ? "systemd-run" : process.execPath, transient ? [
    "--user", "--quiet", "--collect", "--pipe", `--unit=${unit}`,
    process.execPath, ...args,
  ] : args, {
    cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: windows,
  }));
  // A failed launcher can leave another process holding the protocol pipes.
  // Give buffered events (especially the command PID) time to drain, but
  // don't wait indefinitely for EOF before the tool can handle "close".
  child.once("exit", (code, signal) => {
    if (code === 0 && !signal) return;
    const drain = setTimeout(() => {
      child.stdout.destroy();
      child.stderr.destroy();
    }, 250);
    drain.unref();
    child.once("close", () => clearTimeout(drain));
  });
  const convId = options.env.EXOCORTEX_PARENT_CONV_ID;
  if (convId) {
    const owner = transient ? { convId, unit: `${unit}.service` } : { convId, pid: child.pid };
    shellRunners.add(owner);
    child.once("close", () => shellRunners.delete(owner));
    child.once("error", () => shellRunners.delete(owner));
  }
  return child;
}

let daemonUnit: string | null | undefined;

/** This daemon's own systemd unit; null when it is not one. */
function ownSystemdUnit(): string | null {
  if (daemonUnit === undefined) {
    daemonUnit = null;
    if (process.platform === "linux" && process.env.INVOCATION_ID && process.env.EXOCORTEX_TEST !== "1"
        && process.env.EXOCORTEX_DISABLE_TRANSIENT_BASH_UNITS !== "1") {
      try { daemonUnit = /\/([^/]+\.service)$/m.exec(readFileSync("/proc/self/cgroup", "utf8"))?.[1] ?? null; } catch { /* no cgroup v2 */ }
    }
  }
  return daemonUnit;
}

/**
 * The command that runs `argv` outside the daemon's control group: a provider's
 * agent server (Codex, Antigravity) runs its models' commands as its own
 * children, and a compile must not share the daemon's CPU weight or its memory
 * limits. systemd-run --scope execs it, so pid, pipes and signals are the same;
 * BindsTo ends it and everything it started with the daemon, as before.
 */
export function outsideDaemonUnit(name: string, argv: string[], unit = ownSystemdUnit()): string[] {
  if (!unit) return argv;
  return ["systemd-run", "--user", "--scope", "--quiet", "--collect", `--unit=exocortex-${name}-${randomBytes(4).toString("hex")}`,
    `--property=BindsTo=${unit}`, `--property=After=${unit}`, "--", ...argv];
}

/** A running shell command's conversation: by its systemd unit, or by the runner's pid (its commands descend from it). */
export interface ShellRunnerOwner {
  convId: string;
  unit?: string;
  pid?: number;
}

const shellRunners = new Set<ShellRunnerOwner>();

/** The shell commands running for conversations, for the resources breakdown. */
export function shellRunnerOwners(): readonly ShellRunnerOwner[] {
  return [...shellRunners];
}

/** Retention for old captures no background task owns. */
const TOOL_OUTPUT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
let toolOutputSwept = false;

export async function sweepToolOutput(dir: string, tasksDir = backgroundTasksDir()): Promise<void> {
  const cutoff = Date.now() - TOOL_OUTPUT_MAX_AGE_MS;
  let retained: Set<string> | undefined;
  for (const name of await readdir(dir).catch(() => [])) {
    const path = join(dir, name);
    try {
      if ((await stat(path)).mtimeMs >= cutoff) continue;
      // A quiet runner can outlive the daemon. Unlinking its capture
      // loses even future writes through the runner's open descriptor.
      if (!retained) {
        const paths = await listBackgroundTaskRecordPathsAsync(tasksDir);
        if (!paths) return;
        const records = await Promise.all(paths.map(readBackgroundTaskRecordAsync));
        if (records.some(record => record === undefined)) return;
        retained = new Set(records.flatMap(record => record ? [record.outputPath] : []));
        if ((await stat(path)).mtimeMs >= cutoff) continue;
      }
      if (!retained.has(path)) await rm(path, { force: true });
    } catch { /* raced */ }
  }
}

/**
 * Where shell tools capture command output: on disk under the runtime
 * directory, not /tmp, which is RAM-backed (tmpfs) on Linux. Files untouched
 * for a week and no longer needed by recovery are removed on first use.
 */
export function toolOutputPath(prefix: string, id: string): string {
  const dir = join(runtimeDir(), "tool-output");
  // mkdir waits for the disk even when the directory is there; looking does not.
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!toolOutputSwept) {
    toolOutputSwept = true;
    void sweepToolOutput(dir);
  }
  return join(dir, `${prefix}-${process.pid}-${id}.tmp`);
}
