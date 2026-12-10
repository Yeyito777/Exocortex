import { existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { instanceIdentity } from "@exocortex/shared/paths";
import { log } from "./log";

export function buildDaemonSpawnSpec(command: string): { cmd: string; args: string[] } | null {
  const trimmed = command.trim();
  if (!trimmed) return null;
  // Replace the shell with the configured daemon instead of leaving an extra
  // `bash -lc` process at the root of the supervised process group. Tracking a
  // wrapper lets the wrapper exit while a grandchild keeps running, at which
  // point the supervisor repeatedly starts replacements that collide with the
  // orphaned service's own PID/socket files.
  return { cmd: "bash", args: ["-lc", `exec ${trimmed}`] };
}

export function getDaemonStatePaths(toolDir: string): { configDir: string; logPath: string; pidPath: string } {
  const configDir = join(toolDir, "config");
  return {
    configDir,
    logPath: join(configDir, "service.log"),
    pidPath: join(configDir, "service.pid"),
  };
}

export const DAEMON_LOG_LIMIT_BYTES = 20 * 1024 * 1024;

/**
 * Keep a supervised daemon's service.log bounded: once it has grown past the
 * limit, move it to service.log.1 (replacing the previous one) before the next
 * spawn opens a fresh file. A daemon that crash-loops or logs every reconnect
 * would otherwise grow it forever.
 */
export function rotateDaemonLog(logPath: string, limit = DAEMON_LOG_LIMIT_BYTES): boolean {
  try {
    if (statSync(logPath).size <= limit) return false;
    renameSync(logPath, `${logPath}.1`);
    return true;
  } catch {
    return false; // missing log, or best-effort
  }
}

/**
 * Remove the tool's pid file. With `pid`, only when it still records that pid:
 * the file may meanwhile name a copy another start (or another instance) owns.
 */
export function clearDaemonPidFile(toolDir: string, pid?: number): void {
  const { pidPath } = getDaemonStatePaths(toolDir);
  if (pid !== undefined && readDaemonPidFile(toolDir)?.pid !== pid) return;
  try {
    unlinkSync(pidPath);
  } catch {
    // already gone / best-effort cleanup
  }
}

/**
 * The exocortexd that started a supervised daemon. `instance` names the
 * daemon instance across its restarts (its runtime dir, unique per config dir
 * and worktree); `pid` is that run's process.
 */
export interface DaemonOwner {
  instance: string;
  pid: number;
}

export function currentDaemonOwner(): DaemonOwner {
  return { instance: instanceIdentity(), pid: process.pid };
}

export interface DaemonPidRecord {
  pid: number;
  /** Null for files written before owners were recorded. */
  owner: DaemonOwner | null;
}

/** service.pid: the daemon's pid on the first line, its owner as JSON on the second. */
export function readDaemonPidFile(toolDir: string): DaemonPidRecord | null {
  const { pidPath } = getDaemonStatePaths(toolDir);
  let lines: string[];
  try {
    lines = readFileSync(pidPath, "utf-8").split("\n");
  } catch {
    return null;
  }
  const pid = Number.parseInt(lines[0]?.trim() ?? "", 10);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  let owner: DaemonOwner | null = null;
  try {
    const parsed = JSON.parse(lines[1] ?? "") as { owner?: Partial<DaemonOwner> };
    if (typeof parsed.owner?.instance === "string" && Number.isInteger(parsed.owner.pid)) {
      owner = { instance: parsed.owner.instance, pid: parsed.owner.pid as number };
    }
  } catch {
    // legacy pid-only file
  }
  return { pid, owner };
}

function resolveExistingPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function writeDaemonPidFile(toolDir: string, pid: number, owner: DaemonOwner = currentDaemonOwner()): void {
  const { configDir, pidPath } = getDaemonStatePaths(toolDir);
  mkdirSync(configDir, { recursive: true });
  writeFileSync(pidPath, `${pid}\n${JSON.stringify({ owner })}\n`);
}

/** What the reaper may learn about a process; /proc on Linux, null where unknown. */
export interface ProcessProbe {
  alive(pid: number): boolean;
  parentPid(pid: number): number | null;
  commandLine(pid: number): string[] | null;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export const procProbe: ProcessProbe = {
  alive: processAlive,
  parentPid(pid) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf-8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
      const ppid = Number.parseInt(fields[1] ?? "", 10); // state, ppid
      return Number.isInteger(ppid) ? ppid : null;
    } catch {
      return null;
    }
  },
  commandLine(pid) {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "utf-8").split("\0").filter(Boolean);
    } catch {
      return null;
    }
  },
};

/** An exocortexd: labelled `exocortexd-…` (scripts/setup/run-daemon.sh) or running daemon/src/main.ts. */
export function looksLikeExocortexd(args: string[]): boolean {
  return Boolean(args[0]?.startsWith("exocortexd")) || args.some((arg) => /(^|\/)daemon\/src\/main\.ts$/.test(arg));
}

/**
 * The live exocortexd of ANOTHER instance that owns the daemon recorded in a
 * pid file, or null when it is ours, an orphan or gone. Supervised daemons are
 * direct children of their exocortexd, so where the parent is known (Linux) it
 * decides: a live exocortexd parent other than this process owns it. Elsewhere
 * the recorded owner decides. A previous run of this same instance never owns
 * it: after a crash or restart its stale children are still reaped.
 */
export function findForeignDaemonOwner(
  record: DaemonPidRecord,
  self: DaemonOwner,
  probe: ProcessProbe = procProbe,
): DaemonOwner | null {
  if (!probe.alive(record.pid)) return null;
  if (record.owner?.instance === self.instance) return null;

  const ppid = probe.parentPid(record.pid);
  if (ppid !== null) {
    if (ppid === self.pid || ppid <= 1) return null;
    const args = probe.commandLine(ppid);
    if (!args || !looksLikeExocortexd(args)) return null;
    return record.owner?.pid === ppid ? record.owner : { instance: "(unrecorded)", pid: ppid };
  }

  if (!record.owner || record.owner.pid === self.pid) return null;
  return probe.alive(record.owner.pid) ? record.owner : null;
}

export function isLikelyManagedDaemonPid(pid: number, toolDir: string): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === "win32") return false;

  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }

  try {
    const cwd = resolveExistingPath(readlinkSync(`/proc/${pid}/cwd`));
    if (cwd !== resolveExistingPath(toolDir)) return false;

    const stat = readFileSync(`/proc/${pid}/stat`, "utf-8");
    const closeParen = stat.lastIndexOf(")");
    if (closeParen === -1) return false;
    const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
    const pgid = Number.parseInt(fields[2] ?? "", 10); // state, ppid, pgrp
    return Number.isInteger(pgid) && pgid === pid;
  } catch {
    return false;
  }
}

interface KillProcessGroupTimings {
  pollMs?: number;
  forceKillMs?: number;
  bailMs?: number;
}

function processGroupExists(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    // EPERM still means the process group exists; ESRCH means it is gone.
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export function killProcessGroup(pid: number, label: string, timings: KillProcessGroupTimings = {}): Promise<void> {
  return new Promise<void>((resolve) => {
    const pollMs = timings.pollMs ?? 100;
    const forceKillMs = timings.forceKillMs ?? 5_000;
    const bailMs = timings.bailMs ?? 7_000;
    let settled = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let forceKillTimer: ReturnType<typeof setTimeout> | null = null;
    let bailTimer: ReturnType<typeof setTimeout> | null = null;

    const settle = () => {
      if (settled) return;
      settled = true;
      if (pollTimer) clearInterval(pollTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (bailTimer) clearTimeout(bailTimer);
      resolve();
    };

    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      settle();
      return;
    }

    pollTimer = setInterval(() => {
      if (!processGroupExists(pid)) settle();
    }, pollMs);
    pollTimer.unref?.();

    forceKillTimer = setTimeout(() => {
      log("warn", `external-tools: force-killing ${label} (pgid ${pid})`);
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // already dead
      }
    }, forceKillMs);
    forceKillTimer.unref?.();

    bailTimer = setTimeout(() => {
      log("warn", `external-tools: giving up waiting for ${label} (pid ${pid})`);
      settle();
    }, bailMs);
    bailTimer.unref?.();
  });
}

export type StaleDaemonOutcome =
  | { kind: "none" }
  | { kind: "reaped"; pid: number }
  | { kind: "foreign"; pid: number; owner: DaemonOwner };

/**
 * Before starting a tool's daemon: reap a stale copy left by a previous run of
 * this instance, but never one another live exocortexd instance supervises
 * (its pid file shares the tool dir); that one is reported as foreign and left
 * alone, pid file included.
 */
export async function reapStaleManagedDaemonPid(
  toolDir: string,
  toolName: string,
  self: DaemonOwner = currentDaemonOwner(),
  probe: ProcessProbe = procProbe,
): Promise<StaleDaemonOutcome> {
  const { pidPath } = getDaemonStatePaths(toolDir);
  if (!existsSync(pidPath)) return { kind: "none" };

  const record = readDaemonPidFile(toolDir);
  if (!record) {
    clearDaemonPidFile(toolDir); // unreadable/corrupt
    return { kind: "none" };
  }

  const owner = findForeignDaemonOwner(record, self, probe);
  if (owner) return { kind: "foreign", pid: record.pid, owner };

  if (!isLikelyManagedDaemonPid(record.pid, toolDir)) {
    clearDaemonPidFile(toolDir, record.pid);
    return { kind: "none" };
  }

  log("warn", `external-tools: reaping stale daemon '${toolName}' from previous exocortexd run (pgid ${record.pid})`);
  await killProcessGroup(record.pid, `stale daemon '${toolName}'`);
  clearDaemonPidFile(toolDir, record.pid);
  return { kind: "reaped", pid: record.pid };
}
