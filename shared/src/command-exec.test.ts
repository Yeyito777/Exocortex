import { afterEach, describe, expect, jest, test } from "bun:test";
import { once } from "node:events";
import { setTimeout as poll } from "node:timers/promises";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClientExecutor, ExecLiveness, INSTALL_ID_PATTERN, clientInstallId, localHostInfo, resolveClientCwd, type ClientExecOutcome } from "./command-exec";
import { dataDir } from "./paths";

const dirs: string[] = [];
function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "client-exec-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  jest.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function run(executor: ClientExecutor, command: string, options: { cwd?: string; timeoutMs?: number; execId?: string } = {}): Promise<ClientExecOutcome> {
  return new Promise(resolve => executor.run({ execId: options.execId ?? crypto.randomUUID(), command, cwd: options.cwd, timeoutMs: options.timeoutMs ?? 10_000 }, resolve));
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** The timeout must not fire until the real shell has created the process
 * the test is trying to stop. Poll with the real clock while the deadline is virtual. */
async function started(home: string, shellExited = false): Promise<number> {
  for (let i = 0; i < 500; i++) {
    try {
      const [job, shell] = readFileSync(join(home, "pids"), "utf8").trim().split(" ").map(Number) as [number, number];
      if (job > 1 && alive(job) && (!shellExited || (shell > 1 && !alive(shell)))) return job;
    } catch { /* not written yet */ }
    await poll(2);
  }
  throw new Error("The shell did not reach the expected state");
}

describe.skipIf(process.platform === "win32")("ClientExecutor", () => {
  test("runs in the home directory and captures stdout, stderr and the exit code", async () => {
    const home = tempHome();
    const outcome = await run(new ClientExecutor(home), "pwd; echo err >&2; exit 3");
    // stdout and stderr are separate pipes: either line may arrive first.
    expect(outcome.output.split("\n").sort()).toEqual(["", "err", home].sort());
    expect(outcome).toEqual({ output: expect.any(String), byteTruncated: false, exitCode: 3, signal: null, timedOut: false });
  });

  test("resolves ~ and relative working directories against home", async () => {
    const home = tempHome();
    mkdtempSync(join(home, "x"));
    expect(resolveClientCwd(undefined, home)).toBe(home);
    expect(resolveClientCwd("~", home)).toBe(home);
    expect(resolveClientCwd("/", home)).toBe("/");
    writeFileSync(join(home, "file"), "");
    expect(resolveClientCwd("~/file", home)).toBeNull();
    expect(resolveClientCwd("missing", home)).toBeNull();
    const outcome = await run(new ClientExecutor(home), "true", { cwd: "~/missing" });
    expect(outcome.error).toBe("Working directory not found: ~/missing");
  });

  test("a timeout stops the whole process tree", async () => {
    const home = tempHome();
    jest.useFakeTimers();
    const pending = run(new ClientExecutor(home), "sleep 30 & echo $!; echo $! > pids; wait", { timeoutMs: 300 });
    const pid = await started(home);
    jest.advanceTimersByTime(299);
    expect(alive(pid)).toBe(true);
    jest.advanceTimersByTime(1);
    const outcome = await pending;
    expect(outcome.timedOut).toBe(true);
    const grandchild = Number(outcome.output.trim());
    expect(grandchild).toBe(pid);
    for (let i = 0; i < 60 && alive(grandchild); i++) await poll(5);
    expect(alive(grandchild)).toBe(false);
  });

  test("cancel and cancelAll stop running commands", async () => {
    const executor = new ClientExecutor(tempHome());
    const first = run(executor, "sleep 30", { execId: "a" });
    const second = run(executor, "sleep 30", { execId: "b" });
    expect(executor.size).toBe(2);
    executor.cancel("a");
    expect((await first).signal).toBe("SIGTERM");
    executor.cancelAll();
    expect((await second).signal).toBe("SIGTERM");
    expect(executor.size).toBe(0);
  });

  test("a replacement connection can reuse a command id while the old process exits", async () => {
    const alive: string[][] = [];
    const executor = new ClientExecutor(tempHome(), { onAlive: ids => alive.push(ids) });
    const old = run(executor, "sleep 30", { execId: "a" });
    executor.cancelAll();
    const current = run(executor, "sleep 30", { execId: "a" });
    try {
      expect(alive).toEqual([["a"], ["a"]]);
      await old;
      expect(executor.size).toBe(1);
      executor.cancel("a");
      expect((await current).signal).toBe("SIGTERM");
    } finally {
      executor.cancelAll();
    }
  });

  for (const how of ["timeout", "cancel", "lost connection"] as const) {
    test(`${how} stops a background job whose shell has already exited`, async () => {
      const home = tempHome();
      const executor = new ClientExecutor(home);
      if (how === "timeout") jest.useFakeTimers();
      const outcome = run(executor, "sleep 30 & echo $! $$ > pids; echo started", { execId: "x", timeoutMs: how === "timeout" ? 800 : 10_000 });
      const job = await started(home, true);
      if (how === "timeout") {
        jest.advanceTimersByTime(799);
        expect(alive(job)).toBe(true);
        jest.advanceTimersByTime(1);
      }
      if (how === "cancel") executor.cancel("x");
      if (how === "lost connection") executor.cancelAll();
      expect(await outcome).toMatchObject({ output: "started\n", timedOut: how === "timeout" });
      for (let i = 0; i < 100 && alive(job); i++) await poll(10);
      expect(alive(job)).toBe(false);
    });
  }

  test.skipIf(process.platform !== "linux")("a timeout answers even when a process that left the group holds the output", async () => {
    // It says its number once it has left the group: until then the timeout stops it too.
    const home = tempHome();
    jest.useFakeTimers();
    const executor = new ClientExecutor(home);
    const pending = run(executor, "setsid sh -c 'echo $$; echo $$ > pids; exec sleep 30' &", { timeoutMs: 1_000, execId: "held" });
    // The PID file can be visible before Bun delivers the earlier stdout
    // write. Advancing all three timers first would destroy the unread pipe.
    const output = once(executor["running"].get("held")!.child.stdout!, "data");
    const pid = await started(home);
    try {
      await output;
      jest.advanceTimersByTime(1_000 + 200 + 300); // deadline, kill grace, pipe release
      const outcome = await pending;
      expect(Number(outcome.output.trim())).toBe(pid);
      expect(outcome.timedOut).toBe(true);
    } finally {
      process.kill(pid, "SIGKILL");
    }
  });

  test("caps captured output at 1MB", async () => {
    const outcome = await run(new ClientExecutor(tempHome()), "head -c 1500000 /dev/zero | tr '\\0' a");
    expect(outcome.byteTruncated).toBe(true);
    expect(outcome.output.length).toBe(1_000_000);
    expect(outcome.exitCode).toBe(0);
  });

  test("acknowledges a command at once and reports the running ones until they finish", async () => {
    const alive: string[][] = [];
    const home = tempHome();
    jest.useFakeTimers();
    const executor = new ClientExecutor(home, { onAlive: execIds => alive.push(execIds), aliveIntervalMs: 40 });
    const outcome = run(executor, "for i in {1..500}; do [ -f done ] && exit 0; sleep 0.01; done; exit 1", { execId: "long" });
    try {
      expect(alive).toEqual([["long"]]);
      jest.advanceTimersByTime(120);
    } finally {
      writeFileSync(join(home, "done"), "");
    }
    expect((await outcome).exitCode).toBe(0);
    expect(alive.length).toBe(4);
    expect(alive.every(ids => ids.length === 1 && ids[0] === "long")).toBe(true);
    const reported = alive.length;
    jest.advanceTimersByTime(120);
    expect(alive.length).toBe(reported);
  });
});

describe("ExecLiveness", () => {
  test("stalls without an acknowledgement, or when heartbeats stop", () => {
    jest.useFakeTimers();
    const stalls: string[] = [];
    const unacknowledged = new ExecLiveness(phase => stalls.push(phase), 30, 60);
    jest.advanceTimersByTime(29);
    expect(stalls).toEqual([]);
    jest.advanceTimersByTime(1);
    expect(stalls).toEqual(["ack"]);
    expect(unacknowledged.wasAcknowledged).toBe(false);

    const beating = new ExecLiveness(phase => stalls.push(phase), 30, 60);
    for (let i = 0; i < 5; i++) {
      beating.heard();
      jest.advanceTimersByTime(25);
    }
    expect(stalls).toEqual(["ack"]);
    jest.advanceTimersByTime(34);
    expect(stalls).toEqual(["ack"]);
    jest.advanceTimersByTime(1);
    expect(stalls).toEqual(["ack", "silence"]);

    const stopped = new ExecLiveness(phase => stalls.push(phase), 10, 10);
    stopped.stop();
    jest.advanceTimersByTime(30);
    expect(stalls).toEqual(["ack", "silence"]);
  });
});

describe("clientInstallId", () => {
  test("is made once, kept in the data directory, and announced with this machine", () => {
    const id = clientInstallId();
    expect(id).toMatch(INSTALL_ID_PATTERN);
    expect(readFileSync(join(dataDir(), "client-install-id"), "utf8").trim()).toBe(id!);
    expect(clientInstallId()).toBe(id);
    expect(localHostInfo().installId).toBe(id!);
  });
});
