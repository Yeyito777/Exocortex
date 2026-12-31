/** Codex shell primitives on the same isolated runner used by the Bash tool.
 * Stdin handles are conversation-owned; output and detached tasks use the
 * existing Exocortex task/recovery lifecycle. No shell authority is inferred
 * from read/search access. */
import type { ChildProcessWithoutNullStreams } from "child_process";
import { createInterface } from "readline";
import { jsonLine } from "./json-line";
import { randomInt, randomUUID } from "crypto";
import { open } from "fs/promises";
import { resolve } from "path";
import { socketPath } from "@exocortex/shared/paths";
import { sandboxedShell } from "../app-sandbox-bwrap";
import { backgroundTaskRecordPath, recordedBackgroundExit, removeBackgroundTaskRecord, trackBackgroundTaskChannel } from "../background-task-state";
import type { Tool, ToolExecutionContext, ToolResult } from "./types";
import { safeSlice } from "./util";
import { spawnShellRunner, toolOutputPath, waitForShellStart } from "./shell-runner";
import { bash, killProcessGroup } from "./bash";
import { raceAbort } from "../abort";
import { getDaemonShutdownMode } from "../daemon-lifecycle";
import { recordBackgroundTaskCompletion } from "../conversation-activity";
import { toolTextSource } from "./tool-text";

interface Session {
  id: number;
  owner: string;
  runner?: ChildProcessWithoutNullStreams;
  pid: number;
  outputPath: string;
  cursor: number;
  startedAt: number;
  taskId: string;
  recordPath?: string;
  cwd: string;
  title: string;
  context?: ToolExecutionContext;
  backgrounded: boolean;
  busy: boolean;
  closed: boolean;
  code: number | null;
  signal: string | null;
  error?: string;
  truncated: boolean;
  runnerFailed?: boolean;
  done: Promise<void>;
  finish: () => void;
  ready: Promise<void>;
  started: () => void;
  detached: Promise<void>;
  didDetach: () => void;
}

const sessions = new Map<number, Session>();
const SESSION_TTL_MS = 30 * 60_000;
const MAX_SESSIONS_PER_OWNER = 32;
const CAPTURE_BYTES = 16 * 1024 * 1024;
const HARD_TIMEOUT_MS = 3_600_000;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

function integer(input: Record<string, unknown>, key: string, fallback: number, min: number, max: number): number {
  const value = input[key] ?? fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${key} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function stop(session: Session): boolean {
  if (!session.runner) return false;
  // Signal the runner through its control channel even when systemd-run is the
  // direct child. The runner owns process-group termination/startup races.
  try {
    if (!session.runner.stdin.writable || session.runner.stdin.destroyed) {
      return session.pid ? killProcessGroup(session.pid) : session.runner.kill("SIGTERM");
    }
    session.runner.stdin.write(jsonLine({ type: "stop" }));
    return true;
  } catch {
    if (session.pid) return killProcessGroup(session.pid);
    try { return session.runner.kill("SIGTERM"); } catch { return false; }
  }
}

function complete(session: Session, endedAt = Date.now()): void {
  if (session.closed) return;
  session.closed = true;
  // Runner listeners can retain the whole tool invocation and its turn.
  // Polls of a finished task use only the output file and exit metadata.
  session.runner = undefined;
  session.started();
  session.didDetach();
  session.finish();
  if (session.backgrounded && session.context?.conversationId) recordBackgroundTaskCompletion(session.context.conversationId, {
    taskId: session.taskId, toolName: "exec_command", title: session.title,
    startedAt: session.startedAt, endedAt, exitCode: session.code,
    signal: session.signal, outputPath: session.outputPath,
    ...(session.error ? { failure: session.error } : {}),
  });
  session.context?.setBackgroundTaskActive?.(session.taskId, false);
  // Exec sessions are polling-only: task completion updates the catalog and
  // releases waiters, but never injects a user notification into the model turn.
  // Keep durable state for the replacement daemon once restart preparation begins.
  const handoff = getDaemonShutdownMode() === "restart" && Boolean(session.recordPath);
  // On control-channel failure, retain evidence until recovery can verify the
  // command is gone. A detached process must never disappear from recovery
  // merely because its runner died.
  if (session.recordPath && !handoff && !session.runnerFailed) removeBackgroundTaskRecord(session.recordPath);
  session.context = undefined;
  // A foreground exit never handed out a session id.
  if (!session.backgrounded) {
    sessions.delete(session.id);
    return;
  }
  const cleanup = setTimeout(() => sessions.delete(session.id), SESSION_TTL_MS);
  cleanup.unref();
}

function failRunner(session: Session, message: string): void {
  if (session.closed) return;
  const exit = session.recordPath && recordedBackgroundExit(session.recordPath, session.taskId, session.outputPath);
  if (exit) {
    session.code = exit.exitCode;
    session.signal = exit.signal;
    session.truncated ||= exit.byteTruncated;
    session.error = exit.failure ?? exit.outputError;
    complete(session, exit.endedAt);
    return;
  }
  session.error ??= message;
  session.runnerFailed = true;
  if (session.pid) killProcessGroup(session.pid);
  complete(session);
}

async function waitFor(session: Session, promise: Promise<void>, ms: number, signal?: AbortSignal): Promise<void> {
  const interrupt = () => {
    // Restart cancels a write_stdin wait, but the detached command belongs
    // to the replacement daemon. Ordinary cancellation still stops it.
    if (signal?.reason !== "daemon-restart" || !session.backgrounded || !session.recordPath) stop(session);
    return new DOMException("Aborted", "AbortError");
  };
  if (signal?.aborted) throw interrupt();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>(r => { timer = setTimeout(r, ms); }),
      new Promise<void>((_, reject) => {
        onAbort = () => reject(interrupt());
        signal?.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

async function detach(session: Session, signal?: AbortSignal): Promise<void> {
  if (!session.runner || session.backgrounded) return;
  const now = Date.now();
  session.recordPath = session.owner ? backgroundTaskRecordPath(session.taskId) : undefined;
  if (session.recordPath) trackBackgroundTaskChannel(session.recordPath, session.runner);
  session.runner.stdin.write(jsonLine({
    type: "background",
    ...(session.recordPath ? { recovery: {
      recordPath: session.recordPath, taskId: session.taskId, ownerConversationId: session.owner,
      toolName: "exec_command", title: session.title, startedAt: session.startedAt,
      backgroundedAt: now, originDaemonPid: process.pid, outputPath: session.outputPath,
      cwd: session.cwd, timeoutAt: session.startedAt + HARD_TIMEOUT_MS,
    } } : {}),
  }));
  await waitFor(session, session.detached, 10_000, signal);
  if (!session.closed && !session.backgrounded) {
    stop(session);
    throw new Error("Runner did not acknowledge session detachment; termination requested.");
  }
}

/**
 * Decode output up to an incomplete UTF-8 character at its end. `length` is the
 * bytes decoded, which the text can't tell: a byte that is not UTF-8 becomes
 * U+FFFD, three bytes long.
 */
function decodeOutput(bytes: Buffer, cursor: number, final: boolean): { text: string; length: number } {
  // Only a BOM at the very start of the capture is a signature. Once the
  // command has exited there is no next poll to complete a partial character.
  const decoder = () => new TextDecoder("utf-8", { ignoreBOM: cursor !== 0 });
  const text = decoder().decode(bytes, { stream: !final });
  let length = bytes.length;
  if (!final) {
    while (length > Math.max(0, bytes.length - 3) && decoder().decode(bytes.subarray(0, length)) !== text) length--;
  }
  return { text, length };
}

async function result(session: Session, startedAt: number, tokens: number): Promise<ToolResult> {
  const closed = session.closed;
  let cursor = session.cursor;
  let output = "";
  let originalBytes = 0;
  let clipped = false;
  let readError: string | undefined;
  try {
    const file = await open(session.outputPath, "r");
    try {
      const size = (await file.stat()).size;
      if (size < cursor) throw new Error("Output capture shrank between polls.");
      originalBytes = size - cursor;
      // Approximate token budgets deliberately have a hard byte ceiling too.
      const bytes = Buffer.alloc(Math.min(originalBytes, tokens * 4 + 4));
      // A short read is not a budget limit. Never skip to the end of the
      // snapshot until all the bytes we meant to return have been read.
      for (let offset = 0; offset < bytes.length;) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, cursor + offset);
        if (!bytesRead) throw new Error("Output capture ended during read.");
        offset += bytesRead;
      }
      const decoded = decodeOutput(bytes, cursor, closed && bytes.length === originalBytes);
      output = safeSlice(decoded.text, tokens * 4);
      clipped = originalBytes > bytes.length || output.length < decoded.text.length;
      // Keep an incomplete UTF-8 tail for the next poll. Budget-clipped output
      // remains available in the output artifact instead of being replayed.
      cursor = clipped ? size : cursor + decoded.length;
    } finally { await file.close(); }
  } catch (error) {
    // The runner creates the file before reporting started. A missing file
    // is an error too, but a later poll may be able to read it again.
    readError = `Could not read command output: ${String(error)}`;
  }
  // A runner may flush its last bytes and exit during stat/read/close. Only
  // return an exit code with a final snapshot. Retry once from the same cursor.
  if (!closed && session.closed) return result(session, startedAt, tokens);
  session.cursor = cursor;
  const truncated = session.truncated || clipped;
  const error = session.error ?? readError;
  return {
    output: JSON.stringify({
      wall_time_seconds: (Date.now() - startedAt) / 1000,
      ...(session.closed ? { exit_code: session.code, ...(session.signal ? { signal: session.signal } : {}) } : { session_id: session.id, task_id: session.taskId }),
      output,
      ...(truncated ? { original_token_count: Math.ceil(originalBytes / 4), truncated: true } : {}),
      output_path: session.outputPath,
      ...(error ? { error } : {}),
    }),
    isError: Boolean(error) || (session.closed && session.code !== 0),
    ...(session.closed ? { exitCode: session.code } : {}),
  };
}

async function executeCommand(input: Record<string, unknown>, context?: ToolExecutionContext, signal?: AbortSignal): Promise<ToolResult> {
  let session: Session | undefined;
  try {
    if (typeof input.cmd !== "string" || !input.cmd.trim()) throw new Error("cmd must be a non-empty shell command.");
    const yieldMs = integer(input, "yield_time_ms", 10_000, 0, 30_000);
    const tokens = integer(input, "max_output_tokens", 10_000, 1, 30_000);
    for (const key of ["tty", "login"]) if (input[key] !== undefined && typeof input[key] !== "boolean") throw new Error(`${key} must be a boolean.`);
    for (const key of ["workdir", "shell"]) if (input[key] !== undefined && (typeof input[key] !== "string" || !input[key])) throw new Error(`${key} must be a non-empty string.`);
    // Never imply a sandbox/approval policy exists when it does not.
    for (const key of ["sandbox_permissions", "additional_permissions", "environment_id"]) if (input[key] !== undefined) throw new Error(`${key} is not supported by this local executor.`);
    const wait = !signal?.aborted && waitForShellStart();
    if (wait) await wait;
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const owner = context?.conversationId ?? "";
    if ([...sessions.values()].filter(s => s.owner === owner && !s.closed).length >= MAX_SESSIONS_PER_OWNER) throw new Error("Too many running shell sessions. Stop or finish an existing session first.");
    const windows = process.platform === "win32";
    if (windows && input.tty) throw new Error("PTY execution is currently supported on POSIX only.");
    const cwd = typeof input.workdir === "string" ? resolve(context?.cwd ?? process.cwd(), input.workdir) : context?.cwd ?? process.cwd();
    // Codex-compatible schemas must not change Exocortex's execution environment:
    // default to legacy non-login Bash (PowerShell on Windows), not $SHELL or a
    // login/interactive shell. Startup profiles can replace the daemon's PATH and
    // auth setup. Different shell/login behavior requires an explicit tool input.
    const shell = typeof input.shell === "string" ? input.shell : windows ? "powershell" : "bash";
    const command = input.cmd;
    let id: number;
    do { id = randomInt(1, 2 ** 31); } while (sessions.has(id));
    const startedAt = Date.now();
    const ready = deferred(), done = deferred(), detached = deferred();
    const outputPath = toolOutputPath("exocortex-exec", randomUUID());
    const env = {
      ...process.env, EXOCORTEX_SOCKET: socketPath(), EXOCORTEX_WORKSPACE: cwd,
      ...(owner ? { EXOCORTEX_PARENT_CONV_ID: owner } : {}),
      ...(context?.provider ? { EXOCORTEX_PARENT_PROVIDER: context.provider } : {}),
      ...(context?.model ? { EXOCORTEX_PARENT_MODEL: context.model } : {}),
    };
    // A sandboxed app conversation's command runs under bubblewrap, or not at all.
    const sandboxed = context?.sandbox ? sandboxedShell(context.sandbox, cwd, env, { tty: input.tty === true }) : undefined;
    const runner = spawnShellRunner({
      cwd, executionId: randomUUID(), env: sandboxed ? { ...env, ...sandboxed.env } : env,
    });
    session = {
      id, owner, runner, pid: 0, outputPath, cursor: 0, startedAt, taskId: `exec:${id}:${startedAt.toString(36)}`,
      cwd, title: input.cmd, context, backgrounded: false, busy: true, closed: false, code: null, signal: null, truncated: false,
      ready: ready.promise, started: ready.resolve, done: done.promise, finish: done.resolve, detached: detached.promise, didDetach: detached.resolve,
    };
    const active = session;
    sessions.set(id, active);
    runner.stdin.on("error", () => {});
    runner.stderr.on("data", () => { /* Only protocol errors are returned; do not accumulate unbounded helper stderr. */ });
    runner.on("error", error => failRunner(active, error.message));
    runner.on("close", (code, signal) => {
      // A launcher can exit before "started" arrives from the runner. Drain
      // its PID for cleanup first. spawnShellRunner bounds this wait on failure.
      failRunner(active, code !== 0 || signal
        ? `Shell runner exited unexpectedly (${signal ?? code}); command termination requested.`
        : "Shell runner disconnected before reporting completion; command termination requested.");
    });
    createInterface({ input: runner.stdout, crlfDelay: Infinity }).on("line", line => {
      if (active.closed) return;
      try {
        const event = JSON.parse(line);
        if (event.type === "started") { active.pid = event.pid; active.started(); }
        else if (event.type === "backgrounded") {
          active.backgrounded = true;
          active.truncated ||= event.byteTruncated === true;
          active.didDetach();
          if (!active.closed) active.context?.setBackgroundTaskActive?.(active.taskId, true, {
            title: active.title, startedAt, toolName: "exec_command", pid: active.pid,
            backgroundedAt: Date.now(), outputPath, cwd, stop: () => stop(active),
          });
        } else if (event.type === "error") { active.error = event.message; stop(active); }
        else if (event.type === "close") {
          active.code = event.code; active.signal = event.signal; active.truncated ||= event.byteTruncated === true;
          active.error ??= event.outputError;
          complete(active);
        }
      } catch { active.error = "Invalid shell runner protocol response."; stop(active); }
    });
    // systemd-run does not forward its client's environment to the service.
    // Carry it over the private runner protocol, as the legacy Bash tool does.
    runner.stdin.write(jsonLine({ type: "start", command, outputPath, windows, cwd, shell, env: sandboxed?.env ?? env,
      ...(sandboxed ? { wrap: sandboxed.wrap } : {}),
      login: input.login === true, tty: input.tty === true, keepStdinOpen: true,
      terminateOnParentExit: true, timeoutMs: HARD_TIMEOUT_MS, captureLimitBytes: CAPTURE_BYTES,
    }));
    await waitFor(active, active.ready, 10_000, signal);
    if (!active.pid && !active.closed) throw new Error("Shell runner startup timed out; termination requested.");
    const manual = deferred();
    context?.registerBackgrounder?.({ toolName: "exec_command", toolCallId: context.toolCallId, background: () => { manual.resolve(); return !active.closed; } });
    try { await waitFor(active, Promise.race([active.done, manual.promise]), Math.max(0, yieldMs - (Date.now() - startedAt)), signal); }
    finally { context?.registerBackgrounder?.(null); }
    await detach(active, signal);
    // Until this first response returns, nobody has the session id. The
    // registry drops an interrupted result, so stop even if disk I/O stalls.
    return await raceAbort(result(active, startedAt, tokens), signal);
  } catch (error) {
    if (session && !session.closed) stop(session);
    return { output: `exec_command: ${error instanceof Error ? error.message : String(error)}`, isError: true };
  } finally { if (session) session.busy = false; }
}

async function executeStdin(input: Record<string, unknown>, context?: ToolExecutionContext, signal?: AbortSignal): Promise<ToolResult> {
  let session: Session | undefined;
  try {
    const id = integer(input, "session_id", 0, 1, 2 ** 31 - 1);
    const chars = input.chars ?? "";
    if (typeof chars !== "string") throw new Error("chars must be a string.");
    const yieldMs = integer(input, "yield_time_ms", chars ? 250 : 5_000, 0, chars ? 30_000 : 300_000);
    const tokens = integer(input, "max_output_tokens", 10_000, 1, 30_000);
    const candidate = sessions.get(id);
    if (!candidate || candidate.owner !== (context?.conversationId ?? "")) throw new Error("Unknown session in this conversation. Sessions cannot be resumed through stdin after a daemon restart; inspect the recovered task/output instead.");
    if (candidate.busy) throw new Error("Session already has an active input/wait call.");
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    session = candidate;
    session.busy = true;
    const startedAt = Date.now();
    if (chars) {
      if (!session.runner) throw new Error("Session has already exited; input was not sent. Poll without chars for its final output.");
      session.runner.stdin.write(jsonLine({ type: "input", chars }));
    }
    // The command already runs detached: the background key or a steer only ends this wait.
    const manual = deferred();
    context?.registerBackgrounder?.({ toolName: "write_stdin", toolCallId: context.toolCallId, background: () => { manual.resolve(); return !candidate.closed; } });
    try { await waitFor(session, Promise.race([session.done, manual.promise]), yieldMs, signal); }
    finally { context?.registerBackgrounder?.(null); }
    // The registry discards an interrupted poll even if it was already reading
    // the capture. Keep its unread bytes available before releasing busy.
    const cursor = session.cursor;
    const response = await result(session, startedAt, tokens);
    if (signal?.aborted) {
      session.cursor = cursor;
      throw new DOMException("Aborted", "AbortError");
    }
    return response;
  } catch (error) {
    return { output: `write_stdin: ${error instanceof Error ? error.message : String(error)}`, isError: true };
  } finally { if (session) session.busy = false; }
}

const EXEC_COMMAND_TEXT = toolTextSource("exec_command");

export const execCommand: Tool = {
  name: "exec_command",
  get description() { return EXEC_COMMAND_TEXT.description(); },
  parallelSafety: "exclusive", defaultTimeoutMs: null, watchdogExempt: true,
  inputSchema: { type: "object", additionalProperties: false, required: ["cmd"], properties: {
    cmd: { type: "string", description: "Shell command to execute." },
    workdir: { type: "string", description: "Working directory. Defaults to the conversation workspace." },
    shell: { type: "string", description: "Shell binary. Defaults to bash on POSIX or PowerShell on Windows, matching the legacy shell tool." },
    login: { type: "boolean", description: "Run as a login shell. Defaults to false to preserve the daemon's configured environment." },
    tty: { type: "boolean", description: "Allocate a PTY (POSIX only). Defaults to false." },
    yield_time_ms: { type: "integer", minimum: 0, maximum: 30000, description: "Time to wait before yielding a running session, not a kill timeout. Defaults to 10000 ms." },
    max_output_tokens: { type: "integer", minimum: 1, maximum: 30000, description: "Approximate output token budget. Defaults to 10000." },
  } },
  get systemHint() { return EXEC_COMMAND_TEXT.hint(); },
  display: bash.display,
  summarize: input => ({ label: "$", detail: String(input.cmd ?? "") }), execute: executeCommand,
};

const WRITE_STDIN_TEXT = toolTextSource("write_stdin");

export const writeStdin: Tool = {
  name: "write_stdin",
  get description() { return WRITE_STDIN_TEXT.description(); },
  get systemHint() { return WRITE_STDIN_TEXT.hint(); },
  parallelSafety: "exclusive", defaultTimeoutMs: null, watchdogExempt: true,
  inputSchema: { type: "object", additionalProperties: false, required: ["session_id"], properties: {
    session_id: { type: "integer", description: "Session identifier returned by exec_command." },
    chars: { type: "string", description: "Text to send to stdin. For a PTY, control characters such as Ctrl-C (\\u0003) work too." },
    yield_time_ms: { type: "integer", minimum: 0, maximum: 300000, description: "Wait before returning output. Writes default to 250 ms (max 30000); empty polls default to 5000 ms (max 300000)." },
    max_output_tokens: { type: "integer", minimum: 1, maximum: 30000, description: "Approximate output token budget. Defaults to 10000." },
  } },
  display: { label: "Stdin", color: bash.display.color }, summarize: input => ({ label: "Stdin", detail: String(input.session_id ?? "") }), execute: executeStdin,
};

export const unifiedExecInternalsForTest = {
  sessions,
  stopAll: () => { for (const session of sessions.values()) stop(session); },
};
