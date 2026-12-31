import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackgroundTaskRecovery } from "./background-task-recovery";
import { backgroundTaskRecordPath, writeBackgroundTaskRecord } from "./background-task-state";
import { cancelChronoSchedule, chronoInternalsForTest, createChronoSchedule, startChronoService } from "./chrono-service";
import { deliveryEpoch } from "./direct-send";
import { getExocortexToolRuntime } from "./exocortex-tool-runtime";
import { createHandler, setQueuePumpDelayForTest } from "./handler";
import * as convStore from "./conversations";
import * as loader from "./conversation-loader";
import * as orchestrator from "./orchestrator";
import {
  enqueueExternalNotificationSoftWake, listPendingExternalNotificationSoftWakes,
  resetExternalNotificationSoftWakesForTest, startExternalNotificationSoftWakeService,
} from "./external-notification-soft-wakes";
import { registerExternalNotificationSource, resetExternalNotificationsForTest, subscribeExternalNotification } from "./external-notifications";
import { LineSplitter } from "./line-splitter";
import { pagedUserFingerprint } from "./message-fingerprint";
import { createStoredUserMessage, voiceMarker, type StoredMessage } from "./messages";
import * as persistence from "./persistence";
import type { Command } from "./protocol";
import { recoverInterruptedStreams } from "./restart-recovery";
import * as titlegen from "./titlegen";
import { DaemonServer, type ConnectedClient } from "./server";
import {
  beginPendingSubagentNotification, listPendingSubagentNotifications, mayHaveBeenDelivered, notificationDeliveryFailed,
  readSubagentProgress, reloadPendingSubagentNotifications, resetPendingSubagentNotificationsForTest, resolveUncertainNotifications, retargetSubagentNotifications, settlePendingSubagentNotifications,
} from "./subagent-notifications";

// What only a chat's old prompts say is read in a worker: they come from disk, a second or more.

const LONG_AGO = Date.now() - 3_600_000;
const events: Array<Record<string, any>> = [];
const server = new DaemonServer("unused", () => {});
const handle = createHandler(server);
const client = {
  id: "c", lines: new LineSplitter(), capabilities: new Set(), subscriptions: new Set(),
  socket: { destroyed: false, write: (line: string) => events.push(JSON.parse(line)) } as unknown as Socket,
} as ConnectedClient;
const onMainThread = (["hasMessageMetadata", "hasUserTask", "completedTaskReply"] as const).map(name => spyOn(persistence, name));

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
const queuedIn = (convId: string) => convStore.getQueuedMessages(convId).map(entry => entry.id);
const until = async (done: () => boolean) => { for (let i = 0; i < 1000 && !done(); i++) await Bun.sleep(5); expect(done()).toBe(true); };
/** What happens to a chat once the worker has read the answer about it, just before the one who asked gets it. */
const whileRead = new Map<string, () => unknown>();
const ask = loader.askStoreOffThread;
spyOn(loader, "askStoreOffThread").mockImplementation((async (question: never, args: [string]) => {
  const answer = await ask(question, args as never);
  const action = whileRead.get(args[0]);
  whileRead.delete(args[0]);
  if (action) await action();
  return answer;
}) as never);
const queue = (convId: string, queueId: string, createdAt = LONG_AGO) =>
  handle(client, { type: "queue_message", reqId: queueId, queueId, convId, text: queueId, timing: "message-end", createdAt } as Command);

test("a cold full snapshot resolves each reused provider call ID independently", () => {
  const messages = ["first", "second"].flatMap((content, i): StoredMessage[] => [
    prompt(content, LONG_AGO + i),
    { role: "assistant", content: [{ type: "tool_use", id: "call_0", name: "read", input: {} }], metadata: null },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_0", content }], metadata: null },
  ]);
  const id = cold(...messages);
  const results = convStore.getRenderSnapshot(id)!.entries.flatMap(entry => entry.type === "ai"
    ? entry.blocks.flatMap(block => block.type === "tool_result" ? [block.output] : []) : []);
  expect(results).toEqual(["first", "second"]);
});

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

test.each(["full", "exited", "changed", "hash", "replay", "stopped", "permanent"])(
  "a cold queue admission only retries a transient worker failure (%s)", async mode => {
    const task = "already here";
    const id = cold(prompt(task, LONG_AGO)), peer = cold(prompt("peer", LONG_AGO));
    const key = crypto.randomUUID(), other = crypto.randomUUID();
    const retry = mode !== "permanent" && mode !== "stopped";
    const send = orchestrator.orchestrateSendMessage, replay = orchestrator.orchestrateReplayConversation;
    const load = loader.loadConversationOffThread;
    const read = spyOn(loader, "loadConversationOffThread").mockImplementation((...args) => {
      if (args[0] !== id || mode === "changed" || mode === "hash") return load(...args);
      if (mode === "permanent") throw new Error("stored message failed verification");
      if (mode === "full") {
        // Keep the actual worker busy through this tick, without 128 real chats.
        fills = Array.from({ length: 128 }, (_, n) => load(`absent-${n}`).catch(() => null));
        return load(...args);
      }
      const waiting = load(...args);
      if (mode === "stopped") convStore.clearStreamHandoff(id);
      loader.stopConversationLoader("Conversation loader exited");
      return waiting;
    });
    let prepares = 0;
    const prepare = loader.prepareArchiveHashes;
    const hashing = spyOn(loader, "prepareArchiveHashes").mockImplementation(async (...args) => {
      if (mode === "hash" && ++prepares === 2) throw new Error("Transcript changed during off-thread hashing");
      return prepare(...args);
    });
    const adopt = persistence.adoptLoadedConversation;
    const adoption = spyOn(persistence, "adoptLoadedConversation").mockImplementation(result =>
      mode === "changed" && result.conversation.id === id ? false : adopt(result));
    let fills: Promise<unknown>[] = [], attempts = 0, atPeer = 0, shift = 0;
    let failed: orchestrator.AssistantTurnOutcome | undefined;
    const delivered: string[] = [];
    const now = Date.now;
    const clock = spyOn(Date, "now").mockImplementation(() => now() + shift);
    const publish = (queueId: string) => {
      if (queueId === other) {
        atPeer = attempts;
        shift = 6_000; // Only after the unrelated chat got through the backoff.
      }
      convStore.removeDeliveredMessages([queueId]);
      delivered.push(queueId);
      return { ok: true, blocks: [], tokens: 0, durationMs: 1, endedAt: Date.now(), notificationsSettled: true };
    };
    const admission = spyOn(orchestrator, "orchestrateSendMessage").mockImplementation(async (...args) => {
      if (args[3] === id && ++attempts === 1) {
        if (mode === "hash") args[6] = { ...args[6], streamMessageFn: async () => { throw new Error("unexpected dispatch"); } };
        return failed = await send(...args);
      }
      return publish(args[8]!.queueEntryId!);
    });
    const resume = spyOn(orchestrator, "orchestrateReplayConversation").mockImplementation(async (...args) => {
      if (++attempts === 1) return failed = await replay(...args);
      return publish(key);
    });
    const broadcast = spyOn(server, "broadcast");
    setQueuePumpDelayForTest(1);
    try {
      if (mode === "replay") {
        beginPendingSubagentNotification({ convId: peer }, id, task, LONG_AGO, 0);
        await convStore.pushGlobalIdleQueuedMessage(id, "/replay", undefined, {
          id: key, waitTarget: { type: "conversation", convId: id, label: "child" }, command: { name: "/replay" },
        });
      } else {
        await queue(id, key);
        expect(events.find(event => event.reqId === key)?.type).toBe("ack");
      }
      await until(() => !!failed && !convStore.isStreaming(id));
      await Promise.all(fills);
      if (mode === "full") expect(failed!.error).toContain("Conversation loader queue is full");
      if (mode === "changed") expect(failed!.error).toContain("kept changing");
      if (mode === "hash") {
        expect(failed!.error).toContain("Transcript changed");
        expect(convStore.get(id)!.messages.some(message => message.role === "system" && String(message.content).includes("Transcript changed"))).toBe(false);
      }
      if (mode === "replay") expect(listPendingSubagentNotifications({ childConvId: id })).toMatchObject([{ state: "running" }]);
      await convStore.queuedChangesStored();
      expect(!!convStore.getQueuedMessageById(key)).toBe(retry);
      expect(persistence.loadQueuedMessages().some(entry => entry.id === key)).toBe(retry);
      const notices = broadcast.mock.calls.map(([event]) => event).filter(event => event.type === "queue_notice");
      expect(notices).toHaveLength(retry ? 0 : 1);
      await queue(peer, other);
      await until(() => delivered.length === (retry ? 2 : 1));
      expect(atPeer).toBe(1);
      expect(delivered).toEqual(retry ? [other, key] : [other]);
    } finally {
      setQueuePumpDelayForTest(null);
      clock.mockRestore();
      admission.mockRestore();
      resume.mockRestore();
      hashing.mockRestore();
      read.mockRestore();
      adoption.mockRestore();
      broadcast.mockRestore();
    }
  },
);

test.each(["pressure", "provider error", "stop", "replacement", "assignment", "restart",
  "persistent", "persistent child", "persistent child write error", "newer marker", "later prompt", "later stop"])(
  "restart keeps the original cold admission while retrying a transient load (%s)", async mode => {
    const journal = await import("./restart-markers");
    const recovery = await import("./restart-recovery");
    const lifecycle = await import("./daemon-lifecycle");
    const { removePendingSubagentNotificationsForConversation } = await import("./subagent-notifications");
    const id = cold(prompt("owner", LONG_AGO)), peer = cold(prompt("another", LONG_AGO));
    await convStore.getAsync(peer);
    const child = mode.startsWith("persistent child") || mode === "assignment";
    const refusedWrite = mode === "persistent child write error";
    const temporary = `${journal.interruptedStreamsPath()}.${process.pid}.tmp`;
    const report = spyOn(server, "sendToSubscribers");
    const pending = child && beginPendingSubagentNotification({ convId: peer }, id, "assignment", LONG_AGO + 1, 0);
    convStore.suspendQueuedMessageDelivery(peer);
    const turns = new Map([[id, { turnId: "original" }]]);
    if (mode === "pressure") turns.set(peer, { turnId: "peer" });
    journal.writeInterruptedTurns(turns);
    const release = Promise.withResolvers<void>();
    const now = Date.now;
    let shift = 0, reads = 0, full = false;
    const clock = spyOn(Date, "now").mockImplementation(() => now() + shift);
    let fills: Promise<unknown>[] = [];
    const load = loader.loadConversationOffThread;
    const refuse = mode.startsWith("persistent") || mode.startsWith("later") || mode === "newer marker" || mode === "restart";
    const reader = spyOn(loader, "loadConversationOffThread").mockImplementation(async (...args) => {
      if (args[0] !== id || ++reads > 2) return load(...args);
      if (reads === 1) {
        if (mode === "pressure") {
          fills = Array.from({ length: 128 }, (_, n) => load(`absent-${n}`).catch(() => null));
          try { return await load(...args); }
          catch (error) { full = String(error).includes("queue is full"); throw error; }
        }
        throw new Error("Conversation loader exited");
      }
      await release.promise;
      if (refuse) throw new Error("Conversation loader timed out");
      return load(...args);
    });
    const runs: string[] = [];
    const results = new Map<string, orchestrator.AssistantTurnOutcome>();
    const callbacks = (convId: string, ext: orchestrator.OrchestrationCallbacks): orchestrator.OrchestrationCallbacks => ({
      ...ext, onHeaders() {}, onComplete() {},
      streamMessageFn: async () => {
        runs.push(convId);
        if (mode === "provider error") throw new Error("Conversation loader exited");
        return {
          text: "resumed", thinking: "", stopReason: "stop",
          blocks: [{ type: "text", text: "resumed" }], toolCalls: [], inputTokens: 1, outputTokens: 1,
        };
      },
    });
    const replay = orchestrator.orchestrateReplayConversation, send = orchestrator.orchestrateSendMessage;
    const resume = spyOn(orchestrator, "orchestrateReplayConversation").mockImplementation(async (...args) => {
      args[5] = callbacks(args[3], args[5]);
      const outcome = await replay(...args);
      results.set(args[3], outcome);
      return outcome;
    });
    const restore = spyOn(orchestrator, "orchestrateSendMessage").mockImplementation(async (...args) => {
      args[6] = callbacks(args[3], args[6]);
      const outcome = await send(...args);
      results.set(args[3], outcome);
      return outcome;
    });
    const stop = { type: "abort", convId: id, expectedTurnId: "original", reason: "user" } as const;
    try {
      expect(recoverInterruptedStreams(server)).toEqual([...turns.keys()]);
      const token = convStore.getStreamHandoffToken(id);
      await until(() => reads >= 2 || results.has(id));
      expect(reads).toBe(2);
      expect(convStore.getStreamHandoffToken(id)).toBe(token);
      expect(convStore.getStreamTurnId(id)).toBe("original");
      if (mode === "pressure") {
        await Promise.all(fills);
        expect(full).toBe(true);
        await until(() => results.has(peer));
        expect(runs).toEqual([peer]);
      }
      if (mode === "stop") await handle(client, stop);
      if (mode === "replacement") {
        convStore.clearStreamHandoff(id);
        convStore.tryBeginStreamHandoff(id, Date.now(), "successor");
      }
      if (mode === "assignment") {
        removePendingSubagentNotificationsForConversation(id);
        beginPendingSubagentNotification({ convId: peer }, id, "new assignment", LONG_AGO + 2, 0);
      }
      if (mode === "restart") {
        lifecycle.beginDaemonShutdown("restart");
        await recovery.prepareCatchableShutdownForReplay(0);
      }
      if (mode === "newer marker") journal.writeInterruptedTurns(new Map([[id, { turnId: "new" }]]));
      if (refusedWrite) mkdirSync(temporary);
      if (refuse) shift = 10_000; // The loader timed out beyond the admission budget.
      release.resolve();
      await until(() => results.has(id) || (refusedWrite && !convStore.isStreaming(id)));
      if (mode === "replacement") expect(convStore.getStreamTurnId(id)).toBe("successor");
      if (mode === "assignment") {
        expect(listPendingSubagentNotifications({ childConvId: id })).toMatchObject([{ state: "running", task: "new assignment" }]);
        expect(convStore.get(id)!.messages).toHaveLength(1);
      }
      if (mode === "restart") expect(results.get(id)?.shutdownRefused).toBe(true);
      if (mode === "provider error") expect(results.get(id)?.ok).toBe(false);
      expect(runs).toEqual(mode === "pressure" ? [peer, id] : mode === "provider error" ? [id] : []);
      const marker = journal.readInterruptedTurns().get(id);
      if (refuse && !refusedWrite) expect(marker?.turnId).toBe(mode === "newer marker" ? "new" : "original");
      else expect(marker).toBeUndefined();
      if (mode === "later prompt") {
        convStore.setActiveJob(id, new AbortController(), Date.now());
        recovery.journalLiveTurns([id]);
        expect(journal.readInterruptedTurns().has(id)).toBe(false);
      }
      if (mode === "later stop") {
        expect(recovery.acceptStreamStop(stop)).toBe(true);
        expect(journal.readInterruptedTurns().get(id)?.stopped).toBe(true);
      }
      if (mode.startsWith("persistent")) {
        if (pending) {
          if (refusedWrite) {
            rmSync(temporary, { recursive: true, force: true });
            expect(report.mock.calls.some(([chat, event]) => chat === id && event.type === "error" && event.message.includes("restart record"))).toBe(true);
          } else expect(marker?.verifyTask?.id).toBe(pending.id);
          expect(listPendingSubagentNotifications({ childConvId: id })).toMatchObject([{ state: "running" }]);
        }
        results.clear();
        // Give completed children a real destination. An unauthenticated idle
        // parent schedules a retry that can inspect the next test's receipts.
        if (pending) convStore.setActiveJob(peer, new AbortController(), Date.now());
        expect(recoverInterruptedStreams(server)).toEqual([id]);
        await until(() => results.has(id));
        expect(results.get(id)?.ok).toBe(true);
        expect(runs).toEqual([id]);
        expect(journal.readInterruptedTurns().has(id)).toBe(false);
        if (pending) {
          expect(convStore.get(id)!.messages.filter(m => m.content === "assignment")).toHaveLength(1);
          await convStore.queuedChangesStored();
          expect(convStore.listInternalQueuedMessages().some(entry => entry.subagentNotificationId === pending.id)).toBe(true);
        }
      }
    } finally {
      release.resolve();
      if (mode === "restart") recovery.acceptStreamStop(stop);
      lifecycle.resetDaemonShutdownModeForTest();
      if (refusedWrite) rmSync(temporary, { recursive: true, force: true });
      report.mockRestore();
      reader.mockRestore();
      resume.mockRestore();
      restore.mockRestore();
      clock.mockRestore();
      convStore.clearStreamHandoff(id);
      convStore.clearActiveJob(id);
      convStore.clearActiveJob(peer);
      convStore.resumeQueuedMessageDelivery(peer);
      journal.clearInterruptedStreamIds();
      journal.clearLiveTurns();
    }
  },
);

test.each(["create", "another draft", "retry", "refusal", "restored", "app"])(
  "a queued draft and other creates cannot claim the same conversation (%s)", async mode => {
    const apps = await import("./app-registry");
    const wait = cold(prompt("dependency", LONG_AGO)), id = `${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
    const key = crypto.randomUUID(), retry = mode === "retry" || mode === "refusal";
    const titles = spyOn(titlegen, "startTitleGeneration").mockReturnValue(false);
    const writing = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const store = persistence.saveQueuedMessages;
    const save = spyOn(persistence, "saveQueuedMessages");
    convStore.setActiveJob(wait, new AbortController(), Date.now());
    setQueuePumpDelayForTest(1);
    const draft = {
      type: "queue_message", queueId: key, convId: id, text: "only for draft", timing: "message-end", reqId: "first",
      source: "global-idle", target: "new-conversation", provider: "openai", model: "gpt-5.6-sol",
      waitTarget: { type: "conversation", convId: wait, label: "wait" },
    } as const;
    try {
      if (mode === "app") {
        // An app has registered this conversation, before the chat itself exists.
        await apps.registerAppConversation({
          convId: id, app: "draft-test", lifetime: "ephemeral", createdAt: LONG_AGO, lastActivityAt: LONG_AGO,
          system: { text: "", base: "none" }, builtin: [], appTools: [],
        });
        await handle(client, draft);
        expect(events.find(event => event.reqId === "first")?.type).toBe("error");
        expect(convStore.hasConversation(id)).toBe(false);
        expect(convStore.getQueuedMessageById(key)).toBeUndefined();
        return;
      }
      let first: Promise<void | string> | undefined;
      let blocker: string | undefined;
      if (mode === "restored") {
        // Hold the global FIFO ahead of a draft stored just before a crash.
        blocker = (await convStore.pushGlobalIdleQueuedMessage(wait, "first", undefined, { waitTarget: draft.waitTarget })).id;
        await convStore.pushGlobalIdleQueuedMessage(id, draft.text, undefined, {
          id: key, target: draft.target, provider: draft.provider, model: draft.model, waitTarget: draft.waitTarget,
        });
        convStore.loadQueuedMessagesFromDisk();
      } else {
        save.mockImplementationOnce(async entries => {
          writing.resolve();
          await release.promise;
          if (mode === "refusal") throw new Error("enqueue refused");
          await store(entries);
        });
        first = handle(client, draft).catch((error: Error) => error.message);
        await writing.promise;
      }
      const second = handle(client, mode === "create" || mode === "restored" ? {
        type: "new_conversation", convId: id, title: "another chat", provider: "openai", model: "gpt-6.1-sol", reqId: "second",
      } : {
        ...draft, reqId: "second", ...(retry ? {} : { queueId: crypto.randomUUID(), text: "other", model: "gpt-6.1-sol" }),
      });
      if (!retry) await second;
      const early = convStore.hasConversation(id);
      release.resolve();
      expect(await first).toBe(mode === "refusal" ? "enqueue refused" : undefined);
      await second;
      expect(early).toBe(false);
      if (blocker) {
        convStore.removeQueuedMessageById(blocker);
        await until(() => convStore.hasConversation(id));
      }
      expect(events.filter(event => event.reqId === "second" && event.type !== "conversation_created")
        .map(event => event.type)).toEqual([retry ? "ack" : "error"]);
      expect(convStore.get(id)?.model).toBe(draft.model);
      expect(titles).toHaveBeenCalledTimes(1);
      await convStore.queuedChangesStored();
      expect(persistence.loadQueuedMessages().map(entry => entry.text)).toEqual([draft.text]);
    } finally {
      release.resolve();
      save.mockRestore();
      titles.mockRestore();
      convStore.clearActiveJob(wait);
      if (mode === "app") apps.removeAppConversationRecord(id);
      setQueuePumpDelayForTest(null);
    }
  },
);

for (const kind of ["ordinary", "draft", "timed draft", "missing target"] as const) {
  test.each(["stored", "refused"])("the idle pump respects a %s change while timed peers keep moving (" + kind + ")", async mode => {
    const draft = kind === "draft" || kind === "timed draft";
    const pull = kind === "missing target";
    const wait = cold(prompt("dependency", LONG_AGO)), peer = cold(prompt("peer", LONG_AGO));
    const id = draft ? `${Date.now()}-${crypto.randomUUID().slice(0, 6)}` : cold(prompt("original", LONG_AGO));
    const key = crypto.randomUUID(), refused = mode === "refused";
    const waitTarget = { type: "conversation" as const, convId: wait, label: "target" };
    const writing = Promise.withResolvers<void>(), commit = Promise.withResolvers<void>();
    const saveQueued = persistence.saveQueuedMessages;
    const save = spyOn(persistence, "saveQueuedMessages");
    const titles = spyOn(titlegen, "startTitleGeneration").mockReturnValue(false);
    const broadcast = spyOn(server, "broadcast");
    const loaderCall = loader.loadConversationOffThread;
    let peerRead = false, attempts = 0;
    const load = spyOn(loader, "loadConversationOffThread").mockImplementation((...args) => {
      if (args[0] === peer) {
        peerRead = true;
        throw new Error("Conversation loader queue is full");
      }
      if (args[0] !== id) return loaderCall(...args);
      attempts++;
      throw new Error("stored message failed verification");
    });
    convStore.setActiveJob(wait, new AbortController(), Date.now());
    convStore.suspendQueuedMessageDelivery(peer);
    setQueuePumpDelayForTest(1);
    try {
      await convStore.pushGlobalIdleQueuedMessage(peer, "due", undefined, {
        waitTarget: { type: "delay", delayMs: 1, label: "now" }, createdAt: LONG_AGO,
      });
      if (pull) await convStore.pushGlobalIdleQueuedMessage(id, "held", undefined, { id: key, waitTarget });
      save.mockImplementationOnce(async entries => {
        writing.resolve();
        await commit.promise;
        if (refused) throw new Error("write refused");
        await saveQueued(entries);
      });
      const command: Command = pull ? {
        type: "unqueue_message", queueId: key, requirePresent: true, reqId: key,
      } : {
        type: "queue_message", queueId: key, convId: id, text: "held", timing: "message-end", reqId: key,
        ...(draft ? {
          source: "global-idle", target: "new-conversation", provider: "openai", model: "gpt-5.6-sol",
          waitTarget: kind === "draft" ? waitTarget : { type: "delay", delayMs: 3_600_000, label: "later" },
        } as const : {}),
      };
      const reply = handle(client, command).catch((error: Error) => error.message);
      expect(await Promise.race([writing.promise.then(() => true), reply.then(() => false)])).toBe(true);
      if (pull) expect(convStore.remove(wait)).toBe(true);
      convStore.resumeQueuedMessageDelivery(peer);
      await until(() => peerRead && !convStore.isStreaming(peer));
      expect(convStore.getQueuedMessageById(key)?.text).toBe("held");
      expect(attempts).toBe(0);
      expect(convStore.hasConversation(id)).toBe(!draft);
      expect(titles).not.toHaveBeenCalled();
      commit.resolve();
      expect(await reply).toBe(refused ? "write refused" : undefined);
      if (!draft) await until(() => !convStore.getQueuedMessageById(key));
      await convStore.queuedChangesStored();
      expect(events.find(event => event.reqId === key && event.type === "ack") !== undefined).toBe(!refused);
      expect(events.some(event => event.type === "conversation_created" && event.convId === id)).toBe(draft && !refused);
      expect(convStore.hasConversation(id)).toBe(!draft || !refused);
      expect(titles).toHaveBeenCalledTimes(draft && !refused ? 1 : 0);
      expect(attempts).toBe(kind === "ordinary" && !refused ? 1 : 0);
      const notices = broadcast.mock.calls.map(([event]) => event).filter(event => event.type === "queue_notice" && event.queueId === key);
      expect(notices).toHaveLength(!draft && (pull ? refused : !refused) ? 1 : 0);
      expect(persistence.loadQueuedMessages().some(entry => entry.id === key)).toBe(draft && !refused);
    } finally {
      commit.resolve();
      save.mockRestore();
      load.mockRestore();
      titles.mockRestore();
      broadcast.mockRestore();
      convStore.clearActiveJob(wait);
      convStore.resumeQueuedMessageDelivery(peer);
      setQueuePumpDelayForTest(null);
    }
  });
}

test.each(["strict", "refused", "edit", "stored", "image", "timing", "unchanged", "still invalid", "stopped", "legacy"])(
  "a cold refusal cannot consume a pending pullback or replacement (%s)", async mode => {
    const id = cold(prompt("original", LONG_AGO)), key = crypto.randomUUID();
    const reading = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const writing = Promise.withResolvers<void>(), commit = Promise.withResolvers<void>();
    const loaderCall = loader.loadConversationOffThread;
    const attempts: string[] = [];
    const load = spyOn(loader, "loadConversationOffThread").mockImplementation(async (...args) => {
      if (args[0] !== id) return loaderCall(...args);
      attempts.push(convStore.getQueuedMessageById(key)!.text);
      reading.resolve();
      await release.promise;
      if (attempts.length > 1 && mode !== "still invalid") throw new Error("Conversation loader queue is full");
      throw new Error("stored message failed verification");
    });
    const saveQueued = persistence.saveQueuedMessages;
    const save = spyOn(persistence, "saveQueuedMessages");
    const broadcast = spyOn(server, "broadcast");
    const pull = mode === "strict" || mode === "refused" || mode === "legacy";
    const retry = ["edit", "stored", "image", "timing", "still invalid"].includes(mode);
    const text = ["unchanged", "image", "timing"].includes(mode) ? "before" : "replacement";
    const timing = mode === "timing" ? "next-turn" : "message-end";
    const images = mode === "image" ? [{ mediaType: "image/png" as const, base64: "AA==", sizeBytes: 1 }] : undefined;
    const retained = retry && mode !== "still invalid";
    setQueuePumpDelayForTest(1);
    try {
      await convStore.pushQueuedMessage(id, "before", "message-end", undefined, undefined, undefined, key, LONG_AGO);
      await reading.promise;
      save.mockImplementationOnce(async entries => {
        writing.resolve();
        await commit.promise;
        if (mode === "refused") throw new Error("write refused");
        await saveQueued(entries);
      });
      const change = handle(client, pull ? {
        type: "unqueue_message", queueId: key, ...(mode !== "legacy" ? { requirePresent: true } : {}), reqId: "change",
      } : {
        type: "update_queued_message", queueId: key, text, timing, images, reqId: "change",
      }).catch((error: Error) => error.message);
      await writing.promise;
      if (mode === "stored") {
        commit.resolve();
        await change;
      }
      if (mode === "stopped") await handle(client, { type: "abort", convId: id, reqId: "stop", reason: "user" });
      release.resolve();
      await until(() => !convStore.isStreaming(id));
      if (mode !== "legacy" && mode !== "stored") expect(convStore.getQueuedMessageById(key)?.text).toBe("before");
      commit.resolve();
      expect(await change).toBe(mode === "refused" ? "write refused" : undefined);
      if (mode !== "refused") expect(events.find(e => e.reqId === "change")?.type).toBe("ack");
      await until(() => retained ? attempts.length >= 2 && !convStore.isStreaming(id) : !convStore.getQueuedMessageById(key));
      await convStore.queuedChangesStored();
      expect(attempts).toEqual(retry ? ["before", text] : ["before"]);
      const row = persistence.loadQueuedMessages().find(entry => entry.id === key);
      if (retained) expect(row).toMatchObject({ text, timing, ...(images ? { images } : {}) });
      else expect(row).toBeUndefined();
      const notices = broadcast.mock.calls.map(([event]) => event).filter(event => event.type === "queue_notice" && event.queueId === key);
      expect(notices).toHaveLength(retained || mode === "strict" || mode === "legacy" ? 0 : 1);
    } finally {
      release.resolve();
      commit.resolve();
      broadcast.mockRestore();
      save.mockRestore();
      load.mockRestore();
      setQueuePumpDelayForTest(null);
    }
  },
);

test.each(["stored", "refused", "stopped", "stopped refusal"])(
  "a late pullback or reconnect cannot repeat a queued replay (%s)", async mode => {
    const id = cold(prompt("original", LONG_AGO)), key = crypto.randomUUID();
    const command = {
      type: "queue_message", queueId: key, convId: id, text: "/replay", timing: "message-end",
      source: "global-idle", command: { name: "/replay" }, waitTarget: { type: "conversation", convId: id, label: "here" },
    } as const;
    const writing = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const save = persistence.saveQueuedMessages;
    const writer = spyOn(persistence, "saveQueuedMessages");
    const original = orchestrator.orchestrateReplayConversation;
    let provider = 0, attempts = 0, finished = false;
    const replay = spyOn(orchestrator, "orchestrateReplayConversation").mockImplementation(async (...args) => {
      attempts++;
      args[5] = { ...args[5], streamMessageFn: async () => {
        provider++;
        return { text: "ok", thinking: "", stopReason: "stop", blocks: [{ type: "text", text: "ok" }],
          toolCalls: [], inputTokens: 1, outputTokens: 1 };
      } };
      try { return await original(...args); }
      finally { finished = true; }
    });
    convStore.suspendQueuedMessageDelivery(id);
    setQueuePumpDelayForTest(1);
    try {
      await handle(client, { ...command, reqId: "enqueue" });
      writer.mockImplementationOnce(async entries => {
        writing.resolve();
        await release.promise;
        if (mode === "refused" || mode === "stopped refusal") throw new Error("command removal refused");
        await save(entries);
      });
      convStore.resumeQueuedMessageDelivery(id);
      await writing.promise;
      const pull = handle(client, { type: "unqueue_message", queueId: key, requirePresent: true, reqId: "pull" });
      if (mode.startsWith("stopped")) await handle(client, { type: "abort", convId: id, reason: "user", reqId: "stop" });
      expect(events.some(event => event.reqId === "pull")).toBe(false);
      release.resolve();
      await pull;
      expect(events.find(event => event.reqId === "pull")?.type).toBe(mode === "refused" ? "ack" : "error");
      await until(() => finished && !convStore.isStreaming(id));
      await handle(client, { ...command, reqId: "retry" });
      expect(events.find(event => event.reqId === "retry")?.type).toBe("ack");
      await convStore.queuedChangesStored();
      expect(convStore.getQueuedMessageById(key)).toBeUndefined();
      expect(persistence.loadQueuedMessages().some(entry => entry.id === key)).toBe(false);
      expect(attempts).toBe(1);
      expect(provider).toBe(mode === "stored" ? 1 : 0);
    } finally {
      release.resolve();
      replay.mockRestore();
      writer.mockRestore();
      convStore.resumeQueuedMessageDelivery(id);
      setQueuePumpDelayForTest(null);
    }
  },
);

test.each(["transient", "verification", "unstarted", "legacy", "saving", "refused", "still present"])(
  "queued replay settles the child after an early load failure only if the command still stands (%s)", async mode => {
    const task = "original";
    const id = cold(prompt(mode === "unstarted" ? "previous" : task, LONG_AGO));
    const parent = cold(prompt("parent", LONG_AGO));
    const pending = beginPendingSubagentNotification({ convId: parent }, id, task, LONG_AGO, 0);
    convStore.setActiveJob(parent, new AbortController(), Date.now());
    convStore.suspendQueuedMessageDelivery(parent);
    const ready = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const loaderCall = loader.loadConversationOffThread;
    const load = spyOn(loader, "loadConversationOffThread").mockImplementation(async (...args) => {
      if (args[0] !== id) return loaderCall(...args);
      ready.resolve();
      await release.promise;
      throw new Error(mode === "transient" ? "Conversation loader queue is full" : "stored message failed verification");
    });
    const key = crypto.randomUUID();
    const saving = Promise.withResolvers<void>(), allowSave = Promise.withResolvers<void>();
    const stored = persistence.saveQueuedMessages;
    const save = spyOn(persistence, "saveQueuedMessages");
    const gated = mode === "saving" || mode === "refused";
    const withdrawn = mode !== "still present" && mode !== "refused";
    setQueuePumpDelayForTest(1);
    try {
      await convStore.pushGlobalIdleQueuedMessage(id, "/replay", undefined, {
        id: key, waitTarget: { type: "conversation", convId: id, label: "child" }, command: { name: "/replay" },
      });
      await ready.promise;
      if (gated) save.mockImplementationOnce(async entries => {
        saving.resolve();
        await allowSave.promise;
        if (mode === "refused") throw new Error("queue save refused");
        await stored(entries);
      });
      const pull = mode === "still present" ? undefined : handle(client, {
        type: "unqueue_message", queueId: key, ...(mode !== "legacy" ? { requirePresent: true } : {}), reqId: "pull",
      }).catch((error: Error) => error);
      if (gated) await saving.promise;
      else await pull;
      release.resolve();
      await until(() => !convStore.isStreaming(id));
      if (gated) {
        expect(listPendingSubagentNotifications({ childConvId: id })[0]?.state).toBe("running");
        allowSave.resolve();
        if (mode === "refused") expect(await pull).toBeInstanceOf(Error);
        else await pull;
      }
      if (withdrawn) expect(events.find(e => e.reqId === "pull")?.type).toBe("ack");
      await until(() => !convStore.getQueuedMessageById(key));
      expect(listPendingSubagentNotifications({ childConvId: id })).toMatchObject([
        { id: pending.id, state: withdrawn ? "running" : "ready" },
      ]);
      await convStore.queuedChangesStored();
      expect(convStore.listInternalQueuedMessages().some(entry => entry.subagentNotificationId === pending.id)).toBe(!withdrawn);
    } finally {
      release.resolve();
      allowSave.resolve();
      load.mockRestore();
      save.mockRestore();
      convStore.clearActiveJob(parent);
      convStore.resumeQueuedMessageDelivery(parent);
      setQueuePumpDelayForTest(null);
    }
  },
);

test("taking back an entry while its reconnect retry is still being looked up", async () => {
  const id = cold(prompt("before", LONG_AGO - 1));
  const retry = Promise.withResolvers<void>();
  whileRead.set(id, () => { whileRead.set(id, () => retry.promise); });
  const first = queue(id, "duplicate"), again = queue(id, "duplicate");
  await first;
  const cancel = handle(client, { type: "unqueue_message", reqId: "cancel", queueId: "duplicate" } as Command);
  retry.resolve();
  await Promise.all([again, cancel]);
  expect(events.filter(e => e.type === "ack").map(e => e.reqId).sort()).toEqual(["cancel", "duplicate", "duplicate"]);
  expect(queuedIn(id)).toEqual([]);
  expect(persistence.loadQueuedMessages().map(entry => entry.id)).not.toContain("duplicate");
});

test("without its worker the main thread looks it up itself", async () => {
  const key = crypto.randomUUID();
  const id = cold(prompt("sent once", LONG_AGO + 1, key));
  const resent = queue(id, key);
  loader.stopConversationLoader();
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

const scripted: orchestrator.OrchestrationCallbacks = {
  onHeaders() {}, onComplete() {},
  streamMessageFn: async () => ({
    text: "ok", thinking: "", stopReason: "stop", blocks: [{ type: "text", text: "ok" }],
    toolCalls: [], inputTokens: 1, outputTokens: 1,
  }),
};

test("a manual replay refuses a replaced last prompt without finishing an unadmitted task", async () => {
  const convId = cold(prompt("earlier owner", LONG_AGO));
  const parent = cold(prompt("delegate", LONG_AGO));
  beginPendingSubagentNotification({ convId: parent }, convId, "unadmitted", LONG_AGO + 2, 0);
  const pending = () => listPendingSubagentNotifications({ childConvId: convId, state: "running" });
  const [original] = pending();
  const send = orchestrator.orchestrateSendMessage;
  const turn = spyOn(orchestrator, "orchestrateSendMessage").mockImplementation(async (...args) => {
    args[6] = scripted;
    return send(...args);
  });
  try {
    await handle(client, {
      type: "replay_conversation", convId, startedAt: Date.now(), reqId: "stale-task", expectedLastUser: { index: 1 },
    });
    expect(turn).toHaveBeenCalledTimes(1);
    expect(events.find(e => e.reqId === "stale-task")).toMatchObject({ type: "error", message: expect.stringContaining("changed") });
    expect(convStore.get(convId)?.messages).toHaveLength(1);
    expect(pending().map(n => n.id)).toEqual([original.id]);
  } finally {
    turn.mockRestore();
  }
});

test.each(["replay_conversation", "compact_conversation", "trim_conversation"] as const)(
  "%s refuses a replaced last prompt without acting on it", async type => {
    const original = prompt("reviewed", LONG_AGO);
    const newer = prompt("replaced", LONG_AGO);
    const convId = cold(newer);
    const identity = (message: StoredMessage) => ({
      index: 0, startedAt: LONG_AGO, fingerprint: pagedUserFingerprint(convId, 0, message),
    });
    const issue = (expectedLastUser: ReturnType<typeof identity>, reqId: string) => handle(client, {
      type, reqId, convId, expectedLastUser, startedAt: Date.now(), mode: "messages", count: 1,
    } as Command);
    const outcomes: orchestrator.AssistantTurnOutcome[] = [];
    const method = type === "replay_conversation" ? "orchestrateReplayConversation" : "orchestrateCompactConversation";
    const originalTurn = orchestrator[method];
    const turn = spyOn(orchestrator, method).mockImplementation(async (...args) => {
      args[5] = scripted;
      const result = await originalTurn(...args);
      outcomes.push(result);
      return result;
    });
    try {
      await issue(identity(original), "stale");
      expect(events.find(e => e.reqId === "stale")).toMatchObject({ type: "error", message: expect.stringContaining("changed") });
      expect(convStore.get(convId)?.messages).toHaveLength(1);
      expect(convStore.isStreaming(convId)).toBe(false);
      await issue({ ...identity(newer), index: 1 }, "offset");
      expect(events.find(e => e.reqId === "offset")?.type).toBe("error");
      await issue(identity(newer), "fresh");
      if (type === "trim_conversation") {
        expect(events.find(e => e.reqId === "fresh")?.type).toBe("ack");
        expect(convStore.get(convId)?.messages).toHaveLength(0);
      } else {
        expect(outcomes.map(result => result.ok)).toEqual([false, false, true]);
      }
    } finally {
      turn.mockRestore();
    }
  },
);

test.each(["manual", "queued", "manual replacement", "queued replacement", "queued read failure", "queued reparent"])(
  "a %s replay checks whose task it read after a cold lookup", async mode => {
    const id = cold(prompt("earlier owner", LONG_AGO - 1)), parent = cold(prompt("delegate", LONG_AGO));
    const owner = cold(prompt("new parent", LONG_AGO));
    beginPendingSubagentNotification({ convId: parent }, id, "original", LONG_AGO, 0);
    const queueId = crypto.randomUUID();
    const broadcast = spyOn(server, "broadcast");
    const invoke = async () => {
      convStore.removeQueuedMessageById(queueId);
      return { ok: true, blocks: [], tokens: 0, durationMs: 1, endedAt: LONG_AGO + 1, notificationsSettled: true };
    };
    const call = spyOn(orchestrator, "orchestrateReplayConversation").mockImplementation(invoke);
    const send = spyOn(orchestrator, "orchestrateSendMessage").mockImplementation(invoke);
    const queued = mode.startsWith("queued");
    let cancelled = false;
    setQueuePumpDelayForTest(1);
    try {
      whileRead.set(id, async () => {
        if (mode === "queued reparent") {
          retargetSubagentNotifications(id, parent, owner, 1);
          return;
        }
        const stopped = await getExocortexToolRuntime(server)!.execute({ abort: id }, parent);
        cancelled = !stopped.isError && !listPendingSubagentNotifications({ childConvId: id }).length;
        if (mode.endsWith("replacement")) beginPendingSubagentNotification({ convId: parent }, id, "different", LONG_AGO + 3, 0);
        if (mode === "queued read failure") throw new Error("read failed");
      });
      if (queued) {
        await convStore.pushGlobalIdleQueuedMessage(id, "/replay", undefined, {
          id: queueId, waitTarget: { type: "conversation", convId: id, label: "child" }, command: { name: "/replay" },
        });
        await until(() => !convStore.getQueuedMessageById(queueId));
      } else await handle(client, { type: "replay_conversation", convId: id, startedAt: Date.now(), reqId: "manual" });
      expect(call).not.toHaveBeenCalled();
      if (mode === "queued reparent") {
        expect(send).toHaveBeenCalledTimes(1);
        expect(send.mock.calls[0][4]).toBe("original");
        expect(send.mock.calls[0][8]).toMatchObject({ subagentMaxDepth: 1, automation: { sourceId: owner } });
        return;
      }
      expect(cancelled).toBe(true);
      expect(send).not.toHaveBeenCalled();
      expect(listPendingSubagentNotifications({ childConvId: id }).map(record => record.task))
        .toEqual(mode.endsWith("replacement") ? ["different"] : []);
      const notice = queued ? broadcast.mock.calls.map(([event]) => event).find(event => event.type === "queue_notice")
        : events.find(event => event.type === "error" && event.reqId === "manual");
      expect(notice).toMatchObject({ message: expect.stringContaining("task changed") });
    } finally {
      setQueuePumpDelayForTest(null);
      broadcast.mockRestore();
      call.mockRestore();
      send.mockRestore();
    }
  },
);

test("an idle entry cannot move ahead of a replay already reading its child's task", async () => {
  const id = cold(prompt("task", LONG_AGO)), parent = cold(prompt("parent", LONG_AGO));
  beginPendingSubagentNotification({ convId: parent }, id, "task", LONG_AGO, 0);
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const order: string[] = [];
  const invoke = async (key: string) => {
    order.push(key);
    convStore.removeQueuedMessageById(key);
    return { ok: true, blocks: [], tokens: 0, durationMs: 1, endedAt: LONG_AGO + 1, notificationsSettled: true };
  };
  const replay = crypto.randomUUID(), next = crypto.randomUUID();
  const call = spyOn(orchestrator, "orchestrateReplayConversation").mockImplementation(() => invoke(replay));
  const send = spyOn(orchestrator, "orchestrateSendMessage").mockImplementation(() => invoke(next));
  convStore.suspendQueuedMessageDelivery(id);
  try {
    const waitTarget = { type: "conversation" as const, convId: id, label: "child" };
    await convStore.pushGlobalIdleQueuedMessage(id, "/replay", undefined, { id: replay, waitTarget, command: { name: "/replay" } });
    await convStore.pushGlobalIdleQueuedMessage(id, "next", undefined, { id: next, waitTarget });
    whileRead.set(id, () => { entered.resolve(); return resume.promise; });
    convStore.resumeQueuedMessageDelivery(id);
    await entered.promise;
    const error = await handle(client, { type: "move_queued_message", queueId: next, direction: "up", reqId: "ahead" })
      .then(() => null, error => error.message);
    resume.resolve();
    await until(() => order.length === 2);
    expect(order).toEqual([replay, next]);
    expect(error).toBe("This message is being delivered.");
  } finally {
    resume.resolve();
    convStore.resumeQueuedMessageDelivery(id);
    convStore.clearQueuedMessages(id);
    call.mockRestore();
    send.mockRestore();
  }
});

test.each(["direct", "queue"])("a %s receipt recognized after restart still counts after a trim and a second reconnect", async kind => {
  const key = crypto.randomUUID();
  const first = createStoredUserMessage(key, "gpt-6.1-sol", LONG_AGO, undefined,
    kind === "direct" ? { directSendId: key } : { queueEntryId: key });
  const id = cold(first, prompt("later", LONG_AGO + 1));
  const retry = async () => {
    events.length = 0;
    // Even if a broken receipt check misses, the test can never launch a model.
    convStore.beginStreamHandoff(id);
    try {
      if (kind === "queue") await queue(id, key);
      else await handle(client, { type: "send_message", reqId: key, convId: id, text: key, startedAt: LONG_AGO,
        acceptAck: true, directSendId: key });
      expect(events.find(e => e.reqId === key)?.type).toBe("ack");
      expect(queuedIn(id)).toEqual([]);
    } finally {
      convStore.clearQueuedMessages(id);
      convStore.clearStreamHandoff(id);
    }
  };
  await retry();
  await handle(client, { type: "trim_conversation", reqId: "trim", convId: id, mode: "messages", count: 1 });
  await convStore.saved(id);
  expect(events.find(e => e.reqId === "trim")?.type).toBe("ack");
  expect(convStore.get(id)!.messages.map(m => m.metadata?.startedAt)).toEqual([LONG_AGO + 1]);
  await retry();
});

test.each(["direct", "queue", "report", "started", "finished", "same clock"])(
  "a cold %s receipt survives an earlier client clock on later prompts", async kind => {
    const taskId = crypto.randomUUID();
    const first = createStoredUserMessage("task", "gpt-6.1-sol", LONG_AGO, undefined, {
      directSendId: kind === "direct" ? taskId : undefined,
      queueEntryId: kind === "queue" ? taskId : undefined,
      subagentNotificationId: kind === "report" ? taskId : undefined,
    });
    const answer: StoredMessage = {
      role: "assistant", content: [{ type: "text", text: "the result" }],
      metadata: { startedAt: LONG_AGO, endedAt: LONG_AGO + 1, model: "gpt-6.1-sol", tokens: 1, subagentTaskResult: taskId },
    };
    // Prompts are in delivery order. Client timestamps need not be in order.
    const delayed = Array.from({ length: 20 }, (_, i) => prompt("later", LONG_AGO - 3_600_000 + i));
    const id = cold(first, answer, ...delayed, ...(kind === "same clock" ? [prompt("new owner", LONG_AGO)] : []));
    if (kind === "direct") {
      convStore.beginStreamHandoff(id); // A missed receipt must not launch a provider.
      try {
        await handle(client, { type: "send_message", reqId: "retry", convId: id, text: "task", startedAt: LONG_AGO,
          acceptAck: true, directSendId: taskId });
        expect(events.find(e => e.reqId === "retry")?.type).toBe("ack");
      } finally { convStore.clearStreamHandoff(id); }
    } else if (kind === "queue") {
      convStore.suspendQueuedMessageDelivery(id);
      try {
        await queue(id, taskId);
        expect(convStore.getQueuedMessageById(taskId)).toBeUndefined();
        expect(events.find(e => e.type === "queue_updated")).toMatchObject({ messages: [], settledQueueIds: [taskId] });
      } finally {
        convStore.clearQueuedMessages(id);
        convStore.resumeQueuedMessageDelivery(id);
      }
    } else if (kind === "report") {
      expect(await convStore.askOffThread("hasMessageMetadata", id, { subagentNotificationId: taskId }, { since: LONG_AGO })).toBe(true);
    } else if (kind === "started") {
      expect(await convStore.askOffThread("hasUserTask", id, LONG_AGO, "task")).toBe(true);
    } else {
      expect(await convStore.askOffThread("completedTaskReply", id, LONG_AGO, taskId)).toMatchObject({ text: ["the result"] });
    }
    for (const read of onMainThread) expect(read).not.toHaveBeenCalled();
  },
);

test.each(["queue", "send"])("a fresh %s skips cold receipt reads only for its original daemon", async kind => {
  const id = cold(prompt("old one", LONG_AGO - 1));
  const prior = crypto.randomUUID();
  const make = (epoch?: string) => {
    const key = crypto.randomUUID();
    return kind === "queue"
      ? { type: "queue_message", reqId: key, queueId: key, convId: id, text: "new", timing: "message-end", deliveryEpoch: epoch } as const
      : { type: "send_message", reqId: key, acceptAck: true, directSendId: key,
        convId: id, text: "new", startedAt: LONG_AGO, deliveryEpoch: epoch } as const;
  };
  let reads = 0;
  const onRead = () => { reads++; whileRead.set(id, onRead); };
  whileRead.set(id, onRead);
  convStore.beginStreamHandoff(id);
  try {
    const first = make(deliveryEpoch);
    await handle(client, first);
    expect(events.find(e => e.reqId === first.reqId)?.type).toBe(kind === "queue" ? "ack" : "error");
    expect(reads).toBe(0);
    await handle(client, make(prior));
    expect(reads).toBe(1);
    await handle(client, make());
    expect(reads).toBe(2);
  } finally {
    whileRead.delete(id);
    convStore.clearQueuedMessages(id);
    convStore.clearStreamHandoff(id);
  }
});

test("a replay after restart matches its direct send, never another client at the same time", async () => {
  const message = createStoredUserMessage("one", "gpt-6.1-sol", LONG_AGO, undefined, { directSendId: "first" });
  const convId = cold(message);
  convStore.beginStreamHandoff(convId);
  try {
    const command = { type: "send_message", convId, text: "one", startedAt: LONG_AGO, acceptAck: true } as const;
    await handle(client, { ...command, reqId: "replay", directSendId: "first" });
    await handle(client, { ...command, reqId: "distinct", directSendId: "second" });
    expect(events.filter(e => e.type === "ack" || e.type === "error").map(e => [e.type, e.reqId])).toEqual([
      ["ack", "replay"], ["error", "distinct"],
    ]);
    expect(events.find(e => e.reqId === "distinct")?.message).toBe("Already streaming");
    for (const read of onMainThread) expect(read).not.toHaveBeenCalled();
  } finally {
    convStore.clearStreamHandoff(convId);
  }
});

test("a lost audio ack survives a restart and a switch to a text model", async () => {
  const id = crypto.randomUUID();
  const text = voiceMarker(id);
  const directSendId = crypto.randomUUID();
  const convId = cold(createStoredUserMessage(text, "gpt-6.3-astra", LONG_AGO, undefined, { directSendId }));
  const command = {
    type: "send_message", convId, text, startedAt: LONG_AGO, acceptAck: true,
    voiceClips: [{ id, base64: Buffer.from("RIFF0000WAVEtest").toString("base64"), transcript: "hello" }],
  } as const;
  for (const reqId of ["after-restart", "same-daemon", "new-send"]) {
    await handle(client, { ...command, voiceClips: [...command.voiceClips], reqId,
      directSendId: reqId === "new-send" ? crypto.randomUUID() : directSendId });
  }
  expect(events.filter(e => e.type === "ack" || e.type === "error").map(e => [e.type, e.reqId])).toEqual([
    ["ack", "after-restart"], ["ack", "same-daemon"], ["error", "new-send"],
  ]);
  expect(persistence.load(convId)!.messages).toHaveLength(1);
});

test("a direct send sent again after a restart is acknowledged, not run again, and those behind it wait for that", async () => {
  const id = cold(prompt("sent once", LONG_AGO), prompt("later", LONG_AGO + 1));
  // A readiness poll left over from an earlier test can start "behind"
  // during its save. Only the direct send should be able to start a turn here.
  convStore.suspendQueuedMessageDelivery(id);
  const again = handle(client, { type: "send_message", reqId: "again", convId: id, text: "sent once", startedAt: LONG_AGO, acceptAck: true } as Command);
  const behind = queue(id, "behind", Date.now() + 3_600_000);
  await Promise.all([again, behind]);
  expect(events.filter(event => event.type === "ack").map(event => event.reqId)).toEqual(["again", "behind"]);
  expect(convStore.isStreaming(id)).toBe(false);
  expect(convStore.getQueuedMessageById("behind")?.convId).toBe(id);
  expect(convStore.getSummary(id)!.messageCount).toBe(2);
  for (const read of onMainThread) expect(read).not.toHaveBeenCalled();
});

test("wakes: one delivered before the restart, one cancelled and one whose chat is deleted meanwhile are not queued, the others in order", async () => {
  const [id, cancelled, deleted] = [cold(prompt("p", LONG_AGO)), cold(prompt("p", LONG_AGO)), cold(prompt("p", LONG_AGO))];
  const due = Date.now() + 5_000;
  await startChronoService();
  const wake = (convId: string, at: number) =>
    createChronoSchedule({ ownerConversationId: convId, at: new Date(at).toISOString(), message: "wake" }).schedule!.id;
  const [first, second, third] = [wake(id, due), wake(id, due + 1), wake(id, due + 2)];
  const [toCancel, toDelete] = [wake(cancelled, due), wake(deleted, due)];
  convStore.appendMessages(id, [prompt("second", due, `${second}:${due + 1}`)]);
  convStore.flushAll();
  convStore.conversationCacheInternalsForTest.evictClean();
  whileRead.set(deleted, () => convStore.remove(deleted));
  whileRead.set(cancelled, () => expect(cancelChronoSchedule(toCancel).cancelled).toBeDefined());
  await chronoInternalsForTest.processPendingAndDue(due + 2);
  // The other chats' answers too: a read still under way would count in the next test.
  await until(() => queuedIn(id).length === 2 && whileRead.size === 0);
  await Bun.sleep(50);
  expect(queuedIn(id)).toEqual([`${first}:${due}`, `${third}:${due + 2}`]);
  expect(queuedIn(cancelled)).toEqual([]);
  expect(convStore.getQueuedMessageById(`${toDelete}:${due}`)).toBeUndefined();
  for (const read of onMainThread) expect(read).not.toHaveBeenCalled();
  chronoInternalsForTest.reset();
});

test("external wakes: one delivered before the restart is not queued again, nor one whose chat is deleted meanwhile", async () => {
  const [id, deleted] = [cold(prompt("p", LONG_AGO)), cold(prompt("p", LONG_AGO))];
  registerExternalNotificationSource({ toolName: "mail", id: "mail", label: "Mail" });
  const subscribe = (convId: string) => subscribeExternalNotification({
    convId, toolName: "mail", sourceId: "mail", delivery: "soft",
    softWake: { command: "exit 10", timeoutMs: 5_000, hardWake: { when: "failure", message: "Look.", includeOutput: false } },
  });
  const [mine, theirs] = [subscribe(id), subscribe(deleted)];
  const [before, next] = [await enqueueExternalNotificationSoftWake(mine, { eventId: "1", text: "one" }), await enqueueExternalNotificationSoftWake(mine, { eventId: "2", text: "two" })];
  const lost = await enqueueExternalNotificationSoftWake(theirs, { eventId: "3", text: "three" });
  convStore.appendMessages(id, [prompt("one", Date.now(), `${before.occurrenceId}:hard-wake`)]);
  convStore.flushAll();
  convStore.conversationCacheInternalsForTest.evictClean();
  whileRead.set(deleted, () => convStore.remove(deleted));
  startExternalNotificationSoftWakeService();
  await until(() => listPendingExternalNotificationSoftWakes().length === 0);
  expect(queuedIn(id)).toEqual([`${next.occurrenceId}:hard-wake`]);
  expect(convStore.getQueuedMessageById(`${lost.occurrenceId}:hard-wake`)).toBeUndefined();
  for (const read of onMainThread) expect(read).not.toHaveBeenCalled();
  resetExternalNotificationSoftWakesForTest();
  resetExternalNotificationsForTest();
});

test("commands that ended while the daemon was away are reported once, and their records kept until then", async () => {
  const directory = mkdtempSync(join(tmpdir(), "exo-cold-tasks-"));
  const reported = createStoredUserMessage("ended", "gpt-6.1-sol", LONG_AGO + 2, undefined, { automation: { kind: "background_task_completion", sourceId: "task-1" } } as never);
  const id = cold(prompt("p", LONG_AGO), reported), other = cold(prompt("p", LONG_AGO));
  const record = (n: number, convId: string) => {
    const path = backgroundTaskRecordPath(`task-${n}`, directory);
    writeBackgroundTaskRecord(path, {
      version: 1, state: "completed", taskId: `task-${n}`, ownerConversationId: convId, toolName: "bash", title: `${n}`, startedAt: LONG_AGO, backgroundedAt: LONG_AGO,
      originDaemonPid: process.pid + 1, runnerPid: 0, pid: 0, outputPath: join(directory, "output"), cwd: directory,
      completion: { endedAt: LONG_AGO + n, exitCode: 0, signal: null, byteTruncated: false },
    } as never);
    return path;
  };
  const paths = [record(1, id), record(2, id), record(3, other), record(4, id)];
  const completions: string[] = [];
  const recovery = new BackgroundTaskRecovery({ onConversationChanged() {}, onComplete: (_id, task) => { completions.push(task.taskId); } }, { directory });
  recovery.enableCompletionDelivery();
  expect(paths.every(path => existsSync(path))).toBe(true);
  recovery.scan(); // a look at them meanwhile changes nothing
  await until(() => !paths.some(path => existsSync(path)));
  expect(completions.sort()).toEqual(["task-2", "task-3", "task-4"]);
  for (const read of onMainThread) expect(read).not.toHaveBeenCalled();

  // Stopped while it asks: the next daemon reports it.
  const left = record(5, id);
  recovery.scan();
  recovery.stop();
  await Bun.sleep(100);
  expect(completions).toHaveLength(3);
  expect(existsSync(left)).toBe(true);
  rmSync(directory, { recursive: true, force: true });
});

test.each(["another receipt", "a child"])("a failed read of %s never bypasses another delivery check", async mode => {
  const parent = cold(prompt("parent", LONG_AGO)), child = cold(prompt("task", LONG_AGO));
  const another = cold(prompt("another", LONG_AGO)), other = cold(prompt("other", LONG_AGO));
  const record = beginPendingSubagentNotification({ convId: parent }, child, "task", LONG_AGO, 0);
  beginPendingSubagentNotification({ convId: another }, other, "other", LONG_AGO, 0);
  reloadPendingSubagentNotifications();
  const pause = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  const read = spyOn(convStore, "askOffThread").mockImplementation((async (question: string, id: string) => {
    if (question === "hasMessageMetadata" && id === parent) {
      entered.resolve();
      await pause.promise;
      return true;
    }
    if (id === (mode === "another receipt" ? another : other)) throw new Error("read failed");
    return false;
  }) as never);
  try {
    // Main falls back to synchronous task reads on an error. It must still
    // see that the first task reached its parent before replaying it.
    const startup = readSubagentProgress().catch(() => {}).then(() =>
      listPendingSubagentNotifications().some(item => item.id === record.id));
    await entered.promise;
    await new Promise<void>(done => setImmediate(done));
    pause.resolve();
    expect(await startup).toBe(false);
  } finally { pause.resolve(); read.mockRestore(); }
});

test("a refused receipt read waits for retry without losing other subagent progress", async () => {
  const parent = cold(prompt("parent", LONG_AGO)), child = cold(prompt("task", LONG_AGO)), other = cold(prompt("another", LONG_AGO));
  const { id } = beginPendingSubagentNotification({ convId: parent }, child, "task", LONG_AGO, 0);
  settlePendingSubagentNotifications(child, { ok: true, blocks: [] });
  notificationDeliveryFailed(id);
  const running = beginPendingSubagentNotification({ convId: parent }, other, "another", LONG_AGO, 0);
  const pause = Promise.withResolvers<void>(), failed = Promise.withResolvers<void>();
  whileRead.set(other, () => pause.promise);
  whileRead.set(parent, () => { throw new Error("worker stopped"); });
  onMainThread[0].mockImplementationOnce(() => { failed.resolve(); throw new Error("fallback failed"); });
  try {
    const startup = readSubagentProgress();
    await failed.promise;
    // The failure must already be handled while the other lookup waits.
    await new Promise<void>(done => setImmediate(done));
    pause.resolve();
    expect((await startup).get(running.id)).toEqual({ started: true, outcome: null });
    expect(mayHaveBeenDelivered(id)).toBe(true);
    await readSubagentProgress();
    expect(mayHaveBeenDelivered(id)).toBe(false);
  } finally { pause.resolve(); }
});

test("an old receipt lookup cannot clear a new notice failure", async () => {
  const parent = cold(prompt("parent", LONG_AGO)), child = cold(prompt("task", LONG_AGO));
  const { id } = beginPendingSubagentNotification({ convId: parent }, child, "task", LONG_AGO, 0);
  settlePendingSubagentNotifications(child, { ok: true, blocks: [] });
  notificationDeliveryFailed(id);
  const pause = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  whileRead.set(parent, () => { entered.resolve(); return pause.promise; });
  const earlier = resolveUncertainNotifications();
  try {
    await entered.promise;
    await resolveUncertainNotifications();
    expect(mayHaveBeenDelivered(id)).toBe(false);
    // A retry stored its prompt before losing the acknowledgement.
    await convStore.getAsync(parent);
    convStore.appendMessages(parent, [createStoredUserMessage("report", "gpt-6.1-sol", LONG_AGO + 1, undefined, { subagentNotificationId: id })]);
    await convStore.saved(parent);
    notificationDeliveryFailed(id);
    pause.resolve();
    await earlier;
    expect(mayHaveBeenDelivered(id)).toBe(true);
    await resolveUncertainNotifications();
    expect(listPendingSubagentNotifications({ childConvId: child })).toHaveLength(0);
  } finally { pause.resolve(); }
});

test("a report whose delivery failed after it was stored is not delivered again", async () => {
  const parent = cold(prompt("parent", LONG_AGO)), child = cold(prompt("task", LONG_AGO));
  const { id } = beginPendingSubagentNotification({ convId: parent }, child, "task", LONG_AGO, 0)!;
  settlePendingSubagentNotifications(child, { ok: true, blocks: [] });
  convStore.appendMessages(parent, [createStoredUserMessage("report", "gpt-6.1-sol", LONG_AGO + 1, undefined, { subagentNotificationId: id } as never)]);
  convStore.flushAll();
  convStore.conversationCacheInternalsForTest.evictClean();
  notificationDeliveryFailed(id);
  expect(mayHaveBeenDelivered(id)).toBe(true);
  await readSubagentProgress();
  expect(listPendingSubagentNotifications({ childConvId: child, state: "ready" })).toEqual([]);
  for (const read of onMainThread) expect(read).not.toHaveBeenCalled();
});

test.each(["same row", "another row"])("a failed boot receipt read for %s cannot return a delivered draft", async mode => {
  const key = crypto.randomUUID(), neighbour = crypto.randomUUID();
  const id = cold(prompt("sent", LONG_AGO + 1, key)), other = cold(prompt("other", LONG_AGO));
  for (const chat of [id, other]) convStore.setActiveJob(chat, new AbortController(), Date.now());
  const pause = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  const read = spyOn(convStore, "askOffThread").mockImplementation((async (_question: string, chat: string) => {
    if (chat === id) { entered.resolve(); await pause.promise; }
    if (chat === (mode === "same row" ? id : other)) throw new Error("receipt unavailable");
    return chat === id;
  }) as never);
  try {
    await convStore.pushQueuedMessage(id, "sent", "next-turn", undefined, null, undefined, key, LONG_AGO);
    await convStore.pushQueuedMessage(other, "waiting", "next-turn", undefined, null, undefined, neighbour, LONG_AGO);
    const checked = expect(convStore.dropDeliveredQueueEntries()).rejects.toThrow("receipt unavailable");
    await entered.promise;
    const pullback = handle(client, { type: "unqueue_message", queueId: key, requirePresent: true, reqId: "draft" });
    pause.resolve();
    await Promise.all([pullback, checked]);
    expect(events.find(event => event.reqId === "draft")?.type).toBe("error");
    const failed = mode === "same row" ? key : neighbour;
    await handle(client, { type: "update_queued_message", queueId: failed, text: "revision", timing: "next-turn", reqId: "edit" });
    expect(events.find(event => event.reqId === "edit")?.type).toBe("error");
    await convStore.queuedChangesStored();
    expect(persistence.loadQueuedMessages().map(entry => entry.text)).toEqual(mode === "same row" ? ["sent", "waiting"] : ["waiting"]);
    // The next startup verifies the row normally and releases a legitimate edit.
    read.mockRestore();
    convStore.loadQueuedMessagesFromDisk();
    await convStore.dropDeliveredQueueEntries();
    expect(convStore.getQueuedMessageById(key)).toBeUndefined();
    await handle(client, { type: "update_queued_message", queueId: neighbour, text: "revision", timing: "next-turn", reqId: "retry" });
    expect(events.find(event => event.reqId === "retry")?.type).toBe("ack");
  } finally {
    pause.resolve();
    read.mockRestore();
    for (const chat of [id, other]) convStore.clearActiveJob(chat);
  }
});

test.each(["sync", "async"])("a refused %s cleanup write cannot restore a delivered prompt", async mode => {
  const key = crypto.randomUUID();
  const id = cold(prompt("sent once", LONG_AGO + 1, key));
  convStore.setActiveJob(id, new AbortController(), Date.now());
  await convStore.pushQueuedMessage(id, "sent once", "message-end", undefined, undefined, undefined, key, LONG_AGO);
  await convStore.pushQueuedMessage(id, "waiting", "message-end");
  const fault = spyOn(persistence, "saveQueuedMessages").mockImplementationOnce(() => {
    const error = new Error("prompt stored, cleanup refused");
    if (mode === "sync") throw error;
    return Promise.reject(error);
  });
  try {
    const checked = await convStore.dropDeliveredQueueEntries();
    expect(convStore.getQueuedMessageById(key)).toBeUndefined();
    await handle(client, { type: "unqueue_message", reqId: key, queueId: key, requirePresent: true });
    expect(events.find(event => event.reqId === key)?.type).toBe("error");
    expect(checked).toBe(1);
    expect(convStore.getQueuedMessages(id).map(entry => entry.text)).toEqual(["waiting"]);
    expect(persistence.loadQueuedMessages().map(entry => entry.text)).toEqual(["waiting"]);
  } finally {
    fault.mockRestore();
    convStore.clearActiveJob(id);
  }
});

test.each(["edit", "pullback", "legacy", "replay", "move", "waiting"])("a restored entry is verified before a late %s", async mode => {
  const key = crypto.randomUUID();
  const id = cold(prompt("sent once", LONG_AGO + 1, mode === "waiting" ? undefined : key));
  const other = cold(prompt("unrelated", LONG_AGO));
  for (const chat of [id, other]) convStore.setActiveJob(chat, new AbortController(), Date.now());
  const pause = Promise.withResolvers<void>(), queried = Promise.withResolvers<void>();
  try {
    await convStore.pushQueuedMessage(id, "sent once", "message-end", undefined, undefined, undefined, key, LONG_AGO);
    whileRead.set(id, () => { queried.resolve(); return pause.promise; });
    const checked = convStore.dropDeliveredQueueEntries();
    await queried.promise;
    const request = mode === "edit" || mode === "waiting" ? { type: "update_queued_message", text: "revision", timing: "message-end" }
      : mode === "replay" ? { type: "queue_message", convId: id, text: "sent once", timing: "message-end", createdAt: LONG_AGO }
      : mode === "move" ? { type: "move_queued_message", direction: "up" }
      : { type: "unqueue_message", ...(mode === "pullback" ? { requirePresent: true } : {}) };
    const changed = handle(client, { ...request, queueId: key, reqId: "late" } as Command);
    await queue(other, "still-free");
    pause.resolve();
    await Promise.all([changed, checked]);
    await convStore.queuedChangesStored();
    expect(events.find(event => event.reqId === "late")?.type).toBe(["legacy", "replay", "waiting"].includes(mode) ? "ack" : "error");
    expect(queuedIn(id)).toEqual(mode === "waiting" ? [key] : []);
    expect(queuedIn(other)).toEqual(["still-free"]);
    expect(persistence.loadQueuedMessages().map(entry => entry.text)).toEqual(mode === "waiting" ? ["revision", "still-free"] : ["still-free"]);
  } finally {
    pause.resolve();
    for (const chat of [id, other]) convStore.clearActiveJob(chat);
  }
});

test("at the start, queued messages that are in their chats already are dropped, and no turn takes any before that is known", async () => {
  const id = cold(prompt("sent once", LONG_AGO + 1, "stored")), other = cold(prompt("p", LONG_AGO));
  for (const [convId, queueId] of [[id, "stored"], [id, "waiting"], [other, "alone"]] as const) {
    convStore.pushQueuedMessage(convId, queueId, "message-end", undefined, undefined, undefined, queueId, LONG_AGO);
  }
  const checked = convStore.dropDeliveredQueueEntries();
  expect([id, other].map(convStore.isQueuedMessageDeliverySuspended)).toEqual([true, true]);
  expect(await checked).toBe(1);
  expect([id, other].map(convStore.isQueuedMessageDeliverySuspended)).toEqual([false, false]);
  expect([queuedIn(id), queuedIn(other)]).toEqual([["waiting"], ["alone"]]);
  for (const read of onMainThread) expect(read).not.toHaveBeenCalled();
});

test("a chat nobody opened: what it may do is known without the database, also after it changed, and clients are not told", () => {
  const parent = cold(prompt("parent", LONG_AGO)), child = cold(prompt("task", LONG_AGO));
  const policy = { parentConversationId: parent, allowEdits: false, parentSystemInstructions: "long", depth: 1, taskLabel: "look" };
  convStore.setSubagentPolicy(child, policy);
  convStore.get(child)!.subagentMaxDepth = 1;
  convStore.appendMessages(child, [prompt("more", LONG_AGO + 1)]);
  convStore.flushAll();
  convStore.conversationCacheInternalsForTest.evictClean();
  const { parentSystemInstructions: _, ...kept } = policy;
  const expected = { provider: "openai", model: "gpt-6.1-sol", subagentMaxDepth: 1, subagentPolicy: kept } as const;
  expect(convStore.getCached(child)).toBeUndefined();
  expect(convStore.getPolicyMetadata(child)).toEqual(expected);
  expect(convStore.getPolicyMetadata(parent)).toEqual({ provider: "openai", model: "gpt-6.1-sol", subagentMaxDepth: null, subagentPolicy: null });
  expect(convStore.getPolicyMetadata("none")).toBeNull();
  // As the next daemon reads it.
  convStore.reloadStoreChanges([child], []);
  expect(convStore.getPolicyMetadata(child)).toEqual(expected);
  for (const row of [convStore.getSummary(child)!, convStore.listSummaries().find(({ id }) => id === child)!]) {
    expect(row.parentConversationId).toBe(parent);
    expect(JSON.parse(JSON.stringify(row))).not.toHaveProperty("policy");
  }
});
