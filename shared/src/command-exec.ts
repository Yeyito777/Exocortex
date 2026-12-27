/**
 * Runs a model's shell command on this machine for another Exocortex daemon:
 * client_bash for a daemon this machine's TUI (over /ssh) or daemon (over its
 * /proxy link) is connected to, and remote_bash for a daemon that borrows this
 * one's provider through /proxy (run by this daemon).
 *
 * Each command runs in its own process group, so a timeout, a cancel from the
 * daemon, a lost connection, or the TUI exiting stops everything it started.
 *
 * While commands run, the executor says so (`onAlive`) at once and then every
 * EXEC_ALIVE_INTERVAL_MS, so the asking daemon can tell a frozen or vanished
 * machine from a slow command (ExecLiveness) instead of waiting out the timeout.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import { loadInstallId } from "./client-install-id";
import { dataDir } from "./paths";
import { ProcessGroup } from "./process-group";
import type { ClientExecRequestEvent, ClientExecResultCommand, ClientHostInfo } from "./protocol";

const MAX_CAPTURE_BYTES = 1_000_000;
const KILL_GRACE_MS = 200;
const OUTPUT_RELEASE_MS = 300;
const windows = process.platform === "win32";

/** How often a machine running commands says it is still alive. */
export const EXEC_ALIVE_INTERVAL_MS = 10_000;
/** A machine that has not acknowledged a command this long after it was sent is taken as unresponsive. */
export const EXEC_ACK_TIMEOUT_MS = 15_000;
/** A machine silent this long while a command runs is taken as gone. */
export const EXEC_SILENCE_TIMEOUT_MS = 45_000;

export type ClientExecOutcome = Omit<ClientExecResultCommand, "type" | "execId">;

export { INSTALL_ID_PATTERN } from "./client-install-id";

let cachedInstallId: string | null | undefined;

/**
 * This install's ID: random, made once and kept in its data directory
 * (client-install-id), and sent with the machine it announces so a daemon can
 * tell apart two machines with the same user@hostname. Null when it can be
 * neither read nor saved.
 */
export function clientInstallId(): string | null {
  if (cachedInstallId !== undefined) return cachedInstallId;
  cachedInstallId = loadInstallId(join(dataDir(), "client-install-id"));
  return cachedInstallId;
}

/** This machine, as client_bash and remote_bash describe it. */
export function localHostInfo(): ClientHostInfo {
  let user = process.env.USER ?? process.env.USERNAME ?? "";
  try { user = userInfo().username; } catch { /* no passwd entry */ }
  const installId = clientInstallId();
  return { hostname: hostname(), user, platform: process.platform, home: homedir(), ...(installId ? { installId } : {}) };
}

export interface ClientExecutorOptions {
  /** Called with a command's id as soon as it is received, then with every running id each interval. */
  onAlive?: (execIds: string[]) => void;
  aliveIntervalMs?: number;
}

/**
 * The asking side's watch on one command: fails it (`onStall`) when the
 * machine does not acknowledge it in time, or goes silent while it runs.
 * Only for machines that send alive messages.
 */
export class ExecLiveness {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private acknowledged = false;

  constructor(
    private readonly onStall: (phase: "ack" | "silence", afterMs: number) => void,
    ackTimeoutMs = EXEC_ACK_TIMEOUT_MS,
    private readonly silenceTimeoutMs = EXEC_SILENCE_TIMEOUT_MS,
  ) {
    this.arm(ackTimeoutMs, "ack");
  }

  get wasAcknowledged(): boolean { return this.acknowledged; }

  /** The machine said the command is running. */
  heard(): void {
    if (!this.timer) return;
    this.acknowledged = true;
    this.arm(this.silenceTimeoutMs, "silence");
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private arm(ms: number, phase: "ack" | "silence"): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.onStall(phase, ms);
    }, ms);
    this.timer.unref?.();
  }
}

/** Why a stalled command failed, for the model. */
export function execStallMessage(where: string, phase: "ack" | "silence", afterMs: number): string {
  const seconds = Math.round(afterMs / 1000);
  return phase === "ack"
    ? `${where} did not respond within ${seconds}s (frozen, asleep or offline); the command was not confirmed to start there.`
    : `${where} stopped responding while the command ran (silent for ${seconds}s); it may still be running there.`;
}

/** A cwd relative to home, with ~ expanded; null if it is not a directory. */
export function resolveClientCwd(cwd: string | undefined, home = homedir()): string | null {
  const path = !cwd || cwd === "~" ? home
    : cwd.startsWith("~/") ? join(home, cwd.slice(2))
    : isAbsolute(cwd) ? cwd : join(home, cwd);
  try {
    return statSync(path).isDirectory() ? path : null;
  } catch {
    return null;
  }
}

interface RunningCommand {
  child: ChildProcess;
  /** Null on Windows, which has no process groups. */
  group: ProcessGroup | null;
  stopping?: boolean;
}

// Disconnect forgets exec ids immediately, but a command can still be in
// its SIGTERM grace period. process.exit() will never run a pending timer.
const stopOnExit = new Set<RunningCommand>();

function stopBeforeExit(): void {
  for (const command of stopOnExit) {
    if (command.group) command.group.signal("SIGKILL");
    else killTree(command);
  }
}

function releaseExitHook(command: RunningCommand): void {
  stopOnExit.delete(command);
  if (!stopOnExit.size) process.off("exit", stopBeforeExit);
}

/** Stop everything a command started, also when only a background job of it is left. */
function killTree(command: RunningCommand): void {
  const { child, group } = command;
  const pid = child.pid;
  if (!pid || command.stopping) return;
  command.stopping = true;
  if (group) {
    group.signal("SIGTERM");
  } else if (child.exitCode === null && child.signalCode === null) {
    try { spawn("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true }); } catch { /* already gone */ }
  }
  setTimeout(() => {
    group?.signal("SIGKILL");
    releaseExitHook(command);
    // A process out of reach (it left the group, or outlived its shell on
    // Windows) can still hold the output pipes; the command must end anyway.
    setTimeout(() => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, OUTPUT_RELEASE_MS).unref();
  }, KILL_GRACE_MS).unref();
}

export class ClientExecutor {
  private readonly running = new Map<string, RunningCommand>();
  private aliveTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly home = homedir(), private readonly options: ClientExecutorOptions = {}) {}

  get size(): number { return this.running.size; }

  run(request: Pick<ClientExecRequestEvent, "execId" | "command" | "cwd" | "timeoutMs">, done: (outcome: ClientExecOutcome) => void): void {
    const fail = (error: string) => done({ output: "", byteTruncated: false, exitCode: null, signal: null, timedOut: false, error });
    if (this.running.has(request.execId)) return;
    const cwd = resolveClientCwd(request.cwd, this.home);
    if (!cwd) return fail(`Working directory not found: ${request.cwd}`);

    let child: ChildProcess;
    try {
      child = spawn(windows ? "powershell" : "bash", windows ? ["-NoProfile", "-Command", request.command] : ["-c", request.command], {
        cwd,
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: !windows,
        windowsHide: true,
      });
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }

    const running: RunningCommand = { child, group: windows || !child.pid ? null : new ProcessGroup(child.pid) };
    if (!stopOnExit.size) process.once("exit", stopBeforeExit);
    stopOnExit.add(running);
    this.running.set(request.execId, running);
    this.reportAlive(request.execId);
    const chunks: Buffer[] = [];
    let captured = 0;
    let byteTruncated = false;
    let timedOut = false;
    let spawnError: string | undefined;
    const capture = (chunk: Buffer) => {
      const remaining = MAX_CAPTURE_BYTES - captured;
      if (remaining <= 0) { byteTruncated = true; return; }
      const kept = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      if (kept !== chunk) byteTruncated = true;
      chunks.push(kept);
      captured += kept.length;
    };
    child.stdout?.on("data", capture);
    child.stderr?.on("data", capture);

    // Older peers can send delays beyond setTimeout's signed 32-bit
    // range. Bun and Node would then stop the command after one millisecond.
    const timer = request.timeoutMs > 0 ? setTimeout(() => {
      timedOut = true;
      killTree(running);
    }, Math.min(request.timeoutMs, 2_147_483_647)) : undefined;
    timer?.unref();

    let settled = false;
    const settle = (exitCode: number | null, signal: string | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      running.group?.stopWatching();
      if (!running.stopping) releaseExitHook(running);
      this.forget(request.execId, running);
      done({
        output: Buffer.concat(chunks).toString("utf8"),
        byteTruncated,
        exitCode,
        signal,
        timedOut,
        ...(spawnError ? { error: spawnError } : {}),
      });
    };
    child.on("error", error => {
      spawnError = error.message;
      // A process that never started emits no close event.
      if (child.pid === undefined) settle(null, null);
    });
    child.on("exit", () => running.group?.leaderExited());
    child.on("close", (code, signal) => settle(code, signal));
  }

  cancel(execId: string): void {
    const running = this.running.get(execId);
    if (running) killTree(running);
  }

  cancelAll(): void {
    // A connection can be replaced before its children finish exiting.
    // Stop reporting their ids and make them available to the new peer now.
    for (const [execId, running] of this.running) {
      this.forget(execId, running);
      killTree(running);
    }
  }

  private forget(execId: string, running: RunningCommand): void {
    if (this.running.get(execId) !== running) return;
    this.running.delete(execId);
    if (this.running.size === 0) {
      if (this.aliveTimer) clearInterval(this.aliveTimer);
      this.aliveTimer = null;
    }
  }

  /** Acknowledge a command just started, and keep reporting the running ones. */
  private reportAlive(execId: string): void {
    const onAlive = this.options.onAlive;
    if (!onAlive) return;
    onAlive([execId]);
    if (this.aliveTimer) return;
    this.aliveTimer = setInterval(() => {
      if (this.running.size > 0) onAlive([...this.running.keys()]);
    }, this.options.aliveIntervalMs ?? EXEC_ALIVE_INTERVAL_MS);
    this.aliveTimer.unref?.();
  }
}
