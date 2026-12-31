import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as fs from "node:fs/promises";
import { createStoredUserMessage } from "./messages";
import { conversationWorkspaceDir, dataDir, trashedConversationWorkspaceDir } from "@exocortex/shared/paths";
import * as conversations from "./conversations";
import * as bash from "./tools/bash";
import type { ToolResult } from "./tools/types";
import { appendMessages, clearActiveJob, create, get, getQueuedMessages, remove, setActiveJob } from "./conversations";
import {
  adoptChronoSchedule,
  chronoInternalsForTest,
  cancelChronoSchedule,
  cancelOwnedChronoSchedules,
  cancelDeferredChronoSleep,
  chronoSaved,
  completeDeferredChronoSleepResume,
  configureChronoService,
  createChronoSchedule,
  defaultChronoTitle,
  deferChronoSleep,
  installMigratedSchedule,
  interruptDeferredChronoSleep,
  listDeferredChronoSleeps,
  listChronoSchedules,
  resumeDeferredChronoWaits,
  savedSleep,
  startChronoService,
  stopChronoService,
} from "./chrono-service";
import { clearAllQueuedMessages } from "./message-queue";
import {
  getConversationTasks, getWaitableConversationTask, recordBackgroundTaskCompletion, resetConversationActivityForTest,
  setBackgroundTaskActive, setSubagentActive, waitForConversationTask,
} from "./conversation-activity";
import { systemdUnitWaitInternalsForTest } from "./systemd-unit-wait";
import { COLLECTED_UNIT, RUNNING_UNIT, fakeSystemd } from "./systemd-unit-wait-test-helpers";

const ids: string[] = [];

function makeConversation(label: string): string {
  const id = `${Date.now()}-${label}-${Math.random().toString(36).slice(2, 8)}`;
  ids.push(id);
  create(id, "openai", "gpt-5.6-sol", label);
  return id;
}

function waitCall(owner: string, toolCallId = "wait-call", taskId = "bash:build") {
  appendMessages(owner, [{
    role: "assistant",
    content: [{ type: "tool_use", id: toolCallId, name: "chrono", input: { action: "wait", task_id: taskId, max_wait: "10m" } }],
    metadata: null,
  }]);
}

function waitResult(owner: string): { content: string; is_error: boolean } {
  return (get(owner)!.messages.at(-1)!.content as Array<{ content: string; is_error: boolean }>)[0];
}

/** The shell creates a redirect's file before writing it: wait for what it wrote. */
function hasContent(path: string): boolean {
  return existsSync(path) && readFileSync(path, "utf8").length > 0;
}

async function waitUntil(predicate: () => boolean, timeoutMs = process.platform === "win32" ? 5_000 : 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("condition timed out");
    await Bun.sleep(10);
  }
}

function sleepCall(owner: string, toolCallId = "sleep-call") {
  appendMessages(owner, [{
    role: "assistant",
    content: [{ type: "tool_use", id: toolCallId, name: "chrono", input: { action: "sleep", duration: "10m" } }],
    metadata: null,
  }]);
}

function useFakeSystemd(props: Record<string, string>) {
  const fake = fakeSystemd(props);
  systemdUnitWaitInternalsForTest.configure({ runner: fake.run, platform: "linux", pollIntervalMs: 5 });
  return fake;
}

afterEach(() => {
  systemdUnitWaitInternalsForTest.reset();
  chronoInternalsForTest.reset();
  clearAllQueuedMessages();
  resetConversationActivityForTest();
  for (const id of ids.splice(0)) remove(id);
});

describe("Chrono scheduler", () => {
  test("a schedule without a title is named by its message's first line, up to 200 characters", () => {
    const owner = makeConversation("title");
    const at = "2026-11-01T09:00:00-04:00";
    const now = Date.parse("2026-10-20T00:00:00Z");
    const line = "Daily inbox sweep: triage Gmail and UofT email, file receipts, flag anything from the registrar or the CS department";
    expect(line.length).toBeGreaterThan(80);
    // A long first line is kept whole; later lines and runs of whitespace are not part of the title.
    expect(createChronoSchedule({ ownerConversationId: owner, at, message: `\n  ${line.replace(" ", "   ")}\n\nThen report back.` }, now).schedule?.title).toBe(line);
    // An explicit title is untouched.
    expect(createChronoSchedule({ ownerConversationId: owner, at, message: line, title: "  Inbox sweep " }, now).schedule?.title).toBe("Inbox sweep");
    expect(createChronoSchedule({ ownerConversationId: owner, at, command: "bun run backup.ts --verify\necho done" }, now).schedule?.title).toBe("bun run backup.ts --verify");

    // Over the bound: the whole sentences that fit when they are long enough, else a word-boundary cut.
    const sentence = `${"Reconcile every card statement against the budget sheet ".repeat(2).trim()}.`;
    const then = "Then flag anything unusual for review.";
    expect(defaultChronoTitle({ message: `${sentence} ${`${then} `.repeat(4)}` })).toBe(`${sentence} ${then} ${then}`);
    expect(defaultChronoTitle({ message: `Short one. ${"word ".repeat(60)}` })).toEndWith("word…");
    const words = "word ".repeat(60).trim();
    const cut = defaultChronoTitle({ message: words });
    expect(cut).toBe(`${"word ".repeat(40).trim()}…`);
    expect(cut.length).toBeLessThanOrEqual(200);
    const unbroken = defaultChronoTitle({ message: "x".repeat(500) });
    expect(unbroken).toBe(`${"x".repeat(199)}…`);
    expect(defaultChronoTitle({ message: " \n " })).toBe("Scheduled wake");
  });

  test("rejects ambiguous absolute wake times without an explicit offset", () => {
    const owner = makeConversation("offset");
    expect(createChronoSchedule({
      ownerConversationId: owner,
      at: "2026-08-01T09:00:00",
      message: "ambiguous",
    }, Date.parse("2026-07-01T00:00:00Z")).error).toContain("explicit offset");
  });

  test("calendar recurrence preserves local wall time across DST", () => {
    const owner = makeConversation("dst");
    const firstAt = "2026-03-07T09:00:00-05:00";
    const result = createChronoSchedule({
      ownerConversationId: owner,
      at: firstAt,
      repeat: { unit: "day" },
      timezone: "America/Toronto",
      message: "daily",
    }, Date.parse("2026-03-06T00:00:00Z"));
    expect(result.schedule?.recurrence?.kind).toBe("calendar");
    const recurrence = result.schedule!.recurrence!;
    if (recurrence.kind !== "calendar") throw new Error("expected calendar recurrence");
    const next = chronoInternalsForTest.nextCalendar(recurrence, Date.parse(firstAt));
    expect(new Date(next).toISOString()).toBe("2026-03-08T13:00:00.000Z");
    expect(next - Date.parse(firstAt)).toBe(23 * 60 * 60 * 1000);
  });

  test("a daily wall time in the spring-forward gap fires just after the gap instead of skipping the day", () => {
    const owner = makeConversation("dst-gap");
    const firstAt = "2026-03-07T02:30:00-05:00";
    const result = createChronoSchedule({
      ownerConversationId: owner, at: firstAt, repeat: { unit: "day" }, timezone: "America/Toronto", message: "nightly",
    }, Date.parse("2026-03-06T00:00:00Z"));
    const recurrence = result.schedule!.recurrence!;
    if (recurrence.kind !== "calendar") throw new Error("expected calendar recurrence");
    const gapDay = chronoInternalsForTest.nextCalendar(recurrence, Date.parse(firstAt));
    // 02:30 does not exist on Mar 8; 03:00 EDT is the first instant after it.
    expect(new Date(gapDay).toISOString()).toBe("2026-03-08T07:00:00.000Z");
    expect(new Date(chronoInternalsForTest.nextCalendar(recurrence, gapDay)).toISOString()).toBe("2026-03-09T06:30:00.000Z");
  });

  test("a daily wake whose wall time happens twice when clocks go back fires once that day", async () => {
    const owner = makeConversation("dst-fall-back");
    const first = Date.parse("2027-10-31T02:30:00+02:00");
    await startChronoService();
    createChronoSchedule({
      ownerConversationId: owner, at: new Date(first).toISOString(), repeat: { unit: "day" }, timezone: "Europe/Berlin", message: "daily",
    });
    await chronoInternalsForTest.processPendingAndDue(first);
    for (let i = 0; i < 400 && getQueuedMessages(owner).length === 0; i++) await Bun.sleep(5);
    expect(getQueuedMessages(owner)).toHaveLength(1);
    expect(new Date(listChronoSchedules(owner)[0]!.nextAt).toISOString()).toBe("2027-11-01T01:30:00.000Z");
  });

  test("every other week on several weekdays fires on all of them in the active weeks", () => {
    const owner = makeConversation("biweekly");
    // Wednesday Oct 21 2026: the first active week is Mon Oct 19 - Sun Oct 25.
    const firstAt = "2026-10-21T09:00:00-04:00";
    const result = createChronoSchedule({
      ownerConversationId: owner, at: firstAt, repeat: { unit: "week", interval: 2, weekdays: ["mon", "wed"] },
      timezone: "America/Toronto", message: "standup",
    }, Date.parse("2026-10-20T00:00:00Z"));
    const recurrence = result.schedule!.recurrence!;
    if (recurrence.kind !== "calendar") throw new Error("expected calendar recurrence");
    const fires: string[] = [];
    let at = Date.parse(firstAt) - 1;
    for (let i = 0; i < 5; i++) {
      at = chronoInternalsForTest.nextCalendar(recurrence, at);
      fires.push(new Date(at).toISOString().slice(0, 10));
    }
    expect(fires).toEqual(["2026-10-21", "2026-11-02", "2026-11-04", "2026-11-16", "2026-11-18"]);
  });

  test("monthly recurrence preserves the anchored day and skips shorter months", () => {
    const owner = makeConversation("monthly");
    const firstAt = "2026-01-31T09:00:00-05:00";
    const result = createChronoSchedule({
      ownerConversationId: owner,
      at: firstAt,
      repeat: { unit: "month" },
      timezone: "America/Toronto",
      message: "month end",
    }, Date.parse("2026-01-01T00:00:00Z"));
    const recurrence = result.schedule!.recurrence!;
    if (recurrence.kind !== "calendar") throw new Error("expected calendar recurrence");
    const next = chronoInternalsForTest.nextCalendar(recurrence, Date.parse(firstAt));
    expect(new Date(next).toISOString()).toBe("2026-03-31T13:00:00.000Z");
  });

  test("legacy N/step cron migration preserves the old expansion semantics", () => {
    const next = chronoInternalsForTest.nextCron("5/10 * * * *", Date.parse("2026-07-11T12:05:00Z"));
    expect(new Date(next).toISOString()).toBe("2026-07-11T12:15:00.000Z");
  });

  test("hard wake durably queues a model turn", async () => {
    const owner = makeConversation("hardwake");
    await startChronoService();
    const created = createChronoSchedule({ ownerConversationId: owner, afterSeconds: 0.02, message: "Wake now" });
    await waitUntil(() => getQueuedMessages(owner).length === 1);
    const wake = getQueuedMessages(owner)[0];
    expect(wake.timing).toBe("next-turn");
    expect(wake.text).toContain("[chrono wake:");
    expect(wake.automation).toEqual({ kind: "chrono_wake", sourceId: created.schedule?.id });
    expect(listChronoSchedules(owner)).toHaveLength(0);
  });

  test("cancel withdraws a wake that fired but is still queued for a busy conversation", async () => {
    const owner = makeConversation("cancel-queued");
    await startChronoService();
    const recurring = createChronoSchedule({ ownerConversationId: owner, afterSeconds: 0.02, repeat: { unit: "minute" }, message: "poll" });
    await waitUntil(() => getQueuedMessages(owner).length === 1);
    expect(cancelChronoSchedule(recurring.schedule!.id, owner).cancelled).toBeDefined();
    expect(getQueuedMessages(owner)).toEqual([]);

    // A one-shot leaves no schedule once it fires; its queued wake is still cancellable.
    const once = createChronoSchedule({ ownerConversationId: owner, afterSeconds: 0.02, message: "once" });
    await waitUntil(() => getQueuedMessages(owner).length === 1);
    expect(listChronoSchedules(owner)).toHaveLength(0);
    expect(cancelChronoSchedule(once.schedule!.id, owner).cancelled?.id).toBe(once.schedule!.id);
    expect(getQueuedMessages(owner)).toEqual([]);
    expect(cancelChronoSchedule(once.schedule!.id, owner).error).toContain("not found");
  });

  test.each(["strict", "legacy", "restart", "hard wake", "new recipient", "new schedule", "cancel schedule", "cancel restored"])(
    "a queued wake outlives a refused outbox update until withdrawal is safe (%s)", async mode => {
      const { createHandler } = await import("./handler");
      const owner = makeConversation("withdrawn"), other = makeConversation("peer");
      for (const id of [owner, other]) setActiveJob(id, new AbortController(), Date.now());
      const handle = createHandler({
        sendTo() {}, broadcast() {}, sendToSubscribers() {}, sendToSubscribersExcept() {},
        subscribe() {}, unsubscribe() {}, hasSubscribers: () => false,
      } as never);
      await startChronoService();
      const path = chronoInternalsForTest.statePath();
      const hard = mode === "hard wake";
      const cancelling = mode.startsWith("cancel ");
      const restarting = hard || mode === "restart" || mode === "cancel restored";
      const replacing = mode.startsWith("new ");
      const run = spyOn(bash, "executeBashBackgroundable").mockResolvedValue({ output: "Ran once.", isError: false });
      const schedule = createChronoSchedule({
        ownerConversationId: owner, afterSeconds: 60, repeat: { unit: "minute" },
        ...(hard ? { command: "fake-probe", hardWake: { when: "always" as const } } : { message: "Reminder." }),
      }).schedule!;
      await chronoSaved();
      const rename = fs.rename;
      const gate = Promise.withResolvers<void>();
      let refuse = true, blocked = false, attempted = false;
      const write = spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (to === path && !JSON.parse(readFileSync(String(from), "utf8")).pending.length) {
          attempted = true;
          if (refuse) throw new Error("wake receipt refused");
          blocked = true;
          await gate.promise;
        }
        return rename(from, to);
      });
      const checking = Promise.withResolvers<boolean>();
      const delivered = conversations.queueEntryDelivered;
      const read = spyOn(conversations, "queueEntryDelivered").mockImplementation(delivered);
      try {
        await chronoInternalsForTest.processPendingAndDue(schedule.nextAt);
        await waitUntil(() => getQueuedMessages(owner).length === 1 && attempted);
        await expect(chronoSaved()).rejects.toThrow("wake receipt refused");
        if (cancelling) {
          const id = getQueuedMessages(owner)[0].id;
          expect(conversations.updateQueuedMessage(id, "Edited reminder.", "next-turn")).toBe(true);
          await conversations.queuedMessageSettled(id);
        }
        const [entry] = getQueuedMessages(owner);
        const command = { type: "unqueue_message" as const, convId: owner, queueId: entry.id, reqId: "withdraw",
          ...(mode === "legacy" ? {} : { requirePresent: true as const }) };
        const cancel = async () => {
          if (!cancelling) return handle({} as never, command);
          const [result] = await cancelOwnedChronoSchedules([schedule.id], owner);
          if (result.error) throw new Error(result.error);
          expect(result.warning).toBeUndefined();
        };
        if (mode !== "cancel restored") await expect(cancel()).rejects.toThrow(cancelling ? "A queued wake may still arrive" : "Cannot confirm");
        expect(getQueuedMessages(owner)).toEqual([entry]);
        if (restarting) {
          stopChronoService();
          await expect(chronoSaved()).rejects.toThrow();
          if (!cancelling) await expect(cancel()).rejects.toThrow("after startup");
          conversations.loadQueuedMessagesFromDisk();
          read.mockClear();
          read.mockImplementationOnce(() => checking.promise);
          await startChronoService();
          await waitUntil(() => read.mock.calls.length > 0);
        }
        refuse = false;
        const retry = cancel();
        await waitUntil(() => blocked);
        const note = await conversations.pushQueuedMessage(other, "Other note.", "next-turn");
        await handle({} as never, { type: "unqueue_message", queueId: note.id, requirePresent: true });
        expect(getQueuedMessages(owner)).toEqual([entry]);
        if (replacing) {
          expect(conversations.removeQueuedMessageById(entry.id)).toBe(true);
          const target = mode === "new recipient" ? other : owner;
          const newer = await conversations.pushQueuedMessage(target, "Replacement.", "next-turn", undefined, undefined,
            undefined, entry.id, undefined, { kind: "chrono_wake", sourceId: target === owner ? "new" : schedule.id });
          gate.resolve();
          await expect(retry).rejects.toThrow("wake changed");
          expect(getQueuedMessages(target)).toEqual([newer]);
          return;
        }
        gate.resolve();
        await retry;
        checking.resolve(false);
        await chronoSaved();
        expect(getQueuedMessages(owner)).toEqual([]);
        const state = JSON.parse(readFileSync(path, "utf8"));
        expect(state.pending).toEqual([]);
        expect(state.schedules).toMatchObject(cancelling ? [] : [{ id: schedule.id, nextAt: schedule.nextAt + 60_000 }]);
        stopChronoService();
        await chronoSaved();
        conversations.loadQueuedMessagesFromDisk();
        await startChronoService();
        await chronoInternalsForTest.processPendingAndDue(schedule.nextAt);
        expect(getQueuedMessages(owner)).toEqual([]);
        expect(run).toHaveBeenCalledTimes(hard ? 1 : 0);
      } finally {
        refuse = false;
        gate.resolve();
        checking.resolve(false);
        write.mockRestore();
        read.mockRestore();
        run.mockRestore();
        clearActiveJob(owner);
        clearActiveJob(other);
        await handle.stop();
      }
    },
  );

  test("reloads durable schedules across a service restart", async () => {
    const owner = makeConversation("restart");
    await startChronoService();
    const created = createChronoSchedule({
      ownerConversationId: owner,
      afterSeconds: 3_600,
      title: "After restart",
      message: "still here",
    });
    expect(created.schedule).toBeDefined();
    const id = created.schedule!.id;

    const { stopChronoService } = await import("./chrono-service");
    stopChronoService();
    await startChronoService();
    expect(listChronoSchedules(owner).map(schedule => schedule.id)).toEqual([id]);
  });

  test("attaches a deferred sleep result and requests replay when the deadline arrives", async () => {
    const owner = makeConversation("deferred-sleep-deadline");
    const toolCallId = "sleep-deadline-call";
    expect(appendMessages(owner, [{
      role: "assistant",
      content: [{ type: "tool_use", id: toolCallId, name: "chrono", input: { action: "sleep", duration: "10m" } }],
      metadata: null,
    }])).toBe(true);
    let resumed = false;
    configureChronoService(null, (sleep) => {
      expect(sleep.resumeReason).toBe("elapsed");
      resumed = true;
    });
    await startChronoService();
    const durationMs = 10 * 60_000;
    const deferred = deferChronoSleep({
      conversationId: owner,
      toolCallId,
      startedAt: Date.now() - durationMs + 20,
      durationMs,
    });
    expect(deferred.error).toBeUndefined();

    await waitUntil(() => resumed && listDeferredChronoSleeps(owner).length === 0);
    const resultMessage = get(owner)!.messages.at(-1)!;
    expect(resultMessage.role).toBe("user");
    expect(resultMessage.content).toContainEqual(expect.objectContaining({
      type: "tool_result",
      tool_use_id: toolCallId,
      is_error: false,
    }));
    const output = (resultMessage.content as Array<{ content?: string }>)[0]?.content;
    expect(output).toContain("Sleep finished after 10m");
    expect(output).toContain("requested 10m");
  });

  test("an incoming user turn ends a deferred sleep early with elapsed time", async () => {
    const owner = makeConversation("deferred-sleep-user");
    const toolCallId = "sleep-user-call";
    expect(appendMessages(owner, [{
      role: "assistant",
      content: [{ type: "tool_use", id: toolCallId, name: "chrono", input: { action: "sleep", duration: "10m" } }],
      metadata: null,
    }])).toBe(true);
    const durationMs = 10 * 60_000;
    const deferred = deferChronoSleep({
      conversationId: owner,
      toolCallId,
      startedAt: Date.now() - 125_000,
      durationMs,
    }).sleep!;

    const interrupted = interruptDeferredChronoSleep(owner);
    expect(interrupted).toMatchObject({ id: deferred.id, state: "resuming", resumeReason: "user_message" });
    const result = get(owner)!.messages.at(-1)!;
    const output = (result.content as Array<{ content?: string }>)[0]?.content ?? "";
    expect(output).toContain("Sleep interrupted after 2m 5s because the user sent a message");
    expect(output).toContain("requested 10m");
    expect(listDeferredChronoSleeps(owner)).toHaveLength(1);

    completeDeferredChronoSleepResume(interrupted!);
    expect(listDeferredChronoSleeps(owner)).toHaveLength(0);
  });

  test("deferred waits wake on task completion with exit/output evidence", async () => {
    const owner = makeConversation("wait-completed");
    waitCall(owner);
    setBackgroundTaskActive(owner, "bash:build", true, { title: "build", startedAt: 1 });
    let replays = 0;
    configureChronoService(null, () => { replays++; });
    await startChronoService();
    deferChronoSleep({
      conversationId: owner, toolCallId: "wait-call", startedAt: Date.now(), durationMs: 600_000,
      wait: { taskId: "bash:build", maxWait: "10m", ownerConversationId: owner },
    });
    expect(getConversationTasks(owner)).toContainEqual(expect.objectContaining({
      id: "chrono:wait:wait-call", chronoMode: "wait", dueAt: expect.any(Number),
    }));
    recordBackgroundTaskCompletion(owner, {
      taskId: "bash:build", toolName: "bash", title: "build", startedAt: 1, endedAt: Date.now(),
      exitCode: 7, signal: null, outputPath: "/tmp/build.log",
    });
    setBackgroundTaskActive(owner, "bash:build", false);
    await waitUntil(() => replays === 1);
    expect(JSON.parse(waitResult(owner).content)).toMatchObject({
      task_id: "bash:build", status: "completed", exit_code: 7, output_path: "/tmp/build.log",
    });
    expect(waitResult(owner).is_error).toBe(false);
    expect(listDeferredChronoSleeps(owner)).toHaveLength(0);
  });

  test("a deferred wait times out without stopping its target", async () => {
    const owner = makeConversation("wait-deadline");
    waitCall(owner);
    setBackgroundTaskActive(owner, "bash:build", true, { title: "build", startedAt: 1 });
    let replays = 0;
    configureChronoService(null, () => { replays++; });
    await startChronoService();
    deferChronoSleep({
      conversationId: owner, toolCallId: "wait-call", startedAt: Date.now() - 600_000 + 20, durationMs: 600_000,
      wait: { taskId: "bash:build", maxWait: "10m" },
    });
    await waitUntil(() => replays === 1);
    expect(JSON.parse(waitResult(owner).content)).toEqual({
      task_id: "bash:build", status: "wait_limit_reached", max_wait: "10m",
    });
    expect(getConversationTasks(owner).map(task => task.id)).toEqual(["bash:build"]);
    setBackgroundTaskActive(owner, "bash:build", false);
    await Bun.sleep(10);
    expect(replays).toBe(1);
  });

  test("completion during suspension handoff waits for committed history and stream cleanup", async () => {
    const owner = makeConversation("wait-handoff");
    setBackgroundTaskActive(owner, "bash:build", true, { title: "build", startedAt: 1 });
    setActiveJob(owner, new AbortController(), Date.now());
    let replays = 0;
    configureChronoService(null, () => { replays++; });
    await startChronoService();
    deferChronoSleep({
      conversationId: owner, toolCallId: "wait-call", startedAt: Date.now(), durationMs: 600_000,
      wait: { taskId: "bash:build", maxWait: "10m" },
    });
    setBackgroundTaskActive(owner, "bash:build", false);
    await waitUntil(() => listDeferredChronoSleeps(owner)[0]?.retryAt !== undefined);
    expect(replays).toBe(0);
    expect(get(owner)!.messages).toHaveLength(0);
    waitCall(owner);
    clearActiveJob(owner);
    await waitUntil(() => replays === 1);
    expect(JSON.parse(waitResult(owner).content).status).toBe("completed");
  });

  test("deferred wait subscriptions are re-established on service restart", async () => {
    const owner = makeConversation("wait-restart");
    waitCall(owner);
    setBackgroundTaskActive(owner, "bash:build", true, { title: "build", startedAt: 1 });
    let replays = 0;
    configureChronoService(null, () => { replays++; });
    await startChronoService();
    deferChronoSleep({
      conversationId: owner, toolCallId: "wait-call", startedAt: Date.now(), durationMs: 600_000,
      wait: { taskId: "bash:build", maxWait: "10m" },
    });
    stopChronoService();
    await startChronoService();
    expect(listDeferredChronoSleeps(owner)[0].wait?.taskId).toBe("bash:build");
    setBackgroundTaskActive(owner, "bash:build", false);
    await waitUntil(() => replays === 1);
    expect(JSON.parse(waitResult(owner).content).status).toBe("completed");
  });

  test("completion evidence survives a restart before the suspended turn can replay", async () => {
    const owner = makeConversation("wait-completion-recovery");
    waitCall(owner);
    setBackgroundTaskActive(owner, "bash:build", true, { title: "build", startedAt: 1 });
    setActiveJob(owner, new AbortController(), Date.now());
    let replays = 0;
    configureChronoService(null, () => { replays++; });
    await startChronoService();
    deferChronoSleep({
      conversationId: owner, toolCallId: "wait-call", startedAt: Date.now(), durationMs: 600_000,
      wait: { taskId: "bash:build", maxWait: "10m" },
    });
    recordBackgroundTaskCompletion(owner, {
      taskId: "bash:build", toolName: "bash", title: "build", startedAt: 1, endedAt: Date.now(),
      exitCode: 9, signal: null, outputPath: "/tmp/recovered-build.log",
    });
    setBackgroundTaskActive(owner, "bash:build", false);
    await waitUntil(() => listDeferredChronoSleeps(owner)[0]?.retryAt !== undefined);
    expect(replays).toBe(0);
    stopChronoService();
    clearActiveJob(owner);
    resetConversationActivityForTest(); // Neither active task nor completion cache survived.
    await startChronoService();
    await waitUntil(() => replays === 1);
    expect(JSON.parse(waitResult(owner).content)).toMatchObject({
      status: "completed", exit_code: 9, output_path: "/tmp/recovered-build.log",
    });
    expect(waitResult(owner).is_error).toBe(false);
  });

  test("a task that finished within max_wait is no timeout when the daemon comes back after it", async () => {
    const owner = makeConversation("wait-finished-while-down");
    const startedAt = Date.now() - 660_000;
    waitCall(owner);
    setBackgroundTaskActive(owner, "bash:build", true, { title: "build", startedAt });
    let replays = 0;
    configureChronoService(null, () => { replays++; });
    deferChronoSleep({
      conversationId: owner, toolCallId: "wait-call", startedAt, durationMs: 600_000,
      wait: { taskId: "bash:build", maxWait: "10m" },
    });
    resetConversationActivityForTest();
    // Boot recovers the finished task before it starts Chrono.
    recordBackgroundTaskCompletion(owner, {
      taskId: "bash:build", toolName: "bash", title: "build", startedAt, endedAt: startedAt + 480_000,
      exitCode: 7, signal: null, outputPath: "/tmp/build.log",
    });
    await startChronoService({ deferWaitSubscriptions: true });
    await waitUntil(() => replays === 1);
    expect(JSON.parse(waitResult(owner).content)).toMatchObject({ status: "completed", exit_code: 7, output_path: "/tmp/build.log" });
  });

  test("a completion after the safety deadline cannot overwrite a wait timeout", async () => {
    const owner = makeConversation("wait-late-completion");
    waitCall(owner);
    setBackgroundTaskActive(owner, "bash:build", true, { title: "build", startedAt: 1 });
    let replays = 0;
    configureChronoService(null, () => { replays++; });
    await startChronoService();
    deferChronoSleep({
      conversationId: owner, toolCallId: "wait-call", startedAt: Date.now() - 600_001, durationMs: 600_000,
      wait: { taskId: "bash:build", maxWait: "10m" },
    });
    setBackgroundTaskActive(owner, "bash:build", false);
    await waitUntil(() => replays === 1);
    expect(JSON.parse(waitResult(owner).content).status).toBe("wait_limit_reached");
  });

  test("a target lost across restart closes the pending wait with an error", async () => {
    const owner = makeConversation("wait-lost");
    waitCall(owner);
    setBackgroundTaskActive(owner, "bash:build", true, { title: "build", startedAt: 1 });
    let replays = 0;
    configureChronoService(null, () => { replays++; });
    await startChronoService();
    deferChronoSleep({
      conversationId: owner, toolCallId: "wait-call", startedAt: Date.now(), durationMs: 600_000,
      wait: { taskId: "bash:build", maxWait: "10m" },
    });
    stopChronoService();
    resetConversationActivityForTest();
    await startChronoService();
    await waitUntil(() => replays === 1);
    expect(waitResult(owner).is_error).toBe(true);
    expect(waitResult(owner).content).toContain("Task not found");
  });

  test("a suspended sleep ends when its own background task finishes, never another conversation's", async () => {
    const owner = makeConversation("sleep-task-wake");
    const other = makeConversation("sleep-task-other");
    sleepCall(owner);
    setBackgroundTaskActive(owner, "exec:7", true, { title: "pmtool replay batch", startedAt: 1 });
    setBackgroundTaskActive(other, "bash:other", true, { title: "other", startedAt: 1 });
    let replays = 0;
    configureChronoService(null, () => { replays++; });
    await startChronoService();
    deferChronoSleep({ conversationId: owner, toolCallId: "sleep-call", startedAt: Date.now() - 61_000, durationMs: 600_000 });
    setBackgroundTaskActive(other, "bash:other", false);
    await Bun.sleep(30);
    expect(replays).toBe(0);
    expect(listDeferredChronoSleeps(owner)[0].taskWake).toBeUndefined();

    recordBackgroundTaskCompletion(owner, {
      taskId: "exec:7", toolName: "exec_command", title: "pmtool replay batch", startedAt: 1, endedAt: Date.now(), exitCode: 0, signal: null,
    });
    setBackgroundTaskActive(owner, "exec:7", false);
    await waitUntil(() => replays === 1);
    expect(waitResult(owner)).toEqual({
      type: "tool_result", tool_use_id: "sleep-call", is_error: false,
      content: expect.stringMatching(/^Sleep ended after 1m [0-9]+s because background task exec:7 finished \(exit code 0\): pmtool replay batch \(requested 10m\)\.$/),
    } as never);
    expect(listDeferredChronoSleeps(owner)).toHaveLength(0);
  });

  test("boot wakes a sleep for its own exec task completed during downtime", async () => {
    const owner = makeConversation("sleep-finished-while-down");
    const startedAt = Date.now() - 120_000;
    sleepCall(owner);
    deferChronoSleep({ conversationId: owner, toolCallId: "sleep-call", startedAt, durationMs: 600_000 });
    resetConversationActivityForTest();
    // Recovery restores finished tasks before starting Chrono. Poll-only exec
    // sessions will never send a separate message to wake this turn.
    const task = { taskId: "exec:7", toolName: "exec_command", title: "build", startedAt: startedAt - 2000,
      endedAt: startedAt + 60_000, exitCode: 7, signal: null };
    recordBackgroundTaskCompletion(owner, { ...task, taskId: "exec:old", endedAt: startedAt - 1000 });
    recordBackgroundTaskCompletion("another", { ...task, taskId: "exec:other", endedAt: startedAt + 1000 });
    recordBackgroundTaskCompletion(owner, task);
    let replays = 0;
    configureChronoService(null, () => { replays++; });
    await startChronoService({ deferWaitSubscriptions: true });
    expect(listDeferredChronoSleeps(owner)[0]?.taskWake?.id).toBe("exec:7");
    await waitUntil(() => replays === 1);
    expect(waitResult(owner).content).toContain("Sleep ended after 1m because background task exec:7 finished (exit code 7)");
  });

  test.each(["sleep", "wait", "late scan"] as const)("a recovered exec completion wakes Chrono (%s)", async mode => {
    const { BackgroundTaskRecovery } = await import("./background-task-recovery");
    const { backgroundTaskRecordPath, writeBackgroundTaskRecord } = await import("./background-task-state");
    const owner = makeConversation("long-downtime");
    const late = mode === "late scan";
    const startedAt = Date.now() - (late ? 120_000 : 7_200_000);
    const endedAt = startedAt + 60_000;
    const taskId = "exec:build";
    const directory = join(dataDir(), owner);
    const toolCallId = "during-downtime";
    if (mode !== "wait") sleepCall(owner, toolCallId);
    else waitCall(owner, toolCallId, taskId);
    deferChronoSleep({
      conversationId: owner, toolCallId, startedAt, durationMs: 600_000,
      ...(mode === "wait" && { wait: { taskId, maxWait: "10m", ownerConversationId: owner } }),
    });
    resetConversationActivityForTest();
    const write = () => writeBackgroundTaskRecord(backgroundTaskRecordPath(taskId, directory), {
      version: 1, state: "completed", taskId, ownerConversationId: owner, toolName: "exec_command",
      title: "build", startedAt: startedAt - 2000, backgroundedAt: startedAt - 1000,
      originDaemonPid: process.pid + 1, runnerPid: 0, pid: 0, outputPath: join(directory, "output"), cwd: directory,
      completion: { endedAt, exitCode: 7, signal: null, byteTruncated: false },
    });
    const recovery = new BackgroundTaskRecovery({ onConversationChanged() {}, onComplete() {} }, { directory });
    let replays = 0;
    configureChronoService(null, () => { replays++; });
    try {
      if (!late) write();
      recovery.start();
      await startChronoService({ deferWaitSubscriptions: true });
      // A runner can publish its result after the first scan missed its record.
      if (late) write();
      recovery.enableCompletionDelivery();
      if (late) expect(listDeferredChronoSleeps(owner)[0]?.taskWake?.id).toBe(taskId);
      resumeDeferredChronoWaits();
      await waitUntil(() => replays > 0);
      expect(replays).toBe(1);
      const result = waitResult(owner);
      if (mode === "wait") expect(JSON.parse(result.content)).toMatchObject({ status: "completed", ended_at: endedAt, exit_code: 7 });
      else expect(result.content).toContain("Sleep ended after 1m because background task exec:build finished (exit code 7)");
    } finally {
      recovery.stop();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("a background-task wake survives a restart before the suspended turn can replay", async () => {
    const owner = makeConversation("sleep-task-wake-restart");
    sleepCall(owner);
    setBackgroundTaskActive(owner, "bash:build", true, { title: "build", startedAt: 1 });
    setActiveJob(owner, new AbortController(), Date.now());
    let replays = 0;
    configureChronoService(null, () => { replays++; });
    await startChronoService();
    deferChronoSleep({ conversationId: owner, toolCallId: "sleep-call", startedAt: Date.now(), durationMs: 600_000 });
    setBackgroundTaskActive(owner, "bash:build", false);
    await waitUntil(() => listDeferredChronoSleeps(owner)[0]?.retryAt !== undefined);
    expect(replays).toBe(0);
    stopChronoService();
    clearActiveJob(owner);
    resetConversationActivityForTest();
    await startChronoService();
    await waitUntil(() => replays === 1);
    expect(waitResult(owner).content).toContain("because background task bash:build finished: build");
  });

  test("a suspended wait on a systemd unit resumes when the unit stops", async () => {
    const owner = makeConversation("unit-wait");
    waitCall(owner);
    const fake = useFakeSystemd(RUNNING_UNIT);
    let replays = 0;
    configureChronoService(null, () => { replays++; });
    await startChronoService();
    deferChronoSleep({
      conversationId: owner, toolCallId: "wait-call", startedAt: Date.now(), durationMs: 600_000,
      wait: { taskId: "unit:job", maxWait: "10m" },
    });
    expect(getConversationTasks(owner)).toContainEqual(expect.objectContaining({ title: "Waiting up to 10m for unit:job" }));
    await Bun.sleep(20);
    expect(replays).toBe(0);
    Object.assign(fake.props, { ActiveState: "failed", Result: "exit-code", ExecMainCode: "1", ExecMainStatus: "1" });
    await waitUntil(() => replays === 1);
    expect(JSON.parse(waitResult(owner).content)).toMatchObject({
      task_id: "unit:job", status: "completed", active_state: "failed", result: "exit-code", exit_code: 1,
    });
    expect(waitResult(owner).is_error).toBe(false);
  });

  test("a suspended unit wait survives a restart, even when the unit was collected meanwhile", async () => {
    const owner = makeConversation("unit-wait-restart");
    waitCall(owner);
    const fake = useFakeSystemd(RUNNING_UNIT);
    let replays = 0;
    configureChronoService(null, () => { replays++; });
    await startChronoService();
    deferChronoSleep({
      conversationId: owner, toolCallId: "wait-call", startedAt: Date.now(), durationMs: 600_000,
      wait: { taskId: "unit:job", maxWait: "10m" },
    });
    await Bun.sleep(20);
    stopChronoService();
    // While the daemon was down the unit finished and `--collect` unloaded it.
    fake.props = { ...COLLECTED_UNIT };
    fake.journal = [
      { USER_UNIT: "job.service", USER_INVOCATION_ID: "inv1", MESSAGE_ID: "39f53479d3a045ac8e11786248231fbf", __REALTIME_TIMESTAMP: String(Date.now() * 1000) },
    ];
    await Bun.sleep(20);
    expect(replays).toBe(0);
    await startChronoService();
    expect(listDeferredChronoSleeps(owner)[0].wait?.taskId).toBe("unit:job");
    await waitUntil(() => replays === 1);
    expect(JSON.parse(waitResult(owner).content)).toMatchObject({
      task_id: "unit:job", status: "completed", active_state: "unloaded", result: "success", exit_code: 0,
    });
  });

  test("boot defers wait subscriptions until recovered subagents are in the catalog", async () => {
    const owner = makeConversation("wait-subagent-recovery");
    waitCall(owner);
    await startChronoService();
    setSubagentActive(owner, "child:recovering", true, { title: "child", startedAt: 1 });
    deferChronoSleep({
      conversationId: owner, toolCallId: "wait-call", startedAt: Date.now(), durationMs: 600_000,
      wait: { taskId: "child:recovering", maxWait: "10m" },
    });
    stopChronoService();
    resetConversationActivityForTest();
    let replays = 0;
    configureChronoService(null, () => { replays++; });
    await startChronoService({ deferWaitSubscriptions: true });
    await Bun.sleep(10);
    expect(listDeferredChronoSleeps(owner)[0].wait?.output).toBeUndefined();
    setSubagentActive(owner, "child:recovering", true, { title: "child", startedAt: 1 });
    resumeDeferredChronoWaits();
    setSubagentActive(owner, "child:recovering", false);
    await waitUntil(() => replays === 1);
    expect(JSON.parse(waitResult(owner).content)).toMatchObject({ task_id: "child:recovering", status: "completed" });
    expect(waitResult(owner).is_error).toBe(false);
  });

  test.each(["user_message", "user_stop"] as const)("a %s closes a durable wait without stopping the target or double replaying", async (reason) => {
    const owner = makeConversation(`wait-${reason}`);
    waitCall(owner);
    setBackgroundTaskActive(owner, "bash:build", true, { title: "build", startedAt: 1 });
    let replays = 0;
    configureChronoService(null, () => { replays++; });
    await startChronoService();
    const deferred = deferChronoSleep({
      conversationId: owner, toolCallId: "wait-call", startedAt: Date.now(), durationMs: 600_000,
      wait: { taskId: "bash:build", maxWait: "10m" },
    }).sleep!;
    if (reason === "user_message") {
      const interrupted = interruptDeferredChronoSleep(owner)!;
      expect(interrupted.id).toBe(deferred.id);
      completeDeferredChronoSleepResume(interrupted);
    } else cancelDeferredChronoSleep(owner);
    expect(JSON.parse(waitResult(owner).content)).toMatchObject({
      reason, status: reason === "user_stop" ? "wait_cancelled" : "wait_interrupted",
    });
    expect(getConversationTasks(owner).map(task => task.id)).toEqual(["bash:build"]);
    setBackgroundTaskActive(owner, "bash:build", false);
    await Bun.sleep(10);
    expect(replays).toBe(0);
    expect(listDeferredChronoSleeps(owner)).toHaveLength(0);
  });

  test.each(["sleep", "wait"] as const)("three simultaneous %s calls can share a provider id across restart and Stop", async mode => {
    const owners = ["first", "second", "third"].map(makeConversation);
    const toolCallId = "call_0";
    const base = `chrono:${mode}:${toolCallId}`;
    await startChronoService({ deferWaitSubscriptions: true });
    const sleeps = owners.map(conversationId => {
      (mode === "wait" ? waitCall : sleepCall)(conversationId, toolCallId);
      return deferChronoSleep({
        conversationId, toolCallId, startedAt: Date.now(), durationMs: 600_000,
        ...(mode === "wait" ? { wait: { taskId: "bash:build", maxWait: "10m" } } : {}),
      }).sleep!;
    });
    await chronoSaved();
    stopChronoService();
    resetConversationActivityForTest();
    await startChronoService({ deferWaitSubscriptions: true });
    expect(listDeferredChronoSleeps().map(item => item.conversationId).sort()).toEqual([...owners].sort());
    expect(sleeps[0].id).toBe(base);
    expect(new Set(sleeps.map(item => item.id)).size).toBe(3);
    for (const { id, conversationId } of sleeps) {
      const task = getConversationTasks(conversationId)[0];
      expect(id.startsWith(base)).toBe(true);
      expect(task.id).toBe(id);
      expect(task.chronoToolCallId).toBe(id === base ? undefined : toolCallId);
      expect(getWaitableConversationTask(id, conversationId)).toMatchObject({ ...task, ownerConversationId: conversationId });
      expect(() => getWaitableConversationTask(id, "foreign")).toThrow("own tasks");
    }
    const stopped = waitForConversationTask(sleeps[1].id, undefined, owners[1]);
    expect(cancelDeferredChronoSleep(owners[1])).toBe(true);
    expect((await stopped).ownerConversationId).toBe(owners[1]);
    expect(waitResult(owners[1]).content).toContain(mode === "wait" ? "wait_cancelled" : "Sleep cancelled");
    expect(getConversationTasks(owners[1])).toEqual([]);
    for (const { id, conversationId } of [sleeps[2], sleeps[0]]) {
      expect(getWaitableConversationTask(id).status).toBe("running");
      const interrupted = interruptDeferredChronoSleep(conversationId)!;
      expect(interrupted.id).toBe(id);
      expect(waitResult(conversationId)).toMatchObject({ tool_use_id: toolCallId });
      completeDeferredChronoSleepResume(interrupted);
    }
    expect(listDeferredChronoSleeps()).toEqual([]);
  });

  test.each(["sleep", "wait"] as const)("a repeated provider id in the same chat still gets its own %s result", async mode => {
    const conversationId = makeConversation("repeat-id");
    const toolCallId = "call_0";
    await startChronoService({ deferWaitSubscriptions: true });
    sleepCall(conversationId, toolCallId);
    const first = deferChronoSleep({ conversationId, toolCallId, startedAt: Date.now(), durationMs: 600_000 }).sleep!;
    const initial = interruptDeferredChronoSleep(conversationId)!;
    expect(initial.id).toBe(first.id);
    completeDeferredChronoSleepResume(initial);

    const second = deferChronoSleep({
      conversationId, toolCallId, startedAt: Date.now(), durationMs: 600_000,
      ...(mode === "wait" ? { wait: { taskId: "bash:build", maxWait: "10m" } } : {}),
    }).sleep!;
    (mode === "sleep" ? sleepCall : waitCall)(conversationId, toolCallId);
    await chronoSaved();
    stopChronoService();
    await startChronoService({ deferWaitSubscriptions: true });
    const replay = interruptDeferredChronoSleep(conversationId, Date.now(), "replay")!;
    expect(replay.id).toBe(second.id);
    expect(get(conversationId)!.messages.map(item => item.role)).toEqual(["assistant", "user", "assistant", "user"]);
    expect(waitResult(conversationId).content).toContain(mode === "wait" ? "user_replay" : "requested a replay");
    // A retry after refused admission sees the result attached on the first attempt.
    const retry = interruptDeferredChronoSleep(conversationId)!;
    expect(retry.id).toBe(second.id);
    expect(get(conversationId)!.messages).toHaveLength(4);
    completeDeferredChronoSleepResume(replay);
    expect(listDeferredChronoSleeps(conversationId)).toEqual([retry]);
    completeDeferredChronoSleepResume(retry);
    expect(listDeferredChronoSleeps(conversationId)).toEqual([]);
  });

  test.each(["uncommitted", "called", "answered", "legacy"])("a lone restored sleep with a reused provider id (%s)", async mode => {
    const conversationId = makeConversation("reused-orphan"), toolCallId = "call_0";
    const replays: string[] = [];
    configureChronoService(null, sleep => { replays.push(sleep.id); });
    await startChronoService();
    const input = { conversationId, toolCallId, startedAt: Date.now(), durationMs: 600_000 };
    sleepCall(conversationId, toolCallId);
    deferChronoSleep(input);
    completeDeferredChronoSleepResume(interruptDeferredChronoSleep(conversationId)!);
    appendMessages(conversationId, [createStoredUserMessage("Next round", "gpt-5.6-sol", Date.now())]);

    // The reservation reached disk first. The transcript may still lack the
    // second call, or it may already include that call and its wake result.
    const next = (await savedSleep(deferChronoSleep(input))).sleep!;
    const file = chronoInternalsForTest.statePath();
    const reserved = JSON.parse(readFileSync(file, "utf8"));
    if (mode !== "uncommitted") sleepCall(conversationId, toolCallId);
    if (mode === "answered" || mode === "legacy") interruptDeferredChronoSleep(conversationId);
    stopChronoService();
    await chronoSaved();
    if (mode === "legacy") delete reserved.sleeps[0].firstResultSequence;
    writeFileSync(file, JSON.stringify(reserved));
    resetConversationActivityForTest();
    conversations.flushAll();
    await conversations.saved(conversationId);
    conversations.conversationCacheInternalsForTest.evictClean();
    await startChronoService();
    await chronoInternalsForTest.processPendingAndDue(next.dueAt);
    await waitUntil(() => !listDeferredChronoSleeps(conversationId).length);
    expect(replays).toEqual(mode === "uncommitted" ? [] : [next.id]);
    expect((await conversations.getAsync(conversationId))!.messages).toHaveLength(mode === "uncommitted" ? 3 : 5);
  });

  for (const repeatedId of [false, true]) {
    test.each(["old due", "new due", "early", "stop", "orphan"] as const)(
      `a replay that suspends again (repeated id: ${repeatedId}) keeps only the committed wake on restart: %s`,
      async action => {
        const conversationId = makeConversation("suspend-again");
        const replays: string[] = [];
        configureChronoService(null, sleep => { replays.push(sleep.id); });
        await startChronoService({ deferWaitSubscriptions: true });
        const now = Date.now();
        const first = deferChronoSleep({ conversationId, toolCallId: "call_0", startedAt: now, durationMs: 900_000 }).sleep!;
        sleepCall(conversationId, first.toolCallId);
        expect(interruptDeferredChronoSleep(conversationId, now)?.id).toBe(first.id);
        // A replay writes the next suspension before saving its tool_use and retiring the prior replay.
        const next = deferChronoSleep({
          conversationId, toolCallId: repeatedId ? first.toolCallId : "call_1", startedAt: now, durationMs: 600_000,
          wait: { taskId: "bash:build", maxWait: "10m" },
        }).sleep!;
        if (action !== "orphan") waitCall(conversationId, next.toolCallId);
        await chronoSaved();
        stopChronoService();
        resetConversationActivityForTest();
        await startChronoService({ deferWaitSubscriptions: true });
        if (action === "early") {
          const receipt = interruptDeferredChronoSleep(conversationId)!;
          expect(receipt.id).toBe(next.id);
          completeDeferredChronoSleepResume(receipt);
        } else if (action === "stop") {
          expect(cancelDeferredChronoSleep(conversationId)).toBe(true);
        } else {
          await chronoInternalsForTest.processPendingAndDue(action === "new due" ? next.dueAt : now + 60_000);
          if (action === "new due") await waitUntil(() => replays.includes(next.id));
        }
        if (action === "old due") {
          expect(replays).toEqual([]);
          expect(listDeferredChronoSleeps(conversationId)).toEqual([next]);
          expect(get(conversationId)!.messages).toHaveLength(3);
          expect(getConversationTasks(conversationId).map(item => item.id)).toEqual([next.id]);
          return;
        }
        if (action === "orphan") {
          expect(replays).toEqual([first.id]);
          expect(get(conversationId)!.messages).toHaveLength(2);
        } else {
          expect(replays).toEqual(action === "new due" ? [next.id] : []);
          expect(get(conversationId)!.messages).toHaveLength(4);
          expect(waitResult(conversationId)).toMatchObject({ tool_use_id: next.toolCallId });
          if (action === "stop") expect(waitResult(conversationId).content).toContain("wait_cancelled");
        }
        expect(listDeferredChronoSleeps(conversationId)).toEqual([]);
        expect(getConversationTasks(conversationId)).toEqual([]);
      },
    );
  }

  test.each(["stop", "retry"])("a live %s during re-suspension cannot answer a new wait with the previous sleep", async action => {
    const conversationId = makeConversation("live-handoff");
    const toolCallId = "call_0", now = Date.now();
    await startChronoService({ deferWaitSubscriptions: true });
    const input = { conversationId, toolCallId, startedAt: now, durationMs: 600_000 };
    sleepCall(conversationId, toolCallId);
    deferChronoSleep(input);
    const first = interruptDeferredChronoSleep(conversationId, now)!;
    setActiveJob(conversationId, new AbortController(), now);
    try {
      // The new wait is committed just before the old turn's finalizer.
      const next = deferChronoSleep({ ...input, startedAt: now + 1, wait: { taskId: "bash:build", maxWait: "10m" } }).sleep!;
      waitCall(conversationId, toolCallId);
      if (action === "retry") {
        await chronoInternalsForTest.processPendingAndDue(now + 31_000);
        expect(get(conversationId)!.messages).toHaveLength(3);
        completeDeferredChronoSleepResume(first);
        expect(listDeferredChronoSleeps(conversationId)).toEqual([next]);
      }
      expect(cancelDeferredChronoSleep(conversationId)).toBe(true);
      expect(get(conversationId)!.messages).toHaveLength(4);
      expect(waitResult(conversationId).content).toContain("wait_cancelled");
      expect(listDeferredChronoSleeps(conversationId)).toEqual([]);
    } finally {
      clearActiveJob(conversationId);
    }
  });

  test("a failed cold lookup leaves both sides retryable while another chat wakes", async () => {
    const conversationId = makeConversation("cold-handoff");
    const other = makeConversation("independent");
    const replays: string[] = [];
    configureChronoService(null, sleep => { replays.push(sleep.id); });
    await startChronoService();
    const startedAt = Date.now();
    const input = { conversationId, toolCallId: "call_0", startedAt, durationMs: 600_000 };
    sleepCall(conversationId, "call_0");
    const prior = deferChronoSleep(input).sleep!;
    expect(interruptDeferredChronoSleep(conversationId, startedAt)?.id).toBe(prior.id);
    const next = deferChronoSleep(input).sleep!;
    sleepCall(conversationId, "call_0");
    sleepCall(other, "independent");
    const peer = deferChronoSleep({ ...input, conversationId: other, toolCallId: "independent" }).sleep!;
    await chronoSaved();
    stopChronoService();
    resetConversationActivityForTest();
    conversations.flushAll();
    conversations.conversationCacheInternalsForTest.evictClean();
    await startChronoService();
    expect(conversations.getCached(conversationId)).toBeUndefined();
    const cold = spyOn(conversations, "needsAsyncLoad").mockImplementation(id => id === conversationId);
    const read = spyOn(conversations, "getAsync").mockRejectedValue(new Error("offline"));
    try {
      await chronoInternalsForTest.processPendingAndDue(next.dueAt);
      await waitUntil(() => read.mock.calls.length >= 2 && replays.includes(peer.id));
      expect(listDeferredChronoSleeps(conversationId).map(item => item.id).sort()).toEqual([prior.id, next.id].sort());
      expect(listDeferredChronoSleeps(conversationId).find(item => item.id === next.id)?.state).toBe("sleeping");
      expect(replays).toEqual([peer.id]);
    } finally {
      cold.mockRestore();
      read.mockRestore();
    }
    // Both retries are due together. Only the committed call owns the resume.
    await chronoInternalsForTest.processPendingAndDue(next.dueAt + 5_000);
    await waitUntil(() => !listDeferredChronoSleeps(conversationId).length);
    expect(replays).toEqual([peer.id, next.id]);
    expect(get(conversationId)!.messages.map(message => message.role)).toEqual(["assistant", "user", "assistant", "user"]);
  });

  test("an older replay finalizer cannot clear a sleep reusing its provider id", async () => {
    const first = makeConversation("finishing");
    const next = makeConversation("replacement");
    const toolCallId = "call_0";
    const resumed = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    configureChronoService(null, async sleep => {
      completeDeferredChronoSleepResume(sleep);
      resumed.resolve();
      await done.promise;
    });
    await startChronoService();
    sleepCall(first, toolCallId);
    const before = deferChronoSleep({ conversationId: first, toolCallId, startedAt: Date.now(), durationMs: 600_000 }).sleep!;
    await chronoInternalsForTest.processPendingAndDue(before.dueAt);
    await resumed.promise;
    // Simulate expiration of the in-memory completion while the callback is still finishing.
    resetConversationActivityForTest();
    sleepCall(next, toolCallId);
    const after = deferChronoSleep({ conversationId: next, toolCallId, startedAt: Date.now(), durationMs: 600_000 }).sleep!;
    done.resolve();
    await chronoSaved();
    expect(listDeferredChronoSleeps(next)).toEqual([after]);
    expect(after.id).not.toBe(before.id);
  });

  test("does not replay an early-woken sleep while its user turn is still active", async () => {
    const owner = makeConversation("deferred-sleep-active-user-turn");
    const toolCallId = "sleep-active-user-turn-call";
    expect(appendMessages(owner, [{
      role: "assistant",
      content: [{ type: "tool_use", id: toolCallId, name: "chrono", input: { action: "sleep", duration: "10m" } }],
      metadata: null,
    }])).toBe(true);
    let replays = 0;
    configureChronoService(null, () => { replays += 1; });
    await startChronoService();
    const deferred = deferChronoSleep({
      conversationId: owner,
      toolCallId,
      startedAt: Date.now() - 125_000,
      durationMs: 10 * 60_000,
    }).sleep!;
    const interrupted = interruptDeferredChronoSleep(owner)!;
    expect(interrupted).toMatchObject({
      id: deferred.id,
      state: "resuming",
      resumeReason: "user_message",
    });
    setActiveJob(owner, new AbortController(), Date.now());

    await chronoInternalsForTest.processPendingAndDue(Date.now() + 31_000);
    await Bun.sleep(0);

    expect(replays).toBe(0);
    expect(listDeferredChronoSleeps(owner)).toEqual([
      expect.objectContaining({
        id: deferred.id,
        state: "resuming",
        resumeReason: "user_message",
        retryAt: expect.any(Number),
      }),
    ]);
    clearActiveJob(owner);
    completeDeferredChronoSleepResume(interrupted);
    expect(listDeferredChronoSleeps(owner)).toHaveLength(0);
  });

  test("Stop closes a suspended sleep without an automatic replay", async () => {
    const owner = makeConversation("stopped-sleep");
    const toolCallId = "stopped-sleep-call";
    appendMessages(owner, [{
      role: "assistant",
      content: [{ type: "tool_use", id: toolCallId, name: "chrono", input: { action: "sleep", duration: "10m" } }],
      metadata: null,
    }]);
    let replays = 0;
    configureChronoService(null, () => { replays++; });
    await startChronoService();
    deferChronoSleep({ conversationId: owner, toolCallId, startedAt: Date.now(), durationMs: 600_000 });
    cancelDeferredChronoSleep(owner);
    cancelDeferredChronoSleep(owner);
    expect(replays).toBe(0);
    expect(listDeferredChronoSleeps(owner)).toEqual([]);
    expect(get(owner)!.messages.filter(message => Array.isArray(message.content) && message.content.some(
      block => block.type === "tool_result" && block.tool_use_id === toolCallId,
    ))).toHaveLength(1);
    const { stopChronoService } = await import("./chrono-service");
    stopChronoService();
    await startChronoService();
    expect(listDeferredChronoSleeps(owner)).toEqual([]);
    expect(replays).toBe(0);
  });

  test.each(["message", "replay"] as const)(
    "a %s arriving after a crash between wake intent and tool result owns the repaired wake", async by => {
      const conversationId = makeConversation("resume-before-result");
      const toolCallId = "interrupted-call";
      sleepCall(conversationId, toolCallId);
      let replays = 0;
      configureChronoService(null, () => { replays++; });
      await startChronoService();
      const now = Date.now();
      const sleep = deferChronoSleep({ conversationId, toolCallId, startedAt: now - 5_000, durationMs: 600_000 }).sleep!;
      const append = spyOn(conversations, "appendMessages").mockReturnValueOnce(false);
      try {
        expect(() => interruptDeferredChronoSleep(conversationId, now)).toThrow("Could not attach");
      } finally {
        append.mockRestore();
      }
      stopChronoService();
      await chronoSaved();
      await startChronoService();

      const receipt = interruptDeferredChronoSleep(conversationId, now + 1_000, by);
      expect(receipt?.id).toBe(sleep.id);
      expect(waitResult(conversationId).content).toContain("Sleep interrupted after 5s because the user sent a message");
      completeDeferredChronoSleepResume(receipt!);
      await chronoInternalsForTest.processPendingAndDue(now + 60_000);
      expect(replays).toBe(0);
      expect(get(conversationId)!.messages).toHaveLength(2);
      expect(listDeferredChronoSleeps(conversationId)).toEqual([]);
    },
  );

  test("a crash after recording Stop repairs the sleep result without replaying", async () => {
    const owner = makeConversation("stopped-sleep-recovery");
    appendMessages(owner, [{
      role: "assistant",
      content: [{ type: "tool_use", id: "cancel-recovery", name: "chrono", input: { action: "sleep", duration: "10m" } }],
      metadata: null,
    }]);
    let replays = 0;
    configureChronoService(null, () => { replays++; });
    await startChronoService();
    deferChronoSleep({ conversationId: owner, toolCallId: "cancel-recovery", startedAt: Date.now(), durationMs: 600_000 });
    const { stopChronoService } = await import("./chrono-service");
    stopChronoService();
    await chronoSaved();
    const path = chronoInternalsForTest.statePath();
    const persisted = JSON.parse(readFileSync(path, "utf8"));
    persisted.sleeps[0].state = "resuming";
    persisted.sleeps[0].resumeReason = "user_stop";
    persisted.sleeps[0].resumedAt = Date.now();
    writeFileSync(path, JSON.stringify(persisted));
    await startChronoService();
    await waitUntil(() => listDeferredChronoSleeps(owner).length === 0);
    expect(replays).toBe(0);
    const result = get(owner)!.messages.at(-1)!;
    expect(JSON.stringify(result.content)).toContain("user stopped the goal");
  });

  test("offline boot keeps overdue commands cancellable and durable without blocking a message wake", async () => {
    const owner = makeConversation("boot-network");
    const now = Date.now() - 4 * 60 * 60_000;
    const createOverdue = (command: string) => createChronoSchedule({
      ownerConversationId: owner, afterSeconds: 1, command, hardWake: { when: "failure" },
    }, now).schedule!;
    const kept = createOverdue("catch-up");
    const cancelled = createOverdue("cancel-me");
    createChronoSchedule({ ownerConversationId: owner, afterSeconds: 1, message: "wake immediately" }, now);
    await chronoSaved();
    const run = spyOn(bash, "executeBashBackgroundable").mockResolvedValue({ output: "", isError: false });
    const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>();
    try {
      await startChronoService({ waitForBootNetwork: () => first.promise });
      await waitUntil(() => getQueuedMessages(owner).length === 1);
      expect(getQueuedMessages(owner)[0].text).toContain("wake immediately");
      expect(run).not.toHaveBeenCalled();
      expect(cancelChronoSchedule(cancelled.id, owner).cancelled).toBeDefined();
      stopChronoService();
      await chronoSaved();
      const saved = JSON.parse(readFileSync(chronoInternalsForTest.statePath(), "utf8"));
      expect(saved.pending).toMatchObject([{ scheduleId: kept.id }]);

      await startChronoService({ waitForBootNetwork: () => second.promise });
      first.resolve(); // the previous boot cannot release this one
      await chronoSaved();
      createChronoSchedule({ ownerConversationId: owner, afterSeconds: 0.01, command: "new-local-task" });
      await waitUntil(() => run.mock.calls.length > 0);
      expect(run.mock.calls[0][0].command).toContain("new-local-task");
      expect(run).toHaveBeenCalledTimes(1);
      expect(listChronoSchedules(owner).find(s => s.id === kept.id)?.status).toBe("pending");
      second.resolve();
      await waitUntil(() => listChronoSchedules(owner).length === 0);
      expect(run).toHaveBeenCalledTimes(2);
      expect(run.mock.calls[1][0].command).toContain(kept.id);
      expect(getQueuedMessages(owner)).toHaveLength(1);
    } finally {
      first.resolve();
      second.resolve();
      run.mockRestore();
    }
  });

  test("a failing command soft-wake escalates to a model hard-wake", async () => {
    const owner = makeConversation("softwake");
    await startChronoService();
    const result = createChronoSchedule({
      ownerConversationId: owner,
      afterSeconds: 0.02,
      title: "Health probe",
      command: process.platform === "win32" ? "[Console]::WriteLine('unhealthy'); exit 7" : "printf 'unhealthy\\n'; exit 7",
      hardWake: { when: "failure", message: "Investigate health." },
    });
    expect(result.schedule?.target.kind).toBe("command");
    await waitUntil(() => getQueuedMessages(owner).length === 1);
    const wake = getQueuedMessages(owner)[0];
    expect(wake.timing).toBe("next-turn");
    expect(wake.automation).toEqual({ kind: "chrono_hard_wake", sourceId: result.schedule?.id });
    expect(wake.text).toContain("[chrono hard wake:");
    expect(wake.text).toContain("Investigate health.");
    expect(wake.text).toContain("unhealthy");
  });

  test.each(["commit", "cancel", "refusal"] as const)("hard wake waits for the saved command result before queueing (%s)", async mode => {
    const owner = makeConversation("slow-command-receipt");
    const file = chronoInternalsForTest.statePath();
    const command = Promise.withResolvers<ToolResult>();
    const run = spyOn(bash, "executeBashBackgroundable").mockReturnValue(command.promise);
    const blocked = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const rename = fs.rename;
    await startChronoService();
    const schedule = createChronoSchedule({
      ownerConversationId: owner, afterSeconds: 60, command: "fake-probe", hardWake: { when: "always" },
    }).schedule!;
    await chronoInternalsForTest.processPendingAndDue(schedule.nextAt);
    const stall = spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (to === file) {
        started.resolve();
        await blocked.promise;
        if (mode === "refusal") throw new Error("state file unavailable");
      }
      return rename(from, to);
    });
    try {
      command.resolve({ output: "already ran", isError: false });
      await started.promise;
      await conversations.queuedChangesStored();
      expect(JSON.parse(readFileSync(file, "utf8")).pending[0].commandResult).toBeUndefined();
      expect(getQueuedMessages(owner)).toEqual([]);
      if (mode === "cancel") expect(cancelChronoSchedule(schedule.id, owner).cancelled).toBeDefined();
      stall.mockRestore();
      blocked.resolve();
      if (mode === "refusal") {
        await waitUntil(() => !!JSON.parse(readFileSync(file, "utf8")).pending[0]?.retryAt);
        expect(getQueuedMessages(owner)).toEqual([]);
        await chronoInternalsForTest.processPendingAndDue(schedule.nextAt + 10_000);
      }
      await chronoSaved();
      await waitUntil(() => !listChronoSchedules(owner).length);
      expect(getQueuedMessages(owner)).toHaveLength(mode === "cancel" ? 0 : 1);
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      blocked.resolve();
      stall.mockRestore();
      run.mockRestore();
      await chronoSaved();
    }
  });

  test.each(["queued", "delivered", "read failure", "cancel", "other source", "other kind", "other chat"] as const)(
    "a restored command checks exact hard wake evidence before running (%s)", async mode => {
      const owner = makeConversation("recover-command");
      const run = spyOn(bash, "executeBashBackgroundable").mockResolvedValue({ output: "ran", isError: false });
      const scheduleId = "chrono:synthetic";
      const dueAt = Date.now() - 1_000;
      const occurrence = {
        id: `${scheduleId}:${dueAt}`, scheduleId, ownerConversationId: owner, dueAt, title: "synthetic",
        target: {
          kind: "command", command: "fake-probe", timeoutMs: 5_000,
          hardWake: { conversationId: owner, when: "always", message: "notify", includeOutput: false },
        },
      };
      const queueEntryId = `${occurrence.id}:hard-wake`;
      const automation = {
        kind: mode === "other kind" ? "chrono_wake" as const : "chrono_hard_wake" as const,
        sourceId: mode === "other source" ? "other" : scheduleId,
      };
      if (mode === "queued") {
        await conversations.pushQueuedMessage(owner, "wake", "next-turn", undefined, null, undefined, queueEntryId, Date.now(), automation);
      } else {
        appendMessages(mode === "other chat" ? makeConversation("peer") : owner, [
          createStoredUserMessage("wake", "gpt-5.6-sol", Date.now(), undefined, { queueEntryId, automation }),
        ]);
      }
      mkdirSync(dataDir(), { recursive: true });
      writeFileSync(chronoInternalsForTest.statePath(), JSON.stringify({ version: 1, schedules: [], pending: [occurrence] }));
      const read = spyOn(conversations, "askOffThread");
      const response = Promise.withResolvers<boolean>();
      if (mode === "cancel") read.mockReturnValueOnce(response.promise);
      if (mode === "read failure") read.mockRejectedValueOnce(new Error("offline"));
      try {
        await startChronoService();
        if (mode === "cancel") {
          await waitUntil(() => read.mock.calls.length > 0);
          expect(cancelChronoSchedule(scheduleId, owner).cancelled).toBeDefined();
          response.resolve(false);
          await new Promise<void>(resolve => setImmediate(resolve));
        }
        if (mode === "read failure") {
          await waitUntil(() => read.mock.calls.length > 0 || run.mock.calls.length > 0);
          expect(run).not.toHaveBeenCalled();
          expect(listChronoSchedules(owner)).toHaveLength(1);
          await chronoInternalsForTest.processPendingAndDue(Date.now() + 6_000);
        }
        await waitUntil(() => !listChronoSchedules(owner).length);
        expect(run).toHaveBeenCalledTimes(mode.startsWith("other") ? 1 : 0);
        if (!mode.startsWith("other")) expect(getQueuedMessages(owner)).toHaveLength(mode === "queued" ? 1 : 0);
      } finally {
        response.resolve(false);
        read.mockRestore();
        run.mockRestore();
      }
    },
  );

  test("runs an owned command soft-wake in its conversation workspace", async () => {
    const owner = makeConversation("softwake-cwd");
    const artifact = join(conversationWorkspaceDir(owner), "chrono-cwd.txt");
    await startChronoService();
    createChronoSchedule({
      ownerConversationId: owner,
      afterSeconds: 0.02,
      title: "Record cwd",
      command: "pwd > chrono-cwd.txt",
    });

    await waitUntil(() => hasContent(artifact));
    expect(readFileSync(artifact, "utf8").trim()).toBe(conversationWorkspaceDir(owner));
  });

  test.each([false, { when: "sometimes" }, { message: 42 }, { include_output: "false" }])(
    "adoption refuses invalid escalation settings before changing ownership (%p)", async hard_wake => {
      const { chrono } = await import("./tools/chrono");
      const owner = makeConversation("adoption"), id = "chrono:migrated:bad-adoption";
      expect(installMigratedSchedule({
        id, title: "Local probe", createdAt: Date.now(), nextAt: Date.now() + 60_000,
        target: { kind: "command", command: "fake-probe", timeoutMs: 30_000 }, source: "legacy-cron",
      })).toBe(true);
      const result = await chrono.execute({ action: "adopt", schedule_id: id, hard_wake }, { conversationId: owner });
      expect(result.isError).toBe(true);
      expect(result.output).toContain("hard_wake");
      expect(listChronoSchedules(owner)).toEqual([]);
      await chronoSaved();
      const stored = JSON.parse(readFileSync(chronoInternalsForTest.statePath(), "utf8")).schedules[0];
      expect(stored.ownerConversationId).toBeUndefined();
      expect(stored.target.hardWake).toBeUndefined();
    },
  );

  test.each(["stored", "refused", "cancelled", "replaced", "due"])(
    "only an identical adoption can confirm the original write (%s)", async mode => {
      const { chrono } = await import("./tools/chrono");
      const owner = makeConversation("adoption"), other = makeConversation("other");
      const id = "chrono:migrated:adoption", file = chronoInternalsForTest.statePath();
      const schedule = {
        id, title: "Synthetic probe", createdAt: Date.now(), nextAt: Date.now() + 60_000,
        target: { kind: "command", command: "fake-probe", timeoutMs: 30_000 }, source: "legacy-cron",
      } as const;
      const request = { action: "adopt", schedule_id: id, hard_wake: { when: "always", message: "original escalation" } };
      const adopt = (conversationId = owner, updates = {}) => chrono.execute({
        ...request, hard_wake: { ...request.hard_wake, ...updates },
      }, { conversationId });
      const writing = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      const run = spyOn(bash, "executeBashBackgroundable").mockResolvedValue({ output: "result", isError: false });
      await startChronoService();
      expect(installMigratedSchedule(schedule)).toBe(true);
      await chronoSaved();
      const rename = fs.rename;
      const write = spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (to === file) {
          writing.resolve();
          await release.promise;
          if (mode === "refused") throw new Error("state file unavailable");
        }
        return rename(from, to);
      });
      try {
        const first = adopt();
        await writing.promise;
        let answered = false;
        const also = adopt(owner, { include_output: true, message: " original escalation " }).finally(() => { answered = true; });
        expect((await adopt(other)).isError).toBe(true);
        for (const change of [{ when: "failure" }, { message: "other escalation" }, { include_output: false }]) {
          expect((await adopt(owner, change)).isError).toBe(true);
        }
        expect(answered).toBe(false);
        let replacement: Promise<ToolResult> | undefined;
        if (mode === "cancelled" || mode === "replaced") {
          expect(cancelChronoSchedule(id, owner).cancelled).toBeDefined();
          if (mode === "replaced") {
            expect(installMigratedSchedule(schedule)).toBe(true);
            replacement = adopt(other, { message: "replacement" });
          }
        }
        const due = mode === "due" ? chronoInternalsForTest.processPendingAndDue(schedule.nextAt) : undefined;
        if (due) expect(listChronoSchedules(owner)[0]?.status).toBe("pending");
        release.resolve();
        for (const result of await Promise.all([first, also])) {
          expect(result.isError).toBe(mode !== "stored" && mode !== "due");
          if (mode === "refused") expect(result.output).toContain("lost after restart");
          if (mode === "cancelled" || mode === "replaced") expect(result.output).toContain("changed or ran");
        }
        if (mode === "refused") {
          expect(JSON.parse(readFileSync(file, "utf8")).schedules[0].ownerConversationId).toBeUndefined();
          expect((await adopt()).isError).toBe(true);
          write.mockRestore();
          expect((await adopt()).isError).toBe(false);
        }
        if (replacement) expect((await replacement).isError).toBe(false);
        const stored = JSON.parse(readFileSync(file, "utf8")).schedules;
        if (mode === "cancelled") {
          expect(stored).toHaveLength(0);
          return;
        }
        const recipient = replacement ? other : owner;
        if (!due) expect(stored).toMatchObject([{
          id, ownerConversationId: recipient,
          target: { hardWake: { conversationId: recipient, message: replacement ? "replacement" : "original escalation" } },
        }]);
        expect((await adopt()).isError).toBe(true); // No retry once durable.
        await (due ?? chronoInternalsForTest.processPendingAndDue(schedule.nextAt));
        await waitUntil(() => getQueuedMessages(recipient).length > 0);
        expect(run).toHaveBeenCalledTimes(1);
        expect(getQueuedMessages(recipient)).toHaveLength(1);
        expect(getQueuedMessages(recipient === other ? owner : other)).toEqual([]);
      } finally {
        release.resolve();
        write.mockRestore();
        run.mockRestore();
      }
    },
  );

  test("adopting a command with always escalation does not report success as a failure", async () => {
    await startChronoService();
    const owner = makeConversation("adopt-success"), id = "chrono:migrated:successful";
    const nextAt = Date.now() + 60_000;
    installMigratedSchedule({
      id, title: "Daily summary", createdAt: Date.now(), nextAt,
      target: { kind: "command", command: "exit 0", timeoutMs: 30_000 }, source: "legacy-cron",
    });
    const result = await adoptChronoSchedule({ scheduleId: id, ownerConversationId: owner, hardWake: { when: "always" } });
    expect(result.error).toBeUndefined();
    await chronoInternalsForTest.processPendingAndDue(nextAt);
    await waitUntil(() => getQueuedMessages(owner).length === 1);
    const text = getQueuedMessages(owner)[0].text;
    expect(text).toContain("Scheduled command completed.");
    expect(text).not.toContain("failed");
  });

  test("adopts an ownerless command schedule and assigns failure escalation", async () => {
    const owner = makeConversation("adopt");
    const id = "chrono:migrated:test-adopt";
    expect(installMigratedSchedule({
      id,
      title: "Global health probe",
      createdAt: Date.now(),
      nextAt: Date.now() + 60_000,
      recurrence: { kind: "cron", expression: "*/15 * * * *" },
      target: { kind: "command", command: "exit 1", timeoutMs: 30_000 },
      source: "legacy-cron",
    })).toBe(true);

    const result = await adoptChronoSchedule({
      scheduleId: id,
      ownerConversationId: owner,
      hardWake: { message: "Investigate the recorder." },
    });
    expect(result.error).toBeUndefined();
    expect(result.schedule).toMatchObject({
      id,
      ownerConversationId: owner,
      target: {
        kind: "command",
        hardWake: {
          conversationId: owner,
          when: "failure",
          message: "Investigate the recorder.",
          includeOutput: true,
        },
      },
    });
    expect(listChronoSchedules(owner).map(schedule => schedule.id)).toEqual([id]);
  });

  test("a recurring command run keeps the schedule's single Tasks row in place", async () => {
    const owner = makeConversation("stable-recurring-row");
    const marker = join(conversationWorkspaceDir(owner), "chrono-ran.txt");
    const snapshots: ReturnType<typeof getConversationTasks>[] = [];
    configureChronoService(id => { if (id === owner) snapshots.push(getConversationTasks(owner)); });
    await startChronoService();
    const later = createChronoSchedule({ ownerConversationId: owner, afterSeconds: 3_600, message: "later" }).schedule!;
    const monitor = createChronoSchedule({
      ownerConversationId: owner,
      afterSeconds: 0.05,
      repeat: { unit: "minute" },
      title: "Monitor",
      command: process.platform === "win32" ? "'done' > chrono-ran.txt" : "printf done > chrono-ran.txt",
    }).schedule!;

    await waitUntil(() => hasContent(marker) && getConversationTasks(owner)[0]?.title === "Monitor");
    // Every published state lists the same rows in the same order: the run
    // never adds a sibling row that grows and then shrinks the panel.
    for (const tasks of snapshots.slice(2)) expect(tasks.map(task => task.id)).toEqual([monitor.id, later.id]);
    const running = snapshots.map(tasks => tasks[0]).find(task => task.chronoRunning);
    expect(running).toMatchObject({ id: monitor.id, title: "Running: Monitor", chronoMode: "wake" });
    expect(getConversationTasks(owner)[0]).toMatchObject({ id: monitor.id, title: "Monitor", dueAt: monitor.nextAt + 60_000 });
    expect(getConversationTasks(owner)[0].chronoRunning).toBeUndefined();
  });

  test("a fired one-shot command keeps its Tasks row until the command finishes", async () => {
    const owner = makeConversation("stable-oneshot-row");
    const marker = join(conversationWorkspaceDir(owner), "chrono-ran.txt");
    const snapshots: ReturnType<typeof getConversationTasks>[] = [];
    configureChronoService(id => { if (id === owner) snapshots.push(getConversationTasks(owner)); });
    await startChronoService();
    const once = createChronoSchedule({
      ownerConversationId: owner,
      afterSeconds: 0.05,
      title: "Once",
      command: process.platform === "win32" ? "'done' > chrono-ran.txt" : "printf done > chrono-ran.txt",
    }).schedule!;

    await waitUntil(() => hasContent(marker) && getConversationTasks(owner).length === 0);
    // One row from creation until the run completes, then gone exactly once.
    const firstEmpty = snapshots.findIndex(tasks => tasks.length === 0);
    expect(snapshots.slice(0, firstEmpty).some(tasks => tasks[0]?.chronoRunning)).toBe(true);
    expect(snapshots.slice(0, firstEmpty).every(tasks => tasks.length === 1 && tasks[0].id === once.id)).toBe(true);
    expect(snapshots.slice(firstEmpty)).toEqual([[]]);
  });

  test("cancel stops an already-running soft-wake before it can escalate", async () => {
    const owner = makeConversation("cancel-running");
    await startChronoService();
    const marker = join(conversationWorkspaceDir(owner), "chrono-running.txt");
    const run = spyOn(bash, "executeBashBackgroundable");
    try {
      const created = createChronoSchedule({
        ownerConversationId: owner,
        afterSeconds: 0.02,
        title: "Long probe",
        command: process.platform === "win32"
          ? "'running' > chrono-running.txt; Start-Sleep -Seconds 30; exit 7"
          : "printf running > chrono-running.txt; sleep 30; exit 7",
        hardWake: { when: "failure", message: "should not wake" },
      });
      const scheduleId = created.schedule!.id;
      await waitUntil(() => hasContent(marker));
      expect(listChronoSchedules(owner).find(schedule => schedule.id === scheduleId)?.status).toBe("running");
      expect(cancelChronoSchedule(scheduleId, owner).cancelled?.id).toBe(scheduleId);
      expect(run).toHaveBeenCalledTimes(1);
      expect(run.mock.calls[0][1]?.aborted).toBe(true);
      await run.mock.results[0].value;
      await new Promise<void>(resolve => setImmediate(resolve));
      await chronoSaved();
      expect(getQueuedMessages(owner)).toHaveLength(0);
    } finally {
      run.mockRestore();
    }
  });

  test.each(["timeout", "delivery check"] as const)("cancel during %s cannot revive a hard wake", async phase => {
    const owner = makeConversation("cancel-outbox");
    await startChronoService();
    const command = Promise.withResolvers<ToolResult>();
    const check = Promise.withResolvers<boolean>();
    const run = spyOn(bash, "executeBashBackgroundable").mockReturnValue(command.promise);
    const lookup = spyOn(conversations, "queueEntryDelivered").mockReturnValue(check.promise);
    const timers = spyOn(globalThis, "setTimeout");
    try {
      const schedule = createChronoSchedule({
        ownerConversationId: owner, afterSeconds: 60, command: "fake-probe",
        timeoutSeconds: 42, hardWake: { when: "failure" },
      }).schedule!;
      await chronoInternalsForTest.processPendingAndDue(schedule.nextAt);
      expect(run).toHaveBeenCalledTimes(1);
      if (phase === "timeout") {
        // The abort starts an asynchronous read of the command's final output.
        const deadline = timers.mock.calls.find(([, ms]) => ms === 42_000);
        (deadline![0] as () => void)();
        expect(run.mock.calls[0]![1]?.aborted).toBe(true);
        check.resolve(false);
      } else {
        command.resolve({ output: "attention", isError: true });
        await command.promise;
        expect(lookup).toHaveBeenCalledTimes(1);
      }
      expect(cancelChronoSchedule(schedule.id, owner).cancelled?.id).toBe(schedule.id);
      if (phase === "timeout") command.resolve({ output: "partial", isError: false });
      else check.reject(new Error("delivery history unavailable"));
      // Drain the detached occurrence's continuations, then check its durable state.
      await new Promise<void>(resolve => setImmediate(resolve));
      await chronoSaved();
      expect(listChronoSchedules(owner)).toHaveLength(0);
      expect(getQueuedMessages(owner)).toHaveLength(0);
      expect(JSON.parse(readFileSync(chronoInternalsForTest.statePath(), "utf8")).pending).toHaveLength(0);
    } finally {
      timers.mockRestore();
      lookup.mockRestore();
      run.mockRestore();
    }
  });

  test.each(["message", "command"] as const)("cancelling a %s wake as its delivery check finishes leaves nothing queued", async target => {
    const owner = makeConversation("cancel-checked");
    await startChronoService();
    const check = Promise.withResolvers<boolean>();
    const lookup = spyOn(conversations, "queueEntryDelivered").mockReturnValue(check.promise);
    const run = spyOn(bash, "executeBashBackgroundable").mockResolvedValue({ output: "attention", isError: true });
    try {
      const schedule = createChronoSchedule({
        ownerConversationId: owner, afterSeconds: 60,
        ...(target === "message" ? { message: "wake" } : { command: "fake-probe", hardWake: {} }),
      }).schedule!;
      await chronoInternalsForTest.processPendingAndDue(schedule.nextAt);
      expect(lookup).toHaveBeenCalledTimes(1);
      check.resolve(false);
      // Let the scheduler read the answer, then cancel in the very next microtask.
      await check.promise;
      expect(cancelChronoSchedule(schedule.id, owner).cancelled?.id).toBe(schedule.id);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(getQueuedMessages(owner)).toHaveLength(0);
      expect(listChronoSchedules(owner)).toHaveLength(0);
    } finally {
      lookup.mockRestore();
      run.mockRestore();
    }
  });

  test("conversation deletion immediately cancels its owned schedules", async () => {
    const owner = makeConversation("delete-owner");
    await startChronoService();
    createChronoSchedule({ ownerConversationId: owner, afterSeconds: 3_600, message: "never" });
    expect(listChronoSchedules(owner)).toHaveLength(1);
    remove(owner);
    expect(listChronoSchedules(owner)).toHaveLength(0);
  });

  test("conversation deletion quiesces a running command before trashing its workspace", async () => {
    const owner = makeConversation("delete-running-owner");
    const liveMarker = join(conversationWorkspaceDir(owner), "chrono-running.txt");
    await startChronoService();
    createChronoSchedule({
      ownerConversationId: owner,
      afterSeconds: 0.02,
      title: "Running during delete",
      command: "printf running > chrono-running.txt; sleep 30",
    });
    await waitUntil(() => hasContent(liveMarker));

    expect(remove(owner)).toBe(true);
    expect(existsSync(conversationWorkspaceDir(owner))).toBe(false);
    expect(readFileSync(join(trashedConversationWorkspaceDir(owner), "chrono-running.txt"), "utf8")).toBe("running");
    expect(listChronoSchedules(owner)).toHaveLength(0);
  });
});

describe("chrono persistence failures", () => {
  test("a failing state write is logged and retried, never an unhandled rejection", async () => {
    const owner = makeConversation("persist-failure");
    await startChronoService();
    const created = createChronoSchedule({ ownerConversationId: owner, afterSeconds: 60, message: "wake" });
    expect(created.error).toBeUndefined();
    // E.g. ENOSPC or a read-only data dir: the state file cannot be replaced.
    const statePath = join(dataDir(), "chrono.json");
    rmSync(statePath, { force: true });
    mkdirSync(join(statePath, "blocker"), { recursive: true });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      await chronoInternalsForTest.processPendingAndDue(Date.now() + 120_000);
      await Bun.sleep(50);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      rmSync(statePath, { recursive: true, force: true });
    }
  });
});

describe("a long sleep that could not be saved", () => {
  test.each(["refused", "replaced"])("a late %s save cannot release or confirm another reservation of the same call", async mode => {
    const conversationId = makeConversation("sleep-reuse");
    await startChronoService();
    const input = { conversationId, toolCallId: "call_0", startedAt: Date.now(), durationMs: 600_000 };
    const path = chronoInternalsForTest.statePath();
    const rename = fs.rename;
    const gate = Promise.withResolvers<void>();
    let saving = false, refuse = mode === "refused";
    const stall = spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (to === path) {
        saving = true;
        await gate.promise;
        if (refuse) throw new Error("sleep save refused");
      }
      return rename(from, to);
    });
    try {
      const original = deferChronoSleep(input);
      const savingFirst = savedSleep(original);
      await waitUntil(() => saving);
      // Stop arrives before tool_use. Simulate expiry of the task cache,
      // then reuse even the same call ID, chat and start time.
      expect(cancelDeferredChronoSleep(conversationId)).toBe(true);
      resetConversationActivityForTest();
      const fresh = deferChronoSleep(input).sleep!;
      expect(fresh.id).toBe(original.sleep!.id);
      gate.resolve();
      expect((await savingFirst).error).toContain(refuse ? "sleep save refused" : "replaced");
      expect(listDeferredChronoSleeps(conversationId)).toEqual([fresh]);
      refuse = false;
      await chronoSaved({ retryFailed: true });
      expect(JSON.parse(readFileSync(path, "utf8")).sleeps).toEqual([fresh]);
    } finally {
      refuse = false;
      gate.resolve();
      stall.mockRestore();
    }
  });

  test("leaves nothing behind: no later wake, and the next sleep works", async () => {
    const owner = makeConversation("unsaved-sleep");
    await startChronoService();
    const sleep = (toolCallId: string) => savedSleep(deferChronoSleep({ conversationId: owner, toolCallId, startedAt: Date.now(), durationMs: 600_000 }));
    // E.g. ENOSPC: the state file cannot be replaced.
    const statePath = chronoInternalsForTest.statePath();
    rmSync(statePath, { force: true });
    mkdirSync(join(statePath, "blocker"), { recursive: true });
    try {
      expect((await sleep("unsaved")).error).toContain("Could not save");
    } finally {
      rmSync(statePath, { recursive: true, force: true });
    }
    expect(listDeferredChronoSleeps(owner)).toEqual([]);
    expect((await sleep("saved")).error).toBeUndefined();
  });
});

describe("chrono input bounds", () => {
  test("rejects an after_seconds too large to schedule instead of installing a broken wake", () => {
    const owner = makeConversation("huge-after");
    const result = createChronoSchedule({ ownerConversationId: owner, afterSeconds: 9e12, message: "never" });
    expect(result.error).toContain("at most 100 years");
    expect(listChronoSchedules(owner)).toEqual([]);
  });
});

describe("chrono state recovery", () => {
  test("an unreadable state file is kept aside before it is replaced", async () => {
    const statePath = join(dataDir(), "chrono.json");
    mkdirSync(dataDir(), { recursive: true });
    writeFileSync(statePath, '{"version":1,"schedules":[{"id":"chrono:trunc');
    try {
      await startChronoService();
      const kept = readdirSync(dataDir()).filter(name => name.startsWith("chrono.json.corrupt-"));
      expect(kept).toHaveLength(1);
      expect(readFileSync(join(dataDir(), kept[0]), "utf8")).toContain("chrono:trunc");
    } finally {
      for (const name of readdirSync(dataDir())) if (name.startsWith("chrono.json.corrupt-")) rmSync(join(dataDir(), name));
    }
  });
});
