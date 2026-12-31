/**
 * Chrono's durable daemon-owned scheduler.
 *
 * Conversation targets are hard wakes: they enqueue a model turn. Command
 * targets are soft wakes: they run without a model and may escalate to a hard
 * wake when the command fails (or whenever the configured condition requests).
 */

import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "@exocortex/shared/paths";
import { agentWorkingDirectory } from "@exocortex/shared/config";
import {
  LONG_CHRONO_SLEEP_THRESHOLD_MS,
  chronoWeekday,
  validChronoIsoDate,
  type CalendarRecurrence,
  type ChronoRecurrence,
  type CronRecurrence,
  type IntervalRecurrence,
} from "@exocortex/shared/chrono";
import * as convStore from "./conversations";
import type { QueuedMessage } from "./message-queue";
import { archiveWindow, isArchivedMessage, messageSequenceOffset, storedMessageCount } from "./conversation-window";
import { latestArchivedToolBlock } from "./persistence";
import {
  conversationTaskIdInUse, onBackgroundTaskEnded, recentBackgroundTaskCompletions, setChronoTaskActive,
  type CompletedConversationTask,
} from "./conversation-activity";
import { checkChronoWaitTarget, waitForChronoWaitTarget } from "./chrono-wait-targets";
import { onConversationRemoved, onConversationRemoving } from "./conversation-lifecycle";
import { diskSettled, flushDiskSync, removeFileSoon, writeFileSoon } from "./disk-queue";
import { log } from "./log";
import { evaluateToolCallSafety, formatSafetyBlock } from "./safety";
import { executeBashBackgroundable } from "./tools/bash";
import { backgroundTaskWakeText } from "./tools/chrono-output";
import { ensureConversationWorkspace } from "./workspace-service";

const STATE_VERSION = 1;
const MAX_TIMER_MS = 2_000_000_000;
const MAX_COMMAND_OUTPUT_IN_WAKE = 8_000;
const DEFERRED_SLEEP_ACTIVE_RETRY_MS = 30_000;

export type ChronoMode = "wait" | "sleep" | "wake";

export type { CalendarRecurrence, ChronoRecurrence, CronRecurrence, IntervalRecurrence };

export interface ConversationWakeTarget {
  kind: "conversation";
  conversationId: string;
  message: string;
}

export interface CommandHardWake {
  conversationId: string;
  when: "failure" | "always";
  message: string;
  includeOutput: boolean;
}

export interface CommandWakeTarget {
  kind: "command";
  command: string;
  timeoutMs: number;
  hardWake?: CommandHardWake;
}

export type ChronoTarget = ConversationWakeTarget | CommandWakeTarget;

export interface ChronoSchedule {
  id: string;
  ownerConversationId?: string;
  title: string;
  createdAt: number;
  nextAt: number;
  recurrence?: ChronoRecurrence;
  target: ChronoTarget;
  source?: "model" | "legacy-cron";
  /** Ephemeral list projection; omitted from persisted schedule records. */
  status?: "scheduled" | "pending" | "running";
}

interface PendingOccurrence {
  id: string;
  scheduleId: string;
  title: string;
  dueAt: number;
  ownerConversationId?: string;
  target: ChronoTarget;
  source?: "model" | "legacy-cron";
  retryAt?: number;
  commandResult?: { failed: boolean; output: string };
}

interface ChronoStateFile {
  version: 1;
  updatedAt: number;
  schedules: ChronoSchedule[];
  pending: PendingOccurrence[];
  /** Deferred sleeps/waits. Keep the legacy key so existing sleeps survive upgrades. */
  sleeps?: DeferredChronoSleep[];
}

export interface DeferredChronoSleep {
  id: string;
  conversationId: string;
  toolCallId: string;
  startedAt: number;
  dueAt: number;
  durationMs: number;
  state: "sleeping" | "resuming";
  /** Older files lack this lower bound on the new call's result. */
  firstResultSequence?: number;
  resumedAt?: number;
  resumeReason?: "elapsed" | "user_message" | "user_stop";
  /** Same retry ownership as an incoming message, but the user requested /replay. */
  resumedByReplay?: true;
  retryAt?: number;
  /** A long wait shares the sleep suspension/replay lifecycle, but wakes on task completion too. */
  wait?: DeferredChronoWaitTarget & { output?: string; isError?: boolean; endedAt?: number };
  /** A plain sleep ended early because one of its conversation's own background tasks finished. */
  taskWake?: DeferredSleepTaskWake;
}

export type DeferredSleepTaskWake = Pick<CompletedConversationTask, "id" | "title" | "endedAt" | "exitCode" | "signal">;

export interface DeferredChronoWaitTarget {
  taskId: string;
  maxWait: string;
  ownerConversationId?: string;
}

export interface DeferChronoSleepInput {
  conversationId: string;
  toolCallId: string;
  startedAt: number;
  durationMs: number;
  wait?: DeferredChronoWaitTarget;
}

export interface RepeatInput {
  unit: "minute" | "hour" | "day" | "week" | "month";
  interval?: number;
  weekdays?: string[];
}

export interface CreateScheduleInput {
  ownerConversationId: string;
  at?: string;
  afterSeconds?: number;
  repeat?: RepeatInput;
  timezone?: string;
  message?: string;
  command?: string;
  title?: string;
  timeoutSeconds?: number;
  hardWake?: {
    when?: "failure" | "always";
    message?: string;
    includeOutput?: boolean;
  };
}

export interface AdoptScheduleInput {
  scheduleId: string;
  ownerConversationId: string;
  hardWake?: CreateScheduleInput["hardWake"];
}

type ConversationChanged = (conversationId: string) => void;
type DeferredSleepReady = (sleep: DeferredChronoSleep, stillPending: () => boolean) => Promise<void> | void;

const schedules = new Map<string, ChronoSchedule>();
const pending = new Map<string, PendingOccurrence>();
// A refused state write leaves the old schedule on disk. Keep a receipt
// for its owner to retry, without putting it back on a live timer.
const unconfirmedCancellations = new Map<string, {
  owner: string; cancelled: { id: string; title: string }; scheduled: boolean; missed: Set<string>;
}>();
const restoredCommands = new WeakSet<PendingOccurrence>();
const deferredSleeps = new Map<string, DeferredChronoSleep>();
// A caller gets a copy, but only that copy can retire its reservation. A
// provider can reuse the same call ID after Stop, even within the same tick.
const sleepReceipts = new WeakMap<DeferredChronoSleep, DeferredChronoSleep>();
const restoredSleepHandoffs = new Set<string>();
const processing = new Set<string>();
/** Start time of each command occurrence currently executing, by occurrence id. */
const runningCommands = new Map<string, number>();
const processingSleeps = new Set<string>();
const deferredWaitControllers = new Map<string, AbortController>();
const activeCommandControllers = new Map<string, AbortController>();
let changedListener: ConversationChanged | null = null;
let deferredSleepReadyListener: DeferredSleepReady | null = null;
let deferredSleepCancelledListener: ConversationChanged | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let started = false;
let bootWait: { through: number; controller: AbortController } | null = null;
let waitSubscriptionsEnabled = false;
let processingDue = false;
let unregisterConversationRemoval: (() => void) | null = null;
let unregisterConversationRemoving: (() => void) | null = null;
let unregisterBackgroundTaskEnded: (() => void) | null = null;

function statePath(): string {
  return join(dataDir(), "chrono.json");
}

function snapshotState(): ChronoStateFile {
  return {
    version: STATE_VERSION,
    updatedAt: Date.now(),
    schedules: [...schedules.values()],
    pending: [...pending.values()],
    sleeps: [...deferredSleeps.values()],
  };
}

/** Save the state as it is once the write starts, without waiting for it: see chronoSaved. */
function persist(): void {
  writeFileSoon(statePath(), () => JSON.stringify(snapshotState(), null, 2) + "\n", {
    mode: 0o600,
    onError: err => log("error", `chrono: could not save state: ${err instanceof Error ? err.message : String(err)}`),
  });
}

/** Resolves once every change so far is saved, rejects when it could not be. Await it before telling anyone a wake is scheduled. */
export function chronoSaved({ retryFailed = false } = {}): Promise<void> {
  return diskSettled(statePath(), retryFailed ? persist : undefined);
}

/** Earliest time the timer may fire again after a failed processing pass. */
let failureBackoffUntil = 0;
const FAILURE_BACKOFF_MS = 5_000;

/**
 * Timer-driven work runs detached, and the daemon treats an unhandled
 * rejection as fatal. A failed pass (e.g. ENOSPC writing state) is logged and
 * retried after a backoff instead; durable state stays as it was.
 */
function runDetached(label: string, work: Promise<void>): void {
  work.catch((err) => {
    log("error", `chrono: ${label} failed: ${err instanceof Error ? err.message : String(err)}`);
    failureBackoffUntil = Date.now() + FAILURE_BACKOFF_MS;
    armTimer();
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validTarget(value: unknown): value is ChronoTarget {
  if (!isRecord(value)) return false;
  if (value.kind === "conversation") {
    return typeof value.conversationId === "string" && typeof value.message === "string";
  }
  if (value.kind !== "command" || typeof value.command !== "string" || !Number.isFinite(value.timeoutMs)) return false;
  return true;
}

function validSchedule(value: unknown): value is ChronoSchedule {
  if (!isRecord(value)) return false;
  return typeof value.id === "string"
    && typeof value.title === "string"
    && Number.isFinite(value.createdAt)
    && Number.isFinite(value.nextAt)
    && validTarget(value.target);
}

function validPending(value: unknown): value is PendingOccurrence {
  if (!isRecord(value)) return false;
  return typeof value.id === "string"
    && typeof value.scheduleId === "string"
    && typeof value.title === "string"
    && Number.isFinite(value.dueAt)
    && validTarget(value.target);
}

function validDeferredSleep(value: unknown): value is DeferredChronoSleep {
  if (!isRecord(value)) return false;
  return typeof value.id === "string"
    && typeof value.conversationId === "string"
    && typeof value.toolCallId === "string"
    && Number.isFinite(value.startedAt)
    && Number.isFinite(value.dueAt)
    && Number.isFinite(value.durationMs)
    && (value.state === "sleeping" || value.state === "resuming")
    && (value.resumeReason === undefined || value.resumeReason === "elapsed" || value.resumeReason === "user_message" || value.resumeReason === "user_stop")
    && (value.wait === undefined || (isRecord(value.wait)
      && typeof value.wait.taskId === "string" && value.wait.taskId.length > 0
      && typeof value.wait.maxWait === "string"
      && (value.wait.ownerConversationId === undefined || typeof value.wait.ownerConversationId === "string")
      && (value.wait.output === undefined || typeof value.wait.output === "string")
      && (value.wait.isError === undefined || typeof value.wait.isError === "boolean")
      && (value.wait.endedAt === undefined || Number.isFinite(value.wait.endedAt))))
    && (value.taskWake === undefined || (isRecord(value.taskWake)
      && typeof value.taskWake.id === "string" && typeof value.taskWake.title === "string"
      && Number.isFinite(value.taskWake.endedAt)));
}

function load(): void {
  const path = statePath();
  flushDiskSync(path);
  unconfirmedCancellations.clear();
  unconfirmedWakes.clear();
  schedules.clear();
  pending.clear();
  deferredSleeps.clear();
  restoredSleepHandoffs.clear();
  if (!existsSync(path)) return;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<ChronoStateFile>;
    if (parsed.version !== STATE_VERSION) {
      log("warn", `chrono: unsupported state version ${String(parsed.version)}; starting empty`);
      keepUnreadableState(path);
      return;
    }
    for (const schedule of parsed.schedules ?? []) {
      if (validSchedule(schedule)) schedules.set(schedule.id, schedule);
    }
    for (const occurrence of parsed.pending ?? []) {
      if (!validPending(occurrence)) continue;
      pending.set(occurrence.id, occurrence);
      if (occurrence.target.kind === "command" && !occurrence.commandResult) restoredCommands.add(occurrence);
    }
    const owners = new Set<string>();
    for (const sleep of parsed.sleeps ?? []) {
      if (!validDeferredSleep(sleep)) continue;
      if (owners.has(sleep.conversationId)) restoredSleepHandoffs.add(sleep.conversationId);
      owners.add(sleep.conversationId);
      deferredSleeps.set(sleep.id, sleep);
    }
  } catch (err) {
    log("error", `chrono: failed to load state: ${err instanceof Error ? err.message : String(err)}`);
    keepUnreadableState(path);
  }
}

/** The next persist replaces the state file: keep an unreadable one (every schedule) for recovery. */
function keepUnreadableState(path: string): void {
  const kept = `${path}.corrupt-${Date.now()}`;
  try {
    copyFileSync(path, kept);
    log("warn", `chrono: kept the unreadable state file as ${kept}`);
  } catch { /* best effort */ }
}

function notifyConversation(conversationId: string | undefined): void {
  if (conversationId) changedListener?.(conversationId);
}

/**
 * Project a schedule into its owner's Tasks UI as one row.
 *
 * While an occurrence is pending the row stands for it (due, then running);
 * afterwards it shows the schedule's next countdown, and a finished one-shot
 * leaves. Firing and running thus update one row in place. Publishing runs
 * as sibling rows, or removing and re-adding the schedule's row, resized and
 * reflowed the panel on every fire.
 */
function publishSchedule(owner: string | undefined, scheduleId: string): void {
  if (!owner) return;
  const schedule = schedules.get(scheduleId);
  const occurrence = [...pending.values()].find(item => item.scheduleId === scheduleId);
  const runningSince = occurrence && runningCommands.get(occurrence.id);
  const details = occurrence
    ? {
        title: runningSince === undefined ? occurrence.title : `Running: ${occurrence.title}`,
        startedAt: runningSince ?? schedule?.createdAt ?? occurrence.dueAt,
        dueAt: occurrence.dueAt,
        chronoMode: "wake" as const,
        ...(runningSince === undefined ? {} : { chronoRunning: true as const }),
      }
    : schedule
      ? { title: schedule.title, startedAt: schedule.createdAt, dueAt: schedule.nextAt, chronoMode: "wake" as const }
      : undefined;
  if (setChronoTaskActive(owner, scheduleId, details !== undefined, details)) notifyConversation(owner);
}

function publishAllSchedules(): void {
  for (const schedule of schedules.values()) publishSchedule(schedule.ownerConversationId, schedule.id);
  for (const occurrence of pending.values()) publishSchedule(occurrence.ownerConversationId, occurrence.scheduleId);
}

/** Call ids can be local to a provider turn. Allocate immediately before publishing the task. */
export function chronoCallTaskId(mode: "wait" | "sleep", toolCallId: string): string {
  const base = `chrono:${mode}:${toolCallId}`;
  let id = base;
  while (deferredSleeps.has(id) || processingSleeps.has(id) || conversationTaskIdInUse(id)) {
    id = `${base}:${randomUUID()}`;
  }
  return id;
}

export function chronoCallDetails(chronoMode: "wait" | "sleep", id: string, toolCallId: string) {
  return id === `chrono:${chronoMode}:${toolCallId}` ? { chronoMode } : { chronoMode, chronoToolCallId: toolCallId };
}

function publishDeferredSleep(sleep: DeferredChronoSleep, active: boolean): void {
  if (setChronoTaskActive(sleep.conversationId, sleep.id, active, active ? {
    title: sleep.wait ? `Waiting up to ${sleep.wait.maxWait} for ${sleep.wait.taskId}` : `Sleeping until ${new Date(sleep.dueAt).toISOString()}`,
    startedAt: sleep.startedAt,
    dueAt: sleep.dueAt,
    ...chronoCallDetails(sleep.wait ? "wait" : "sleep", sleep.id, sleep.toolCallId),
  } : undefined)) notifyConversation(sleep.conversationId);
}

function publishAllDeferredSleeps(): void {
  for (const sleep of deferredSleeps.values()) {
    if (sleep.state === "sleeping") publishDeferredSleep(sleep, true);
  }
}

function clearTimer(): void {
  if (timer) clearTimeout(timer);
  timer = null;
}

function deferredSleepReadyAt(sleep: DeferredChronoSleep): number {
  if (sleep.state === "resuming" || sleep.wait?.output !== undefined || sleep.taskWake) return sleep.retryAt ?? 0;
  return Math.max(sleep.dueAt, sleep.retryAt ?? 0);
}

function waitingForBoot(occurrence: PendingOccurrence): boolean {
  return !!bootWait && occurrence.dueAt <= bootWait.through
    && occurrence.target.kind === "command" && !occurrence.commandResult;
}

function armTimer(): void {
  clearTimer();
  if (!started) return;
  let earliest = Number.POSITIVE_INFINITY;
  for (const occurrence of pending.values()) {
    if (!processing.has(occurrence.id) && !waitingForBoot(occurrence)) earliest = Math.min(earliest, occurrence.retryAt ?? 0);
  }
  for (const schedule of schedules.values()) earliest = Math.min(earliest, schedule.nextAt);
  for (const sleep of deferredSleeps.values()) {
    if (processingSleeps.has(sleep.id)) continue;
    earliest = Math.min(earliest, deferredSleepReadyAt(sleep));
  }
  if (!Number.isFinite(earliest)) return;
  const delay = Math.min(MAX_TIMER_MS, Math.max(0, earliest - Date.now(), failureBackoffUntil - Date.now()));
  timer = setTimeout(() => { runDetached("processing due work", processPendingAndDue()); }, delay);
}

function formatter(timezone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
}

interface ZonedParts { year: number; month: number; day: number; hour: number; minute: number; second: number }

function zonedParts(timestamp: number, timezone: string): ZonedParts {
  const values: Record<string, number> = {};
  for (const part of formatter(timezone).formatToParts(new Date(timestamp))) {
    if (part.type !== "literal") values[part.type] = Number(part.value);
  }
  return values as unknown as ZonedParts;
}

function localDateString(parts: Pick<ZonedParts, "year" | "month" | "day">): string {
  return `${String(parts.year).padStart(4, "0")}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

function dateOrdinal(date: string): number {
  const [year, month, day] = date.split("-").map(Number);
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

function calendarDateFromOrdinal(ordinal: number): { year: number; month: number; day: number } {
  const date = new Date(ordinal * 86_400_000);
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

/** Convert a timezone-local wall time to epoch milliseconds; null for DST gaps. */
function localToEpoch(parts: ZonedParts, timezone: string): number | null {
  const desired = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  let guess = desired;
  for (let i = 0; i < 4; i++) {
    const actual = zonedParts(guess, timezone);
    const represented = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, actual.second);
    const delta = desired - represented;
    guess += delta;
    if (delta === 0) break;
  }
  const actual = zonedParts(guess, timezone);
  return actual.year === parts.year && actual.month === parts.month && actual.day === parts.day
    && actual.hour === parts.hour && actual.minute === parts.minute && actual.second === parts.second
    ? guess
    : null;
}

/**
 * A wall time, or when it falls in a DST gap (spring forward), the first
 * instant that exists after it, as cron and systemd timers do; skipping the
 * whole day would silently miss a daily schedule once a year.
 */
function localToEpochOrAfterGap(parts: ZonedParts, timezone: string): number | null {
  const exact = localToEpoch(parts, timezone);
  if (exact !== null) return exact;
  for (let minutes = 1; minutes <= 180; minutes++) {
    const shifted = new Date(Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute + minutes, 0));
    const candidate = localToEpoch({
      year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate(),
      hour: shifted.getUTCHours(), minute: shifted.getUTCMinutes(), second: 0,
    }, timezone);
    if (candidate !== null) return candidate;
  }
  return null;
}

function nextCalendar(recurrence: CalendarRecurrence, after: number): number {
  const afterLocal = zonedParts(after, recurrence.timezone);
  const startOrdinal = dateOrdinal(localDateString(afterLocal));
  const anchorOrdinal = dateOrdinal(recurrence.anchorDate);
  // "Every N weeks" counts calendar weeks (Monday to Sunday), so every listed
  // weekday of an active week fires, wherever the anchor day falls in it.
  const anchorWeekday = (new Date(anchorOrdinal * 86_400_000).getUTCDay() + 6) % 7;
  const anchorWeekStart = anchorOrdinal - anchorWeekday;
  for (let offset = 0; offset <= 3660; offset++) {
    const ordinal = startOrdinal + offset;
    const date = calendarDateFromOrdinal(ordinal);
    const daysSinceAnchor = ordinal - anchorOrdinal;
    if (daysSinceAnchor < 0) continue;
    if (recurrence.unit === "day" && daysSinceAnchor % recurrence.interval !== 0) continue;
    if (recurrence.unit === "week") {
      if (Math.floor((ordinal - anchorWeekStart) / 7) % recurrence.interval !== 0) continue;
      const weekday = new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
      if (!(recurrence.weekdays ?? []).includes(weekday)) continue;
    }
    if (recurrence.unit === "month") {
      const [anchorYear, anchorMonth] = recurrence.anchorDate.split("-").map(Number);
      const monthsSinceAnchor = (date.year - anchorYear) * 12 + date.month - anchorMonth;
      if (monthsSinceAnchor < 0 || monthsSinceAnchor % recurrence.interval !== 0) continue;
      if (date.day !== recurrence.dayOfMonth) continue;
    }
    const candidate = localToEpochOrAfterGap({
      ...date,
      hour: recurrence.hour,
      minute: recurrence.minute,
      second: recurrence.second,
    }, recurrence.timezone);
    if (candidate !== null && candidate > after) return candidate;
  }
  throw new Error("Could not find the next calendar occurrence within ten years");
}

interface ParsedCronField { any: boolean; values: Set<number> }

function parseCronField(raw: string, min: number, max: number): ParsedCronField | null {
  if (raw === "*") return { any: true, values: new Set() };
  const values = new Set<number>();
  for (const item of raw.split(",")) {
    const [base, stepRaw] = item.split("/");
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    if (!Number.isInteger(step) || step <= 0) return null;
    let start: number;
    let end: number;
    if (base === "*") [start, end] = [min, max];
    else if (base.includes("-")) [start, end] = base.split("-").map(Number);
    else [start, end] = [Number(base), stepRaw === undefined ? Number(base) : max];
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) return null;
    for (let value = start; value <= end; value += step) values.add(value);
  }
  return values.size > 0 ? { any: false, values } : null;
}

function nextCron(expression: string, after: number): number {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error(`Invalid migrated cron expression: ${expression}`);
  const minute = parseCronField(fields[0], 0, 59);
  const hour = parseCronField(fields[1], 0, 23);
  const dom = parseCronField(fields[2], 1, 31);
  const month = parseCronField(fields[3], 1, 12);
  const dow = parseCronField(fields[4], 0, 6);
  if (!minute || !hour || !dom || !month || !dow) throw new Error(`Invalid migrated cron expression: ${expression}`);
  const candidate = new Date(after);
  candidate.setSeconds(0, 0);
  candidate.setMinutes(candidate.getMinutes() + 1);
  for (let checked = 0; checked < 5 * 366 * 24 * 60; checked++) {
    const domMatch = dom.any || dom.values.has(candidate.getDate());
    const dowMatch = dow.any || dow.values.has(candidate.getDay());
    const dayMatch = dom.any && dow.any ? true : dom.any ? dowMatch : dow.any ? domMatch : domMatch || dowMatch;
    if ((minute.any || minute.values.has(candidate.getMinutes()))
      && (hour.any || hour.values.has(candidate.getHours()))
      && (month.any || month.values.has(candidate.getMonth() + 1))
      && dayMatch) return candidate.getTime();
    candidate.setMinutes(candidate.getMinutes() + 1);
  }
  throw new Error(`No occurrence found for migrated cron expression: ${expression}`);
}

/** Next occurrence for one-time migration of legacy five-field schedules. */
export function nextMigratedCronOccurrence(expression: string, after = Date.now()): number {
  return nextCron(expression, after);
}

function nextOccurrence(schedule: ChronoSchedule, after: number): number | null {
  const recurrence = schedule.recurrence;
  if (!recurrence) return null;
  if (recurrence.kind === "interval") {
    const elapsed = Math.max(0, after - recurrence.anchorAt);
    return recurrence.anchorAt + (Math.floor(elapsed / recurrence.everyMs) + 1) * recurrence.everyMs;
  }
  if (recurrence.kind === "calendar") {
    const next = nextCalendar(recurrence, after);
    // When clocks go back a wall time comes twice; the occurrence that just
    // fired may have been the first (an explicit `at`), and once is enough.
    const wallTime = formatter(recurrence.timezone);
    return wallTime.format(next) === wallTime.format(schedule.nextAt) ? nextCalendar(recurrence, next) : next;
  }
  return nextCron(recurrence.expression, after);
}

function validateTimezone(timezone: string): boolean {
  try {
    formatter(timezone).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function parseAt(at: string | undefined, afterSeconds: number | undefined, now: number): { value?: number; error?: string } {
  if (at !== undefined && afterSeconds !== undefined) return { error: "Use either 'at' or 'after_seconds', not both." };
  if (afterSeconds !== undefined) {
    if (!Number.isFinite(afterSeconds) || afterSeconds <= 0) return { error: "'after_seconds' must be greater than zero." };
    // Past ~100 years the time is unrepresentable as a Date (and meaningless).
    if (afterSeconds > 100 * 365 * 86_400) return { error: "'after_seconds' must be at most 100 years." };
    return { value: now + Math.round(afterSeconds * 1000) };
  }
  if (!at?.trim()) return { error: "Wake requires 'at' or 'after_seconds'." };
  const normalized = at.trim();
  if (!/T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(normalized)) {
    return { error: "'at' must be an ISO-8601 date/time with an explicit offset." };
  }
  const value = Date.parse(normalized);
  if (!validChronoIsoDate(normalized) || !Number.isFinite(value)) return { error: "'at' must be an ISO-8601 date/time with an explicit offset." };
  if (value <= now) return { error: "Wake time must be in the future." };
  return { value };
}

function recurrenceFromInput(repeat: RepeatInput | undefined, firstAt: number, timezoneInput?: string): { value?: ChronoRecurrence; error?: string } {
  if (!repeat) return {};
  if (repeat.weekdays?.length && repeat.unit !== "week") return { error: "repeat.weekdays requires repeat.unit to be week." };
  const interval = repeat.interval ?? 1;
  if (!Number.isInteger(interval) || interval < 1 || interval > 10_000) return { error: "repeat.interval must be an integer from 1 to 10000." };
  if (repeat.unit === "minute" || repeat.unit === "hour") {
    const everyMs = interval * (repeat.unit === "minute" ? 60_000 : 3_600_000);
    return { value: { kind: "interval", everyMs, anchorAt: firstAt } };
  }
  if (repeat.unit !== "day" && repeat.unit !== "week" && repeat.unit !== "month") return { error: "repeat.unit must be minute, hour, day, week, or month." };
  const maxCalendarInterval = repeat.unit === "day" ? 3_660 : repeat.unit === "week" ? 522 : 120;
  if (interval > maxCalendarInterval) {
    return { error: `${repeat.unit} recurrence interval cannot exceed ${maxCalendarInterval}.` };
  }
  const timezone = timezoneInput?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (!validateTimezone(timezone)) return { error: `Invalid IANA timezone: ${timezone}` };
  const local = zonedParts(firstAt, timezone);
  let weekdays: number[] | undefined;
  if (repeat.unit === "week") {
    weekdays = repeat.weekdays?.length ? [] : [new Date(Date.UTC(local.year, local.month - 1, local.day)).getUTCDay()];
    for (const day of repeat.weekdays ?? []) {
      const index = chronoWeekday(day);
      if (index === undefined) return { error: `Invalid weekday: ${day}` };
      if (!weekdays.includes(index)) weekdays.push(index);
    }
  }
  return {
    value: {
      kind: "calendar",
      unit: repeat.unit,
      interval,
      timezone,
      hour: local.hour,
      minute: local.minute,
      second: local.second,
      anchorDate: localDateString(local),
      ...(weekdays ? { weekdays } : {}),
      ...(repeat.unit === "month" ? { dayOfMonth: local.day } : {}),
    },
  };
}

/** Upper bound on a title derived from a schedule's message or command. */
const MAX_DEFAULT_TITLE_LENGTH = 200;

/**
 * A schedule's title when none is given: the first non-empty line of its
 * message or command. A line longer than MAX_DEFAULT_TITLE_LENGTH keeps the
 * whole sentences that fit when they fill at least half the bound, otherwise
 * it is cut on a word boundary and ends with "…".
 */
export function defaultChronoTitle(input: Pick<CreateScheduleInput, "message" | "command">): string {
  const line = (input.message ?? input.command ?? "").split("\n")
    .map(candidate => candidate.replace(/\s+/g, " ").trim())
    .find(Boolean) ?? "Scheduled wake";
  if (line.length <= MAX_DEFAULT_TITLE_LENGTH) return line;
  const head = line.slice(0, MAX_DEFAULT_TITLE_LENGTH);
  const sentenceEnd = Math.max(...[...`${head} `.matchAll(/[.!?](?=\s)/g)].map(match => match.index! + 1), 0);
  if (sentenceEnd >= MAX_DEFAULT_TITLE_LENGTH / 2) return head.slice(0, sentenceEnd);
  const space = head.lastIndexOf(" ", MAX_DEFAULT_TITLE_LENGTH - 1);
  const cut = space >= MAX_DEFAULT_TITLE_LENGTH / 2 ? head.slice(0, space) : head.slice(0, MAX_DEFAULT_TITLE_LENGTH - 1);
  return `${cut.replace(/[\s,;:]+$/, "")}…`;
}

/** A provider may reuse a call id in the next round. An older result cannot close a newer call. */
function latestChronoBlock(sleep: DeferredChronoSleep): "tool_use" | "tool_result" | "previous_result" | undefined {
  const messages = (convStore.getCached(sleep.conversationId) ?? convStore.get(sleep.conversationId))?.messages;
  if (!messages) {
    if (convStore.hasConversation(sleep.conversationId)) throw new Error("Deferred Chrono transcript is unavailable.");
    return;
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    if (isArchivedMessage(messages[i])) break;
    const blocks = messages[i].content;
    if (!Array.isArray(blocks)) continue;
    for (let j = blocks.length - 1; j >= 0; j--) {
      const block = blocks[j];
      if (block.type === "tool_use" && block.id === sleep.toolCallId && block.name === "chrono") return block.type;
      if (block.type === "tool_result" && block.tool_use_id === sleep.toolCallId) {
        if (sleep.firstResultSequence !== undefined && i + messageSequenceOffset(messages) < sleep.firstResultSequence) return "previous_result";
        return block.type;
      }
    }
  }
  // A manual compaction can put the still-pending call just behind the checkpoint.
  const before = archiveWindow(messages)?.prefixSequence;
  if (before) {
    const latest = latestArchivedToolBlock(sleep.conversationId, before, sleep.toolCallId, "chrono");
    return latest === "tool_result" && before <= (sleep.firstResultSequence ?? 0) ? "previous_result" : latest;
  }
}

function conversationHasSleepToolResult(sleep: DeferredChronoSleep, latest = latestChronoBlock(sleep)): boolean {
  return latest ? latest === "tool_result" : convStore.hasToolBlock(sleep.conversationId, "tool_result", sleep.toolCallId);
}

export function formatElapsedDuration(durationMs: number): string {
  const clamped = Math.max(0, Math.round(durationMs));
  if (clamped < 1_000) return `${clamped}ms`;
  const totalSeconds = clamped / 1_000;
  if (totalSeconds < 60) return `${Number(totalSeconds.toFixed(totalSeconds < 10 ? 2 : 1))}s`;
  const totalWholeSeconds = Math.floor(totalSeconds);
  const days = Math.floor(totalWholeSeconds / 86_400);
  const hours = Math.floor((totalWholeSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalWholeSeconds % 3_600) / 60);
  const seconds = totalWholeSeconds % 60;
  return [
    days ? `${days}d` : "",
    hours ? `${hours}h` : "",
    minutes ? `${minutes}m` : "",
    seconds ? `${seconds}s` : "",
  ].filter(Boolean).join(" ");
}

function deferredSleepOutput(sleep: DeferredChronoSleep): string {
  const resumedAt = sleep.resumedAt ?? Date.now();
  const elapsed = formatElapsedDuration(resumedAt - sleep.startedAt);
  const requested = formatElapsedDuration(sleep.durationMs);
  if (sleep.wait) {
    if (sleep.resumeReason === "user_message" || sleep.resumeReason === "user_stop") {
      return JSON.stringify({
        task_id: sleep.wait.taskId,
        status: sleep.resumeReason === "user_stop" ? "wait_cancelled" : "wait_interrupted",
        reason: sleep.resumeReason === "user_message" && sleep.resumedByReplay === true ? "user_replay" : sleep.resumeReason,
        elapsed,
        max_wait: sleep.wait.maxWait,
      });
    }
    return sleep.wait.output ?? JSON.stringify({
      task_id: sleep.wait.taskId, status: "wait_limit_reached", max_wait: sleep.wait.maxWait,
    });
  }
  if (sleep.resumeReason === "elapsed" && sleep.taskWake) return backgroundTaskWakeText(elapsed, requested, sleep.taskWake);
  if (sleep.resumeReason === "user_stop") return `Sleep cancelled after ${elapsed} because the user stopped the goal (requested ${requested}). Do not resume autonomous goal work.`;
  if (sleep.resumeReason === "user_message" && sleep.resumedByReplay === true) {
    return `Sleep interrupted after ${elapsed} because the user requested a replay (requested ${requested}).`;
  }
  return sleep.resumeReason === "user_message"
    ? `Sleep interrupted after ${elapsed} because the user sent a message (requested ${requested}).`
    : `Sleep finished after ${elapsed} (requested ${requested}).`;
}

function sleepReceipt(sleep: DeferredChronoSleep): DeferredChronoSleep {
  const copy = structuredClone(sleep);
  sleepReceipts.set(copy, sleep);
  return copy;
}

function removeDeferredSleep(sleep: DeferredChronoSleep): void {
  if (!deferredSleeps.delete(sleep.id)) return;
  stopDeferredWait(sleep.id);
  publishDeferredSleep(sleep, false);
  persist();
  armTimer();
}

/**
 * The replay that accepted an earlier wake can suspend again. A crash may
 * leave both records in insertion order, even if the second call was never
 * committed. Stop can also arrive before the previous owner retires its
 * record. At either boundary only the last committed call needs a result.
 */
function reconcileSleepHandoff(conversationId: string, stopping = false): void {
  if (!stopping && !restoredSleepHandoffs.has(conversationId)) return;
  const chain = [...deferredSleeps.values()].filter(sleep => sleep.conversationId === conversationId);
  while (chain.length > 1) {
    const next = chain.pop()!;
    const latest = latestChronoBlock(next);
    if (latest === "tool_use" || (next.state === "resuming" && latest === "tool_result")) {
      for (const prior of chain) removeDeferredSleep(prior);
      break;
    }
    removeDeferredSleep(next);
  }
  restoredSleepHandoffs.delete(conversationId);
}

function stopDeferredWait(id: string): void {
  deferredWaitControllers.get(id)?.abort();
  deferredWaitControllers.delete(id);
}

/** Daemon-owned: no provider socket is held open. Task targets are event-driven; unit targets poll systemctl. */
function watchDeferredWait(sleep: DeferredChronoSleep): void {
  if (!started || !waitSubscriptionsEnabled || !sleep.wait || sleep.state !== "sleeping" || sleep.wait.output !== undefined
      || deferredWaitControllers.has(sleep.id)) return;
  const controller = new AbortController();
  deferredWaitControllers.set(sleep.id, controller);
  const save = (output: string, isError: boolean, endedAt: number) => {
    const current = deferredSleeps.get(sleep.id);
    if (!started || controller.signal.aborted || current?.state !== "sleeping" || !current.wait) return;
    // A completion after the safety deadline must not turn a timeout into success.
    if (endedAt <= current.dueAt) {
      current.wait.output = output;
      current.wait.isError = isError;
      current.wait.endedAt = endedAt;
      persist();
    }
    armTimer();
  };
  // A failed state write must not be recorded as the waited task's failure.
  runDetached(`deferred wait ${sleep.id}`, waitForChronoWaitTarget(sleep.wait.taskId, controller.signal, sleep.wait.ownerConversationId)
    .then(
      completed => save(completed.output, false, completed.endedAt),
      err => {
        if (!controller.signal.aborted) save(err instanceof Error ? err.message : String(err), true, Date.now());
      },
    )
    .finally(() => {
      if (deferredWaitControllers.get(sleep.id) === controller) deferredWaitControllers.delete(sleep.id);
    }));
}

/** One of a conversation's own background tasks finishing ends its suspended sleep, as a subagent's completion does. */
function wakeDeferredSleepsOnTaskEnd(conversationId: string, task: CompletedConversationTask): void {
  if (!started) return;
  let woken = false;
  for (const sleep of deferredSleeps.values()) {
    if (sleep.conversationId !== conversationId || sleep.state !== "sleeping" || sleep.wait || sleep.taskWake) continue;
    if (task.endedAt < sleep.startedAt) continue;
    const endedAt = Math.min(task.endedAt, Date.now());
    if (endedAt > sleep.dueAt) continue;
    sleep.taskWake = {
      id: task.id, title: task.title, endedAt,
      ...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {}),
      ...(task.signal !== undefined ? { signal: task.signal } : {}),
    };
    woken = true;
  }
  if (!woken) return;
  persist();
  armTimer();
}

/**
 * Persist a long sleep/wait before returning control to the agent loop. The matching
 * assistant tool_use is committed immediately afterward; resume paths verify it
 * exists before ever appending a tool_result, which safely prunes an orphan if
 * the daemon dies in that narrow interval.
 */
export function deferChronoSleep(input: DeferChronoSleepInput): { sleep?: DeferredChronoSleep; error?: string } {
  if (!convStore.hasConversation(input.conversationId)) {
    return { error: `Conversation ${input.conversationId} not found.` };
  }
  if (!input.toolCallId.trim()) return { error: "Chrono suspension requires a tool call id." };
  if (!Number.isSafeInteger(input.durationMs) || input.durationMs <= LONG_CHRONO_SLEEP_THRESHOLD_MS) {
    return { error: "Only Chrono sleeps/waits longer than five minutes can be deferred." };
  }
  const existing = [...deferredSleeps.values()].find((sleep) =>
    sleep.conversationId === input.conversationId && sleep.state === "sleeping"
  );
  if (existing) return { error: `Conversation already has a deferred Chrono sleep/wait: ${existing.id}` };
  // If we crash before committing tool_use, a completed earlier call
  // with this provider id must not count as evidence of the new one.
  const transcript = convStore.getCached(input.conversationId)?.messages;
  const sleep: DeferredChronoSleep = {
    ...(transcript ? { firstResultSequence: storedMessageCount(transcript) } : {}),
    id: chronoCallTaskId(input.wait ? "wait" : "sleep", input.toolCallId),
    conversationId: input.conversationId,
    toolCallId: input.toolCallId,
    startedAt: input.startedAt,
    dueAt: input.startedAt + input.durationMs,
    durationMs: input.durationMs,
    state: "sleeping",
    ...(input.wait ? { wait: { ...input.wait } } : {}),
  };
  deferredSleeps.set(sleep.id, sleep);
  persist();
  publishDeferredSleep(sleep, true);
  watchDeferredWait(sleep);
  armTimer();
  return { sleep: sleepReceipt(sleep) };
}

export function listDeferredChronoSleeps(conversationId?: string): DeferredChronoSleep[] {
  return [...deferredSleeps.values()]
    .filter((sleep) => !conversationId || sleep.conversationId === conversationId)
    .sort((a, b) => a.dueAt - b.dueAt || a.id.localeCompare(b.id))
    .map((sleep) => structuredClone(sleep));
}

function prepareDeferredSleepResume(
  sleep: DeferredChronoSleep,
  reason: "elapsed" | "user_message" | "user_stop",
  resumedAt: number,
): DeferredChronoSleep | null {
  const latest = latestChronoBlock(sleep);
  if (latest === "previous_result" || !convStore.hasConversation(sleep.conversationId)
      || (latest !== "tool_use" && !convStore.hasToolBlock(sleep.conversationId, "tool_use", sleep.toolCallId, "chrono"))) {
    log("warn", `chrono: dropping orphaned deferred sleep ${sleep.id}; its tool call is not in conversation history`);
    removeDeferredSleep(sleep);
    return null;
  }
  // Polling an active owner must not invalidate its receipt. An actual
  // takeover (interruptDeferredChronoSleep) always replaces the record.
  const resuming: DeferredChronoSleep = sleep.state === "resuming" && sleep.resumeReason === reason && sleep.resumedAt === resumedAt
    ? sleep : { ...sleep, state: "resuming", resumedAt, resumeReason: reason };
  if (reason === "user_message") resuming.retryAt = resumedAt + 30_000;
  else delete resuming.retryAt;
  deferredSleeps.set(resuming.id, resuming);
  stopDeferredWait(resuming.id);
  // Persist wake intent before the tool result. A crash in between retries this
  // exact idempotent attachment and replay on startup.
  persist();
  if (!conversationHasSleepToolResult(resuming, latest)) {
    const appended = convStore.appendMessages(resuming.conversationId, [{
      role: "user",
      content: [{
        type: "tool_result",
        tool_use_id: resuming.toolCallId,
        content: deferredSleepOutput(resuming),
        is_error: reason === "elapsed" && resuming.wait?.isError === true,
      }],
      metadata: null,
    }], { updatedAt: resumedAt });
    if (!appended) throw new Error(`Could not attach deferred Chrono sleep result to ${resuming.conversationId}`);
  }
  publishDeferredSleep(resuming, false);
  armTimer();
  return sleepReceipt(resuming);
}

/** Whether a conversation's turn is suspended in a long sleep or wait that has yet to resume it. A stopped one has ended. */
export function hasPendingDeferredChronoSleep(conversationId: string): boolean {
  for (const sleep of deferredSleeps.values()) {
    if (sleep.conversationId === conversationId && sleep.resumeReason !== "user_stop") return true;
  }
  return false;
}

/** Attach an early result synchronously so an incoming user turn can replay valid history. */
export function interruptDeferredChronoSleep(
  conversationId: string,
  resumedAt = Date.now(),
  by: "message" | "replay" = "message",
): DeferredChronoSleep | null {
  reconcileSleepHandoff(conversationId);
  // A cancel recorded while the conversation was cold, its result still unattached.
  for (const stopped of listDeferredChronoSleeps(conversationId)) {
    if (stopped.state !== "resuming" || stopped.resumeReason !== "user_stop") continue;
    const prepared = prepareDeferredSleepResume(stopped, "user_stop", stopped.resumedAt ?? resumedAt);
    if (prepared) completeDeferredChronoSleepResume(prepared);
  }
  // A sleep that already ended, whose turn then never started (an earlier user
  // turn's preflight, or a replay refused while logged out), is waiting for its
  // retry replay. This turn is that replay: owning the record lets its
  // finalizer retire it instead of chrono replaying again.
  for (const pendingRetry of deferredSleeps.values()) {
    if (pendingRetry.conversationId !== conversationId || pendingRetry.state !== "resuming") continue;
    // A refused append can leave only the wake intent. Repair the result
    // with its original reason and time before admitting another prompt.
    if (!conversationHasSleepToolResult(pendingRetry) && !prepareDeferredSleepResume(
      pendingRetry, pendingRetry.resumeReason ?? "elapsed", pendingRetry.resumedAt ?? resumedAt,
    )) continue;
    // Replace the record even on another user-message retry. A replay held
    // at the startup gate no longer owns this wake or its finalizer.
    const owned: DeferredChronoSleep = {
      ...pendingRetry, resumeReason: "user_message", retryAt: resumedAt + DEFERRED_SLEEP_ACTIVE_RETRY_MS,
    };
    deferredSleeps.set(owned.id, owned);
    persist();
    armTimer();
    return sleepReceipt(owned);
  }
  for (const sleep of [...deferredSleeps.values()]
    .filter((candidate) => candidate.conversationId === conversationId && candidate.state === "sleeping")
    .sort((a, b) => a.startedAt - b.startedAt)) {
    const prepared = prepareDeferredSleepResume(by === "replay" ? { ...sleep, resumedByReplay: true } : sleep, "user_message", resumedAt);
    if (prepared) return prepared;
  }
  return null;
}

/** Retire the exact reservation delivered to this owner, never a successor. */
export function completeDeferredChronoSleepResume(receipt: DeferredChronoSleep): void {
  const sleep = sleepReceipts.get(receipt);
  if (sleep && deferredSleeps.get(sleep.id) === sleep) removeDeferredSleep(sleep);
}

/** User Stop closes the pending tool call without scheduling another model turn. */
export function cancelDeferredChronoSleep(conversationId: string): boolean {
  if (!convStore.needsAsyncLoad(conversationId)) reconcileSleepHandoff(conversationId, true);
  const sleeps = listDeferredChronoSleeps(conversationId);
  for (const sleep of sleeps) {
    // Stop never waits for a load: a cold conversation's result is attached by
    // executeDeferredSleep, which can load it.
    if (convStore.needsAsyncLoad(conversationId)) {
      const { retryAt: _retryAt, ...rest } = sleep;
      const stopped: DeferredChronoSleep = { ...rest, state: "resuming", resumedAt: Date.now(), resumeReason: "user_stop" };
      deferredSleeps.set(stopped.id, stopped);
      stopDeferredWait(stopped.id);
      persist();
      publishDeferredSleep(stopped, false);
      armTimer();
      continue;
    }
    // Persist cancellation before attaching the result. Recovery may repair the
    // result after a crash, but must never replay the cancelled model turn.
    const prepared = prepareDeferredSleepResume(sleep, "user_stop", Date.now());
    if (prepared) completeDeferredChronoSleepResume(prepared);
  }
  return sleeps.length > 0;
}

function commandHardWake(input: CreateScheduleInput | AdoptScheduleInput, adoptedTitle?: string): CommandHardWake {
  const when = input.hardWake?.when ?? "failure";
  return {
    conversationId: input.ownerConversationId,
    when,
    message: input.hardWake?.message?.trim() || (adoptedTitle !== undefined && when === "failure"
      ? `The Chrono automation '${adoptedTitle}' failed. Investigate and recover it.`
      : "Investigate the scheduled command result and take appropriate action."),
    includeOutput: input.hardWake?.includeOutput ?? true,
  };
}

/** Validate a wake and build its schedule without installing it. */
function buildChronoSchedule(input: CreateScheduleInput, now: number): { schedule?: ChronoSchedule; error?: string } {
  const when = parseAt(input.at, input.afterSeconds, now);
  if (when.error || when.value === undefined) return { error: when.error };
  const hasMessage = !!input.message?.trim();
  const hasCommand = !!input.command?.trim();
  if (hasMessage === hasCommand) return { error: "Wake requires exactly one of 'message' or 'command'." };
  if (hasMessage && input.hardWake) return { error: "hard_wake is only valid for command soft-wakes." };
  if (input.hardWake?.when && input.hardWake.when !== "failure" && input.hardWake.when !== "always") {
    return { error: "hard_wake.when must be failure or always." };
  }
  const recurrence = recurrenceFromInput(input.repeat, when.value, input.timezone);
  if (recurrence.error) return { error: recurrence.error };

  let target: ChronoTarget;
  if (hasMessage) {
    target = { kind: "conversation", conversationId: input.ownerConversationId, message: input.message!.trim() };
  } else {
    const safety = evaluateToolCallSafety("bash", { command: input.command! });
    if (!safety.allowed) return { error: formatSafetyBlock(safety) };
    const timeoutSeconds = input.timeoutSeconds ?? 300;
    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0 || timeoutSeconds > 86_400) {
      return { error: "timeout_seconds must be greater than zero and no more than 86400." };
    }
    target = {
      kind: "command",
      command: input.command!.trim(),
      timeoutMs: Math.round(timeoutSeconds * 1000),
      ...(input.hardWake ? { hardWake: commandHardWake(input) } : {}),
    };
  }

  const schedule: ChronoSchedule = {
    id: `chrono:${randomUUID()}`,
    ownerConversationId: input.ownerConversationId,
    title: input.title?.trim() || defaultChronoTitle(input),
    createdAt: now,
    nextAt: when.value,
    ...(recurrence.value ? { recurrence: recurrence.value } : {}),
    target,
    source: "model",
  };
  return { schedule };
}

function installSchedule(schedule: ChronoSchedule): void {
  schedules.set(schedule.id, schedule);
  persist();
  publishSchedule(schedule.ownerConversationId, schedule.id);
}

export function createChronoSchedule(input: CreateScheduleInput, now = Date.now()): { schedule?: ChronoSchedule; error?: string } {
  const built = buildChronoSchedule(input, now);
  if (!built.schedule) return built;
  installSchedule(built.schedule);
  armTimer();
  return { schedule: { ...built.schedule } };
}

/** A new long sleep once it is saved; one that could not be is dropped, so it never wakes the turn that was told of the failure. */
export async function savedSleep(
  created: { sleep?: DeferredChronoSleep; error?: string }, signal?: AbortSignal,
): Promise<{ sleep?: DeferredChronoSleep; error?: string }> {
  const receipt = created.sleep;
  if (!receipt) return created;
  // The executor discards the interrupted call immediately, even while a
  // write is pending. Release only its own still-unaccepted reservation.
  const abort = () => completeDeferredChronoSleepResume(receipt);
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  try {
    await chronoSaved();
    const sleep = sleepReceipts.get(receipt);
    if (!sleep || deferredSleeps.get(sleep.id) !== sleep) return { error: "The Chrono sleep was cancelled or replaced before it was saved." };
    return created;
  } catch (err) {
    abort();
    return { error: `Could not save the Chrono sleep: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

/** A new schedule once it is saved. One that could not be is withdrawn, so nobody counts on it. */
export async function savedSchedule<T extends { schedule?: ChronoSchedule; error?: string }>(created: T): Promise<T | { schedule?: undefined; error: string }> {
  if (!created.schedule) return created;
  try {
    await chronoSaved();
    return created;
  } catch (err) {
    cancelChronoSchedule(created.schedule.id);
    return { error: `Could not save Chrono schedule: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Validate every wake before creating any, so one invalid item leaves nothing
 * scheduled. Items share one `now`, so their after_seconds offsets line up.
 * Pass each result to savedSchedule before reporting it.
 */
export function createChronoSchedules(
  inputs: (CreateScheduleInput | { error: string })[],
  now = Date.now(),
): { invalid: { index: number; error: string }[] } | { results: { schedule?: ChronoSchedule; error?: string }[] } {
  const built = inputs.map((input): ReturnType<typeof buildChronoSchedule> => "error" in input ? input : buildChronoSchedule(input, now));
  const invalid = built.flatMap((result, index) => result.schedule ? [] : [{ index, error: result.error ?? "Could not create Chrono schedule." }]);
  if (invalid.length) return { invalid };
  const results = built.map(({ schedule }) => {
    installSchedule(schedule!);
    return { schedule: { ...schedule! } };
  });
  armTimer();
  return { results };
}

export function installMigratedSchedule(schedule: ChronoSchedule): boolean {
  if (schedules.has(schedule.id)) return false;
  unconfirmedCancellations.delete(schedule.id);
  schedules.set(schedule.id, schedule);
  persist();
  publishSchedule(schedule.ownerConversationId, schedule.id);
  armTimer();
  return true;
}

// Recurrence advances nextAt while keeping the target. A cancellation,
// replacement or reload cannot lend its receipt to another adoption.
const unconfirmedAdoptions = new WeakSet<ChronoTarget>();

async function confirmAdoption(schedule: ChronoSchedule): Promise<{ schedule?: ChronoSchedule; error?: string }> {
  const failed = await chronoSaved({ retryFailed: true }).then(() => null, error => String(error));
  const current = schedules.get(schedule.id);
  if (current?.target !== schedule.target || current.ownerConversationId !== schedule.ownerConversationId) {
    // A one-shot may have become due during the write. Its pending occurrence
    // carries the exact escalation, and cannot run until that save completes.
    const due = pending.get(`${schedule.id}:${schedule.nextAt}`);
    if (!failed && !current && due && due.ownerConversationId === schedule.ownerConversationId
        && isDeepStrictEqual(due.target, schedule.target)) {
      unconfirmedAdoptions.delete(schedule.target);
      return { schedule: { ...structuredClone(schedule), status: "pending" } };
    }
    return { error: `Chrono schedule ${schedule.id} changed or ran while adoption was being saved. Check its current state.` };
  }
  if (failed) {
    return { error: `Adopted ${schedule.id} in memory, but could not confirm the change on disk. It may be lost after restart. Retry the same adoption. ${failed}` };
  }
  unconfirmedAdoptions.delete(schedule.target);
  return { schedule: structuredClone(current) };
}

/**
 * Attach an ownerless daemon command schedule to the active conversation.
 * Adoption is deliberately limited to idle command schedules: conversation
 * wakes already have an owner, and mutating an in-flight occurrence would make
 * its escalation destination timing-dependent.
 */
export async function adoptChronoSchedule(input: AdoptScheduleInput): Promise<{ schedule?: ChronoSchedule; error?: string }> {
  const schedule = schedules.get(input.scheduleId);
  if (!schedule) return { error: `Chrono schedule not found: ${input.scheduleId}` };
  const hardWake = commandHardWake(input, schedule.title);
  if (schedule.ownerConversationId) {
    if (schedule.ownerConversationId === input.ownerConversationId && schedule.target.kind === "command"
        && unconfirmedAdoptions.has(schedule.target)) {
      return isDeepStrictEqual(schedule.target.hardWake, hardWake)
        ? confirmAdoption(schedule)
        : { error: `Adoption of ${schedule.id} is unconfirmed. Retry with the original escalation settings.` };
    }
    return { error: schedule.ownerConversationId === input.ownerConversationId
      ? `Chrono schedule is already owned by this conversation: ${input.scheduleId}`
      : `Chrono schedule is owned by another conversation: ${input.scheduleId}` };
  }
  if (schedule.target.kind !== "command") {
    return { error: "Only ownerless command schedules can be adopted." };
  }
  if ([...pending.values()].some(occurrence => occurrence.scheduleId === schedule.id)) {
    return { error: "Chrono schedule is currently running or pending; retry after this occurrence finishes." };
  }

  const adopted: ChronoSchedule = {
    ...schedule,
    ownerConversationId: input.ownerConversationId,
    source: "model",
    target: { ...schedule.target, hardWake },
  };
  unconfirmedAdoptions.add(adopted.target);
  schedules.set(adopted.id, adopted);
  persist();
  publishSchedule(adopted.ownerConversationId, adopted.id);
  armTimer();
  return confirmAdoption(adopted);
}

export function listChronoSchedules(ownerConversationId?: string): ChronoSchedule[] {
  const entries: ChronoSchedule[] = [...schedules.values()].map(schedule => ({ ...schedule, status: "scheduled" }));
  for (const occurrence of pending.values()) {
    if (schedules.has(occurrence.scheduleId)) continue;
    entries.push({
      id: occurrence.scheduleId,
      ...(occurrence.ownerConversationId ? { ownerConversationId: occurrence.ownerConversationId } : {}),
      title: occurrence.title,
      createdAt: occurrence.dueAt,
      nextAt: occurrence.dueAt,
      target: structuredClone(occurrence.target),
      source: occurrence.source,
      status: processing.has(occurrence.id) ? "running" : "pending",
    });
  }
  return entries
    .filter(schedule => !ownerConversationId || schedule.ownerConversationId === ownerConversationId)
    .sort((a, b) => a.nextAt - b.nextAt || a.id.localeCompare(b.id))
    .map(schedule => structuredClone(schedule));
}

/** Include one-shots waiting in the queue and cancellations the owner can retry. */
export function cancellableChronoScheduleIds(conversationId: string): string[] {
  const ids = new Set(listChronoSchedules(conversationId).map(schedule => schedule.id));
  for (const entry of convStore.listInternalQueuedMessages()) {
    if (entry.convId === conversationId && entry.automation?.sourceId
        && (entry.automation.kind === "chrono_wake" || entry.automation.kind === "chrono_hard_wake")) ids.add(entry.automation.sourceId);
  }
  for (const [id, receipt] of unconfirmedCancellations) if (receipt.owner === conversationId) ids.add(id);
  return [...ids];
}

/** A claimed prompt may already be at the provider, even while it still appears in the queue. */
async function withdrawQueuedWake(queueId: string, conversationId: string, scheduleId: string): Promise<boolean> {
  if (convStore.storingTakenMessage(queueId)) return false;
  let stored: Promise<void> | false | undefined;
  const changed = await convStore.tryChangeQueuedInput(queueId, () => {
    const entry = convStore.getQueuedMessageById(queueId);
    if (entry?.convId !== conversationId || entry.automation?.sourceId !== scheduleId
        || (entry.automation.kind !== "chrono_wake" && entry.automation.kind !== "chrono_hard_wake")) return false;
    stored = convStore.pullBackQueuedMessage(queueId, () => undefined, confirmQueuedWakeReceipt);
    return !!stored;
  });
  await stored;
  return changed;
}

type ChronoCancellation = { cancelled?: { id: string; title: string }; error?: string; warning?: string };

/** Stop future occurrences immediately, then confirm the schedule and each queued withdrawal independently. */
export async function cancelOwnedChronoSchedules(ids: string[], owner: string): Promise<ChronoCancellation[]> {
  const attempts = ids.map(id => {
    const failed = unconfirmedCancellations.get(id);
    const retry = failed?.owner === owner ? failed : undefined;
    const scheduled = retry?.scheduled ?? (schedules.get(id)?.ownerConversationId === owner);
    const withdrawals = new Map<string, Promise<boolean>>();
    const current = cancelSchedule(id, owner, entries => {
      for (const entry of entries) withdrawals.set(entry.id, withdrawQueuedWake(entry.id, entry.convId, id));
    });
    const result = retry ? { cancelled: retry.cancelled } : current;
    return { id, scheduled, result, retry, keys: [...withdrawals.keys()], stored: Promise.allSettled(withdrawals.values()) };
  });
  const retryFailed = attempts.some(attempt => attempt.retry);
  const saveError = await chronoSaved({ retryFailed }).then(() => null, error => String(error));
  return Promise.all(attempts.map(async ({ id, scheduled, result, stored, retry, keys }) => {
    const receipts = await stored;
    if (!result.cancelled) return result;
    const missed = new Set(retry?.missed);
    for (const [index, receipt] of receipts.entries()) {
      if (receipt.status === "fulfilled" && receipt.value) missed.delete(keys[index]);
      else missed.add(keys[index]);
    }
    if (saveError) {
      if (unconfirmedCancellations.get(id) === retry && !schedules.has(id) && convStore.hasConversation(owner)) {
        unconfirmedCancellations.set(id, { owner, cancelled: result.cancelled, scheduled, missed });
      }
      const queued = missed.size ? " A queued wake may still arrive." : "";
      return { error: `Could not confirm cancellation of ${id} on disk. It may run after restart.${queued} ${saveError}` };
    }
    if (retry && unconfirmedCancellations.get(id) === retry) unconfirmedCancellations.delete(id);
    const failure = receipts.find(receipt => receipt.status === "rejected");
    const warning = failure
      ? `A queued wake for ${id} may still arrive because its removal failed. ${String(failure.reason)}`
      : receipts.some(receipt => receipt.status === "fulfilled" && !receipt.value)
        ? `A wake for ${id} could not be recalled and may still arrive.`
        : missed.size ? `A wake for ${id} may already have arrived before the retry.` : undefined;
    if (!warning) return result;
    return scheduled ? { ...result, warning } : { error: warning };
  }));
}

export function cancelChronoSchedule(id: string, ownerConversationId?: string): ChronoCancellation {
  return cancelSchedule(id, ownerConversationId, entries => convStore.removeQueuedMessagesById(entries.map(entry => entry.id)));
}

function cancelSchedule(
  id: string,
  ownerConversationId: string | undefined,
  withdraw: (entries: { id: string; convId: string }[]) => void,
): ChronoCancellation {
  const foundSchedule = schedules.get(id);
  const schedule = foundSchedule && (!ownerConversationId || foundSchedule.ownerConversationId === ownerConversationId)
    ? foundSchedule
    : undefined;
  const occurrences = [...pending.values()].filter(item => item.scheduleId === id
    && (!ownerConversationId || item.ownerConversationId === ownerConversationId));
  // A wake that already fired into a busy conversation waits in its queue
  // until a tool boundary or the turn's end; cancelling must withdraw it too.
  const queuedWakes = convStore.listInternalQueuedMessages().filter(entry =>
    (entry.automation?.kind === "chrono_wake" || entry.automation?.kind === "chrono_hard_wake")
    && entry.automation.sourceId === id
    && (!ownerConversationId || schedule || occurrences.length > 0 || entry.convId === ownerConversationId));
  if (!schedule && occurrences.length === 0 && queuedWakes.length === 0) return { error: `Chrono schedule not found: ${id}` };
  if (!schedule && occurrences.length === 0) {
    withdraw(queuedWakes);
    return { cancelled: { id, title: defaultChronoTitle({ message: queuedWakes[0]!.text.replace(/^\[chrono [^\n]*\n/, "") }) } };
  }
  if (schedule) schedules.delete(id);
  for (const occurrence of occurrences) {
    pending.delete(occurrence.id);
    activeCommandControllers.get(occurrence.id)?.abort("Chrono schedule cancelled");
  }
  persist();
  for (const occurrence of occurrences) protectQueuedWake(occurrence);
  // Cancellation can race the startup receipt check. Gate the queue edit
  // only once the matching outbox removal has a save to wait for.
  if (queuedWakes.length > 0) withdraw(queuedWakes);
  publishSchedule(schedule?.ownerConversationId ?? occurrences[0].ownerConversationId, id);
  armTimer();
  return { cancelled: { id, title: schedule?.title ?? occurrences[0].title } };
}

export function cancelChronoSchedulesForConversation(conversationId: string): number {
  for (const [id, receipt] of unconfirmedCancellations) {
    if (receipt.owner === conversationId) unconfirmedCancellations.delete(id);
  }
  const ids = new Set<string>();
  for (const schedule of schedules.values()) {
    if (schedule.ownerConversationId === conversationId
      || (schedule.target.kind === "conversation" && schedule.target.conversationId === conversationId)) ids.add(schedule.id);
  }
  for (const occurrence of pending.values()) {
    if (occurrence.ownerConversationId === conversationId
      || (occurrence.target.kind === "conversation" && occurrence.target.conversationId === conversationId)) ids.add(occurrence.scheduleId);
  }
  for (const id of ids) cancelChronoSchedule(id);
  restoredSleepHandoffs.delete(conversationId);
  let deferredCount = 0;
  for (const sleep of [...deferredSleeps.values()]) {
    if (sleep.conversationId !== conversationId) continue;
    removeDeferredSleep(sleep);
    deferredCount++;
  }
  return ids.size + deferredCount;
}

/** Abort active commands before their owner's workspace is moved. Durable schedules remain until deletion commits. */
export function quiesceChronoCommandsForConversation(conversationId: string): number {
  let stopped = 0;
  for (const [occurrenceId, controller] of activeCommandControllers) {
    if (pending.get(occurrenceId)?.ownerConversationId !== conversationId) continue;
    controller.abort("Conversation is being deleted");
    stopped++;
  }
  return stopped;
}

type WakeReceipt = { queueId: string; convId: string; scheduleId: string; kind: "chrono_wake" | "chrono_hard_wake" };
const unconfirmedWakes = new Map<string, WakeReceipt>();

function wakeReceipt(occurrence: PendingOccurrence): WakeReceipt | undefined {
  const target = occurrence.target;
  if (target.kind === "conversation") {
    return { queueId: occurrence.id, convId: target.conversationId, scheduleId: occurrence.scheduleId, kind: "chrono_wake" };
  }
  if (target.hardWake) {
    return { queueId: `${occurrence.id}:hard-wake`, convId: target.hardWake.conversationId,
      scheduleId: occurrence.scheduleId, kind: "chrono_hard_wake" };
  }
}

function matchesWake(receipt: WakeReceipt, entry: QueuedMessage | undefined): boolean {
  return entry?.id === receipt.queueId && entry.convId === receipt.convId
    && entry.automation?.kind === receipt.kind && entry.automation.sourceId === receipt.scheduleId;
}

/** Until the outbox removal reaches disk, withdrawing the queue entry can
 * erase the only evidence of delivery and let boot enqueue another copy. */
function protectQueuedWake(occurrence: PendingOccurrence): void {
  const receipt = wakeReceipt(occurrence);
  if (!receipt || !matchesWake(receipt, convStore.getQueuedMessageById(receipt.queueId))) return;
  unconfirmedWakes.set(receipt.queueId, receipt);
  void chronoSaved().then(() => {
    if (unconfirmedWakes.get(receipt.queueId) === receipt) unconfirmedWakes.delete(receipt.queueId);
  }, () => { /* A withdrawal will retry the save. */ });
}

/** The queue entry is already durable. On startup its occurrence may
 * still be waiting for a transcript lookup, or for the next retry tick. */
export function queuedWakeBeforeWithdrawal(entry: QueuedMessage): Promise<void> | undefined {
  const kind = entry.automation?.kind;
  if (kind !== "chrono_wake" && kind !== "chrono_hard_wake") return;
  if (!started) throw new Error("Chrono is not running yet. Retry removing this wake after startup.");
  const occurrence = pending.get(kind === "chrono_wake" ? entry.id : entry.id.replace(/:hard-wake$/, ""));
  if (occurrence) {
    const receipt = wakeReceipt(occurrence);
    if (receipt && matchesWake(receipt, entry)) {
      pending.delete(occurrence.id);
      persist();
      protectQueuedWake(occurrence);
      publishSchedule(occurrence.ownerConversationId, occurrence.scheduleId);
      armTimer();
    }
  }
  return confirmQueuedWakeReceipt(entry);
}

function confirmQueuedWakeReceipt(entry: QueuedMessage): Promise<void> | undefined {
  const receipt = unconfirmedWakes.get(entry.id);
  if (!receipt || !matchesWake(receipt, entry)) return;
  return chronoSaved({ retryFailed: true }).then(() => {
    if (unconfirmedWakes.get(entry.id) === receipt) unconfirmedWakes.delete(entry.id);
  }, error => {
    throw new Error(`Cannot confirm this wake on disk. Check the queue and retry after storage recovers. ${String(error)}`);
  });
}

/** Older versions could store an escalation before the command result that caused it. */
async function hardWakeProvesCompletion(occurrence: PendingOccurrence, target: CommandHardWake): Promise<boolean> {
  const queueEntryId = `${occurrence.id}:hard-wake`;
  const queued = convStore.getQueuedMessageById(queueEntryId);
  if (queued?.convId === target.conversationId && queued.automation?.kind === "chrono_hard_wake"
      && queued.automation.sourceId === occurrence.scheduleId) return true;
  return convStore.askOffThread("hasMessageMetadata", target.conversationId, {
    queueEntryId, "automation.kind": "chrono_hard_wake", "automation.sourceId": occurrence.scheduleId,
  }, { since: occurrence.dueAt });
}

async function enqueueWake(occurrence: PendingOccurrence, conversationId: string, text: string): Promise<void> {
  const hardWake = occurrence.target.kind === "command";
  const queueId = hardWake ? `${occurrence.id}:hard-wake` : occurrence.id;
  if (await convStore.queueEntryDelivered(conversationId, queueId, occurrence.dueAt)) return;
  // A visible hard wake must never get ahead of the recorded command result.
  if (hardWake) await chronoSaved();
  // Check and insert in one turn of the event loop. Cancellation either removes
  // the pending occurrence before this check or finds the wake in the queue.
  if (pending.get(occurrence.id) !== occurrence || !convStore.hasConversation(conversationId) || convStore.getQueuedMessageById(queueId)) return;
  await convStore.pushQueuedMessage(
    conversationId,
    text,
    "next-turn",
    undefined,
    null,
    undefined,
    queueId,
    undefined,
    { kind: hardWake ? "chrono_hard_wake" : "chrono_wake", sourceId: occurrence.scheduleId },
  );
}

function capOutput(output: string): string {
  if (output.length <= MAX_COMMAND_OUTPUT_IN_WAKE) return output;
  return `${output.slice(0, MAX_COMMAND_OUTPUT_IN_WAKE)}\n… [truncated]`;
}

async function enqueueHardWake(occurrence: PendingOccurrence, hardWake: CommandHardWake, failed: boolean, output: string): Promise<void> {
  if (hardWake.when !== "always" && !failed) return;
  if (!convStore.hasConversation(hardWake.conversationId)) {
    log("warn", `chrono: cannot hard-wake missing conversation ${hardWake.conversationId} for ${occurrence.id}`);
    return;
  }
  const status = failed ? "failed or reported an escalation condition" : "completed";
  const text = [
    `[chrono hard wake: ${occurrence.scheduleId}]`,
    `Scheduled command ${status}.`,
    `Task: ${occurrence.title}`,
    `Due: ${new Date(occurrence.dueAt).toISOString()}`,
    hardWake.message,
    ...(hardWake.includeOutput ? ["", "Command output:", capOutput(output || "(no output)")] : []),
  ].join("\n");
  await enqueueWake(occurrence, hardWake.conversationId, text);
}

async function executeOccurrence(occurrence: PendingOccurrence): Promise<void> {
  if (processing.has(occurrence.id)) return;
  processing.add(occurrence.id);
  if (occurrence.target.kind === "command") {
    runningCommands.set(occurrence.id, Date.now());
    publishSchedule(occurrence.ownerConversationId, occurrence.scheduleId);
  }
  try {
    if (occurrence.source === "model" && occurrence.ownerConversationId && !convStore.hasConversation(occurrence.ownerConversationId)) {
      log("warn", `chrono: dropping ${occurrence.id}; its owning conversation no longer exists`);
      pending.delete(occurrence.id);
      persist();
      return;
    }
    if (occurrence.target.kind === "conversation") {
      if (!convStore.hasConversation(occurrence.target.conversationId)) {
        log("warn", `chrono: dropping wake ${occurrence.id}; conversation ${occurrence.target.conversationId} no longer exists`);
      } else {
        const text = `[chrono wake: ${occurrence.scheduleId}]\n${occurrence.target.message}`;
        await enqueueWake(occurrence, occurrence.target.conversationId, text);
      }
    } else {
      let { output, failed } = occurrence.commandResult ?? { output: "", failed: false };
      if (!occurrence.commandResult) {
        if (occurrence.target.hardWake && restoredCommands.has(occurrence)) {
          const completed = await hardWakeProvesCompletion(occurrence, occurrence.target.hardWake);
          if (!started || pending.get(occurrence.id) !== occurrence) return;
          if (completed) {
            pending.delete(occurrence.id);
            persist();
            protectQueuedWake(occurrence);
            return;
          }
        }
        const safety = evaluateToolCallSafety("bash", { command: occurrence.target.command });
        if (!safety.allowed) {
          output = formatSafetyBlock(safety);
          failed = true;
        } else {
          const controller = new AbortController();
          activeCommandControllers.set(occurrence.id, controller);
          let timedOut = false;
          const commandTarget = occurrence.target;
          const timeout = setTimeout(() => {
            timedOut = true;
            controller.abort(`Chrono command timed out after ${commandTarget.timeoutMs}ms`);
          }, Math.min(commandTarget.timeoutMs, MAX_TIMER_MS));
          let result: Awaited<ReturnType<typeof executeBashBackgroundable>>;
          try {
            result = await executeBashBackgroundable({
              command: `export CHRONO_OCCURRENCE_ID=${occurrence.id};\n${commandTarget.command}`,
              // Chrono's controller owns the real deadline and kills the whole
              // process group. Keep Bash's spawn timeout later so its one-hour
              // default cannot terminate long soft-wakes first.
              timeout_seconds: commandTarget.timeoutMs / 1_000 + 60,
              max_output_chars: 12_000,
            }, controller.signal, undefined, occurrence.ownerConversationId ? {
              conversationId: occurrence.ownerConversationId,
              cwd: ensureConversationWorkspace(occurrence.ownerConversationId),
            } : { cwd: agentWorkingDirectory() });
          } finally {
            clearTimeout(timeout);
            activeCommandControllers.delete(occurrence.id);
          }
          // Cancellation can arrive while an already timed-out command collects its output.
          if (pending.get(occurrence.id) !== occurrence) return;
          if (controller.signal.aborted && !timedOut) {
            throw new Error("Scheduled command interrupted before completion");
          }
          output = result.output;
          failed = result.isError || timedOut;
        }
        occurrence.commandResult = { failed, output };
        delete occurrence.retryAt;
        persist();
      }
      if (failed) log("warn", `chrono: soft wake ${occurrence.scheduleId} failed: ${capOutput(output)}`);
      else log("info", `chrono: soft wake ${occurrence.scheduleId} completed`);
      if (occurrence.target.hardWake) await enqueueHardWake(occurrence, occurrence.target.hardWake, failed, output);
    }
    if (pending.get(occurrence.id) !== occurrence) return;
    pending.delete(occurrence.id);
    persist();
    protectQueuedWake(occurrence);
  } catch (err) {
    // Cancellation removes the outbox entry, even during an async delivery check.
    if (pending.get(occurrence.id) !== occurrence) return;
    // A shutdown interrupting a command is expected (it re-runs after boot), not an error.
    const interrupted = err instanceof Error && err.message === "Scheduled command interrupted before completion";
    log(interrupted ? "info" : "error", `chrono: occurrence ${occurrence.id} ${interrupted ? "interrupted; will run again" : "failed"}: ${err instanceof Error ? err.message : String(err)}`);
    // Keep the durable outbox entry for retry after a short delay/restart.
    occurrence.retryAt = Date.now() + 5_000;
    persist();
  } finally {
    processing.delete(occurrence.id);
    runningCommands.delete(occurrence.id);
    activeCommandControllers.delete(occurrence.id);
    publishSchedule(occurrence.ownerConversationId, occurrence.scheduleId);
    armTimer();
  }
}

async function executeDeferredSleep(sleep: DeferredChronoSleep): Promise<void> {
  if (processingSleeps.has(sleep.id)) return;
  processingSleeps.add(sleep.id);
  try {
    // Attaching the result needs the conversation loaded: after a restart it is cold.
    if (convStore.needsAsyncLoad(sleep.conversationId)) await convStore.getAsync(sleep.conversationId);
    reconcileSleepHandoff(sleep.conversationId);
    // A wait's target may have finished in time without its subscription seeing
    // it: a deadline that passed while the daemon was down comes due at boot first.
    const unresolved = (item: DeferredChronoSleep | undefined) => item?.state === "sleeping" && item.wait?.output === undefined ? item.wait : undefined;
    const wait = unresolved(deferredSleeps.get(sleep.id));
    const finished = wait ? await checkChronoWaitTarget(wait.taskId, wait.ownerConversationId).catch(() => null) : null;
    const current = deferredSleeps.get(sleep.id);
    if (!current) return;
    const stillWaiting = unresolved(current);
    if (finished && stillWaiting && finished.endedAt <= current.dueAt) {
      Object.assign(stillWaiting, { output: finished.output, isError: false, endedAt: finished.endedAt });
    }
    // Task completion may happen before the agent commits the assistant
    // tool_use and closes its provider turn. Do not prune it as an orphan or
    // launch a competing replay during that narrow handoff. A user turn
    // still owns its early wake until its finalizer runs. Even attaching
    // that result again could answer the next call with a reused id.
    if ((current.state === "sleeping" || current.resumeReason === "user_message") && convStore.isStreaming(current.conversationId)) {
      current.retryAt = Date.now() + (current.state === "sleeping" ? 100 : DEFERRED_SLEEP_ACTIVE_RETRY_MS);
      persist();
      return;
    }
    const prepared = current.state === "sleeping"
      ? prepareDeferredSleepResume(current, "elapsed", current.wait?.endedAt ?? current.taskWake?.endedAt ?? Math.max(Date.now(), current.dueAt))
      : prepareDeferredSleepResume(
          current,
          current.resumeReason ?? "elapsed",
          current.resumedAt ?? Math.max(Date.now(), current.dueAt),
        );
    if (!prepared) return;
    if (prepared.resumeReason === "user_stop") {
      removeDeferredSleep(prepared);
      deferredSleepCancelledListener?.(prepared.conversationId);
      return;
    }
    if (!deferredSleepReadyListener) {
      throw new Error("Deferred Chrono sleep replay runtime is not configured");
    }
    const record = deferredSleeps.get(prepared.id);
    if (!record) return;
    const stillPending = () => deferredSleeps.get(prepared.id) === record;
    try {
      await deferredSleepReadyListener(prepared, stillPending);
    } catch (err) {
      if (stillPending()) throw err;
      return;
    }
    if (stillPending()) removeDeferredSleep(record);
  } catch (err) {
    log("error", `chrono: deferred sleep ${sleep.id} failed to resume: ${err instanceof Error ? err.message : String(err)}`);
    const latest = deferredSleeps.get(sleep.id);
    if (latest) {
      // A failed transcript read before preparation still needs its original
      // wait target and task. Only preparation marks a wake as resuming.
      latest.retryAt = Date.now() + 5_000;
      deferredSleeps.set(latest.id, latest);
      persist();
    }
  } finally {
    processingSleeps.delete(sleep.id);
    armTimer();
  }
}

async function processPendingAndDue(now = Date.now()): Promise<void> {
  if (!started || processingDue) return;
  processingDue = true;
  clearTimer();
  try {
    for (const schedule of [...schedules.values()]) {
      if (schedule.nextAt > now) continue;
      const missingConversationTarget = schedule.target.kind === "conversation" && !convStore.hasConversation(schedule.target.conversationId);
      const missingModelOwner = schedule.source === "model" && schedule.ownerConversationId && !convStore.hasConversation(schedule.ownerConversationId);
      if (missingConversationTarget || missingModelOwner) {
        schedules.delete(schedule.id);
        publishSchedule(schedule.ownerConversationId, schedule.id);
        log("warn", `chrono: cancelled ${schedule.id}; its conversation no longer exists`);
        continue;
      }
      const alreadyPending = [...pending.values()].some(item => item.scheduleId === schedule.id);
      if (!alreadyPending) {
        const occurrence: PendingOccurrence = {
          id: `${schedule.id}:${schedule.nextAt}`,
          scheduleId: schedule.id,
          title: schedule.title,
          dueAt: schedule.nextAt,
          ...(schedule.ownerConversationId ? { ownerConversationId: schedule.ownerConversationId } : {}),
          target: structuredClone(schedule.target),
          ...(schedule.source ? { source: schedule.source } : {}),
        };
        pending.set(occurrence.id, occurrence);
      }
      let nextAt: number | null;
      try {
        nextAt = nextOccurrence(schedule, now);
      } catch (err) {
        log("error", `chrono: cancelling invalid recurrence ${schedule.id}: ${err instanceof Error ? err.message : String(err)}`);
        nextAt = null;
      }
      if (nextAt === null) schedules.delete(schedule.id);
      else schedules.set(schedule.id, { ...schedule, nextAt });
      publishSchedule(schedule.ownerConversationId, schedule.id);
    }
    persist();
    // What is about to run must be on disk first: a crash runs it again, never loses it.
    await chronoSaved();
    if (!started) return;
    for (const occurrence of pending.values()) {
      if (waitingForBoot(occurrence)) continue;
      if ((occurrence.retryAt ?? 0) <= now) runDetached(`occurrence ${occurrence.id}`, executeOccurrence(occurrence));
    }
    for (const sleep of deferredSleeps.values()) {
      const readyAt = deferredSleepReadyAt(sleep);
      if (readyAt <= now) runDetached(`deferred sleep ${sleep.id}`, executeDeferredSleep(sleep));
    }
  } catch (err) {
    log("error", `chrono: processing due work failed: ${err instanceof Error ? err.message : String(err)}`);
    failureBackoffUntil = Date.now() + FAILURE_BACKOFF_MS;
  } finally {
    processingDue = false;
    armTimer();
  }
}

export function configureChronoService(
  listener: ConversationChanged | null,
  sleepReadyListener: DeferredSleepReady | null = null,
  sleepCancelledListener: ConversationChanged | null = null,
): void {
  changedListener = listener;
  deferredSleepReadyListener = sleepReadyListener;
  deferredSleepCancelledListener = sleepCancelledListener;
}

/** Attach recovered wait targets only after the daemon has rebuilt its task catalog. */
export function resumeDeferredChronoWaits(): void {
  waitSubscriptionsEnabled = true;
  for (const sleep of deferredSleeps.values()) watchDeferredWait(sleep);
}

export async function startChronoService(options: {
  deferWaitSubscriptions?: boolean;
  waitForBootNetwork?: (signal: AbortSignal) => Promise<void>;
} = {}): Promise<number> {
  if (started) return schedules.size;
  load();
  started = true;
  const through = Date.now();
  if (options.waitForBootNetwork && (
    [...pending.values()].some(o => o.target.kind === "command" && !o.commandResult && o.dueAt <= through)
    || [...schedules.values()].some(s => s.target.kind === "command" && s.nextAt <= through)
  )) {
    // Keep the occurrence in the normal cancellable outbox. Neither a
    // command's running time nor its deadline starts until actual launch.
    const controller = new AbortController();
    bootWait = { through, controller };
    runDetached("waiting for boot", options.waitForBootNetwork(controller.signal).finally(() => {
      if (bootWait?.controller !== controller) return;
      bootWait = null;
      armTimer();
    }));
  }
  waitSubscriptionsEnabled = !options.deferWaitSubscriptions;
  unregisterConversationRemoving ??= onConversationRemoving(quiesceChronoCommandsForConversation);
  unregisterConversationRemoval ??= onConversationRemoved(cancelChronoSchedulesForConversation);
  unregisterBackgroundTaskEnded ??= onBackgroundTaskEnded(wakeDeferredSleepsOnTaskEnd);
  let pruned = false;
  for (const schedule of [...schedules.values()]) {
    const conversationId = schedule.target.kind === "conversation"
      ? schedule.target.conversationId
      : schedule.source === "model" ? schedule.ownerConversationId : undefined;
    if (conversationId && !convStore.hasConversation(conversationId)) {
      schedules.delete(schedule.id);
      pruned = true;
    }
  }
  for (const sleep of [...deferredSleeps.values()]) {
    if (!convStore.hasConversation(sleep.conversationId)) {
      deferredSleeps.delete(sleep.id);
      restoredSleepHandoffs.delete(sleep.conversationId);
      pruned = true;
    }
  }
  if (pruned) persist();
  try {
    const { migrateLegacyCronJobs } = await import("./chrono-migration");
    const migrated = await migrateLegacyCronJobs();
    if (migrated > 0) log("info", `chrono: migrated ${migrated} legacy cron job(s)`);
  } catch (err) {
    log("error", `chrono: legacy cron migration failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  publishAllSchedules();
  publishAllDeferredSleeps();
  // Finished runners are restored before Chrono subscribes. In particular an
  // exec session never sends a separate completion prompt to wake its owner.
  if (deferredSleeps.size) {
    for (const task of recentBackgroundTaskCompletions()) wakeDeferredSleepsOnTaskEnd(task.ownerConversationId, task);
  }
  for (const sleep of deferredSleeps.values()) watchDeferredWait(sleep);
  armTimer();
  if (pending.size > 0
      || [...schedules.values()].some(schedule => schedule.nextAt <= Date.now())
      || [...deferredSleeps.values()].some(sleep => deferredSleepReadyAt(sleep) <= Date.now())) {
    runDetached("processing due work", processPendingAndDue());
  }
  log("info", `chrono: started with ${schedules.size} schedule(s), ${pending.size} pending occurrence(s), ${deferredSleeps.size} deferred sleep(s)`);
  return schedules.size;
}

export function stopChronoService(): void {
  clearTimer();
  started = false;
  bootWait?.controller.abort();
  bootWait = null;
  waitSubscriptionsEnabled = false;
  for (const id of deferredWaitControllers.keys()) stopDeferredWait(id);
  for (const controller of activeCommandControllers.values()) controller.abort("daemon shutdown");
  activeCommandControllers.clear();
  unregisterConversationRemoval?.();
  unregisterConversationRemoval = null;
  unregisterConversationRemoving?.();
  unregisterConversationRemoving = null;
  unregisterBackgroundTaskEnded?.();
  unregisterBackgroundTaskEnded = null;
  persist();
  log("info", "chrono: stopped");
}

/** Test-only hooks kept explicit so production callers use the lifecycle API. */
export const chronoInternalsForTest = {
  nextCalendar,
  nextCron,
  recurrenceFromInput,
  processPendingAndDue,
  reset() {
    stopChronoService();
    unconfirmedCancellations.clear();
    unconfirmedWakes.clear();
    schedules.clear();
    pending.clear();
    deferredSleeps.clear();
    restoredSleepHandoffs.clear();
    processing.clear();
    runningCommands.clear();
    processingSleeps.clear();
    failureBackoffUntil = 0;
    changedListener = null;
    deferredSleepReadyListener = null;
    removeFileSoon(statePath());
    flushDiskSync();
  },
  statePath,
};
