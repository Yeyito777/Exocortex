import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync } from "node:fs";
import * as fs from "node:fs/promises";
import { dataDir } from "@exocortex/shared/paths";
import { chrono, chronoCallPresentation, setGeminiInlineChronoMaxForTest } from "./chrono";
import { chronoInternalsForTest, chronoSaved, installMigratedSchedule, listChronoSchedules, listDeferredChronoSleeps } from "../chrono-service";
import {
  getConversationTasks, getWaitableConversationTask, resetConversationActivityForTest, setBackgroundTaskActive, setChronoTaskActive, setSubagentActive,
  recordBackgroundTaskCompletion,
} from "../conversation-activity";
import { create, remove } from "../conversations";
import { buildExecutor } from "./registry";
import type { ActiveToolBackgrounder } from "./types";
import { systemdUnitWaitInternalsForTest } from "../systemd-unit-wait";
import { COLLECTED_UNIT, RUNNING_UNIT, fakeSystemd } from "../systemd-unit-wait-test-helpers";

const conversationIds: string[] = [];

function makeConversation(label: string): string {
  const id = `${Date.now()}-${label}-${Math.random().toString(36).slice(2, 8)}`;
  conversationIds.push(id);
  create(id, "openai", "gpt-5.6-sol", label);
  return id;
}

function useFakeSystemd(props: Record<string, string>, platform: NodeJS.Platform = "linux") {
  const fake = fakeSystemd(props);
  systemdUnitWaitInternalsForTest.configure({ runner: fake.run, platform, pollIntervalMs: 5 });
  return fake;
}

afterEach(() => {
  setGeminiInlineChronoMaxForTest(null);
  systemdUnitWaitInternalsForTest.reset();
  chronoInternalsForTest.reset();
  resetConversationActivityForTest();
  for (const id of conversationIds.splice(0)) remove(id);
});

describe("Chrono tool", () => {
  test("guidance leaves exec session polling to write_stdin", () => {
    expect(chrono.systemHint).toContain("Use native session polling for shell tools that provide it");
    expect(chrono.systemHint).not.toContain("Prefer chrono over shell sleep, polling");
  });

  test("wait succeeds immediately after completion and exposes exit/output evidence", async () => {
    recordBackgroundTaskCompletion("owner", {
      taskId: "bash:finished", toolName: "bash", title: "test", startedAt: 1,
      endedAt: Date.now(), exitCode: 3, signal: null, outputPath: "/tmp/finished.log",
    });
    const result = await chrono.execute({ action: "wait", task_id: "bash:finished", max_wait: "1s" },
      { conversationId: "owner", subagentMaxDepth: 0 });
    expect(result.isError).toBe(false); // The wait succeeded; the process did not.
    expect(JSON.parse(result.output)).toMatchObject({
      task_id: "bash:finished", status: "completed", exit_code: 3, output_path: "/tmp/finished.log",
    });
    const foreign = await chrono.execute({ action: "wait", task_id: "bash:finished", max_wait: "1s" },
      { conversationId: "foreign", subagentMaxDepth: 0 });
    expect(foreign.isError).toBe(true);
    // A child that may still delegate is just as limited to its own tasks.
    const delegatingChild = await chrono.execute({ action: "wait", task_id: "bash:finished", max_wait: "1s" },
      { conversationId: "foreign", subagentMaxDepth: 1 });
    expect(delegatingChild.isError).toBe(true);
  });

  test("asks for a plain-language what on waits and sleeps", () => {
    const what = (chrono.inputSchema.properties as Record<string, { type: string; description: string }>).what;
    expect(what.type).toBe("string");
    expect(what.description).toContain("Required for wait and sleep");
    expect(what.description).toContain("≤60 chars");
    expect(chrono.inputSchema.required).toEqual(["action"]);
    expect(chrono.systemHint).toContain("Give every wait and sleep a short `what`");
  });

  test("summarizes waits and sleeps by what, with the limit after a dot", () => {
    expect(chrono.summarize({ action: "wait", task_id: "1794036663304-sr0sel", max_wait: "45m", what: "arm A price-move research agent" }).detail)
      .toBe("wait: arm A price-move research agent · up to 45m");
    expect(chrono.summarize({ action: "sleep", duration: "5m", what: "  letting the replay\n warm up " }).detail)
      .toBe("sleep: letting the replay warm up · 5m");
    expect(chrono.summarize({ action: "sleep", duration: "90s" }).detail).toBe("sleep: 1m 30s");
  });

  test("a missing, blank or id-only what falls back to the raw target", () => {
    for (const what of [undefined, "", "   ", "1794036663304-sr0sel", "task 1794036663304-sr0sel", "waiting on the subagent"]) {
      expect(chrono.summarize({ action: "wait", task_id: "1794036663304-sr0sel", max_wait: "45m", ...(what === undefined ? {} : { what }) }).detail)
        .toBe("wait: 1794036663304-sr0sel · up to 45m");
    }
    expect(chrono.summarize({ action: "wait", task_id: "unit:pm5-batch-x", max_wait: "2h" }).detail).toBe("wait: pm5-batch-x · up to 2h");
  });

  test("names a wait without a usable what by its subagent, task or unit at call time", () => {
    const child = makeConversation("child");
    setSubagentActive("parent", child, true, { title: "arm A research", startedAt: 1 });
    expect(chronoCallPresentation({ action: "wait", task_id: child, max_wait: "45m" }))
      .toEqual({ subject: "arm A research", detail: "wait: arm A research · up to 45m" });

    const idle = makeConversation("idle");
    expect(chronoCallPresentation({ action: "wait", task_id: idle, max_wait: "10m", what: idle })?.subject).toBe("idle");

    setBackgroundTaskActive("parent", "bash:7", true, { title: "bun run check", startedAt: 1 });
    expect(chronoCallPresentation({ action: "wait", task_id: "bash:7", max_wait: "5m" })?.detail).toBe("wait: bun run check · up to 5m");
    setBackgroundTaskActive("parent", "bash:7", false);
    expect(chronoCallPresentation({ action: "wait", task_id: "bash:7", max_wait: "5m" })?.subject).toBe("bun run check");

    expect(chronoCallPresentation({ action: "wait", task_id: "unit:pm5-batch-x", max_wait: "2h" })?.subject).toBe("pm5-batch-x");
    expect(chronoCallPresentation({ action: "wait", task_id: "bash:missing", max_wait: "5m" })).toBeUndefined();
    expect(chronoCallPresentation({ action: "wait", task_id: child, max_wait: "5m", what: "the arm A agent" })).toBeUndefined();
    expect(chronoCallPresentation({ action: "sleep", duration: "5m" })).toBeUndefined();
  });

  test("shows the wait limit in TUI summaries", () => {
    expect(chrono.summarize({ action: "wait", task_id: "bash:42", max_wait: "20m" }).detail)
      .toBe("wait: bash:42 · up to 20m");
  });

  test("wait requires an explicit maximum duration", async () => {
    const result = await chrono.execute(
      { action: "wait", task_id: "bash:42" },
      { conversationId: "parent" },
    );
    expect(result).toEqual(expect.objectContaining({ isError: true }));
    expect(result.output).toContain("requires max_wait");
  });

  test("wait resolves on task completion and reports its own Tasks UI lifecycle", async () => {
    setBackgroundTaskActive("parent", "bash:42", true, { title: "test job", startedAt: 1 });
    const activity = mock(() => {});
    const resultPromise = chrono.execute(
      { action: "wait", task_id: "bash:42", max_wait: "5m" },
      { conversationId: "parent", toolCallId: "call-1", setChronoTaskActive: activity },
    );
    setBackgroundTaskActive("parent", "bash:42", false);
    await expect(resultPromise).resolves.toEqual(expect.objectContaining({ isError: false }));
    expect(activity).toHaveBeenNthCalledWith(1, "chrono:wait:call-1", true, expect.objectContaining({
      title: "Waiting up to 5m for bash:42",
      chronoMode: "wait",
      dueAt: expect.any(Number),
    }));
    expect(activity).toHaveBeenLastCalledWith("chrono:wait:call-1", false);
  });

  test("wait returns when its maximum duration is reached and clears its Tasks UI row", async () => {
    setBackgroundTaskActive("parent", "bash:slow", true, { title: "slow job", startedAt: 1 });
    const activity = mock(() => {});
    const result = await chrono.execute(
      { action: "wait", task_id: "bash:slow", max_wait: "5ms" },
      { conversationId: "parent", toolCallId: "call-limit", setChronoTaskActive: activity },
    );
    expect(result).toEqual(expect.objectContaining({ isError: false }));
    expect(JSON.parse(result.output)).toEqual({ task_id: "bash:slow", status: "wait_limit_reached", max_wait: "5ms" });
    expect(activity).toHaveBeenLastCalledWith("chrono:wait:call-limit", false);
  });

  test("sleep is abortable and always clears its Tasks UI row", async () => {
    const activity = mock(() => {});
    const controller = new AbortController();
    const result = chrono.execute(
      { action: "sleep", duration: "5m" },
      { conversationId: "parent", toolCallId: "call-2", setChronoTaskActive: activity },
      controller.signal,
    );
    controller.abort();
    await expect(result).rejects.toThrow();
    expect(activity).toHaveBeenLastCalledWith("chrono:sleep:call-2", false);
  });

  test.each(["sleep", "wait"] as const)("inline and deferred %s calls sharing a provider id stay independently waitable", async action => {
    const owners = ["inline-first", "deferred", "inline-last"].map(makeConversation);
    const controllers = owners.map(() => new AbortController());
    setBackgroundTaskActive("other", "bash:build", true, { title: "target", startedAt: 1 });
    const run = (index: number) => chrono.execute(
      { action, task_id: "bash:build", duration: index === 1 ? "10m" : "3m", max_wait: index === 1 ? "10m" : "3m" },
      {
        conversationId: owners[index], toolCallId: "call_0", canDeferToolResult: index === 1,
        setChronoTaskActive: (id, active, details) => setChronoTaskActive(owners[index], id, active, details),
        provider: "openai",
      },
      controllers[index].signal,
    );
    const first = run(0);
    const deferred = await run(1);
    const last = run(2);
    try {
      expect(deferred.deferred).toBeDefined();
      const ids = owners.map(owner => getConversationTasks(owner)[0]?.id);
      expect(ids[0]).toBe(`chrono:${action}:call_0`);
      expect(new Set(ids).size).toBe(3);
      expect(getConversationTasks(owners[2])[0].chronoToolCallId).toBe("call_0");
      controllers[2].abort();
      await expect(last).rejects.toThrow();
      expect(getConversationTasks(owners[2])).toEqual([]);
      expect(getConversationTasks(owners[1])[0].id).toBe(ids[1]);
      expect(getConversationTasks(owners[0])[0].id).toBe(ids[0]);
    } finally {
      for (const controller of controllers) controller.abort();
      await Promise.allSettled([first, last]);
    }
  });

  test("a missing call id in the same millisecond cannot reuse a still-waitable completion", async () => {
    const now = Date.now();
    const original = `chrono:sleep:${now}`;
    setChronoTaskActive("first", original, true, { title: "Earlier", startedAt: now, chronoMode: "sleep" });
    setChronoTaskActive("first", original, false);
    const controller = new AbortController();
    const clock = spyOn(Date, "now").mockReturnValue(now);
    const run = () => chrono.execute({ action: "sleep", duration: "3m" }, {
      conversationId: "next", provider: "openai",
      setChronoTaskActive: (id, active, details) => setChronoTaskActive("next", id, active, details),
    }, controller.signal);
    let pending: ReturnType<typeof run>;
    try {
      pending = run();
    } finally {
      clock.mockRestore();
    }
    const task = getConversationTasks("next")[0];
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(task.id).not.toBe(original);
    expect(getWaitableConversationTask(original).ownerConversationId).toBe("first");
  });

  test("sleep longer than five minutes defers its tool result instead of waiting", async () => {
    const conversationId = makeConversation("long-sleep");
    const result = await chrono.execute(
      { action: "sleep", duration: "5m1ms" },
      { conversationId, toolCallId: "call-long", canDeferToolResult: true },
    );

    expect(result).toMatchObject({
      output: "",
      isError: false,
      deferred: {
        kind: "chrono_sleep",
        sleepId: "chrono:sleep:call-long",
        durationMs: 300_001,
      },
    });
  });

  test("a long sleep in a multi-tool round asks the model to retry it alone", async () => {
    const conversationId = makeConversation("long-sleep-batch");
    const result = await chrono.execute(
      { action: "sleep", duration: "10m" },
      { conversationId, toolCallId: "call-batch", canDeferToolResult: false },
    );

    expect(result.isError).toBe(true);
    expect(result.output).toContain("must be the only tool call");
  });

  test("a long sleep from Claude Code runs inside the call and a user message ends it early", async () => {
    const conversationId = makeConversation("long-sleep-claude-code");
    let backgrounder: ActiveToolBackgrounder | null = null;
    const pending = buildExecutor({
      conversationId,
      provider: "anthropic",
      registerBackgrounder: (next) => { backgrounder = next; },
    })([{ id: "toolu_long", name: "chrono", input: { action: "sleep", duration: "2h" } }]);
    while (!backgrounder) await Bun.sleep(1);

    expect((backgrounder as ActiveToolBackgrounder).background("steer")).toBe(true);
    const [result] = await pending;
    expect(result.deferred).toBeUndefined();
    expect(result.isError).toBe(false);
    expect(result.output).toMatch(/^Sleep interrupted after .* because the user sent a message \(requested 2h\)\.$/);
    expect(backgrounder).toBeNull();
  });

  test("Claude Code is pointed at a wake only past the longest sleep a call can hold", async () => {
    const conversationId = makeConversation("too-long-sleep-claude-code");
    const [result] = await buildExecutor({ conversationId, provider: "anthropic" })(
      [{ id: "toolu_too_long", name: "chrono", input: { action: "sleep", duration: "25d" } }],
    );

    expect(result.isError).toBe(true);
    expect(result.output).toContain("cannot run inside a Claude Code turn");
    expect(result.output).toContain("chrono wake");
  });

  test("a long wait from Claude Code runs inside the call until the user stops it", async () => {
    const conversationId = makeConversation("long-wait-claude-code");
    setBackgroundTaskActive(conversationId, "bash:slow", true, { title: "slow", startedAt: 1 });
    let backgrounder: ActiveToolBackgrounder | null = null;
    const pending = buildExecutor({
      conversationId,
      provider: "anthropic",
      registerBackgrounder: (next) => { backgrounder = next; },
    })([{ id: "toolu_wait", name: "chrono", input: { action: "wait", task_id: "bash:slow", max_wait: "40m" } }]);
    while (!backgrounder) await Bun.sleep(1);

    (backgrounder as ActiveToolBackgrounder).background("manual");
    const [result] = await pending;
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.output)).toMatchObject({
      task_id: "bash:slow", status: "wait_interrupted", reason: "user_background", max_wait: "40m",
    });
  });

  test("a long wait in a Gemini turn returns before the CLI's three-minute tool limit, saying to wait again", async () => {
    setGeminiInlineChronoMaxForTest(30);
    const conversationId = makeConversation("long-wait-gemini");
    setBackgroundTaskActive(conversationId, "bash:slow", true, { title: "slow", startedAt: 1 });
    const [result] = await buildExecutor({ conversationId, provider: "gemini" })(
      [{ id: "call_wait", name: "chrono", input: { action: "wait", task_id: "bash:slow", max_wait: "25m" } }],
    );
    expect(result.isError).toBe(false);
    const output = JSON.parse(result.output);
    expect(output).toMatchObject({ task_id: "bash:slow", status: "still_running", max_wait: "25m" });
    expect(output.next).toContain("Call chrono wait again");
  });

  test("a long sleep in a Gemini turn sleeps one call's worth and says how much is left", async () => {
    setGeminiInlineChronoMaxForTest(30);
    const conversationId = makeConversation("long-sleep-gemini");
    const [result] = await buildExecutor({ conversationId, provider: "gemini" })(
      [{ id: "call_sleep", name: "chrono", input: { action: "sleep", duration: "10m" } }],
    );
    expect(result.isError).toBe(false);
    expect(result.output).toMatch(/^Slept .* of the requested 10m\. .* Call chrono sleep again with duration 9m/);
  });

  test("a wait above the same five-minute cutoff suspends immediately", async () => {
    const conversationId = makeConversation("long-wait");
    setBackgroundTaskActive(conversationId, "bash:long", true, { title: "build", startedAt: 1 });
    const result = await chrono.execute(
      { action: "wait", task_id: "bash:long", max_wait: "5m1ms" },
      { conversationId, toolCallId: "wait-long", canDeferToolResult: true },
    );
    expect(result).toMatchObject({
      output: "", isError: false,
      deferred: { kind: "chrono_wait", waitId: "chrono:wait:wait-long", durationMs: 300_001 },
    });
  });

  test("long waits validate targets and ownership before suspending", async () => {
    const conversationId = makeConversation("invalid-wait");
    const context = { conversationId, toolCallId: "invalid", canDeferToolResult: true, subagentMaxDepth: 0 };
    const missing = await chrono.execute({ action: "wait", task_id: "missing", max_wait: "1h" }, context);
    expect(missing.isError).toBe(true);
    expect(missing.deferred).toBeUndefined();
    setBackgroundTaskActive("other", "bash:foreign", true, { title: "private", startedAt: 1 });
    const foreign = await chrono.execute({ action: "wait", task_id: "bash:foreign", max_wait: "1h" }, context);
    expect(foreign.output).toContain("own tasks");
    expect(foreign.deferred).toBeUndefined();
  });

  test("already-completed tasks return inline even with a long wait limit or multiple tools", async () => {
    recordBackgroundTaskCompletion("owner", {
      taskId: "bash:done", toolName: "bash", title: "done", startedAt: 1,
      endedAt: Date.now(), exitCode: 0, signal: null, outputPath: "/tmp/done.log",
    });
    const result = await chrono.execute(
      { action: "wait", task_id: "bash:done", max_wait: "1h" },
      { conversationId: "owner", canDeferToolResult: false },
    );
    expect(result.isError).toBe(false);
    expect(result.deferred).toBeUndefined();
    expect(JSON.parse(result.output)).toMatchObject({ status: "completed", exit_code: 0 });
  });

  test("a long wait in a multi-tool round asks the model to retry it alone", async () => {
    const conversationId = makeConversation("wait-batch");
    setBackgroundTaskActive(conversationId, "bash:batch", true, { title: "job", startedAt: 1 });
    const result = await chrono.execute(
      { action: "wait", task_id: "bash:batch", max_wait: "10m" },
      { conversationId, toolCallId: "wait-batch", canDeferToolResult: false },
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain("must be the only tool call");
  });

  test("an aborted long wait never leaves a durable suspension", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(chrono.execute(
      { action: "wait", task_id: "missing", max_wait: "1h" },
      { conversationId: "owner", toolCallId: "aborted", canDeferToolResult: true },
      controller.signal,
    )).rejects.toThrow("Aborted");
  });

  test("a stopped batch cannot schedule or cancel wakes or reserve a long sleep", async () => {
    const conversationId = makeConversation("stopped-batch");
    const execute = buildExecutor({ conversationId });
    const wake = { action: "wake", after_seconds: 600, message: "scheduled" };
    await execute([{ id: "first", name: "chrono", input: wake }]);
    const before = listChronoSchedules(conversationId);
    expect(before).toHaveLength(1);
    const signal = AbortSignal.abort();
    await execute([
      { id: "cancel", name: "chrono", input: { action: "cancel", schedule_id: before[0].id } },
      { id: "create", name: "chrono", input: wake },
    ], signal);
    await execute([{ id: "sleep", name: "chrono", input: { action: "sleep", duration: "1h" } }], signal);
    await chronoSaved();
    expect(listChronoSchedules(conversationId)).toEqual(before);
    expect(listDeferredChronoSleeps(conversationId)).toEqual([]);
  });

  test.each(["sleep", "wait"] as const)("Stop during a deferred %s save drops the unaccepted reservation", async action => {
    const conversationId = makeConversation("stopped-save");
    const ctrl = new AbortController();
    const gate = Promise.withResolvers<void>();
    const path = chronoInternalsForTest.statePath();
    const rename = fs.rename;
    let blocked = false;
    const write = spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (to === path) { blocked = true; await gate.promise; }
      return rename(from, to);
    });
    setBackgroundTaskActive(conversationId, "bash:task", true, { title: "job", startedAt: 1 });
    const result = buildExecutor({ conversationId })([{
      id: "pending", name: "chrono", input: { action, duration: "1h", max_wait: "1h", task_id: "bash:task" },
    }], ctrl.signal);
    try {
      for (let i = 0; i < 200 && !blocked; i++) await Bun.sleep(5);
      expect(blocked).toBe(true);
      expect(listDeferredChronoSleeps(conversationId)).toHaveLength(1);
      ctrl.abort();
      expect((await result)[0].deferred).toBeUndefined();
      expect(listDeferredChronoSleeps(conversationId)).toEqual([]);
    } finally {
      gate.resolve();
      await chronoSaved();
      write.mockRestore();
    }
    expect((await Bun.file(path).json()).sleeps).toEqual([]);
  });

  test("creates and lists a durable hard wake", async () => {
    const created = await chrono.execute({
      action: "wake",
      after_seconds: 60,
      title: "Check inbox",
      message: "Check my inbox.",
    }, { conversationId: "parent" });
    expect(created.isError).toBe(false);
    expect(created.output).toContain("Scheduled hard wake");

    const listed = await chrono.execute({ action: "list" }, { conversationId: "parent" });
    expect(listed.output).toContain("Check inbox");
  });

  test.each(["chrono:", ""])("adopts and cancels a migrated schedule with prefix %j", async prefix => {
    const id = "migrated:0123456789abcdef0123";
    installMigratedSchedule({
      id: `chrono:${id}`,
      title: "Recorder monitor",
      createdAt: Date.now(),
      nextAt: Date.now() + 60_000,
      target: { kind: "command", command: "exit 1", timeoutMs: 30_000 },
      source: "legacy-cron",
    });
    const typo = await chrono.execute({
      action: "adopt", schedule_id: prefix + id, hard_wake: { includeOutput: false },
    }, { conversationId: "pmv4-owner" });
    expect(typo.isError).toBe(true);
    expect(typo.output).toContain("hard_wake.includeOutput");

    const adopted = await chrono.execute({
      action: "adopt",
      schedule_id: prefix + id,
      hard_wake: { message: "Investigate PMV4." },
    }, { conversationId: "pmv4-owner" });
    expect(adopted).toEqual(expect.objectContaining({ isError: false }));
    expect(adopted.output).toContain("soft wake → hard wake");

    const listed = await chrono.execute({ action: "list" }, { conversationId: "pmv4-owner" });
    expect(listed.output).toContain("Recorder monitor");

    const cancelled = await chrono.execute({ action: "cancel", schedule_id: prefix + id }, { conversationId: "pmv4-owner" });
    expect(cancelled.isError).toBe(false);
    expect(listChronoSchedules("pmv4-owner")).toEqual([]);
  });

  async function scheduleWake(conversationId: string, title: string): Promise<string> {
    const created = await chrono.execute({ action: "wake", after_seconds: 60, title, message: title }, { conversationId });
    const id = created.output.match(/chrono:[0-9a-f-]+/)?.[0];
    if (!id) throw new Error(`No schedule id in: ${created.output}`);
    return id;
  }

  test("cancel still accepts a single schedule_id", async () => {
    const id = await scheduleWake("parent", "Solo");
    const result = await chrono.execute({ action: "cancel", schedule_id: id }, { conversationId: "parent" });
    expect(result).toEqual({ output: `Cancelled Chrono schedule: ${id} (Solo)`, isError: false });
    const missing = await chrono.execute({ action: "cancel", schedule_id: id }, { conversationId: "parent" });
    expect(missing).toEqual({ output: `Chrono schedule not found: ${id}`, isError: true });
  });

  test("cancel accepts an id without its chrono: prefix", async () => {
    const id = await scheduleWake("parent", "Bare");
    const result = await chrono.execute({ action: "cancel", schedule_id: id.slice("chrono:".length) }, { conversationId: "parent" });
    expect(result).toEqual({ output: `Cancelled Chrono schedule: ${id} (Bare)`, isError: false });
  });

  test("cancels several owned schedules in one call", async () => {
    const ids = [await scheduleWake("parent", "One"), await scheduleWake("parent", "Two"), await scheduleWake("parent", "Three")];
    const result = await chrono.execute({ action: "cancel", schedule_id: ids[0], schedule_ids: ids.slice(1) }, { conversationId: "parent" });
    expect(result.isError).toBe(false);
    expect(result.output).toBe([
      "Cancelled 3 of 3 Chrono schedules:",
      `cancelled: ${ids[0]} (One)`,
      `cancelled: ${ids[1]} (Two)`,
      `cancelled: ${ids[2]} (Three)`,
    ].join("\n"));
    const listed = await chrono.execute({ action: "list" }, { conversationId: "parent" });
    expect(listed.output).toBe("No Chrono schedules for this conversation.");
  });

  test("batch cancel reports each missing or foreign id and only errors when nothing was cancelled", async () => {
    const mine = await scheduleWake("parent", "Mine");
    const theirs = await scheduleWake("other", "Theirs");
    const result = await chrono.execute({ action: "cancel", schedule_ids: [mine, "chrono:missing", theirs] }, { conversationId: "parent" });
    expect(result.isError).toBe(false);
    expect(result.output).toBe([
      "Cancelled 1 of 3 Chrono schedules:",
      `cancelled: ${mine} (Mine)`,
      "error: Chrono schedule not found: chrono:missing",
      `error: Chrono schedule not found: ${theirs}`,
    ].join("\n"));
    const otherList = await chrono.execute({ action: "list" }, { conversationId: "other" });
    expect(otherList.output).toContain("Theirs");

    const none = await chrono.execute({ action: "cancel", schedule_ids: [mine, theirs] }, { conversationId: "parent" });
    expect(none.isError).toBe(true);
    expect(none.output).toStartWith("Cancelled 0 of 2 Chrono schedules:");
  });

  test("batch cancel de-duplicates ids and refuses prefixes, all, and oversized batches", async () => {
    const id = await scheduleWake("parent", "Once");
    const deduped = await chrono.execute({ action: "cancel", schedule_id: id, schedule_ids: [id, ` ${id} `] }, { conversationId: "parent" });
    expect(deduped).toEqual({ output: `Cancelled Chrono schedule: ${id} (Once)`, isError: false });

    const kept = await scheduleWake("parent", "Kept");
    const fuzzy = await chrono.execute({ action: "cancel", schedule_ids: ["all", kept.slice(0, 12)] }, { conversationId: "parent" });
    expect(fuzzy.isError).toBe(true);
    const tooMany = await chrono.execute({
      action: "cancel",
      schedule_ids: [kept, ...Array.from({ length: 50 }, (_, index) => `chrono:missing-${index}`)],
    }, { conversationId: "parent" });
    expect(tooMany.isError).toBe(true);
    expect(tooMany.output).toContain("at most 50");
    expect((await chrono.execute({ action: "list" }, { conversationId: "parent" })).output).toContain("Kept");

    expect((await chrono.execute({ action: "cancel", schedule_ids: [] }, { conversationId: "parent" })).isError).toBe(true);
    expect((await chrono.execute({ action: "cancel", schedule_ids: [42] }, { conversationId: "parent" })).isError).toBe(true);
  });

  test("summarizes batch cancels readably", () => {
    expect(chrono.summarize({ action: "cancel", schedule_id: "chrono:a" }).detail).toBe("cancel: chrono:a");
    expect(chrono.summarize({ action: "cancel", schedule_id: "chrono:a", schedule_ids: ["chrono:b", "chrono:a"] }).detail)
      .toBe("cancel: 2 schedules: chrono:a, chrono:b");
  });

  const FUTURE = "2099-01-02T03:04:05.000Z";

  test("a single top-level wake is unchanged and matches a one-item wakes batch", async () => {
    const single = await chrono.execute({ action: "wake", at: FUTURE, title: "Solo", message: "solo" }, { conversationId: "parent" });
    const id = single.output.match(/chrono:[0-9a-f-]+/)?.[0];
    expect(single).toEqual({ output: `Scheduled hard wake:\n${id} — Solo — hard wake at ${FUTURE}`, isError: false });

    const batched = await chrono.execute({ action: "wake", wakes: [{ at: FUTURE, title: "Solo", command: "true" }] }, { conversationId: "parent" });
    const batchedId = batched.output.match(/chrono:[0-9a-f-]+/)?.[0];
    expect(batched).toEqual({ output: `Scheduled soft wake:\n${batchedId} — Solo — soft wake at ${FUTURE}`, isError: false });

    const invalidOne = await chrono.execute({ action: "wake", wakes: [{ at: FUTURE }] }, { conversationId: "parent" });
    expect(invalidOne).toEqual({ output: "Wake requires exactly one of 'message' or 'command'.", isError: true });
  });

  test("schedules several mixed wakes in one call", async () => {
    const before = Date.now();
    const result = await chrono.execute({
      action: "wake",
      wakes: [
        { at: FUTURE, title: "Nag", message: "Deadline soon." },
        { after_seconds: 600, title: "Check", command: "true", hard_wake: { when: "always", message: "Look." } },
        { at: FUTURE, title: "Daily", message: "Daily check.", repeat: { unit: "day" }, timezone: "UTC" },
        { after_seconds: 60, command: "echo plain", timeout_seconds: 5 },
      ],
    }, { conversationId: "parent" });
    expect(result.isError).toBe(false);
    const lines = result.output.split("\n");
    expect(lines[0]).toBe("Scheduled 4 of 4 Chrono wakes:");
    expect(lines[1]).toMatch(new RegExp(`^scheduled: chrono:[0-9a-f-]+ — Nag — hard wake at ${FUTURE}$`));
    expect(lines[2]).toMatch(/^scheduled: chrono:[0-9a-f-]+ — Check — soft wake → hard wake at \S+$/);
    expect(lines[3]).toMatch(new RegExp(`^scheduled: chrono:[0-9a-f-]+ — Daily — hard wake at ${FUTURE}, repeats daily in UTC$`));
    expect(lines[4]).toMatch(/^scheduled: chrono:[0-9a-f-]+ — echo plain — soft wake at \S+$/);
    expect(lines).toHaveLength(5);
    const checkAt = Date.parse(lines[2].split(" at ")[1]);
    expect(checkAt).toBeGreaterThanOrEqual(before + 600_000);
    expect(checkAt).toBeLessThanOrEqual(Date.now() + 600_000);

    const listed = (await chrono.execute({ action: "list" }, { conversationId: "parent" })).output.split("\n");
    expect(listed).toHaveLength(5);
    for (const line of lines.slice(1)) expect(listed).toContain(line.replace("scheduled: ", ""));
  });

  test("an impossible ISO date invalidates the whole batch instead of rolling into March", async () => {
    const result = await chrono.execute({ action: "wake", wakes: [
      { after_seconds: 60, message: "valid" },
      { at: "2099-02-29T23:00:00-05:00", message: "invalid" },
    ] }, { conversationId: "parent" });
    expect(result.output).toContain("wakes[1]");
    expect(result.isError).toBe(true);
    expect((await chrono.execute({ action: "list" }, { conversationId: "parent" })).output).toBe("No Chrono schedules for this conversation.");
  });

  test("malformed batch options cannot silently drop recurrence, escalation or timeout", async () => {
    const result = await chrono.execute({ action: "wake", wakes: [
      { after_seconds: 60, command: "true", hard_wake: "always" },
      { after_seconds: 60, message: "daily", repeat: "daily" },
      { after_seconds: 60, command: "true", timeout_seconds: "5" },
    ] }, { conversationId: "parent" });
    expect(result.isError).toBe(true);
    for (const index of [0, 1, 2]) expect(result.output).toContain(`wakes[${index}]`);
    expect((await chrono.execute({ action: "list" }, { conversationId: "parent" })).output).toBe("No Chrono schedules for this conversation.");
  });

  test("invalid nested wake options produce indexed errors instead of throwing", async () => {
    const result = await chrono.execute({ action: "wake", wakes: [
      { after_seconds: 60, message: "test", repeat: { unit: "week", weekdays: [1] } },
      { after_seconds: 60, command: "true", hard_wake: { message: 1 } },
    ] }, { conversationId: "parent" });
    expect(result.isError).toBe(true);
    for (const index of [0, 1]) expect(result.output).toContain(`wakes[${index}]`);
  });

  test("misspelled wake options cannot silently include output, drop escalation or change cadence", async () => {
    const context = { conversationId: "parent" };
    const command = { after_seconds: 60, command: "true" };
    const result = await chrono.execute({ action: "wake", wakes: [
      { ...command, hard_wake: { includeOutput: false } },
      { ...command, hardWake: { when: "always" } },
      { ...command, repeat: { unit: "hour", every: 6 } },
    ] }, context);
    expect(result.isError).toBe(true);
    for (const [index, key] of ["hard_wake.includeOutput", "hardWake", "repeat.every"].entries()) {
      expect(result.output).toContain(`wakes[${index}]`);
      expect(result.output).toContain(key);
    }
    const single = await chrono.execute({ action: "wake", ...command, hardWake: { when: "always" } }, context);
    expect(single.isError).toBe(true);
    expect(listChronoSchedules("parent")).toEqual([]);
  });

  test("weekday constraints cannot silently become daily, hourly or Monday-only commands", async () => {
    const wake = { after_seconds: 60, command: "true" };
    const result = await chrono.execute({ action: "wake", wakes: [
      wake,
      { ...wake, repeat: { unit: "day", weekdays: ["mon", "fri"] } },
      { ...wake, repeat: { unit: "hour", weekdays: ["wed"] } },
      { ...wake, repeat: { unit: "week", weekdays: ["mon-fri"] } },
      { ...wake, repeat: { unit: "week", weekdays: ["mon,thu"] } },
    ] }, { conversationId: "parent" });
    expect(result.isError).toBe(true);
    for (const index of [1, 2, 3, 4]) expect(result.output).toContain(`wakes[${index}]`);
    expect(listChronoSchedules("parent")).toEqual([]);
  });

  test("creation and list report the configured interval and weekdays", async () => {
    const context = { conversationId: "parent" };
    const created = await chrono.execute({
      action: "wake", after_seconds: 60, message: "standup", timezone: "UTC",
      repeat: { unit: "week", interval: 2, weekdays: ["mon", "Wednesday", "Thurs"] },
    }, context);
    const listed = await chrono.execute({ action: "list" }, context);
    for (const result of [created, listed]) expect(result.output).toContain("every 2 weeks on Mon, Wed, Thu in UTC");
  });

  test("an invalid wake in a batch schedules nothing and names every bad index", async () => {
    const result = await chrono.execute({
      action: "wake",
      wakes: [
        { after_seconds: 60, message: "fine" },
        { after_seconds: 60, message: "both", command: "true" },
        { at: "2000-01-01T00:00:00Z", message: "past" },
        { after_seconds: 60, command: "true", repeat: { unit: "fortnight" } },
      ],
    }, { conversationId: "parent" });
    expect(result).toEqual({
      output: [
        "Invalid wakes; nothing was scheduled:",
        "wakes[1]: Wake requires exactly one of 'message' or 'command'.",
        "wakes[2]: Wake time must be in the future.",
        "wakes[3]: repeat.unit must be minute, hour, day, week, or month.",
      ].join("\n"),
      isError: true,
    });
    const nonObject = await chrono.execute({ action: "wake", wakes: [{ after_seconds: 60, message: "fine" }, "soon", null] }, { conversationId: "parent" });
    expect(nonObject.isError).toBe(true);
    expect(nonObject.output).toBe([
      "Invalid wakes; nothing was scheduled:",
      "wakes[1]: must be an object with the same fields as a single wake.",
      "wakes[2]: must be an object with the same fields as a single wake.",
    ].join("\n"));
    expect((await chrono.execute({ action: "list" }, { conversationId: "parent" })).output).toBe("No Chrono schedules for this conversation.");
  });

  test("wakes refuses empty, non-array, oversized, and mixed-with-top-level input", async () => {
    const run = (input: Record<string, unknown>) => chrono.execute({ action: "wake", ...input }, { conversationId: "parent" });
    expect(await run({ wakes: [] })).toEqual({ output: "wakes must contain at least one wake.", isError: true });
    expect(await run({ wakes: { after_seconds: 60, message: "x" } })).toEqual({ output: "wakes must be an array of wake objects.", isError: true });
    const tooMany = await run({ wakes: Array.from({ length: 51 }, (_, index) => ({ after_seconds: 60 + index, message: `n${index}` })) });
    expect(tooMany.isError).toBe(true);
    expect(tooMany.output).toContain("at most 50");
    const mixed = await run({ title: "Shared", after_seconds: 60, wakes: [{ after_seconds: 60, message: "x" }] });
    expect(mixed.isError).toBe(true);
    expect(mixed.output).toContain("top-level after_seconds, title cannot be combined with wakes");
    expect((await chrono.execute({ action: "list" }, { conversationId: "parent" })).output).toBe("No Chrono schedules for this conversation.");

    const fifty = await run({ wakes: Array.from({ length: 50 }, (_, index) => ({ after_seconds: 60 + index, message: `n${index}` })) });
    expect(fifty.output).toStartWith("Scheduled 50 of 50 Chrono wakes:");
  });

  test("a batch that validates but cannot be saved reports each item and leaves nothing behind", async () => {
    const dir = dataDir();
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o500);
    let result;
    try {
      result = await chrono.execute({ action: "wake", wakes: [{ after_seconds: 60, message: "a" }, { after_seconds: 60, message: "b" }] }, { conversationId: "parent" });
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(result.isError).toBe(true);
    const lines = result.output.split("\n");
    expect(lines[0]).toBe("Scheduled 0 of 2 Chrono wakes:");
    expect(lines[1]).toStartWith("error: wakes[0]: Could not save Chrono schedule:");
    expect(lines[2]).toStartWith("error: wakes[1]: Could not save Chrono schedule:");
    expect((await chrono.execute({ action: "list" }, { conversationId: "parent" })).output).toBe("No Chrono schedules for this conversation.");
  });

  test("summarizes batch wakes readably", () => {
    expect(chrono.summarize({ action: "wake", title: "Solo", message: "x" }).detail).toBe("wake: Solo");
    expect(chrono.summarize({ action: "wake", wakes: [{ title: "Solo", message: "x" }] }).detail).toBe("wake: Solo");
    expect(chrono.summarize({ action: "wake", wakes: [{ title: "16:00", message: "x" }, { command: "notify" }, { title: "16:53", message: "y" }] }).detail)
      .toBe("wake: 3 schedules: 16:00, notify, 16:53");
    expect(chrono.summarize({ action: "wake", wakes: [] }).detail).toBe("wake");
  });

  test("guidance prefers exact waits and short checks over long fixed sleeps", () => {
    expect(chrono.systemHint).toContain("prefer it on the exact task, unit:NAME (systemd user unit) or subagent over a fixed sleep");
    expect(chrono.systemHint).toContain("at most ~5–10 min per check");
  });

  test("its description says how long sleeps and waits run on each provider", () => {
    expect(chrono.describe!("anthropic")).toContain("Sleeps and waits of any practical length run inside the call");
    expect(chrono.describe!("anthropic")).not.toContain("five minutes");
    expect(chrono.describe!("gemini")).toContain("returns after at most 2m50s");
    for (const provider of ["openai", "deepseek", undefined] as const) {
      expect(chrono.describe!(provider)).toContain("longer than five minutes suspend the provider turn and resume it by replay");
    }
    expect(chrono.description).toBe(chrono.describe!(undefined));
  });

  test("waits on a systemd user unit until it stops and reports its final state", async () => {
    const fake = useFakeSystemd(RUNNING_UNIT);
    const activity = mock(() => {});
    const pending = chrono.execute({ action: "wait", task_id: "unit:job", max_wait: "1m" },
      { conversationId: "parent", toolCallId: "unit-call", setChronoTaskActive: activity });
    await Bun.sleep(20);
    expect(activity).toHaveBeenCalledWith("chrono:wait:unit-call", true, expect.objectContaining({ title: "Waiting up to 1m for unit:job" }));
    Object.assign(fake.props, { ActiveState: "failed", Result: "exit-code", ExecMainCode: "1", ExecMainStatus: "4" });
    const result = await pending;
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.output)).toMatchObject({
      task_id: "unit:job", status: "completed", unit: "job.service", active_state: "failed", result: "exit-code", exit_code: 4,
    });
    expect(activity).toHaveBeenLastCalledWith("chrono:wait:unit-call", false);
  });

  test("a unit wait stops at max_wait without touching the unit", async () => {
    const fake = useFakeSystemd(RUNNING_UNIT);
    const result = await chrono.execute({ action: "wait", task_id: "unit:job", max_wait: "40ms" }, { conversationId: "parent" });
    expect(JSON.parse(result.output)).toEqual({ task_id: "unit:job", status: "wait_limit_reached", max_wait: "40ms" });
    expect(fake.calls.every(call => call.args.includes("show") || call.command === "journalctl")).toBe(true);
  });

  test("unknown, invalid and non-Linux unit targets fail cleanly", async () => {
    useFakeSystemd(COLLECTED_UNIT);
    const unknown = await chrono.execute({ action: "wait", task_id: "unit:gone", max_wait: "1m" }, { conversationId: "parent" });
    expect(unknown).toMatchObject({ isError: true, output: expect.stringContaining("Unit not found: gone") });
    const invalid = await chrono.execute({ action: "wait", task_id: "unit:x;reboot", max_wait: "1m" }, { conversationId: "parent" });
    expect(invalid).toMatchObject({ isError: true, output: expect.stringContaining("Invalid systemd unit name") });
    useFakeSystemd(RUNNING_UNIT, "darwin");
    const mac = await chrono.execute({ action: "wait", task_id: "unit:job", max_wait: "1m" }, { conversationId: "parent" });
    expect(mac).toMatchObject({ isError: true, output: expect.stringContaining("only exist on Linux") });
  });

  test("a bare unit name that is not a task points at the unit: target", async () => {
    const result = await chrono.execute({ action: "wait", task_id: "pm5-batch-foo", max_wait: "1m" }, { conversationId: "parent" });
    expect(result.isError).toBe(true);
    expect(result.output).toContain('use task_id "unit:pm5-batch-foo"');
  });

  test.each(["systemctl", "journalctl"] as const)("aborting a long wait during initial %s validation cancels its probe", async command => {
    const fake = fakeSystemd(COLLECTED_UNIT);
    const controller = new AbortController();
    let cancelled = false;
    systemdUnitWaitInternalsForTest.configure({
      platform: "linux",
      runner: async (program, args, signal) => {
        if (program !== command) return fake.run(program, args);
        controller.abort();
        cancelled = signal?.aborted === true;
        return { stdout: "", stderr: "killed", code: 1 };
      },
    });
    const pending = chrono.execute({ action: "wait", task_id: "unit:job", max_wait: "1h" },
      { conversationId: "parent", toolCallId: "unit-long", canDeferToolResult: true }, controller.signal);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(cancelled).toBe(true);
  });

  test("a long unit wait validates the unit, then suspends; a stopped unit returns at once", async () => {
    const conversationId = makeConversation("long-unit-wait");
    const fake = useFakeSystemd(RUNNING_UNIT);
    const context = { conversationId, toolCallId: "unit-long", canDeferToolResult: true };
    const result = await chrono.execute({ action: "wait", task_id: "unit:job", max_wait: "1h" }, context);
    expect(result).toMatchObject({ output: "", deferred: { kind: "chrono_wait", waitId: "chrono:wait:unit-long" } });
    chronoInternalsForTest.reset();
    Object.assign(fake.props, { ActiveState: "inactive" });
    const done = await chrono.execute({ action: "wait", task_id: "unit:job", max_wait: "1h" }, { ...context, toolCallId: "unit-done" });
    expect(done.deferred).toBeUndefined();
    expect(JSON.parse(done.output)).toMatchObject({ status: "completed", active_state: "inactive" });
  });

  test("a sleep ends early when one of its conversation's own background tasks finishes", async () => {
    const conversationId = makeConversation("sleep-own-task");
    setBackgroundTaskActive(conversationId, "bash:build", true, { title: "make build", startedAt: 1 });
    const pending = chrono.execute({ action: "sleep", duration: "4m" }, { conversationId, toolCallId: "sleep-own" });
    await Bun.sleep(10);
    recordBackgroundTaskCompletion(conversationId, {
      taskId: "bash:build", toolName: "bash", title: "make build", startedAt: 1, endedAt: Date.now(), exitCode: 2, signal: null,
    });
    setBackgroundTaskActive(conversationId, "bash:build", false);
    const result = await pending;
    expect(result.isError).toBe(false);
    expect(result.output).toMatch(/^Sleep ended after .* because background task bash:build finished \(exit code 2\): make build \(requested 4m\)\.$/);
  });

  test("a delayed recovery scan cannot interrupt an inline sleep with an older completion", async () => {
    const conversationId = makeConversation("sleep-old-task");
    const pending = chrono.execute({ action: "sleep", duration: "60ms" }, { conversationId, toolCallId: "sleep-later" });
    recordBackgroundTaskCompletion(conversationId, {
      taskId: "exec:earlier", toolName: "exec_command", title: "earlier", startedAt: 1,
      endedAt: Date.now() - 1_000, exitCode: 0, signal: null,
    }, Date.now());
    expect((await pending).output).toMatch(/^Sleep finished at /);
  });

  test("another conversation's background task never ends a sleep", async () => {
    const conversationId = makeConversation("sleep-foreign-task");
    setBackgroundTaskActive("someone-else", "bash:other", true, { title: "other", startedAt: 1 });
    const pending = chrono.execute({ action: "sleep", duration: "60ms" }, { conversationId, toolCallId: "sleep-foreign" });
    await Bun.sleep(10);
    setBackgroundTaskActive("someone-else", "bash:other", false);
    expect((await pending).output).toMatch(/^Sleep finished at /);
  });

  test("a long Claude Code sleep inside the call ends when its own background task finishes", async () => {
    const conversationId = makeConversation("long-sleep-claude-code-task");
    setBackgroundTaskActive(conversationId, "b8x2", true, { title: "pmtool replay batch", startedAt: 1 });
    let backgrounder: ActiveToolBackgrounder | null = null;
    const pending = buildExecutor({
      conversationId,
      provider: "anthropic",
      registerBackgrounder: (next) => { backgrounder = next; },
    })([{ id: "toolu_task_sleep", name: "chrono", input: { action: "sleep", duration: "2h" } }]);
    while (!backgrounder) await Bun.sleep(1);
    setBackgroundTaskActive(conversationId, "b8x2", false);
    const [result] = await pending;
    expect(result.deferred).toBeUndefined();
    expect(result.output).toMatch(/^Sleep ended after .* because background task b8x2 finished: pmtool replay batch \(requested 2h\)\.$/);
    expect(backgrounder).toBeNull();
  });
});
