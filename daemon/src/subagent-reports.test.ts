/**
 * Report contract 2 (docs/delegation-models.md): a child reports by messaging
 * its parent; its notice records are the safety net. Legacy records (no
 * contract) are pinned in subagent-notifications.test.ts.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { create, remove } from "./conversations";
import { DEFAULT_EFFORT } from "./messages";
import {
  beginPendingSubagentNotification,
  listPendingSubagentNotifications,
  markSubagentNotificationsAsked,
  markSubagentNotificationsReported,
  reloadPendingSubagentNotifications,
  resetPendingSubagentNotificationsForTest,
  settlePendingSubagentNotifications,
} from "./subagent-notifications";

const IDS: string[] = [];
function conversation(suffix: string): string {
  const id = `subagent-report-${suffix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  IDS.push(id);
  create(id, "openai", "gpt-5.5", suffix, DEFAULT_EFFORT, false, null);
  return id;
}
const done = (text: string) => ({ ok: true, blocks: [{ type: "text" as const, text }] });

beforeEach(resetPendingSubagentNotificationsForTest);
afterEach(() => {
  resetPendingSubagentNotificationsForTest();
  for (const id of IDS.splice(0)) remove(id);
});

describe("report contract 2", () => {
  test("new records owe a report for the task and for turns the parent asked for, not for other follow-ups", () => {
    const parent = conversation("parent");
    const child = conversation("child");
    expect(beginPendingSubagentNotification({ convId: parent }, child, "task", 1, 0)).toMatchObject({ contract: 2, owesReport: true });
    settlePendingSubagentNotifications(child, { ...done("x") });
    resetPendingSubagentNotificationsForTest();
    expect(beginPendingSubagentNotification({ convId: parent }, child, "status?", 2, 0, true, "your message", true)).toMatchObject({ owesReport: true });
    resetPendingSubagentNotificationsForTest();
    const wake = beginPendingSubagentNotification({ convId: parent }, child, "[wake]", 3, 0, true, "a wake it scheduled");
    expect(wake.contract).toBe(2);
    expect(wake.owesReport).toBeUndefined();
  });

  test("the safety net caps the work log like a result and says it was not written for the parent", () => {
    const parent = conversation("parent");
    const child = conversation("child");
    beginPendingSubagentNotification({ convId: parent, maxChars: 500 }, child, "task", 1, 0);
    const { ready } = settlePendingSubagentNotifications(child, done("x".repeat(20_000)));
    expect(ready).toHaveLength(1);
    const text = ready[0]!.text!;
    expect(text).toStartWith(`[notification] Subagent finished without a report: exo:${child}`);
    expect(text).toContain("not written for you");
    expect(text.length).toBeLessThan(1_500);
    expect(text).toContain("…");

    // The default cap is a result's (6000 characters).
    beginPendingSubagentNotification({ convId: parent }, child, "task", 2, 0);
    const next = settlePendingSubagentNotifications(child, done("y".repeat(20_000))).ready[0]!.text!;
    expect(next.length).toBeLessThan(7_000);
  });

  test("a non-child asked by exo message is told about as a conversation without a reply", () => {
    const asker = conversation("asker");
    const other = conversation("other");
    beginPendingSubagentNotification({ convId: asker }, other, "question", 1, 0, false, undefined, true);
    const text = settlePendingSubagentNotifications(other, done("Looked into it.")).ready[0]!.text!;
    expect(text).toStartWith(`[notification] Conversation finished without a reply: exo:${other}`);
  });

  test("reported and owed flags persist across a daemon restart", () => {
    const parent = conversation("parent");
    const child = conversation("child");
    beginPendingSubagentNotification({ convId: parent }, child, "task", 1, 0);
    markSubagentNotificationsReported(child, parent);
    reloadPendingSubagentNotifications();
    expect(listPendingSubagentNotifications({ childConvId: child })).toMatchObject([{ contract: 2, owesReport: true, reported: true }]);
    const settled = settlePendingSubagentNotifications(child, done("All done."));
    expect(settled.ready).toEqual([]);
    expect(settled.removed).toHaveLength(1);
    expect(listPendingSubagentNotifications({ childConvId: child })).toEqual([]);
  });

  test("a parent's question after a report asks again", () => {
    const parent = conversation("parent");
    const child = conversation("child");
    beginPendingSubagentNotification({ convId: parent }, child, "task", 1, 0);
    markSubagentNotificationsReported(child, parent);
    markSubagentNotificationsAsked(child, parent, 2);
    expect(listPendingSubagentNotifications({ childConvId: child })[0]).toMatchObject({ asked: true, owesReport: true });
    expect(listPendingSubagentNotifications({ childConvId: child })[0]!.reported).toBeFalsy();
  });

  test("migration: a legacy held report superseded by a new turn becomes a debt that turn carries", () => {
    const parent = conversation("parent");
    const child = conversation("child");
    beginPendingSubagentNotification({ convId: parent }, child, "task", 1, 0, true, undefined, false, 1);
    settlePendingSubagentNotifications(child, { ...done("Lane started."), awaitsWake: true, pendingWork: ["1 subagent (lane)"] });
    expect(listPendingSubagentNotifications({ childConvId: child, state: "held" })).toMatchObject([{ text: expect.stringContaining("Subagent replied") }]);
    const next = beginPendingSubagentNotification({ convId: parent }, child, "[lane done]", 2, 0, true, "a report from its subagent");
    expect(next).toMatchObject({ contract: 2, owesReport: true });
    expect(listPendingSubagentNotifications({ childConvId: child, state: "held" })).toEqual([]);
  });

  test("migration: a legacy running record still reports its final text", () => {
    const parent = conversation("parent");
    const child = conversation("child");
    beginPendingSubagentNotification({ convId: parent }, child, "task", 1, 0, true, undefined, false, 1);
    // A report by message doesn't touch it: that turn began under the old contract.
    markSubagentNotificationsReported(child, parent);
    const text = settlePendingSubagentNotifications(child, done("Final answer.")).ready[0]!.text!;
    expect(text).toStartWith(`[notification] Subagent completed: exo:${child}`);
    expect(text).toContain("Final answer.");
  });
});
