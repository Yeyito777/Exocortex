/**
 * Restart-recovery marker files in the runtime directory.
 *
 * Kept free of daemon imports: the service wrapper's control process writes
 * these too, and loading the daemon's module graph there cost ~200ms of every
 * restart.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { runtimeDir } from "@exocortex/shared/paths";
import { flushDiskSync, removeFileSoon, writeFileSoon } from "./disk-queue";
import { log } from "./log";

/** Longest a restart waits for interrupted turns to settle before replaying from saved history. */
export const PREPARE_RESTART_MAX_SETTLE_MS = 30_000;

const INTERRUPTED_STREAMS_FILE_VERSION = 1;
const ACTIVE_GOAL_RESTART_FILE_VERSION = 1;

interface InterruptedStreamsFile {
  version: typeof INTERRUPTED_STREAMS_FILE_VERSION;
  createdAt: number;
  reason: "restart";
  convIds: string[];
}

interface ActiveGoalRestartFile {
  version: typeof ACTIVE_GOAL_RESTART_FILE_VERSION;
  createdAt: number;
  reason: "daemon-restart";
}

export function interruptedStreamsPath(): string {
  return join(runtimeDir(), "interrupted-streams.json");
}

export function activeGoalRestartPath(): string {
  return join(runtimeDir(), "active-goal-restart.json");
}

export function normalizeConvIds(convIds: Iterable<string>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of convIds) {
    if (typeof id !== "string") continue;
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function readInterruptedStreamIds(): string[] {
  const path = interruptedStreamsPath();
  if (!existsSync(path)) return [];

  const parsed = JSON.parse(readFileSync(path, "utf-8")) as Partial<InterruptedStreamsFile>;
  if (!Array.isArray(parsed?.convIds)) {
    throw new SyntaxError(`Malformed interrupted streams file at ${path}: missing convIds array`);
  }
  return normalizeConvIds(parsed.convIds);
}

export function writeInterruptedStreamIds(convIds: Iterable<string>): string[] {
  const ids = normalizeConvIds(convIds);
  const path = interruptedStreamsPath();

  if (ids.length === 0) {
    clearInterruptedStreamIds();
    return ids;
  }

  mkdirSync(dirname(path), { recursive: true });
  const payload: InterruptedStreamsFile = {
    version: INTERRUPTED_STREAMS_FILE_VERSION,
    createdAt: Date.now(),
    reason: "restart",
    convIds: ids,
  };
  const tmpPath = `${path}.${process.pid}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + "\n");
  renameSync(tmpPath, path);
  return ids;
}

export function clearInterruptedStreamIds(): void {
  try { unlinkSync(interruptedStreamsPath()); } catch { /* absent */ }
}

export function writeActiveGoalRestartMarker(): void {
  const path = activeGoalRestartPath();
  mkdirSync(dirname(path), { recursive: true });
  const payload: ActiveGoalRestartFile = {
    version: ACTIVE_GOAL_RESTART_FILE_VERSION,
    createdAt: Date.now(),
    reason: "daemon-restart",
  };
  const tmpPath = `${path}.${process.pid}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + "\n");
  renameSync(tmpPath, path);
}

export function clearActiveGoalRestartMarker(): void {
  try { unlinkSync(activeGoalRestartPath()); } catch { /* absent */ }
}

export function hasActiveGoalRestartMarker(): boolean {
  const path = activeGoalRestartPath();
  if (!existsSync(path)) return false;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as Partial<ActiveGoalRestartFile>;
    return parsed.version === ACTIVE_GOAL_RESTART_FILE_VERSION && parsed.reason === "daemon-restart";
  } catch (err) {
    log("warn", `restart-recovery: cannot read active-goal restart marker: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

export function consumeActiveGoalRestartMarker(): boolean {
  const path = activeGoalRestartPath();
  if (!existsSync(path)) return false;

  try {
    return hasActiveGoalRestartMarker();
  } finally {
    clearActiveGoalRestartMarker();
  }
}

// ── Stop requests ────────────────────────────────────────────────────

/** How long a stop request answers the signal that follows it. */
export const STOP_REQUEST_TTL_MS = 2 * 60_000;

export function stopRequestPath(): string {
  return join(runtimeDir(), "stop-requested.json");
}

/**
 * `exocortexd stop` writes this before signalling the daemon: the one shutdown
 * that resumes nothing. Any other exit (a direct `systemctl stop`, a reboot, a
 * stray kill) replays its interrupted conversations on the next start. A file,
 * not only the `prepare_shutdown` IPC, so a daemon too busy to answer the
 * socket still stops for real.
 */
export function writeStopRequest(now = Date.now()): void {
  const path = stopRequestPath();
  mkdirSync(dirname(path), { recursive: true });
  const tmpPath = `${path}.${process.pid}.tmp`;
  writeFileSync(tmpPath, JSON.stringify({ version: 1, createdAt: now }) + "\n");
  renameSync(tmpPath, path);
}

/** A stop request young enough to belong to the signal being handled. */
export function hasFreshStopRequest(now = Date.now()): boolean {
  try {
    const parsed = JSON.parse(readFileSync(stopRequestPath(), "utf-8")) as { createdAt?: unknown };
    return typeof parsed.createdAt === "number" && now - parsed.createdAt >= -5_000 && now - parsed.createdAt <= STOP_REQUEST_TTL_MS;
  } catch {
    return false;
  }
}

export function clearStopRequest(): void {
  try { unlinkSync(stopRequestPath()); } catch { /* absent */ }
}

// ── Live turns (uncatchable exits) ───────────────────────────────────

export function liveTurnsPath(): string {
  return join(runtimeDir(), "live-turns.json");
}

/**
 * The replayable turns running right now, rewritten whenever that set changes.
 * Every clean shutdown removes it (a restart has written interrupted-streams
 * by then; a stop wants nothing replayed), so finding it at startup means the
 * previous daemon died without running its shutdown: SIGKILL, OOM, power loss.
 */
export function writeLiveTurns(convIds: Iterable<string>): void {
  const ids = normalizeConvIds(convIds);
  if (ids.length === 0) clearLiveTurns();
  else writeFileSoon(liveTurnsPath(), () => JSON.stringify({ version: 1, pid: process.pid, convIds: ids }) + "\n");
}

/**
 * Move crash-interrupted turns to the normal recovery file before reusing
 * the live journal. Boot can itself be interrupted before it starts replay,
 * and the restart requester's exclusion must apply to these turns too.
 * The returned IDs are for startup diagnostics only.
 */
export function takeLiveTurnsLeftByUncleanExit(): string[] {
  const path = liveTurnsPath();
  flushDiskSync(path);
  if (!existsSync(path)) return [];
  let ids: string[] = [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as { convIds?: unknown };
    if (Array.isArray(parsed.convIds)) ids = normalizeConvIds(parsed.convIds as string[]);
  } catch (err) {
    log("warn", `restart-recovery: cannot read live turns left by the previous daemon: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (ids.length > 0) {
    let interrupted: string[] = [];
    try {
      interrupted = readInterruptedStreamIds();
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      log("warn", `restart-recovery: replacing malformed interrupted streams file: ${err}`);
    }
    writeInterruptedStreamIds([...interrupted, ...ids]);
  }
  clearLiveTurns();
  return ids;
}

export function clearLiveTurns(): void {
  removeFileSoon(liveTurnsPath());
}
