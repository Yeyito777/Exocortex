import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import type { Socket } from "node:net";
import { createHandler } from "./handler";
import * as convStore from "./conversations";
import { stopConversationLoader } from "./conversation-loader";
import { LineSplitter } from "./line-splitter";
import { createStoredUserMessage, type StoredMessage } from "./messages";
import * as persistence from "./persistence";
import type { Command } from "./protocol";
import { recoverInterruptedStreams } from "./restart-recovery";
import { DaemonServer, type ConnectedClient } from "./server";
import { beginPendingSubagentNotification, readSubagentProgress, resetPendingSubagentNotificationsForTest } from "./subagent-notifications";

// What only a chat's old prompts say is read in a worker: they come from disk, a second or more.

const LONG_AGO = Date.now() - 3_600_000;
const events: Array<Record<string, any>> = [];
const server = new DaemonServer("unused", () => {});
const handle = createHandler(server);
const client = {
  id: "c", lines: new LineSplitter(), capabilities: new Set(), subscriptions: new Set(),
  socket: { destroyed: false, write: (line: string) => events.push(JSON.parse(line)) } as unknown as Socket,
} as ConnectedClient;
const onMainThread = (["hasMessageMetadata", "hasUserTask", "completedTaskText"] as const).map(name => spyOn(persistence, name));

beforeEach(() => { events.length = 0; for (const read of onMainThread) read.mockClear(); });
afterEach(() => { convStore.clearAllQueuedMessages(); resetPendingSubagentNotificationsForTest(); });

/** A chat with these messages, stored and no longer in memory. */
function cold(...messages: StoredMessage[]): string {
  const id = `cold-${crypto.randomUUID()}`;
  convStore.create(id, "openai", "gpt-6.1-sol", "cold");
  convStore.appendMessages(id, messages);
  convStore.flushAll();
  convStore.conversationCacheInternalsForTest.evictClean();
  return id;
}
const prompt = (text: string, startedAt: number, queueEntryId?: string) => createStoredUserMessage(text, "gpt-6.1-sol", startedAt, undefined, { queueEntryId });
const queue = (convId: string, queueId: string, createdAt = LONG_AGO) =>
  handle(client, { type: "queue_message", reqId: queueId, queueId, convId, text: queueId, timing: "message-end", createdAt } as Command);

test("a queued message sent again after a restart is not delivered twice, and the main thread reads nothing for it", async () => {
  const id = cold(prompt("before", LONG_AGO - 1), prompt("sent once", LONG_AGO + 1, "sent-once"));
  await queue(id, "sent-once");
  expect(events.map(event => event.type)).toEqual(["ack", "queue_updated"]);
  expect(events[1]).toMatchObject({ messages: [], settledQueueIds: ["sent-once"] });
  expect(convStore.getQueuedMessages(id)).toEqual([]);
  for (const read of onMainThread) expect(read).not.toHaveBeenCalled();
});

test("while one is looked up, those behind it keep their order, and taking it back finds it", async () => {
  const id = cold(prompt("before", LONG_AGO - 1));
  const first = queue(id, "first"), again = queue(id, "first"), taken = queue(id, "taken"), last = queue(id, "last");
  const unqueued = handle(client, { type: "unqueue_message", reqId: "unqueue", queueId: "taken" } as Command);
  await Promise.all([first, again, taken, last, unqueued]);
  expect(convStore.getQueuedMessages(id).map(entry => entry.id)).toEqual(["first", "last"]);
  expect(events.filter(event => event.type === "ack").map(event => event.reqId).sort()).toEqual(["first", "first", "last", "taken", "unqueue"]);
  for (const read of onMainThread) expect(read).not.toHaveBeenCalled();
});

test("without its worker the main thread looks it up itself", async () => {
  const id = cold(prompt("sent once", LONG_AGO + 1, "sent-once"));
  const resent = queue(id, "sent-once");
  stopConversationLoader();
  await resent;
  expect(convStore.getQueuedMessages(id)).toEqual([]);
  expect(onMainThread[0]).toHaveBeenCalledTimes(1);
});

test("at the start, how far the subagents had come is read in the workers", async () => {
  const parent = cold(prompt("parent", LONG_AGO));
  const answered = (text: string): StoredMessage => ({ role: "assistant", content: [{ type: "text", text }], metadata: { startedAt: LONG_AGO, endedAt: LONG_AGO + 5, model: "gpt-6.1-sol", tokens: 1 } });
  const done = cold(prompt("task", LONG_AGO), answered("the result"));
  const working = cold(prompt("task", LONG_AGO));
  const [first, second] = [done, working].map(child => beginPendingSubagentNotification({ convId: parent }, child, "task", LONG_AGO, 0)!);
  const progress = await readSubagentProgress();
  expect(progress.get(first!.id)).toEqual({ started: true, outcome: { ok: true, blocks: [{ type: "text", text: "the result" }] } });
  expect(progress.get(second!.id)).toEqual({ started: true, outcome: null });
  // What was read is all the recovery needs.
  convStore.beginStreamHandoff(working);
  expect(recoverInterruptedStreams(server, [], progress)).toEqual([]);
  for (const read of onMainThread) expect(read).not.toHaveBeenCalled();
  convStore.clearStreamHandoff(working);
});
