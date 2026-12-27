import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { chronoShortId } from "@exocortex/shared/chrono";
import type { ChronoCommand } from "@exocortex/shared/protocol";
import { create, getQueuedMessages, remove } from "./conversations";
import { clearAllQueuedMessages, holdQueuedInputs, observeQueuedMessages, pushQueuedMessage, removeDeliveredMessages } from "./message-queue";
import * as persistence from "./persistence";
import { chrono } from "./tools/chrono";
import { runChronoCommand } from "./chrono-commands";
import { chronoInternalsForTest, chronoSaved, createChronoSchedule, installMigratedSchedule, listChronoSchedules, startChronoService } from "./chrono-service";
import { resetConversationActivityForTest } from "./conversation-activity";

const ids: string[] = [];

function makeConversation(label: string): string {
  const id = `${Date.now()}-${label}-${Math.random().toString(36).slice(2, 8)}`;
  ids.push(id);
  create(id, "openai", "gpt-5.6-sol", label);
  return id;
}

function run(convId: string, command: Omit<ChronoCommand, "type" | "convId">) {
  return runChronoCommand({ type: "chrono", convId, ...command });
}

afterEach(() => {
  chronoInternalsForTest.reset();
  clearAllQueuedMessages();
  resetConversationActivityForTest();
  for (const id of ids.splice(0)) remove(id);
});

describe("/chrono daemon command", () => {
  test("creates conversation-owned message and command wakes the model also sees", async () => {
    const convId = makeConversation("create");
    const at = new Date(Date.now() + 3_600_000).toISOString();

    const message = await run(convId, { action: "create", reqId: "r1", at, message: "check the build" });
    expect(message.event).toEqual(expect.objectContaining({
      type: "chrono_result", reqId: "r1", convId, action: "create",
      created: expect.objectContaining({ kind: "message", payload: "check the build", nextAt: Date.parse(at), status: "scheduled" }),
    }));
    const command = await run(convId, {
      action: "create", at, command: "echo hi", repeat: { unit: "day" }, timezone: "America/Chicago",
    });
    expect(command.event?.created).toEqual(expect.objectContaining({
      kind: "command",
      payload: "echo hi",
      recurrence: expect.objectContaining({ kind: "calendar", unit: "day", timezone: "America/Chicago" }),
    }));
    expect(command.event?.schedules.map(schedule => schedule.payload).sort()).toEqual(["check the build", "echo hi"]);
    expect(listChronoSchedules(convId).every(schedule => schedule.ownerConversationId === convId)).toBe(true);
  });

  test("reports scheduler validation errors and rejects malformed wire repeats", async () => {
    const convId = makeConversation("invalid");
    expect((await run(convId, { action: "create", at: new Date(Date.now() - 1_000).toISOString(), message: "late" })).error)
      .toContain("future");
    expect((await run(convId, {
      action: "create",
      at: new Date(Date.now() + 60_000).toISOString(),
      message: "bad",
      repeat: { unit: "week", weekdays: [1] } as never,
    })).error).toBe("Invalid Chrono repeat.");
    expect((await run(convId, { action: "create", at: 5 as never, message: "bad" })).error).toContain("'at'");
    expect(listChronoSchedules(convId)).toEqual([]);
  });

  test("lists only this conversation's schedules", async () => {
    const convId = makeConversation("list");
    const other = makeConversation("other");
    const at = new Date(Date.now() + 60_000).toISOString();
    createChronoSchedule({ ownerConversationId: convId, at, message: "mine" });
    createChronoSchedule({ ownerConversationId: other, at, message: "theirs" });

    expect((await run(convId, { action: "list" })).event?.schedules.map(schedule => schedule.payload)).toEqual(["mine"]);
  });

  test("cancels by short-id prefix or all, never another conversation's schedule", async () => {
    const convId = makeConversation("cancel");
    const other = makeConversation("cancel-other");
    const at = new Date(Date.now() + 60_000).toISOString();
    const first = createChronoSchedule({ ownerConversationId: convId, at, message: "first" }).schedule!;
    createChronoSchedule({ ownerConversationId: convId, at, message: "second" });
    const foreign = createChronoSchedule({ ownerConversationId: other, at, message: "foreign" }).schedule!;

    expect((await run(convId, { action: "cancel", scheduleId: foreign.id.slice(7, 15) })).error).toContain("No Chrono schedule");
    const cancelled = await run(convId, { action: "cancel", scheduleId: first.id.slice(7, 13).toUpperCase() });
    expect(cancelled.event?.cancelled).toEqual([{ id: first.id, title: "first" }]);
    expect(cancelled.event?.schedules.map(schedule => schedule.payload)).toEqual(["second"]);

    // The namespace alone is not an ID, even with one schedule left.
    expect((await run(convId, { action: "cancel", scheduleId: "chrono:" })).error).toContain("type more of the id");
    expect((await run(convId, { action: "cancel", scheduleId: "all" })).event?.cancelled?.map(item => item.title)).toEqual(["second"]);
    expect((await run(convId, { action: "cancel", scheduleId: "all" })).error).toBe("No Chrono schedules to cancel.");
    expect(listChronoSchedules(other).map(schedule => schedule.id)).toEqual([foreign.id]);
  });

  test("the displayed short id selects one of several migrated schedules", async () => {
    const convId = makeConversation("cancel-migrated");
    const ids = ["chrono:migrated:0123456789abcdef0123", "chrono:migrated:abcdef0123456789abcd"];
    for (const id of ids) {
      installMigratedSchedule({
        id, title: id, ownerConversationId: convId, createdAt: Date.now(), nextAt: Date.now() + 60_000,
        target: { kind: "command", command: "true", timeoutMs: 30_000 }, source: "legacy-cron",
      });
    }
    const short = chronoShortId(ids[0]);
    expect(short).toBe("migrated:01234567"); // Older daemons match the literal prefix after chrono:.
    const result = await run(convId, { action: "cancel", scheduleId: short });
    expect(result.event?.cancelled).toEqual([{ id: ids[0], title: ids[0] }]);
    expect(listChronoSchedules(convId).map(schedule => schedule.id)).toEqual([ids[1]]);
    // Older clients showed just "migrated". Keep accepting it when unambiguous.
    const legacy = await run(convId, { action: "cancel", scheduleId: "migrated" });
    expect(legacy.event?.cancelled).toEqual([{ id: ids[1], title: ids[1] }]);
  });

  test("cancels a one-shot that fired and still waits in a busy conversation's queue", async () => {
    const convId = makeConversation("cancel-queued");
    const other = makeConversation("cancel-queued-other");
    await startChronoService();
    const fire = async (owner: string, message: string) => {
      const { schedule } = createChronoSchedule({ ownerConversationId: owner, afterSeconds: 60, message });
      await chronoInternalsForTest.processPendingAndDue(schedule!.nextAt);
      return schedule!.id;
    };
    const first = await fire(convId, "check the build");
    await fire(convId, "check it again");
    const foreign = await fire(other, "theirs");
    expect(getQueuedMessages(convId)).toHaveLength(2);

    expect((await run(convId, { action: "cancel", scheduleId: foreign.slice(7, 15) })).error).toContain("No Chrono schedule");
    expect((await run(convId, { action: "cancel", scheduleId: first.slice(7, 15) })).event?.cancelled).toEqual([{ id: first, title: "check the build" }]);
    expect((await run(convId, { action: "cancel", scheduleId: "all" })).event?.cancelled?.map(item => item.title)).toEqual(["check it again"]);
    expect(getQueuedMessages(convId)).toEqual([]);
    expect(getQueuedMessages(other)).toHaveLength(1);
  });

  for (const surface of ["command", "tool"] as const) {
    const cancel = async (convId: string, scheduleId: string) => {
      if (surface === "tool") {
        const result = await chrono.execute({ action: "cancel", schedule_id: scheduleId }, { conversationId: convId });
        return { ok: !result.isError, message: result.output };
      }
      const result = await run(convId, { action: "cancel", scheduleId });
      return {
        ok: result.event?.cancelled?.some(item => item.id === scheduleId) === true,
        message: result.error ?? result.event?.warning ?? "",
      };
    };
    const enqueue = (convId: string, scheduleId: string) => pushQueuedMessage(
      convId, "fired", "next-turn", undefined, null, undefined, `${scheduleId}:due`, Date.now(),
      { kind: "chrono_wake", sourceId: scheduleId },
    );

    test.each(["stored", "refused"] as const)(`${surface} cancellation waits for its own queued wake removal (%s)`, async mode => {
      const owner = makeConversation("late-refusal"), peer = makeConversation("peer");
      const scheduleId = "chrono:synthetic";
      const entry = await enqueue(owner, scheduleId);
      const blocked = Promise.withResolvers<void>();
      const write = spyOn(persistence, "saveQueuedMessages").mockReturnValueOnce(blocked.promise);
      let settled = false;
      try {
        const pending = cancel(owner, scheduleId).finally(() => { settled = true; });
        await enqueue(peer, "chrono:peer");
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(write).toHaveBeenCalledTimes(2);
        expect(settled).toBe(false);
        if (mode === "stored") blocked.resolve();
        else blocked.reject(new Error("queue save refused"));
        const result = await pending;
        expect(result.ok).toBe(mode === "stored");
        if (mode === "refused") expect(result.message).toContain("queue save refused");
        expect(getQueuedMessages(owner).map(item => item.id)).toEqual(mode === "stored" ? [] : [entry.id]);
        expect(getQueuedMessages(peer).map(item => item.id)).toEqual(["chrono:peer:due"]);
        expect(persistence.loadQueuedMessages().map(item => item.id)).toEqual(mode === "stored"
          ? ["chrono:peer:due"] : [entry.id, "chrono:peer:due"]);
      } finally {
        write.mockRestore();
        blocked.resolve();
      }
    });

    test.each(["future", "queued", "offered", "received", "queue refused"])(
      `${surface} retries an unconfirmed cancellation without rearming it (%s)`, async mode => {
        const owner = makeConversation("refused-retry"), peer = makeConversation("refused-peer");
        const schedule = createChronoSchedule({ ownerConversationId: owner, afterSeconds: 600, message: "later" }).schedule!;
        const other = createChronoSchedule({ ownerConversationId: peer, afterSeconds: 900, message: "independent" }).schedule!;
        await chronoSaved();
        const entry = mode === "future" ? null : await enqueue(owner, schedule.id);
        const block = mode === "offered" || mode === "received";
        const claim = block ? holdQueuedInputs([entry!]) : undefined;
        const refusal = mode === "queue refused"
          ? spyOn(persistence, "saveQueuedMessages").mockImplementationOnce(async () => { throw new Error("queue removal refused"); }) : undefined;
        const file = chronoInternalsForTest.statePath();
        const durable = () => JSON.parse(readFileSync(file, "utf8")).schedules.map((item: { id: string }) => item.id);
        const temp = `${file}.${process.pid}.tmp`;
        mkdirSync(temp);
        try {
          const result = await cancel(owner, schedule.id);
          expect(result.ok).toBe(false);
          expect(result.message).toContain("may run after restart");
          expect(listChronoSchedules(owner)).toHaveLength(0);
          expect(durable()).toEqual([schedule.id, other.id]);
          if (mode === "future") expect((await cancel(owner, schedule.id)).message).toContain("may run after restart");
        } finally {
          refusal?.mockRestore();
          claim?.[Symbol.dispose]();
          rmSync(temp, { recursive: true, force: true });
        }
        expect((await cancel(peer, schedule.id)).ok).toBe(false);
        expect(durable()).toEqual([schedule.id, other.id]);
        if (mode === "received") removeDeliveredMessages([entry!.id]);
        using offered = mode === "offered" ? holdQueuedInputs([entry!]) : null;
        const retry = await cancel(owner, schedule.id);
        expect(retry.ok, retry.message).toBe(true);
        expect(durable()).toEqual([other.id]);
        expect(getQueuedMessages(owner)).toHaveLength(mode === "offered" ? 1 : 0);
        if (mode === "offered") expect(retry.message).toContain("may still arrive");
        if (mode === "received") expect(retry.message).toContain("already");
        if (mode === "queue refused") expect(retry.message).not.toContain("may still");
        if (mode !== "offered") expect((await cancel(owner, schedule.id)).ok).toBe(false);
      },
    );

    test(`${surface} refuses to confirm a schedule cancellation it could not save`, async () => {
      const owner = makeConversation("refused-schedule");
      const schedule = createChronoSchedule({ ownerConversationId: owner, afterSeconds: 600, message: "later" }).schedule!;
      await chronoSaved();
      const file = chronoInternalsForTest.statePath();
      rmSync(file);
      mkdirSync(file);
      try {
        const result = await cancel(owner, schedule.id);
        expect(result.ok).toBe(false);
        expect(result.message).toContain("may run after restart");
      } finally {
        rmSync(file, { recursive: true, force: true });
      }
    });

    test(`${surface} leaves an independent wake and its save alone`, async () => {
      const owner = makeConversation("unblocked"), peer = makeConversation("busy");
      const schedule = createChronoSchedule({ ownerConversationId: owner, afterSeconds: 600, message: "later" }).schedule!;
      const blocked = Promise.withResolvers<void>();
      const write = spyOn(persistence, "saveQueuedMessages").mockReturnValueOnce(blocked.promise);
      const pending = enqueue(peer, "chrono:foreign");
      try {
        expect((await cancel(owner, schedule.id)).ok).toBe(true);
        expect(write).toHaveBeenCalledTimes(1);
      } finally {
        blocked.resolve();
        write.mockRestore();
        await pending;
      }
    });

    test(`${surface} batch counts only the cancellations it can confirm`, async () => {
      const owner = makeConversation("mixed");
      const pending = await enqueue(owner, "chrono:offered");
      const removed = await enqueue(owner, "chrono:retractable");
      const unsubscribe = observeQueuedMessages(() => {}, owner, { has: id => id === pending.id });
      try {
        if (surface === "command") {
          const outcome = await run(owner, { action: "cancel", scheduleId: "all" });
          expect(outcome.event?.cancelled?.map(item => item.id)).toEqual([removed.automation!.sourceId!]);
          expect(outcome.event?.warning).toContain("may still arrive");
        } else {
          const result = await chrono.execute({
            action: "cancel", schedule_ids: ["chrono:offered", "chrono:retractable"],
          }, { conversationId: owner });
          expect(result.output).toContain("Cancelled 1 of 2");
          expect(result.output).toContain("may still arrive");
        }
        expect(getQueuedMessages(owner).map(item => item.id)).toEqual([pending.id]);
      } finally {
        unsubscribe();
      }
    });

    test.each(["offered", "taken", "recurring", "retracted"] as const)(
      `${surface} cancellation distinguishes a queued wake already in delivery (%s)`, async mode => {
        const owner = makeConversation("in-delivery");
        const scheduleId = mode === "recurring" ? createChronoSchedule({
          ownerConversationId: owner, afterSeconds: 600, message: "future", repeat: { unit: "hour" },
        }).schedule!.id : "chrono:synthetic";
        const entry = await enqueue(owner, scheduleId);
        const unsubscribe = observeQueuedMessages(() => {}, owner, {
          has: id => id === entry.id && mode !== "taken",
          ...(mode === "retracted" ? { withdraw: async (_id: string, change: () => boolean) => change() } : {}),
        });
        using receipt = mode === "taken" ? holdQueuedInputs([entry]) : null;
        try {
          const result = await cancel(owner, scheduleId);
          expect(result.ok).toBe(mode === "recurring" || mode === "retracted");
          expect(listChronoSchedules(owner)).toEqual([]);
          if (mode !== "retracted") expect(result.message).toContain("may still arrive");
          expect(getQueuedMessages(owner).map(item => item.id)).toEqual(mode === "retracted" ? [] : [entry.id]);
        } finally {
          unsubscribe();
        }
      },
    );
  }

  test.each(["all", "prefix"])("/chrono retries failed writes by %s without cancelling a peer", async mode => {
    const owner = makeConversation("retry-owner"), peer = makeConversation("retry-peer");
    const one = createChronoSchedule({ ownerConversationId: owner, afterSeconds: 700, message: "later" }).schedule!;
    const another = createChronoSchedule({ ownerConversationId: owner, afterSeconds: 900, message: "also" }).schedule!;
    const other = createChronoSchedule({ ownerConversationId: peer, afterSeconds: 600, message: "independent" }).schedule!;
    await chronoSaved();
    const file = chronoInternalsForTest.statePath(), temp = `${file}.${process.pid}.tmp`;
    mkdirSync(temp);
    try {
      expect((await run(owner, { action: "cancel", scheduleId: "all" })).error).toContain("may run after restart");
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
    const retry = await run(owner, { action: "cancel", scheduleId: mode === "all" ? "all" : one.id.slice(7, 23) });
    expect(retry.event?.cancelled?.map(item => item.id)).toEqual(mode === "all" ? [one.id, another.id] : [one.id]);
    expect(JSON.parse(readFileSync(file, "utf8")).schedules.map((item: { id: string }) => item.id)).toEqual([other.id]);
    if (mode === "prefix") expect((await run(owner, { action: "cancel", scheduleId: another.id })).event?.cancelled)
      .toEqual([{ id: another.id, title: "also" }]);
    expect((await run(owner, { action: "cancel", scheduleId: "all" })).error).toBe("No Chrono schedules to cancel.");
  });

  test("asks for more of an ambiguous id", async () => {
    const convId = makeConversation("ambiguous");
    const at = new Date(Date.now() + 60_000).toISOString();
    createChronoSchedule({ ownerConversationId: convId, at, message: "one" });
    createChronoSchedule({ ownerConversationId: convId, at, message: "two" });

    // Every id starts with "chrono:", so an empty short-id prefix matches both.
    expect((await run(convId, { action: "cancel", scheduleId: "chrono:" })).error).toContain("matches 2 schedules");
    expect(listChronoSchedules(convId)).toHaveLength(2);
  });
});
