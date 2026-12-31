import {
  backgroundTaskCompletion,
  backgroundTasksDir,
  hasBackgroundTaskChannel,
  isBackgroundTaskNotificationSuppressed,
  wasCancelledBeforeDetach,
  listBackgroundTaskRecordPaths,
  listBackgroundTaskRecordPathsAsync,
  processIdentityMatches,
  readBackgroundTaskRecord,
  readBackgroundTaskRecordAsync,
  removeBackgroundTaskRecord,
  writeBackgroundTaskRecord,
  type PersistedBackgroundTask,
} from "./background-task-state";
import {
  setBackgroundTaskActive,
  recordBackgroundTaskCompletion,
} from "./conversation-activity";
import * as convStore from "./conversations";
import { log } from "./log";
import { job } from "./freeze-monitor";
import { backgroundStopPending, killProcessGroup, trackRecoveredBackgroundProcess } from "./tools/bash";
import type { BackgroundTaskCompletion } from "./tools/types";

export interface BackgroundTaskRecoveryCallbacks {
  onConversationChanged(convId: string): void;
  onComplete(convId: string, completion: BackgroundTaskCompletion): void | Promise<boolean>;
}

export interface BackgroundTaskRecoveryOptions {
  directory?: string;
  daemonPid?: number;
  pollMs?: number;
  hasConversation?: (convId: string) => boolean;
  hasDeliveredCompletion?: (convId: string, taskId: string, taskStartedAt: number) => Promise<boolean>;
}

interface AdoptedTask {
  untrack(): void;
  recordPath: string;
  record: PersistedBackgroundTask;
}

const CURRENT_DAEMON_COMPLETION_GRACE_MS = 1_000;

/** Called only after the process identity check succeeds. */
function runnerVerified(record: PersistedBackgroundTask): boolean {
  if (process.platform === "linux") return true;
  // Only Linux records a start time to match.
  try {
    return job("start and wait for ps", () => Bun.spawnSync(["ps", "-p", String(record.runnerPid), "-o", "command="])).stdout.toString().includes("bash-runner");
  } catch {
    return false;
  }
}

/** Stop a recovered task's processes. Retry later on an inconclusive identity check. */
function stopTaskProcesses(record: PersistedBackgroundTask): boolean | undefined {
  // Only the runner can release the output pipes when a descendant
  // escapes the shell's process group. Ask it even while the shell lives.
  const runnerAlive = processIdentityMatches(record.runnerPid, record.runnerStartTime);
  if (runnerAlive && record.runnerPid !== process.pid && process.platform !== "win32" && runnerVerified(record)) {
    try { if (process.kill(record.runnerPid, "SIGTERM")) return true; } catch { /* try the command itself */ }
  }
  const commandAlive = processIdentityMatches(record.pid, record.processStartTime);
  if (commandAlive) return killProcessGroup(record.pid);
  return runnerAlive === undefined ? undefined : commandAlive;
}

/**
 * Rebuilds the daemon's ephemeral task catalog from independently-owned runners.
 * Completion delivery is explicitly enabled after interrupted streams have been
 * scheduled, so a task that finishes during downtime cannot race its parent replay.
 */
export class BackgroundTaskRecovery {
  private readonly directory: string;
  private readonly daemonPid: number;
  private readonly pollMs: number;
  private readonly hasConversation: (convId: string) => boolean;
  private readonly hasDeliveredCompletion: (convId: string, taskId: string, taskStartedAt: number) => Promise<boolean>;
  private readonly adopted = new Map<string, AdoptedTask>();
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Finished tasks whose conversations are being asked whether they know, in the order they were found. */
  private readonly delivering = new Set<string>();
  private deliveries = Promise.resolve();
  private deliveryEnabled = false;
  private scanning = false;
  private looking = false;

  constructor(
    private readonly callbacks: BackgroundTaskRecoveryCallbacks,
    options: BackgroundTaskRecoveryOptions = {},
  ) {
    this.directory = options.directory ?? backgroundTasksDir();
    this.daemonPid = options.daemonPid ?? process.pid;
    this.pollMs = options.pollMs ?? 250;
    this.hasConversation = options.hasConversation ?? ((convId) => convStore.hasConversation(convId));
    this.hasDeliveredCompletion = options.hasDeliveredCompletion ?? (async (convId, taskId, since) => {
      if (await convStore.askOffThread("hasMessageMetadata", convId, {
        "automation.kind": "background_task_completion", "automation.sourceId": taskId,
      }, { since })) return true;
      // getQueuedMessages also exposes arrivals before their write has committed.
      return convStore.listQueuedMessages().some(message => (
        message.convId === convId && message.automation?.kind === "background_task_completion"
        && message.automation.sourceId === taskId
      ));
    });
  }

  start(): number {
    this.scan();
    if (!this.timer) {
      this.timer = setInterval(() => void this.poll(), this.pollMs);
      this.timer.unref?.();
    }
    return this.adopted.size;
  }

  enableCompletionDelivery(): void {
    this.deliveryEnabled = true;
    this.scan();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.deliveryEnabled = false;
  }

  /** Look at the records without the main thread waiting for the disk, and scan only when one needs something done. */
  private async poll(): Promise<void> {
    if (this.looking) return;
    this.looking = true;
    try {
      const paths = await listBackgroundTaskRecordPathsAsync(this.directory);
      if (!paths) return;
      const records = await Promise.all(paths.map(readBackgroundTaskRecordAsync));
      const settled = paths.every((path, i) => records[i] === undefined || (records[i] && this.nothingToDo(path, records[i])))
        && [...this.adopted.keys()].every(path => paths.includes(path));
      if (this.timer && !settled) job("background task scan", () => this.scan());
    } finally {
      this.looking = false;
    }
  }

  private nothingToDo(recordPath: string, record: PersistedBackgroundTask): boolean {
    if (this.leftToRunner(recordPath, record) || this.delivering.has(recordPath)) return true;
    if (record.state === "completed") return (!this.deliveryEnabled || backgroundStopPending(recordPath)) && !this.adopted.has(recordPath);
    return this.adopted.has(recordPath) && this.hasConversation(record.ownerConversationId)
      && processIdentityMatches(record.runnerPid, record.runnerStartTime) !== false;
  }

  private leftToRunner(recordPath: string, record: PersistedBackgroundTask): boolean {
    if (record.originDaemonPid !== this.daemonPid) return false;
    // PID equality cannot tell us whether this daemon still owns a running
    // task after launcher loss or PID reuse. The live channel can.
    if (record.state === "running") return hasBackgroundTaskChannel(recordPath);
    return Date.now() - (record.completion?.endedAt ?? Date.now()) < CURRENT_DAEMON_COMPLETION_GRACE_MS;
  }

  scan(): void {
    if (this.scanning) return;
    this.scanning = true;
    try {
      const present = new Set<string>();
      const paths = listBackgroundTaskRecordPaths(this.directory);
      if (!paths) return;
      for (const recordPath of paths) {
        present.add(recordPath);
        let record = readBackgroundTaskRecord(recordPath);
        if (record === undefined) continue;
        if (record === null) {
          log("warn", `background-task-recovery: removing malformed task record ${recordPath}`);
          removeBackgroundTaskRecord(recordPath);
          continue;
        }

        if (this.leftToRunner(recordPath, record)) continue;

        if (!this.hasConversation(record.ownerConversationId)) {
          this.stopOrphan(recordPath, record);
          continue;
        }

        const cancelledBeforeDetach = record.toolName === "bash" && wasCancelledBeforeDetach(recordPath);
        if (record.state === "running") {
          const runnerAlive = processIdentityMatches(record.runnerPid, record.runnerStartTime);
          if (runnerAlive === undefined) continue;
          // Leave the marker in place until the runner can no longer replace
          // its record. The foreground call already requested a stop.
          if (cancelledBeforeDetach && runnerAlive) continue;
          const commandAlive = processIdentityMatches(record.pid, record.processStartTime);
          if (commandAlive === undefined && !runnerAlive) continue;
          // A runner outlives its shell while a job the shell left behind
          // holds the output, and records the completion itself after that.
          if (runnerAlive && (commandAlive || this.adopted.has(recordPath) || runnerVerified(record))) {
            this.adopt(recordPath, record, commandAlive === true);
            continue;
          }

          // The runner publishes its exit atomically before it dies. It may
          // have done so since we first read the running record.
          const latest = readBackgroundTaskRecord(recordPath);
          if (!latest) continue;
          if (latest.state === "completed") record = latest;
          else {
            if (commandAlive) killProcessGroup(record.pid);
            record = {
              ...record,
              state: "completed",
              completion: {
                endedAt: Date.now(),
                exitCode: null,
                signal: null,
                byteTruncated: false,
                failure: runnerAlive
                  ? "background command disappeared while its runner was still active"
                  : "background runner exited before recording command completion",
              },
            };
            try { writeBackgroundTaskRecord(recordPath, record); }
            catch (err) {
              log("warn", `background-task-recovery: could not persist failed task ${record.taskId}: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        }

        if (cancelledBeforeDetach) removeBackgroundTaskRecord(recordPath);
        else this.finish(recordPath, record);
      }

      // A live daemon may have consumed and removed a record through its direct
      // runner channel between scans. Clear any adopted projection left behind.
      for (const [recordPath, task] of this.adopted) {
        if (present.has(recordPath)) continue;
        this.clearAdopted(task);
      }
    } finally {
      this.scanning = false;
    }
  }

  private adopt(recordPath: string, record: PersistedBackgroundTask, commandAlive: boolean): void {
    const existing = this.adopted.get(recordPath);
    if (existing) {
      existing.record = record;
      return;
    }

    // A surviving runner can still be stopped, but an exited shell's PID
    // can already belong to another task. Don't take over its kill tracking.
    const tracking = trackRecoveredBackgroundProcess(commandAlive ? record.pid : undefined, record.ownerConversationId, record.taskId, recordPath);
    const stop = (suppressCompletionNotification: boolean): boolean => {
      const current = readBackgroundTaskRecord(recordPath) ?? record;
      if (current.state !== "running" || !stopTaskProcesses(current)) return false;
      if (suppressCompletionNotification) {
        try { tracking.suppress(); }
        catch (err) {
          log("warn", `background-task-recovery: could not suppress notification for ${current.taskId}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return true;
    };

    this.adopted.set(recordPath, { recordPath, record, untrack: tracking.untrack });
    if (setBackgroundTaskActive(record.ownerConversationId, record.taskId, true, {
      title: record.title,
      startedAt: record.startedAt,
      toolName: record.toolName,
      pid: record.pid,
      backgroundedAt: record.backgroundedAt,
      outputPath: record.outputPath,
      cwd: record.cwd,
      stop,
    })) {
      this.callbacks.onConversationChanged(record.ownerConversationId);
    }
    log("info", `background-task-recovery: adopted ${record.taskId} for ${record.ownerConversationId}`);
  }

  private finish(recordPath: string, record: PersistedBackgroundTask): void {
    if (this.delivering.has(recordPath)) return;
    const completion = backgroundTaskCompletion(record);
    if (completion) recordBackgroundTaskCompletion(record.ownerConversationId, completion, Date.now());
    const adopted = this.adopted.get(recordPath);
    if (adopted) this.clearAdopted(adopted);

    if (!this.deliveryEnabled || backgroundStopPending(recordPath)) return;

    // Codex exec sessions use polling, including after a daemon restart. Keep
    // catalog/waiter updates above, without converting recovery into a model wake.
    if (completion
        && completion.toolName !== "exec_command"
        && !isBackgroundTaskNotificationSuppressed(recordPath)) {
      this.delivering.add(recordPath);
      this.deliveries = this.deliveries.then(() => this.deliver(recordPath, record, completion))
        .catch(error => log("error", `background-task-recovery: delivering ${record.taskId} failed: ${error instanceof Error ? error.message : String(error)}`))
        .finally(() => { this.delivering.delete(recordPath); });
      return;
    }
    removeBackgroundTaskRecord(recordPath);
  }

  /** The record stays until its completion is queued, or known to have been: the next daemon does it otherwise. */
  private async deliver(recordPath: string, record: PersistedBackgroundTask, completion: BackgroundTaskCompletion): Promise<void> {
    const convId = record.ownerConversationId;
    const delivered = await this.hasDeliveredCompletion(convId, record.taskId, record.startedAt);
    if (!this.deliveryEnabled) return;
    if (!delivered && this.hasConversation(convId) && !isBackgroundTaskNotificationSuppressed(recordPath)) {
      if (await this.callbacks.onComplete(convId, completion) === false) return;
      log("info", `background-task-recovery: delivered completion for ${record.taskId} to ${convId}`);
    }
    removeBackgroundTaskRecord(recordPath);
  }

  private clearAdopted(task: AdoptedTask): void {
    this.adopted.delete(task.recordPath);
    task.untrack();
    if (setBackgroundTaskActive(task.record.ownerConversationId, task.record.taskId, false)) {
      this.callbacks.onConversationChanged(task.record.ownerConversationId);
    }
  }

  private stopOrphan(recordPath: string, record: PersistedBackgroundTask): void {
    const adopted = this.adopted.get(recordPath);
    if (adopted) this.clearAdopted(adopted);
    if (record.state === "running" && stopTaskProcesses(record) === undefined) return;
    removeBackgroundTaskRecord(recordPath);
    log("warn", `background-task-recovery: stopped task ${record.taskId} for missing conversation ${record.ownerConversationId}`);
  }
}
