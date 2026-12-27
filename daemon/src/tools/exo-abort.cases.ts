import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync } from "node:fs";
import { chronoInternalsForTest, chronoSaved, deferChronoSleep } from "../chrono-service";
import * as conversations from "../conversations";
import { diskSettled } from "../disk-queue";
import { createExocortexToolRuntime } from "../exocortex-tool-runtime";
import { sqliteConversationStorePath } from "../persistence";
import { liveTurnsPath } from "../restart-markers";
import { journalLiveTurns } from "../restart-recovery";
import { refuseWrites, stopDisk } from "../slow-disk-test-helper";
import { setRestartRecoverableJobsListener } from "../streaming";
import { beginPendingSubagentNotification, pendingSubagentNotificationsPath, removePendingSubagentNotificationsForConversation } from "../subagent-notifications";

const path = sqliteConversationStorePath();

function setup() {
  const runtime = createExocortexToolRuntime({
    server: { broadcast() {}, sendToSubscribers() {}, hasSubscribers: () => false } as never,
    runTurn: async () => { throw new Error("unexpected turn"); },
  });
  const parent = conversations.generateId(), child = conversations.generateId();
  for (const id of [parent, child]) conversations.create(id, "openai", "gpt-6.3-astra");
  conversations.setSubagentPolicy(child, { parentConversationId: parent, allowEdits: true, parentSystemInstructions: "", depth: 1 });
  return { parent, child, runtime };
}

test.each(["slow", "inline refusal", "queue refused", "notice refused", "journal refused", "delivery suspended"])(
  "abort is durable before the caller hears success (%s)", async mode => {
    const { parent, child, runtime } = setup();
    const controller = new AbortController();
    setRestartRecoverableJobsListener(journalLiveTurns);
    beginPendingSubagentNotification({ convId: parent }, child, "assignment", Date.now(), 1);
    conversations.setActiveJob(child, controller, Date.now());
    await conversations.pushQueuedMessage(child, "robot", "next-turn", undefined, null, undefined, "auto", undefined, { kind: "exo_send", sourceId: parent });
    await conversations.pushQueuedMessage(child, "typed", "message-end", undefined, null, undefined, "human");
    const notices = pendingSubagentNotificationsPath(), journal = liveTurnsPath();
    await Promise.all([diskSettled(notices), diskSettled(journal)]);
    // Read as another process would, without making the daemon flush any of its queues.
    const stored = () => {
      const db = new Database(path, { readonly: true });
      const mentionsChild = (file: string) => existsSync(file) && readFileSync(file, "utf8").includes(child);
      try {
        const queue = db.query<{ id: string }, []>("SELECT id FROM queued_messages ORDER BY id").all().map(row => row.id);
        return { notices: mentionsChild(notices), journal: mentionsChild(journal), queue };
      } finally { db.close(); }
    };
    expect(stored()).toEqual({ notices: true, journal: true, queue: ["auto", "human"] });
    const disk = mode === "slow" ? await stopDisk(path) : undefined;
    if (mode === "delivery suspended") conversations.suspendQueuedMessageDelivery(child);
    const blocked = mode === "notice refused" ? notices : mode === "journal refused" ? journal : undefined;
    if (blocked) {
      renameSync(blocked, blocked + ".saved");
      mkdirSync(blocked);
    }
    if (mode === "inline refusal") conversations.setMessageQueuePersistenceFailureForTest(new Error("queue refused"));
    let restore = mode === "inline refusal" ? () => conversations.setMessageQueuePersistenceFailureForTest(null)
      : blocked ? () => { rmdirSync(blocked); renameSync(blocked + ".saved", blocked); }
      : mode === "queue refused" ? refuseWrites(path, "DELETE ON queued_messages", "1") : undefined;
    try {
      const aborted = Promise.withResolvers<void>();
      controller.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      let acknowledged = false;
      const stop = runtime.execute({ abort: child }, parent).then(reply => { acknowledged = true; return reply; });
      await Promise.race([aborted.promise, stop]);
      expect(controller.signal.aborted).toBe(true);
      expect(conversations.getQueuedMessageById("auto")).toBeUndefined();
      expect(conversations.getQueuedMessageById("human")?.text).toBe("typed");
      expect(conversations.queuedMessageDelivered("auto", undefined)).toBe(true);
      if (disk) {
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(acknowledged).toBe(false);
        disk.release();
      }
      const reply = await stop;
      expect(reply.isError, reply.output).toBe(!!restore);
      if (restore) {
        const stillBlocked = await runtime.execute({ abort: child }, parent);
        expect(stillBlocked.isError, stillBlocked.output).toBe(true);
        restore();
        restore = undefined;
        const retry = await runtime.execute({ abort: child }, parent);
        expect(retry.isError, retry.output).toBe(false);
      }
      expect(stored()).toEqual({ notices: false, journal: false, queue: ["human"] });
    } finally {
      disk?.release();
      restore?.();
      conversations.resumeQueuedMessageDelivery(child);
      conversations.clearActiveJob(child);
      setRestartRecoverableJobsListener(null);
      removePendingSubagentNotificationsForConversation(child);
      for (const id of [child, parent]) conversations.remove(id);
      await conversations.allStored();
    }
  });

test("aborting a suspended child retries a refused sleep cancellation", async () => {
  const { parent, child, runtime } = setup();
  const toolCallId = "suspended-child";
  conversations.appendMessages(child, [{
    role: "assistant", metadata: null,
    content: [{ type: "tool_use", id: toolCallId, name: "chrono", input: { action: "sleep", duration: "10m" } }],
  }]);
  expect(deferChronoSleep({ conversationId: child, toolCallId, startedAt: Date.now(), durationMs: 600_000 }).error).toBeUndefined();
  await chronoSaved();
  const file = chronoInternalsForTest.statePath();
  expect(readFileSync(file, "utf8")).toContain(child);
  renameSync(file, file + ".saved");
  mkdirSync(file);
  try {
    const stop = await runtime.execute({ abort: child }, parent);
    expect(stop.isError, stop.output).toBe(true);
  } finally {
    rmdirSync(file);
    renameSync(file + ".saved", file);
  }
  const retry = await runtime.execute({ abort: child }, parent);
  expect(retry.isError, retry.output).toBe(false);
  expect(readFileSync(file, "utf8")).not.toContain(child);
  for (const id of [child, parent]) conversations.remove(id);
});
