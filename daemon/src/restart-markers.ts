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
  /** Older daemons read only convIds. Stopped turns are deliberately absent from that list. */
  turns?: Record<string, InterruptedTurn>;
}

interface InterruptedTurn {
  turnId?: string;
  /** The report can retire before the interrupted child's history is readable. */
  verifyTask?: { id: string; startedAt: number; cancelled?: true };
  /** Prevent the detached relay from independently reviving a stopped turn. */
  stopped?: true;
}

export type InterruptedTurns = Map<string, InterruptedTurn>;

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

function decodeTurns(file: Partial<InterruptedStreamsFile>): InterruptedTurns {
  if (!Array.isArray(file?.convIds)) throw new SyntaxError("Malformed interrupted streams file: missing convIds array");
  const turns: InterruptedTurns = new Map(normalizeConvIds(file.convIds).map(id => [id, {}]));
  for (const [id, entry] of Object.entries(file.turns ?? {})) {
    const turnId = typeof entry?.turnId === "string" && entry.turnId ? entry.turnId : undefined;
    if (turnId && entry.stopped === true) {
      turns.set(id, { turnId, stopped: true });
      continue;
    }
    const task = entry?.verifyTask;
    const turn = turns.get(id);
    if (turn && turnId) turn.turnId = turnId;
    if (typeof task?.id === "string" && task.id && Number.isFinite(task.startedAt)) {
      // A task-scoped cancellation is absent from the unconditional replay
      // list, including for older daemons. A later owner turn may still win.
      const verifyTask = { id: task.id, startedAt: task.startedAt };
      if (task.cancelled === true) turns.set(id, { turnId, verifyTask: { ...verifyTask, cancelled: true } });
      else if (turn) turn.verifyTask = verifyTask;
    }
  }
  return turns;
}

export function readInterruptedTurns(): InterruptedTurns {
  try {
    return decodeTurns(JSON.parse(readFileSync(interruptedStreamsPath(), "utf-8")));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw err;
  }
}

/** A malformed marker must not keep shutdown from recording the turns it can see. */
export function preparedTurns(): InterruptedTurns {
  try { return readInterruptedTurns(); }
  catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    clearInterruptedStreamIds();
    return new Map();
  }
}

export function replayIds(turns: InterruptedTurns): string[] {
  return [...turns].filter(([, turn]) => !turn.stopped && !turn.verifyTask?.cancelled).map(([id]) => id);
}

export function readInterruptedStreamIds(): string[] {
  return replayIds(readInterruptedTurns());
}

export function writeInterruptedStreamIds(convIds: Iterable<string>): string[] {
  return writeInterruptedTurns(new Map(normalizeConvIds(convIds).map(id => [id, {}])));
}

export function writeInterruptedTurns(turns: InterruptedTurns): string[] {
  const ids = replayIds(turns);
  const path = interruptedStreamsPath();
  if (turns.size === 0) {
    clearInterruptedStreamIds({ required: true });
    return ids;
  }

  mkdirSync(dirname(path), { recursive: true });
  const payload: InterruptedStreamsFile = {
    version: INTERRUPTED_STREAMS_FILE_VERSION,
    createdAt: Date.now(),
    reason: "restart",
    convIds: ids,
    turns: Object.fromEntries(turns),
  };
  const tmpPath = `${path}.${process.pid}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + "\n");
  renameSync(tmpPath, path);
  return ids;
}

export function clearInterruptedStreamIds(options?: { required?: boolean }): void {
  try { unlinkSync(interruptedStreamsPath()); }
  catch (err) {
    if (options?.required && (err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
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
export function writeLiveTurns(convIds: Iterable<string>, turnId?: (id: string) => string | undefined): void {
  const ids = normalizeConvIds(convIds);
  if (ids.length === 0) clearLiveTurns();
  else {
    // Capture now: a queued disk write can run after a successor has started.
    const turns = turnId && Object.fromEntries(ids.map(id => [id, { turnId: turnId(id) }]));
    writeFileSoon(liveTurnsPath(), () => JSON.stringify({ version: 1, pid: process.pid, convIds: ids, turns }) + "\n");
  }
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
  let live: InterruptedTurns = new Map();
  try {
    live = decodeTurns(JSON.parse(readFileSync(path, "utf-8")));
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    log("warn", `restart-recovery: cannot read live turns left by the previous daemon: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (live.size > 0) {
    let interrupted: InterruptedTurns = new Map();
    try {
      interrupted = readInterruptedTurns();
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      log("warn", `restart-recovery: replacing malformed interrupted streams file: ${err}`);
    }
    // The startup gate consumes prepared turns before new prompts can start.
    // A queued journal write can therefore be older than a synchronous Stop or
    // preparation for the same chat, even when it names a different turn.
    for (const [id, turn] of live) {
      if (!interrupted.has(id)) interrupted.set(id, turn);
    }
    writeInterruptedTurns(interrupted);
  }
  clearLiveTurns();
  return replayIds(live);
}

export function clearLiveTurns(): void {
  removeFileSoon(liveTurnsPath());
}
