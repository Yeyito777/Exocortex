import { afterAll, describe, expect, spyOn, test } from "bun:test";
import * as fs from "fs/promises";
import { EventEmitter } from "events";
import { PassThrough } from "stream";
import type { ChildProcessWithoutNullStreams } from "child_process";
import * as shellRunner from "./shell-runner";
import { mkdtemp, readFile, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { execCommand, writeStdin, unifiedExecInternalsForTest as internals } from "./unified-exec";
import { readBackgroundTaskRecord, removeBackgroundTaskRecord } from "../background-task-state";
import { BackgroundTaskRecovery } from "../background-task-recovery";
import * as taskState from "../background-task-state";
import { beginDaemonShutdown, resetDaemonShutdownModeForTest } from "../daemon-lifecycle";
import type { ActiveToolBackgrounder, BackgroundTaskCompletion, ToolExecutionContext } from "./types";
import { waitForConversationTask } from "../conversation-activity";
import { raceAbort } from "../abort";

const context: ToolExecutionContext = { conversationId: "unified-exec-test", provider: "openai", cwd: tmpdir() };
const outputPaths = new Set<string>();
// A yield ends as soon as the command exits, so waits for an exit are long: under load a shell can take over a second.
const run = (cmd: string, extra: Record<string, unknown> = {}, ctx = context, signal?: AbortSignal) => {
  const result = execCommand.execute({ cmd, shell: "/bin/bash", login: false, yield_time_ms: 10_000, ...extra }, ctx, signal);
  // Foreground sessions leave the map before their result (or abort) reaches the test.
  for (const session of internals.sessions.values()) {
    if (session.owner === ctx.conversationId) outputPaths.add(session.outputPath);
  }
  return result;
};

afterAll(async () => {
  internals.stopAll();
  await Promise.all([...internals.sessions.values()].map(s => s.done));
  await Promise.all([...outputPaths].map(path => rm(path, { force: true })));
});

describe.skipIf(process.platform === "win32")("Codex unified exec", () => {
  test("returns exit status, stderr, and output with explicit working directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codex-exec-"));
    try {
      const result = await run("pwd; printf problem >&2; exit 7", { workdir: dir });
      expect(result.isError).toBe(true);
      const body = JSON.parse(result.output);
      expect(body.exit_code).toBe(7);
      expect(body.session_id).toBeUndefined();
      expect(body.output).toContain(dir);
      expect(body.output).toContain("problem");
      expect([...internals.sessions.values()].some(session => session.outputPath === body.output_path)).toBe(false);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("supports incremental stdin, ownership checks, task tracking, recovery, and final output", async () => {
    const activities: Array<{ id: string; active: boolean }> = [];
    const completions: BackgroundTaskCompletion[] = [];
    const ctx = { ...context, setBackgroundTaskActive: (id: string, active: boolean) => { activities.push({ id, active }); }, onBackgroundTaskComplete: (done: BackgroundTaskCompletion) => { completions.push(done); } };
    const initial = await run("read -r first; printf 'first:%s\\n' \"$first\"; read -r second; printf 'second:%s\\n' \"$second\"", { yield_time_ms: 0 }, ctx);
    expect(initial.isError).toBe(false);
    const body = JSON.parse(initial.output);
    const session = internals.sessions.get(body.session_id)!;
    expect(session).toBeDefined();
    expect(readBackgroundTaskRecord(session.recordPath!)?.toolName).toBe("exec_command");
    expect(activities).toContainEqual({ id: body.task_id, active: true });
    const forbidden = await writeStdin.execute({ session_id: body.session_id, chars: "wrong\n" }, { conversationId: "other" });
    expect(forbidden.isError).toBe(true);
    const first = await writeStdin.execute({ session_id: body.session_id, chars: "one\n", yield_time_ms: 100 }, ctx);
    // Under load the echo can miss the 100 ms yield; poll for it like a model would.
    let firstOutput: string = JSON.parse(first.output).output;
    for (let i = 0; i < 50 && !firstOutput.includes("first:one"); i++) {
      firstOutput += JSON.parse((await writeStdin.execute({ session_id: body.session_id, yield_time_ms: 100 }, ctx)).output).output;
    }
    expect(firstOutput).toContain("first:one");
    const second = await writeStdin.execute({ session_id: body.session_id, chars: "two\n", yield_time_ms: 10_000 }, ctx);
    const final = JSON.parse(second.output);
    expect(final.exit_code).toBe(0);
    expect(final.output).toContain("second:two");
    expect(final.output).not.toContain("first:one");
    expect(session.context === undefined).toBe(true);
    expect(session.runner === undefined).toBe(true);
    expect(completions).toHaveLength(0);
    expect(await waitForConversationTask(body.task_id)).toMatchObject({
      status: "completed", exitCode: 0, outputPath: session.outputPath,
    });
    expect(activities.at(-1)).toEqual({ id: body.task_id, active: false });
    expect((await writeStdin.execute({ session_id: body.session_id, chars: "late\n" }, ctx)).isError).toBe(true);
    const finished = await writeStdin.execute({ session_id: body.session_id, yield_time_ms: 0 }, ctx);
    expect(JSON.parse(finished.output).exit_code).toBe(0);
  });

  test("a poll racing completion includes the last output with the exit code", async () => {
    const initial = await run("read -r value; printf last-line; exit 7", { yield_time_ms: 0 });
    const { session_id } = JSON.parse(initial.output);
    const session = internals.sessions.get(session_id)!;
    // Return the size as of the poll, but let the runner finish before the
    // daemon gets that snapshot back from the filesystem.
    const file = await fs.open(session.outputPath, "r");
    const snapshot = await file.stat();
    const open = spyOn(fs, "open").mockResolvedValueOnce(file);
    file.stat = (async () => {
      session.runner!.stdin.write(JSON.stringify({ type: "input", chars: "go\n" }) + "\n");
      await session.done;
      return snapshot;
    }) as typeof file.stat;
    try {
      const poll = await writeStdin.execute({ session_id, yield_time_ms: 0 }, context);
      const body = JSON.parse(poll.output);
      expect(body.exit_code).toBe(7);
      expect(body.output).toContain("last-line");
      const again = await writeStdin.execute({ session_id, yield_time_ms: 0 }, context);
      expect(JSON.parse(again.output).output).toBe("");
    } finally {
      open.mockRestore();
      await file.close();
    }
  });

  test("allocates a real PTY and supports interactive input", async () => {
    const initial = await run("test -t 0 && printf 'PTY-ready\\n'; read -r value; printf 'got:%s\\n' \"$value\"", { tty: true, yield_time_ms: 100 });
    expect(initial.isError).toBe(false);
    const body = JSON.parse(initial.output);
    // The shell may take longer than the first 100 ms yield to start under load; keep polling it.
    let output: string = body.output;
    for (let i = 0; i < 50 && !output.includes("PTY-ready"); i++) {
      output += JSON.parse((await writeStdin.execute({ session_id: body.session_id, yield_time_ms: 100 }, context)).output).output;
    }
    expect(output).toContain("PTY-ready");
    const response = await writeStdin.execute({ session_id: body.session_id, chars: "hello\n", yield_time_ms: 10_000 }, context);
    expect(response.isError).toBe(false);
    expect(JSON.parse(response.output).exit_code).toBe(0);
    expect(JSON.parse(response.output).output).toContain("got:hello");
  });

  test("a PTY command's output just before it exits is kept", async () => {
    // The tail of a burst is still being read from the terminal when the command exits.
    for (let i = 0; i < 5; i++) {
      const body = JSON.parse((await run("printf '%8000s' x; printf PTY-END", { tty: true })).output);
      expect(body.exit_code).toBe(0);
      expect(body.output.endsWith("xPTY-END")).toBe(true);
    }
  });

  test("polls unobserved completion and stops exact tasks without notifying", async () => {
    const completions: BackgroundTaskCompletion[] = [];
    let stopTask: ((suppress: boolean) => boolean) | undefined;
    const ctx: ToolExecutionContext = { ...context,
      onBackgroundTaskComplete: value => { completions.push(value); },
      setBackgroundTaskActive: (_id, active, details) => { if (active) stopTask = details?.stop; },
    };
    const first = JSON.parse((await run(`read -r value; ${JSON.stringify(process.execPath)} -e 'setTimeout(() => {}, 30)'; printf finished`, { yield_time_ms: 0 }, ctx)).output);
    await writeStdin.execute({ session_id: first.session_id, chars: "finish\n", yield_time_ms: 0 }, ctx);
    const session = internals.sessions.get(first.session_id)!;
    expect(session.closed).toBe(false);
    expect(session.busy).toBe(false);
    await session.done;
    expect(completions).toHaveLength(0);
    const final = JSON.parse((await writeStdin.execute({ session_id: first.session_id, yield_time_ms: 0 }, ctx)).output);
    expect(final.exit_code).toBe(0);
    expect(final.output).toContain("finished");

    const second = JSON.parse((await run("read -r forever", { yield_time_ms: 0 }, ctx)).output);
    expect(stopTask?.(false)).toBe(true); // polling-only even without explicit suppression
    await internals.sessions.get(second.session_id)!.done;
    expect(internals.sessions.get(second.session_id)!.closed).toBe(true);
    expect(completions).toHaveLength(0);
  });

  test.each([0, 7])("completion between polls is silent and retains exit code %i", async exitCode => {
    const completions: BackgroundTaskCompletion[] = [];
    const ctx = { ...context, onBackgroundTaskComplete: (value: BackgroundTaskCompletion) => { completions.push(value); } };
    const body = JSON.parse((await run(`sleep 0.2; printf final; exit ${exitCode}`, { yield_time_ms: 0 }, ctx)).output);
    const session = internals.sessions.get(body.session_id)!;
    expect(session.closed).toBe(false);
    expect(session.busy).toBe(false);
    await session.done;
    expect(completions).toHaveLength(0);
    expect(await waitForConversationTask(body.task_id)).toMatchObject({
      status: "completed", exitCode, outputPath: session.outputPath,
    });
    const polled = await writeStdin.execute({ session_id: body.session_id, yield_time_ms: 0 }, ctx);
    expect(polled.isError).toBe(exitCode !== 0);
    expect(JSON.parse(polled.output).exit_code).toBe(exitCode);
    expect(JSON.parse(polled.output).output).toContain("final");
  });

  test("the background key ends a poll early and leaves the command running", async () => {
    const started = await run("sleep 30", { yield_time_ms: 0 });
    const { session_id: sessionId } = JSON.parse(started.output);
    const registered: Array<ActiveToolBackgrounder | null> = [];
    const ctx: ToolExecutionContext = { ...context, toolCallId: "poll", registerBackgrounder: (backgrounder) => { registered.push(backgrounder); } };

    const poll = writeStdin.execute({ session_id: sessionId, yield_time_ms: 300_000 }, ctx);
    for (let i = 0; i < 200 && registered.length === 0; i++) await Bun.sleep(5);
    expect(registered[0]).toMatchObject({ toolName: "write_stdin", toolCallId: "poll" });
    expect(registered[0]!.background("manual")).toBe(true);

    const result = await poll;
    expect(result.isError).toBe(false);
    const body = JSON.parse(result.output);
    expect(body.session_id).toBe(sessionId);
    expect(body.exit_code).toBeUndefined();
    expect(registered).toEqual([registered[0], null]);

    const session = internals.sessions.get(sessionId)!;
    expect(session.closed).toBe(false);
    internals.stopAll();
    await session.done;
  });

  test("shell guidance favors polling, not Chrono waits or completion notifications", () => {
    expect(execCommand.systemHint).toContain("poll for output and completion");
    expect(execCommand.systemHint).toContain("do not send completion notifications");
    expect(execCommand.systemHint).not.toContain("chrono wait");
  });

  test("validates parameters before spawning or sending input", async () => {
    const count = internals.sessions.size;
    for (const extra of [{ yield_time_ms: -1 }, { max_output_tokens: 0 }, { tty: "true" }, { sandbox_permissions: "require_escalated" }]) {
      expect((await run("touch should-not-run", extra)).isError).toBe(true);
    }
    expect(internals.sessions.size).toBe(count);
  });

  test("restart interrupts a write_stdin wait without terminating its detached task", async () => {
    const initial = JSON.parse((await run("read -r value && echo $value", { yield_time_ms: 0 })).output);
    const session = internals.sessions.get(initial.session_id)!;
    const controller = new AbortController();
    try {
      const waiting = writeStdin.execute({ session_id: session.id, yield_time_ms: 300_000 }, context, controller.signal);
      expect(session.busy).toBe(true);
      beginDaemonShutdown("restart");
      controller.abort("daemon-restart");
      expect((await waiting).isError).toBe(true);
      // The command should still be available to complete on its own during handoff.
      session.runner?.stdin.write(JSON.stringify({ type: "input", chars: "survived\n" }) + "\n");
      await session.done;
      expect(readBackgroundTaskRecord(session.recordPath!)?.completion).toMatchObject({ exitCode: 0, signal: null });
      expect(await readFile(session.outputPath, "utf8")).toContain("survived");
    } finally {
      resetDaemonShutdownModeForTest();
      removeBackgroundTaskRecord(session.recordPath!);
    }
  });

  test("preserves completed task records for restart handoff", async () => {
    const completions: BackgroundTaskCompletion[] = [];
    const ctx = { ...context, onBackgroundTaskComplete: (value: BackgroundTaskCompletion) => { completions.push(value); } };
    const initial = JSON.parse((await run("read -r value; printf done", { yield_time_ms: 0 }, ctx)).output);
    const session = internals.sessions.get(initial.session_id)!;
    try {
      beginDaemonShutdown("restart");
      session.runner!.stdin.write(JSON.stringify({ type: "input", chars: "finish\n" }) + "\n");
      await session.done;
      expect(completions).toHaveLength(0);
      expect(readBackgroundTaskRecord(session.recordPath!)?.state).toBe("completed");
      expect(readBackgroundTaskRecord(session.recordPath!)?.completion?.exitCode).toBe(0);
    } finally {
      resetDaemonShutdownModeForTest();
      removeBackgroundTaskRecord(session.recordPath!);
    }
  });

  test.skipIf(process.platform === "win32")("a failed launcher can report its command PID before its pipes close", async () => {
    const runner = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    });
    const spawn = spyOn(shellRunner, "spawnShellRunner").mockReturnValueOnce(runner as unknown as ChildProcessWithoutNullStreams);
    const kill = spyOn(process, "kill").mockImplementation(() => { throw new Error("group gone"); });
    try {
      const pending = run("true", { yield_time_ms: 0 });
      runner.emit("exit", 17, null);
      runner.stdout.write('{"type":"started","pid":2147483647}\n');
      runner.emit("close", 17, null);
      expect((await pending).isError).toBe(true);
      expect(kill.mock.calls).toEqual([[-2147483647, "SIGTERM"]]);
    } finally {
      kill.mockRestore();
      spawn.mockRestore();
    }
  });

  test("a lost close frame still exposes the exit written by the detached runner", async () => {
    const initial = JSON.parse((await run("read line; echo final", { yield_time_ms: 0 })).output);
    const session = internals.sessions.get(initial.session_id)!;
    const runner = session.runner!;
    // The launcher loses the final protocol frame, after detachment.
    runner.stdout.removeAllListeners("data");
    runner.stdout.resume();
    runner.stdin.write(JSON.stringify({ type: "input", chars: "finish\n" }) + "\n");
    await session.done;
    const polled = await writeStdin.execute({ session_id: initial.session_id, yield_time_ms: 0 }, context);
    expect(JSON.parse(polled.output)).toMatchObject({ exit_code: 0, output: expect.stringContaining("final") });
    expect(polled.isError).toBe(false);
    expect(await waitForConversationTask(initial.task_id)).toMatchObject({ status: "completed", exitCode: 0, outputPath: session.outputPath });
    expect(await Bun.file(session.recordPath!).exists()).toBe(false);
  });

  test.skipIf(process.platform !== "linux")("runner failure kills its detached command and retains recovery evidence", async () => {
    const completions: BackgroundTaskCompletion[] = [];
    const ctx = { ...context, onBackgroundTaskComplete: (value: BackgroundTaskCompletion) => { completions.push(value); } };
    const directory = await mkdtemp(join(tmpdir(), "exec-lost-runner-"));
    const record = spyOn(taskState, "backgroundTaskRecordPath").mockReturnValue(join(directory, "task.json"));
    const recovery = new BackgroundTaskRecovery({
      onConversationChanged: () => { throw new Error("recovery took over a live runner"); },
      onComplete: () => { throw new Error("recovered exec should stay silent"); },
    }, { directory, hasConversation: () => true });
    try {
      const initial = JSON.parse((await run(`${JSON.stringify(process.execPath)} -e 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'`, { yield_time_ms: 100 }, ctx)).output);
      const session = internals.sessions.get(initial.session_id)!;
      recovery.enableCompletionDelivery();
      expect(readBackgroundTaskRecord(session.recordPath!)?.state).toBe("running");
      session.runner!.kill("SIGKILL");
      await session.done;
      expect(session.runnerFailed).toBe(true);
      expect(completions).toHaveLength(0);
      const polled = await writeStdin.execute({ session_id: initial.session_id, yield_time_ms: 0 }, ctx);
      expect(polled.isError).toBe(true);
      expect(JSON.parse(polled.output).error).toContain("Shell runner");
      expect(readBackgroundTaskRecord(session.recordPath!)).not.toBeNull();
      const stopped = async () => {
        const stat = await readFile(`/proc/${session.pid}/stat`, "utf8").catch(() => "");
        return stat === "" || stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z ");
      };
      for (let i = 0; i < 200 && !await stopped(); i++) await Bun.sleep(10);
      expect(await stopped()).toBe(true);
      // The same daemon can now verify the runner is gone. It must not
      // leave this running record behind until a future daemon restart.
      recovery.scan();
      expect(taskState.listBackgroundTaskRecordPaths(directory)).toEqual([]);
    } finally {
      record.mockRestore();
      recovery.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform !== "linux")("a stop kills a worker that ignores SIGTERM and holds neither pipe", async () => {
    let stopTask: ((suppress: boolean) => boolean) | undefined;
    const ctx: ToolExecutionContext = { ...context, setBackgroundTaskActive: (_id, active, details) => { if (active) stopTask = details?.stop; } };
    const dir = await mkdtemp(join(tmpdir(), "codex-stop-"));
    const pidFile = join(dir, "pid");
    const initial = JSON.parse((await run(`(trap '' TERM; echo "$BASHPID" > pid; exec sleep 30) >/dev/null 2>&1 & wait`, { workdir: dir, yield_time_ms: 0 }, ctx)).output);
    let pid = 0;
    // A killed worker that is not reaped yet doesn't count as running.
    const running = async () => {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
      return stat !== "" && !stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z ");
    };
    try {
      for (let i = 0; i < 300 && !pid; i++) {
        await Bun.sleep(10);
        pid = Number(await readFile(pidFile, "utf8").catch(() => ""));
      }
      expect(await running()).toBe(true);
      expect(stopTask?.(false)).toBe(true);
      await internals.sessions.get(initial.session_id)!.done;
      for (let i = 0; i < 100 && await running(); i++) await Bun.sleep(10);
      expect(await running()).toBe(false);
    } finally {
      if (pid && await running()) process.kill(pid, "SIGKILL");
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a poll continues exactly where the last one ended after bytes that are not UTF-8", async () => {
    // Latin-1 bytes, then a character split across the two polls.
    const first = JSON.parse((await run("printf '\\351\\351\\351\\351\\n\\342\\202'; read -r go; printf '\\254 RESULT=42\\n'", { yield_time_ms: 0 })).output);
    let output: string = first.output;
    for (let i = 0; i < 100 && !output.includes("\n"); i++) {
      output += JSON.parse((await writeStdin.execute({ session_id: first.session_id, yield_time_ms: 50 }, context)).output).output;
    }
    expect(output).toBe("\uFFFD\uFFFD\uFFFD\uFFFD\n");
    const second = JSON.parse((await writeStdin.execute({ session_id: first.session_id, chars: "go\n", yield_time_ms: 10_000 }, context)).output);
    expect(second.exit_code).toBe(0);
    expect(second.output).toStartWith("€ RESULT=42\n");
  });

  test("an abort during the initial capture read stops a detached session whose id was never returned", async () => {
    const controller = new AbortController();
    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const openFile = fs.open;
    const open = spyOn(fs, "open").mockImplementationOnce(async (...args) => {
      reading.resolve();
      await release.promise;
      return openFile(...args);
    });
    const command = run("read -r forever", { yield_time_ms: 0 }, context, controller.signal);
    const observed = raceAbort(command, controller.signal);
    try {
      await reading.promise;
      const session = [...internals.sessions.values()].at(-1)!;
      expect(session.backgrounded).toBe(true);
      controller.abort();
      await expect(observed).rejects.toThrow("Aborted");
      // The file read can block independently of the process or its pipes.
      for (let i = 0; i < 200 && !session.closed; i++) await Bun.sleep(5);
      expect(session.closed).toBe(true);
    } finally {
      open.mockRestore();
      release.resolve();
      internals.stopAll();
      await command;
    }
  });

  async function completedPoll(check: (session_id: number, path: string) => Promise<void>, code = 0) {
    const dir = await mkdtemp(join(tmpdir(), "exec-poll-"));
    const outputPath = join(dir, "capture");
    let id = 2 ** 31 - 1;
    while (internals.sessions.has(id)) id--;
    const done = Promise.resolve();
    const noop = () => {};
    try {
      await Bun.write(outputPath, "seen-final output");
      internals.sessions.set(id, {
        id, owner: context.conversationId!, pid: 0, outputPath, cursor: 5, startedAt: Date.now(),
        taskId: "exec:poll", cwd: dir, title: "test", backgrounded: true, busy: false,
        closed: true, code, signal: null, truncated: false,
        done, finish: noop, ready: done, started: noop, detached: done, didDetach: noop,
      });
      await check(id, outputPath);
    } finally {
      internals.sessions.delete(id);
      await rm(dir, { recursive: true, force: true });
    }
  }

  test("an interrupted poll cannot consume unread output while the capture is being read", async () => {
    await completedPoll(async session_id => {
      const controller = new AbortController();
      const input = { session_id };
      // Clearing the wait control precedes the async capture read. Abort after
      // the read has started, so the registry discards the in-flight response.
      const interrupted = writeStdin.execute({ ...input, max_output_tokens: 1 }, {
        ...context,
        registerBackgrounder: handler => { if (!handler) queueMicrotask(() => controller.abort()); },
      }, controller.signal);
      await expect(raceAbort(interrupted, controller.signal)).rejects.toThrow("Aborted");
      await interrupted;
      const retry = JSON.parse((await writeStdin.execute(input, context)).output);
      expect(retry).toMatchObject({ output: "final output", exit_code: 7 });
      expect(JSON.parse((await writeStdin.execute(input, context)).output).output).toBe("");
    }, 7);
  });

  test("a short capture read does not skip bytes within the poll budget", async () => {
    await completedPoll(async (session_id, path) => {
      const file = await fs.open(path, "r");
      const open = spyOn(fs, "open").mockResolvedValueOnce(file);
      const read = file.read.bind(file);
      file.read = ((buf: Buffer, offset: number, length: number, position: number) =>
        read(buf, offset, Math.min(3, length), position)) as typeof file.read;
      try {
        const poll = await writeStdin.execute({ session_id }, context);
        expect(JSON.parse(poll.output).output).toBe("final output");
        expect(JSON.parse(poll.output).truncated).toBeUndefined();
      } finally {
        open.mockRestore();
        await file.close();
      }
    });
  });

  test("early EOF keeps the entire snapshot available to retry", async () => {
    await completedPoll(async (session_id, path) => {
      const file = await fs.open(path, "r");
      const open = spyOn(fs, "open").mockResolvedValueOnce(file);
      const stat = await file.stat();
      // Simulate an EOF after returning real bytes but short of the promised size.
      stat.size += 2;
      file.stat = (async () => stat) as typeof file.stat;
      try {
        const poll = await writeStdin.execute({ session_id }, context);
        expect(poll.isError).toBe(true);
        expect(JSON.parse(poll.output).output).toBe("");
      } finally {
        open.mockRestore();
        await file.close();
      }
      const retry = await writeStdin.execute({ session_id }, context);
      expect(JSON.parse(retry.output).output).toBe("final output");
    });
  });

  test.each(["ENOENT", "EIO"])("capture error %s is reported but a later poll can still succeed", async code => {
    await completedPoll(async session_id => {
      const open = spyOn(fs, "open").mockRejectedValueOnce(Object.assign(new Error(code), { code }));
      try {
        const poll = await writeStdin.execute({ session_id }, context);
        expect(poll.isError).toBe(true);
        expect(JSON.parse(poll.output).error).toContain(code);
      } finally { open.mockRestore(); }
      const retry = await writeStdin.execute({ session_id }, context);
      expect(retry.isError).toBe(false);
      expect(JSON.parse(retry.output)).toMatchObject({ output: "final output", exit_code: 0 });
    });
  });

  test("the last poll preserves a mid-stream BOM and flushes an incomplete UTF-8 tail once", async () => {
    await completedPoll(async (session_id, path) => {
      await fs.writeFile(path, Buffer.concat([Buffer.from("seen-\uFEFFline"), Buffer.from([0xe2, 0x82])]));
      const poll = () => writeStdin.execute({ session_id }, context);
      expect(JSON.parse((await poll()).output).output).toBe("\uFEFFline\uFFFD");
      expect(JSON.parse((await poll()).output).output).toBe("");
    });
  });

  test("output budget spills without discarding the full captured output", async () => {
    const result = await run("printf '%1000s' x", { max_output_tokens: 20 });
    const body = JSON.parse(result.output);
    expect(body.truncated).toBe(true);
    expect(body.output.length).toBeLessThanOrEqual(80);
    expect((await readFile(body.output_path, "utf8")).length).toBe(1000);
  });

  test("abort stops an active process rather than leaving it waiting for input", async () => {
    const controller = new AbortController();
    const pending = run("read -r forever", { yield_time_ms: 30_000 }, context, controller.signal);
    const session = [...internals.sessions.values()].at(-1)!;
    const timer = setTimeout(() => controller.abort(), 100);
    try { expect((await pending).isError).toBe(true); } finally { clearTimeout(timer); }
    await session.done;
    expect(session.closed).toBe(true);
  });
});
