import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "fs";
import { create, get, remove } from "./conversations";
import { diskSettled, flushDiskSync } from "./disk-queue";
import { DEFAULT_EFFORT } from "./messages";
import {
  acknowledgeSubagentNotification,
  beginPendingSubagentNotification,
  buildSubagentNotificationText,
  finalTextFromBlocks,
  cancelRunningSubagentNotifications,
  followUpTrigger,
  mayHaveBeenDelivered,
  listPendingSubagentNotifications,
  markSubagentNotificationsAsked,
  pendingSubagentNotificationsPath,
  releaseHeldSubagentNotifications,
  reloadPendingSubagentNotifications,
  resetPendingSubagentNotificationsForTest,
  resolveUncertainNotifications,
  retargetSubagentNotifications,
  settlePendingSubagentNotifications,
} from "./subagent-notifications";

/**
 * Records from before report contract 2 (a child's final text is its report):
 * this suite pins how they settle, since records a daemon held at deploy time
 * still deliver this way. Contract 2 is in subagent-reports.test.ts.
 */
function beginLegacy(...args: Parameters<typeof beginPendingSubagentNotification>) {
  const [parent, child, task, startedAt, depth, track = true, trigger, asked = false] = args;
  return beginPendingSubagentNotification(parent, child, task, startedAt, depth, track, trigger, asked, 1);
}

const IDS: string[] = [];

function conversation(suffix: string): string {
  const id = `subagent-notification-${suffix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  IDS.push(id);
  create(id, "openai", "gpt-5.5", suffix, DEFAULT_EFFORT, false, null);
  return id;
}

beforeEach(resetPendingSubagentNotificationsForTest);

afterEach(() => {
  resetPendingSubagentNotificationsForTest();
  for (const id of IDS.splice(0)) remove(id);
});

describe("durable subagent notifications", () => {
  test("full-details guidance points to direct daemon IPC, not removed native actions", () => {
    const parentId = conversation("hint-parent");
    const childId = conversation("hint-child");
    const record = beginLegacy({ convId: parentId }, childId, "task", 42, 0);
    const text = buildSubagentNotificationText(record, { ok: true, blocks: [{ type: "text", text: "done" }] });
    expect(text).toContain(childId);
    expect(text).toContain("load_conversation/load_conversation_history");
    expect(text).toContain("shared/src/protocol.ts");
    expect(text).not.toContain("action=read");
  });
  test("completed and failed notices end with the exo message follow-up line", () => {
    const parentId = conversation("followup-parent");
    const childId = conversation("followup-child");
    const record = beginLegacy({ convId: parentId }, childId, "task", 42, 0);
    const line = `Follow up: exo message {conversation: "${childId}", text}`;
    const ok = buildSubagentNotificationText(record, { ok: true, blocks: [{ type: "text", text: "done" }] });
    const failed = buildSubagentNotificationText(record, { ok: false, error: "boom", blocks: [] });
    expect(ok.split("\n").at(-1)).toBe(line);
    expect(failed.split("\n").at(-1)).toBe(line);
  });
  test("the Result is the turn's final message, without the progress lines before it", () => {
    const parentId = conversation("final-parent");
    const childId = conversation("final-child");
    const record = beginLegacy({ convId: parentId }, childId, "task", 42, 0);
    const call = { type: "tool_call" as const, toolCallId: "c1", toolName: "bash", input: {}, summary: "bash" };
    const result = { type: "tool_result" as const, toolCallId: "c1", toolName: "bash", output: "ok", isError: false };
    const final = buildSubagentNotificationText(record, { ok: true, blocks: [
      { type: "text", text: "Worktree set up; checking the code." }, call, result,
      { type: "text", text: "Fixed it." }, { type: "text", text: "Merged as abc123." },
    ] });
    expect(final).toContain("Result:\nFixed it.\n\nMerged as abc123.");
    expect(final).not.toContain("Worktree set up");
    expect(finalTextFromBlocks([{ type: "text", text: "Now running tests." }, call, { type: "text", text: "  " }]))
      .toBe("Now running tests.");
    // A stopped turn reports its latest text the same way.
    const stopped = buildSubagentNotificationText(record, { ok: false, aborted: true, blocks: [
      { type: "text", text: "Reading files." }, call, { type: "text", text: "Halfway: found the cause." }, call,
    ] });
    expect(stopped).toContain("Partial output:\nHalfway: found the cause.");
    expect(stopped).not.toContain("Reading files.");
  });
  test("persists the parent target before the child runs and reloads it", () => {
    const parentConvId = conversation("parent");
    const childConvId = conversation("child");

    const created = beginLegacy(
      { convId: parentConvId, maxChars: 1234 },
      childConvId,
      "inspect the restart path",
      42,
      2,
    );

    flushDiskSync();
    expect(existsSync(pendingSubagentNotificationsPath())).toBe(true);
    expect(reloadPendingSubagentNotifications()).toEqual([
      expect.objectContaining({
        id: created.id,
        parentConvId,
        childConvId,
        task: "inspect the restart path",
        childStartedAt: 42,
        subagentMaxDepth: 2,
        maxChars: 1234,
        state: "running",
      }),
    ]);
  });

  test("persists whether a detached turn should count as subagent activity", () => {
    const parentConvId = conversation("regular-send-parent");
    const targetConvId = conversation("regular-send-target");

    beginLegacy(
      { convId: parentConvId },
      targetConvId,
      "send an update",
      84,
      0,
      false,
    );

    expect(reloadPendingSubagentNotifications()).toEqual([
      expect.objectContaining({
        parentConvId,
        childConvId: targetConvId,
        trackAsSubagent: false,
      }),
    ]);
  });

  test("keeps restart-aborted work running, then makes its successful replay ready", () => {
    const parentConvId = conversation("restart-parent");
    const childConvId = conversation("restart-child");
    beginLegacy({ convId: parentConvId }, childConvId, "resume me", 100, 0);

    settlePendingSubagentNotifications(childConvId, {
      ok: false,
      blocks: [],
      error: "✗ Daemon restarted",
      aborted: true,
      daemonRestart: true,
    });
    expect(listPendingSubagentNotifications()).toEqual([
      expect.objectContaining({ childConvId, parentConvId, state: "running" }),
    ]);

    settlePendingSubagentNotifications(childConvId, {
      ok: true,
      blocks: [{ type: "text", text: "replayed result" }],
    });
    reloadPendingSubagentNotifications();
    expect(listPendingSubagentNotifications()).toEqual([
      expect.objectContaining({
        childConvId,
        parentConvId,
        state: "ready",
        text: expect.stringContaining("replayed result"),
      }),
    ]);
  });

  test("a stopped child tells its parent it was stopped, with any partial output", () => {
    const parentConvId = conversation("abort-parent");
    const childConvId = conversation("abort-child");
    beginLegacy({ convId: parentConvId }, childConvId, "stop me", 200, 0);

    const { ready } = settlePendingSubagentNotifications(childConvId, {
      ok: false,
      blocks: [{ type: "text", text: "Halfway through the migration." }],
      error: "✗ Interrupted",
      aborted: true,
      pendingWork: ["1 background task"],
    });

    expect(ready).toHaveLength(1);
    expect(ready[0].text).toStartWith(`[notification] Subagent stopped: exo:${childConvId}`);
    expect(ready[0].text).toContain("stopped before it finished");
    expect(ready[0].text).toContain("Partial output:\nHalfway through the migration.");
    expect(ready[0].text).not.toContain("Still waiting on");
    expect(ready[0].text).not.toContain("Interrupted");
  });

  test("a parent's own abort cancels the notice instead", () => {
    const parentConvId = conversation("cancel-parent");
    const childConvId = conversation("cancel-child");
    beginLegacy({ convId: parentConvId }, childConvId, "cancel me", 200, 0);

    expect(cancelRunningSubagentNotifications(childConvId)).toHaveLength(1);
    settlePendingSubagentNotifications(childConvId, { ok: false, blocks: [], aborted: true });

    expect(listPendingSubagentNotifications()).toEqual([]);
    flushDiskSync();
    expect(existsSync(pendingSubagentNotificationsPath())).toBe(false);
  });

  test("a turn that leaves work pending says so; a follow-up names what woke it", () => {
    const parentConvId = conversation("pending-parent");
    const childConvId = conversation("pending-child");
    beginLegacy({ convId: parentConvId }, childConvId, "[background done]", 200, 0, true,
      followUpTrigger({ kind: "background_task_completion", sourceId: "t1" }, parentConvId));

    const { ready } = settlePendingSubagentNotifications(childConvId, {
      ok: true,
      blocks: [{ type: "text", text: "Tests started; waiting on the build." }],
      pendingWork: ["1 background task (bun test)", "1 subagent (fix lint)"],
    });

    expect(ready[0].text).toStartWith(`[notification] Subagent replied (still working): exo:${childConvId}`);
    expect(ready[0].text).toContain("Woken by: one of its background tasks finishing");
    expect(ready[0].text).toContain("Still waiting on: 1 background task (bun test), 1 subagent (fix lint). You get another notice when it finishes.");
    expect(ready[0].text).toContain("Result:\nTests started; waiting on the build.");
  });

  describe("quiet progress turns", () => {
    const working = { ok: true, blocks: [{ type: "text" as const, text: "Lanes started." }], pendingWork: ["2 subagents (a; b)"], awaitsWake: true };

    test("a turn the parent did not ask for that ends while something will wake the child is held, not sent", () => {
      const parentConvId = conversation("held-parent");
      const childConvId = conversation("held-child");
      beginLegacy({ convId: parentConvId }, childConvId, "task", 1, 0);
      const { ready } = settlePendingSubagentNotifications(childConvId, working);
      expect(ready).toEqual([]);
      const [held] = listPendingSubagentNotifications({ childConvId, state: "held" });
      expect(held.text).toStartWith(`[notification] Subagent replied: exo:${childConvId}`);
      expect(held.text).toContain("sent late: that turn ended while it still waited on 2 subagents (a; b), and nothing has woken it since.");
      expect(held.text).toContain("Result:\nLanes started.");
      // Durable: a restart keeps it held, with its text.
      expect(reloadPendingSubagentNotifications()).toEqual([expect.objectContaining({ id: held.id, state: "held", text: held.text })]);
    });

    test("asked turns, failures, stops and finished children report at once", () => {
      const parentConvId = conversation("asked-parent");
      const childConvId = conversation("asked-child");
      beginLegacy({ convId: parentConvId }, childConvId, "status?", 1, 0, true, "your message", true);
      expect(settlePendingSubagentNotifications(childConvId, working).ready[0].text).toStartWith("[notification] Subagent replied (still working)");
      // Joined by the parent's message mid-turn.
      beginLegacy({ convId: parentConvId }, childConvId, "task", 2, 0);
      markSubagentNotificationsAsked(childConvId, "someone-else");
      expect(listPendingSubagentNotifications({ childConvId, state: "running" })[0].asked).toBeUndefined();
      markSubagentNotificationsAsked(childConvId, parentConvId);
      expect(settlePendingSubagentNotifications(childConvId, working).ready).toHaveLength(1);
      beginLegacy({ convId: parentConvId }, childConvId, "task", 3, 0);
      expect(settlePendingSubagentNotifications(childConvId, { ...working, ok: false, error: "boom" }).ready[0].text).toContain("Subagent failed");
      beginLegacy({ convId: parentConvId }, childConvId, "task", 4, 0);
      expect(settlePendingSubagentNotifications(childConvId, { ...working, aborted: true }).ready[0].text).toContain("Subagent stopped");
      // Only background work pending (it may be a server that never ends): still working, sent now.
      beginLegacy({ convId: parentConvId }, childConvId, "task", 5, 0);
      expect(settlePendingSubagentNotifications(childConvId, { ...working, awaitsWake: false, pendingWork: ["1 background task (dev server)"] })
        .ready[0].text).toContain("Still waiting on: 1 background task (dev server)");
      expect(listPendingSubagentNotifications({ childConvId, state: "held" })).toEqual([]);
    });

    test("the next turn replaces a held notice; release sends it once", () => {
      const parentConvId = conversation("supersede-parent");
      const otherParentId = conversation("supersede-other");
      const childConvId = conversation("supersede-child");
      beginLegacy({ convId: parentConvId }, childConvId, "task", 1, 0);
      settlePendingSubagentNotifications(childConvId, working);
      const first = listPendingSubagentNotifications({ childConvId, state: "held" })[0];
      // A turn reporting to someone else (a top-level caller's message) leaves it held.
      beginLegacy({ convId: otherParentId }, childConvId, "hi", 2, 0, false, undefined, true);
      expect(listPendingSubagentNotifications({ childConvId, state: "held" })).toEqual([first]);
      settlePendingSubagentNotifications(childConvId, { ok: true, blocks: [] });
      // Its next turn for the same parent replaces it.
      beginLegacy({ convId: parentConvId }, childConvId, "[report from lane a]", 3, 0);
      expect(listPendingSubagentNotifications({ childConvId, state: "held" })).toEqual([]);
      settlePendingSubagentNotifications(childConvId, { ...working, blocks: [{ type: "text", text: "Lane a merged." }] });
      const second = listPendingSubagentNotifications({ childConvId, state: "held" });
      expect(second).toHaveLength(1);
      expect(second[0].text).toContain("Lane a merged.");
      const released = releaseHeldSubagentNotifications(childConvId);
      expect(released).toEqual([expect.objectContaining({ id: second[0].id, state: "ready", text: second[0].text })]);
      expect(releaseHeldSubagentNotifications(childConvId)).toEqual([]);
      acknowledgeSubagentNotification(second[0].id);
      expect(listPendingSubagentNotifications({ childConvId }).filter(record => record.parentConvId === parentConvId)).toEqual([]);
    });

    test("a next turn that could not be saved leaves the held notice on disk for a restart", async () => {
      const parentConvId = conversation("unsaved-parent");
      const childConvId = conversation("unsaved-child");
      beginLegacy({ convId: parentConvId }, childConvId, "task", 1, 0);
      settlePendingSubagentNotifications(childConvId, working);
      const [held] = listPendingSubagentNotifications({ childConvId });
      await diskSettled();
      // E.g. ENOSPC: the file's replacement cannot be written.
      const tmp = `${pendingSubagentNotificationsPath()}.${process.pid}.tmp`;
      mkdirSync(tmp);
      try {
        beginLegacy({ convId: parentConvId }, childConvId, "status?", 2, 0);
        await expect(diskSettled(pendingSubagentNotificationsPath())).rejects.toThrow();
      } finally {
        rmSync(tmp, { recursive: true });
      }
      expect(reloadPendingSubagentNotifications()).toEqual([held!]);
    });

    test("a parent's abort drops held notices; a daemon stop keeps them", () => {
      const parentConvId = conversation("cancel-parent");
      const childConvId = conversation("cancel-child");
      beginLegacy({ convId: parentConvId }, childConvId, "task", 1, 0);
      settlePendingSubagentNotifications(childConvId, working);
      expect(cancelRunningSubagentNotifications(childConvId, { keepHeld: true })).toEqual([]);
      expect(cancelRunningSubagentNotifications(childConvId)).toEqual([expect.objectContaining({ state: "held" })]);
      expect(listPendingSubagentNotifications({ childConvId })).toEqual([]);
    });

    test("retargeting moves a child's unsent notices to its new parent, except one being delivered", () => {
      const oldParentId = conversation("retarget-old");
      const newParentId = conversation("retarget-new");
      const childConvId = conversation("retarget-child");
      const other = conversation("retarget-other");
      beginLegacy({ convId: oldParentId }, childConvId, "task", 1, 1);
      settlePendingSubagentNotifications(childConvId, working);
      const running = beginLegacy({ convId: oldParentId }, other, "mid-turn", 2, 1);
      expect(retargetSubagentNotifications(childConvId, oldParentId, newParentId, 0).map(record => [record.state, record.parentConvId, record.subagentMaxDepth]))
        .toEqual([["held", newParentId, 0]]);
      expect(retargetSubagentNotifications(other, oldParentId, newParentId, 0)).toEqual([expect.objectContaining({ id: running.id, state: "running", parentConvId: newParentId })]);
      retargetSubagentNotifications(other, newParentId, oldParentId, 1);
      const sending = running;
      settlePendingSubagentNotifications(other, { ok: true, blocks: [] });
      expect(retargetSubagentNotifications(other, oldParentId, newParentId, 0, new Set([sending.id]))).toEqual([]);
      expect(listPendingSubagentNotifications({ childConvId: other })[0].parentConvId).toBe(oldParentId);
    });
  });

  test("follow-up triggers read from the parent's point of view", () => {
    const parentConvId = conversation("trigger-parent");
    const siblingId = conversation("trigger-sibling");
    expect(followUpTrigger({ kind: "exo_send", sourceId: parentConvId }, parentConvId)).toBe("your message");
    expect(followUpTrigger({ kind: "exo_send", sourceId: siblingId }, parentConvId)).toStartWith(`a message from exo:${siblingId}`);
    expect(followUpTrigger({ kind: "subagent_completion", sourceId: "gc" }, parentConvId)).toBe("a report from its subagent exo:gc");
    expect(followUpTrigger({ kind: "chrono_hard_wake", sourceId: "w" }, parentConvId)).toBe("a wake it scheduled");
    expect(followUpTrigger({ kind: "chrono_wake", sourceId: "w" }, parentConvId)).toBe("a wake it scheduled");
    expect(followUpTrigger({ kind: "external_notification" }, parentConvId)).toBe("an external notification");
  });

  test("deduplicates the crash window after the parent accepted the notification", async () => {
    const parentConvId = conversation("dedupe-parent");
    const childConvId = conversation("dedupe-child");
    const pending = beginLegacy({ convId: parentConvId }, childConvId, "finish", 300, 0);
    settlePendingSubagentNotifications(childConvId, { ok: true, blocks: [] });
    get(parentConvId)!.messages.push({
      role: "user",
      content: "notification",
      metadata: {
        startedAt: 400,
        endedAt: 400,
        model: "gpt-5.5",
        tokens: 0,
        subagentNotificationId: pending.id,
      },
    });

    const undelivered = beginLegacy({ convId: parentConvId }, conversation("dedupe-other"), "finish", 300, 0);
    settlePendingSubagentNotifications(undelivered.childConvId, { ok: true, blocks: [] });
    expect(mayHaveBeenDelivered(pending.id)).toBe(false);

    // The next daemon finds both records ready, and only the transcript knows which one was delivered.
    reloadPendingSubagentNotifications();
    expect(mayHaveBeenDelivered(pending.id)).toBe(true);
    await resolveUncertainNotifications();
    expect(listPendingSubagentNotifications().map(record => record.id)).toEqual([undelivered.id]);
    expect(mayHaveBeenDelivered(undelivered.id)).toBe(false);
  });
});
