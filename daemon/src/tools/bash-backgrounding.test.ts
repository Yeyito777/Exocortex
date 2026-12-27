import { describe, expect, jest, spyOn, test } from "bun:test";
import type { ChildProcessWithoutNullStreams } from "child_process";
import { EventEmitter } from "events";
import { PassThrough } from "stream";
import * as fs from "fs";
import * as files from "fs/promises";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { tmpdir } from "os";
import { bash, executeBashBackgroundable, intentionalBackgroundTaskStopPidsForTest, killProcessGroup, setIsolatedBashRunnerPathForTest, trackRecoveredBackgroundProcess } from "./bash";
import { gate } from "./bash-test-helpers";
import * as shellRunner from "./shell-runner";
import type { ActiveToolBackgrounder, BackgroundTaskCompletion } from "./types";
import * as taskState from "../background-task-state";
import { BackgroundTaskRecovery } from "../background-task-recovery";
import { getCompletedConversationTask, stopBackgroundTask } from "../conversation-activity";
import { backgroundTaskRecordPath, isBackgroundTaskNotificationSuppressed } from "../background-task-state";

const isWindows = process.platform === "win32";

function platformCommand(posix: string, windows: string): string {
  return isWindows ? windows : posix;
}

async function waitUntil(done: () => boolean, timeoutMs = 3_000): Promise<void> {
  for (const deadline = Date.now() + timeoutMs; !done() && Date.now() < deadline;) await Bun.sleep(5);
}

function mockRunner() {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  const runner = Object.assign(new EventEmitter(), { stdin, stdout, stderr, kill: () => true });
  const requests: string[] = [];
  let capturePath: string | undefined;
  stdin.on("data", chunk => {
    const request = JSON.parse(chunk.toString());
    requests.push(request.type);
    if (request.type === "start") {
      // The runner creates the capture before acknowledging startup.
      writeFileSync(request.outputPath, "", { flag: "wx" });
      capturePath = request.outputPath;
    }
  });
  const spawn = spyOn(shellRunner, "spawnShellRunner").mockReturnValueOnce(runner as unknown as ChildProcessWithoutNullStreams);
  const kill = spyOn(process, "kill").mockImplementation(() => { throw new Error("group gone"); });
  return {
    stdin, stdout, requests, kill, runner,
    capture: () => capturePath!,
    dispose() {
      runner.emit("close", 0, null);
      if (capturePath) rmSync(capturePath, { force: true });
      kill.mockRestore();
      spawn.mockRestore();
    },
  };
}

test("the weekly output sweep preserves quiet runners and completions awaiting recovery", async () => {
  const directory = mkdtempSync(join(tmpdir(), "exocortex-quiet-output-"));
  const tasks = join(directory, "tasks");
  const captures = join(directory, "tool-output");
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1_000);
  try {
    fs.mkdirSync(captures);
    for (const name of ["running", "completed", "expired", "recent"] as const) {
      const outputPath = join(captures, name);
      writeFileSync(outputPath, "captured output");
      if (name !== "recent") fs.utimesSync(outputPath, old, old);
      if (name === "expired" || name === "recent") continue;
      taskState.writeBackgroundTaskRecord(backgroundTaskRecordPath(name, tasks), {
        version: 1, state: name, taskId: name, ownerConversationId: "quiet-owner",
        toolName: "bash", title: "fixture", startedAt: 1, backgroundedAt: 2,
        originDaemonPid: 1, runnerPid: 2, pid: 3, outputPath, cwd: directory,
        ...(name === "completed" ? { completion: { endedAt: 3, exitCode: 0, signal: null, byteTruncated: false } } : {}),
      });
    }
    // A failed listing is not proof that nothing owns the captures.
    await shellRunner.sweepToolOutput(captures, join(captures, "recent"));
    expect(fs.readdirSync(captures)).toHaveLength(4);
    await shellRunner.sweepToolOutput(captures, tasks);
    expect(fs.readdirSync(captures).sort()).toEqual(["completed", "recent", "running"]);
    rmSync(tasks, { recursive: true });
    await shellRunner.sweepToolOutput(captures, tasks);
    expect(fs.readdirSync(captures)).toEqual(["recent"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("bash capture read failures", () => {
  test("a missing foreground capture cannot report successful empty output", async () => {
    const task = mockRunner();
    try {
      const pending = executeBashBackgroundable({ command: "fixture" });
      task.stdout.write('{"type":"started","pid":2147483647}\n');
      rmSync(task.capture());
      task.stdout.write('{"type":"close","code":0,"signal":null}\n');
      const result = await pending;
      expect(result).toMatchObject({ isError: true, exitCode: 0 });
      expect(result.output).toContain("ENOENT");
    } finally { task.dispose(); }
  });

  test.each([true, false])("a transient foreground read failure respects discard_output_file=%s", async discard => {
    const task = mockRunner();
    const open = spyOn(files, "open").mockRejectedValueOnce(new Error("EIO"));
    const remove = spyOn(files, "rm");
    try {
      const pending = executeBashBackgroundable({ command: "fixture", discard_output_file: discard });
      task.stdout.write('{"type":"started","pid":2147483647}\n');
      writeFileSync(task.capture(), "valuable output");
      task.stdout.write('{"type":"close","code":0,"signal":null}\n');
      const result = await pending;
      expect(result).toMatchObject({ isError: true, exitCode: 0 });
      expect(result.output).toContain("EIO");
      expect(remove.mock.calls.some(([path]) => path === task.capture())).toBe(discard);
      if (!discard) {
        expect(result.output).toContain(task.capture());
        expect(readFileSync(task.capture(), "utf8")).toBe("valuable output");
      }
    } finally {
      open.mockRestore();
      remove.mockRestore();
      task.dispose();
    }
  });

  test("a failed background preview does not mark a successful command as failed", async () => {
    const task = mockRunner();
    const open = spyOn(files, "open").mockRejectedValueOnce(new Error("EIO"));
    const completions: BackgroundTaskCompletion[] = [];
    try {
      const pending = executeBashBackgroundable({ command: "fixture", background: true }, undefined, undefined, {
        conversationId: "preview-owner",
        onBackgroundTaskComplete: value => { completions.push(value); },
      });
      task.stdout.write('{"type":"started","pid":2147483647}\n');
      await waitUntil(() => task.requests.includes("background"));
      task.stdout.write('{"type":"backgrounded"}\n');
      const result = await pending;
      task.stdout.write('{"type":"close","code":0,"signal":null}\n');
      expect(completions).toMatchObject([{ exitCode: 0, outputPath: task.capture() }]);
      expect(completions[0]?.failure).toBeUndefined();
      expect(result.output).toContain("EIO");
    } finally {
      open.mockRestore();
      task.dispose();
    }
  });
});

describe("bash cancellation during startup", () => {
  test("a queued command already interrupted never starts a runner", async () => {
    const spawn = spyOn(shellRunner, "spawnShellRunner").mockImplementation(() => { throw new Error("unexpected launch"); });
    try {
      const result = await executeBashBackgroundable({ command: "true" }, AbortSignal.abort());
      expect(spawn.mock.calls.length).toBe(0);
      expect(result.output).toContain("interrupted");
    } finally {
      spawn.mockRestore();
    }
  });

  test("a late started event cannot install a backgrounder after cancellation", async () => {
    const { stdout, requests, dispose } = mockRunner();
    const controller = new AbortController();
    const registered: boolean[] = [];
    try {
      const pending = executeBashBackgroundable({ command: "true" }, controller.signal, 60_000, {
        registerBackgrounder: handler => registered.push(Boolean(handler)),
      });
      controller.abort();
      stdout.write('{"type":"started","pid":2147483647}\n');
      stdout.write('{"type":"close","code":null,"signal":"SIGTERM"}\n');
      await pending;
      expect(requests).toEqual(["start", "stop"]);
      expect(registered).toEqual([false]);
    } finally {
      dispose();
    }
  });
});

describe("bash cancellation racing background acknowledgement", () => {
  test.skipIf(isWindows)("a stale manual control cannot request background after timeout", async () => {
    const { stdout, requests, dispose } = mockRunner();
    const timers = spyOn(globalThis, "setTimeout");
    let stale!: ActiveToolBackgrounder;
    try {
      const pending = executeBashBackgroundable({ command: "fixture", timeout_seconds: 20 }, undefined, undefined, {
        registerBackgrounder: value => { if (value) stale = value; },
      });
      stdout.write('{"type":"started","pid":2147483647}\n');
      const deadline = timers.mock.calls.find(([, ms]) => ms === 20_000)![0] as () => void;
      deadline();
      const accepted = stale.background();
      stdout.write('{"type":"close","code":null,"signal":"SIGTERM"}\n');
      expect((await pending).isError).toBe(true);
      expect(accepted).toBe(false);
      expect(requests).toEqual(["start", "stop"]);
    } finally {
      timers.mockRestore();
      dispose();
    }
  });

  const orders = [
    "deadline first", "ack first", "finished before deadline", "lost ack", "launcher closed before ack",
    "launcher closed after late ack", "launcher error", "late record", "restart", "recovery while running", "record removal fails",
    "abort before ack", "abort before restart", "abort then lose launcher", "abort after ack",
  ] as const;
  for (const order of orders) {
    test.skipIf(isWindows)(order, async () => {
      const { stdin, stdout, requests, runner, dispose } = mockRunner();
      const timers = spyOn(globalThis, "setTimeout");
      const owner = "timeout-" + order;
      const abort = order.startsWith("abort") ? new AbortController() : null;
      const pid = 2_147_483_600 + orders.indexOf(order);
      const directory = mkdtempSync(join(tmpdir(), "exo-timeout-"));
      const path = spyOn(taskState, "backgroundTaskRecordPath").mockReturnValue(join(directory, "task.json"));
      const identity = spyOn(taskState, "processIdentityMatches").mockReturnValue(true);
      const active: boolean[] = [];
      const notices: string[] = [];
      let handler!: ActiveToolBackgrounder;
      let metadata!: taskState.BackgroundTaskRecoveryMetadata;
      stdin.on("data", chunk => {
        const message = JSON.parse(chunk.toString());
        if (message.type === "background") metadata = message.recovery;
      });
      const recovery = new BackgroundTaskRecovery({
        onConversationChanged: () => notices.push("projection"),
        onComplete: () => { notices.push("recovered"); },
      }, { directory, daemonPid: -1, hasConversation: () => true, hasDeliveredCompletion: async () => false });
      try {
        const pending = executeBashBackgroundable({ command: "fixture", timeout_seconds: 20 }, abort?.signal, undefined, {
          conversationId: owner,
          registerBackgrounder: value => { if (value) handler = value; },
          setBackgroundTaskActive: (_, value) => active.push(value),
          onBackgroundTaskComplete: () => { notices.push("live"); },
        });
        const deadline = timers.mock.calls.find(([, ms]) => ms === 20_000)![0] as () => void;
        stdout.write(JSON.stringify({ type: "started", pid }) + "\n");
        expect(handler.background()).toBe(true);
        const { recordPath, ...fields } = metadata;
        const record: taskState.PersistedBackgroundTask = { ...fields, state: "running", version: 1, toolName: "bash", runnerPid: 0, pid };
        const ack = () => stdout.write('{"type":"backgrounded"}\n');
        const detached = order === "ack first" || order === "finished before deadline" || order === "abort after ack";
        const exit = order === "deadline first" || order === "ack first"
          ? { exitCode: null, signal: "SIGTERM" } : { exitCode: 0, signal: null };
        const finish = () => taskState.writeBackgroundTaskRecord(recordPath, {
          ...record, state: "completed",
          completion: { endedAt: Date.now(), ...exit, byteTruncated: false },
        });
        if (order !== "late record") taskState.writeBackgroundTaskRecord(recordPath, record);
        if (detached) ack();
        if (abort) abort.abort();
        else if (order !== "finished before deadline") deadline();
        if (order === "deadline first" || order === "launcher closed after late ack" || order === "abort before ack") ack();
        const launcherLost = order.startsWith("launcher") || order === "late record" || order === "recovery while running" || order === "abort then lose launcher";
        if (launcherLost) {
          if (order === "launcher error") runner.emit("error", new Error("lost IPC"));
          runner.stderr.write("launcher failed");
          runner.emit("close", 17, null);
          if (order === "recovery while running") {
            recovery.enableCompletionDelivery();
            expect(existsSync(recordPath)).toBe(true);
          }
          finish(); // A separate runner can still replace its own record after IPC loss.
        } else {
          finish();
          if (order === "restart" || order === "abort before restart") {
            recovery.enableCompletionDelivery();
            await new Promise<void>(resolve => setImmediate(resolve));
            ack();
          }
          const close = () => stdout.write(JSON.stringify({ type: "close", code: exit.exitCode, signal: exit.signal }) + "\n");
          if (order === "record removal fails") {
            const removal = spyOn(fs, "rmSync").mockImplementationOnce(() => {
              throw Object.assign(new Error("record removal failed"), { code: "EIO" });
            });
            try {
              close();
              expect(removal.mock.calls[0]?.[0]).toBe(recordPath);
            } finally {
              removal.mockRestore();
            }
            expect(existsSync(recordPath)).toBe(true);
            expect(taskState.wasCancelledBeforeDetach(recordPath)).toBe(true);
          } else close();
          runner.emit("close", 0, null);
        }
        const result = await pending;
        const cleanedAtClose = !existsSync(recordPath) && !isBackgroundTaskNotificationSuppressed(recordPath);
        recovery.enableCompletionDelivery();
        recovery.scan();
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(requests).toEqual(order === "finished before deadline" || order === "abort after ack" ? ["start", "background"] : ["start", "background", "stop"]);
        expect(result.isError).toBe(!detached && !abort);
        expect(result.output).toContain(detached ? "backgrounded" : abort ? "interrupted" : "timed out");
        if (!detached) expect(result.failureKind).toBeUndefined();
        if (!launcherLost && order !== "record removal fails") expect(cleanedAtClose).toBe(true);
        expect(active).toEqual(detached ? [true, false] : []);
        expect(notices).toEqual(detached ? ["live"] : []);
        const completed = getCompletedConversationTask(metadata.taskId);
        if (detached) expect(completed).toMatchObject(exit);
        else expect(completed).toBeUndefined();
        expect(existsSync(recordPath)).toBe(false);
        expect(isBackgroundTaskNotificationSuppressed(recordPath)).toBe(false);
      } finally {
        recovery.stop();
        identity.mockRestore();
        path.mockRestore();
        timers.mockRestore();
        dispose();
        rmSync(directory, { recursive: true, force: true });
      }
    });
  }
});

describe("bash manual backgrounding", () => {
  test.skipIf(isWindows)("runner failure settles even while another process holds the pipes", async () => {
    const held = gate();
    const stub = join(dirname(held.path), "runner.ts");
    const released = join(dirname(held.path), "released");
    const owner = "failed-runner-with-open-pipes";
    const holdPipes = `${held.wait}; touch '${released}'`;
    writeFileSync(stub, `
      Bun.spawn(["bash", "-c", ${JSON.stringify(holdPipes)}], { stdout: "inherit", stderr: "inherit" });
      process.exit(17);
    `);
    setIsolatedBashRunnerPathForTest(stub);
    try {
      let settled = false;
      const pending = executeBashBackgroundable({ command: "true" }, undefined, undefined, {
        conversationId: owner, cwd: tmpdir(),
      }).then(result => { settled = true; return result; });
      await waitUntil(() => settled);
      expect(settled).toBe(true);
      expect(await pending).toMatchObject({ isError: true, failureKind: "infrastructure" });
      expect(shellRunner.shellRunnerOwners().some(entry => entry.convId === owner)).toBe(false);
    } finally {
      setIsolatedBashRunnerPathForTest(null);
      held.release();
      await waitUntil(() => existsSync(released));
      const exited = existsSync(released);
      held.cleanup();
      expect(exited).toBe(true);
    }
  });

  test("a user steer backgrounds a running command with a steer-specific notice", async () => {
    let background: ((reason?: "manual" | "steer") => boolean) | null = null;
    const held = gate();

    const promise = executeBashBackgroundable(
      { command: platformCommand(held.wait, "sleep 0.2"), await: 60 },
      undefined,
      60_000,
      {
        toolCallId: "call-bash-steer",
        registerBackgrounder: (backgrounder) => {
          background = backgrounder?.background ?? null;
        },
      },
    );

    await waitUntil(() => background !== null);

    expect(background!("steer")).toBe(true);
    const result = await promise;
    expect(result.isError).toBe(false);
    expect(result.output).toContain("because the user sent a message; it is still running");
    held.release();
    await new Promise(resolve => setTimeout(resolve, 300));
    held.cleanup();
  });

  test("registered backgrounder resolves a running command immediately", async () => {
    let background: (() => boolean) | null = null;
    const held = gate();

    const promise = executeBashBackgroundable(
      { command: platformCommand(`echo start; ${held.wait}; echo done`, "echo start; sleep 0.2; echo done"), await: 60 },
      undefined,
      60_000,
      {
        toolCallId: "call-bash-1",
        registerBackgrounder: (backgrounder) => {
          background = backgrounder?.background ?? null;
        },
      },
    );

    await waitUntil(() => background !== null);

    expect(background).toBeTruthy();
    expect(background!()).toBe(true);

    const result = await promise;
    expect(result.isError).toBe(false);
    expect(result.output).toContain("Command backgrounded on user request");
    expect(result.output).toContain("Output is being written to:");
    expect(background).toBeNull();

    const spillPath = result.output.match(/Output is being written to: (\S+)/)?.[1];
    expect(spillPath).toBeTruthy();

    held.release();
    await waitUntil(() => readFileSync(spillPath!, "utf8").includes("done"));
    held.cleanup();
    const spilled = readFileSync(spillPath!, "utf8");
    expect(spilled).toContain("start");
    expect(spilled).toContain("done");
  });

  test("isolates command output handling from the daemon event loop process", async () => {
    if (process.platform === "win32") return;

    let background: (() => boolean) | null = null;
    const held = gate();
    const promise = executeBashBackgroundable(
      { command: held.wait, await: 60 },
      undefined,
      60_000,
      {
        toolCallId: "call-bash-isolation",
        registerBackgrounder: (entry) => { background = entry?.background ?? null; },
      },
    );

    await waitUntil(() => background !== null);
    expect(background).toBeTruthy();
    expect(background!()).toBe(true);

    const result = await promise;
    const commandPid = Number(result.output.match(/PID (\d+)/)?.[1]);
    const status = readFileSync(`/proc/${commandPid}/status`, "utf8");
    const parentPid = Number(status.match(/^PPid:\s+(\d+)/m)?.[1]);

    // The command is owned by bash-runner, not by this daemon/test process. Its
    // high-volume stdout/stderr callbacks therefore cannot monopolize our loop.
    expect(parentPid).toBeGreaterThan(0);
    expect(parentPid).not.toBe(process.pid);
    process.kill(-commandPid, "SIGTERM");
    await Bun.sleep(100);
    held.cleanup();
    const spillPath = result.output.match(/Output is being written to: (\S+)/)?.[1];
    if (spillPath) rmSync(spillPath, { force: true });
  });

  test("runner failure stops a backgrounded command and clears lifecycle state", async () => {
    if (process.platform === "win32") return;
    const activity: boolean[] = [];
    const completions: BackgroundTaskCompletion[] = [];
    const result = await executeBashBackgroundable(
      { command: "sleep 30", background: true },
      undefined,
      60_000,
      {
        conversationId: "runner-failure-conversation",
        setBackgroundTaskActive: (_id, active) => activity.push(active),
        onBackgroundTaskComplete: (completion) => { completions.push(completion); },
      },
    );
    const commandPid = Number(result.output.match(/PID (\d+)/)?.[1]);
    const status = readFileSync(`/proc/${commandPid}/status`, "utf8");
    const runnerPid = Number(status.match(/^PPid:\s+(\d+)/m)?.[1]);
    expect(runnerPid).toBeGreaterThan(0);

    process.kill(runnerPid, "SIGKILL");
    const groupAlive = () => { try { process.kill(-commandPid, 0); return true; } catch { return false; } };
    await waitUntil(() => activity.length >= 2 && completions.length >= 1 && !groupAlive());

    expect(activity).toEqual([true, false]);
    expect(completions).toHaveLength(1);
    expect(completions[0].failure).toContain("runner exited unexpectedly");
    expect(() => process.kill(-commandPid, 0)).toThrow();
    const spillPath = result.output.match(/Output is being written to: (\S+)/)?.[1];
    if (spillPath) rmSync(spillPath, { force: true });
  });
});

describe("bash explicit backgrounding", () => {
  async function mockTask(conversationId: string, acknowledgement?: Promise<boolean>) {
    const runner = mockRunner();
    const completions: BackgroundTaskCompletion[] = [];
    let stop!: (suppress: boolean) => boolean;
    let taskId = "";
    const pending = executeBashBackgroundable({ command: "true", background: true }, undefined, undefined, {
      conversationId,
      setBackgroundTaskActive: (id, active, details) => {
        if (active) { stop = details!.stop!; taskId = id; }
      },
      onBackgroundTaskComplete: completion => { completions.push(completion); return acknowledgement; },
    });
    runner.stdout.write('{"type":"started","pid":2147483647}\n');
    await waitUntil(() => runner.requests.includes("background"));
    runner.stdout.write('{"type":"backgrounded"}\n');
    await pending;
    const finish = () => runner.stdout.write('{"type":"close","code":0,"signal":null}\n');
    return { ...runner, stop, taskId, completions, finish };
  }

  test.each(["error", "close"])("a launcher %s after a durable exit cannot replace it with a failure", async event => {
    const directory = mkdtempSync(join(tmpdir(), "exocortex-launcher-exit-"));
    const path = join(directory, "task.json");
    const record = spyOn(taskState, "backgroundTaskRecordPath").mockReturnValue(path);
    const task = await mockTask("exit-owner");
    try {
      const startedAt = parseInt(task.taskId.split(":").at(-1)!, 36);
      taskState.writeBackgroundTaskRecord(path, {
        version: 1, state: "completed", taskId: task.taskId, ownerConversationId: "exit-owner",
        toolName: "bash", title: "true", startedAt, backgroundedAt: startedAt,
        originDaemonPid: process.pid, runnerPid: 42, pid: 2147483647, outputPath: task.capture(), cwd: directory,
        completion: { endedAt: startedAt + 1, exitCode: 7, signal: null, byteTruncated: false },
      });
      task.kill.mockClear();
      if (event === "error") task.runner.emit("error", new Error("lost launcher"));
      task.runner.emit("close", 1, null);
      expect(task.completions).toMatchObject([{ taskId: task.taskId, endedAt: startedAt + 1, exitCode: 7, outputPath: task.capture() }]);
      expect(task.kill.mock.calls.some(([pid]) => pid === -2147483647)).toBe(false);
      expect(existsSync(path)).toBe(false);
    } finally {
      task.dispose();
      record.mockRestore();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test.each([true, false])("keeps the live runner record until the queue answers (stored=%s)", async stored => {
    const ack = Promise.withResolvers<boolean>();
    const directory = mkdtempSync(join(tmpdir(), "exocortex-live-record-"));
    const path = join(directory, "record.json");
    const record = spyOn(taskState, "backgroundTaskRecordPath").mockReturnValue(path);
    const task = await mockTask("durable-owner", ack.promise);
    try {
      writeFileSync(path, "runner record");
      task.finish();
      expect(task.completions).toHaveLength(1);
      expect(existsSync(path)).toBe(true);
      ack.resolve(stored);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(existsSync(path)).toBe(!stored);
    } finally {
      ack.resolve(false);
      task.dispose();
      record.mockRestore();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  function recoveredTask(shellExited = false) {
    const directory = mkdtempSync(join(tmpdir(), "exo-recovered-stop-"));
    const taskId = "bash:2147483647:adopted";
    const recordPath = backgroundTaskRecordPath(taskId, directory);
    const record: taskState.PersistedBackgroundTask = {
      version: 1, taskId, state: "running", toolName: "bash", title: "fixture", startedAt: 1, backgroundedAt: 2,
      originDaemonPid: process.pid + 1, runnerPid: 42, pid: 2147483647, ownerConversationId: "owner",
      outputPath: join(directory, "output"), cwd: directory,
    };
    taskState.writeBackgroundTaskRecord(recordPath, record);
    const identity = spyOn(taskState, "processIdentityMatches").mockImplementation(pid => !shellExited || pid === record.runnerPid);
    const completions: BackgroundTaskCompletion[] = [];
    const recovery = new BackgroundTaskRecovery({
      onConversationChanged: () => {},
      onComplete: (_, completion) => { completions.push(completion); },
    }, { directory, hasConversation: () => true, hasDeliveredCompletion: async () => false });
    recovery.enableCompletionDelivery();
    return {
      recovery, completions, taskId, recordPath,
      finish() {
        taskState.writeBackgroundTaskRecord(recordPath, {
          ...record, state: "completed", completion: { endedAt: 3, exitCode: 0, signal: null, byteTruncated: false },
        });
        recovery.scan();
      },
      dispose() {
        recovery.stop();
        identity.mockRestore();
        rmSync(directory, { recursive: true, force: true });
        recovery.scan();
      },
    };
  }

  test.skipIf(process.platform !== "linux")("a rejected managed stop on an adopted task preserves the completion", async () => {
    const task = recoveredTask();
    const kill = spyOn(process, "kill").mockImplementation(() => { throw new Error("already gone"); });
    try {
      expect(stopBackgroundTask(task.taskId, true).result).toBe("failed");
      task.finish();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(task.completions).toHaveLength(1);
    } finally {
      kill.mockRestore();
      task.dispose();
    }
  });

  test("PID reuse keeps a replacement stoppable after an adopted task finishes", async () => {
    const old = recoveredTask();
    const current = await mockTask("current");
    try {
      old.finish();
      const stopped = current.stop(true);
      current.finish();
      expect(stopped).toBe(true);
      expect(current.completions).toHaveLength(0);
    } finally {
      current.dispose();
      old.dispose();
    }
  });

  test.skipIf(process.platform !== "linux")("adopting a runner after its shell exited keeps the new PID owner stoppable", async () => {
    const current = await mockTask("current");
    const old = recoveredTask(true); // only the old runner remains, draining a descendant's output
    try {
      expect(current.stop(true)).toBe(true);
      current.finish();
      expect(current.completions).toHaveLength(0);
      old.finish();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(old.completions).toHaveLength(1);
    } finally {
      old.dispose();
      current.dispose();
    }
  });

  test("a kill that cannot prepare its output directory cannot suppress the target's completion", async () => {
    const task = recoveredTask();
    const output = spyOn(shellRunner, "toolOutputPath").mockImplementationOnce(() => { throw new Error("EIO"); });
    try {
      const attempt = await executeBashBackgroundable({ command: "kill 2147483647" }, undefined, undefined, {
        conversationId: "owner",
      });
      task.finish();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(task.completions).toHaveLength(1);
      expect(attempt).toMatchObject({ isError: true, failureKind: "infrastructure" });
      expect(attempt.output).toContain("EIO");
    } finally {
      output.mockRestore();
      task.dispose();
    }
  });

  test("an adopted completion waits for an in-flight kill that fails", async () => {
    const task = recoveredTask();
    const attempt = mockRunner();
    try {
      const pending = executeBashBackgroundable({ command: "kill 2147483647" }, undefined, undefined, { conversationId: "owner" });
      task.finish();
      const held = existsSync(task.recordPath);
      attempt.stdout.write('{"type":"close","code":1,"signal":null}\n');
      await pending;
      task.recovery.scan();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(task.completions).toHaveLength(1);
      expect(held).toBe(true);
      expect(existsSync(task.recordPath)).toBe(false);
    } finally {
      attempt.dispose();
      task.dispose();
    }
  });

  test.each([
    "kill -CONT 2147483647",
    "cat <<'EXAMPLE'\nkill 2147483647\nEXAMPLE",
    "printf '%s' 'first; kill 2147483647; last'",
    'echo "example; kill 2147483647; example"',
    "echo example # stop later; kill 2147483647",
  ])("a command that leaves the task running preserves its completion: %s", async command => {
    const task = await mockTask("owner");
    const resume = mockRunner();
    try {
      const pending = executeBashBackgroundable({ command }, undefined, undefined, { conversationId: "owner" });
      resume.stdout.write('{"type":"close","code":0,"signal":null}\n');
      expect((await pending).isError).toBe(false);
      task.finish();
      expect(task.completions).toMatchObject([{ taskId: task.taskId, exitCode: 0 }]);
    } finally {
      resume.dispose();
      task.dispose();
    }
  });

  test("a failed kill cannot undo a successful managed stop", async () => {
    const task = await mockTask("owner");
    const attempt = mockRunner();
    try {
      const pending = executeBashBackgroundable({ command: "kill 2147483647" }, undefined, undefined, { conversationId: "owner" });
      expect(task.stop(true)).toBe(true);
      task.finish();
      attempt.stdout.write('{"type":"close","code":1,"signal":null}\n');
      await pending;
      expect(task.completions).toHaveLength(0);
    } finally {
      attempt.dispose();
      task.dispose();
    }
  });

  for (const connected of [true, false]) {
    test.skipIf(isWindows)(connected
      ? "a managed stop reaches the runner when the shell group is gone but output is held open"
      : "a failed managed stop keeps the task completion notification", async () => {
      const task = await mockTask("managed-stop");
      try {
        if (!connected) task.stdin.destroy();
        expect(task.stop(true)).toBe(connected);
        expect(task.requests.includes("stop")).toBe(connected);
        expect(isBackgroundTaskNotificationSuppressed(backgroundTaskRecordPath(task.taskId))).toBe(connected);
        task.finish();
      } finally {
        task.dispose();
      }
      expect(task.completions).toHaveLength(connected ? 0 : 1);
    });
  }

  for (const before of [true, false]) {
    test(`PID reuse preserves managed stop and suppression when the old runner finishes ${before ? "before" : "after"} stop`, async () => {
      const old = await mockTask("old");
      const current = await mockTask("current");
      try {
        expect(old.taskId).not.toBe(current.taskId);
        expect(old.stop(true)).toBe(false);
        if (before) old.finish();
        const accepted = current.stop(true);
        if (!before) old.finish();
        current.finish();
        expect(accepted).toBe(true);
        expect(current.requests).toContain("stop");
        expect([old.completions.length, current.completions.length]).toEqual([1, 0]);
      } finally {
        current.dispose();
        old.dispose();
      }
    });
  }

  for (const trigger of ["timeout", "launcher failure"]) {
    test.skipIf(isWindows)(`PID reuse prevents an older ${trigger} from signalling the replacement`, async () => {
      const timers = spyOn(globalThis, "setTimeout");
      const old = await mockTask("old");
      const timeout = timers.mock.calls.find(([, ms]) => ms === 3_600_000)?.[0];
      timers.mockRestore();
      const current = await mockTask("current");
      try {
        // A prior runner's delayed SIGKILL can fire while the two mocks start.
        // Count only signals from the synchronous timeout or failure below.
        current.kill.mockClear();
        if (trigger === "timeout") {
          (timeout as () => void)();
          expect(old.requests).toContain("stop");
          old.finish();
        } else {
          old.runner.emit("close", 17, null);
        }
        current.finish();
        expect(current.kill.mock.calls.length).toBe(0);
      } finally {
        old.dispose();
        current.dispose();
      }
    });
  }

  test.skipIf(isWindows).each([true, false])("PID reuse during the SIGTERM grace period (replacement=%s)", replaced => {
    const pid = 2147483647;
    const track = (id: string) => trackRecoveredBackgroundProcess(pid, "owner", id, backgroundTaskRecordPath(id));
    const original = track("fixture-original");
    const kill = spyOn(process, "kill").mockReturnValue(true);
    let current: ReturnType<typeof track> | undefined;
    jest.useFakeTimers();
    try {
      expect(killProcessGroup(pid)).toBe(true);
      original.untrack();
      if (replaced) current = track("fixture-replacement");
      jest.advanceTimersByTime(1_000);
      const signals = kill.mock.calls.filter(([target]) => target === -pid).map(([, signal]) => signal);
      expect(signals).toEqual(replaced ? ["SIGTERM"] : ["SIGTERM", "SIGKILL"]);
    } finally {
      jest.useRealTimers();
      kill.mockRestore();
      current?.untrack();
      original.untrack();
    }
  });

  test("PID reuse keeps an in-flight kill tied to its original completion", async () => {
    const old = await mockTask("earlier");
    const attempt = mockRunner();
    const pending = executeBashBackgroundable({ command: "kill 2147483647" }, undefined, undefined, { conversationId: "earlier" });
    old.finish();
    const current = await mockTask("later");
    try {
      attempt.stdout.write('{"type":"close","code":1,"signal":null}\n');
      await pending;
      current.finish();
      expect([old.completions.length, current.completions.length]).toEqual([1, 1]);
    } finally {
      current.dispose();
      attempt.dispose();
      old.dispose();
    }
  });

  test("background=true returns immediately while output continues into the spill file", async () => {
    const markerPath = join(tmpdir(), `exocortex-bash-background-marker-${process.pid}-${Date.now()}`);
    const promise = executeBashBackgroundable({
      command: platformCommand(`printf 'start\\n'; sleep 0.3; printf 'done\\n'; touch '${markerPath}'`, `[Console]::Write('start' + [Environment]::NewLine); Start-Sleep -Milliseconds 300; [Console]::Write('done' + [Environment]::NewLine); [IO.File]::WriteAllText('${markerPath}', '')`),
      background: true,
    }, undefined, 60_000);

    const result = await promise;
    expect(result.isError).toBe(false);
    expect(result.output).toContain("Command backgrounded immediately by request");
    expect(result.output).toContain("Output is being written to:");
    expect(result.output).toMatch(/chrono wait with task_id="bash:\d+:[a-z0-9]+", max_wait=<duration> and what=<what it is>/);
    if (process.platform !== "win32") {
      expect(result.output).toContain("kill -0 -- -");
      expect(result.output).toContain("kill -- -");
    }
    expect(existsSync(markerPath)).toBe(false);

    const spillPath = result.output.match(/Output is being written to: (\S+)/)?.[1];
    expect(spillPath).toBeTruthy();

    await waitUntil(() => existsSync(markerPath));
    expect(existsSync(markerPath)).toBe(true);
    let spilled = "";
    await waitUntil(() => (spilled = existsSync(spillPath!) ? readFileSync(spillPath!, "utf8") : "").includes("done"));
    expect(spilled).toContain("start");
    expect(spilled).toContain("done");

    rmSync(markerPath, { force: true });
    rmSync(spillPath!, { force: true });
  });

  test("reports the detached process lifecycle to its conversation context", async () => {
    const activity: Array<{ id: string; active: boolean; details?: { title: string; startedAt: number } }> = [];
    const completions: BackgroundTaskCompletion[] = [];
    const result = await executeBashBackgroundable({
      command: "sleep 0.1",
      background: true,
    }, undefined, 60_000, {
      conversationId: "parent-conversation",
      setBackgroundTaskActive: (id, active, details) => activity.push({ id, active, details }),
      onBackgroundTaskComplete: (completion) => { completions.push(completion); },
    });

    expect(result.isError).toBe(false);
    // On a busy machine it may have ended by now.
    expect(activity.filter(({ active }) => active)).toHaveLength(1);
    expect(activity[0]).toMatchObject({
      active: true,
      details: { title: "sleep 0.1", startedAt: expect.any(Number) },
    });
    expect(activity[0].id).toMatch(/^bash:\d+:[a-z0-9]+$/);
    expect(activity[0].details).toMatchObject({
      toolName: "bash",
      pid: expect.any(Number),
      backgroundedAt: expect.any(Number),
      outputPath: expect.any(String),
      cwd: expect.any(String),
      stop: expect.any(Function),
    });

    await waitUntil(() => activity.length >= 2);
    expect(activity).toEqual([
      { id: activity[0].id, active: true, details: activity[0].details },
      { id: activity[0].id, active: false, details: undefined },
    ]);
    expect(completions).toHaveLength(1);
    expect(completions[0]).toMatchObject({
      taskId: activity[0].id,
      toolName: "bash",
      title: "sleep 0.1",
      exitCode: 0,
      signal: null,
      outputPath: expect.any(String),
    });
    expect(completions[0].endedAt).toBeGreaterThanOrEqual(completions[0].startedAt);

    const spillPath = result.output.match(/Output is being written to: (\S+)/)?.[1];
    if (spillPath) rmSync(spillPath, { force: true });
  });

  test("does not notify the model about a background task it deliberately stops", async () => {
    const completions: BackgroundTaskCompletion[] = [];
    const activity: boolean[] = [];
    const context = {
      conversationId: "intentional-stop-conversation",
      setBackgroundTaskActive: (_id: string, active: boolean) => activity.push(active),
      onBackgroundTaskComplete: (completion: BackgroundTaskCompletion) => { completions.push(completion); },
    };
    const background = await executeBashBackgroundable({
      command: "sleep 30",
      background: true,
    }, undefined, 60_000, context);
    const pid = Number(background.output.match(/PID (\d+)/)?.[1]);
    const spillPath = background.output.match(/Output is being written to: (\S+)/)?.[1];

    expect(pid).toBeGreaterThan(0);
    const stopped = await executeBashBackgroundable({ command: `kill ${pid}` }, undefined, 60_000, context);
    expect(stopped.isError).toBe(false);

    await waitUntil(() => activity.includes(false));
    expect(activity).toEqual([true, false]);
    expect(completions).toHaveLength(0);
    if (spillPath) rmSync(spillPath, { force: true });
  });

  test("restores durable notification delivery when an attempted stop command fails", async () => {
    if (process.platform === "win32") return;
    const completions: BackgroundTaskCompletion[] = [];
    const context = {
      conversationId: `failed-stop-${process.pid}-${Date.now()}`,
      setBackgroundTaskActive: () => {},
      onBackgroundTaskComplete: (completion: BackgroundTaskCompletion) => { completions.push(completion); },
    };
    const background = await executeBashBackgroundable({
      command: "sleep 0.3",
      background: true,
    }, undefined, 60_000, context);
    const taskId = background.output.match(/task_id="([^"]+)"/)?.[1];
    const pid = Number(background.output.match(/PID (\d+)/)?.[1]);
    expect(taskId).toBeTruthy();
    expect(pid).toBeGreaterThan(0);

    const failedStop = await executeBashBackgroundable({ command: `kill -NOT_A_SIGNAL ${pid}` }, undefined, 60_000, context);
    expect(failedStop.isError).toBe(true);
    expect(isBackgroundTaskNotificationSuppressed(backgroundTaskRecordPath(taskId!))).toBe(false);

    await waitUntil(() => completions.length > 0);
    expect(completions).toHaveLength(1);
    const spillPath = background.output.match(/Output is being written to: (\S+)/)?.[1];
    if (spillPath) rmSync(spillPath, { force: true });
  });

  for (const [outcome, stopTail, expected] of [
    ["fails", "kill -NOT_A_SIGNAL PID", 1],
    ["succeeds", "kill PID 2>/dev/null; true", 0],
  ] as const) {
    test(`a task that ends while a kill of it is still running is reported if the kill ${outcome}`, async () => {
      if (process.platform === "win32") return;
      const held = gate();
      const ended = join(mkdtempSync(join(tmpdir(), "exo-bash-ended-")), "ended");
      const completions: BackgroundTaskCompletion[] = [];
      const context = {
        conversationId: `stop-race-${outcome}-${process.pid}-${Date.now()}`,
        setBackgroundTaskActive: (_id: string, active: boolean) => { if (!active) writeFileSync(ended, ""); },
        onBackgroundTaskComplete: (completion: BackgroundTaskCompletion) => { completions.push(completion); },
      };
      const background = await executeBashBackgroundable({ command: held.wait, background: true }, undefined, 60_000, context);
      const pid = Number(background.output.match(/PID (\d+)/)?.[1]);
      expect(pid).toBeGreaterThan(0);

      // The kill releases the task and waits until this process has seen it end, then finishes.
      const stop = await executeBashBackgroundable({
        command: `touch '${held.path}'; until [ -e '${ended}' ]; do sleep 0.01; done; ${stopTail.replace("PID", String(pid))}`,
      }, undefined, 60_000, context);
      expect(stop.isError).toBe(expected === 1);

      await waitUntil(() => completions.length >= expected, expected ? 3_000 : 0);
      expect(completions).toHaveLength(expected);
      held.cleanup();
      rmSync(dirname(ended), { recursive: true, force: true });
      const spillPath = background.output.match(/Output is being written to: (\S+)/)?.[1];
      if (spillPath) rmSync(spillPath, { force: true });
    });
  }

  test("rejects conflicting background and await parameters before spawning", async () => {
    const result = await executeBashBackgroundable({
      command: "echo should-not-run",
      background: true,
      await: 10,
    });

    expect(result.isError).toBe(true);
    expect(result.output).toContain("cannot be combined");
  });

  test("directs await=0 callers to the explicit background parameter", async () => {
    const result = await executeBashBackgroundable({ command: "echo should-not-run", await: 0 });

    expect(result.isError).toBe(true);
    expect(result.output).toContain("Use 'background: true'");
  });

  test("exposes and summarizes the background flag", () => {
    expect((bash.inputSchema.properties as Record<string, unknown>).background).toBeDefined();
    expect(bash.summarize({ command: "sleep 30", background: true }).detail).toBe("sleep 30 --background");
  });
});

describe("bash intentional background-task stop detection", () => {
  test("recognizes direct kill commands and signal variants", () => {
    expect(intentionalBackgroundTaskStopPidsForTest("kill 1234")).toEqual([1234]);
    expect(intentionalBackgroundTaskStopPidsForTest("kill -TERM 1234; rm -f output.tmp")).toEqual([1234]);
    expect(intentionalBackgroundTaskStopPidsForTest("/bin/kill -9 1234 5678")).toEqual([1234, 5678]);
    expect(intentionalBackgroundTaskStopPidsForTest("kill -- -1234")).toEqual([1234]);
    expect(intentionalBackgroundTaskStopPidsForTest("taskkill /T /F /PID 1234")).toEqual([1234]);
  });

  test("compact probes and job control options still need completion notifications", () => {
    expect(intentionalBackgroundTaskStopPidsForTest("kill -n0 1234; /bin/kill -s0 5678; kill -00 42")).toEqual([]);
    expect(intentionalBackgroundTaskStopPidsForTest("/bin/kill -sCONT 1234; /bin/kill -sSIGSTOP 5678")).toEqual([]);
    expect(intentionalBackgroundTaskStopPidsForTest("kill -n9 1234; /bin/kill -sTERM 5678")).toEqual([1234, 5678]);
  });

  test("job control signals and window updates leave tasks running", () => {
    expect(intentionalBackgroundTaskStopPidsForTest("kill -STOP -- -1234; kill -s SIGCONT 1234")).toEqual([]);
    expect(intentionalBackgroundTaskStopPidsForTest("kill --signal=WINCH 1234")).toEqual([]);
    if (process.platform === "linux") {
      expect(intentionalBackgroundTaskStopPidsForTest("kill -n 19 1234; kill -18 1234")).toEqual([]);
      expect(intentionalBackgroundTaskStopPidsForTest("kill -- -19")).toEqual([19]);
    }
  });

  test("does not treat status probes or incidental text as stop commands", () => {
    expect(intentionalBackgroundTaskStopPidsForTest("kill -0 1234 && echo running || echo exited")).toEqual([]);
    expect(intentionalBackgroundTaskStopPidsForTest("echo kill 1234")).toEqual([]);
    expect(intentionalBackgroundTaskStopPidsForTest("kill 1234 # also 5678")).toEqual([1234]);
    expect(intentionalBackgroundTaskStopPidsForTest("echo \\'; kill 1234; echo \\'")).toEqual([1234]);
    expect(intentionalBackgroundTaskStopPidsForTest("echo 'one; kill 1234; two'; kill 5678")).toEqual([5678]);
    expect(intentionalBackgroundTaskStopPidsForTest('kill -s "CONT" 1234')).toEqual([]);
    expect(intentionalBackgroundTaskStopPidsForTest("kill -s $signal 1234")).toEqual([]);
    expect(intentionalBackgroundTaskStopPidsForTest("kill 1234 > 5678")).toEqual([1234]);
    expect(intentionalBackgroundTaskStopPidsForTest('kill 1234 2> "$log"')).toEqual([1234]);
  });
});
