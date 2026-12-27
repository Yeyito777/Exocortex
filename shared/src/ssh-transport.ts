/**
 * SSH transport to a remote daemon's `exocortexd proxy`: the TUI's /ssh route
 * and the daemon's /proxy links both carry the daemon protocol over it.
 */

import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";

const STDERR_LIMIT = 8 * 1024;
/** Bound all pre-pong data, including an unfinished conversation snapshot. */
const PROBE_RETAINED_LIMIT = 32 * 1024 * 1024;
export const DEFAULT_SSH_PROBE_TIMEOUT_MS = 15_000;

export interface SshProcess {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  on(event: string, listener: (...args: any[]) => void): this;
  once(event: string, listener: (...args: any[]) => void): this;
  off(event: string, listener: (...args: any[]) => void): this;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export type SpawnSshProcess = (alias: string) => SshProcess;

export interface SshConnectionReuse {
  /** Private control socket for this alias (see tui/src/ssh-mux.ts). */
  controlPath: string;
  /** How long the shared connection outlives its last session, e.g. "10m". */
  persist: string;
}

/**
 * `ssh … ALIAS exocortexd proxy`. With `reuse`, sessions share one connection
 * through a private ControlMaster socket, so a later connect skips OpenSSH's
 * handshake; otherwise every connection is fresh and never joins a master.
 */
export function sshProxyArgs(alias: string, reuse?: SshConnectionReuse): string[] {
  return [...sshTransportArgs(alias, reuse), "exocortexd", "proxy"];
}

/** Common options for a noninteractive SSH command, through the destination. */
export function sshTransportArgs(alias: string, reuse?: SshConnectionReuse, tty = false): string[] {
  return [
    tty ? "-tt" : "-T",
    // The protocol is large, repetitive JSON (a real sidebar can exceed 1 MB).
    // Let the persistent SSH transport compress it instead of paying that cost
    // on every bootstrap, conversation open, and legacy snapshot.
    "-C",
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=10",
    // A suspended laptop can leave TCP apparently connected long after its
    // network/NAT session is gone. Bound that silence so the TUI's existing
    // reconnect loop runs instead of waiting for the OS TCP timeout.
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3",
    // Never inherit a shared master whose keepalive policy we cannot control:
    // either none, or our own, created with the options above. A stale socket
    // (its master gone) is unlinked by ssh, which then becomes the new master.
    ...(reuse
      ? ["-o", "ControlMaster=auto", "-o", `ControlPath=${reuse.controlPath.replaceAll("%", "%%")}`, "-o", `ControlPersist=${reuse.persist}`]
      : ["-o", "ControlPath=none"]),
    alias,
  ];
}

export function spawnSshProxy(alias: string, reuse?: SshConnectionReuse): SshProcess {
  return spawn("ssh", sshProxyArgs(alias, reuse), {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    shell: false,
  });
}

export function validateSshAlias(alias: string): string | null {
  if (!alias) return "SSH alias cannot be empty.";
  if (alias.length > 255) return "SSH alias is too long.";
  // Destinations are deliberately narrower than arbitrary ssh arguments. This
  // blocks option injection and keeps /ssh tied to named OpenSSH config hosts.
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(alias)) {
    return "SSH alias may contain only letters, numbers, dots, underscores, and hyphens.";
  }
  return null;
}

export function appendSshStderr(current: string, chunk: Buffer | string): string {
  const next = current + (typeof chunk === "string" ? chunk : chunk.toString("utf8"));
  return next.length <= STDERR_LIMIT ? next : next.slice(next.length - STDERR_LIMIT);
}

export function sshStderrSuffix(stderr: string): string {
  const trimmed = stderr.trim();
  return trimmed ? `: ${trimmed}` : "";
}

export interface ProbedSshConnection {
  process: SshProcess;
  /**
   * Raw protocol bytes received after the matching pong in the same data
   * chunk. Kept undecoded: they may end inside a UTF-8 character.
   */
  bufferedStdout: Buffer;
  stderr: string;
  /** After installing the new owner's listeners, check for loss since pong. */
  takeHandoffError(): string | null;
}

// Pausing stdout does not pause child-process events. Adoption may have to
// wait for the previous route to close, or even for a reconnect timer.
function watchHandoff(process: SshProcess): ProbedSshConnection["takeHandoffError"] {
  let failure: string | null = null;
  const onClose = () => { failure ??= "SSH proxy closed before adoption"; };
  const onError = (error: Error) => { failure ??= error.message; };
  process.once("close", onClose);
  process.on("error", onError);
  process.stdin.on("error", onError);
  return () => {
    process.off("close", onClose);
    process.off("error", onError);
    process.stdin.off("error", onError);
    return failure;
  };
}

export interface SshProbe {
  promise: Promise<ProbedSshConnection>;
  cancel(reason: string): void;
}

export interface SshProbeOptions {
  spawnProcess?: SpawnSshProcess;
  timeoutMs?: number;
  /**
   * Commands written before the probe ping. The ping doubles as the adopted
   * connection's bootstrap request, so connection-scoped settings such as
   * client_capabilities must reach the daemon first to shape that bootstrap.
   * Requests here (e.g. the conversation to open) ride the same first flight;
   * their answers precede the pong and are kept in bufferedStdout.
   */
  preamble?: object[];
  /** Keep the correlated bootstrap reply in wire order for a client that negotiates capabilities on it. */
  retainPong?: boolean;
}

/**
 * Verify that an alias reaches an Exocortex daemon before replacing the TUI's
 * current route. On success ownership of the already-authenticated process is
 * transferred to the caller so switching routes does not pay a second SSH
 * handshake. The stream is paused and detached from the probe before resolving.
 */
export function probeSshProxy(alias: string, options: SshProbeOptions = {}): SshProbe {
  const spawnProcess = options.spawnProcess ?? spawnSshProxy;
  const timeoutMs = options.timeoutMs ?? DEFAULT_SSH_PROBE_TIMEOUT_MS;
  let cancelProbe = (_reason: string): void => {};

  const promise = new Promise<ProbedSshConnection>((resolve, reject) => {
    let process: SshProcess;
    try {
      process = spawnProcess(alias);
    } catch (error) {
      reject(error);
      return;
    }

    const reqId = `ssh_probe_${randomUUID()}`;
    const fragments: Buffer[] = [];
    let stdout: Buffer = Buffer.alloc(0);
    /** Protocol lines answered ahead of the pong (preamble requests, broadcasts). */
    const retained: Buffer[] = [];
    let retainedBytes = 0;
    let stderr = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;

    const onStderr = (chunk: Buffer | string) => { stderr = appendSshStderr(stderr, chunk); };
    const onStdout = (chunk: Buffer | string) => {
      if (settled) return;
      // Large opening snapshots span many SSH reads. Scan each byte once
      // and join fragments only when the whole protocol line has arrived.
      stdout = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      while (stdout.length) {
        const newline = stdout.indexOf(0x0a);
        const end = newline < 0 ? stdout.length : newline + 1;
        retainedBytes += end;
        if (retainedBytes > PROBE_RETAINED_LIMIT) {
          finish(new Error("remote daemon returned too much data before the probe response"));
          return;
        }
        fragments.push(stdout.subarray(0, end));
        stdout = stdout.subarray(end);
        if (newline < 0) return;
        const raw = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments);
        fragments.length = 0;
        const line = raw.toString("utf8").trim();
        if (!line) continue;
        try {
          const event = JSON.parse(line);
          if (event?.type === "pong" && event.reqId === reqId) {
            if (options.retainPong) retained.push(raw);
            finish();
            return;
          }
        } catch {
          finish(new Error("remote proxy wrote non-protocol data to stdout"));
          return;
        }
        retained.push(raw);
      }
    };
    const onProcessError = (error: Error) => finish(new Error(`${error.message}${sshStderrSuffix(stderr)}`));
    const onProcessClose = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      const result = signal ? `signal ${signal}` : `exit ${code ?? "unknown"}`;
      finish(new Error(`SSH proxy closed before the daemon replied (${result})${sshStderrSuffix(stderr)}`));
    };
    const onStdinError = (error: Error) => finish(new Error(
      `cannot write SSH probe: ${error.message}${sshStderrSuffix(stderr)}`,
    ));

    const detach = () => {
      process.stderr.off("data", onStderr);
      process.stdout.off("data", onStdout);
      process.off("error", onProcessError);
      process.off("close", onProcessClose);
      process.stdin.off("error", onStdinError);
    };

    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      detach();
      if (error) {
        // No new owner will take over. A pending preamble write can still
        // report EPIPE when we kill SSH, even after the child's close event.
        process.stdin.on("error", () => {});
        process.on("error", () => {});
        try { process.kill(); } catch { /* already gone */ }
        reject(error);
        return;
      }
      process.stdout.pause();
      process.stderr.pause();
      resolve({
        process,
        bufferedStdout: retained.length > 0 ? Buffer.concat([...retained, stdout]) : stdout,
        stderr,
        takeHandoffError: watchHandoff(process),
      });
    };

    cancelProbe = reason => finish(new Error(reason));
    process.stderr.on("data", onStderr);
    process.stdout.on("data", onStdout);
    process.once("error", onProcessError);
    process.once("close", onProcessClose);
    process.stdin.once("error", onStdinError);
    timer = setTimeout(() => finish(new Error(
      `timed out after ${Math.ceil(timeoutMs / 1000)}s${sshStderrSuffix(stderr)}`,
    )), timeoutMs);
    timer.unref?.();
    try {
      const lines = [...(options.preamble ?? []), { type: "ping", reqId }];
      process.stdin.write(lines.map(line => `${JSON.stringify(line)}\n`).join(""));
    } catch (error) {
      finish(new Error(
        `cannot write SSH probe: ${error instanceof Error ? error.message : String(error)}${sshStderrSuffix(stderr)}`,
      ));
    }
  });

  return {
    promise,
    cancel: reason => cancelProbe(reason),
  };
}

export interface SshProbeFallback {
  /** Without a pong by then, a second probe starts on this process (or at once if the first fails). */
  afterMs: number;
  spawnProcess: SpawnSshProcess;
  /** The fallback's connection won. */
  onUsed?: () => void;
}

/**
 * A probe that hedges with a second, fresh connection: through a shared
 * ControlMaster whose own connection died (a laptop that slept), a session
 * gets no answer until ssh's keepalive gives up. The first probe to answer
 * wins; the other is cancelled.
 */
export function probeSshProxyWithFallback(
  alias: string,
  options: SshProbeOptions & { fallback?: (primary: SshProcess) => SshProbeFallback | null },
): SshProbe {
  const { fallback: fallbackFor, ...probeOptions } = options;
  const spawnProcess = probeOptions.spawnProcess ?? spawnSshProxy;
  let primaryProcess: SshProcess | null = null;
  const primary = probeSshProxy(alias, {
    ...probeOptions,
    spawnProcess: target => (primaryProcess = spawnProcess(target)),
  });
  const fallback = primaryProcess && fallbackFor ? fallbackFor(primaryProcess) : null;
  if (!fallback) return primary;
  let cancel!: SshProbe["cancel"];
  const promise = new Promise<ProbedSshConnection>((resolve, reject) => {
    let secondary: SshProbe | null = null;
    let settled = false;
    let primaryFailed = false;
    let secondaryFailure: { error: unknown } | undefined;
    const win = (connection: ProbedSshConnection, usedFallback: boolean) => {
      if (settled) {
        try { connection.process.kill(); } catch { /* already gone */ }
        return;
      }
      settled = true;
      clearTimeout(timer);
      (usedFallback ? primary : secondary)?.cancel("another SSH connection answered first");
      if (usedFallback) fallback.onUsed?.();
      resolve(connection);
    };
    // The fresh connection's failure explains itself best (DNS, auth, network).
    const failIfBothFailed = () => {
      if (settled || !primaryFailed || !secondaryFailure) return;
      settled = true;
      reject(secondaryFailure.error);
    };
    const startSecondary = () => {
      if (secondary || settled) return;
      clearTimeout(timer);
      secondary = probeSshProxy(alias, { ...probeOptions, spawnProcess: fallback.spawnProcess });
      secondary.promise.then(connection => win(connection, true), error => {
        secondaryFailure = { error };
        failIfBothFailed();
      });
    };
    primary.promise.then(connection => win(connection, false), () => {
      primaryFailed = true;
      if (!secondary) startSecondary();
      else failIfBothFailed();
    });
    const timer = setTimeout(startSecondary, fallback.afterMs);
    timer.unref?.();
    cancel = reason => {
      if (settled) return;
      // Settle first so the primary's rejection cannot launch a fresh probe.
      settled = true;
      clearTimeout(timer);
      primary.cancel(reason);
      secondary?.cancel(reason);
      reject(new Error(reason));
    };
  });
  return { promise, cancel };
}
