/**
 * Bash tool — execute shell commands.
 *
 * Output protection: when stdout+stderr exceeds the inline output budget,
 * the full output is saved to a temp file and a head+tail preview is returned.
 * The agent can use the read tool to paginate through the full output.
 *
 * Backgrounding: when a command runs longer than TOOL_BACKGROUND_SECONDS,
 * the promise resolves with partial output + PID + temp file path.
 * The process keeps running and its output continues being written to the
 * temp file. The AI can check on it, read its output, or kill it.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "child_process";
import { writeFileSync } from "fs";
import { open, rm } from "fs/promises";
import { constants, tmpdir } from "os";
import { join } from "path";
import { randomUUID } from "crypto";
import type { Tool, ToolResult, ToolSummary, ToolExecutionContext } from "./types";
import { getString, getNumber, getBoolean, safeSlice, summarizeParams, timerDelayMs } from "./util";
import { TOOL_BACKGROUND_SECONDS } from "../constants";
import { formatToolAbortMessage } from "../abort";
import { isWindows, socketPath } from "@exocortex/shared/paths";
import { sandboxedShell, type SandboxedShell } from "../app-sandbox-bwrap";
import { log } from "../log";
import { recordBackgroundTaskCompletion } from "../conversation-activity";
import { spawnShellRunner, toolOutputPath, waitForShellStart } from "./shell-runner";
import { getDaemonShutdownMode } from "../daemon-lifecycle";
import {
  backgroundTaskRecordPath,
  isBackgroundTaskNotificationSuppressed,
  recordedBackgroundExit,
  removeBackgroundTaskRecord,
  restoreBackgroundTaskNotification,
  suppressBackgroundTaskNotification,
  trackBackgroundTaskChannel,
} from "../background-task-state";
import { toolTextSource } from "./tool-text";
import { jsonLine } from "./json-line";

// ── Constants ──────────────────────────────────────────────────────

const DEFAULT_TIMEOUT_SECONDS = 3_600; // 1 hour
const MAX_OUTPUT_BYTES = 1_000_000;   // 1MB process capture limit
/** Most a backgrounded command keeps of its output; it keeps running past it. */
const BACKGROUND_CAPTURE_LIMIT_BYTES = 64 * 1_048_576;
const DEFAULT_INLINE_OUTPUT_CHARS = 12_000;
const MIN_INLINE_OUTPUT_CHARS = 1_000;
const MAX_INLINE_OUTPUT_CHARS = 30_000;
const HEAD_PREVIEW_FRACTION = 0.7;

interface TrackedBackgroundProcess {
  conversationId?: string;
  taskId?: string;
  recordPath?: string;
  /** At least one stop succeeded, even if other attempts failed. */
  suppressCompletionNotification: boolean;
  /** Bash calls running a kill of this process; until they end, a completion waits on their outcome. */
  stopsInFlight?: number;
  /** A completion that came while a stop was in flight: delivered if the stop fails, dropped if it succeeds. */
  heldCompletion?: (suppressed: boolean) => void;
}

/** Detached bash processes that may later be stopped by another bash tool call. */
const trackedBackgroundProcesses = new Map<number, TrackedBackgroundProcess>();
let isolatedRunnerPathForTest: string | null = null;

/** A provisional suppression must not let recovery discard a completion before the kill returns. */
const pendingStopRecords = new Set<string>();
export function backgroundStopPending(recordPath: string): boolean {
  return pendingStopRecords.has(recordPath);
}

/** Rebuild intentional-stop suppression after a replacement daemon adopts a runner. */
export function trackRecoveredBackgroundProcess(
  pid: number | undefined,
  conversationId: string,
  taskId: string,
  recordPath: string,
) {
  const tracked: TrackedBackgroundProcess = {
    conversationId,
    taskId,
    recordPath,
    suppressCompletionNotification: isBackgroundTaskNotificationSuppressed(recordPath),
  };
  if (pid !== undefined) trackedBackgroundProcesses.set(pid, tracked);
  return {
    suppress() {
      tracked.suppressCompletionNotification = true;
      suppressBackgroundTaskNotification(recordPath);
    },
    untrack() {
      if (pid !== undefined && trackedBackgroundProcesses.get(pid) === tracked) trackedBackgroundProcesses.delete(pid);
    },
  };
}

// A status probe, pause, resume or terminal resize says nothing about
// whether the owner wants the eventual completion. Signal numbers vary by OS.
const nonTerminatingSignals = new Set(["0"]);
for (const signal of ["SIGSTOP", "SIGTSTP", "SIGCONT", "SIGTTIN", "SIGTTOU", "SIGWINCH", "SIGURG", "SIGCHLD"] as const) {
  nonTerminatingSignals.add(signal);
  nonTerminatingSignals.add(signal.slice(3));
  const number = constants.signals[signal];
  if (number !== undefined) nonTerminatingSignals.add(String(number));
}

function isNonTerminatingSignal(signal: string): boolean {
  return nonTerminatingSignals.has(signal.toUpperCase().replace(/^0+(?=\d)/, ""));
}

/**
 * Extract literal PIDs from direct process-termination commands.
 *
 * This intentionally stays conservative: it recognizes the `kill`/`taskkill`
 * commands shown in bash's own background-task instructions (plus common signal
 * variants), but not arbitrary shell expansion. In particular, `kill -0 PID`
 * is only a status probe and must never suppress the eventual notification.
 */
export function intentionalBackgroundTaskStopPidsForTest(command: string): number[] {
  if (!/kill/i.test(command)) return [];
  // Only consider literal commands. A quoted example, a comment or a
  // here-document can contain whole lines of shell without executing them.
  // Stop at a here-document rather than guessing at its closing delimiter.
  const literal = command.replace(/(?:^|(?<=[\s;|&()]))#[^\r\n]*|'[^']*'|"[^"\\]*(?:\\[\s\S][^"\\]*)*"|\\[\\'";|&<\n#]/g,
    token => token.startsWith("#") ? "" : "\0");
  const pids = new Set<number>();
  const segments = literal.split("<<", 1)[0].split(/(?:\r?\n|;|&&|\|\||\|)/);

  for (const rawSegment of segments) {
    // A redirect's descriptor and destination are not further PIDs.
    const literalArgs = rawSegment.split(/(?:\s\d+)?[<>]/, 1)[0];
    if (literalArgs.includes("\0") || literalArgs.includes("$")) continue;
    const segment = literalArgs.trim().replace(/^[({]\s*/, "");
    const taskkillMatch = segment.match(/^(?:(?:command|sudo(?:\s+-\S+)*)\s+)*(?:[^\s]*[\\/])?taskkill(?:\.exe)?(?:\s+|$)(.*)$/i);
    if (taskkillMatch) {
      const args = taskkillMatch[1].trim().split(/\s+/).filter(Boolean);
      for (let index = 0; index < args.length - 1; index++) {
        if (args[index].toUpperCase() !== "/PID" || !/^\d+$/.test(args[index + 1])) continue;
        const pid = Number(args[index + 1]);
        if (Number.isSafeInteger(pid) && pid > 0) pids.add(pid);
      }
      continue;
    }

    const match = segment.match(/^(?:(?:command|builtin|sudo(?:\s+-\S+)*)\s+)*(?:(?:\/usr)?\/bin\/)?kill(?:\s+|$)(.*)$/);
    if (!match) continue;

    const args = match[1].trim().split(/\s+/).filter(Boolean);
    const optionsEnd = args.indexOf("--");
    const options = optionsEnd < 0 ? args : args.slice(0, optionsEnd);
    if (options.some((arg, index) => {
      if (arg === "-l" || arg === "--list" || arg === "-L" || arg === "--table") return true;
      if (!arg.startsWith("-")) return false;
      const signal = arg === "-s" || arg === "-n" || arg === "--signal"
        ? options[index + 1] : arg.replace(/^(?:--signal=|-)/, "");
      if (!signal) return false;
      // Bash accepts -n0, and /bin/kill accepts -s0 and -sCONT. Check
      // the whole signal too, since -stop and -sigcont are names.
      return isNonTerminatingSignal(signal) || (/^-[ns]/.test(arg) && isNonTerminatingSignal(arg.slice(2)));
    })) continue;

    let afterOptions = false;
    for (let index = 0; index < args.length; index++) {
      const arg = args[index];
      if (arg === "--") {
        afterOptions = true;
        continue;
      }
      if (!afterOptions && (arg === "-s" || arg === "-n" || arg === "--signal")) {
        index += 1;
        continue;
      }
      if (!afterOptions && arg.startsWith("-")) continue;
      if (!/^-?\d+$/.test(arg)) continue;
      const pid = Math.abs(Number(arg));
      if (Number.isSafeInteger(pid) && pid > 0) pids.add(pid);
    }
  }

  return [...pids];
}

type IntentionalStop = { pid: number; tracked: TrackedBackgroundProcess };

function markIntentionalBackgroundTaskStops(command: string, conversationId?: string): IntentionalStop[] {
  if (!conversationId) return [];
  const marked: IntentionalStop[] = [];
  for (const pid of intentionalBackgroundTaskStopPidsForTest(command)) {
    const tracked = trackedBackgroundProcesses.get(pid);
    if (tracked?.conversationId === conversationId) {
      tracked.stopsInFlight = (tracked.stopsInFlight ?? 0) + 1;
      if (tracked.recordPath) {
        pendingStopRecords.add(tracked.recordPath);
        try { suppressBackgroundTaskNotification(tracked.recordPath); } catch { /* in-memory suppression still applies */ }
      }
      marked.push({ pid, tracked });
      log("info", `bash: suppressing redundant completion notification for intentionally stopped background task bash:${pid}`);
    }
  }
  return marked;
}

function settleBackgroundTaskStops(stops: IntentionalStop[], succeeded: boolean): void {
  for (const { pid, tracked } of stops.splice(0)) {
    if (succeeded) tracked.suppressCompletionNotification = true;
    tracked.stopsInFlight = Math.max(0, (tracked.stopsInFlight ?? 1) - 1);
    if (tracked.stopsInFlight) continue;
    if (tracked.recordPath) {
      pendingStopRecords.delete(tracked.recordPath);
      if (!tracked.suppressCompletionNotification) restoreBackgroundTaskNotification(tracked.recordPath);
    }
    if (!tracked.heldCompletion) continue;
    const held = tracked.heldCompletion;
    tracked.heldCompletion = undefined;
    if (trackedBackgroundProcesses.get(pid) === tracked) trackedBackgroundProcesses.delete(pid);
    held(tracked.suppressCompletionNotification);
  }
}

// ── Output limiting ───────────────────────────────────────────────

/** Truncate a single line if it exceeds the per-line budget. */
function truncLine(line: string, budget: number): string {
  if (line.length <= budget) return line;
  return safeSlice(line, budget) + `... [truncated, ${line.length} chars total]`;
}

function buildSpillPreview(
  output: string,
  byteTruncated: boolean,
  inlineBudget: number,
  spillPath?: string,
  spillError?: string,
): string {
  const lines = output.split("\n");
  const totalLines = lines.length;
  const headBudget = Math.max(1, Math.floor(inlineBudget * HEAD_PREVIEW_FRACTION));
  const tailBudget = Math.max(1, inlineBudget - headBudget);

  // Head: lines from the start, up to headBudget chars.
  // Individual lines longer than headBudget are truncated so a single
  // minified line can never blow through the budget.
  let headEnd = 0;
  let headChars = 0;
  while (headEnd < totalLines) {
    const lineCost = Math.min(lines[headEnd].length, headBudget) + 1;
    if (headChars + lineCost > headBudget && headEnd > 0) break;
    headChars += lineCost;
    headEnd++;
  }

  // Tail: lines from the end, up to tailBudget chars
  let tailStart = totalLines;
  let tailChars = 0;
  while (tailStart > headEnd) {
    const lineCost = Math.min(lines[tailStart - 1].length, tailBudget) + 1;
    if (tailChars + lineCost > tailBudget) break;
    tailStart--;
    tailChars += lineCost;
  }

  const omitted = tailStart - headEnd;
  const head = lines.slice(0, headEnd).map(l => truncLine(l, headBudget)).join("\n");
  const tail = tailStart < totalLines
    ? lines.slice(tailStart).map(l => truncLine(l, tailBudget)).join("\n")
    : "";

  const truncNote = byteTruncated ? ", byte-truncated at 1MB" : "";
  const fileNote = spillPath
    ? `Full output: ${spillPath}\nUse the read tool with offset/limit to browse.`
    : `Full output could not be written to a temp file${spillError ? ` (${spillError})` : ""}.`;
  const separator = `\n\n... ${omitted.toLocaleString()} lines omitted (${totalLines.toLocaleString()} total${truncNote}). ${fileNote}\n\n`;

  return tail ? head + separator + tail : head + separator;
}

function clampInlineOutputBudget(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested)) return DEFAULT_INLINE_OUTPUT_CHARS;
  return Math.min(
    MAX_INLINE_OUTPUT_CHARS,
    Math.max(MIN_INLINE_OUTPUT_CHARS, Math.floor(requested)),
  );
}

function inlineOutputBudget(input: Record<string, unknown>): number {
  return clampInlineOutputBudget(getNumber(input, "max_output_chars"));
}

/**
 * When output is too large for the conversation context, save the full
 * text to a temp file and return a head+tail preview with the file path.
 * If the temp-file write fails, degrade gracefully instead of crashing.
 */
export function spillAndPreview(
  output: string,
  byteTruncated: boolean,
  writer: (spillPath: string, contents: string) => void = (path, text) => writeFileSync(path, text, { flag: "wx", mode: 0o600 }),
  maxOutputChars = DEFAULT_INLINE_OUTPUT_CHARS,
): string {
  const inlineBudget = clampInlineOutputBudget(maxOutputChars);
  const spillPath = join(tmpdir(), `exocortex-bash-${randomUUID()}.txt`);
  try {
    writer(spillPath, output);
    return buildSpillPreview(output, byteTruncated, inlineBudget, spillPath);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log("warn", `bash: failed to spill oversized output to temp file: ${message}`);
    return buildSpillPreview(output, byteTruncated, inlineBudget, undefined, message);
  }
}

/** Command output for a tool result: inline when it fits, else spilled with a preview. */
export function formatCommandOutput(output: string, byteTruncated: boolean): string {
  if (output.length > DEFAULT_INLINE_OUTPUT_CHARS) return spillAndPreview(output, byteTruncated);
  return byteTruncated ? `${output}\n... (output byte-truncated at 1MB)` : output;
}

// ── Process group kill ─────────────────────────────────────────────

const KILL_GRACE_MS = 200;

/**
 * Kill an entire process group: SIGTERM first, then SIGKILL after a
 * short grace period. The negative PID targets every process in the
 * group — bash, its children, their children, etc.
 *
 * On Windows, uses `taskkill /T /F` to kill the process tree (negative
 * PIDs are meaningless on Windows).
 */
export function killProcessGroup(pid: number): boolean {
  if (isWindows) {
    try {
      spawn("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  } else {
    const owner = trackedBackgroundProcesses.get(pid);
    try { process.kill(-pid, "SIGTERM"); } catch { return false; }
    setTimeout(() => {
      // The shell may have exited with descendants still in the group.
      // A different task claiming its PID proves that group is gone.
      const current = trackedBackgroundProcesses.get(pid);
      if (current && current !== owner) return;
      try { process.kill(-pid, "SIGKILL"); } catch { /* process already exited */ }
    }, KILL_GRACE_MS);
    return true;
  }
}

// ── Execution ──────────────────────────────────────────────────────

/** Conforms to Tool.execute — no backgrounding (used if called via the generic path). */
async function executeBash(input: Record<string, unknown>, context?: ToolExecutionContext, signal?: AbortSignal): Promise<ToolResult> {
  return executeBashImpl(input, signal, undefined, context);
}

/**
 * Execute a bash command with backgrounding support.
 *
 * When the command doesn't finish in time, the promise resolves with
 * partial output + PID + temp file path. The process keeps running —
 * its output is written to the temp file.
 *
 * `background: true` detaches immediately after spawn. Otherwise, when the AI
 * passes `await` (seconds), it fully overrides the default background threshold
 * — even if shorter.
 *
 * Called directly by the registry (bypassing Tool.execute) so it can
 * inject the default background timeout from TOOL_BACKGROUND_SECONDS.
 */
// Commands that are expected to take a long time (subagent calls, etc).
// When one of these is detected and no explicit `await` is set, the
// background threshold is raised to 30 minutes instead of the default 60s.
const LONG_RUNNING_COMMANDS = ["exo ", "exo\n"];
const LONG_RUNNING_BG_MS = 30 * 60 * 1000; // 30 minutes

export async function executeBashBackgroundable(
  input: Record<string, unknown>,
  signal?: AbortSignal,
  defaultBgMs?: number,
  context?: ToolExecutionContext,
): Promise<ToolResult> {
  const awaitSeconds = getNumber(input, "await");
  const backgroundImmediately = getBoolean(input, "background") === true;
  if (backgroundImmediately && awaitSeconds !== undefined) {
    return {
      output: "Error: 'background: true' cannot be combined with 'await'. Remove 'await' to background immediately.",
      isError: true,
    };
  }
  if (awaitSeconds !== undefined && (!Number.isFinite(awaitSeconds) || awaitSeconds <= 0)) {
    return {
      output: "Error: 'await' must be greater than 0 seconds. Use 'background: true' to background immediately.",
      isError: true,
    };
  }
  let bgMs: number | undefined;
  if (awaitSeconds !== undefined) {
    bgMs = awaitSeconds * 1000;
  } else {
    const command = getString(input, "command") ?? "";
    const cmdTrimmed = command.trimStart();
    const isLongRunning = LONG_RUNNING_COMMANDS.some(prefix => cmdTrimmed.startsWith(prefix));
    bgMs = isLongRunning ? LONG_RUNNING_BG_MS : defaultBgMs;
  }
  return executeBashImpl(input, signal, bgMs, context, backgroundImmediately);
}

async function executeBashImpl(
  input: Record<string, unknown>,
  signal?: AbortSignal,
  backgroundAfterMs?: number,
  context?: ToolExecutionContext,
  backgroundImmediately = false,
): Promise<ToolResult> {
  const command = getString(input, "command");
  if (!command) return { output: "Error: missing 'command' parameter", isError: true };
  const maxOutputChars = inlineOutputBudget(input);
  const discardOutputFile = input.discard_output_file === true;

  // External CLIs are ordinary Bash commands, run exactly as written. Tools
  // that need provider auth ask the daemon over EXOCORTEX_SOCKET; no
  // credential is ever added to the command text, argv or environment.
  if (input.timeout !== undefined) {
    return { output: "Error: unsupported 'timeout' parameter; use 'timeout_seconds' instead", isError: true };
  }
  const timeoutSeconds = getNumber(input, "timeout_seconds") ?? DEFAULT_TIMEOUT_SECONDS;
  if (timeoutSeconds <= 0) return { output: "Error: 'timeout_seconds' must be greater than 0 seconds", isError: true };
  const timeoutMs = timeoutSeconds * 1000;
  const cwd = context?.cwd ?? process.cwd();

  // An earlier tool in the same batch may have been interrupted.
  const wait = !signal?.aborted && waitForShellStart();
  if (wait) await wait;
  if (signal?.aborted) return { output: formatToolAbortMessage(signal, "0.0"), isError: false };

  const startTime = Date.now();
  const executionId = randomUUID();
  const inputEnv = input.env && typeof input.env === "object" && !Array.isArray(input.env)
    ? Object.fromEntries(Object.entries(input.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
    : {};

  const commandEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...(context?.conversationId ? { EXOCORTEX_PARENT_CONV_ID: context.conversationId } : {}),
    EXOCORTEX_SOCKET: socketPath(),
    ...(context?.provider ? { EXOCORTEX_PARENT_PROVIDER: context.provider } : {}),
    ...(context?.model ? { EXOCORTEX_PARENT_MODEL: context.model } : {}),
    EXOCORTEX_WORKSPACE: cwd,
    ...inputEnv,
  };
  // A sandboxed app conversation's command runs under bubblewrap, or not at all.
  let sandboxed: SandboxedShell | undefined;
  try {
    sandboxed = context?.sandbox ? sandboxedShell(context.sandbox, cwd, commandEnv) : undefined;
  } catch (err) {
    return { output: `Error: ${err instanceof Error ? err.message : String(err)}`, isError: true };
  }

  return new Promise((resolve) => {
    let runner: ChildProcessWithoutNullStreams;
    let capturePath: string;
    try {
      capturePath = toolOutputPath("exocortex-bash", executionId);
      runner = spawnShellRunner({
        cwd,
        executionId,
        runnerPathOverride: isolatedRunnerPathForTest,
        env: sandboxed ? { ...commandEnv, ...sandboxed.env } : commandEnv,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      resolve({ output: `Error starting isolated bash runner: ${message}`, isError: true, failureKind: "infrastructure" });
      return;
    }

    // Only hold another task's completion once the launcher exists to
    // report whether the kill ran, including startup errors and close.
    const intentionalStops = markIntentionalBackgroundTaskStops(command, context?.conversationId);
    let commandPid: number | undefined;
    let settled = false;
    let finalReceived = false;
    let bgTimer: ReturnType<typeof setTimeout> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let helperKillTimer: ReturnType<typeof setTimeout> | undefined;
    let backgrounderCleared = false;
    let backgroundTaskTracked = false;
    // The runner can outlive its shell and the PID can be reused. The PID
    // index names the latest task, while completion belongs to this one.
    let ownTracking: TrackedBackgroundProcess | undefined;
    let backgroundRequested = false;
    let backgroundTrigger: "timeout" | "manual" | "steer" | "explicit" = "timeout";
    let wasBackgrounded = false;
    let completionNotified = false;
    let processFailure: string | undefined;
    let timedOut = false;
    let runnerStderr = "";
    let backgroundRequestedAt: number | undefined;
    let recoveryRecordPath: string | undefined;
    let removeAbortListener = () => {};

    const backgroundTaskId = () => commandPid
      ? `bash:${commandPid}:${startTime.toString(36)}`
      : "bash:unknown";

    async function readCapturedOutput(): Promise<string | Error> {
      let handle: Awaited<ReturnType<typeof open>> | undefined;
      try {
        handle = await open(capturePath, "r");
        const stat = await handle.stat();
        const length = Math.min(MAX_OUTPUT_BYTES, Math.max(0, stat.size));
        const buffer = Buffer.allocUnsafe(length);
        let offset = 0;
        while (offset < length) {
          const { bytesRead } = await handle.read(buffer, offset, length - offset, offset);
          if (bytesRead === 0) throw new Error("Output capture ended during read.");
          offset += bytesRead;
        }
        return buffer.subarray(0, offset).toString("utf8");
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        const path = discardOutputFile || (err as NodeJS.ErrnoException).code === "ENOENT" ? "" : `\nOutput file: ${capturePath}`;
        return new Error(`could not read command output: ${detail}${path}`);
      } finally {
        await handle?.close().catch(() => {});
      }
    }

    function removeCapture(): void {
      void rm(capturePath, { force: true }).catch(() => {});
    }

    function formatCapturedOutput(output: string, byteTruncated: boolean, outputError?: string): string {
      if (output.length > maxOutputChars) {
        const preview = buildSpillPreview(
          output,
          byteTruncated,
          maxOutputChars,
          outputError || discardOutputFile ? undefined : capturePath,
          outputError ?? (discardOutputFile ? "discarded by automation output policy" : undefined),
        );
        if (discardOutputFile) removeCapture();
        return preview;
      }
      if (byteTruncated) return `${output}\n... (output byte-truncated at 1MB)`;
      removeCapture();
      return output;
    }

    function notifyBackgroundTaskCompletion(code: number | null, signal: string | null, endedAt = Date.now()): void {
      if (!wasBackgrounded || completionNotified || !commandPid) return;
      completionNotified = true;
      if (context?.conversationId) recordBackgroundTaskCompletion(context.conversationId, {
        taskId: backgroundTaskId(), toolName: "bash", title: command!,
        startedAt: startTime, endedAt, exitCode: code, signal,
        ...(processFailure ? { failure: processFailure } : { outputPath: capturePath }),
      });
      const tracked = ownTracking;
      // A kill of this task is still running (it may be what ended it): whether
      // the model hears of the completion depends on that kill's outcome.
      if (tracked?.stopsInFlight) {
        tracked.heldCompletion = suppressed => deliverBackgroundTaskCompletion(code, signal, endedAt, suppressed);
        return;
      }
      if (trackedBackgroundProcesses.get(commandPid) === tracked) trackedBackgroundProcesses.delete(commandPid);
      void deliverBackgroundTaskCompletion(code, signal, endedAt, tracked?.suppressCompletionNotification === true);
    }

    async function deliverBackgroundTaskCompletion(code: number | null, signal: string | null, endedAt: number, suppressed: boolean): Promise<void> {
      let completionAccepted = suppressed;
      if (!suppressed) {
        const completionCallback = context?.onBackgroundTaskComplete;
        if (!completionCallback) {
          completionAccepted = true;
        } else {
          try {
            const accepted = completionCallback({
              taskId: backgroundTaskId(),
              toolName: "bash",
              title: command!,
              startedAt: startTime,
              endedAt,
              exitCode: code,
              signal,
              ...(processFailure ? {} : { outputPath: capturePath }),
              ...(processFailure ? { outputError: processFailure } : {}),
              ...(processFailure ? { failure: processFailure } : {}),
            });
            completionAccepted = accepted ? await accepted : true;
          } catch (err) {
            log("warn", `bash: background completion ${backgroundTaskId()} was not durably accepted: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
      // During restart the runner's completed record is the handoff to the next
      // daemon. In an ordinary live process the callback above owns completion.
      if (recoveryRecordPath && completionAccepted && getDaemonShutdownMode() !== "restart") {
        removeBackgroundTaskRecord(recoveryRecordPath);
      }
    }

    function setBackgroundTaskTracked(active: boolean, backgroundedAt?: number): void {
      if (!commandPid || backgroundTaskTracked === active) return;
      backgroundTaskTracked = active;
      context?.setBackgroundTaskActive?.(
        backgroundTaskId(),
        active,
        active ? {
          title: command!,
          startedAt: startTime,
          toolName: "bash",
          pid: commandPid,
          backgroundedAt: backgroundedAt ?? Date.now(),
          outputPath: capturePath,
          cwd,
          stop: (suppressCompletionNotification) => {
            const tracked = trackedBackgroundProcesses.get(commandPid!);
            if (!backgroundTaskTracked || tracked?.taskId !== backgroundTaskId()) return false;
            // The shell may have exited while a descendant still holds the
            // output pipes. Only the runner can release those pipes on stop.
            if (!writeRunnerRequest({ type: "stop" }) && !killProcessGroup(commandPid!)) return false;
            if (suppressCompletionNotification) {
              tracked.suppressCompletionNotification = true;
              if (tracked.recordPath) {
                try { suppressBackgroundTaskNotification(tracked.recordPath); } catch { /* best effort */ }
              }
            }
            return true;
          },
        } : undefined,
      );
    }

    function killCommandGroup(pid: number): void {
      // An old timeout or launcher failure must not signal a replacement task.
      if (!ownTracking || trackedBackgroundProcesses.get(pid) === ownTracking) killProcessGroup(pid);
    }

    function clearRegisteredBackgrounder(): void {
      if (backgrounderCleared) return;
      backgrounderCleared = true;
      context?.registerBackgrounder?.(null);
    }

    function writeRunnerRequest(request: object): boolean {
      if (!runner.stdin.writable || runner.stdin.destroyed) return false;
      try {
        runner.stdin.write(jsonLine(request));
        return true;
      } catch {
        return false;
      }
    }

    function scheduleRunnerFallbackKill(): void {
      if (helperKillTimer) return;
      helperKillTimer = setTimeout(() => {
        try { runner.kill("SIGKILL"); } catch { /* already exited */ }
      }, 1_500);
      helperKillTimer.unref?.();
    }

    function backgroundNow(trigger: "timeout" | "manual" | "steer" | "explicit"): boolean {
      if (settled || timedOut || backgroundRequested || !commandPid) return false;
      if (bgTimer) {
        clearTimeout(bgTimer);
        bgTimer = undefined;
      }
      backgroundRequested = true;
      backgroundTrigger = trigger;
      backgroundRequestedAt = Date.now();
      clearRegisteredBackgrounder();
      const taskId = backgroundTaskId();
      recoveryRecordPath = context?.conversationId
        ? backgroundTaskRecordPath(taskId)
        : undefined;
      if (recoveryRecordPath) trackBackgroundTaskChannel(recoveryRecordPath, runner);
      if (!writeRunnerRequest({
        type: "background",
        ...(context?.conversationId && recoveryRecordPath ? {
          recovery: {
            recordPath: recoveryRecordPath,
            taskId,
            ownerConversationId: context.conversationId,
            title: command,
            startedAt: startTime,
            backgroundedAt: backgroundRequestedAt,
            originDaemonPid: process.pid,
            outputPath: capturePath,
            cwd,
            timeoutAt: startTime + timeoutMs,
          },
        } : {}),
      })) {
        backgroundRequested = false;
        processFailure ??= "isolated bash runner closed before backgrounding";
        return false;
      }
      return true;
    }

    function cancelPendingDetach(reason: "foreground-timeout" | "foreground-abort"): void {
      // The runner writes a recovery record before acknowledging detach, and
      // can replace it after loss of the launcher. This call stayed foreground.
      if (!backgroundRequested || settled || !recoveryRecordPath) return;
      try { suppressBackgroundTaskNotification(recoveryRecordPath, reason); }
      catch (err) { log("warn", `bash: could not suppress cancelled task ${backgroundTaskId()}: ${err}`); }
    }

    // ── Abort handling: kill entire process group on signal ────
    // Resolves immediately with elapsed time + partial output so the
    // agent loop doesn't block. The process cleanup continues in the
    // background via killProcessGroup.
    if (signal) {
      const onAbort = () => {
        cancelPendingDetach("foreground-abort");
        if (bgTimer) clearTimeout(bgTimer);
        if (timeoutTimer) clearTimeout(timeoutTimer);
        clearRegisteredBackgrounder();
        settleBackgroundTaskStops(intentionalStops, false);
        // The runner also releases output held open by descendants that left
        // the group, so it exits instead of lingering with them.
        writeRunnerRequest({ type: "stop" });
        if (commandPid) killCommandGroup(commandPid);
        else try { runner.kill(); } catch { /* already exited */ }
        scheduleRunnerFallbackKill();
        if (settled) return;
        settled = true;
        const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
        void readCapturedOutput().then((captured) => {
          const reason = formatToolAbortMessage(signal, elapsed);
          if (captured instanceof Error) {
            if (discardOutputFile) removeCapture();
            resolve({ output: commandPid ? `${reason} ${captured.message}` : reason, isError: false });
            return;
          }
          const partial = formatCapturedOutput(captured.trimEnd(), captured.length >= MAX_OUTPUT_BYTES);
          resolve({ output: partial ? `${reason} Partial output captured:\n${partial}` : reason, isError: false });
        });
      };
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
        removeAbortListener = () => signal.removeEventListener("abort", onAbort);
        runner.on("close", removeAbortListener);
      }
    }

    function timeoutMessage(): string {
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      return `Error: command timed out after ${elapsed}s`;
    }

    function failLauncher(detail: string): void {
      if (settled) return;
      settled = true;
      removeCapture();
      // A launcher error while stopping the command cannot undo its timeout.
      if (timedOut && backgroundRequested) resolve({ output: timeoutMessage(), isError: true });
      else resolve({ output: `Error: ${detail}`, isError: true, failureKind: "infrastructure" });
    }

    function finishFromRunnerRecord(): boolean {
      if (!wasBackgrounded || !recoveryRecordPath) return false;
      const exit = recordedBackgroundExit(recoveryRecordPath, backgroundTaskId(), capturePath);
      if (!exit) return false;
      processFailure = exit.failure;
      void handleFinal(exit.exitCode, exit.signal, exit.byteTruncated, exit.outputError, exit.endedAt);
      return true;
    }

    async function handleFinal(code: number | null, sig: string | null, byteTruncated: boolean, outputError?: string, endedAt?: number): Promise<void> {
      finalReceived = true;
      if (bgTimer) clearTimeout(bgTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (helperKillTimer) clearTimeout(helperKillTimer);
      removeAbortListener();
      settleBackgroundTaskStops(intentionalStops, code === 0);
      clearRegisteredBackgrounder();
      if (outputError) processFailure ??= outputError;
      notifyBackgroundTaskCompletion(code, sig, endedAt);
      setBackgroundTaskTracked(false);
      if (settled) return;
      settled = true;

      // A failed read is not an empty capture. Leave the file available for
      // inspection unless this invocation explicitly discards its output.
      const captured = await readCapturedOutput();
      let output = "";
      if (captured instanceof Error) {
        processFailure ??= captured.message;
        if (discardOutputFile) removeCapture();
      } else {
        output = formatCapturedOutput(captured, byteTruncated, outputError);
      }
      if (timedOut) {
        output = `${timeoutMessage()}${output ? `\n${output}` : ""}`;
      } else if (processFailure && !output) {
        output = `Error: ${processFailure}`;
      }
      if (code !== 0 && code !== null) {
        output += `\n(exit code ${code})`;
      }
      if (sig) output += `\n(terminated by signal ${sig})`;
      resolve({
        output,
        isError: timedOut || Boolean(processFailure) || Boolean(sig) || (code !== 0 && code !== null),
        exitCode: code,
        ...(processFailure && !timedOut ? { failureKind: "infrastructure" as const } : {}),
      });
    }

    async function handleBackgrounded(byteTruncated: boolean, outputError?: string): Promise<void> {
      if (settled || timedOut || !commandPid) return;
      wasBackgrounded = true;
      settled = true;
      removeAbortListener();
      if (outputError) processFailure ??= outputError;
      ownTracking = {
        conversationId: context?.conversationId,
        taskId: backgroundTaskId(),
        ...(recoveryRecordPath ? { recordPath: recoveryRecordPath } : {}),
        suppressCompletionNotification: false,
      };
      trackedBackgroundProcesses.set(commandPid, ownTracking);
      const backgroundedAt = backgroundRequestedAt ?? Date.now();
      setBackgroundTaskTracked(true, backgroundedAt);

      // Failure to read a preview is local to this response. The runner can
      // still finish successfully and provide the complete output file.
      const captured = await readCapturedOutput();
      let preview = captured instanceof Error ? captured.message : captured.trimEnd();
      if (preview.length > maxOutputChars) {
        preview = buildSpillPreview(preview, byteTruncated, maxOutputChars, outputError ? undefined : capturePath, outputError);
      }
      let output = preview ? `${preview}\n\n` : "";
      const checkCmd = isWindows
        ? `bash "if (Get-Process -Id ${commandPid} -ErrorAction SilentlyContinue) { 'running' } else { 'exited' }"`
        : `bash "kill -0 -- -${commandPid} 2>/dev/null && echo running || echo exited"`;
      const stopCmd = isWindows
        ? `bash "taskkill /T /F /PID ${commandPid}"`
        : `bash "kill -- -${commandPid}"`;
      const headline = backgroundTrigger === "explicit"
        ? `⏳ Command backgrounded immediately by request (PID ${commandPid}).`
        : backgroundTrigger === "manual"
          ? `⏳ Command backgrounded on user request after ${((Date.now() - startTime) / 1000).toFixed(1)}s (PID ${commandPid}).`
          : backgroundTrigger === "steer"
            ? `⏳ Command backgrounded after ${((Date.now() - startTime) / 1000).toFixed(1)}s because the user sent a message; it is still running (PID ${commandPid}).`
            : `⏳ Command backgrounded — still running after ${Math.round((backgroundAfterMs ?? 0) / 1000)}s (PID ${commandPid}).`;
      output += [
        headline,
        ...(outputError
          ? ["Output could not be redirected to a temp file. Additional output may be unavailable."]
          : [
              `Output is being written to: ${capturePath}`,
              "• View output so far → read tool on that file",
              `• Wait for it to finish → chrono wait with task_id="${backgroundTaskId()}", max_wait=<duration> and what=<what it is>`,
            ]),
        `• Check if still running → ${checkCmd}`,
        `• Stop it → ${stopCmd}`,
      ].join("\n");
      resolve({ output, isError: false });
    }

    interface RunnerEvent {
      type: "started" | "backgrounded" | "error" | "close";
      pid?: number;
      message?: string;
      code?: number | null;
      signal?: string | null;
      byteTruncated?: boolean;
      outputError?: string;
    }

    function handleRunnerEvent(event: RunnerEvent): void {
      if (event.type === "started" && event.pid) {
        commandPid = event.pid;
        // A stop during startup already cleared this call's backgrounder.
        // Keep the PID for cleanup without installing new controls or timers.
        if (settled || timedOut) return;
        if (context?.registerBackgrounder) {
          context.registerBackgrounder({
            toolName: "bash",
            toolCallId: context.toolCallId,
            background: (reason = "manual") => backgroundNow(reason),
          });
        }
        if (backgroundImmediately) queueMicrotask(() => backgroundNow("explicit"));
        else if (backgroundAfterMs && backgroundAfterMs > 0) {
          const remaining = Math.max(1, backgroundAfterMs - (Date.now() - startTime));
          bgTimer = setTimeout(() => backgroundNow("timeout"), timerDelayMs(remaining));
        }
        return;
      }
      if (event.type === "backgrounded") {
        void handleBackgrounded(Boolean(event.byteTruncated), event.outputError);
        return;
      }
      if (event.type === "error") {
        processFailure = event.message ?? "isolated bash runner failed";
        return;
      }
      if (event.type === "close") {
        // Only the protocol close guarantees the runner finished writing.
        if ((timedOut || signal?.aborted) && backgroundRequested && !wasBackgrounded && recoveryRecordPath) {
          removeBackgroundTaskRecord(recoveryRecordPath);
        }
        void handleFinal(event.code ?? null, event.signal ?? null, Boolean(event.byteTruncated), event.outputError);
      }
    }

    let protocolBuffer = "";
    runner.stdout.on("data", (data: Buffer) => {
      protocolBuffer += data.toString("utf8");
      let newline: number;
      while ((newline = protocolBuffer.indexOf("\n")) !== -1) {
        const line = protocolBuffer.slice(0, newline);
        protocolBuffer = protocolBuffer.slice(newline + 1);
        if (!line) continue;
        try { handleRunnerEvent(JSON.parse(line) as RunnerEvent); }
        catch { processFailure = "isolated bash runner emitted invalid protocol data"; }
      }
    });
    runner.stderr.on("data", (data: Buffer) => {
      if (runnerStderr.length < 2_000) runnerStderr += data.toString("utf8").slice(0, 2_000 - runnerStderr.length);
    });
    runner.stdin.on("error", () => { /* runner lifecycle handles the failure */ });
    runner.on("error", (err) => {
      if (finalReceived || finishFromRunnerRecord()) return;
      settleBackgroundTaskStops(intentionalStops, false);
      processFailure = err.message;
      if (commandPid) killCommandGroup(commandPid);
      if (wasBackgrounded) {
        notifyBackgroundTaskCompletion(null, null);
        setBackgroundTaskTracked(false);
      }
      failLauncher(err.message);
    });
    runner.on("close", (_code, runnerSignal) => {
      if (finalReceived || finishFromRunnerRecord()) return;
      if (bgTimer) clearTimeout(bgTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      clearRegisteredBackgrounder();
      settleBackgroundTaskStops(intentionalStops, false);
      processFailure ??= timedOut
        ? "command timed out before the isolated runner completed startup"
        : "isolated bash runner exited unexpectedly";
      if (commandPid) killCommandGroup(commandPid);
      if (wasBackgrounded) {
        notifyBackgroundTaskCompletion(null, runnerSignal);
        setBackgroundTaskTracked(false);
      }
      failLauncher(runnerStderr.trim() || processFailure);
    });

    writeRunnerRequest({
      type: "start",
      command,
      outputPath: capturePath,
      windows: isWindows,
      cwd,
      env: sandboxed?.env ?? commandEnv,
      ...(sandboxed ? { wrap: sandboxed.wrap } : {}),
      ...(typeof input.stdin === "string" ? { stdin: input.stdin } : {}),
      terminateOnParentExit: true,
      // A backgrounded command (a dev server, tail -f, yes) can write without
      // end; keep at most this much of it.
      backgroundCaptureLimitBytes: BACKGROUND_CAPTURE_LIMIT_BYTES,
      timeoutMs: typeof input.runner_timeout_ms === "number" ? input.runner_timeout_ms : timeoutMs,
    });

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      cancelPendingDetach("foreground-timeout");
      if (bgTimer) clearTimeout(bgTimer);
      clearRegisteredBackgrounder();
      writeRunnerRequest({ type: "stop" });
      if (commandPid) killCommandGroup(commandPid);
      else try { runner.kill(); } catch { /* already exited */ }
      scheduleRunnerFallbackKill();
    }, timerDelayMs(timeoutMs));
    timeoutTimer.unref?.();
  });
}

// ── Summary ────────────────────────────────────────────────────────

function summarize(input: Record<string, unknown>): ToolSummary {
  const command = getString(input, "command") ?? "";
  return { label: "$", detail: summarizeParams(command, input, ["command"]) };
}

// ── Tool definition ────────────────────────────────────────────────

const shellName = isWindows ? "PowerShell" : "bash";

const TEXT = toolTextSource("bash", () => ({ shell: shellName, backgroundSeconds: String(TOOL_BACKGROUND_SECONDS) }));

export const bash: Tool = {
  name: "bash",
  get description() { return TEXT.description(); },
  parallelSafety: "exclusive",
  defaultTimeoutMs: null,
  watchdogExempt: true,
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: `The ${shellName} command to execute` },
      stdin: { type: "string", description: "Optional literal text provided to the command on standard input." },
      timeout_seconds: { type: "number", description: `Timeout in seconds (default ${DEFAULT_TIMEOUT_SECONDS})` },
      background: { type: "boolean", description: "Background immediately after spawning and return the PID/output file without waiting. Cannot be combined with await." },
      await: { type: "number", description: "Seconds greater than 0 to wait before backgrounding this command. Cannot be combined with background=true." },
      max_output_chars: { type: "number", description: `Maximum command-output characters to include inline before spilling full output to a temp file (default ${DEFAULT_INLINE_OUTPUT_CHARS}, min ${MIN_INLINE_OUTPUT_CHARS}, max ${MAX_INLINE_OUTPUT_CHARS}).` },
    },
    required: ["command"],
  },
  get systemHint() { return TEXT.hint(); },
  display: {
    label: "$",
    color: "#d19a66",  // muted amber
  },
  summarize,
  execute: executeBash,
};

export function setIsolatedBashRunnerPathForTest(path: string | null): void {
  isolatedRunnerPathForTest = path;
}
