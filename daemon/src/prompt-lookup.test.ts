import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConversation, createStoredUserMessage, type Conversation } from "./messages";
import { SqliteConversationStore } from "./sqlite-conversation-store";

const HOUR = 3_600_000;
const START = Date.UTC(2026, 0, 1);
const roots: string[] = [];
const stores: SqliteConversationStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A prompt an hour, each with a queue id, an automation and a notification id, answered in two rounds with a tool call between. */
function chat(prompts: number, startedAt = (n: number) => START + n * HOUR): { store: SqliteConversationStore; conv: Conversation } {
  const root = mkdtempSync(join(tmpdir(), "exo-prompt-lookup-"));
  roots.push(root);
  const store = new SqliteConversationStore({ path: join(root, "store.sqlite3") });
  stores.push(store);
  const conv = createConversation("chat", "anthropic", "claude-opus-5-6", START);
  for (let n = 0; n < prompts; n++) {
    const at = startedAt(n);
    const reply = { startedAt: at, endedAt: at + 1000, model: conv.model, tokens: 1 };
    conv.messages.push(
      createStoredUserMessage(`task ${n}`, conv.model, at, undefined, {
        queueEntryId: `queue-${n}`, subagentNotificationId: `notice-${n}`,
        automation: { kind: "background_task_completion", sourceId: `task-${n}` },
      }),
      { role: "assistant", content: [{ type: "tool_use", id: `call-${n}`, name: "chrono", input: {} }], metadata: reply },
      { role: "user", content: [{ type: "tool_result", tool_use_id: `call-${n}`, content: "done" }], metadata: null },
      { role: "assistant", content: [{ type: "text", text: `answer ${n}` }], metadata: reply },
    );
  }
  store.save(conv);
  return { store, conv };
}

test("every delivery is found by its id, however old, with the time it is known from and without", () => {
  const { store } = chat(60);
  for (let n = 0; n < 60; n++) {
    const at = START + n * HOUR;
    // The id was made before its message was delivered, sometimes long before.
    for (const search of [{}, { since: at }, { since: at - 5 * HOUR }, { since: 0 }]) {
      expect(store.hasMessageMetadata("chat", { queueEntryId: `queue-${n}` }, search)).toBe(true);
      expect(store.hasMessageMetadata("chat", { subagentNotificationId: `notice-${n}` }, search)).toBe(true);
      expect(store.hasMessageMetadata("chat", { "automation.kind": "background_task_completion", "automation.sourceId": `task-${n}` }, search)).toBe(true);
    }
    expect(store.hasMessageMetadata("chat", { startedAt: at }, { since: at })).toBe(true);
    expect(store.hasUserTask("chat", at, `task ${n}`)).toBe(true);
    expect(store.hasUserTask("chat", at, "another task")).toBe(false);
    expect(store.completedTaskText("chat", at)).toEqual([`answer ${n}`]);
    expect(store.hasToolBlock("chat", "tool_use", `call-${n}`, "chrono")).toBe(true);
    expect(store.hasToolBlock("chat", "tool_use", `call-${n}`, "bash")).toBe(false);
  }
  for (const search of [{}, { since: START + 59 * HOUR }, { since: START }]) {
    expect(store.hasMessageMetadata("chat", { queueEntryId: "queue-60" }, search)).toBe(false);
    expect(store.hasMessageMetadata("chat", { "automation.kind": "daemon_restart", "automation.sourceId": "task-3" }, search)).toBe(false);
  }
  expect(store.hasUserTask("chat", START + 1, "task 0")).toBe(false);
  expect(store.completedTaskText("chat", START + 1)).toBeNull();
  expect(store.hasToolBlock("chat", "tool_use", "call-60")).toBe(false);
});

test("legacy task progress, a later interruption and a replayed answer stay distinct on disk", () => {
  const { store, conv } = chat(1);
  const final = conv.messages.pop()!;
  store.save(conv);
  expect(store.completedTaskText("chat", START, "task")).toBeNull();
  conv.messages.push(final);
  store.save(conv);
  expect(store.completedTaskText("chat", START, "task")).toEqual(["answer 0"]);
  conv.messages.push({ role: "system", content: "✗ Daemon restarted", metadata: null });
  store.save(conv);
  expect(store.completedTaskText("chat", START, "task")).toBeNull();
  conv.messages.push({ ...final, metadata: { ...final.metadata!, startedAt: START + 500, subagentTaskResult: "task" } });
  store.save(conv);
  expect(store.completedTaskText("chat", START, "task")).toEqual(["answer 0"]);
  expect(store.completedTaskText("chat", START, "other")).toBeNull();
});

test("a prompt is found behind ones stored with an earlier time: a clock set back, or messages sent late", () => {
  // The clock goes back nine minutes after prompt 20, for good.
  const back = chat(60, n => START + n * 1000 - (n > 20 ? 9 * 60_000 : 0)).store;
  expect(back.hasMessageMetadata("chat", { queueEntryId: "queue-20" }, { since: START + 20_000 })).toBe(true);
  // More than a page of prompts were written a day before they could be sent.
  const late = chat(40, n => START + n * HOUR - (n >= 20 ? 24 * HOUR : 0)).store;
  expect(late.hasMessageMetadata("chat", { queueEntryId: "queue-19" }, { since: START + 19 * HOUR })).toBe(true);
});

test("prompts stored without a time do not end the search", () => {
  const { store, conv } = chat(1);
  for (let n = 0; n < 40; n++) conv.messages.push({ role: "user", content: `old ${n}`, metadata: null });
  store.save(conv);
  expect(store.hasMessageMetadata("chat", { queueEntryId: "queue-0" }, { since: START })).toBe(true);
});

test("a system notice at the prompt's time is not the prompt", () => {
  const { store, conv } = chat(1);
  const at = START + 5 * HOUR;
  conv.messages.push({ role: "user", content: "task 5", metadata: { ...conv.messages[0].metadata!, queueEntryId: undefined, startedAt: at, system: true } });
  store.save(conv);
  expect(store.hasMessageMetadata("chat", { startedAt: at }, { since: at })).toBe(false);
  expect(store.hasUserTask("chat", at, "task 5")).toBe(false);
});

test("even an exhaustive miss reads no reply or tool metadata", () => {
  const { store } = chat(400);
  store.db.query("UPDATE messages SET metadata_json='{' WHERE is_real_user=0").run();
  const since = START + 399 * HOUR;
  expect(store.hasMessageMetadata("chat", { queueEntryId: "none" }, { since })).toBe(false);
  expect(store.hasUserTask("chat", since + 1, "none")).toBe(false);
  expect(store.completedTaskText("chat", since + 1)).toBeNull();
  expect(store.hasMessageMetadata("chat", { queueEntryId: "none" })).toBe(false);
});

test("a recent receipt avoids old prompts, but a clock hint cannot prove a miss through damaged history", () => {
  const { store } = chat(400);
  store.db.query("UPDATE messages SET metadata_json='{' WHERE is_real_user=1 AND sequence<?").run(4 * 380);
  const since = START + 399 * HOUR;
  expect(store.hasMessageMetadata("chat", { queueEntryId: "queue-399" }, { since })).toBe(true);
  expect(store.hasUserTask("chat", since, "task 399")).toBe(true);
  expect(store.completedTaskText("chat", since)).toEqual(["answer 399"]);
  // An older row could be the receipt. Treating the miss as conclusive can send a second copy.
  expect(() => store.hasMessageMetadata("chat", { queueEntryId: "none" })).toThrow();
  expect(() => store.hasMessageMetadata("chat", { queueEntryId: "none" }, { since })).toThrow();
  expect(() => store.hasUserTask("chat", since + 1, "none")).toThrow();
  expect(() => store.completedTaskText("chat", since + 1)).toThrow();
});
