import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "fs";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { spawn } from "child_process";
import { BackgroundTaskRecovery } from "./background-task-recovery";
import {
  backgroundTaskRecordPath,
  readBackgroundTaskRecord,
  readProcessStartTime,
  writeBackgroundTaskRecord,
  type PersistedBackgroundTask,
} from "./background-task-state";
import { listActiveConversationTasks, resetConversationActivityForTest, stopBackgroundTask, waitForConversationTask } from "./conversation-activity";
import type { BackgroundTaskCompletion } from "./tools/types";

afterEach(() => resetConversationActivityForTest());

describe("background task restart recovery", () => {
  test.each(["bash", "exec_command"] as const)("adopts running %s tasks and preserves their completion policy", async toolName => {
    if (process.platform !== "linux") return;
    const directory = mkdtempSync(join(tmpdir(), `exocortex-background-recovery-${process.pid}-`));
    const command = spawn("bash", ["-c", "sleep 30"], {
      detached: true,
      stdio: "ignore",
    });
    expect(command.pid).toBeGreaterThan(0);
    const taskId = `${toolName}:${command.pid}:recovered`;
    const recordPath = backgroundTaskRecordPath(taskId, directory);
    const record: PersistedBackgroundTask = {
      version: 1,
      state: "running",
      taskId,
      ownerConversationId: "recovery-owner",
      toolName,
      title: "sleep 30",
      startedAt: 100,
      backgroundedAt: 200,
      originDaemonPid: process.pid + 1,
      runnerPid: process.pid,
      runnerStartTime: readProcessStartTime(process.pid),
      pid: command.pid!,
      processStartTime: readProcessStartTime(command.pid!),
      outputPath: join(directory, "output"),
      cwd: directory,
    };
    writeBackgroundTaskRecord(recordPath, record);
    const changed: string[] = [];
    const completions: BackgroundTaskCompletion[] = [];
    const recovery = new BackgroundTaskRecovery({
      onConversationChanged: convId => changed.push(convId),
      onComplete: (_convId, completion) => { completions.push(completion); },
    }, {
      directory,
      daemonPid: process.pid,
      pollMs: 60_000,
      hasConversation: () => true,
    });

    try {
      expect(recovery.start()).toBe(1);
      expect(listActiveConversationTasks("recovery-owner")).toMatchObject([{
        id: taskId,
        kind: "background",
        status: "running",
        pid: command.pid,
      }]);
      expect(changed).toEqual(["recovery-owner"]);

      expect(stopBackgroundTask(taskId, false).result).toBe("stopping");
      await new Promise(resolve => command.once("close", resolve));
      const endedAt = Date.now();
      writeBackgroundTaskRecord(recordPath, {
        ...record,
        state: "completed",
        completion: {
          endedAt,
          exitCode: 0,
          signal: null,
          byteTruncated: false,
        },
      });
      recovery.scan();

      expect(listActiveConversationTasks("recovery-owner")).toEqual([]);
      expect(completions).toEqual([]);
      expect(changed).toEqual(["recovery-owner", "recovery-owner"]);

      recovery.enableCompletionDelivery();
      await Bun.sleep(1);
      expect(completions).toMatchObject(toolName === "bash" ? [{
        taskId,
        title: "sleep 30",
        startedAt: 100,
        endedAt,
        exitCode: 0,
        signal: null,
      }] : []);
      expect(await waitForConversationTask(taskId)).toMatchObject({
        status: "completed", exitCode: 0, outputPath: record.outputPath,
      });
      expect(existsSync(recordPath)).toBe(false);
    } finally {
      recovery.stop();
      try { process.kill(-command.pid!, "SIGKILL"); } catch { /* already exited */ }
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("a prior daemon with the same PID cannot hide a task that lost its runner", async () => {
    const directory = mkdtempSync(join(tmpdir(), "exocortex-reused-daemon-"));
    const taskId = "bash:123:reused-daemon";
    const path = backgroundTaskRecordPath(taskId, directory);
    writeBackgroundTaskRecord(path, {
      version: 1, state: "running", taskId, ownerConversationId: "reused-owner",
      toolName: "bash", title: "test", startedAt: 10, backgroundedAt: 20,
      originDaemonPid: process.pid, runnerPid: 0, pid: 0,
      outputPath: join(directory, "output"), cwd: directory,
    });
    const completions: BackgroundTaskCompletion[] = [];
    const recovery = new BackgroundTaskRecovery({
      onConversationChanged() {},
      onComplete: (_owner, task) => { completions.push(task); },
    }, { directory, hasConversation: () => true, hasDeliveredCompletion: async () => false });
    try {
      recovery.enableCompletionDelivery();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(completions).toMatchObject([{ taskId, failure: "background runner exited before recording command completion" }]);
      expect(existsSync(path)).toBe(false);
    } finally {
      recovery.stop();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test.each(["success", "failure", "lost-runner"] as const)("recovers exec %s silently without losing task status", async outcome => {
    const directory = mkdtempSync(join(tmpdir(), `exocortex-exec-recovery-${process.pid}-`));
    const taskId = `exec:123:${outcome}`;
    const recordPath = backgroundTaskRecordPath(taskId, directory);
    writeBackgroundTaskRecord(recordPath, {
      version: 1,
      state: outcome === "lost-runner" ? "running" : "completed",
      taskId,
      ownerConversationId: "exec-recovery-owner",
      toolName: "exec_command",
      title: "test command",
      startedAt: 100,
      backgroundedAt: 110,
      originDaemonPid: process.pid + 1,
      runnerPid: 0,
      pid: 0,
      outputPath: join(directory, "output"),
      cwd: directory,
      ...(outcome === "lost-runner" ? {} : { completion: {
        endedAt: Date.now(),
        exitCode: outcome === "success" ? 0 : 7,
        signal: null,
        byteTruncated: false,
      } }),
    });
    const completions: BackgroundTaskCompletion[] = [];
    const recovery = new BackgroundTaskRecovery({
      onConversationChanged: () => {},
      onComplete: (_convId, completion) => { completions.push(completion); },
    }, {
      directory,
      hasConversation: () => true,
      hasDeliveredCompletion: async () => false,
    });
    try {
      recovery.scan();
      expect(existsSync(recordPath)).toBe(true); // retained until recovery delivery is enabled
      recovery.enableCompletionDelivery();
      expect(completions).toEqual([]);
      expect(existsSync(recordPath)).toBe(false);
      expect(await waitForConversationTask(taskId)).toMatchObject({
        status: "completed",
        exitCode: outcome === "lost-runner" ? null : outcome === "success" ? 0 : 7,
        ...(outcome === "lost-runner" ? { failure: "background runner exited before recording command completion" } : { outputPath: join(directory, "output") }),
      });
    } finally {
      recovery.stop();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32").each(["finishes", "is stopped"] as const)("a task whose shell exited stays running until the job it left %s", async how => {
    const directory = mkdtempSync(join(tmpdir(), `exocortex-drain-recovery-${process.pid}-`));
    const taskId = "bash:123:draining";
    const recordPath = backgroundTaskRecordPath(taskId, directory);
    const outputPath = join(directory, "output");
    const completions: BackgroundTaskCompletion[] = [];
    const recovery = new BackgroundTaskRecovery({
      onConversationChanged: () => {},
      onComplete: (_convId, completion) => { completions.push(completion); },
    }, { directory, daemonPid: process.pid + 1, hasConversation: () => true, hasDeliveredCompletion: async () => false });
    const until = async (done: () => boolean) => { for (let i = 0; i < 500 && !done(); i++) await Bun.sleep(10); };
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

    const runner = Bun.spawn([process.execPath, join(import.meta.dir, "tools/bash-runner.ts")], { stdin: "pipe", stdout: "ignore", cwd: directory, env: process.env });
    try {
      // The job holds the output for up to 10 s; its shell exits at once.
      const command = "(i=0; until [ -e release ] || [ $i -ge 1000 ]; do sleep 0.01; i=$((i + 1)); done; echo final) & sleep 0.3";
      runner.stdin.write(JSON.stringify({ type: "start", command, cwd: directory, windows: false, outputPath, terminateOnParentExit: true }) + "\n");
      runner.stdin.write(JSON.stringify({ type: "background", recovery: {
        recordPath, taskId, ownerConversationId: "drain-owner", title: command, startedAt: Date.now(),
        backgroundedAt: Date.now(), originDaemonPid: process.pid, outputPath, cwd: directory,
      } }) + "\n");
      runner.stdin.end(); // the daemon that started it is gone
      await until(() => existsSync(recordPath));
      const shell = readBackgroundTaskRecord(recordPath)!.pid;
      await until(() => !alive(shell));
      expect(alive(shell)).toBe(false);

      recovery.enableCompletionDelivery();
      expect(completions).toEqual([]);
      expect(listActiveConversationTasks("drain-owner")).toMatchObject([{ id: taskId, status: "running" }]);

      if (how === "finishes") writeFileSync(join(directory, "release"), "");
      else expect(stopBackgroundTask(taskId, false).result).toBe("stopping");
      expect(await runner.exited).toBe(0);
      recovery.scan();
      await until(() => completions.length > 0);
      expect(completions).toMatchObject([{ taskId, exitCode: 0, outputPath }]);
      expect((await Bun.file(outputPath).text()).includes("final")).toBe(how === "finishes");
    } finally {
      writeFileSync(join(directory, "release"), "");
      runner.kill();
      await runner.exited;
      recovery.stop();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform !== "linux")("stopping a recovered shell releases output held by a setsid descendant", async () => {
    const directory = mkdtempSync(join(tmpdir(), "exocortex-stop-recovery-"));
    const taskId = "bash:123:escaped";
    const recordPath = backgroundTaskRecordPath(taskId, directory);
    const outputPath = join(directory, "output");
    const ready = join(directory, "ready");
    const recovery = new BackgroundTaskRecovery({
      onConversationChanged() {}, onComplete() {},
    }, { directory, daemonPid: process.pid + 1, hasConversation: () => true });
    const runner = Bun.spawn([process.execPath, join(import.meta.dir, "tools/bash-runner.ts")], {
      stdin: "pipe", stdout: "ignore", cwd: directory, env: process.env,
    });
    try {
      const command = "setsid bash -c 'echo $$ > ready; exec sleep 30' & wait";
      runner.stdin.write(JSON.stringify({ type: "start", command, cwd: directory, windows: false, outputPath }) + "\n");
      runner.stdin.write(JSON.stringify({ type: "background", recovery: {
        recordPath, taskId, ownerConversationId: "stop-owner", title: command, startedAt: Date.now(),
        backgroundedAt: Date.now(), originDaemonPid: process.pid, outputPath, cwd: directory,
      } }) + "\n");
      runner.stdin.end();
      for (let i = 0; i < 200 && (!existsSync(ready) || !existsSync(recordPath)); i++) await Bun.sleep(10);
      expect(existsSync(ready)).toBe(true);
      recovery.scan();
      expect(stopBackgroundTask(taskId, false).result).toBe("stopping");
      for (let i = 0; i < 200 && runner.exitCode === null; i++) await Bun.sleep(10);
      expect(readBackgroundTaskRecord(recordPath)?.state).toBe("completed");
      recovery.scan();
      expect(listActiveConversationTasks("stop-owner")).toEqual([]);
    } finally {
      const pid = Number(await Bun.file(ready).text().catch(() => ""));
      if (pid > 0) { try { process.kill(pid, "SIGKILL"); } catch { /* already exited */ } }
      runner.kill();
      await runner.exited;
      recovery.stop();
      rmSync(directory, { recursive: true, force: true });
      recovery.scan();
    }
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0).each(["record", "directory"])(
    "a temporary %s read error keeps the runner and its recovery record", target => {
      const directory = mkdtempSync(join(tmpdir(), "exocortex-background-read-"));
      const taskId = "bash:123:running";
      const path = backgroundTaskRecordPath(taskId, directory);
      const startTime = readProcessStartTime(process.pid);
      writeBackgroundTaskRecord(path, {
        version: 1, state: "running", taskId, ownerConversationId: "read-owner",
        toolName: "bash", title: "build", startedAt: 100, backgroundedAt: 110,
        originDaemonPid: process.pid + 1, runnerPid: process.pid, runnerStartTime: startTime,
        pid: process.pid, processStartTime: startTime, outputPath: join(directory, "output"), cwd: directory,
      });
      const recovery = new BackgroundTaskRecovery({ onConversationChanged() {}, onComplete() {} }, {
        directory, hasConversation: () => true,
      });
      try {
        recovery.scan();
        expect(listActiveConversationTasks("read-owner")).toHaveLength(1);
        chmodSync(target === "record" ? path : directory, 0o300);
        recovery.scan();
        expect(existsSync(path)).toBe(true);
        expect(listActiveConversationTasks("read-owner")).toHaveLength(1);
      } finally {
        chmodSync(directory, 0o700);
        rmSync(directory, { recursive: true, force: true });
        recovery.scan();
        recovery.stop();
      }
    },
  );

  test.skipIf(process.platform !== "linux").each(["runner", "command", "orphan"])(
    "a failed %s identity read leaves the task for the next scan", target => {
      const directory = mkdtempSync(join(tmpdir(), "exocortex-background-identity-"));
      const taskId = "bash:123:identity";
      const path = backgroundTaskRecordPath(taskId, directory);
      const runnerPid = target === "runner" ? process.pid : 0;
      const pid = target === "runner" ? 0 : 2147483647;
      writeBackgroundTaskRecord(path, {
        version: 1, state: "running", taskId, ownerConversationId: "identity-owner",
        toolName: "bash", title: "build", startedAt: 100, backgroundedAt: 110,
        originDaemonPid: process.pid + 1, runnerPid, runnerStartTime: readProcessStartTime(runnerPid),
        pid, processStartTime: "123", outputPath: join(directory, "output"), cwd: directory,
      });
      const read = spyOn(fs, "readFileSync");
      let failed = false;
      const recovery = new BackgroundTaskRecovery({ onConversationChanged() {}, onComplete() {} }, {
        directory,
        hasConversation: () => {
          if (!failed) read.mockImplementationOnce(file => {
            failed = String(file) === `/proc/${runnerPid || pid}/stat`;
            throw Object.assign(new Error("I/O error"), { code: "EIO" });
          });
          return target !== "orphan";
        },
      });
      try {
        recovery.scan();
        expect(failed).toBe(true);
        expect(readBackgroundTaskRecord(path)?.state).toBe("running");
        recovery.scan();
        if (target === "runner") expect(listActiveConversationTasks("identity-owner")).toHaveLength(1);
        if (target === "command") expect(readBackgroundTaskRecord(path)?.state).toBe("completed");
        if (target === "orphan") expect(existsSync(path)).toBe(false);
      } finally {
        read.mockRestore();
        rmSync(directory, { recursive: true, force: true });
        recovery.scan();
        recovery.stop();
      }
    },
  );

  test.skipIf(process.platform !== "linux").each(["runner", "command"])("missing %s start ticks do not establish that the runner exited", async target => {
    const directory = mkdtempSync(join(tmpdir(), "exocortex-background-ticks-"));
    const taskId = "bash:123:missing-ticks";
    const path = backgroundTaskRecordPath(taskId, directory);
    // One stat read failed on detach. The runner is still draining
    // output before publishing the completion.
    const record: PersistedBackgroundTask = {
      version: 1, state: "running", taskId, ownerConversationId: "ticks-owner",
      toolName: "bash", title: "build", startedAt: 100, backgroundedAt: 110,
      originDaemonPid: process.pid + 1, runnerPid: process.pid,
      runnerStartTime: target === "command" ? readProcessStartTime(process.pid) : undefined,
      pid: target === "command" ? process.pid : 0,
      outputPath: join(directory, "output"), cwd: directory,
    };
    writeBackgroundTaskRecord(path, record);
    const completion = Promise.withResolvers<BackgroundTaskCompletion>();
    const recovery = new BackgroundTaskRecovery({
      onConversationChanged() {}, onComplete: (_id, result) => completion.resolve(result),
    }, { directory, hasConversation: () => true, hasDeliveredCompletion: async () => false });
    try {
      const adopted = recovery.start();
      expect(readBackgroundTaskRecord(path)?.state).toBe("running");
      expect(adopted).toBe(target === "runner" ? 0 : 1);
      writeBackgroundTaskRecord(path, {
        ...record, state: "completed",
        completion: { endedAt: 120, exitCode: 0, signal: null, byteTruncated: false },
      });
      recovery.enableCompletionDelivery();
      expect(await completion.promise).toMatchObject({ taskId, exitCode: 0, outputPath: record.outputPath });
    } finally {
      recovery.stop();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("uses the exit recorded while recovery was checking a running task", async () => {
    const directory = mkdtempSync(join(tmpdir(), "exocortex-background-race-"));
    const taskId = "bash:123:exiting";
    const path = backgroundTaskRecordPath(taskId, directory);
    const task: PersistedBackgroundTask = {
      version: 1, state: "running", taskId, ownerConversationId: "exit-owner",
      toolName: "bash", title: "build", startedAt: 100, backgroundedAt: 110,
      originDaemonPid: process.pid + 1, runnerPid: 0, pid: 0, outputPath: join(directory, "output"), cwd: directory,
    };
    writeBackgroundTaskRecord(path, task);
    const completion = { endedAt: Date.now(), exitCode: 7, signal: null, byteTruncated: false };
    let finished = false;
    const recovery = new BackgroundTaskRecovery({ onConversationChanged() {}, onComplete() {} }, {
      directory,
      hasConversation: () => {
        // The runner publishes its final state and exits between recovery's
        // initial read and the process identity checks.
        if (!finished) writeBackgroundTaskRecord(path, { ...task, state: "completed", completion });
        finished = true;
        return true;
      },
    });
    try {
      recovery.scan();
      expect(readBackgroundTaskRecord(path)?.completion).toEqual(completion);
      expect(await waitForConversationTask(taskId)).toMatchObject({ status: "completed", exitCode: 7, outputPath: task.outputPath });
    } finally {
      recovery.stop();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("retains a recovered completion through a refused save and retries it", async () => {
    const directory = mkdtempSync(join(tmpdir(), "exocortex-background-retry-"));
    const taskId = "bash:123:retry";
    const path = backgroundTaskRecordPath(taskId, directory);
    writeBackgroundTaskRecord(path, {
      version: 1, state: "completed", taskId, ownerConversationId: "retry-owner",
      toolName: "bash", title: "build", startedAt: 100, backgroundedAt: 110,
      originDaemonPid: process.pid + 1, runnerPid: 0, pid: 0, outputPath: join(directory, "output"), cwd: directory,
      completion: { endedAt: 120, exitCode: 0, signal: null, byteTruncated: false },
    });
    const ack = Promise.withResolvers<boolean>();
    let attempts = 0;
    const recovery = new BackgroundTaskRecovery({
      onConversationChanged: () => {},
      onComplete: async () => ++attempts === 1 ? ack.promise : true,
    }, { directory, hasConversation: () => true, hasDeliveredCompletion: async () => false });
    const flush = () => new Promise<void>(resolve => setImmediate(resolve));
    try {
      recovery.enableCompletionDelivery();
      await flush();
      expect(attempts).toBe(1);
      expect(existsSync(path)).toBe(true);
      recovery.scan();
      ack.resolve(false);
      await flush();
      expect(attempts).toBe(1);
      expect(existsSync(path)).toBe(true);
      recovery.scan();
      await flush();
      expect(attempts).toBe(2);
      expect(existsSync(path)).toBe(false);
    } finally {
      ack.resolve(false);
      recovery.stop();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("consumes a completed record without duplicating an already-durable notification", async () => {
    const directory = mkdtempSync(join(tmpdir(), `exocortex-background-dedup-${process.pid}-`));
    const taskId = "bash:123:already-delivered";
    const recordPath = backgroundTaskRecordPath(taskId, directory);
    writeBackgroundTaskRecord(recordPath, {
      version: 1,
      state: "completed",
      taskId,
      ownerConversationId: "dedup-owner",
      toolName: "bash",
      title: "true",
      startedAt: 100,
      backgroundedAt: 110,
      originDaemonPid: process.pid + 1,
      runnerPid: process.pid,
      pid: process.pid,
      outputPath: join(directory, "output"),
      cwd: directory,
      completion: {
        endedAt: 120,
        exitCode: 0,
        signal: null,
        byteTruncated: false,
      },
    });
    const completions: BackgroundTaskCompletion[] = [];
    const recovery = new BackgroundTaskRecovery({
      onConversationChanged: () => {},
      onComplete: (_convId, completion) => { completions.push(completion); },
    }, {
      directory,
      daemonPid: process.pid,
      pollMs: 60_000,
      hasConversation: () => true,
      hasDeliveredCompletion: async () => true,
    });

    try {
      expect(recovery.start()).toBe(0);
      recovery.enableCompletionDelivery();
      await Bun.sleep(1);
      expect(completions).toEqual([]);
      expect(existsSync(recordPath)).toBe(false);
    } finally {
      recovery.stop();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("the timer delivers a task that finished elsewhere once, and lets go of a record someone else removed", async () => {
    if (process.platform !== "linux") return;
    const directory = mkdtempSync(join(tmpdir(), `exocortex-background-poll-${process.pid}-`));
    const task = (name: string): PersistedBackgroundTask => ({
      version: 1, state: "running", taskId: `bash:1:${name}`, ownerConversationId: "poll-owner", toolName: "bash", title: name,
      startedAt: 100, backgroundedAt: 110, originDaemonPid: process.pid + 1,
      runnerPid: process.pid, runnerStartTime: readProcessStartTime(process.pid), pid: process.pid, processStartTime: readProcessStartTime(process.pid),
      outputPath: join(directory, "output"), cwd: directory,
    });
    const path = (name: string) => backgroundTaskRecordPath(task(name).taskId, directory);
    for (const name of ["done", "gone"]) writeBackgroundTaskRecord(path(name), task(name));
    const completions: BackgroundTaskCompletion[] = [];
    const recovery = new BackgroundTaskRecovery({ onConversationChanged: () => {}, onComplete: (_convId, completion) => { completions.push(completion); } },
      { directory, daemonPid: process.pid, pollMs: 5, hasConversation: () => true, hasDeliveredCompletion: async () => false });
    const scan = recovery.scan.bind(recovery);
    let scans = 0;
    recovery.scan = () => { scans++; scan(); };
    const running = () => listActiveConversationTasks("poll-owner").map(active => active.title).sort();
    const until = async (done: () => boolean) => { for (let i = 0; i < 400 && !done(); i++) await Bun.sleep(5); expect(done()).toBe(true); };
    try {
      expect(recovery.start()).toBe(2);
      recovery.enableCompletionDelivery();
      const before = scans;
      await Bun.sleep(60);
      expect(scans).toBe(before); // both still run: the timer only looked

      rmSync(path("gone"));
      await until(() => running().length === 1);
      expect(running()).toEqual(["done"]);

      writeBackgroundTaskRecord(path("done"), { ...task("done"), state: "completed", completion: { endedAt: Date.now(), exitCode: 0, signal: null, byteTruncated: false } });
      await until(() => running().length === 0);
      await Bun.sleep(30);
      expect(completions).toMatchObject([{ taskId: "bash:1:done", exitCode: 0 }]);
      expect(existsSync(path("done"))).toBe(false);
    } finally {
      recovery.stop();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
