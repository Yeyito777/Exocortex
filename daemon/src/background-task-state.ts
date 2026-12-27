import type { ChildProcess } from "child_process";
import { createHash } from "crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, type Dirent } from "fs";
import { readdir, readFile } from "fs/promises";
import { dirname, join } from "path";
import { runtimeDir } from "@exocortex/shared/paths";
import type { BackgroundTaskCompletion } from "./tools/types";

const RECORD_VERSION = 1;

export interface PersistedBackgroundTaskCompletion {
  endedAt: number;
  exitCode: number | null;
  signal: string | null;
  byteTruncated: boolean;
  outputError?: string;
  failure?: string;
}

export interface PersistedBackgroundTask {
  version: typeof RECORD_VERSION;
  state: "running" | "completed";
  taskId: string;
  ownerConversationId: string;
  toolName: "bash" | "exec_command";
  title: string;
  startedAt: number;
  backgroundedAt: number;
  originDaemonPid: number;
  runnerPid: number;
  runnerStartTime?: string;
  pid: number;
  processStartTime?: string;
  outputPath: string;
  cwd: string;
  timeoutAt?: number;
  completion?: PersistedBackgroundTaskCompletion;
}

export interface BackgroundTaskRecoveryMetadata {
  toolName?: "bash" | "exec_command";
  recordPath: string;
  taskId: string;
  ownerConversationId: string;
  title: string;
  startedAt: number;
  backgroundedAt: number;
  originDaemonPid: number;
  outputPath: string;
  cwd: string;
  timeoutAt?: number;
}

export function backgroundTasksDir(): string {
  return join(runtimeDir(), "background-tasks");
}

function recordFileName(taskId: string): string {
  const readable = taskId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
  const digest = createHash("sha256").update(taskId).digest("hex").slice(0, 16);
  return `${readable}-${digest}.json`;
}

export function backgroundTaskRecordPath(taskId: string, directory = backgroundTasksDir()): string {
  return join(directory, recordFileName(taskId));
}

// A record can be visible before the runner acknowledges detaching. Leave
// it to that control channel until close, even if the launcher's PID differs
// from the runner's under systemd. A restart starts with an empty map.
const liveChannels = new Map<string, ChildProcess>();

export function trackBackgroundTaskChannel(recordPath: string, runner: ChildProcess): void {
  liveChannels.set(recordPath, runner);
  runner.once("close", () => {
    if (liveChannels.get(recordPath) === runner) liveChannels.delete(recordPath);
  });
}

export function hasBackgroundTaskChannel(recordPath: string): boolean {
  return liveChannels.has(recordPath);
}

export function backgroundTaskSuppressionPath(recordPath: string): string {
  return `${recordPath}.suppress`;
}

export function suppressBackgroundTaskNotification(recordPath: string, reason: "suppressed" | "foreground-timeout" | "foreground-abort" = "suppressed"): void {
  mkdirSync(dirname(recordPath), { recursive: true });
  writeFileSync(backgroundTaskSuppressionPath(recordPath), `${reason}\n`, { mode: 0o600 });
}

/** A cancellation before detach never became a background task, even for the task catalog. */
export function wasCancelledBeforeDetach(recordPath: string): boolean {
  if (!isBackgroundTaskNotificationSuppressed(recordPath)) return false;
  try {
    const marker = readFileSync(backgroundTaskSuppressionPath(recordPath), "utf8");
    return marker === "foreground-timeout\n" || marker === "foreground-abort\n";
  } catch { return false; }
}

export function restoreBackgroundTaskNotification(recordPath: string): void {
  try { rmSync(backgroundTaskSuppressionPath(recordPath), { force: true }); } catch { /* best effort */ }
}

export function isBackgroundTaskNotificationSuppressed(recordPath: string): boolean {
  return existsSync(backgroundTaskSuppressionPath(recordPath));
}

export function writeBackgroundTaskRecord(recordPath: string, record: PersistedBackgroundTask): void {
  mkdirSync(dirname(recordPath), { recursive: true });
  const temporaryPath = `${recordPath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporaryPath, recordPath);
}

function isRecord(value: unknown): value is PersistedBackgroundTask {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<PersistedBackgroundTask>;
  return record.version === RECORD_VERSION
    && (record.state === "running" || record.state === "completed")
    && typeof record.taskId === "string"
    && typeof record.ownerConversationId === "string"
    && (record.toolName === "bash" || record.toolName === "exec_command")
    && typeof record.title === "string"
    && typeof record.startedAt === "number"
    && typeof record.backgroundedAt === "number"
    && typeof record.originDaemonPid === "number"
    && typeof record.runnerPid === "number"
    && typeof record.pid === "number"
    && typeof record.outputPath === "string"
    && typeof record.cwd === "string";
}

function parseRecord(text: string): PersistedBackgroundTask | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch { return null; }
}

// Only a successful read can establish that a record is malformed (null).
// On I/O errors (undefined) recovery leaves it alone until the next poll.
export function readBackgroundTaskRecord(recordPath: string): PersistedBackgroundTask | null | undefined {
  try { return parseRecord(readFileSync(recordPath, "utf8")); } catch { return undefined; }
}

export async function readBackgroundTaskRecordAsync(recordPath: string): Promise<PersistedBackgroundTask | null | undefined> {
  try { return parseRecord(await readFile(recordPath, "utf8")); } catch { return undefined; }
}

function recordPathsAmong(directory: string, entries: Dirent[]): string[] {
  return entries.filter(entry => entry.isFile() && entry.name.endsWith(".json")).map(entry => join(directory, entry.name));
}

// A missing directory is empty. A failed listing tells us nothing about
// whether previously adopted tasks still exist.
function listingFailed(error: unknown): string[] | undefined {
  return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : undefined;
}

export function listBackgroundTaskRecordPaths(directory = backgroundTasksDir()): string[] | undefined {
  try { return recordPathsAmong(directory, readdirSync(directory, { withFileTypes: true })); }
  catch (error) { return listingFailed(error); }
}

export async function listBackgroundTaskRecordPathsAsync(directory: string): Promise<string[] | undefined> {
  try { return recordPathsAmong(directory, await readdir(directory, { withFileTypes: true })); }
  catch (error) { return listingFailed(error); }
}

export function removeBackgroundTaskRecord(recordPath: string): void {
  // A later recovery scan still needs the suppression if the record survives.
  try { rmSync(recordPath, { force: true }); } catch { return; }
  restoreBackgroundTaskNotification(recordPath);
}

/** Linux process start ticks make persisted PIDs safe to act on after a restart. */
export function readProcessStartTime(pid: number): string | undefined {
  if (process.platform !== "linux" || !Number.isSafeInteger(pid) || pid <= 0) return undefined;
  return linuxStartTime(pid) ?? undefined;
}

// null means the process disappeared. An unreadable stat file (undefined)
// gives recovery no evidence either way.
function linuxStartTime(pid: number): string | null | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const commandEnd = stat.lastIndexOf(")");
    if (commandEnd < 0) return undefined;
    // The first token after comm is field 3 (state); starttime is field 22.
    return stat.slice(commandEnd + 2).trim().split(/\s+/)[19];
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ESRCH" ? null : undefined;
  }
}

/** undefined means retry the identity check before acting on the record. */
export function processIdentityMatches(pid: number, expectedStartTime?: string): boolean | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (process.platform === "linux") {
    const actual = linuxStartTime(pid);
    if (actual === null) return false;
    // Detaching can also race an unreadable stat file. While that PID
    // exists, no recorded ticks means neither a match nor a proven exit.
    if (actual === undefined || !expectedStartTime) return undefined;
    return actual === expectedStartTime;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The runner publishes its exit before sending the final protocol frame.
 * The launcher may lose that frame. Match this invocation's capture as well
 * as its task id before trusting a sidecar instead. */
export function recordedBackgroundExit(recordPath: string, taskId: string, outputPath: string): PersistedBackgroundTaskCompletion | undefined {
  const record = readBackgroundTaskRecord(recordPath);
  return record?.state === "completed" && record.taskId === taskId && record.outputPath === outputPath
    ? record.completion : undefined;
}

export function backgroundTaskCompletion(record: PersistedBackgroundTask): BackgroundTaskCompletion | null {
  if (record.state !== "completed" || !record.completion) return null;
  const completion = record.completion;
  return {
    taskId: record.taskId,
    toolName: record.toolName,
    title: record.title,
    startedAt: record.startedAt,
    endedAt: completion.endedAt,
    exitCode: completion.exitCode,
    signal: completion.signal,
    ...(completion.outputError || completion.failure ? {} : { outputPath: record.outputPath }),
    ...(completion.outputError ? { outputError: completion.outputError } : {}),
    ...(completion.failure ? { failure: completion.failure } : {}),
  };
}
