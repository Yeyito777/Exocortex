/**
 * Ephemeral work spawned by a conversation.
 *
 * Subagents are keyed by their child conversation id. Background tasks are
 * keyed by a tool-owned stable id. The richer background records in this
 * module are the daemon's canonical catalog for task inspection and control;
 * conversation summaries receive only the compact UI projection.
 *
 * Activity is normally ephemeral. Restart recovery reconstructs
 * notification-linked subagents and officially detached Bash tasks from their
 * durable lifecycle sidecars before replaying interrupted conversations.
 */

import type { ActiveTaskInfo, ConversationTaskSummary } from "@exocortex/shared/messages";
import type { BackgroundTaskCompletion } from "./tools/types";
import { log } from "./log";

export interface CompletedConversationTask extends ConversationTaskSummary {
  ownerConversationId: string;
  status: "completed";
  endedAt: number;
  exitCode?: number | null;
  signal?: string | null;
  outputPath?: string;
  failure?: string;
}

const COMPLETED_TASK_LIMIT = 1000;
const COMPLETED_TASK_TTL_MS = 60 * 60 * 1000;
const completedTasks = new Map<string, { task: CompletedConversationTask; observedAt: number }>();

function rememberCompletedTask(task: CompletedConversationTask, observedAt = task.endedAt): void {
  completedTasks.delete(task.id);
  completedTasks.set(task.id, { task, observedAt });
  const cutoff = Date.now() - COMPLETED_TASK_TTL_MS;
  for (const [id, record] of completedTasks) {
    if (record.observedAt < cutoff || completedTasks.size > COMPLETED_TASK_LIMIT) {
      completedTasks.delete(id);
    }
  }
}

/** Completion metadata is retained even when parent notifications are suppressed. */
export function recordBackgroundTaskCompletion(ownerConversationId: string, completion: BackgroundTaskCompletion, recoveredAt?: number): void {
  // A runner may have finished hours before boot. Retain its evidence from
  // first recovery without moving the end time used for wait deadlines.
  const previous = completedTasks.get(completion.taskId);
  rememberCompletedTask({
    id: completion.taskId, kind: "background", title: completion.title,
    startedAt: completion.startedAt, endedAt: completion.endedAt,
    ownerConversationId, status: "completed", exitCode: completion.exitCode,
    signal: completion.signal,
    ...(completion.outputPath ? { outputPath: completion.outputPath } : {}),
    ...(completion.failure || completion.outputError ? { failure: completion.failure ?? completion.outputError } : {}),
  }, previous?.observedAt ?? recoveredAt);
  // A runner discovered already finished after startup has no Tasks row
  // to remove. Send the same event once, even for a polling-only exec.
  if (recoveredAt !== undefined && !previous && !backgroundTasksByConversation.get(ownerConversationId)?.has(completion.taskId)) {
    notifyBackgroundTaskEnded(ownerConversationId, completion.taskId);
  }
}

export function getCompletedConversationTask(taskId: string): CompletedConversationTask | undefined {
  const record = completedTasks.get(taskId);
  if (record && record.observedAt < Date.now() - COMPLETED_TASK_TTL_MS) {
    completedTasks.delete(taskId);
    return undefined;
  }
  return record ? { ...record.task } : undefined;
}

/** Completions already in the catalog when Chrono starts listening, in finish order. */
export function recentBackgroundTaskCompletions(): CompletedConversationTask[] {
  const cutoff = Date.now() - COMPLETED_TASK_TTL_MS;
  return [...completedTasks.values()]
    .filter(({ task, observedAt }) => task.kind === "background" && observedAt >= cutoff)
    .map(({ task }) => ({ ...task }))
    .sort((a, b) => a.endedAt - b.endedAt);
}

export interface ConversationActivityCounts {
  subagentCount: number;
  backgroundTaskCount: number;
}

type TaskDetails = Pick<ConversationTaskSummary, "title" | "startedAt" | "dueAt" | "chronoMode" | "chronoToolCallId" | "chronoRunning">;
type BackgroundTaskStop = (suppressCompletionNotification: boolean) => boolean;

export interface BackgroundTaskRuntimeDetails extends TaskDetails {
  toolName: string;
  /** Absent for tasks a provider runs inside its own process. */
  pid?: number;
  backgroundedAt: number;
  outputPath?: string;
  cwd?: string;
  stop?: BackgroundTaskStop;
}

interface InternalTaskRecord extends ConversationTaskSummary {
  status: "running" | "stopping";
  toolName?: string;
  pid?: number;
  backgroundedAt?: number;
  outputPath?: string;
  cwd?: string;
  stop?: BackgroundTaskStop;
}

export type ActiveConversationTask = ActiveTaskInfo;

type TaskMap = Map<string, InternalTaskRecord>;

const subagentsByParent = new Map<string, TaskMap>();
/** Last parent that spawned each child during this daemon session. */
const subagentParentByChild = new Map<string, string>();
const backgroundTasksByConversation = new Map<string, TaskMap>();
const chronoTasksByConversation = new Map<string, TaskMap>();
const taskCompletionWaiters = new Map<string, Set<() => void>>();

export type ConversationTaskEndedListener = (ownerConversationId: string, taskId: string, kind: ConversationTaskSummary["kind"]) => void;
const taskEndedListeners = new Set<ConversationTaskEndedListener>();

/** Any task (background, subagent, chrono) leaving its owner's Tasks. */
export function onConversationTaskEnded(listener: ConversationTaskEndedListener): () => void {
  taskEndedListeners.add(listener);
  return () => { taskEndedListeners.delete(listener); };
}

export type BackgroundTaskEndedListener = (ownerConversationId: string, task: CompletedConversationTask) => void;
const backgroundTaskEndedListeners = new Set<BackgroundTaskEndedListener>();

/** Hear every background task leave the catalog, e.g. to end its owner's sleep. Returns an unsubscribe. */
export function onBackgroundTaskEnded(listener: BackgroundTaskEndedListener): () => void {
  backgroundTaskEndedListeners.add(listener);
  return () => backgroundTaskEndedListeners.delete(listener);
}

function recordsEqual(a: InternalTaskRecord, b: InternalTaskRecord): boolean {
  return a.id === b.id
    && a.kind === b.kind
    && a.title === b.title
    && a.startedAt === b.startedAt
    && a.dueAt === b.dueAt
    && a.chronoMode === b.chronoMode
    && a.chronoToolCallId === b.chronoToolCallId
    && a.chronoRunning === b.chronoRunning
    && a.status === b.status
    && a.toolName === b.toolName
    && a.pid === b.pid
    && a.backgroundedAt === b.backgroundedAt
    && a.outputPath === b.outputPath
    && a.cwd === b.cwd
    && a.stop === b.stop;
}

function setEntry(
  map: Map<string, TaskMap>,
  ownerId: string,
  taskId: string,
  kind: ConversationTaskSummary["kind"],
  active: boolean,
  details?: TaskDetails | BackgroundTaskRuntimeDetails,
): boolean {
  if (active) {
    completedTasks.delete(taskId);
    let tasks = map.get(ownerId);
    if (!tasks) {
      tasks = new Map();
      map.set(ownerId, tasks);
    }
    const existing = tasks.get(taskId);
    const background = kind === "background" ? details as BackgroundTaskRuntimeDetails | undefined : undefined;
    const chronoToolCallId = (details ?? existing)?.chronoToolCallId;
    const task: InternalTaskRecord = {
      id: taskId,
      kind,
      title: details?.title ?? existing?.title ?? taskId,
      startedAt: details?.startedAt ?? existing?.startedAt ?? Date.now(),
      ...(details?.dueAt !== undefined ? { dueAt: details.dueAt } : existing?.dueAt !== undefined ? { dueAt: existing.dueAt } : {}),
      ...(details?.chronoMode ? { chronoMode: details.chronoMode } : existing?.chronoMode ? { chronoMode: existing.chronoMode } : {}),
      ...(chronoToolCallId ? { chronoToolCallId } : {}),
      // A running state is a whole-state flag, not a field to inherit from the previous publication.
      ...((details ? details.chronoRunning : existing?.chronoRunning) ? { chronoRunning: true as const } : {}),
      status: existing?.status ?? "running",
      ...(background?.toolName ? { toolName: background.toolName } : existing?.toolName ? { toolName: existing.toolName } : {}),
      ...(background?.pid !== undefined ? { pid: background.pid } : existing?.pid !== undefined ? { pid: existing.pid } : {}),
      ...(background?.backgroundedAt !== undefined
        ? { backgroundedAt: background.backgroundedAt }
        : existing?.backgroundedAt !== undefined ? { backgroundedAt: existing.backgroundedAt } : {}),
      ...(background?.outputPath ? { outputPath: background.outputPath } : existing?.outputPath ? { outputPath: existing.outputPath } : {}),
      ...(background?.cwd ? { cwd: background.cwd } : existing?.cwd ? { cwd: existing.cwd } : {}),
      ...(background?.stop ? { stop: background.stop } : existing?.stop ? { stop: existing.stop } : {}),
    };
    if (existing && recordsEqual(existing, task)) return false;
    tasks.set(taskId, task);
    return true;
  }

  const tasks = map.get(ownerId);
  const task = tasks?.get(taskId);
  if (!tasks || !task) return false;
  tasks.delete(taskId);
  if (!getCompletedConversationTask(taskId)) rememberCompletedTask({
    ...summaryProjection(task), ownerConversationId: ownerId,
    status: "completed", endedAt: Date.now(),
    ...(task.outputPath ? { outputPath: task.outputPath } : {}),
  });
  if (tasks.size === 0) map.delete(ownerId);
  const waiters = taskCompletionWaiters.get(taskId);
  if (waiters) {
    taskCompletionWaiters.delete(taskId);
    for (const resolve of waiters) resolve();
  }
  for (const listener of [...taskEndedListeners]) {
    try {
      listener(ownerId, taskId, kind);
    } catch (err) {
      log("warn", `task ${taskId} end listener failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (kind === "background") notifyBackgroundTaskEnded(ownerId, taskId);
  return true;
}

function notifyBackgroundTaskEnded(ownerId: string, taskId: string): void {
  if (!backgroundTaskEndedListeners.size) return;
  const completed = getCompletedConversationTask(taskId);
  if (!completed) return;
  for (const listener of [...backgroundTaskEndedListeners]) {
    try {
      listener(ownerId, { ...completed });
    } catch (err) {
      log("warn", `background task ${taskId} end listener failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

export function setSubagentActive(
  parentConvId: string,
  childConvId: string,
  active: boolean,
  details?: TaskDetails,
): boolean {
  if (active) subagentParentByChild.set(childConvId, parentConvId);
  return setEntry(subagentsByParent, parentConvId, childConvId, "subagent", active, details);
}

/**
 * Move a subagent's Tasks entry to another parent (reparenting). It keeps its
 * start time, and whoever waits on it keeps waiting: the task has not ended.
 * False when it has no entry under `fromParentId`.
 */
export function moveSubagentTask(childConvId: string, fromParentId: string, toParentId: string): boolean {
  const from = subagentsByParent.get(fromParentId);
  const task = from?.get(childConvId);
  if (!from || !task) {
    if (subagentParentByChild.get(childConvId) === fromParentId) subagentParentByChild.set(childConvId, toParentId);
    return false;
  }
  from.delete(childConvId);
  if (from.size === 0) subagentsByParent.delete(fromParentId);
  let to = subagentsByParent.get(toParentId);
  if (!to) {
    to = new Map();
    subagentsByParent.set(toParentId, to);
  }
  to.set(childConvId, task);
  subagentParentByChild.set(childConvId, toParentId);
  return true;
}

/**
 * Child conversations spawned by a parent during this daemon session.
 *
 * Unlike the active count, this relationship remains after a child finishes so
 * the parent's native exo jobs/list calls can still find completed work.
 */
export function getSubagentConversationIds(parentConvId: string): string[] {
  const ids: string[] = [];
  for (const [childConvId, parentId] of subagentParentByChild) {
    if (parentId === parentConvId) ids.push(childConvId);
  }
  return ids;
}

/** Running subagents under a conversation at any depth, parents before their children. */
export function activeSubagentDescendants(convId: string, parentOf: (id: string) => string | null | undefined): string[] {
  // A live Tasks link wins, even when a detached send has a different
  // notification recipient. Fill gaps only for idle managers whose children
  // are still working, without scanning every historical conversation.
  const linked = new Set([convId]);
  for (const tasks of subagentsByParent.values()) for (const id of tasks.keys()) linked.add(id);
  const idle = new Map<string, string[]>();
  for (let id of subagentsByParent.keys()) {
    while (!linked.has(id)) {
      linked.add(id);
      const parent = parentOf(id);
      if (!parent) break;
      const children = idle.get(parent) ?? [];
      children.push(id);
      idle.set(parent, children);
      id = parent;
    }
  }

  const found: string[] = [];
  const seen = new Set([convId]);
  for (const parent of seen) {
    for (const child of subagentsByParent.get(parent)?.keys() ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      found.push(child);
    }
    for (const manager of idle.get(parent) ?? []) seen.add(manager);
  }
  return found;
}

/** Whether a child currently has an active entry in its parent's Tasks. */
export function isSubagentActive(parentConvId: string, childConvId: string): boolean {
  return subagentsByParent.get(parentConvId)?.has(childConvId) === true;
}

/** Last known parent for a child, including after the active count was cleared. */
export function getSubagentParentConversationId(childConvId: string): string | undefined {
  return subagentParentByChild.get(childConvId);
}

export function setBackgroundTaskActive(
  convId: string,
  taskId: string,
  active: boolean,
  details?: BackgroundTaskRuntimeDetails | TaskDetails,
): boolean {
  return setEntry(backgroundTasksByConversation, convId, taskId, "background", active, details);
}

export function setChronoTaskActive(
  convId: string,
  taskId: string,
  active: boolean,
  details?: TaskDetails,
): boolean {
  return setEntry(chronoTasksByConversation, convId, taskId, "chrono", active, details);
}

function findActiveTask(taskId: string): InternalTaskRecord | undefined {
  for (const catalog of [subagentsByParent, backgroundTasksByConversation, chronoTasksByConversation]) {
    for (const tasks of catalog.values()) {
      const task = tasks.get(taskId);
      if (task) return task;
    }
  }
  return undefined;
}

/** A newly allocated task id must not redirect an active wait or obscure a recent completion. */
export function conversationTaskIdInUse(taskId: string): boolean {
  return !!findActiveTask(taskId) || !!getCompletedConversationTask(taskId);
}

/** Validate a wait target without registering a completion listener. */
export function getWaitableConversationTask(taskId: string, ownerConversationId?: string): ActiveConversationTask | CompletedConversationTask {
  const task = findActiveTask(taskId);
  if (!task) {
    const completed = getCompletedConversationTask(taskId);
    if (completed && (!ownerConversationId || completed.ownerConversationId === ownerConversationId)) return completed;
    throw new Error(`Task not found (active or recently completed): ${taskId}`);
  }
  const active = listActiveConversationTasks().find(record => record.id === taskId)!;
  if (ownerConversationId && active.ownerConversationId !== ownerConversationId) throw new Error("Can only wait for your own tasks.");
  return active;
}

/** Event-driven wait for an active task to leave the daemon task catalog. */
export function waitForConversationTask(taskId: string, signal?: AbortSignal, ownerConversationId?: string): Promise<CompletedConversationTask> {
  if (signal?.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  let task: ActiveConversationTask | CompletedConversationTask;
  try {
    task = getWaitableConversationTask(taskId, ownerConversationId);
  } catch (err) {
    return Promise.reject(err);
  }
  if (task.status === "completed") return Promise.resolve(task);
  const snapshot = { ...task, status: "completed" as const };
  return new Promise((resolve, reject) => {
    const finish = () => {
      signal?.removeEventListener("abort", abort);
      resolve(getCompletedConversationTask(taskId) ?? { ...snapshot, endedAt: Date.now() });
    };
    const abort = () => {
      const waiters = taskCompletionWaiters.get(taskId);
      waiters?.delete(finish);
      if (waiters?.size === 0) taskCompletionWaiters.delete(taskId);
      reject(new DOMException("Aborted", "AbortError"));
    };
    let waiters = taskCompletionWaiters.get(taskId);
    if (!waiters) {
      waiters = new Set();
      taskCompletionWaiters.set(taskId, waiters);
    }
    waiters.add(finish);
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  });
}

export function getConversationActivityCounts(convId: string): ConversationActivityCounts {
  return {
    subagentCount: subagentsByParent.get(convId)?.size ?? 0,
    backgroundTaskCount: backgroundTasksByConversation.get(convId)?.size ?? 0,
  };
}

function byStart(a: InternalTaskRecord, b: InternalTaskRecord): number {
  return a.startedAt - b.startedAt || a.id.localeCompare(b.id);
}

function byDueAt(a: InternalTaskRecord, b: InternalTaskRecord): number {
  const aDueAt = Number.isFinite(a.dueAt) ? a.dueAt! : Number.POSITIVE_INFINITY;
  const bDueAt = Number.isFinite(b.dueAt) ? b.dueAt! : Number.POSITIVE_INFINITY;
  return aDueAt === bDueAt ? byStart(a, b) : aDueAt - bDueAt;
}

function summaryProjection(task: InternalTaskRecord): ConversationTaskSummary {
  return {
    id: task.id,
    kind: task.kind,
    title: task.title,
    startedAt: task.startedAt,
    ...(task.dueAt !== undefined ? { dueAt: task.dueAt } : {}),
    ...(task.chronoMode ? { chronoMode: task.chronoMode } : {}),
    ...(task.chronoToolCallId ? { chronoToolCallId: task.chronoToolCallId } : {}),
    ...(task.chronoRunning ? { chronoRunning: true } : {}),
    ...(task.toolName ? { toolName: task.toolName } : {}),
  };
}

/**
 * Compact task details in panel priority order: background commands and
 * subagents by call time, followed by Chrono schedules by next due time.
 */
export function getConversationTasks(convId: string): ConversationTaskSummary[] {
  const background = backgroundTasksByConversation.get(convId);
  const subagents = subagentsByParent.get(convId);
  const chrono = chronoTasksByConversation.get(convId);
  if (!background && !subagents && !chrono) return [];
  return [
    ...[...(background?.values() ?? [])].sort(byStart),
    ...[...(subagents?.values() ?? [])].sort(byStart),
    ...[...(chrono?.values() ?? [])].sort(byDueAt),
  ].map(summaryProjection);
}

function publicRecord(ownerConversationId: string, task: InternalTaskRecord): ActiveConversationTask {
  return {
    ownerConversationId,
    ...summaryProjection(task),
    status: task.status,
    ...(task.pid !== undefined ? { pid: task.pid } : {}),
    ...(task.backgroundedAt !== undefined ? { backgroundedAt: task.backgroundedAt } : {}),
    ...(task.outputPath ? { outputPath: task.outputPath } : {}),
    ...(task.cwd ? { cwd: task.cwd } : {}),
  };
}

/** Rich active-task snapshots for native daemon inspection. */
export function listActiveConversationTasks(ownerConversationId?: string): ActiveConversationTask[] {
  const records: ActiveConversationTask[] = [];
  const append = (ownerId: string, tasks: TaskMap | undefined) => {
    for (const task of tasks?.values() ?? []) records.push(publicRecord(ownerId, task));
  };

  if (ownerConversationId) {
    append(ownerConversationId, subagentsByParent.get(ownerConversationId));
    append(ownerConversationId, backgroundTasksByConversation.get(ownerConversationId));
    append(ownerConversationId, chronoTasksByConversation.get(ownerConversationId));
  } else {
    for (const [ownerId, tasks] of subagentsByParent) append(ownerId, tasks);
    for (const [ownerId, tasks] of backgroundTasksByConversation) append(ownerId, tasks);
    for (const [ownerId, tasks] of chronoTasksByConversation) append(ownerId, tasks);
  }

  return records.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
}

export type StopBackgroundTaskResult = "stopping" | "already-stopping" | "failed" | "not-found" | "not-stoppable";

/** Request an exact managed background process to stop without accepting raw PIDs. */
export function stopBackgroundTask(
  taskId: string,
  suppressCompletionNotification: boolean,
): { result: StopBackgroundTaskResult; task?: ActiveConversationTask } {
  for (const [ownerId, tasks] of backgroundTasksByConversation) {
    const task = tasks.get(taskId);
    if (!task) continue;
    const snapshot = publicRecord(ownerId, task);
    if (task.status === "stopping") return { result: "already-stopping", task: snapshot };
    if (!task.stop) return { result: "not-stoppable", task: snapshot };
    task.status = "stopping";
    try {
      if (!task.stop(suppressCompletionNotification)) {
        task.status = "running";
        return { result: "failed", task: publicRecord(ownerId, task) };
      }
      return { result: "stopping", task: publicRecord(ownerId, task) };
    } catch {
      task.status = "running";
      return { result: "failed", task: publicRecord(ownerId, task) };
    }
  }
  return { result: "not-found" };
}

/** A stop a task's tool accepted but then failed to carry out: the task runs on. */
export function restoreRunningBackgroundTask(taskId: string): boolean {
  for (const tasks of backgroundTasksByConversation.values()) {
    const task = tasks.get(taskId);
    if (task?.status !== "stopping") continue;
    task.status = "running";
    return true;
  }
  return false;
}

/** Stop every background process owned by a conversation, e.g. before deletion. */
export function stopBackgroundTasksForConversation(convId: string): number {
  const ids = [...(backgroundTasksByConversation.get(convId)?.keys() ?? [])];
  for (const id of ids) stopBackgroundTask(id, true);
  return ids.length;
}

/** Stop every managed background process during an intentional daemon stop. */
export function stopAllBackgroundTasks(): number {
  const ids = [...backgroundTasksByConversation.values()].flatMap(tasks => [...tasks.keys()]);
  for (const id of ids) stopBackgroundTask(id, true);
  return ids.length;
}

export function getActiveBackgroundTaskCount(): number {
  return [...backgroundTasksByConversation.values()].reduce((sum, tasks) => sum + tasks.size, 0);
}

/** Wait briefly for close listeners to clear the active background catalog. */
export async function waitForBackgroundTasksToStop(timeoutMs = 1_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = [...backgroundTasksByConversation.values()].reduce((sum, tasks) => sum + tasks.size, 0);
    if (remaining === 0) return 0;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return [...backgroundTasksByConversation.values()].reduce((sum, tasks) => sum + tasks.size, 0);
}

export function getActiveSubagentCount(): number {
  let count = 0;
  for (const children of subagentsByParent.values()) count += children.size;
  return count;
}

/** Test-only reset for isolated runtime-state assertions. */
export function resetConversationActivityForTest(): void {
  subagentsByParent.clear();
  subagentParentByChild.clear();
  backgroundTasksByConversation.clear();
  chronoTasksByConversation.clear();
  taskCompletionWaiters.clear();
  completedTasks.clear();
}
