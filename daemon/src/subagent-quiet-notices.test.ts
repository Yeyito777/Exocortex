/**
 * Quiet parent notices (report contract 2: a child reports by exo message;
 * these notices are the safety net): a parent hears when a turn that owed it a
 * report (the task, a turn it asked for) ends without one, and when the child
 * fails or is stopped; a turn that messaged it, or owed nothing, sends nothing. A turn the parent
 * did not ask for that ends while the child still waits on its subagents, a
 * wake due soon or queued input is held, not sent (a wake hours away is not
 * mid-work: that turn's report goes out). The invariant: a child that stops
 * working never ends silently; its latest result reaches the parent exactly
 * once, also when what it waited on ends without waking it, and across a
 * daemon restart.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { diskSettled } from "./disk-queue";
import { clearInterruptedStreamIds, writeInterruptedTurns } from "./restart-markers";
import * as persistence from "./persistence";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as orchestrator from "./orchestrator";
import { cancelChronoSchedule, chronoInternalsForTest, createChronoSchedule } from "./chrono-service";
import { appendMessages, create, createFolder, deleteFolder, getQueuedMessages, getSummary, moveConversationToFolder, remove, removeQueuedMessageById, setSubagentPolicy } from "./conversations";
import { getConversationActivityCounts, resetConversationActivityForTest, setBackgroundTaskActive, setSubagentActive } from "./conversation-activity";
import { createStoredUserMessage } from "./messages";
import { clearActiveJob, setActiveJob } from "./streaming";
import {
  getQueuedMessageById, loadQueuedMessagesFromDisk, observeQueuedMessages, pushGlobalIdleQueuedMessage, pushQueuedMessage,
  queuedChangesStored, queuedMessageEdit, resumeQueuedMessageDelivery, suspendQueuedMessageDelivery,
} from "./message-queue";
import { getExocortexToolRuntime } from "./exocortex-tool-runtime";
import { invalidateCredentialsCache } from "./auth";
import { clearProviderAuth, saveProviderAuth } from "./store";
import {
  acknowledgeSubagentNotification, getSubagentNotificationRuntime, listPendingSubagentNotifications, pendingSubagentNotificationsPath, pendingSubagentNotificationsStored,
  mayHaveBeenDelivered, notificationDeliveryFailed, markSubagentNotificationsReported, readSubagentProgress, reloadPendingSubagentNotifications, resetPendingSubagentNotificationsForTest, resolveUncertainNotifications, settlePendingSubagentNotifications,
} from "./subagent-notifications";

/** Like real orchestration, an accepted turn removes its queue entry and acknowledges the notice it carries. */
const acceptTurn = async (...args: unknown[]) => {
  const options = args[8] as { queueEntryId?: string; subagentNotificationId?: string } | undefined;
  if (options?.queueEntryId) removeQueuedMessageById(options.queueEntryId);
  if (options?.subagentNotificationId) acknowledgeSubagentNotification(options.subagentNotificationId);
  return { ok: true, blocks: [], tokens: 0, durationMs: 0, endedAt: Date.now() };
};
const runRealTurn = orchestrator.orchestrateSendMessage;
const orchestrateSendMessage = mock(acceptTurn);
const idleTurn = mock(async () => ({ ok: true, blocks: [], tokens: 0, durationMs: 0, endedAt: Date.now() }));
let restoreOrchestrator: () => void;
const { createHandler: startHandler, setHeldNoticeTimingForTest, setQueuePumpDelayForTest } = await import("./handler");
const handlers = new Set<ReturnType<typeof startHandler>>();
function createHandler(server: Parameters<typeof startHandler>[0]) {
  const handler = startHandler(server);
  handlers.add(handler);
  const stop = handler.stop;
  handler.stop = () => {
    handlers.delete(handler);
    return stop();
  };
  return handler;
}
const { recoverInterruptedStreams } = await import("./restart-recovery");

const IDS: string[] = [];
const mkId = (prefix: string) => {
  const id = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  IDS.push(id);
  return id;
};
const server = () => ({
  sendTo: mock(() => {}), broadcast: mock(() => {}), sendToSubscribers: mock(() => {}),
  sendToSubscribersExcept: mock(() => {}), subscribe: mock(() => {}), unsubscribe: mock(() => {}), hasSubscribers: mock(() => false),
});
const text = (value: string) => ({ ok: true, blocks: [{ type: "text" as const, text: value }], tokens: 1, durationMs: 1, endedAt: Date.now() });
/** The notices a parent was sent, by text. */
const noticesTo = (convId: string) => (orchestrateSendMessage.mock.calls as unknown[][])
  .filter(call => call[3] === convId && String(call[4]).startsWith("[notification] Subagent"))
  .map(call => String(call[4]));
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !done(); i++) await Bun.sleep(2);
  expect(done()).toBe(true);
}

/** top → child → grandchild, the child running as its parent's task. */
function family() {
  const top = mkId("quiet-top");
  const child = mkId("quiet-child");
  const grandchild = mkId("quiet-grandchild");
  for (const id of [top, child, grandchild]) create(id, "openai", "gpt-5.4", id);
  setSubagentPolicy(child, { parentConversationId: top, allowEdits: true, parentSystemInstructions: "", depth: 1 });
  setSubagentPolicy(grandchild, { parentConversationId: child, allowEdits: true, parentSystemInstructions: "", depth: 2 });
  const s = server();
  const handle = createHandler(s as never);
  const runtime = getSubagentNotificationRuntime(s)!;
  runtime.begin({ convId: top }, child, "run the round", 1, 1, true);
  setSubagentActive(top, child, true, { title: "round", startedAt: 1 });
  return { top, child, grandchild, runtime, server: s, handle };
}
const held = (child: string) => listPendingSubagentNotifications({ childConvId: child, state: "held" });

beforeEach(() => {
  saveProviderAuth("openai", {
    tokens: { accessToken: "test-access", refreshToken: "test-refresh", expiresAt: Date.now() + 3_600_000, scopes: [], subscriptionType: "pro", rateLimitTier: null },
    profile: {
      accountUuid: "acct", email: "quiet@example.com", displayName: null, organizationUuid: null, organizationName: null,
      organizationType: null, organizationRole: null, workspaceRole: null,
    },
    updatedAt: new Date().toISOString(), source: "oauth", authMode: null, accountId: "acct", idToken: null,
  });
  invalidateCredentialsCache("openai");
  // A module mock can leave a cached handler calling the previous run's
  // dispatch mock. Bind this test's dispatches to the loaded module instead.
  const spies = [
    spyOn(orchestrator, "orchestrateSendMessage").mockImplementation(orchestrateSendMessage),
    spyOn(orchestrator, "orchestrateReplayConversation").mockImplementation(idleTurn),
    spyOn(orchestrator, "orchestrateCompactConversation").mockImplementation(idleTurn),
    spyOn(orchestrator, "orchestrateGoalCycle").mockImplementation(idleTurn),
  ];
  restoreOrchestrator = () => { for (const spy of spies) spy.mockRestore(); };
  orchestrateSendMessage.mockClear();
  resetPendingSubagentNotificationsForTest();
  resetConversationActivityForTest();
  setHeldNoticeTimingForTest({ sweepMs: 20, releaseDelayMs: 5 });
});
afterEach(async () => {
  for (const handler of handlers) await handler.stop();
  clearProviderAuth("openai");
  invalidateCredentialsCache("openai");
  setHeldNoticeTimingForTest(null);
  chronoInternalsForTest.reset();
  for (const id of IDS.splice(0)) {
    clearActiveJob(id);
    for (const entry of getQueuedMessages(id)) removeQueuedMessageById(entry.id);
    remove(id);
  }
  resetPendingSubagentNotificationsForTest();
  resetConversationActivityForTest();
  restoreOrchestrator();
});

describe("quiet subagent notices", () => {
  test("a failed restore after accepting queued /replay still reports the failure", async () => {
    const { child, top, handle } = family();
    setActiveJob(top, new AbortController(), Date.now());
    // Some terminal refusals accept the prompt and remove its queue entry,
    // but never install a stream that can run the finalizer.
    orchestrateSendMessage.mockImplementationOnce(async (...args) => {
      const accepted = await acceptTurn(...args);
      return { ...accepted, ok: false, error: "No hardware key" };
    });
    try {
      const { id } = await pushGlobalIdleQueuedMessage(child, "/replay", undefined, {
        command: { name: "/replay" }, waitTarget: { type: "conversation", convId: child, label: "child" },
      });
      await until(() => !getQueuedMessageById(id));
      expect(getQueuedMessages(top).map(entry => entry.text)).toEqual([expect.stringContaining("No hardware key")]);
      expect(getConversationActivityCounts(top).subagentCount).toBe(0);
    } finally {
      await handle.stop();
    }
  });

  test("an unreported task stays owed across turns; the parent hears once, with the latest work log", async () => {
    const { top, child, grandchild, runtime } = family();
    // The task's own prompt (an exo_send from the parent, admitted at the record's start) is not the parent asking.
    runtime.relayFollowUp!(child, { kind: "exo_send", sourceId: top }, "run the round", 1);
    setSubagentActive(child, grandchild, true, { title: "lane", startedAt: 2 });
    runtime.complete(child, text("Lane started."));
    expect(noticesTo(top)).toEqual([]);
    expect(held(child)).toHaveLength(1);
    // Still working: it stays in its parent's Tasks.
    expect(getConversationActivityCounts(top).subagentCount).toBe(1);

    // The lane's report wakes it; that turn replaces the held notice.
    setSubagentActive(child, grandchild, false);
    runtime.relayFollowUp!(child, { kind: "subagent_completion", sourceId: grandchild }, "[lane done]", 3);
    expect(held(child)).toEqual([]);
    runtime.complete(child, text("Round merged."));
    expect(noticesTo(top)).toHaveLength(1);
    expect(noticesTo(top)[0]).toStartWith(`[notification] Subagent finished without a report: exo:${child}`);
    expect(noticesTo(top)[0]).toContain("Work log:\nRound merged.");
    expect(noticesTo(top)[0]).not.toContain("Lane started.");
    expect(getConversationActivityCounts(top).subagentCount).toBe(0);
    // Nothing is left to send later.
    runtime.releaseHeld!();
    await Bun.sleep(30);
    expect(noticesTo(top)).toHaveLength(1);
  });

  test("a parent's question in the same tool-boundary batch as a background result still needs an answer", () => {
    const { top, child, runtime } = family();
    markSubagentNotificationsReported(child, top);
    runtime.complete(child, text("Original task reported."));
    // The owner started this turn. Its first automated input creates the
    // follow-up record. Both prompts in one drain can have the same timestamp.
    runtime.trackOwnerTurn!(child, 2);
    runtime.relayFollowUp!(child, { kind: "background_task_completion", sourceId: "job" }, "done", 3);
    runtime.relayFollowUp!(child, { kind: "exo_send", sourceId: top }, "status?", 3);
    runtime.complete(child, text("All clear."));
    expect(noticesTo(top)).toHaveLength(1);
    expect(noticesTo(top)[0]).toContain("All clear.");
  });

  test("a turn the parent's message started or joined owes it an answer even while the child still works", () => {
    const { top, child, grandchild, runtime } = family();
    setSubagentActive(child, grandchild, true, { title: "lane", startedAt: 2 });
    // Joined: the parent's message reached the running task turn at a tool boundary.
    runtime.relayFollowUp!(child, { kind: "exo_send", sourceId: top }, "status?", 2);
    runtime.complete(child, text("Two lanes left."));
    expect(noticesTo(top)).toHaveLength(1);
    expect(noticesTo(top)[0]).toStartWith(`[notification] Subagent finished without a report: exo:${child}`);
    expect(noticesTo(top)[0]).toContain("(still waiting on: 1 subagent");
    // Started: the parent's message woke the idle child.
    runtime.relayFollowUp!(child, { kind: "exo_send", sourceId: top }, "and now?", 3);
    runtime.complete(child, text("One lane left."));
    expect(noticesTo(top)).toHaveLength(2);
    // A sibling's message is not the parent asking: that turn owes nothing.
    runtime.relayFollowUp!(child, { kind: "exo_send", sourceId: "sibling" }, "fyi", 4);
    runtime.complete(child, text("Noted."));
    expect(noticesTo(top)).toHaveLength(2);
    expect(held(child)).toEqual([]);
  });

  test("a turn that messaged its parent ends with no notice; a later question needs a new answer", () => {
    const { top, child, runtime } = family();
    markSubagentNotificationsReported(child, top);
    runtime.complete(child, text("Done, reported."));
    expect(noticesTo(top)).toEqual([]);
    expect(listPendingSubagentNotifications({ childConvId: child })).toEqual([]);
    expect(getConversationActivityCounts(top).subagentCount).toBe(0);

    // The parent asks; the child reports, then the parent asks again mid-turn.
    runtime.relayFollowUp!(child, { kind: "exo_send", sourceId: top }, "status?", 5);
    markSubagentNotificationsReported(child, top);
    runtime.relayFollowUp!(child, { kind: "exo_send", sourceId: top }, "and the tests?", 6);
    runtime.complete(child, text("Tests pass."));
    expect(noticesTo(top)).toHaveLength(1);
    expect(noticesTo(top)[0]).toContain("Tests pass.");
  });

  test("a daemon note in the parent's name (a reparent notice) asks nothing", () => {
    const { top, child, runtime } = family();
    markSubagentNotificationsReported(child, top);
    runtime.complete(child, text("Reported."));
    runtime.relayFollowUp!(child, { kind: "exo_send", sourceId: top }, "[exo] exo:x moved these subagents under you.", 3);
    runtime.complete(child, text("Noted the move."));
    expect(noticesTo(top)).toEqual([]);
  });

    test("a wake that finds nothing new sends nothing", () => {
    const { top, child, runtime } = family();
    markSubagentNotificationsReported(child, top);
    runtime.complete(child, text("Reported."));
    runtime.relayFollowUp!(child, { kind: "chrono_wake", sourceId: "w" }, "[wake]", 3);
    runtime.complete(child, text("Nothing new."));
    expect(noticesTo(top)).toEqual([]);
  });

  test("a failure is reported even after the turn messaged its parent", () => {
    const { top, child, runtime } = family();
    markSubagentNotificationsReported(child, top);
    runtime.complete(child, { ok: false, blocks: [], error: "API error (529)" } as never);
    expect(noticesTo(top)).toHaveLength(1);
    expect(noticesTo(top)[0]).toStartWith(`[notification] Subagent failed: exo:${child}`);
  });

  test.each(["completion", "sweep"])("a queue hidden during unwind still keeps the notice held at %s", async phase => {
    const { top, child, runtime, server, handle } = family();
    setActiveJob(child, new AbortController(), Date.now());
    try {
      const entry = await pushQueuedMessage(child, "follow-up", "next-turn", undefined, null, undefined, undefined, undefined,
        { kind: "exo_send", sourceId: top });
      clearActiveJob(child);
      if (phase === "completion") suspendQueuedMessageDelivery(child);
      runtime.complete(child, text("Intermediate result."));
      if (phase === "sweep") suspendQueuedMessageDelivery(child);
      runtime.releaseHeld!(child);
      expect(getQueuedMessages(child)).toEqual([]);
      expect(held(child)).toHaveLength(1);
      expect(noticesTo(top)).toEqual([]);
      expect(getConversationActivityCounts(top).subagentCount).toBe(1);
      const status = await getExocortexToolRuntime(server as never)!.execute({ status: child }, top);
      expect(JSON.parse(status.output)).toMatchObject({ queued_messages: 1, waiting_on: ["1 queued message"] });

      // Only removal of the follow-up, not its temporary invisibility, ends the wait.
      removeQueuedMessageById(entry.id);
      resumeQueuedMessageDelivery(child);
      runtime.releaseHeld!(child);
      runtime.releaseHeld!(child);
      expect(noticesTo(top)).toHaveLength(1);
      expect(noticesTo(top)[0]).toContain("Intermediate result.");
      expect(getConversationActivityCounts(top).subagentCount).toBe(0);
    } finally {
      resumeQueuedMessageDelivery(child);
      await handle.stop();
    }
  });

  test.each(["idle", "owner stop", "active", "later question", "refused", "wake", "wake refused"])("a late report pays only its own held notice (%s)", async mode => {
    const { top, child, grandchild, runtime, server: s, handle } = family();
    setActiveJob(top, new AbortController(), Date.now());
    setSubagentActive(child, grandchild, true, { title: "lane", startedAt: 2 });
    if (mode === "owner stop") {
      runtime.complete(child, text("Waiting."));
      runtime.trackOwnerTurn!(child, 3);
    }
    setActiveJob(child, new AbortController(), 3);
    const gate = Promise.withResolvers<void>();
    const save = persistence.saveQueuedMessages;
    const write = spyOn(persistence, "saveQueuedMessages").mockImplementationOnce(async entries => {
      await gate.promise;
      if (mode.endsWith("refused")) throw new Error("report refused");
      await save(entries);
    });
    try {
      const exo = getExocortexToolRuntime(s as never)!;
      const report = exo.execute({ message: { conversation: "parent", text: "Status" } }, child);
      await until(() => write.mock.calls.length > 0);
      // The turn ends before the queued message is acknowledged.
      clearActiveJob(child);
      runtime.complete(child, mode === "owner stop" ? { ...text("Stopped."), ok: false, aborted: true } : text("Waiting."));
      expect(held(child)).toHaveLength(1);
      if (mode === "active") setActiveJob(child, new AbortController(), Date.now());
      if (mode === "later question") runtime.begin({ convId: top }, child, "follow up", 3, 1, true, undefined, true);
      if (mode.startsWith("wake")) {
        setSubagentActive(child, grandchild, false);
        runtime.relayFollowUp!(child, { kind: "subagent_completion", sourceId: grandchild }, "[lane done]", 4);
      }
      gate.resolve();
      expect(!!(await report).isError).toBe(mode.endsWith("refused"));
      if (mode.startsWith("wake") || mode === "later question") {
        setSubagentActive(child, grandchild, false);
        runtime.complete(child, text("New work log."));
        await queuedChangesStored();
        const entries = getQueuedMessages(top).map(item => item.automation?.kind);
        expect(entries).toEqual(mode === "later question" ? ["exo_send", "subagent_completion"]
          : mode === "wake refused" ? ["subagent_completion"] : ["exo_send"]);
        return;
      }
      expect(held(child)).toHaveLength(mode === "refused" ? 1 : 0);
      expect(getConversationActivityCounts(top).subagentCount).toBe(mode === "idle" || mode === "owner stop" ? 0 : 1);
    } finally {
      gate.resolve();
      write.mockRestore();
      await handle.stop();
    }
  });

  test.each(["queued", "received", "held", "refused", "refused after finish", "receipt unavailable", "held receipt unavailable", "held wake receipt unavailable"])(
    "an explicit report survives a crash before its notice file catches up (%s)", async mode => {
      const { top, child, grandchild, server: s, runtime, handle } = family();
      const store = await import("./conversations");
      setActiveJob(top, new AbortController(), Date.now());
      const [{ id, task, childStartedAt }] = listPendingSubagentNotifications({ childConvId: child });
      const path = pendingSubagentNotificationsPath();
      const unavailable = mode.endsWith("receipt unavailable");
      const held = mode.startsWith("held");
      if (held) {
        setSubagentActive(child, grandchild, true, { title: "lane", startedAt: 2 });
        runtime.complete(child, text("Work log."));
      }
      await diskSettled(path);
      const refused = mode.startsWith("refused");
      const received = mode === "received" || unavailable;
      let beforeEnqueue: string | undefined;
      const save = persistence.saveQueuedMessages;
      const write = spyOn(persistence, "saveQueuedMessages").mockImplementationOnce(async entries => {
        beforeEnqueue = readFileSync(path, "utf8");
        if (mode === "refused after finish") runtime.complete(child, text("Work log."));
        if (refused) throw new Error("queue refused");
        await save(entries);
      });
      try {
        const exo = getExocortexToolRuntime(s as never)!;
        const result = await exo.execute({ message: { conversation: "parent", text: "Public report." } }, child);
        expect(!!result.isError, result.output).toBe(refused);
        if (received) {
          const [entry] = getQueuedMessages(top);
          appendMessages(top, [createStoredUserMessage(entry.text, "gpt-5.4", 3, undefined, {
            queueEntryId: entry.id, automation: entry.automation,
          })]);
          removeQueuedMessageById(entry.id);
          // The first report can predate the new wake by many prompts.
          if (mode.startsWith("held wake")) appendMessages(top, Array.from({ length: 20 }, (_, i) =>
            createStoredUserMessage("Later work", "gpt-5.4", 5 + i)));
        }
        if (mode === "refused after finish") {
          runtime.deliverReady();
          await queuedChangesStored();
          expect(getQueuedMessages(top).map(e => e.automation?.kind)).toEqual(["subagent_completion"]);
          return;
        }
        appendMessages(child, [
          createStoredUserMessage(task, "gpt-5.4", childStartedAt),
          { role: "assistant", content: "Work log.", metadata: {
            startedAt: childStartedAt, endedAt: 4, model: "gpt-5.4", tokens: 1, subagentTaskResult: id,
          } },
        ]);
        await Promise.all([diskSettled(path), queuedChangesStored(), store.saved(child), store.saved(top)]);
        // The queue and transcripts made it to disk, the final sidecar replacement did not.
        writeFileSync(path, beforeEnqueue!);
        reloadPendingSubagentNotifications();
        loadQueuedMessagesFromDisk();
        resetConversationActivityForTest();
        const ask = store.askOffThread;
        const fault = spyOn(store, "askOffThread").mockImplementation(async (question, ...args) => {
          if (unavailable && args[0] === top && "queueEntryId" in Object(args[1])) throw new Error("try again");
          return ask(question, ...args);
        });
        try {
          const progress = await readSubagentProgress();
          expect(recoverInterruptedStreams(s as never, [], progress)).toEqual([]);
          if (held && unavailable) expect(getConversationActivityCounts(top).subagentCount).toBe(1);
          else runtime.releaseHeld!();
          runtime.deliverReady();
          if (unavailable) {
            expect(mayHaveBeenDelivered(id)).toBe(true);
            expect(getQueuedMessages(top)).toHaveLength(0);
          }
        } finally { fault.mockRestore(); }
        if (mode.startsWith("held wake")) {
          runtime.relayFollowUp!(child, { kind: "subagent_completion", sourceId: grandchild }, "[lane done]", Date.now());
          runtime.complete(child, text("Private progress since the answer."));
        }
        await resolveUncertainNotifications();
        runtime.deliverReady();
        await queuedChangesStored();
        expect(getQueuedMessages(top).map(e => e.automation?.kind)).toEqual(received ? [] : [refused ? "subagent_completion" : "exo_send"]);
        if (!refused) expect(listPendingSubagentNotifications({ childConvId: child })).toEqual([]);
        if (held) expect(getConversationActivityCounts(top).subagentCount).toBe(0);
        await pendingSubagentNotificationsStored();
        expect(existsSync(path) ? readFileSync(path, "utf8") : "").not.toContain("pendingReports");
      } finally {
        write.mockRestore();
        clearInterruptedStreamIds();
        await handle.stop();
      }
    },
  );

  test.each(["preflight refused", "reparent", "caller abort", "child stop", "new question", "new task", "concurrent reports", "receipt check"])(
    "an explicit report waits only for its original assignment (%s)", async mode => {
      const { top, child, grandchild, server: s, runtime, handle } = family();
      const exo = getExocortexToolRuntime(s as never)!;
      const manager = mkId("manager");
      create(manager, "openai", "gpt-5.4", manager);
      for (const id of [top, manager, child, grandchild]) setActiveJob(id, new AbortController(), Date.now());
      const path = pendingSubagentNotificationsPath(), disk = await import("./disk-queue");
      await diskSettled(path);
      if (mode === "receipt check") reloadPendingSubagentNotifications();
      const tmp = `${path}.${process.pid}.tmp`;
      if (mode === "preflight refused") mkdirSync(tmp);
      const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
      const settle = disk.diskSettled;
      const fault = spyOn(disk, "diskSettled").mockImplementationOnce(async path => {
        entered.resolve();
        await gate.promise;
        await settle(path);
      });
      const signal = new AbortController();
      try {
        const message = { message: { conversation: "parent", text: "First answer." } };
        const reply = exo.execute(message, child, signal.signal);
        await Promise.race([entered.promise, reply]);
        expect(fault).toHaveBeenCalled();
        expect(getQueuedMessages(top)).toEqual([]);
        // This note has no pending report and must not wait for the first.
        expect((await exo.execute({ message: { conversation: grandchild, text: "Independent note." } }, top)).isError).toBe(false);
        if (mode === "reparent") {
          setSubagentPolicy(child, { parentConversationId: manager, allowEdits: true, parentSystemInstructions: "", depth: 1, reparented: true });
          runtime.retarget!(child, top, manager, 1);
        }
        if (mode === "receipt check") await resolveUncertainNotifications();
        if (mode === "caller abort") signal.abort();
        if (mode === "child stop") runtime.complete(child, { ...text("Stopped."), ok: false, aborted: true });
        if (mode === "new question") {
          const { markSubagentNotificationsAsked } = await import("./subagent-notifications");
          markSubagentNotificationsAsked(child, top, 9);
        }
        if (mode === "new task") {
          runtime.complete(child, text("Old work log."));
          runtime.begin({ convId: top }, child, "new assignment", 10, 1, true);
        }
        if (mode === "concurrent reports") {
          const other = await exo.execute({ message: { conversation: "parent", text: "Second answer." } }, child);
          expect(other.isError, other.output).toBe(false);
        }
        gate.resolve();
        const sent = mode === "new task" || mode === "concurrent reports" || mode === "receipt check";
        if (mode === "caller abort") await expect(reply).rejects.toMatchObject({ name: "AbortError" });
        else {
          const result = await reply;
          expect(!!result.isError, result.output).toBe(!sent);
          if (mode === "preflight refused") {
            expect(result.output).toContain("before sending");
            await expect(settle(path)).rejects.toThrow();
            rmSync(tmp, { recursive: true });
          }
        }
        if (mode !== "child stop") runtime.complete(child, text("Current work log."));
        runtime.deliverReady();
        await queuedChangesStored();
        const all = [...getQueuedMessages(top), ...getQueuedMessages(manager)];
        const reports = all.filter(entry => entry.automation?.kind === "exo_send");
        const fallback = all.filter(entry => entry.automation?.kind === "subagent_completion");
        expect(reports).toHaveLength(sent ? mode === "concurrent reports" ? 2 : 1 : 0);
        expect(fallback.map(item => item.convId)).toEqual(sent && mode !== "new task" ? [] : [mode === "reparent" ? manager : top]);
        if (mode === "new task") expect(fallback[0].text).toContain("Current work log.");
        expect(listPendingSubagentNotifications({ childConvId: child }).some(record => record.pendingReports?.length)).toBe(false);
      } finally {
        gate.resolve();
        fault.mockRestore();
        if (mode === "preflight refused") rmSync(tmp, { force: true, recursive: true });
        await handle.stop();
      }
    },
  );

  test.each(["paid", "preflight", "second", "same", "ahead", "unmarked", "legacy", "invalid"])(
    "recovery reopens only an exact child answer to a newer question (%s)", async mode => {
      const store = await import("./conversations");
      const { top, child, server: s, runtime, handle } = family();
      setActiveJob(top, new AbortController(), Date.now());
      const [{ id, task, childStartedAt }] = listPendingSubagentNotifications({ childConvId: child });
      const path = pendingSubagentNotificationsPath();
      const ask = { kind: "exo_send" as const, sourceId: top };
      const save = persistence.saveQueuedMessages;
      let intent = "";
      const write = spyOn(persistence, "saveQueuedMessages").mockImplementationOnce(entries => {
        intent = readFileSync(path, "utf8");
        return save(entries);
      });
      try {
        appendMessages(child, [createStoredUserMessage(task, "gpt-5.4", childStartedAt)]);
        const question = (n: number) => {
          const prompt = `Answer question ${n}`;
          appendMessages(child, [createStoredUserMessage(prompt, "gpt-5.4", n + 2, undefined, {
            queueEntryId: `question-${n}`, automation: ask,
          })]);
          runtime.relayFollowUp!(child, ask, prompt, n + 2);
        };
        const initial = mode === "ahead" ? 2 : ["second", "same"].includes(mode) ? 1 : 0;
        for (let n = 1; n <= initial; n++) question(n);
        const report = await getExocortexToolRuntime(s as never)!.execute({
          message: { conversation: "parent", text: "Explicit answer." },
        }, child);
        expect(report.isError, report.output).toBe(false);
        await Promise.all([diskSettled(path), queuedChangesStored()]);
        const file = mode === "preflight" ? intent : readFileSync(path, "utf8");
        expect(JSON.parse(file).notifications[0]).toMatchObject(mode === "preflight"
          ? { pendingReports: [{ queueId: getQueuedMessages(top)[0].id }] }
          : { reported: true });
        if (mode !== "ahead" && mode !== "same") question(initial + 1);
        appendMessages(child, [{ role: "assistant", content: "Final log.", metadata: {
          startedAt: childStartedAt, endedAt: 10, model: "gpt-5.4", tokens: 1,
          ...(mode === "legacy" ? {} : { subagentTaskResult: id }),
          ...(mode === "unmarked" ? {} : { subagentTaskQuestion: mode === "invalid" ? 1.5 : mode === "second" ? 2 : 1 }),
        } }]);
        await Promise.all([diskSettled(path), queuedChangesStored(), store.saved(child), store.saved(top)]);
        writeFileSync(path, file);
        reloadPendingSubagentNotifications();
        loadQueuedMessagesFromDisk();
        resetConversationActivityForTest();
        if (mode !== "paid") store.conversationCacheInternalsForTest.evictClean();
        const progress = await readSubagentProgress();
        expect(recoverInterruptedStreams(s as never, [], progress)).toEqual([]);
        runtime.releaseHeld!();
        runtime.deliverReady();
        await queuedChangesStored();
        expect(getQueuedMessages(top).map(entry => entry.automation?.kind)).toEqual(
          ["paid", "preflight", "second"].includes(mode) ? ["exo_send", "subagent_completion"] : ["exo_send"],
        );
      } finally {
        write.mockRestore();
        clearInterruptedStreamIds();
        await handle.stop();
      }
    },
  );

  test.each(["in flight", "in flight cold", "in flight preflight", "in flight unowed", "sidecar already paid", "other child turn", "later payment", "sibling", "unmarked", "transient read failure", "repeated read failure"])(
    "a paid notification reopens on replay only for a proven later prompt (%s)", async mode => {
      const store = await import("./conversations");
      const { top, child, grandchild, server: s, runtime, handle } = family();
      setActiveJob(top, new AbortController(), Date.now());
      if (mode === "in flight unowed") {
        markSubagentNotificationsReported(child, top);
        runtime.complete(child, text("Earlier turn."));
        runtime.begin({ convId: top }, child, "Auto wake", 3, 1, true, "a wake it scheduled");
      }
      const [{ id, task, childStartedAt }] = listPendingSubagentNotifications({ childConvId: child });
      const path = pendingSubagentNotificationsPath();
      const read = store.askOffThread;
      let blocked = mode === "repeated read failure";
      const localRead = persistence.hasMessageMetadata;
      const fallback = spyOn(persistence, "hasMessageMetadata").mockImplementation((convId, ...rest) => {
        if (blocked && convId === child) throw new Error("local question lookup failed");
        return localRead(convId, ...rest);
      });
      const lookup = spyOn(store, "askOffThread").mockImplementation(async (kind, ...args) => {
        if ((blocked || mode === "transient read failure") && kind === "hasMessageMetadata" && args[0] === child) {
          throw new Error("question lookup failed");
        }
        return read(kind, ...args);
      });
      try {
        const ask = { kind: "exo_send" as const, sourceId: mode === "sibling" ? grandchild : top };
        if (mode === "sidecar already paid" || mode === "later payment") runtime.relayFollowUp!(child, ask, "question", 8);
        if (mode === "later payment") runtime.relayFollowUp!(child, ask, "question again", 9);
        const { prepareSubagentReport } = await import("./subagent-notifications");
        using intent = mode === "in flight preflight" ? prepareSubagentReport(child, top) : null;
        if (intent) {
          await intent.ready;
          appendMessages(top, [createStoredUserMessage("Earlier explicit report", "gpt-5.4", 4, undefined, {
            queueEntryId: intent.queueId, automation: { kind: "exo_send", sourceId: child },
          })]);
          await store.saved(top);
        } else if (mode !== "in flight unowed") markSubagentNotificationsReported(child, top);
        await diskSettled(path);
        const paid = readFileSync(path, "utf8");
        const prompt = createStoredUserMessage("question", "gpt-5.4", 8, undefined, { queueEntryId: "second-ask", automation: ask });
        if (mode !== "unmarked") prompt.metadata = {
          ...prompt.metadata!, subagentPromptQuestion: { id: mode === "other child turn" ? "different" : id, number: 1 },
        };
        appendMessages(child, [
          createStoredUserMessage(task, "gpt-5.4", childStartedAt),
          prompt,
          createStoredUserMessage("Later owner input", "gpt-5.4", 10),
        ]);
        const reopened = mode.startsWith("in flight") || mode.endsWith("read failure");
        if (reopened) runtime.relayFollowUp!(child, ask, "question", 8);
        await Promise.all([store.saved(child), diskSettled(path)]);
        writeFileSync(path, paid);
        reloadPendingSubagentNotifications();
        resetConversationActivityForTest();
        if (mode !== "in flight") store.conversationCacheInternalsForTest.evictClean();
        if (blocked) {
          expect(recoverInterruptedStreams(s as never, [], await readSubagentProgress())).toEqual([]);
          expect(listPendingSubagentNotifications({ childConvId: child, state: "running" })).toHaveLength(1);
          expect(getQueuedMessages(top)).toHaveLength(0);
          blocked = false;
          reloadPendingSubagentNotifications();
        }
        const progress = await readSubagentProgress();
        expect(recoverInterruptedStreams(s as never, [], progress)).toEqual([child]);
        await until(() => !listPendingSubagentNotifications({ childConvId: child, state: "running" }).length);
        runtime.deliverReady();
        await queuedChangesStored();
        expect(getQueuedMessages(top).map(entry => entry.automation?.kind)).toEqual(
          reopened ? ["subagent_completion"] : [],
        );
      } finally {
        fallback.mockRestore();
        lookup.mockRestore();
        clearInterruptedStreamIds();
        await handle.stop();
      }
    },
  );

  test.each(["before", "after", "after fallback", "before second boot", "before failed probe", "bystander", "unmarked", "legacy"])(
    "a moved task remembers a queued question on either side of the move (%s)", async mode => {
      const store = await import("./conversations");
      const { stampQueuedSubagentQuestion } = await import("./subagent-notifications");
      const { top, child, grandchild, server: s, runtime, handle } = family();
      const manager = mkId("manager");
      create(manager, "openai", "gpt-5.4", manager);
      for (const parent of [top, manager]) setActiveJob(parent, new AbortController(), Date.now());
      const [{ id, task, childStartedAt }] = listPendingSubagentNotifications({ childConvId: child });
      const path = pendingSubagentNotificationsPath();
      let blocked = mode === "before failed probe";
      const read = store.askOffThread, local = persistence.hasMessageMetadata;
      const lookup = spyOn(store, "askOffThread").mockImplementation(async (kind, ...args) => {
        if (kind === "hasMessageMetadata" && args[0] === child && (blocked || mode === "after fallback")) throw new Error("read refused");
        return read(kind, ...args);
      });
      const fallback = spyOn(persistence, "hasMessageMetadata").mockImplementation((convId, ...rest) => {
        if (blocked && convId === child) throw new Error("local read refused");
        return local(convId, ...rest);
      });
      try {
        markSubagentNotificationsReported(child, top);
        await diskSettled(path);
        const paid = JSON.parse(readFileSync(path, "utf8"));
        if (mode === "legacy") delete paid.notifications[0].followsParent;
        const before = mode.startsWith("before");
        const ask = { kind: "exo_send" as const, sourceId: before ? top : mode === "bystander" ? grandchild : manager };
        const prompt = createStoredUserMessage("Ready yet?", "gpt-5.4", 8, undefined, { queueEntryId: "second-ask", automation: ask });
        const move = () => {
          setSubagentPolicy(child, { parentConversationId: manager, allowEdits: true, parentSystemInstructions: "", depth: 1, reparented: true });
          runtime.retarget!(child, top, manager, 1);
        };
        if (!before) move();
        if (mode !== "unmarked") stampQueuedSubagentQuestion(child, prompt, "Ready yet?");
        if (mode === "bystander") prompt.metadata = { ...prompt.metadata!, subagentPromptQuestion: { id, number: 1 } };
        appendMessages(child, [createStoredUserMessage(task, "gpt-5.4", childStartedAt), prompt]);
        runtime.relayFollowUp!(child, ask, "Ready yet?", 8);
        if (before) move();
        await Promise.all([store.saved(child), store.saved(manager), diskSettled(path)]);
        // The policy and prompt reached disk. The notice still names the first parent.
        writeFileSync(path, JSON.stringify(paid));
        reloadPendingSubagentNotifications();
        resetConversationActivityForTest();
        if (mode !== "before") store.conversationCacheInternalsForTest.evictClean();
        if (blocked || mode === "before second boot") {
          const progress = await readSubagentProgress();
          if (blocked) expect(recoverInterruptedStreams(s as never, [], progress)).toEqual([]);
          blocked = false;
          await diskSettled(path);
          reloadPendingSubagentNotifications();
          expect(listPendingSubagentNotifications({ childConvId: child })[0]).toMatchObject({
            parentConvId: manager, previousParentConvId: top,
          });
        }
        const progress = await readSubagentProgress();
        expect(recoverInterruptedStreams(s as never, [], progress)).toEqual([child]);
        await until(() => !listPendingSubagentNotifications({ childConvId: child, state: "running" }).length);
        runtime.deliverReady();
        await queuedChangesStored();
        expect(getQueuedMessages(top)).toHaveLength(0);
        expect(getQueuedMessages(manager).map(e => e.automation?.kind)).toEqual(before || mode.startsWith("after") ? ["subagent_completion"] : []);
      } finally {
        lookup.mockRestore();
        fallback.mockRestore();
        clearInterruptedStreamIds();
        await handle.stop();
      }
    },
  );

  test.each(["already queued", "already received", "during queue save", "during a refused save", "new parent's question"])(
    "a report pays only its original question across reparent (%s)", async mode => {
      const { top, child, server: s, runtime, handle } = family();
      const manager = mkId("manager");
      create(manager, "openai", "gpt-5.4", manager);
      for (const id of [top, manager]) setActiveJob(id, new AbortController(), Date.now());
      const [{ id, task, childStartedAt }] = listPendingSubagentNotifications({ childConvId: child });
      const path = pendingSubagentNotificationsPath();
      await diskSettled(path);
      const save = persistence.saveQueuedMessages;
      const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
      let file = "";
      const refused = mode === "during a refused save", received = mode === "already received";
      const write = spyOn(persistence, "saveQueuedMessages").mockImplementationOnce(async entries => {
        file = readFileSync(path, "utf8");
        entered.resolve();
        await gate.promise;
        if (refused) throw new Error("refused");
        await save(entries);
      });
      try {
        const exo = getExocortexToolRuntime(s as never)!;
        const report = exo.execute({ message: { conversation: "parent", text: "Original answer." } }, child);
        await Promise.race([entered.promise, report]);
        expect(write).toHaveBeenCalled();
        if (mode.startsWith("already")) {
          gate.resolve();
          await report;
          if (received) {
            const [entry] = getQueuedMessages(top);
            appendMessages(top, [createStoredUserMessage(entry.text, "gpt-5.4", 3, undefined, {
              queueEntryId: entry.id, automation: entry.automation,
            })]);
            removeQueuedMessageById(entry.id);
          }
        }
        setSubagentPolicy(child, { parentConversationId: manager, allowEdits: true, parentSystemInstructions: "", depth: 1, reparented: true });
        runtime.retarget!(child, top, manager, 1);
        if (mode === "new parent's question") {
          const { markSubagentNotificationsAsked } = await import("./subagent-notifications");
          markSubagentNotificationsAsked(child, manager, 10);
        }
        gate.resolve();
        expect(!!(await report).isError).toBe(refused);
        if (mode.startsWith("already")) {
          appendMessages(child, [
            createStoredUserMessage(task, "gpt-5.4", childStartedAt),
            { role: "assistant", content: "Private log.", metadata: {
              startedAt: childStartedAt, endedAt: 4, model: "gpt-5.4", tokens: 1, subagentTaskResult: id,
            } },
          ]);
          await Promise.all([diskSettled(path), queuedChangesStored()]);
          writeFileSync(path, file);
          reloadPendingSubagentNotifications();
          loadQueuedMessagesFromDisk();
          const progress = await readSubagentProgress();
          expect(recoverInterruptedStreams(s as never, [], progress)).toEqual([]);
          runtime.deliverReady();
        } else runtime.complete(child, text("Private log."));
        await queuedChangesStored();
        expect(getQueuedMessages(top).map(e => e.automation?.kind)).toEqual(received || refused ? [] : ["exo_send"]);
        expect(getQueuedMessages(manager).map(e => e.automation?.kind))
          .toEqual(refused || mode === "new parent's question" ? ["subagent_completion"] : []);
      } finally {
        gate.resolve();
        write.mockRestore();
        clearInterruptedStreamIds();
        await handle.stop();
      }
    },
  );

  test("a report pays a held debt: no notice follows when the child goes idle", async () => {
    const { top, child, grandchild, runtime } = family();
    setSubagentActive(child, grandchild, true, { title: "lane", startedAt: 2 });
    runtime.complete(child, text("Lane started."));
    expect(held(child)).toHaveLength(1);
    // The lane's report wakes it; it messages the parent.
    setSubagentActive(child, grandchild, false);
    runtime.relayFollowUp!(child, { kind: "subagent_completion", sourceId: grandchild }, "[lane done]", 3);
    markSubagentNotificationsReported(child, top);
    runtime.complete(child, text("Reported the merge."));
    runtime.releaseHeld!();
    await Bun.sleep(30);
    expect(noticesTo(top)).toEqual([]);
    expect(getConversationActivityCounts(top).subagentCount).toBe(0);
  });

  test("background work alone, or a detached subagent, does not hold a notice", () => {
    const { top, child, grandchild, runtime } = family();
    setBackgroundTaskActive(child, "server", true, { title: "dev server", startedAt: 2 });
    runtime.complete(child, text("Server up."));
    expect(noticesTo(top)).toHaveLength(1);
    expect(noticesTo(top)[0]).toContain("(still waiting on: 1 background task (dev server))");
    setBackgroundTaskActive(child, "server", false);

    setSubagentPolicy(grandchild, { parentConversationId: child, allowEdits: true, parentSystemInstructions: "", depth: 2, detached: true });
    setSubagentActive(child, grandchild, true, { title: "detached", startedAt: 3 });
    runtime.relayFollowUp!(child, { kind: "chrono_wake", sourceId: "w" }, "[wake]", 3);
    runtime.complete(child, text("Handed off."));
    // The wake's turn owed nothing (the task's notice went out), and nothing holds.
    expect(noticesTo(top)).toHaveLength(1);
    expect(held(child)).toEqual([]);
  });

  test("a held notice is sent once when its subagent ends without waking it (aborted by someone else)", async () => {
    const { top, child, grandchild, runtime } = family();
    setSubagentActive(child, grandchild, true, { title: "lane", startedAt: 2 });
    runtime.complete(child, text("Waiting on the lane."));
    expect(noticesTo(top)).toEqual([]);
    // Another conversation aborts the grandchild: its entry ends, no notice reaches the child.
    setSubagentActive(child, grandchild, false);
    await until(() => noticesTo(top).length === 1);
    expect(noticesTo(top)[0]).toStartWith(`[notification] Subagent finished without a report: exo:${child}`);
    expect(noticesTo(top)[0]).toContain("Waiting on the lane.");
    expect(noticesTo(top)[0]).toContain("nothing has woken it since");
    expect(getConversationActivityCounts(top).subagentCount).toBe(0);
    runtime.releaseHeld!();
    await Bun.sleep(40);
    expect(noticesTo(top)).toHaveLength(1);
  });

  test.each(["stopped", "replaced"])("a %s handler's delayed sweep cannot release a held notice", async mode => {
    const { top, child, grandchild, runtime, handle, server: s } = family();
    setSubagentActive(child, grandchild, true, { title: "lane", startedAt: 2 });
    runtime.complete(child, text("Waiting."));
    expect(held(child)).toHaveLength(1);
    if (mode === "stopped") await handle.stop();
    else createHandler(s as never);
    setSubagentActive(child, grandchild, false);
    // Run the exact callback that could already be waiting on the event loop.
    runtime.releaseHeld!(child);
    expect(held(child)).toHaveLength(1);
    expect(noticesTo(top)).toEqual([]);
    if (mode === "stopped") createHandler(s as never);
    getSubagentNotificationRuntime(s)!.releaseHeld!(child);
    expect(noticesTo(top)).toHaveLength(1);
  });

  test.each(["stop", "replace"])("an old handler's pending retry cannot deliver after %s", async mode => {
    const { top, child, runtime, server: s, handle } = family();
    setActiveJob(top, new AbortController(), Date.now());
    runtime.complete(child, text("Retry me."));
    const [entry] = getQueuedMessages(top);
    await queuedChangesStored();
    removeQueuedMessageById(entry.id);
    notificationDeliveryFailed(entry.subagentNotificationId!);
    const timers = spyOn(globalThis, "setTimeout");
    let retry: () => Promise<void>;
    try {
      runtime.deliverReady(child);
      retry = timers.mock.calls.find(call => call[1] === 1000)![0] as () => Promise<void>;
    } finally { timers.mockRestore(); }
    const store = await import("./conversations");
    const gate = Promise.withResolvers<void>();
    const lookup = store.askOffThread;
    const read = spyOn(store, "askOffThread").mockImplementation(async (question, ...args) => {
      if (question === "hasMessageMetadata") await gate.promise;
      return lookup(question, ...args);
    });
    try {
      const tick = retry();
      expect(read).toHaveBeenCalled();
      if (mode === "stop") await handle.stop();
      else createHandler(s as never);
      gate.resolve();
      await tick;
      expect(getQueuedMessages(top)).toEqual([]);
      if (mode === "stop") createHandler(s as never);
      getSubagentNotificationRuntime(s)!.deliverReady(child);
      expect(getQueuedMessages(top)).toHaveLength(1);
    } finally {
      gate.resolve();
      read.mockRestore();
    }
  });

  test("a cancelled wake releases it on the sweep, not while a turn is in flight", async () => {
    const { top, child, runtime } = family();
    const wake = createChronoSchedule({ ownerConversationId: child, afterSeconds: 600, message: "check the replay" }).schedule!;
    runtime.complete(child, text("Checking back in ten minutes."));
    expect(held(child)).toHaveLength(1);
    await Bun.sleep(60);
    expect(noticesTo(top)).toEqual([]);
    // Nothing tells the handler a wake was cancelled; the sweep finds it. A turn in flight keeps it held.
    setActiveJob(child, new AbortController(), Date.now());
    expect(cancelChronoSchedule(wake.id).cancelled).toBeTruthy();
    await Bun.sleep(60);
    expect(noticesTo(top)).toEqual([]);
    clearActiveJob(child);
    await until(() => noticesTo(top).length === 1);
    expect(noticesTo(top)[0]).toContain("Checking back in ten minutes.");
    await Bun.sleep(60);
    expect(noticesTo(top)).toHaveLength(1);
  });

  test("the owner's own turn on a held child does not end it; one that leaves nothing pending sends it", async () => {
    const { top, child, grandchild, runtime } = family();
    setSubagentActive(child, grandchild, true, { title: "lane", startedAt: 2 });
    runtime.complete(child, text("Lane running."));
    runtime.trackOwnerTurn!(child, 3);
    runtime.complete(child, text("Answered the owner."));
    expect(getConversationActivityCounts(top).subagentCount).toBe(1);
    expect(held(child)).toHaveLength(1);
    await Bun.sleep(40);
    expect(noticesTo(top)).toEqual([]);
    setSubagentActive(child, grandchild, false);
    await until(() => noticesTo(top).length === 1);
  });

  test("the parent's abort drops a held notice and the child's Tasks entry, with no notice", async () => {
    const { top, child, grandchild, runtime } = family();
    setSubagentActive(child, grandchild, true, { title: "lane", startedAt: 2 });
    runtime.complete(child, text("Lane running."));
    const { createExocortexToolRuntime } = await import("./exocortex-tool-runtime");
    const exo = createExocortexToolRuntime({ server: server() as never, runTurn: async () => text(""), hasCredentials: () => true });
    expect(JSON.parse((await exo.execute({ abort: child }, top)).output)).toMatchObject({ status: "idle" });
    expect(listPendingSubagentNotifications({ childConvId: child })).toEqual([]);
    expect(getConversationActivityCounts(top).subagentCount).toBe(0);
    await Bun.sleep(40);
    expect(noticesTo(top)).toEqual([]);
  });

  test.each(["queue", "soon", "running", "ready", "also stored", "reported", "distant", "asked"])(
    "a stored answer recovered before notice settlement respects outstanding work (%s)", async mode => {
      const { top, child, grandchild, runtime, server, handle } = family();
      const [record] = listPendingSubagentNotifications({ childConvId: child });
      const progress = new Map([[record.id, { started: true, outcome: text("Intermediate result.") }]]);
      try {
        if (mode === "queue" || mode === "asked") {
          if (mode === "asked") runtime.relayFollowUp!(child, { kind: "exo_send", sourceId: top }, "status?", 2);
          setActiveJob(child, new AbortController(), 1);
          await pushQueuedMessage(child, "Next step", "next-turn", undefined, null, undefined, undefined, undefined,
            { kind: "exo_send", sourceId: grandchild });
          clearActiveJob(child);
        } else if (mode === "soon" || mode === "distant") {
          createChronoSchedule({ ownerConversationId: child, afterSeconds: mode === "soon" ? 60 : 36_000, message: "check" });
        } else {
          const other = runtime.begin({ convId: child }, grandchild, "lane", 2, 1);
          if (mode === "running") setActiveJob(grandchild, new AbortController(), 2);
          else if (mode === "ready") settlePendingSubagentNotifications(grandchild, text("Done."));
          else {
            if (mode === "reported") markSubagentNotificationsReported(grandchild, child);
            progress.set(other.id, { started: true, outcome: text("Done.") });
          }
        }
        // The worker saw final replies on disk. The sidecar still says
        // "running", and the daemon has yet to rebuild Tasks or deliver.
        resetConversationActivityForTest();
        expect(recoverInterruptedStreams(server as never, [], progress)).toEqual([]);
        const waiting = !["reported", "distant", "asked"].includes(mode);
        const notices = listPendingSubagentNotifications({ childConvId: child });
        expect(notices).toMatchObject([{ state: waiting ? "held" : "ready" }]);
        expect(notices[0].text).toContain("Intermediate result.");
        expect(notices[0].text).not.toContain("waited on ,");
        expect(getConversationActivityCounts(top).subagentCount).toBe(waiting ? 1 : 0);
        expect(noticesTo(top)).toEqual([]);
        if (mode === "queue") {
          runtime.releaseHeld!(child);
          expect(noticesTo(top)).toEqual([]);
          removeQueuedMessageById(getQueuedMessages(child)[0].id);
          runtime.releaseHeld!(child);
          runtime.releaseHeld!(child);
          expect(noticesTo(top)).toHaveLength(1);
        }
      } finally {
        await handle.stop();
      }
    },
  );

  test.each(["running", "queued", "delivered", "running newer", "queued newer", "delivered newer", "manual replay",
    "running adopted", "queued adopted", "delivered adopted", "running newer stopped", "running newer hot"])(
    "an interrupted journal entry is matched to the finished child's turn (%s)", async mode => {
      const { top, child, server, handle } = family();
      const { id, task, childStartedAt } = listPendingSubagentNotifications({ childConvId: child })[0];
      const store = await import("./conversations");
      const newer = mode.includes("newer"), manual = mode === "manual replay", adopted = mode.endsWith("adopted");
      setActiveJob(top, new AbortController(), Date.now());
      try {
        appendMessages(child, [
          createStoredUserMessage(task, "gpt-5.4", childStartedAt),
          { role: "assistant", content: "done", metadata: {
            startedAt: childStartedAt, endedAt: childStartedAt + 1, model: "gpt-5.4", tokens: 1,
            subagentTaskResult: id, ...(manual || mode === "queued" ? { subagentTaskTurnId: "old" } : {}),
          } },
        ]);
        if (newer) appendMessages(child, [createStoredUserMessage("new input", "gpt-5.4", childStartedAt + 2)]);
        if (mode.endsWith("stopped") || mode.endsWith("hot")) {
          appendMessages(child, [{ role: "system", content: "✗ Daemon restarted", metadata: null }]);
        }
        if (mode.startsWith("queued")) await pushQueuedMessage(top, "done", "next-turn", undefined, null, id, undefined, undefined,
          { kind: "subagent_completion", sourceId: child });
        if (mode.startsWith("delivered")) appendMessages(top, [
          createStoredUserMessage("done", "gpt-5.4", childStartedAt + 2, undefined, { subagentNotificationId: id }),
        ]);
        await diskSettled(pendingSubagentNotificationsPath());
        store.flushAll();
        if (!mode.endsWith("hot")) store.conversationCacheInternalsForTest.evictClean();
        reloadPendingSubagentNotifications();
        if (!adopted) writeInterruptedTurns(new Map([[child, { turnId: newer || manual ? "new" : "old" }]]));
        const progress = await readSubagentProgress();
        expect(recoverInterruptedStreams(server as never, adopted ? [child] : [], progress)).toEqual(newer || manual || adopted ? [child] : []);
        if (mode.startsWith("running")) expect(listPendingSubagentNotifications({ childConvId: child })).toMatchObject([{ id, state: "ready" }]);
      } finally {
        clearInterruptedStreamIds();
        await handle.stop();
      }
    },
  );

  test.each(["new input", "manual replay", "queued", "delivered"].flatMap(mode =>
    [[mode, "same child"], [mode, "both reads of a sibling"]]))(
    "a failed task read preserves the journal decision (%s, %s)", async (mode, failure) => {
      const { top, child, grandchild, runtime, server, handle } = family();
      const store = await import("./conversations");
      const another = failure !== "same child", newer = mode === "new input" || mode === "manual replay";
      const failed = another ? grandchild : child;
      const failAt = mode === "manual replay" || mode === "delivered" ? "hasUserTask" : "completedTaskReply";
      setActiveJob(top, new AbortController(), Date.now());
      const read = store.askOffThread, fallback = persistence.completedTaskReply;
      let refused = false, twice = false;
      const worker = spyOn(store, "askOffThread").mockImplementation(async (question, ...args) => {
        if (args[0] === failed && question === failAt) {
          refused = true;
          throw new Error("worker read failed");
        }
        return read(question, ...args);
      });
      const local = spyOn(persistence, "completedTaskReply").mockImplementation((id, ...args) => {
        if (id === failed && another && !twice) {
          twice = true;
          throw new Error("fallback read failed");
        }
        return fallback(id, ...args);
      });
      try {
        if (another) runtime.begin({ convId: top }, grandchild, "other task", 8, 1, true);
        const [{ id }] = listPendingSubagentNotifications({ childConvId: child });
        for (const record of listPendingSubagentNotifications()) {
          const startedAt = record.childStartedAt;
          appendMessages(record.childConvId, [
            createStoredUserMessage(record.task, "gpt-5.4", startedAt),
            { role: "assistant", content: "done", metadata: {
              startedAt, endedAt: startedAt + 1, model: "gpt-5.4", tokens: 1,
              subagentTaskResult: record.id, subagentTaskTurnId: "old",
            } },
          ]);
          await store.saved(record.childConvId);
        }
        if (mode === "new input") appendMessages(child, [createStoredUserMessage("new input", "gpt-5.4", 3)]);
        if (mode === "queued") await pushQueuedMessage(top, "done", "next-turn", undefined, null, id, undefined, undefined,
          { kind: "subagent_completion", sourceId: child });
        if (mode === "delivered") appendMessages(top, [
          createStoredUserMessage("done", "gpt-5.4", 3, undefined, { subagentNotificationId: id }),
        ]);
        await diskSettled(pendingSubagentNotificationsPath());
        store.flushAll();
        await store.saved(child);
        store.conversationCacheInternalsForTest.evictClean();
        reloadPendingSubagentNotifications();
        writeInterruptedTurns(new Map([[child, { turnId: newer ? "new" : "old" }]]));
        const progress = await readSubagentProgress();
        expect(refused).toBe(true);
        expect(twice).toBe(another);
        expect(progress.get(id)?.completed).toMatchObject({ childConvId: child, turnId: "old" });
        expect(recoverInterruptedStreams(server as never, [], progress)).toEqual(newer ? [child] : []);
      } finally {
        local.mockRestore();
        worker.mockRestore();
        clearInterruptedStreamIds();
        await handle.stop();
      }
    },
  );

  test.each(["running", "queued", "delivered", "new input", "manual", "legacy", "stop", "new journal", "still unreadable",
    "adopted", "unstarted", "sidecar only"])(
    "recovery retains only the unreadable child's journal (%s)", async mode => {
      const { top, child, grandchild, server, handle } = family();
      const store = await import("./conversations");
      const markers = await import("./restart-markers");
      const { journalLiveTurns } = await import("./restart-recovery");
      const [{ id, task, childStartedAt }] = listPendingSubagentNotifications({ childConvId: child });
      const unstarted = mode === "unstarted" || mode === "sidecar only";
      const paid = !unstarted && mode !== "running" && mode !== "queued";
      const newer = mode === "new input" || mode === "manual";
      const turnId = mode === "legacy" ? undefined : newer ? "new" : "old";
      setActiveJob(top, new AbortController(), Date.now());
      const read = store.askOffThread;
      const failAt = unstarted ? "hasUserTask" : "completedTaskReply";
      const worker = spyOn(store, "askOffThread").mockImplementation(async (question, ...args) => {
        if (args[0] === child && question === failAt) throw new Error("worker read failed");
        return read(question, ...args);
      });
      const local = spyOn(store, failAt).mockImplementation(() => { throw new Error("disk unreadable"); });
      try {
        if (!unstarted) appendMessages(child, [
          createStoredUserMessage(task, "gpt-5.4", childStartedAt),
          { role: "assistant", content: "done", metadata: {
            startedAt: childStartedAt, endedAt: childStartedAt + 1, model: "gpt-5.4", tokens: 1,
            subagentTaskResult: id, subagentTaskTurnId: "old",
          } },
        ]);
        if (mode === "new input") appendMessages(child, [createStoredUserMessage("owner input", "gpt-5.4", 3)]);
        if (mode === "queued") await pushQueuedMessage(top, "done", "next-turn", undefined, null, id, undefined, undefined,
          { kind: "subagent_completion", sourceId: child });
        if (paid) appendMessages(top, [createStoredUserMessage("done", "gpt-5.4", 3, undefined, { subagentNotificationId: id })]);
        await diskSettled(pendingSubagentNotificationsPath());
        reloadPendingSubagentNotifications();
        const turns = new Map([[child, { turnId }], [grandchild, { turnId: "peer" }]]);
        if (mode === "sidecar only") turns.delete(child);
        writeInterruptedTurns(turns);
        const progress = await readSubagentProgress();
        if (mode === "adopted") {
          expect(recoverInterruptedStreams(server as never, [child], progress)).toEqual([child, grandchild]);
          expect(markers.readInterruptedTurns().size).toBe(0);
          return;
        }
        expect(recoverInterruptedStreams(server as never, [], progress)).toEqual([grandchild]);
        expect(markers.readInterruptedStreamIds()).toEqual(mode === "sidecar only" ? [] : [child]);
        if (mode !== "sidecar only") expect(markers.readInterruptedTurns().get(child)?.turnId).toBe(turnId);
        if (paid) expect(listPendingSubagentNotifications({ childConvId: child })).toEqual([]);
        if (mode === "still unreadable") {
          expect(recoverInterruptedStreams(server as never)).toEqual([]);
          expect(markers.readInterruptedStreamIds()).toEqual([child]);
        }
        if (mode === "stop") {
          await handle({} as never, { type: "abort", convId: child, expectedTurnId: turnId });
          expect(markers.readInterruptedTurns().get(child)).toEqual({ turnId, stopped: true });
        }
        if (mode === "new journal") {
          setActiveJob(child, new AbortController(), 10);
          const next = store.getStreamTurnId(child);
          appendMessages(child, [createStoredUserMessage("successor", "gpt-5.4", 10)]);
          journalLiveTurns([child]);
          clearActiveJob(child);
          expect(markers.takeLiveTurnsLeftByUncleanExit()).toEqual([child]);
          expect(markers.readInterruptedTurns().get(child)).toEqual({ turnId: next });
        }
        local.mockRestore();
        worker.mockRestore();
        await diskSettled(pendingSubagentNotificationsPath());
        reloadPendingSubagentNotifications();
        const replay = newer || mode === "new journal" || unstarted;
        expect(recoverInterruptedStreams(server as never, [], await readSubagentProgress())).toEqual(replay ? [child] : []);
        if (unstarted) {
          const sends = (orchestrateSendMessage.mock.calls as unknown[][]).filter(call => call[3] === child);
          expect(sends.map(call => call[4])).toEqual([task]);
        }
        expect(markers.readInterruptedTurns().size).toBe(0);
      } finally {
        local.mockRestore();
        worker.mockRestore();
        clearInterruptedStreamIds();
        await handle.stop();
      }
    },
  );

  test.each(["task", "legacy", "sidecar only", "new prompt", "new journal", "manual replay", "stale notice", "unreadable again", "retry", "held replacement", "active replacement", "completed"])(
    "a native abort cancels just the task left unreadable at restart (%s)", async mode => {
      const { top, child, grandchild, runtime, server, handle } = family();
      const markers = await import("./restart-markers");
      const store = await import("./conversations");
      const [{ id, task, childStartedAt }] = listPendingSubagentNotifications({ childConvId: child });
      appendMessages(child, [createStoredUserMessage(task, "gpt-5.4", childStartedAt)]);
      if (mode === "new prompt" || mode === "manual replay" || mode === "completed") {
        appendMessages(child, [{ role: "assistant", content: "done", metadata: {
          startedAt: childStartedAt, endedAt: 2, model: "gpt-5.4", tokens: 1,
          subagentTaskResult: id, subagentTaskTurnId: "old",
        } }]);
        if (mode === "new prompt") appendMessages(child, [createStoredUserMessage("owner", "gpt-5.4", 3)]);
      }
      const path = pendingSubagentNotificationsPath(), tmp = `${markers.interruptedStreamsPath()}.${process.pid}.tmp`;
      try {
        await diskSettled(path);
        const old = readFileSync(path, "utf8");
        const turnId = mode === "legacy" ? undefined : mode === "manual replay" ? "manual" : "old";
        if (mode !== "sidecar only") writeInterruptedTurns(new Map([[child, { turnId }]]));
        resetConversationActivityForTest();
        const progress = new Map([[id, { unreadable: { childConvId: child, startedAt: childStartedAt } }]]);
        expect(recoverInterruptedStreams(server as never, [], progress)).toEqual([]);
        expect(getConversationActivityCounts(top).subagentCount).toBe(1);
        if (mode === "new journal") writeInterruptedTurns(new Map([[child, { turnId: "replacement" }]]));
        const abort = () => getExocortexToolRuntime(server as never)!.execute({ abort: child }, top);
        if (mode === "retry") {
          mkdirSync(tmp);
          const failed = await abort();
          expect(failed.isError).toBe(true);
          expect(failed.output).toContain("could not save");
          rmSync(tmp, { recursive: true });
        }
        if (mode.endsWith("replacement")) {
          const disk = await import("./disk-queue"), settle = disk.diskSettled;
          const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
          const wait = spyOn(disk, "diskSettled").mockImplementationOnce(async (...args) => {
            entered.resolve();
            await gate.promise;
            await settle(...args);
          });
          try {
            const stop = abort();
            await Promise.race([entered.promise, stop]);
            expect(wait).toHaveBeenCalled();
            expect(getConversationActivityCounts(top).subagentCount).toBe(0);
            const next = runtime.begin({ convId: top }, child, "next", 9, 1, true);
            setSubagentActive(top, child, true, { title: "next", startedAt: 9 });
            if (mode === "held replacement") {
              setSubagentActive(child, grandchild, true, { title: "lane", startedAt: 10 });
              runtime.complete(child, text("Holding."));
            } else setActiveJob(child, new AbortController(), 9);
            gate.resolve();
            expect((await stop).isError).toBe(false);
            expect(listPendingSubagentNotifications({ childConvId: child })).toMatchObject([{
              id: next.id, state: mode === "held replacement" ? "held" : "running",
            }]);
            expect(getConversationActivityCounts(top).subagentCount).toBe(1);
            return;
          } finally {
            gate.resolve();
            wait.mockRestore();
          }
        }
        const stopped = await abort();
        expect(stopped.isError).toBe(false);
        if (mode !== "retry") expect(JSON.parse(stopped.output)).toMatchObject({ status: "aborted" });
        expect(getConversationActivityCounts(top).subagentCount).toBe(0);
        expect(markers.readInterruptedStreamIds()).toEqual(mode === "new journal" ? [child] : []);
        if (mode === "stale notice") writeFileSync(path, old);
        reloadPendingSubagentNotifications();
        if (mode === "unreadable again") {
          const read = spyOn(store, "completedTaskReply").mockImplementation(() => { throw new Error("unavailable"); });
          try {
            expect(recoverInterruptedStreams(server as never)).toEqual([]);
            expect(markers.readInterruptedTurns().has(child)).toBe(true);
          } finally { read.mockRestore(); }
        }
        const later = ["new prompt", "new journal", "manual replay"].includes(mode);
        expect(recoverInterruptedStreams(server as never)).toEqual(later ? [child] : []);
        expect(listPendingSubagentNotifications({ childConvId: child })).toEqual([]);
        expect(markers.readInterruptedTurns().size).toBe(0);
      } finally {
        if (mode === "retry") rmSync(tmp, { recursive: true, force: true });
        clearInterruptedStreamIds();
        await handle.stop();
      }
    },
  );

  test("a verified absent prompt is not read again after consuming restart markers", async () => {
    const { child, grandchild, server, handle } = family();
    const store = await import("./conversations");
    const progress = await readSubagentProgress();
    const read = spyOn(store, "hasUserTask").mockImplementation(() => { throw new Error("unexpected late read"); });
    try {
      writeInterruptedTurns(new Map([[child, { turnId: "task" }], [grandchild, { turnId: "peer" }]]));
      expect(recoverInterruptedStreams(server as never, [], progress)).toEqual([child, grandchild]);
      expect(read).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
      clearInterruptedStreamIds();
      await handle.stop();
    }
  });

  test.each(["queued", "delivered", "held queued", "held delivered", "moved queued", "moved delivered"])(
    "startup honors a report written ahead of its notice file (%s)", async mode => {
      const { top, child, grandchild, runtime, server, handle } = family();
      const store = await import("./conversations");
      const manager = mkId("new-parent");
      create(manager, "openai", "gpt-5.4", manager);
      for (const id of [top, manager]) setActiveJob(id, new AbortController(), Date.now());
      const path = pendingSubagentNotificationsPath();
      const moved = mode.startsWith("moved"), held = mode.startsWith("held"), delivered = mode.endsWith("delivered");
      const parent = moved ? manager : top;
      try {
        if (held) setSubagentActive(child, grandchild, true, { title: "lane", startedAt: 2 });
        if (held || moved) runtime.complete(child, text("Report."));
        await diskSettled(path);
        const previous = readFileSync(path);
        if (held) {
          setSubagentActive(child, grandchild, false);
          runtime.releaseHeld!();
        } else if (moved) {
          setSubagentPolicy(child, { parentConversationId: manager, allowEdits: true, parentSystemInstructions: "", depth: 1, reparented: true });
          runtime.retarget!(child, top, manager, 1);
        } else runtime.complete(child, { ...text("Stopped."), ok: false, aborted: true });
        if (mode === "queued") {
          await handle({} as never, { type: "update_queued_message", queueId: getQueuedMessages(parent)[0].id, text: "Owner edit.", timing: "next-turn" });
        }
        const [entry] = getQueuedMessages(parent);
        const id = entry.subagentNotificationId!;
        if (delivered) {
          appendMessages(parent, [createStoredUserMessage(entry.text, "gpt-5.4", Date.now(), undefined, {
            queueEntryId: entry.id, subagentNotificationId: id,
          })]);
          removeQueuedMessageById(entry.id);
          acknowledgeSubagentNotification(id);
        }
        store.flushAll();
        await queuedChangesStored();
        await diskSettled(path);
        // The database committed, but the daemon exited before the notice
        // file was replaced. The new process sees its previous contents.
        writeFileSync(path, previous);
        resetConversationActivityForTest();
        reloadPendingSubagentNotifications();
        loadQueuedMessagesFromDisk();
        await store.dropDeliveredQueueEntries();
        const progress = await readSubagentProgress();
        expect(recoverInterruptedStreams(server as never, [], progress)).toEqual([]);
        runtime.releaseHeld!();
        runtime.deliverReady();
        await queuedChangesStored();
        const queued = [...getQueuedMessages(top), ...getQueuedMessages(manager)].filter(item => item.subagentNotificationId === id);
        expect(queued).toEqual(delivered ? [] : [entry]);
        const pending = listPendingSubagentNotifications({ childConvId: child });
        expect(pending).toMatchObject(delivered ? [] : [{ id, parentConvId: parent, state: "ready", text: entry.text }]);
        expect(getConversationActivityCounts(parent).subagentCount).toBe(0);
        if (mode === "queued") {
          // A second boot still cannot tell the edit from the original.
          await diskSettled(path);
          reloadPendingSubagentNotifications();
          await readSubagentProgress();
          const exo = getExocortexToolRuntime(server as never)!;
          const move = await exo.execute({ reparent: { conversations: [child], parent: manager } }, top);
          expect(move.isError).toBe(true);
          expect(JSON.parse(move.output).error).toContain("original queued notice");
          expect(JSON.parse(move.output).error).toContain(`Deliver or withdraw it in ${top} first.`);
          expect(getQueuedMessages(parent)).toEqual([entry]);
          expect(getQueuedMessages(manager)).toEqual([]);
        }
      } finally {
        await handle.stop();
      }
    },
  );

  test.each(["held", "running"])("a restored %s notice follows its saved assignment", async mode => {
    const { top, child, grandchild, runtime, server: s } = family();
    const store = await import("./conversations");
    const manager = mkId("new-parent");
    create(manager, "openai", "gpt-5.4", manager);
    for (const id of [top, manager]) setActiveJob(id, new AbortController(), Date.now());
    if (mode === "held") {
      setSubagentActive(child, grandchild, true, { title: "lane", startedAt: 2 });
      runtime.complete(child, text("Report."));
    }
    const path = pendingSubagentNotificationsPath();
    await diskSettled(path);
    const tmp = `${path}.${process.pid}.tmp`;
    mkdirSync(tmp);
    try {
      const exo = getExocortexToolRuntime(s as never)!;
      const move = await exo.execute({ reparent: { conversations: [child], parent: manager } }, top);
      expect(move.isError).not.toBe(true);
      expect(store.getPolicyMetadata(child)?.subagentPolicy?.parentConversationId).toBe(manager);
      await expect(diskSettled(path)).rejects.toThrow();
    } finally { rmSync(tmp, { recursive: true }); }
    resetConversationActivityForTest();
    reloadPendingSubagentNotifications();
    await readSubagentProgress();
    if (mode === "running") runtime.complete(child, text("Report."));
    else runtime.releaseHeld!();
    await queuedChangesStored();
    const deliveries = [top, manager].flatMap(id => getQueuedMessages(id)).filter(entry => entry.subagentNotificationId);
    expect(deliveries.map(entry => entry.convId)).toEqual([manager]);
  });

  test.each(["held", "delivered"])("a second move waits for the first assignment or receipt (%s)", async mode => {
    const { top, child, grandchild, runtime, server: s } = family();
    const store = await import("./conversations");
    const middle = mkId("middle"), final = mkId("final");
    for (const chat of [middle, final]) create(chat, "openai", "gpt-5.4", chat);
    for (const id of [top, middle, final]) setActiveJob(id, new AbortController(), Date.now());
    // Keep the file non-empty even when acknowledging this child's report.
    runtime.begin({ convId: child }, grandchild, "lane", 2, 0, true);
    if (mode === "held") {
      setSubagentActive(child, grandchild, true, { title: "lane", startedAt: 2 });
      runtime.complete(child, text("Report."));
    }
    const path = pendingSubagentNotificationsPath();
    await diskSettled(path);
    const tmp = `${path}.${process.pid}.tmp`;
    const exo = getExocortexToolRuntime(s as never)!;
    const move = (parent: string) => exo.execute({ reparent: { conversations: [child], parent } }, top);
    mkdirSync(tmp);
    try {
      const result = await move(middle);
      expect(result.isError).not.toBe(true);
      expect(JSON.parse(result.output).warning).toContain("lost on restart");
      if (mode === "delivered") {
        runtime.complete(child, text("Report."));
        await queuedChangesStored();
        const entry = getQueuedMessages(middle).find(message => message.subagentNotificationId)!;
        appendMessages(middle, [createStoredUserMessage(entry.text, "gpt-5.4", Date.now(), undefined, {
          queueEntryId: entry.id, subagentNotificationId: entry.subagentNotificationId,
        })]);
        removeQueuedMessageById(entry.id);
        acknowledgeSubagentNotification(entry.subagentNotificationId!);
      }
      await expect(diskSettled(path)).rejects.toThrow();
      const next = await move(final);
      expect(next.isError).toBe(true);
      expect(JSON.parse(next.output).error).toContain("previous move");
      expect(store.getPolicyMetadata(child)?.subagentPolicy?.parentConversationId).toBe(middle);
      expect(getQueuedMessages(final)).toEqual([]);
    } finally { rmSync(tmp, { recursive: true }); }
    expect((await move(final)).isError).not.toBe(true);
    await diskSettled(path);
    resetConversationActivityForTest();
    reloadPendingSubagentNotifications();
    await readSubagentProgress();
    runtime.releaseHeld!();
    await queuedChangesStored();
    const deliveries = [top, middle, final].flatMap(id => getQueuedMessages(id)).filter(entry => entry.subagentNotificationId);
    expect(deliveries.map(entry => entry.convId)).toEqual(mode === "held" ? [final] : []);
    if (mode === "delivered") expect(listPendingSubagentNotifications({ childConvId: child })).toEqual([]);
  });

  test.each(["missing", "stored", "queued"])("a moved notice retains the old parent's failed receipt check (%s)", async mode => {
    const { top, child, runtime, server: s } = family();
    const manager = mkId("new-parent");
    create(manager, "openai", "gpt-5.4", manager);
    for (const id of [top, manager]) setActiveJob(id, new AbortController(), Date.now());
    const [{ id }] = listPendingSubagentNotifications({ childConvId: child });
    const path = pendingSubagentNotificationsPath();
    await diskSettled(path);
    setSubagentPolicy(child, { parentConversationId: manager, allowEdits: true, parentSystemInstructions: "", depth: 1, reparented: true });
    if (mode === "stored") appendMessages(top, [createStoredUserMessage("Delivered.", "gpt-5.4", Date.now(), undefined, { subagentNotificationId: id })]);
    if (mode === "queued") await pushQueuedMessage(top, "Queued.", "next-turn", undefined, null, id);
    const store = await import("./conversations");
    store.flushAll();
    reloadPendingSubagentNotifications();
    const lookup = store.askOffThread;
    const read = spyOn(store, "askOffThread").mockImplementation(async (question, ...args) => {
      if (question === "hasMessageMetadata" && args[0] === top) throw new Error("receipt unavailable");
      return lookup(question, ...args);
    });
    try {
      await readSubagentProgress();
      expect(mayHaveBeenDelivered(id)).toBe(true);
      // Delivery and a further move must both wait for that receipt.
      runtime.complete(child, text("Report."));
      const again = await getExocortexToolRuntime(s as never)!.execute({ reparent: { conversations: [child], parent: top } }, manager);
      expect(again.isError).toBe(true);
      expect(getSummary(child)?.parentConversationId).toBe(manager);
      expect(getQueuedMessages(manager)).toEqual([]);
    } finally { read.mockRestore(); }
    // A second exit still cannot forget the old recipient.
    await diskSettled(path);
    reloadPendingSubagentNotifications();
    await readSubagentProgress();
    runtime.deliverReady();
    await queuedChangesStored();
    const entries = [...getQueuedMessages(top), ...getQueuedMessages(manager)].filter(entry => entry.subagentNotificationId === id);
    expect(entries.map(entry => entry.convId)).toEqual(mode === "queued" ? [top] : mode === "stored" ? [] : [manager]);
  });

  test.each(["explicit", "ask", "legacy", "initial", "ready"])("policy recovery preserves a distinct notice target (%s)", async mode => {
    const { top, child, runtime } = family();
    const manager = mkId("new-parent"), peer = mkId("peer");
    for (const id of [peer, manager]) create(id, "openai", "gpt-5.4", id);
    for (const id of [top, peer, manager]) setActiveJob(id, new AbortController(), Date.now());
    const separate = mode === "explicit" || mode === "ask";
    if (separate) {
      markSubagentNotificationsReported(child, top);
      runtime.complete(child, text("Reported."));
      runtime.begin({ convId: peer }, child, "reply to me", 2, null, mode === "explicit", undefined, true);
    }
    if (mode === "ready") settlePendingSubagentNotifications(child, text("In delivery."));
    const path = pendingSubagentNotificationsPath();
    await diskSettled(path);
    if (mode === "legacy") {
      const file = JSON.parse(readFileSync(path, "utf8"));
      delete file.notifications[0].followsParent;
      writeFileSync(path, JSON.stringify(file));
    }
    setSubagentPolicy(child, { parentConversationId: manager, allowEdits: true, parentSystemInstructions: "", depth: 1, reparented: mode !== "initial" });
    reloadPendingSubagentNotifications();
    await readSubagentProgress();
    runtime.complete(child, text("Report."));
    await queuedChangesStored();
    const deliveries = [top, peer, manager].flatMap(id => getQueuedMessages(id)).filter(entry => entry.subagentNotificationId);
    expect(deliveries.map(entry => entry.convId)).toEqual([separate ? peer : top]);
  });

  test("a held notice survives a daemon restart: still listed as working, then sent once", async () => {
    const { top, child, runtime, server: s } = family();
    const wake = createChronoSchedule({ ownerConversationId: child, afterSeconds: 600, message: "next step" }).schedule!;
    runtime.complete(child, text("Next step in ten minutes."));
    expect(held(child)).toHaveLength(1);

    // A new daemon: in-memory Tasks are gone, the sidecar is read back.
    resetConversationActivityForTest();
    reloadPendingSubagentNotifications();
    createHandler(s as never);
    recoverInterruptedStreams(s as never);
    expect(getConversationActivityCounts(top).subagentCount).toBe(1);
    await Bun.sleep(60);
    expect(noticesTo(top)).toEqual([]);
    cancelChronoSchedule(wake.id);
    await until(() => noticesTo(top).length === 1);
    expect(noticesTo(top)[0]).toContain("Next step in ten minutes.");
    expect(getConversationActivityCounts(top).subagentCount).toBe(0);
    await Bun.sleep(60);
    expect(noticesTo(top)).toHaveLength(1);
  });

  test("a wake due soon holds the turn's notice; wakes hours away do not, and the notice names them", () => {
    const { top, child, runtime } = family();
    createChronoSchedule({ ownerConversationId: child, afterSeconds: 17 * 3600, message: "daily check" });
    createChronoSchedule({ ownerConversationId: child, afterSeconds: 40 * 3600, message: "next check" });
    runtime.complete(child, text("Logged today's run."));
    expect(held(child)).toEqual([]);
    expect(noticesTo(top)).toHaveLength(1);
    expect(noticesTo(top)[0]).toStartWith(`[notification] Subagent finished without a report: exo:${child}`);
    expect(noticesTo(top)[0]).toContain("(still waiting on: 2 scheduled wakes (next in 17 h))");
    expect(noticesTo(top)[0]).toContain("Logged today's run.");

    // An unreported task with a wake within the window is mid-work: held.
    runtime.begin({ convId: top }, child, "next task", 3, 1, true);
    createChronoSchedule({ ownerConversationId: child, afterSeconds: 25 * 60, message: "build done?" });
    runtime.complete(child, text("Build started."));
    expect(held(child)).toHaveLength(1);
    expect(noticesTo(top)).toHaveLength(1);
  });

  test("after a restart, the sweep sends a notice held only for wakes hours away", async () => {
    const { top, child, server: s } = family();
    createChronoSchedule({ ownerConversationId: child, afterSeconds: 17 * 3600, message: "daily check" });
    // Held by an older daemon that counted any one-shot wake.
    settlePendingSubagentNotifications(child, { ...text("Game Awards result."), pendingWork: ["1 scheduled wake (next in 17 h)"], awaitsWake: true });
    expect(held(child)).toHaveLength(1);
    expect(noticesTo(top)).toEqual([]);

    resetConversationActivityForTest();
    reloadPendingSubagentNotifications();
    createHandler(s as never);
    recoverInterruptedStreams(s as never);
    await until(() => noticesTo(top).length === 1);
    expect(noticesTo(top)[0]).toContain("Game Awards result.");
    expect(held(child)).toEqual([]);
    expect(getConversationActivityCounts(top).subagentCount).toBe(0);
    await Bun.sleep(60);
    expect(noticesTo(top)).toHaveLength(1);
  });

  for (const mode of ["single", "batch", "folder"]) {
    test(`undoing ${mode} deletion delivers results queued before deletion and completed in trash once`, async () => {
      const { top, child, grandchild, runtime, handle } = family();
      const folder = mode === "folder" ? createFolder("Rounds") : null;
      if (folder) moveConversationToFolder(top, folder.id);
      setSubagentPolicy(grandchild, { parentConversationId: top, allowEdits: true, parentSystemInstructions: "", depth: 1 });
      runtime.begin({ convId: top }, grandchild, "second", 2, 1, true);
      setActiveJob(top, new AbortController(), Date.now());
      runtime.complete(child, text("First result."));
      expect(getQueuedMessages(top)).toHaveLength(1);
      if (folder) await handle({} as never, { type: "delete_folder", folderId: folder.id });
      else if (mode === "batch") await handle({} as never, { type: "delete_conversations", convIds: [top, child] });
      else await handle({} as never, { type: "delete_conversation", convId: top });
      expect(getSummary(top)).toBeNull();
      expect(getQueuedMessages(top)).toHaveLength(0);
      runtime.complete(grandchild, text("Second result."));
      expect(noticesTo(top)).toHaveLength(0);
      expect(listPendingSubagentNotifications({ state: "ready" })).toHaveLength(2);
      // On restart the parent is still absent. Neither result can go out yet.
      reloadPendingSubagentNotifications();
      await resolveUncertainNotifications();
      runtime.deliverReady();
      expect(noticesTo(top)).toHaveLength(0);
      await handle({} as never, { type: "undo_delete" });
      expect(getSummary(top)?.id).toBe(top);
      expect(noticesTo(top)).toHaveLength(2);
      expect(noticesTo(top)[0]).toContain("First result.");
      expect(noticesTo(top)[1]).toContain("Second result.");
      await handle({} as never, { type: "redo_delete" });
      expect(getSummary(top)).toBeNull();
      await handle({} as never, { type: "undo_delete" });
      expect(getSummary(top)?.id).toBe(top);
      expect(noticesTo(top)).toHaveLength(2);
      expect(listPendingSubagentNotifications()).toHaveLength(0);
      if (folder) deleteFolder(folder.id, "unwrap", false);
    });
  }

  test.each(["single", "batch", "folder", "held", "received", "redo", "queue only", "read refused", "edit accepted", "edit refused", "write refused", "purge"])(
    "a parent in trash preserves only the edited child notice (%s)", async mode => {
      setQueuePumpDelayForTest(2);
      using reset = { [Symbol.dispose]() { setQueuePumpDelayForTest(null); } };
      const { top, child, grandchild, runtime, handle } = family();
      const store = await import("./conversations");
      const queue = await import("./message-queue");
      const folder = mode === "folder" ? createFolder("Edited reports") : null;
      if (folder) moveConversationToFolder(top, folder.id);
      setActiveJob(top, new AbortController(), Date.now());
      runtime.complete(child, text("Private work log."));
      await queuedChangesStored();
      await pendingSubagentNotificationsStored();
      const [entry] = getQueuedMessages(top);
      const images = [{ mediaType: "image/png" as const, base64: "iVBORw0KGgo=", sizeBytes: 8 }];
      const send = (type: "undo_delete" | "redo_delete") => handle({} as never, { type });
      const calls = () => (orchestrateSendMessage.mock.calls as unknown[][]).filter(call => call[3] === top);
      const gate = Promise.withResolvers<void>();
      const save = persistence.saveQueuedMessages;
      const write = spyOn(persistence, "saveQueuedMessages");
      const read = spyOn(store, "askOffThread");
      try {
        const delayed = mode === "edit accepted" || mode === "edit refused";
        if (delayed) write.mockImplementationOnce(async entries => {
          await gate.promise;
          if (mode === "edit refused") throw new Error("edit refused");
          await save(entries);
        });
        const edit = handle({} as never, { type: "update_queued_message", queueId: entry.id, text: "Owner edit.", timing: "next-turn", images });
        if (delayed) await until(() => !!queuedMessageEdit(entry.id));
        else await edit;
        if (mode === "held") await queue.holdRejectedNotice(entry.id);
        if (mode === "received") {
          appendMessages(top, [createStoredUserMessage("Owner edit.", "gpt-5.4", Date.now(), images, {
            queueEntryId: entry.id, subagentNotificationId: entry.subagentNotificationId,
          })]);
        }
        if (mode === "queue only") {
          acknowledgeSubagentNotification(entry.subagentNotificationId!);
          await pendingSubagentNotificationsStored();
        }
        if (mode === "write refused") {
          await pushQueuedMessage(top, "Ordinary input.", "next-turn");
          write.mockImplementationOnce(async () => { throw new Error("queue save refused"); });
        }
        if (mode === "purge") {
          queue.setMessageQueuePersistenceFailureForTest(new Error("queue cleanup refused"));
          try { expect(store.purge(top)).toBe(true); }
          finally { queue.setMessageQueuePersistenceFailureForTest(null); }
          expect(getQueuedMessages(top)).toEqual([]);
        } else if (folder) await handle({} as never, { type: "delete_folder", folderId: folder.id });
        else if (mode === "batch") await handle({} as never, { type: "delete_conversations", convIds: [top, child] });
        else await handle({} as never, { type: "delete_conversation", convId: top });
        gate.resolve();
        if (mode === "edit refused") await expect(edit).rejects.toThrow("edit refused");
        else await edit;
        expect(getSummary(top)).toBeNull();
        if (mode === "write refused") await queuedChangesStored()?.catch(() => {});
        await queuedChangesStored();
        await pendingSubagentNotificationsStored();
        await persistence.allStored();
        reloadPendingSubagentNotifications();
        loadQueuedMessagesFromDisk();
        await store.dropDeliveredQueueEntries();
        await readSubagentProgress();
        runtime.deliverReady();
        expect(calls()).toEqual([]);
        expect(getQueuedMessages(top)).toEqual([]);
        expect(store.countQueuedMessages(top)).toBe(0);
        expect(queue.listInternalQueuedMessages().some(row => row.id === entry.id)).toBe(false);
        expect(queue.listQueuedMessages().some(row => row.id === entry.id)).toBe(false);
        if (mode === "purge") {
          expect(listPendingSubagentNotifications({ childConvId: child })).toEqual([]);
          expect(persistence.loadQueuedMessages().some(row => row.id === entry.id)).toBe(false);
          return;
        }
        if (mode === "single") {
          await expect(handle({} as never, { type: "unqueue_message", queueId: entry.id })).rejects.toThrow("trash");
          runtime.begin({ convId: top }, grandchild, "another", 2, 1, true);
          runtime.complete(grandchild, text("Second report."));
          expect(calls()).toEqual([]);
        }
        if (mode === "read refused") read.mockImplementationOnce(async () => { throw new Error("receipt refused"); });
        await send("undo_delete");
        if (mode === "read refused") {
          expect(getQueuedMessages(top)).toEqual([]);
          expect(calls()).toEqual([]);
          await resolveUncertainNotifications();
        }
        if (mode === "received") {
          expect(calls()).toEqual([]);
          expect(getQueuedMessages(top)).toEqual([]);
          expect(listPendingSubagentNotifications({ childConvId: child })).toEqual([]);
          return;
        }
        if (mode === "redo") {
          await send("redo_delete");
          expect(getQueuedMessages(top)).toEqual([]);
          await send("undo_delete");
        }
        if (mode === "held") {
          expect(getQueuedMessages(top)).toMatchObject([{ id: entry.id, text: "Owner edit.", images }]);
          expect(getQueuedMessages(top, { forDelivery: true })).toEqual([]);
          expect(calls()).toEqual([]);
          await handle({} as never, { type: "unqueue_message", queueId: entry.id, requirePresent: true });
        } else {
          await until(() => calls().length >= (mode === "single" ? 2 : 1));
          if (mode === "edit refused") expect(calls()[0][4]).toBe(entry.text);
          else {
            expect(calls()[0][4]).toBe("Owner edit.");
            expect(calls()[0][7]).toEqual(images);
          }
          if (mode === "single") expect(calls()[1][4]).toContain("Second report.");
        }
        runtime.deliverReady();
        expect(calls()).toHaveLength(mode === "held" ? 0 : mode === "single" ? 2 : 1);
        expect(getQueuedMessages(top)).toEqual([]);
        expect(listPendingSubagentNotifications({ childConvId: child })).toEqual([]);
      } finally {
        gate.resolve();
        read.mockRestore();
        write.mockRestore();
        await handle.stop();
        if (folder) deleteFolder(folder.id, "unwrap", false);
      }
    },
  );

  for (const mode of ["single", "batch", "folder"]) {
    test(`overlapping redo and undo of ${mode} deletion restores a queued notice`, async () => {
      const { top, child, grandchild, runtime, handle } = family();
      const folder = mode === "folder" ? createFolder("Redo rounds") : null;
      if (folder) moveConversationToFolder(top, folder.id);
      if (folder) await handle({} as never, { type: "delete_folder", folderId: folder.id });
      else if (mode === "batch") await handle({} as never, { type: "delete_conversations", convIds: [top, grandchild] });
      else await handle({} as never, { type: "delete_conversation", convId: top });
      await handle({} as never, { type: "undo_delete" });
      setActiveJob(top, new AbortController(), Date.now());
      runtime.complete(child, text("Result."));
      expect(getQueuedMessages(top)).toHaveLength(1);
      await Promise.all([handle({} as never, { type: "redo_delete" }), handle({} as never, { type: "undo_delete" })]);
      expect(getSummary(top)?.id).toBe(top);
      expect(noticesTo(top)).toHaveLength(1);
      expect(listPendingSubagentNotifications()).toHaveLength(0);
      if (folder) deleteFolder(folder.id, "unwrap", false);
    });
  }

  test("undo retries only the restored parent, even for notices from the same sender", async () => {
    const { top, child, grandchild, runtime, handle } = family();
    const missing = mkId("still-deleted");
    create(missing, "openai", "gpt-5.4", missing);
    await handle({} as never, { type: "delete_conversation", convId: missing });
    await handle({} as never, { type: "delete_conversation", convId: top });
    runtime.complete(child, text("For restored."));
    for (const convId of [missing, grandchild]) {
      runtime.begin({ convId }, child, "another ask", 2, 1, false);
      settlePendingSubagentNotifications(child, text("Other result."));
    }
    await handle({} as never, { type: "undo_delete" });
    expect(noticesTo(top)).toHaveLength(1);
    expect(orchestrateSendMessage).toHaveBeenCalledTimes(1);
    expect(listPendingSubagentNotifications().map(record => record.parentConvId)).toEqual([missing, grandchild]);
    expect(getSummary(missing)).toBeNull();
  });

  test("a result already accepted by the live parent is not requeued on restore", async () => {
    const { top, child, runtime, handle } = family();
    runtime.complete(child, text("Accepted."));
    expect(noticesTo(top)).toHaveLength(1);
    await handle({} as never, { type: "delete_conversation", convId: top });
    await handle({} as never, { type: "undo_delete" });
    expect(getSummary(top)?.id).toBe(top);
    expect(noticesTo(top)).toHaveLength(1);
    expect(getQueuedMessages(top)).toHaveLength(0);
  });

  test("undo after queue admission committed the prompt but before its acknowledgement does not resend", async () => {
    const { top, child, runtime, handle } = family();
    setActiveJob(top, new AbortController(), Date.now());
    runtime.complete(child, text("Queued result."));
    const [entry] = getQueuedMessages(top);
    // The queue pump appended the prompt. Deletion clears its active job
    // before saved() returns, so orchestration exits before acknowledging it.
    expect(appendMessages(top, [createStoredUserMessage(entry.text, "gpt-5.4", Date.now(), undefined, {
      queueEntryId: entry.id, subagentNotificationId: entry.subagentNotificationId, automation: entry.automation,
    })])).toBe(true);
    await handle({} as never, { type: "delete_conversation", convId: top });
    expect(listPendingSubagentNotifications({ state: "ready" })).toHaveLength(1);
    await handle({} as never, { type: "undo_delete" });
    expect(getSummary(top)?.id).toBe(top);
    await until(() => listPendingSubagentNotifications().length === 0);
    expect(noticesTo(top)).toHaveLength(0);
    expect(getQueuedMessages(top)).toHaveLength(0);
  });

  test("undo during direct delivery does not send or queue an in-flight notice again", async () => {
    const { top, child, runtime, handle } = family();
    const accepted = Promise.withResolvers<void>();
    orchestrateSendMessage.mockImplementationOnce(async (...args) => {
      await accepted.promise;
      return acceptTurn(...args);
    });
    runtime.complete(child, text("Live result."));
    expect(noticesTo(top)).toHaveLength(1);
    try {
      await handle({} as never, { type: "delete_conversation", convId: top });
      await handle({} as never, { type: "undo_delete" });
      expect(getSummary(top)?.id).toBe(top);
      expect(noticesTo(top)).toHaveLength(1);
      expect(getQueuedMessages(top)).toHaveLength(0);
    } finally {
      accepted.resolve();
    }
    await until(() => listPendingSubagentNotifications().length === 0);
  });

  test.each(["strict", "legacy", "new question"])("withdrawing an explicit report waits for its receipt and can retry a refused write (%s)", async mode => {
    const { top, child, grandchild, runtime, server: s, handle } = family();
    setActiveJob(top, new AbortController(), Date.now());
    const path = pendingSubagentNotificationsPath();
    await diskSettled(path);
    const fs = await import("node:fs/promises");
    const rename = fs.rename;
    const gate = Promise.withResolvers<void>();
    let preflight = true, saving = false, refused = true;
    const stall = spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (to === path) {
        if (preflight) preflight = false;
        else {
          saving = true;
          await gate.promise;
          if (refused) throw new Error("report receipt refused");
        }
      }
      return rename(from, to);
    });
    try {
      const report = await getExocortexToolRuntime(s as never)!.execute({ message: { conversation: "parent", text: "Explicit answer." } }, child);
      expect(report.isError, report.output).toBe(false);
      await until(() => saving);
      const [entry] = getQueuedMessages(top);
      const strict = mode !== "legacy";
      const cancel = () => handle({} as never, { type: "unqueue_message", queueId: entry.id, ...(strict ? { requirePresent: true } : {}) });
      let done = false;
      const result = cancel().then(() => "accepted", () => "refused").finally(() => { done = true; });
      await until(() => done || !!queuedMessageEdit(entry.id) || !getQueuedMessageById(entry.id));
      const note = await pushQueuedMessage(top, "Separate note.", "next-turn", undefined, undefined, undefined, undefined, undefined,
        { kind: "exo_send", sourceId: grandchild });
      await handle({} as never, { type: "unqueue_message", queueId: note.id, requirePresent: true });
      expect(done).toBe(false);
      if (mode === "new question") runtime.relayFollowUp!(child, { kind: "exo_send", sourceId: top }, "One more thing.", 8);
      gate.resolve();
      expect(await result).toBe("refused");
      await expect(cancel()).rejects.toThrow("report receipt refused");
      expect(getQueuedMessageById(entry.id)).toEqual(strict ? entry : undefined);
      refused = false;
      await cancel();
      expect(getQueuedMessages(top)).toHaveLength(0);
      reloadPendingSubagentNotifications();
      await resolveUncertainNotifications();
      runtime.complete(child, text("Private work log."));
      await queuedChangesStored();
      expect(getQueuedMessages(top).map(e => e.automation?.kind)).toEqual(mode === "new question" ? ["subagent_completion"] : []);
    } finally {
      refused = false;
      gate.resolve();
      stall.mockRestore();
      await handle.stop();
    }
  });

  test.each(["legacy", "strict", "pre-upgrade", "preflight refused", "removal refused", "edit refused", "receipt refused",
    "changed id", "old row", "pending move", "withdraw then move", "move then edit"])(
    "the edited queue row owns its report across an interrupted withdrawal (%s)", async mode => {
      const { top, child, runtime, server: s, handle } = family();
      const other = mkId("next-recipient");
      create(other, "openai", "gpt-5.4", other);
      for (const id of [top, other]) setActiveJob(id, new AbortController(), Date.now());
      runtime.complete(child, text("Original work log."));
      await queuedChangesStored();
      await pendingSubagentNotificationsStored();
      const [entry] = getQueuedMessages(top);
      const { updateQueuedMessage } = await import("./message-queue");
      const disk = await import("./disk-queue");
      const path = pendingSubagentNotificationsPath();
      const gate = Promise.withResolvers<void>();
      const settle = disk.diskSettled;
      const barrier = spyOn(disk, "diskSettled");
      const writes = spyOn(persistence, "saveQueuedMessages");
      const move = () => getExocortexToolRuntime(s as never)!.execute({ reparent: { conversations: [child], parent: other } }, top);
      const edit = () => handle({} as never, { type: "update_queued_message", queueId: entry.id, text: "Approved edit.", timing: "next-turn" });
      const withdraw = () => handle({} as never, { type: "unqueue_message", queueId: entry.id, ...(mode === "strict" ? { requirePresent: true } : {}) });
      const record = () => listPendingSubagentNotifications({ childConvId: child })[0];
      const reboot = async (oldFile?: string) => {
        await queuedChangesStored();
        await pendingSubagentNotificationsStored();
        if (oldFile) writeFileSync(path, oldFile);
        reloadPendingSubagentNotifications();
        loadQueuedMessagesFromDisk();
        await readSubagentProgress();
        runtime.deliverReady();
        await queuedChangesStored();
      };
      try {
        if (mode === "move then edit") {
          barrier.mockImplementationOnce(async (...args) => { await gate.promise; await settle(...args); });
          const moving = move();
          await until(() => !!queuedMessageEdit(entry.id));
          const late = edit();
          gate.resolve();
          expect((await moving).isError).toBe(false);
          await late;
          await reboot();
          expect(record().editedQueueId).toBeUndefined();
          expect(getQueuedMessages(top)).toEqual([]);
          expect(getQueuedMessages(other).filter(row => row.subagentNotificationId)).toMatchObject([{ text: entry.text }]);
          return;
        }
        if (mode === "edit refused" || mode === "receipt refused") {
          if (mode === "edit refused") writes.mockImplementationOnce(async () => { throw new Error("queue refused"); });
          else barrier.mockImplementationOnce(async () => { throw new Error("receipt refused"); });
          await expect(edit()).rejects.toThrow("refused");
          await reboot();
          expect(record().editedQueueId).toBeUndefined();
          expect(getQueuedMessages(top)).toMatchObject([{ id: entry.id, text: entry.text }]);
          return;
        }
        if (mode === "pre-upgrade" || mode === "preflight refused" || mode === "withdraw then move") {
          // A previous daemon edited only the queue file.
          updateQueuedMessage(entry.id, "Approved edit.", "next-turn");
          await queuedChangesStored();
          expect(record().editedQueueId).toBeUndefined();
          if (mode === "preflight refused") {
            writes.mockClear();
            barrier.mockImplementationOnce(async () => { throw new Error("receipt refused"); });
            await expect(withdraw()).rejects.toThrow("receipt refused");
            expect(writes).not.toHaveBeenCalled();
            await reboot();
            expect(getQueuedMessages(top)).toMatchObject([{ id: entry.id, text: "Approved edit." }]);
          }
        } else {
          if (mode === "pending move") {
            barrier.mockImplementationOnce(async (...args) => { await gate.promise; await settle(...args); });
            const updating = edit();
            await until(() => !!record().editedQueueId);
            expect((await move()).isError).toBe(true);
            gate.resolve();
            await updating;
          } else await edit();
          expect(record().editedQueueId).toBe(entry.id);
        }
        if (mode === "old row" || mode === "changed id") {
          if (mode === "old row") updateQueuedMessage(entry.id, entry.text, "next-turn");
          else {
            removeQueuedMessageById(entry.id);
            await pushQueuedMessage(top, "Replacement.", "next-turn", undefined, null, entry.subagentNotificationId, undefined, undefined, entry.automation);
          }
          await reboot();
          expect(record().editedQueueId).toBeUndefined();
          if (mode === "old row") {
            expect((await move()).isError).toBe(false);
            await reboot();
            expect(getQueuedMessages(other).filter(row => row.subagentNotificationId)).toMatchObject([{ text: entry.text }]);
            expect(getQueuedMessages(top)).toEqual([]);
          } else expect(getQueuedMessages(top)).toMatchObject([{ text: "Replacement." }]);
          return;
        }
        if (mode === "removal refused") {
          barrier.mockImplementationOnce(async () => { throw new Error("final file refused"); });
          await expect(withdraw()).rejects.toThrow("final file refused");
          await reboot();
          expect(getQueuedMessages(top)).toMatchObject([{ id: entry.id, text: "Approved edit." }]);
        }
        // Capture the actual last file that can survive a crash between the
        // queue removal and final acknowledgement, including a peer write.
        let prior: string | undefined;
        if (!record().editedQueueId) {
          barrier.mockImplementationOnce(async (...args) => {
            await settle(...args);
            prior = readFileSync(path, "utf8");
            await gate.promise;
          });
        } else prior = readFileSync(path, "utf8");
        const removing = withdraw();
        if (!prior) {
          await until(() => !!prior);
          const peer = await pushQueuedMessage(other, "Peer note.", "next-turn");
          expect(persistence.loadQueuedMessages().some(row => row.id === entry.id && row.text === "Approved edit.")).toBe(true);
          if (mode === "withdraw then move") expect((await move()).isError).toBe(false);
          removeQueuedMessageById(peer.id);
          gate.resolve();
        }
        await removing;
        expect(JSON.parse(prior!).notifications[0].editedQueueId).toBe(entry.id);
        await reboot(prior);
        expect(record()).toBeUndefined();
        expect([...getQueuedMessages(top), ...getQueuedMessages(other)].filter(row => row.subagentNotificationId)).toEqual([]);
        expect(noticesTo(top)).toEqual([]);
        expect(noticesTo(other)).toEqual([]);
      } finally {
        gate.resolve();
        barrier.mockRestore();
        writes.mockRestore();
        await handle.stop();
      }
    },
  );

  test.each(["early", "legacy", "verified", "other parent", "other sender"])(
    "an explicit pullback during startup pays only the exact report (%s)", async mode => {
      const { top, child, grandchild, runtime, handle } = family();
      const { prepareSubagentReport } = await import("./subagent-notifications");
      for (const id of [top, grandchild]) setActiveJob(id, new AbortController(), Date.now());
      using intent = prepareSubagentReport(child, top);
      await intent.ready;
      const entry = await pushQueuedMessage(mode === "other parent" ? grandchild : top, "Early answer.", "next-turn",
        undefined, undefined, undefined, intent.queueId, undefined, { kind: "exo_send", sourceId: mode === "other sender" ? grandchild : child });
      reloadPendingSubagentNotifications();
      const cancel = () => handle({} as never, {
        type: "unqueue_message", queueId: entry.id, ...(mode === "legacy" ? {} : { requirePresent: true }),
      });
      if (mode === "verified") {
        const path = pendingSubagentNotificationsPath(), tmp = `${path}.${process.pid}.tmp`;
        mkdirSync(tmp);
        try {
          await resolveUncertainNotifications();
          await expect(diskSettled(path)).rejects.toThrow();
          await expect(cancel()).rejects.toThrow();
        } finally { rmSync(tmp, { recursive: true }); }
      }
      await cancel();
      reloadPendingSubagentNotifications();
      await resolveUncertainNotifications();
      runtime.complete(child, text("Private work log."));
      await queuedChangesStored();
      expect(getQueuedMessages(top).map(e => e.automation?.kind)).toEqual(mode.startsWith("other") ? ["subagent_completion"] : []);
    },
  );

  test("explicitly withdrawing a queued child notice also cancels delivery after restart", async () => {
    const { top, child, runtime, handle } = family();
    setActiveJob(top, new AbortController(), Date.now());
    runtime.complete(child, text("Withdraw this result."));
    const [{ id: queueId }] = getQueuedMessages(top);
    const path = pendingSubagentNotificationsPath();
    await diskSettled(path);
    expect(existsSync(path)).toBe(true);
    try {
      await Promise.all(["cancel", "retry"].map(reqId => handle({} as never, { type: "unqueue_message", queueId, reqId })));
      expect(getQueuedMessages(top)).toEqual([]);
      const remains = existsSync(path);
      reloadPendingSubagentNotifications();
      await resolveUncertainNotifications();
      runtime.deliverReady();
      expect(getQueuedMessages(top).map(message => message.text)).toEqual([]);
      expect(remains).toBe(false);
    } finally {
      await handle.stop();
    }
  });

  test.each([false, true])("a repeated withdrawal retries a failed notice write without dropping another edited entry (strict %s)", async strict => {
    const { top, child, grandchild, runtime, handle } = family();
    setActiveJob(top, new AbortController(), Date.now());
    runtime.complete(child, text("Take this one back."));
    const kept = runtime.begin({ convId: top }, grandchild, "separate task", 2, 0);
    runtime.complete(grandchild, text("Keep this one."));
    const [first, second] = getQueuedMessages(top);
    const cancel = () => handle({} as never, { type: "unqueue_message", queueId: first.id, ...(strict ? { requirePresent: true } : {}) });
    await handle({} as never, { type: "update_queued_message", queueId: second.id, text: "Edited.", timing: "next-turn" });
    await diskSettled(pendingSubagentNotificationsPath());
    const tmp = `${pendingSubagentNotificationsPath()}.${process.pid}.tmp`;
    mkdirSync(tmp);
    try {
      await expect(cancel()).rejects.toThrow();
      await expect(cancel()).rejects.toThrow();
      expect(getQueuedMessageById(first.id)).toEqual(strict ? first : undefined);
    } finally {
      rmSync(tmp, { recursive: true });
    }
    await cancel();
    expect(reloadPendingSubagentNotifications().map(item => item.id)).toEqual([kept.id]);
    await resolveUncertainNotifications();
    runtime.deliverReady();
    expect(getQueuedMessages(top)).toMatchObject([{ id: second.id, text: "Edited.", subagentNotificationId: kept.id }]);
    await handle.stop();
  });

  test.each(["reparent", "undo", "edited"])("failed strict withdrawal keeps both copies available for %s", async mode => {
    const { top, child, grandchild, runtime, server: s, handle } = family();
    setActiveJob(top, new AbortController(), Date.now());
    runtime.complete(child, text("Restore me."));
    const kept = runtime.begin({ convId: child }, grandchild, "other", 2, 0);
    const [entry] = getQueuedMessages(top);
    const cancel = () => handle({} as never, { type: "unqueue_message", queueId: entry.id, requirePresent: true });
    const path = pendingSubagentNotificationsPath();
    await diskSettled(path);
    const tmp = `${path}.${process.pid}.tmp`;
    mkdirSync(tmp);
    try { await expect(cancel()).rejects.toThrow(); }
    finally { rmSync(tmp, { recursive: true }); }
    expect(getQueuedMessageById(entry.id)).toEqual(entry);
    if (mode === "undo") {
      await handle({} as never, { type: "delete_conversation", convId: top });
      await handle({} as never, { type: "undo_delete" });
      expect(noticesTo(top)).toHaveLength(1);
    } else {
      const manager = mkId("manager");
      create(manager, "openai", "gpt-5.4", manager);
      setActiveJob(manager, new AbortController(), Date.now());
      if (mode === "edited") await handle({} as never, { type: "update_queued_message", queueId: entry.id, text: "Edited.", timing: "next-turn" });
      const move = await getExocortexToolRuntime(s as never)!.execute({ reparent: { conversations: [child], parent: manager } }, top);
      expect(move.isError).toBe(mode === "edited");
      const notices = [...getQueuedMessages(top), ...getQueuedMessages(manager)].filter(item => item.subagentNotificationId);
      expect(notices).toMatchObject([{
        convId: mode === "edited" ? top : manager, text: mode === "edited" ? "Edited." : entry.text,
        subagentNotificationId: entry.subagentNotificationId,
      }]);
    }
    expect(listPendingSubagentNotifications({ childConvId: grandchild })).toMatchObject([{ id: kept.id }]);
  });

  test.each(["abort", "reparent", "edit", "delete", "undo", "undo saved"])("a staged notice write respects a concurrent %s", async mode => {
    const { top, child, grandchild, runtime, server: s, handle } = family();
    const manager = mkId("manager");
    create(manager, "openai", "gpt-5.4", manager);
    for (const id of [top, manager]) setActiveJob(id, new AbortController(), Date.now());
    runtime.complete(child, text("Pending."));
    runtime.begin({ convId: child }, grandchild, "other", 2, 0);
    const [entry] = getQueuedMessages(top);
    const path = pendingSubagentNotificationsPath();
    await diskSettled(path);
    const disk = await import("./disk-queue");
    const settle = disk.diskSettled;
    const gate = Promise.withResolvers<void>();
    const saved = mode === "undo saved";
    let written = false;
    const wait = spyOn(disk, "diskSettled").mockImplementationOnce(async key => {
      try { await settle(key); }
      finally { written = true; await gate.promise; }
    });
    const tmp = `${path}.${process.pid}.tmp`;
    if (!saved) mkdirSync(tmp);
    try {
      const cancel = handle({} as never, { type: "unqueue_message", queueId: entry.id, requirePresent: true });
      await until(() => written);
      if (!saved) rmSync(tmp, { recursive: true });
      const exo = getExocortexToolRuntime(s as never)!;
      const editing = mode === "edit" ? handle({} as never, { type: "update_queued_message", queueId: entry.id, text: "Edited.", timing: "next-turn" }) : null;
      if (mode === "delete" || mode.startsWith("undo")) await handle({} as never, { type: "delete_conversation", convId: top });
      if (mode.startsWith("undo")) await handle({} as never, { type: "undo_delete" });
      expect(noticesTo(top)).toEqual([]);
      if (mode === "abort") expect((await exo.execute({ abort: top }, manager)).isError).not.toBe(true);
      if (mode === "reparent") expect((await exo.execute({ reparent: { conversations: [child], parent: manager } }, top)).isError).not.toBe(true);
      gate.resolve();
      if (saved) await cancel;
      else await expect(cancel).rejects.toThrow();
      await editing;
      if (mode === "delete" || mode.startsWith("undo")) {
        if (mode === "delete") await handle({} as never, { type: "undo_delete" });
        runtime.deliverReady();
        expect(noticesTo(top)).toHaveLength(saved ? 0 : 1);
        return;
      }
      await diskSettled(path);
      reloadPendingSubagentNotifications();
      await resolveUncertainNotifications();
      runtime.deliverReady();
      const entries = [...getQueuedMessages(top), ...getQueuedMessages(manager)].filter(item => item.subagentNotificationId === entry.subagentNotificationId);
      expect(entries).toMatchObject(mode === "abort" ? [] : [{ convId: top, text: mode === "edit" ? "Edited." : entry.text }]);
      expect(listPendingSubagentNotifications({ childConvId: child })).toMatchObject(mode === "abort" ? [] : [{ parentConvId: top, id: entry.subagentNotificationId }]);
    } finally {
      gate.resolve();
      wait.mockRestore();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test.each(["sync", "async"])("a refused old-parent cleanup cannot replay a delivered report at startup (%s)", async mode => {
    const { top, child, runtime, server: s } = family();
    const manager = mkId("manager");
    create(manager, "openai", "gpt-5.4", manager);
    setActiveJob(top, new AbortController(), Date.now());
    runtime.complete(child, text("Original."));
    await queuedChangesStored();
    const [entry] = getQueuedMessages(top);
    const store = await import("./conversations");
    const onSend = async (...args: unknown[]) => {
      const options = args[8] as { subagentNotificationId: string };
      appendMessages(manager, [createStoredUserMessage(String(args[4]), "gpt-5.4", Date.now(), undefined, {
        subagentNotificationId: options.subagentNotificationId,
      })]);
      return acceptTurn(...args);
    };
    orchestrateSendMessage.mockImplementation(onSend);
    let failed: boolean | undefined;
    const write = spyOn(persistence, "saveQueuedMessages").mockImplementation(() => {
      if (mode === "sync") throw new Error("transfer refused");
      return Promise.reject(new Error("transfer refused"));
    });
    try {
      const exo = getExocortexToolRuntime(s as never)!;
      failed = (await exo.execute({ reparent: { conversations: [child], parent: manager } }, top)).isError;
      runtime.deliverReady();
      store.flushAll();
      await diskSettled(pendingSubagentNotificationsPath());
    } finally {
      write.mockRestore();
      orchestrateSendMessage.mockImplementation(acceptTurn);
    }
    reloadPendingSubagentNotifications();
    loadQueuedMessagesFromDisk();
    await store.dropDeliveredQueueEntries();
    await readSubagentProgress();
    runtime.deliverReady();
    const queued = [...getQueuedMessages(top), ...getQueuedMessages(manager)].filter(item => item.subagentNotificationId === entry.subagentNotificationId);
    expect(queued.length + noticesTo(manager).length).toBe(1);
    expect(queued.map(item => item.convId)).toEqual([top]);
    expect(getSummary(child)?.parentConversationId).toBe(top);
    expect(failed).toBe(true);
  });

  test.each(["stored", "cancel", "late notice", "second move", "refusal after peer save"])(
    "queued report transfers recheck every target after the old queue save (%s)", async mode => {
      const { top, child, grandchild, runtime, server: s } = family();
      const manager = mkId("manager");
      create(manager, "openai", "gpt-5.4", manager);
      for (const id of [top, manager]) setActiveJob(id, new AbortController(), Date.now());
      setSubagentPolicy(grandchild, { parentConversationId: top, allowEdits: true, parentSystemInstructions: "", depth: 1 });
      runtime.begin({ convId: top }, grandchild, "sibling", 2, 0);
      runtime.complete(child, text("First."));
      runtime.complete(grandchild, text("Second."));
      await queuedChangesStored();
      const before = getQueuedMessages(top);
      const gate = Promise.withResolvers<void>();
      const save = persistence.saveQueuedMessages;
      const writes = spyOn(persistence, "saveQueuedMessages").mockImplementationOnce(async entries => {
        await save(entries);
        await gate.promise;
        if (mode === "refusal after peer save") throw new Error("refused after a later save");
      });
      try {
        const exo = getExocortexToolRuntime(s as never)!;
        const request = { reparent: { conversations: [child, grandchild], parent: manager } };
        const controller = new AbortController();
        const move = exo.execute(request, top, controller.signal);
        await until(() => writes.mock.calls.length > 0 && before.every(entry => !!queuedMessageEdit(entry.id)));
        expect(getQueuedMessages(top, { forDelivery: true })).toEqual([]);
        expect(getQueuedMessages(manager)).toEqual([]);
        expect(getSummary(child)?.parentConversationId).toBe(top);
        if (mode === "cancel") controller.abort();
        if (mode === "late notice") {
          runtime.begin({ convId: top }, child, "follow-up", 3, 0);
          runtime.complete(child, text("More."));
        }
        if (mode === "second move") expect((await exo.execute(request, top)).isError).toBe(true);
        const owner = await pushQueuedMessage(top, "Owner draft.", "next-turn");
        gate.resolve();
        const refused = !["stored", "second move"].includes(mode);
        if (mode === "cancel") await expect(move).rejects.toThrow("Aborted");
        else expect((await move).isError).toBe(refused);
        await queuedChangesStored();
        const target = refused ? top : manager;
        for (const id of [child, grandchild]) expect(getSummary(id)?.parentConversationId).toBe(target);
        const reports = persistence.loadQueuedMessages().filter(entry => entry.subagentNotificationId);
        expect(reports.map(entry => entry.convId)).toEqual(Array(mode === "late notice" ? 3 : 2).fill(target));
        expect(reports.slice(0, 2).map(entry => entry.text)).toEqual(before.map(entry => entry.text));
        expect(persistence.loadQueuedMessages().some(entry => entry.id === owner.id)).toBe(true);
      } finally {
        gate.resolve();
        writes.mockRestore();
      }
    },
  );

  for (const order of ["arrival first", "removal first"]) {
    test.each(["stored", "arrival refused", "removal refused", "both refused"])(
      "a queued notice still arriving at transfer (%s, " + order + ")", async mode => {
        const { top, child, runtime, server: s } = family();
        const manager = mkId("manager");
        create(manager, "openai", "gpt-5.4", manager);
        for (const id of [top, manager]) setActiveJob(id, new AbortController(), Date.now());
        const arrival = Promise.withResolvers<void>(), removal = Promise.withResolvers<void>();
        const save = persistence.saveQueuedMessages;
        const write = spyOn(persistence, "saveQueuedMessages").mockImplementationOnce(async entries => {
          await arrival.promise;
          if (mode === "arrival refused" || mode === "both refused") throw new Error("arrival refused");
          await save(entries);
        }).mockImplementationOnce(async entries => {
          await removal.promise;
          if (mode === "removal refused" || mode === "both refused") throw new Error("removal refused");
          await save(entries);
        });
        try {
          runtime.complete(child, text("Original."));
          const [entry] = getQueuedMessages(top);
          const store = await import("./conversations");
          const adding = store.queuedMessageSettled(entry.id);
          expect(adding).toBeDefined();
          const transfer = getExocortexToolRuntime(s as never)!.execute({ reparent: { conversations: [child], parent: manager } }, top);
          await until(() => !!queuedMessageEdit(entry.id));
          if (order === "arrival first") {
            arrival.resolve();
            await adding;
            removal.resolve();
          } else {
            removal.resolve();
            // The old insert must not be overtaken by a removal that is ready first.
            expect(write).toHaveBeenCalledTimes(1);
            arrival.resolve();
          }
          const result = await transfer;
          await adding;
          runtime.deliverReady();
          await queuedChangesStored();
          const recipient = mode === "stored" ? manager : top;
          expect(result.isError).toBe(mode !== "stored");
          expect(getSummary(child)?.parentConversationId).toBe(recipient);
          const all = [...getQueuedMessages(top), ...getQueuedMessages(manager)];
          for (const entries of [all, persistence.loadQueuedMessages()]) {
            const reports = entries.filter(item => item.subagentNotificationId === entry.subagentNotificationId);
            expect(reports.map(item => item.convId)).toEqual([recipient]);
          }
        } finally {
          arrival.resolve();
          removal.resolve();
          write.mockRestore();
        }
      },
    );
  }

  test("a peer write during transfer preparation preserves the old durable copy", async () => {
    const { top, child, runtime, server: s } = family();
    const manager = mkId("manager");
    create(manager, "openai", "gpt-5.4", manager);
    for (const id of [top, manager]) setActiveJob(id, new AbortController(), Date.now());
    runtime.complete(child, text("Transfer."));
    await queuedChangesStored();
    const [entry] = getQueuedMessages(top);
    const disk = await import("./disk-queue");
    const gate = Promise.withResolvers<void>();
    const settle = disk.diskSettled;
    const checkpoint = spyOn(disk, "diskSettled").mockImplementationOnce(async path => { await gate.promise; await settle(path); });
    try {
      const exo = getExocortexToolRuntime(s as never)!;
      const request = { reparent: { conversations: [child], parent: manager } };
      const move = exo.execute(request, top);
      await until(() => checkpoint.mock.calls.length > 0);
      const draft = await pushQueuedMessage(top, "Draft.", "next-turn");
      expect(persistence.loadQueuedMessages().map(item => item.id)).toEqual([entry.id, draft.id]);
      expect(getQueuedMessages(top, { forDelivery: true })).toEqual([draft]);
      expect((await exo.execute(request, top)).isError).toBe(true);
      gate.resolve();
      expect((await move).isError).toBe(false);
      await queuedChangesStored();
      expect(getQueuedMessages(top)).toEqual([draft]);
      expect(getQueuedMessages(manager).filter(item => item.subagentNotificationId)).toMatchObject([{ text: entry.text }]);
    } finally {
      gate.resolve();
      checkpoint.mockRestore();
    }
  });

  test.each(["prepare failed", "committed", "second move", "rollback", "rollback interrupted", "older policy", "new receipt"])(
    "a queued transfer interrupted before the final notice file (%s)", async mode => {
      const { top, child, runtime, server: s } = family();
      const manager = mkId("manager"), next = mkId("next");
      for (const id of [manager, next]) create(id, "openai", "gpt-5.4", id);
      setActiveJob(top, new AbortController(), Date.now());
      runtime.complete(child, text("Transfer."));
      await queuedChangesStored();
      const [entry] = getQueuedMessages(top);
      const path = pendingSubagentNotificationsPath();
      await diskSettled(path);
      const tmp = `${path}.${process.pid}.tmp`;
      const rollback = mode.startsWith("rollback");
      const stop = new AbortController();
      const save = persistence.saveQueuedMessages;
      const write = spyOn(persistence, "saveQueuedMessages").mockImplementationOnce(async entries => {
        // The old queue row can now be removed. No later notice-file
        // replacement reaches disk before the simulated restart.
        const pending = JSON.parse(readFileSync(path, "utf8")).notifications;
        expect(pending).toMatchObject([{ id: entry.subagentNotificationId, parentConvId: top, transferTo: manager }]);
        await save(entries);
        mkdirSync(tmp);
        if (rollback) stop.abort();
      });
      if (mode === "rollback interrupted") write.mockImplementationOnce(async () => { throw new Error("rollback interrupted"); });
      try {
        if (mode === "prepare failed") mkdirSync(tmp);
        else if (!rollback) orchestrateSendMessage.mockImplementationOnce(async () => ({ ok: false, error: "offline", blocks: [], tokens: 0, durationMs: 0, endedAt: Date.now() }));
        const exo = getExocortexToolRuntime(s as never)!;
        const moving = exo.execute({ reparent: { conversations: [child], parent: manager } }, top, stop.signal);
        if (mode === "rollback") await expect(moving).rejects.toThrow("Aborted");
        else expect((await moving).isError).toBe(mode === "prepare failed" || mode === "rollback interrupted");
        if (mode === "prepare failed") expect(write).not.toHaveBeenCalled();
        else expect(write).toHaveBeenCalled();
        await expect(diskSettled(path)).rejects.toThrow();
        if (mode === "second move") {
          expect((await exo.execute({ reparent: { conversations: [child], parent: next } }, top)).isError).toBe(true);
          expect(getSummary(child)?.parentConversationId).toBe(manager);
        }
        if (mode === "older policy" || mode === "new receipt") {
          setSubagentPolicy(child, { parentConversationId: top, allowEdits: true, parentSystemInstructions: "", depth: 1 });
          if (mode === "new receipt") appendMessages(manager, [createStoredUserMessage(entry.text, "gpt-5.4", Date.now(), undefined, {
            subagentNotificationId: entry.subagentNotificationId,
          })]);
        }
      } finally {
        write.mockRestore();
        rmSync(tmp, { recursive: true, force: true });
      }
      setActiveJob(manager, new AbortController(), Date.now());
      resetConversationActivityForTest();
      reloadPendingSubagentNotifications();
      loadQueuedMessagesFromDisk();
      await readSubagentProgress();
      runtime.deliverReady();
      await queuedChangesStored();
      const entries = [...getQueuedMessages(top), ...getQueuedMessages(manager)].filter(item => item.subagentNotificationId === entry.subagentNotificationId);
      const assigned = mode === "committed" || mode === "second move";
      expect(entries.map(item => item.convId)).toEqual(mode === "new receipt" ? [] : [assigned ? manager : top]);
      await pendingSubagentNotificationsStored();
      expect(reloadPendingSubagentNotifications().some(record => record.transferTo)).toBe(false);
    },
  );

  test("withdrawing a stale queue id leaves a notice requeued for the new parent alone", async () => {
    const { top, child, runtime, handle } = family();
    const manager = mkId("new-parent");
    create(manager, "openai", "gpt-5.4", manager);
    for (const id of [top, manager]) setActiveJob(id, new AbortController(), Date.now());
    runtime.complete(child, text("Report."));
    const [old] = getQueuedMessages(top);
    expect(runtime.retarget!(child, top, manager, 1)).toBe(1);
    const [current] = getQueuedMessages(manager);
    expect(current.id).not.toBe(old.id);
    await handle({} as never, { type: "unqueue_message", queueId: old.id });
    expect(reloadPendingSubagentNotifications()).toMatchObject([{ id: current.subagentNotificationId, parentConvId: manager }]);
    expect(getQueuedMessages(manager)).toEqual([current]);
    await handle.stop();
  });

  test("a notice waiting in its idle parent's queue is not sent a second time directly", async () => {
    const { top, child, runtime } = family();
    setActiveJob(top, new AbortController(), Date.now());
    runtime.complete(child, text("Round done."));
    expect(getQueuedMessages(top)).toHaveLength(1);
    // The parent's turn ended without taking it (its login expired); another
    // child's notice makes the daemon deliver every one that is ready.
    clearActiveJob(top);
    runtime.deliverReady();
    await until(() => getQueuedMessages(top).length === 0);
    expect(noticesTo(top)).toHaveLength(1);
  });

  test.each(["correct", "strict", "legacy", "hold write fails", "concurrent correction", "handoff"])(
    "a refused edited child notice waits for correction or withdrawal (%s)", async mode => {
      setQueuePumpDelayForTest(2);
      using resetDelay = { [Symbol.dispose]() { setQueuePumpDelayForTest(null); } };
      const { top, child, grandchild, runtime, server: s, handle } = family();
      const { setModel } = await import("./conversations");
      const { watchRejectedNotice, listQueuedMessages } = await import("./message-queue");
      const { subagentAwaitsWake } = await import("./subagent-pending-work");
      const { parentsAwaitingSubagentReports } = await import("./subagent-notifications");
      const images = [{ mediaType: "image/png" as const, base64: "iVBORw0KGgo=", sizeBytes: 8 }];
      const error = "Image inputs are not supported";
      const warned = (part: string) => (s.broadcast.mock.calls as unknown[][]).some(([event]) => {
        const notice = event as { type: string; message?: string };
        return notice.type === "queue_notice" && notice.message?.includes(part);
      });
      setActiveJob(top, new AbortController(), Date.now());
      runtime.complete(child, text("Private work log."));
      await queuedChangesStored();
      await pendingSubagentNotificationsStored();
      const [entry] = getQueuedMessages(top);
      const correct = () => handle({} as never, { type: "update_queued_message", queueId: entry.id, text: "Correction.", timing: "next-turn" });
      await handle({} as never, { type: "update_queued_message", queueId: entry.id, text: "Edited.",
        timing: mode === "handoff" ? "message-end" : "next-turn", images });
      const [edited] = getQueuedMessages(top);
      const write = spyOn(persistence, "saveQueuedMessages");
      const sent = () => (orchestrateSendMessage.mock.calls as unknown[][]).filter(call => call[3] === top).map(call => call[4]);
      try {
        if (mode === "hold write fails") write.mockImplementationOnce(async () => { throw new Error("hold refused"); });
        if (mode === "handoff") {
          expect(setModel(top, "openai", "gpt-5.3-codex-spark", "medium", false)).toBe(true);
          const answer = mock(async () => ({
            text: "done", thinking: "", stopReason: "stop" as const, blocks: [{ type: "text" as const, text: "done" }],
            toolCalls: [], inputTokens: 10, outputTokens: 2,
          }));
          clearActiveJob(top);
          const turn = await runRealTurn(s as never, null, undefined, top, "Earlier prompt.", Date.now(), {
            streamMessageFn: answer, onHeaders() {}, onComplete() {},
          });
          expect(turn.ok).toBe(true);
          expect(answer).toHaveBeenCalledTimes(1);
          expect(warned(error)).toBe(true);
        } else {
          orchestrateSendMessage.mockImplementationOnce(async () => {
            const rejectedNoticeChanged = watchRejectedNotice(entry.id);
            if (mode === "concurrent correction") await correct();
            return { ok: false, error, queueRefused: "final", rejectedNoticeChanged, blocks: [], tokens: 0, durationMs: 0, endedAt: Date.now() };
          });
          clearActiveJob(top);
          resumeQueuedMessageDelivery(top);
          if (mode === "concurrent correction") {
            await until(() => sent().length > 1);
            expect(sent()).toEqual(["Edited.", "Correction."]);
            expect(warned(error)).toBe(false);
            return;
          }
          await until(() => warned(error));
        }
        if (mode === "hold write fails") {
          await until(() => warned("may retry after restart"));
          expect(getQueuedMessages(top, { forDelivery: true })).toEqual([]);
        }
        await queuedChangesStored();
        reloadPendingSubagentNotifications();
        loadQueuedMessagesFromDisk();
        await resolveUncertainNotifications();
        runtime.deliverReady();
        expect(getQueuedMessages(top)).toEqual([edited]);
        expect(listQueuedMessages().find(item => item.id === entry.id)).not.toHaveProperty("rejectedNotice");
        expect(getQueuedMessages(top, { forDelivery: true })).toEqual([]);
        expect(subagentAwaitsWake(top)).toBe(false);
        expect(parentsAwaitingSubagentReports(new Map()).has(top)).toBe(false);
        const peer = await pushQueuedMessage(top, "Separate input.", "next-turn");
        const idle = await pushGlobalIdleQueuedMessage(grandchild, "Idle turn.");
        await until(() => !getQueuedMessageById(peer.id) && !getQueuedMessageById(idle.id));
        const expected = mode === "handoff" ? ["Separate input."] : ["Edited.", "Separate input."];
        expect(sent()).toEqual(expected);
        if (mode === "strict" || mode === "legacy") {
          await handle({} as never, { type: "unqueue_message", queueId: entry.id, ...(mode === "strict" ? { requirePresent: true } : {}) });
        } else {
          write.mockImplementationOnce(async () => { throw new Error("correction refused"); });
          await expect(correct()).rejects.toThrow("correction refused");
          expect(getQueuedMessages(top)).toEqual([edited]);
          expect(getQueuedMessages(top, { forDispatch: true })).toEqual([]);
          await correct();
          await until(() => !getQueuedMessageById(entry.id));
          expected.push("Correction.");
        }
        await queuedChangesStored();
        await pendingSubagentNotificationsStored();
        reloadPendingSubagentNotifications();
        loadQueuedMessagesFromDisk();
        await resolveUncertainNotifications();
        runtime.deliverReady();
        expect(listPendingSubagentNotifications({ childConvId: child })).toEqual([]);
        expect(sent()).toEqual(expected);
        expect(getQueuedMessages(top)).toEqual([]);
      } finally {
        write.mockRestore();
        await handle.stop();
      }
    },
  );

  test.each(["text", "images", "timing", "saving", "refused", "replaced", "restart", "offered", "unchanged"])(
    "reparent checks the old parent's queued notice before moving anyone (%s)", async mode => {
      const { top, child, runtime, server: s, handle } = family();
      const manager = mkId("new-parent"), other = mkId("sibling");
      for (const id of [manager, other]) create(id, "openai", "gpt-5.4", id);
      setSubagentPolicy(other, { parentConversationId: top, allowEdits: true, parentSystemInstructions: "", depth: 1 });
      for (const chat of [top, manager]) setActiveJob(chat, new AbortController(), Date.now());
      runtime.complete(child, text("Report."));
      const [entry] = getQueuedMessages(top);
      const timing = mode === "timing" ? "message-end" : "next-turn";
      const images = mode === "images" ? [{ mediaType: "image/png" as const, base64: "iVBORw0KGgo=", sizeBytes: 8 }] : undefined;
      const edited = ["unchanged", "timing", "images"].includes(mode) ? entry.text : "Revised.";
      const gate = Promise.withResolvers<void>();
      const save = persistence.saveQueuedMessages;
      const write = spyOn(persistence, "saveQueuedMessages");
      let unsubscribe: (() => void) | undefined;
      try {
        await queuedChangesStored();
        if (mode === "refused") write.mockImplementationOnce(async () => { throw new Error("edit refused"); });
        if (mode === "saving") write.mockImplementationOnce(async entries => { await gate.promise; await save(entries); });
        const edit = handle({} as never, { type: "update_queued_message", queueId: entry.id, text: edited, timing, images });
        if (mode === "saving") await until(() => !!queuedMessageEdit(entry.id));
        else if (mode === "refused") await expect(edit).rejects.toThrow("edit refused");
        else await edit;
        if (mode === "replaced") {
          removeQueuedMessageById(entry.id);
          await pushQueuedMessage(top, edited, timing, undefined, null, entry.subagentNotificationId, undefined, undefined, entry.automation);
        }
        if (mode === "offered") unsubscribe = observeQueuedMessages(() => {}, top, { has: key => key === entry.id });
        if (mode === "restart") {
          await diskSettled(pendingSubagentNotificationsPath());
          reloadPendingSubagentNotifications();
          loadQueuedMessagesFromDisk();
          await resolveUncertainNotifications();
        }
        const exo = getExocortexToolRuntime(s as never)!;
        const move = await exo.execute({ reparent: { conversations: [other, child], parent: manager } }, top);
        gate.resolve();
        if (mode === "saving") await edit;
        const transferable = mode === "refused" || mode === "unchanged";
        const refused = !transferable && mode !== "offered";
        expect(move.isError).toBe(refused);
        if (refused) expect(JSON.parse(move.output).error).toContain("queued notice");
        for (const id of [other, child]) expect(getSummary(id)?.parentConversationId).toBe(refused ? top : manager);
        runtime.deliverReady(child);
        await queuedChangesStored();
        const parentConvId = transferable ? manager : top;
        const notices = [...getQueuedMessages(top), ...getQueuedMessages(manager)].filter(item => item.subagentNotificationId);
        expect(notices).toMatchObject([{ convId: parentConvId, text: transferable ? entry.text : edited, timing }]);
        expect(notices[0].images).toEqual(images);
        expect(listPendingSubagentNotifications({ childConvId: child })).toMatchObject([{ id: entry.subagentNotificationId, parentConvId }]);
      } finally {
        gate.resolve();
        write.mockRestore();
        unsubscribe?.();
        await handle.stop();
      }
    },
  );

  test.each(["stored", "missing", "failed", "renewed"])(
    "reparent checks an uncertain report against the previous parent's cold history (%s)", async mode => {
      const { top, child, runtime, server: s, handle } = family();
      const manager = mkId("new-parent");
      create(manager, "openai", "gpt-5.4", manager);
      for (const chat of [top, manager]) setActiveJob(chat, new AbortController(), Date.now());
      const store = await import("./conversations");
      const lookup = store.askOffThread;
      const read = spyOn(store, "askOffThread");
      try {
        runtime.complete(child, text("Report."));
        const [entry] = getQueuedMessages(top);
        const id = entry.subagentNotificationId!;
        removeQueuedMessageById(entry.id);
        if (mode === "stored") appendMessages(top, [createStoredUserMessage(entry.text, "gpt-5.4", Date.now(), undefined, { subagentNotificationId: id })]);
        // Delivery ended before acknowledging the notice. Its former
        // parent has since left the cache, and the next retry is pending.
        notificationDeliveryFailed(id);
        clearActiveJob(top);
        store.flushAll();
        store.conversationCacheInternalsForTest.evictClean();
        expect(store.getCached(top)).toBeUndefined();
        read.mockImplementation(async (question, ...args) => {
          if (question === "hasMessageMetadata" && args[0] === top) {
            if (mode === "failed") throw new Error("receipt read failed");
            if (mode === "renewed") notificationDeliveryFailed(id);
          }
          return lookup(question, ...args);
        });
        const exo = getExocortexToolRuntime(s as never)!;
        const move = await exo.execute({ reparent: { conversations: [child], parent: manager } }, manager);
        const refused = mode === "failed" || mode === "renewed";
        expect(move.isError).toBe(refused);
        expect(getSummary(child)?.parentConversationId).toBe(refused ? top : manager);
        if (refused) {
          expect(mayHaveBeenDelivered(id)).toBe(true);
          expect(listPendingSubagentNotifications({ childConvId: child })).toMatchObject([{ id, parentConvId: top }]);
        } else {
          await resolveUncertainNotifications();
          runtime.deliverReady(child);
        }
        await queuedChangesStored();
        const reports = [...getQueuedMessages(top), ...getQueuedMessages(manager)].filter(item => item.subagentNotificationId === id);
        expect(reports.map(report => report.convId)).toEqual(mode === "missing" ? [manager] : []);
      } finally {
        read.mockRestore();
        await handle.stop();
      }
    },
  );

  test("a reparented child's held and ready notices go to its new parent", async () => {
    const { top, child, grandchild, runtime } = family();
    const manager = mkId("quiet-manager");
    create(manager, "openai", "gpt-5.4", manager);
    setSubagentActive(child, grandchild, true, { title: "lane", startedAt: 2 });
    runtime.complete(child, text("Lane running."));
    // A ready notice waiting in the old parent's queue (it is busy) moves too.
    setActiveJob(top, new AbortController(), Date.now());
    runtime.relayFollowUp!(child, { kind: "exo_send", sourceId: top }, "status?", 3);
    runtime.complete(child, text("Still one lane."));
    expect(getQueuedMessages(top).filter(message => message.subagentNotificationId)).toHaveLength(1);
    setSubagentPolicy(child, { parentConversationId: manager, allowEdits: true, parentSystemInstructions: "", depth: 1 });
    expect(runtime.retarget!(child, top, manager, 1)).toBe(1);
    expect(getQueuedMessages(top).filter(message => message.subagentNotificationId)).toEqual([]);
    expect(noticesTo(manager)).toHaveLength(1);
    expect(noticesTo(manager)[0]).toContain("Still one lane.");
    clearActiveJob(top);
  });
});
