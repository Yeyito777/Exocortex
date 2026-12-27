import { runsOwnAgentLoop } from "@exocortex/shared/messages";
import type { Tool, ToolResult } from "./types";
import {
  adoptChronoSchedule,
  cancelOwnedChronoSchedules,
  chronoCallDetails,
  chronoCallTaskId,
  createChronoSchedule,
  createChronoSchedules,
  deferChronoSleep,
  formatElapsedDuration,
  listChronoSchedules,
  type CreateScheduleInput,
  type RepeatInput,
  savedSchedule,
  savedSleep,
} from "../chrono-service";
import { onBackgroundTaskEnded, type CompletedConversationTask } from "../conversation-activity";
import { checkChronoWaitTarget, chronoWaitTargetLabel, waitForChronoWaitTarget } from "../chrono-wait-targets";
import { backgroundTaskWakeText } from "./chrono-output";
import { CLAUDE_CODE_INLINE_CHRONO_MAX_MS, GEMINI_TOOL_CALL_MAX_MS, hostToolCallMaxMs } from "./chrono-limits";
import { parseDurationMs } from "@exocortex/shared/duration";
import { LONG_CHRONO_SLEEP_THRESHOLD_MS, chronoCallLine, chronoCallLineText, chronoWhat } from "@exocortex/shared/chrono";
import type { ToolCallPresentation } from "@exocortex/shared/messages";
import { toolTextSource } from "./tool-text";

function action(input: Record<string, unknown>): string {
  return typeof input.action === "string" ? input.action : "";
}

function abortableSleep(durationMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + durationMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const maxTimerMs = 2_000_000_000;

    function arm() {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return done();
      timer = setTimeout(arm, Math.min(maxTimerMs, remaining));
    }
    function cleanup() {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", aborted);
    }
    function done() {
      cleanup();
      resolve();
    }
    function aborted() {
      cleanup();
      reject(new DOMException("Aborted", "AbortError"));
    }
    if (signal?.aborted) aborted();
    else {
      signal?.addEventListener("abort", aborted, { once: true });
      arm();
    }
  });
}

function inlineChronoLimitMs(context: Parameters<Tool["execute"]>[1]): number {
  return runsOwnAgentLoop(context?.provider) ? CLAUDE_CODE_INLINE_CHRONO_MAX_MS : LONG_CHRONO_SLEEP_THRESHOLD_MS;
}

let geminiInlineMaxMs = GEMINI_TOOL_CALL_MAX_MS;

/** For tests: a shorter Gemini call limit (null restores it). */
export function setGeminiInlineChronoMaxForTest(ms: number | null): void {
  geminiInlineMaxMs = ms ?? GEMINI_TOOL_CALL_MAX_MS;
}

/** In a Gemini or Codex turn, how long one sleep or wait call may run before it returns to be called again. */
function geminiChunkMs(context: Parameters<Tool["execute"]>[1], requestedMs: number): number | null {
  const limit = context?.provider === "gemini" ? geminiInlineMaxMs : hostToolCallMaxMs(context?.provider);
  return limit !== null && requestedMs > limit ? limit : null;
}

function chunkNote(context: Parameters<Tool["execute"]>[1]): string {
  return context?.provider === "gemini"
    ? "A chrono call in a Gemini turn returns within three minutes, the Antigravity CLI's limit for a tool call."
    : "A chrono call in a Codex turn returns within five minutes, Codex's limit for a tool call.";
}

function undeferrableLongChronoError(kind: "sleep" | "wait", context: Parameters<Tool["execute"]>[1]): string {
  if (runsOwnAgentLoop(context?.provider)) {
    return `Chrono ${kind}s longer than ${formatElapsedDuration(CLAUDE_CODE_INLINE_CHRONO_MAX_MS)} cannot run inside a ${context?.provider === "gemini" ? "Gemini" : context?.provider === "openai" ? "Codex" : "Claude Code"} turn. Schedule a chrono wake with a message and end your turn.`;
  }
  return `Chrono ${kind}s longer than five minutes must be the only tool call in a model provider round so the turn can be suspended safely. Call chrono ${kind} again by itself.`;
}

/**
 * Let a user message end an inline sleep or wait early, as it resumes a
 * suspended one. A queued steer (or the manual background key) reaches the
 * running tool through its backgrounder.
 */
function interruptibleByUser(context: NonNullable<Parameters<Tool["execute"]>[1]>): {
  signal: AbortSignal;
  /** True when the user pressed the background key rather than sending a message. */
  manual(): boolean;
  release(): void;
} {
  const interrupt = new AbortController();
  let manual = false;
  context.registerBackgrounder?.({
    toolName: "chrono",
    toolCallId: context.toolCallId,
    background: (reason) => {
      if (interrupt.signal.aborted) return false;
      manual = reason === "manual";
      interrupt.abort();
      return true;
    },
  });
  return {
    signal: interrupt.signal,
    manual: () => manual,
    release: () => context.registerBackgrounder?.(null),
  };
}

const MAX_CANCEL_SCHEDULE_IDS = 50;

/** Accept the complete suffix of a generated or migrated id, never a prefix. */
function scheduleIdFrom(raw: string): string {
  const id = raw.trim();
  return /^(?:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}|migrated:[0-9a-f]{20})$/i.test(id) ? `chrono:${id.toLowerCase()}` : id;
}

/** Exact ids from schedule_id and schedule_ids, merged and de-duplicated in order. */
function cancelScheduleIds(input: Record<string, unknown>): string[] | { error: string } {
  const raw: unknown[] = [];
  if (input.schedule_id !== undefined) raw.push(input.schedule_id);
  if (input.schedule_ids !== undefined) {
    if (!Array.isArray(input.schedule_ids)) return { error: "schedule_ids must be an array of exact schedule ids." };
    raw.push(...input.schedule_ids);
  }
  if (raw.some(id => typeof id !== "string")) return { error: "Chrono schedule ids must be strings." };
  return [...new Set((raw as string[]).map(scheduleIdFrom).filter(Boolean))];
}

const MAX_WAKES = 50;
const WAKE_FIELDS = ["at", "after_seconds", "title", "message", "command", "timeout_seconds", "timezone", "repeat", "hard_wake"] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function unknownOption(fields: Record<string, unknown>, properties: object, prefix = ""): { error: string } | undefined {
  const key = Object.keys(fields).find(key => !Object.hasOwn(properties, key));
  if (key !== undefined) return { error: `Unknown Chrono option: ${prefix}${key}` };
}

function wakeScheduleInput(fields: Record<string, unknown>, ownerConversationId: string): CreateScheduleInput | { error: string } {
  // A mistyped option must not silently turn a repeated wake into a one-shot
  // or drop a command's escalation. Check nested objects before narrowing.
  for (const field of WAKE_FIELDS) {
    const value = fields[field];
    if (value === undefined) continue;
    const schema = WAKE_PROPERTIES[field];
    if ("properties" in schema) {
      if (!isPlainObject(value)) return { error: `${field} must be an object.` };
      const unknown = unknownOption(value, schema.properties, `${field}.`);
      if (unknown) return unknown;
    } else if (typeof value !== schema.type) return { error: `${field} must be a ${schema.type}.` };
  }
  if (isPlainObject(fields.repeat)) {
    const { weekdays } = fields.repeat;
    if (weekdays !== undefined && (!Array.isArray(weekdays) || weekdays.some(day => typeof day !== "string"))) {
      return { error: "repeat.weekdays must be an array of weekday names." };
    }
  }
  if (isPlainObject(fields.hard_wake)) {
    const { message, include_output, when } = fields.hard_wake;
    if (message !== undefined && typeof message !== "string") return { error: "hard_wake.message must be a string." };
    if (include_output !== undefined && typeof include_output !== "boolean") return { error: "hard_wake.include_output must be a boolean." };
    if (when !== undefined && when !== "always" && when !== "failure") return { error: "hard_wake.when must be failure or always." };
  }
  const repeat = isPlainObject(fields.repeat) ? fields.repeat as unknown as RepeatInput : undefined;
  const hardWake = isPlainObject(fields.hard_wake)
    ? fields.hard_wake as { when?: "failure" | "always"; message?: string; include_output?: boolean }
    : undefined;
  return {
    ownerConversationId,
    at: typeof fields.at === "string" ? fields.at : undefined,
    afterSeconds: typeof fields.after_seconds === "number" ? fields.after_seconds : undefined,
    repeat,
    timezone: typeof fields.timezone === "string" ? fields.timezone : undefined,
    message: typeof fields.message === "string" ? fields.message : undefined,
    command: typeof fields.command === "string" ? fields.command : undefined,
    title: typeof fields.title === "string" ? fields.title : undefined,
    timeoutSeconds: typeof fields.timeout_seconds === "number" ? fields.timeout_seconds : undefined,
    hardWake: hardWake ? {
      when: hardWake.when,
      message: hardWake.message,
      includeOutput: hardWake.include_output,
    } : undefined,
  };
}

/** The wakes array, or an error when it is malformed or mixed with top-level wake fields. */
function batchWakes(input: Record<string, unknown>): Record<string, unknown>[] | { error: string } {
  if (!Array.isArray(input.wakes)) return { error: "wakes must be an array of wake objects." };
  const mixed = WAKE_FIELDS.filter(field => input[field] !== undefined);
  if (mixed.length) {
    return { error: `Put every wake's fields inside its wakes item; top-level ${mixed.join(", ")} cannot be combined with wakes. Nothing was scheduled.` };
  }
  if (input.wakes.length === 0) return { error: "wakes must contain at least one wake." };
  if (input.wakes.length > MAX_WAKES) {
    return { error: `wake accepts at most ${MAX_WAKES} wakes per call; got ${input.wakes.length}. Nothing was scheduled.` };
  }
  const notObjects = input.wakes.flatMap((item, index) => isPlainObject(item) ? [] : [`wakes[${index}]: must be an object with the same fields as a single wake.`]);
  if (notObjects.length) return { error: `Invalid wakes; nothing was scheduled:\n${notObjects.join("\n")}` };
  return input.wakes as Record<string, unknown>[];
}

function wakeSummary(fields: Record<string, unknown>): string {
  return String(fields.title ?? fields.message ?? fields.command ?? fields.at ?? "");
}

function scheduledWakeOutput(schedule: NonNullable<ReturnType<typeof createChronoSchedule>["schedule"]>): string {
  return `Scheduled ${schedule.target.kind === "command" ? "soft wake" : "hard wake"}:\n${formatSchedule(schedule)}`;
}

function formatSchedule(schedule: ReturnType<typeof listChronoSchedules>[number]): string {
  const target = schedule.target.kind === "conversation" ? "hard wake" : schedule.target.hardWake ? "soft wake → hard wake" : "soft wake";
  const recurrence = schedule.recurrence;
  let repeat = "";
  if (recurrence?.kind === "interval") repeat = `, repeats every ${recurrence.everyMs / 1000}s`;
  if (recurrence?.kind === "cron") repeat = `, repeats ${recurrence.expression}`;
  if (recurrence?.kind === "calendar") {
    const { unit, interval, weekdays, timezone } = recurrence;
    const cadence = interval === 1 ? { day: "daily", week: "weekly", month: "monthly" }[unit] : `every ${interval} ${unit}s`;
    const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const days = weekdays?.length ? ` on ${weekdays.map(day => names[day]).join(", ")}` : "";
    repeat = `, repeats ${cadence}${days} in ${timezone}`;
  }
  const status = schedule.status && schedule.status !== "scheduled" ? `${schedule.status} ` : "";
  return `${schedule.id} — ${schedule.title} — ${status}${target} at ${new Date(schedule.nextAt).toISOString()}${repeat}`;
}

async function execute(input: Record<string, unknown>, context: Parameters<Tool["execute"]>[1], signal?: AbortSignal): Promise<ToolResult> {
  const convId = context?.conversationId;
  if (!convId) return { output: "Chrono requires an active conversation context.", isError: true };
  const selected = action(input);

  if (selected === "wait") {
    const taskId = typeof input.task_id === "string" ? input.task_id.trim() : "";
    if (!taskId) return { output: "wait requires task_id.", isError: true };
    const maxWaitMs = parseDurationMs(input.max_wait);
    if (maxWaitMs === null) {
      return { output: "wait requires max_wait as a positive duration such as '30s', '1m20s', '2h 30m', or '1d'.", isError: true };
    }

    const maxWait = String(input.max_wait).trim();
    const startedAt = Date.now();
    // Only subagent turns carry a delegation budget; they may wait only on their own tasks.
    const ownerConversationId = context.subagentMaxDepth != null ? convId : undefined;
    if (maxWaitMs > LONG_CHRONO_SLEEP_THRESHOLD_MS) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      try {
        const finished = await checkChronoWaitTarget(taskId, ownerConversationId, signal);
        if (!signal?.aborted && finished) return { output: finished.output, isError: false };
      } catch (err) {
        if (!signal?.aborted) return { output: err instanceof Error ? err.message : String(err), isError: true };
      }
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      if (context.toolCallId && context.canDeferToolResult) {
        const deferred = await savedSleep(deferChronoSleep({
          conversationId: convId,
          toolCallId: context.toolCallId,
          startedAt,
          durationMs: maxWaitMs,
          wait: { taskId, maxWait, ownerConversationId },
        }), signal);
        if (!deferred.sleep) return { output: deferred.error ?? "Could not defer Chrono wait.", isError: true };
        return {
          output: "",
          isError: false,
          deferred: {
            kind: "chrono_wait",
            waitId: deferred.sleep.id,
            startedAt,
            dueAt: startedAt + maxWaitMs,
            durationMs: maxWaitMs,
          },
        };
      }
      if (maxWaitMs > inlineChronoLimitMs(context)) {
        return { output: undeferrableLongChronoError("wait", context), isError: true };
      }
    }
    const waitController = new AbortController();
    const limitController = new AbortController();
    let limitReached = false;
    const abort = () => {
      waitController.abort();
      limitController.abort();
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    const userInterrupt = interruptibleByUser(context);
    userInterrupt.signal.addEventListener("abort", abort, { once: true });
    const chunkMs = geminiChunkMs(context, maxWaitMs);
    const limit = abortableSleep(chunkMs ?? maxWaitMs, limitController.signal)
      .then(() => {
        limitReached = true;
        waitController.abort();
      })
      .catch((err) => {
        if (!(err instanceof DOMException && err.name === "AbortError")) throw err;
      });

    const callId = context.toolCallId ?? String(startedAt);
    const ownTaskId = chronoCallTaskId("wait", callId);
    context.setChronoTaskActive?.(ownTaskId, true, {
      title: `Waiting up to ${maxWait} for ${taskId}`,
      startedAt,
      dueAt: startedAt + maxWaitMs,
      ...chronoCallDetails("wait", ownTaskId, callId),
    });
    try {
      const completed = await waitForChronoWaitTarget(taskId, waitController.signal, ownerConversationId);
      return { output: completed.output, isError: false };
    } catch (err) {
      if (limitReached && err instanceof DOMException && err.name === "AbortError") {
        if (chunkMs !== null) {
          return {
            output: JSON.stringify({
              task_id: taskId,
              status: "still_running",
              waited: formatElapsedDuration(Date.now() - startedAt),
              max_wait: maxWait,
              next: `${chunkNote(context)} Call chrono wait again to keep waiting, with max_wait ${formatElapsedDuration(Math.max(1000, maxWaitMs - (Date.now() - startedAt)))} for the rest of this wait.`,
            }),
            isError: false,
          };
        }
        return { output: JSON.stringify({ task_id: taskId, status: "wait_limit_reached", max_wait: maxWait }), isError: false };
      }
      if (userInterrupt.signal.aborted && !signal?.aborted && err instanceof DOMException && err.name === "AbortError") {
        return {
          output: JSON.stringify({
            task_id: taskId,
            status: "wait_interrupted",
            reason: userInterrupt.manual() ? "user_background" : "user_message",
            elapsed: formatElapsedDuration(Date.now() - startedAt),
            max_wait: maxWait,
          }),
          isError: false,
        };
      }
      if (err instanceof DOMException && err.name === "AbortError") throw err;
      return { output: err instanceof Error ? err.message : String(err), isError: true };
    } finally {
      userInterrupt.release();
      limitController.abort();
      await limit;
      signal?.removeEventListener("abort", abort);
      context.setChronoTaskActive?.(ownTaskId, false);
    }
  }

  if (selected === "sleep") {
    const durationMs = parseDurationMs(input.duration);
    if (durationMs === null) return { output: "sleep requires duration such as '30s', '1m20s', '2h 30m', or '1d'.", isError: true };
    const startedAt = Date.now();
    const dueAt = startedAt + durationMs;
    if (durationMs > LONG_CHRONO_SLEEP_THRESHOLD_MS && context.toolCallId && context.canDeferToolResult) {
      const deferred = await savedSleep(deferChronoSleep({
        conversationId: convId,
        toolCallId: context.toolCallId,
        startedAt,
        durationMs,
      }), signal);
      if (!deferred.sleep) return { output: deferred.error ?? "Could not defer Chrono sleep.", isError: true };
      return {
        output: "",
        isError: false,
        deferred: {
          kind: "chrono_sleep",
          sleepId: deferred.sleep.id,
          startedAt,
          dueAt,
          durationMs,
        },
      };
    }
    if (durationMs > inlineChronoLimitMs(context)) {
      return { output: undeferrableLongChronoError("sleep", context), isError: true };
    }
    const callId = context.toolCallId ?? String(startedAt);
    const taskId = chronoCallTaskId("sleep", callId);
    context.setChronoTaskActive?.(taskId, true, {
      title: `Sleeping until ${new Date(dueAt).toISOString()}`,
      startedAt,
      dueAt,
      ...chronoCallDetails("sleep", taskId, callId),
    });
    const userInterrupt = interruptibleByUser(context);
    // One of this conversation's own background tasks finishing ends the sleep too.
    const taskWake = new AbortController();
    let finishedTask: CompletedConversationTask | undefined;
    const stopWatchingTasks = onBackgroundTaskEnded((ownerConversationId, task) => {
      if (ownerConversationId !== convId || finishedTask || task.endedAt < startedAt) return;
      finishedTask = task;
      taskWake.abort();
    });
    const chunkMs = geminiChunkMs(context, durationMs);
    try {
      await abortableSleep(chunkMs ?? durationMs, AbortSignal.any([userInterrupt.signal, taskWake.signal, ...(signal ? [signal] : [])]));
      if (chunkMs !== null) {
        const slept = Date.now() - startedAt;
        return {
          output: `Slept ${formatElapsedDuration(slept)} of the requested ${formatElapsedDuration(durationMs)}. ${chunkNote(context)} Call chrono sleep again with duration ${formatElapsedDuration(Math.max(1000, durationMs - slept))} to sleep the rest.`,
          isError: false,
        };
      }
      return { output: `Sleep finished at ${new Date().toISOString()}.`, isError: false };
    } catch (err) {
      if (signal?.aborted) throw err;
      if (userInterrupt.signal.aborted) {
        return {
          output: `Sleep interrupted after ${formatElapsedDuration(Date.now() - startedAt)} because ${userInterrupt.manual() ? "the user stopped waiting" : "the user sent a message"} (requested ${formatElapsedDuration(durationMs)}).`,
          isError: false,
        };
      }
      if (!finishedTask) throw err;
      return {
        output: backgroundTaskWakeText(formatElapsedDuration(Date.now() - startedAt), formatElapsedDuration(durationMs), finishedTask),
        isError: false,
      };
    } finally {
      stopWatchingTasks();
      userInterrupt.release();
      context.setChronoTaskActive?.(taskId, false);
    }
  }

  if (selected === "wake" || selected === "adopt") {
    const unknown = unknownOption(input, chrono.inputSchema.properties as object);
    if (unknown) return { output: unknown.error, isError: true };
  }

  if (selected === "wake") {
    if (input.wakes === undefined) {
      const fields = wakeScheduleInput(input, convId);
      if ("error" in fields) return { output: fields.error, isError: true };
      const result = await savedSchedule(createChronoSchedule(fields));
      if (!result.schedule) return { output: result.error ?? "Could not create Chrono schedule.", isError: true };
      return { output: scheduledWakeOutput(result.schedule), isError: false };
    }
    const wakes = batchWakes(input);
    if ("error" in wakes) return { output: wakes.error, isError: true };
    const created = createChronoSchedules(wakes.map(fields =>
      unknownOption(fields, WAKE_PROPERTIES) ?? wakeScheduleInput(fields, convId)));
    if ("invalid" in created) {
      if (wakes.length === 1) return { output: created.invalid[0].error, isError: true };
      const lines = created.invalid.map(({ index, error }) => `wakes[${index}]: ${error}`);
      return { output: `Invalid wakes; nothing was scheduled:\n${lines.join("\n")}`, isError: true };
    }
    const results = await Promise.all(created.results.map(savedSchedule));
    if (wakes.length === 1) {
      const [result] = results;
      return result.schedule
        ? { output: scheduledWakeOutput(result.schedule), isError: false }
        : { output: result.error ?? "Could not create Chrono schedule.", isError: true };
    }
    const scheduled = results.filter(result => result.schedule).length;
    const lines = results.map((result, index) => result.schedule
      ? `scheduled: ${formatSchedule(result.schedule)}`
      : `error: wakes[${index}]: ${result.error ?? "Could not create Chrono schedule."}`);
    return {
      output: `Scheduled ${scheduled} of ${results.length} Chrono wakes:\n${lines.join("\n")}`,
      isError: scheduled === 0,
    };
  }

  if (selected === "list") {
    const items = listChronoSchedules(convId);
    return {
      output: items.length ? `Chrono schedules:\n${items.map(formatSchedule).join("\n")}` : "No Chrono schedules for this conversation.",
      isError: false,
    };
  }

  if (selected === "adopt") {
    const scheduleId = typeof input.schedule_id === "string" ? scheduleIdFrom(input.schedule_id) : "";
    if (!scheduleId) return { output: "adopt requires schedule_id.", isError: true };
    const fields = wakeScheduleInput({ hard_wake: input.hard_wake }, convId);
    if ("error" in fields) return { output: fields.error, isError: true };
    const result = await adoptChronoSchedule({ scheduleId, ownerConversationId: convId, hardWake: fields.hardWake });
    return result.schedule
      ? { output: `Adopted Chrono schedule:\n${formatSchedule(result.schedule)}`, isError: false }
      : { output: result.error ?? "Could not adopt Chrono schedule.", isError: true };
  }

  if (selected === "cancel") {
    const ids = cancelScheduleIds(input);
    if ("error" in ids) return { output: ids.error, isError: true };
    if (ids.length === 0) return { output: "cancel requires schedule_id or schedule_ids.", isError: true };
    if (ids.length > MAX_CANCEL_SCHEDULE_IDS) {
      return { output: `cancel accepts at most ${MAX_CANCEL_SCHEDULE_IDS} schedule ids per call; got ${ids.length}. Nothing was cancelled.`, isError: true };
    }
    const results = await cancelOwnedChronoSchedules(ids, convId);
    if (ids.length === 1) {
      const [result] = results;
      return result.cancelled
        ? { output: `Cancelled Chrono schedule: ${result.cancelled.id} (${result.cancelled.title})${result.warning ? `\n${result.warning}` : ""}`, isError: false }
        : { output: result.error ?? "Chrono schedule not found.", isError: true };
    }
    const cancelled = results.filter(result => result.cancelled).length;
    const lines = results.map((result, index) => result.cancelled
      ? `cancelled: ${result.cancelled.id} (${result.cancelled.title})${result.warning ? `\n${result.warning}` : ""}`
      : `error: ${result.error ?? `Chrono schedule not found: ${ids[index]}`}`);
    return {
      output: `Cancelled ${cancelled} of ${ids.length} Chrono schedules:\n${lines.join("\n")}`,
      isError: cancelled === 0,
    };
  }

  return { output: "Invalid Chrono action. Use wait, sleep, wake, list, adopt, or cancel.", isError: true };
}

/** Per-wake fields, accepted at the top level for one wake or inside each wakes item. */
const WAKE_PROPERTIES = {
  at: { type: "string", description: "For wake: future ISO-8601 date/time with an explicit timezone offset." },
  after_seconds: { type: "number", exclusiveMinimum: 0, description: "For wake: relative delay; cannot be combined with at." },
  title: { type: "string", description: "Short Tasks UI title for the scheduled wake." },
  message: { type: "string", description: "Hard wake payload: starts/queues a model turn in this conversation." },
  command: { type: "string", description: "Soft wake payload: runs directly without a model. Exactly one of message or command is required. Execution is at-least-once after crashes; CHRONO_OCCURRENCE_ID is exported for deduplication." },
  timeout_seconds: { type: "number", exclusiveMinimum: 0, maximum: 86400, description: "Soft-wake command timeout; defaults to 300 seconds." },
  timezone: { type: "string", description: "IANA timezone for daily/weekly/monthly recurrence; defaults to daemon local timezone." },
  repeat: {
    type: "object",
    description: "Optional structured recurrence. Minute/hour are fixed intervals; day/week/month preserve local wall time.",
    properties: {
      unit: { type: "string", enum: ["minute", "hour", "day", "week", "month"] },
      interval: { type: "integer", minimum: 1, maximum: 10000 },
      weekdays: { type: "array", description: "Only for weekly repeats.", items: { type: "string", enum: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] } },
    },
    required: ["unit"],
    additionalProperties: false,
  },
  hard_wake: {
    type: "object",
    description: "For command soft-wakes: conditionally wake the model. With when=failure, the command can define any escalation condition by exiting non-zero.",
    properties: {
      when: { type: "string", enum: ["failure", "always"], description: "Defaults to failure." },
      message: { type: "string", description: "Instruction delivered to the model on escalation." },
      include_output: { type: "boolean", description: "Include capped command output; defaults to true." },
    },
    additionalProperties: false,
  },
};

// {{longWaits}}: Claude Code runs long sleeps and waits inside the call; Gemini in calls of under three minutes; other providers suspend the turn.
const TEXT = toolTextSource("chrono", provider => ({
  longWaits: provider === "gemini"
    ? "Sleeps and waits run inside the call, which returns after at most 2m50s (the Antigravity CLI's limit for a tool call); a longer one says so, and you call it again to keep waiting."
    : provider === "openai" && runsOwnAgentLoop(provider)
    ? "Sleeps and waits run inside the call, which returns after at most 4m50s (Codex's limit for a tool call); a longer one says so, and you call it again to keep waiting."
    : runsOwnAgentLoop(provider)
    ? "Sleeps and waits of any practical length run inside the call."
    : "Sleeps and waits with limits longer than five minutes suspend the provider turn and resume it by replay on completion, timeout, or a user message.",
}));

export const chrono: Tool = {
  name: "chrono",
  get description() { return TEXT.description(); },
  get systemHint() { return TEXT.hint(); },
  describe: provider => TEXT.description(provider),
  hintFor: provider => TEXT.hint(provider),
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["wait", "sleep", "wake", "list", "adopt", "cancel"], description: "Chrono operation." },
      task_id: { type: "string", description: "For wait: exact active task id from the Tasks UI, exec_command, or daemon IPC list_tasks, or unit:NAME for a systemd user unit (Linux), which ends when the unit stops." },
      max_wait: { type: "string", description: "Required for wait: maximum duration to wait, such as 30s, 1m20s, 2h 30m, or 1d." },
      duration: { type: "string", description: "For sleep: positive duration such as 30s, 1m20s, 2h 30m, or 1d." },
      what: { type: "string", description: "Required for wait and sleep: what you are waiting on, in plain words (≤60 chars), e.g. \"arm A price-move research agent\", \"PMV5 remote test suite\" or \"letting the replay warm up\". The user sees it instead of the task id." },
      ...WAKE_PROPERTIES,
      wakes: {
        type: "array",
        items: { type: "object", properties: WAKE_PROPERTIES, additionalProperties: false },
        description: `For wake: schedule several wakes in one call (at most ${MAX_WAKES}). Each item takes the same fields as a single wake (at or after_seconds, message or command, title, repeat, timezone, timeout_seconds, hard_wake); do not also set those fields at the top level. Every item is validated before any is created, and each is reported on its own line.`,
      },
      schedule_id: { type: "string", description: "For adopt/cancel: exact Chrono schedule id. Adopt transfers an ownerless command schedule to this conversation and configures failure escalation." },
      schedule_ids: { type: "array", items: { type: "string" }, description: `For cancel: exact Chrono schedule ids to cancel in one call (at most ${MAX_CANCEL_SCHEDULE_IDS}); merged with schedule_id. Each id is cancelled independently and reported on its own line.` },
    },
    required: ["action"],
    additionalProperties: false,
  },
  parallelSafety: "exclusive",
  defaultTimeoutMs: null,
  watchdogExempt: true,
  display: { label: "Chrono", color: "#4ec9b0" },
  summarize(input) {
    const selected = action(input) || "invalid";
    const line = chronoCallLine(input);
    if (line) return { label: "Chrono", detail: chronoCallLineText(line).replace(/:?\s*$/, "") };
    if (selected === "cancel") {
      const ids = cancelScheduleIds(input);
      const detail = "error" in ids ? String(input.schedule_id ?? "")
        : ids.length > 1 ? `${ids.length} schedules: ${ids.join(", ")}`
          : ids[0] ?? "";
      return { label: "Chrono", detail: detail ? `cancel: ${detail}` : "cancel" };
    }
    if (selected === "wake" && Array.isArray(input.wakes)) {
      const titles = input.wakes.map(item => isPlainObject(item) ? wakeSummary(item) : "").filter(Boolean);
      const detail = input.wakes.length > 1 ? `${input.wakes.length} schedules: ${titles.join(", ")}` : titles[0] ?? "";
      return { label: "Chrono", detail: detail ? `wake: ${detail}` : "wake" };
    }
    const detail = selected === "wake" ? wakeSummary(input)
        : selected === "adopt" ? String(input.schedule_id ?? "")
          : "";
    return { label: "Chrono", detail: detail ? `${selected}: ${detail}` : selected };
  },
  execute,
};

/**
 * A wait without a usable `what` names its target as it is called: a
 * subagent's or task's title, or a unit's name. History keeps that name after
 * the target is gone.
 */
export function chronoCallPresentation(input: Record<string, unknown>): ToolCallPresentation | undefined {
  if (action(input) !== "wait" || chronoWhat(input)) return undefined;
  const taskId = typeof input.task_id === "string" ? input.task_id.trim() : "";
  const subject = taskId ? chronoWaitTargetLabel(taskId) : null;
  if (!subject || subject === taskId) return undefined;
  const line = chronoCallLine(input, { subject })!;
  return { subject, detail: chronoCallLineText(line) };
}

export const chronoToolInternalsForTest = { parseDurationMs, abortableSleep };
