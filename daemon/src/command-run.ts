/** One command run to its end, in whichever thread calls this (see commands.ts). */

export interface CommandSpec {
  argv: string[];
  cwd?: string;
  env: Record<string, string | undefined>;
  stdin?: Uint8Array;
  /** Kill it after this long. */
  timeoutMs?: number;
  killSignal?: "SIGTERM" | "SIGKILL";
}

export interface CommandResult {
  stdout: Buffer;
  stderr: Buffer;
  /** 128 + the signal's number when one ended it. */
  exitCode: number;
  signal: string | null;
  /** Killed at the timeout. */
  timedOut: boolean;
}

/** Throws when the program cannot be started. */
export function startCommand(spec: CommandSpec): { kill(): void; done: Promise<CommandResult> } {
  const proc = Bun.spawn(spec.argv, {
    cwd: spec.cwd, env: spec.env, stdin: spec.stdin ?? "ignore", stdout: "pipe", stderr: "pipe",
  });
  let timedOut = false;
  const kill = () => { try { proc.kill(spec.killSignal ?? "SIGTERM"); } catch { /* gone */ } };
  const timer = spec.timeoutMs === undefined ? undefined : setTimeout(() => { timedOut = true; kill(); }, spec.timeoutMs);
  const done = Promise.all([new Response(proc.stdout).arrayBuffer(), new Response(proc.stderr).arrayBuffer(), proc.exited])
    .then(([stdout, stderr, exitCode]) => ({ stdout: Buffer.from(stdout), stderr: Buffer.from(stderr), exitCode, signal: proc.signalCode === null ? null : String(proc.signalCode), timedOut }))
    .finally(() => clearTimeout(timer));
  return { kill, done };
}
