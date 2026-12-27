import { expect, mock, spyOn, test } from "bun:test";
import * as auth from "./auth";
import {
  chronoInternalsForTest, deferChronoSleep, interruptDeferredChronoSleep, listDeferredChronoSleeps, startChronoService,
} from "./chrono-service";
import { DaemonServer } from "./server";
import { getExocortexToolRuntime } from "./exocortex-tool-runtime";
import { createHandler } from "./handler";
import { getConversationActivityCounts, setSubagentActive } from "./conversation-activity";
import * as convStore from "./conversations";
import * as persistence from "./persistence";
import { beginDaemonShutdown, resetDaemonShutdownModeForTest } from "./daemon-lifecycle";
import * as orchestrator from "./orchestrator";
import * as workspaces from "./workspace-service";
import * as claude from "./providers/anthropic/session";
import * as fs from "fs";
import * as files from "node:fs/promises";
import { diskSettled } from "./disk-queue";
import { liveTurnsPath, readInterruptedTurns, takeLiveTurnsLeftByUncleanExit, writeInterruptedTurns } from "./restart-markers";
import { setRestartRecoverableJobsListener } from "./streaming";
import {
  clearInterruptedStreamIds, journalLiveTurns, prepareCatchableShutdownForReplay, readInterruptedStreamIds, recoverInterruptedStreams,
} from "./restart-recovery";
import {
  beginPendingSubagentNotification, completedSubagentOutcomeFromHistory, listPendingSubagentNotifications, readSubagentProgress, registerSubagentNotificationRuntime, reloadPendingSubagentNotifications,
  pendingSubagentNotificationsPath, pendingSubagentNotificationsStored, resetPendingSubagentNotificationsForTest, settlePendingSubagentNotifications,
} from "./subagent-notifications";

for (const prepareFirst of [true, false]) {
  test(`Stop during child admission wins when restart records turns ${prepareFirst ? "before" : "after"} loading finishes`, async () => {
    const parent = crypto.randomUUID(), child = crypto.randomUUID();
    const server = { broadcast() {}, sendToSubscribers() {} } as never;
    const send = spyOn(orchestrator, "orchestrateSendMessage");
    try {
      for (const id of [parent, child]) convStore.create(id, "openai", "gpt-5.5");
      beginPendingSubagentNotification({ convId: parent }, child, "original task", 123456, 1);
      registerSubagentNotificationRuntime(server, {
        begin: beginPendingSubagentNotification,
        complete: settlePendingSubagentNotifications,
        deliverReady() {},
      });
      expect(recoverInterruptedStreams(server)).toEqual([child]);
      expect(convStore.isStreamHandoffActive(child)).toBe(true);
      expect(convStore.getActiveJob(child)).toBeUndefined();
      // The handler acknowledges Stop synchronously while getAsync is pending.
      convStore.clearStreamHandoff(child);
      beginDaemonShutdown("restart");
      const preparing = prepareFirst ? prepareCatchableShutdownForReplay(0) : undefined;
      // Snapshot the files before yielding. The daemon may exit now, without
      // the load ever returning.
      const earlyIds = readInterruptedStreamIds();
      const earlyStates = reloadPendingSubagentNotifications().map(record => record.state);
      const outcome = await send.mock.results[0].value as orchestrator.AssistantTurnOutcome;
      expect(outcome.error).toBe("Turn handoff cancelled.");
      await (preparing ?? prepareCatchableShutdownForReplay(0));
      if (prepareFirst) {
        expect(earlyIds).toEqual([]);
        expect(earlyStates).toEqual(["ready"]);
      }
      expect(readInterruptedStreamIds()).toEqual([]);
      expect(reloadPendingSubagentNotifications().map(record => record.state)).toEqual(["ready"]);
      resetDaemonShutdownModeForTest();
      send.mockResolvedValue(outcome);
      expect(recoverInterruptedStreams(server)).toEqual([]);
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      send.mockRestore();
      resetDaemonShutdownModeForTest();
      resetPendingSubagentNotificationsForTest();
      clearInterruptedStreamIds();
      for (const id of [child, parent]) convStore.remove(id);
    }
  });
}

test.each([false, true])("Stop retracts an already prepared replay (shutdown waiting on another turn: %s)", async waiting => {
  const parent = crypto.randomUUID(), child = crypto.randomUUID(), other = crypto.randomUUID();
  const replies: string[] = [];
  const server = {
    broadcast() {}, sendToSubscribers() {},
    sendTo(_client: unknown, event: { type: string }) { replies.push(event.type); },
  } as never;
  const handle = createHandler(server);
  const replay = spyOn(orchestrator, "orchestrateReplayConversation");
  try {
    for (const id of [parent, child, other]) convStore.create(id, "openai", "gpt-5.5");
    beginPendingSubagentNotification({ convId: parent }, child, "original task", 123456, 1);
    convStore.get(child)!.messages.push({
      role: "user", content: "original task",
      metadata: { startedAt: 123456, endedAt: 123456, model: "gpt-5.5", tokens: 0 },
    });
    expect(recoverInterruptedStreams(server)).toEqual([child]);
    expect(convStore.isStreamHandoffActive(child)).toBe(true);
    const remaining = waiting ? [other] : [];
    if (waiting) convStore.setActiveJob(other, new AbortController(), Date.now());
    beginDaemonShutdown("restart");
    const preparing = prepareCatchableShutdownForReplay(1000);
    expect(readInterruptedStreamIds()).toEqual([...remaining, child]);
    // With no other turn, prepare has already returned its snapshot. Otherwise
    // it will write again after Stop, when the other turn finishes.
    const stopped = handle({} as never, { type: "abort", convId: child, reason: "user" });
    const idsAtStop = readInterruptedStreamIds();
    const statesAtStop = reloadPendingSubagentNotifications().map(record => record.state);
    convStore.clearActiveJob(other);
    await stopped;
    expect(replies).toContain("ack");
    expect((await preparing).convIds).toEqual(waiting ? [other] : [child]);
    expect(idsAtStop).toEqual(remaining);
    expect(statesAtStop).toEqual(["ready"]);
    const outcome = await replay.mock.results[0].value as orchestrator.AssistantTurnOutcome;
    expect(outcome.error).toBe("Turn handoff cancelled.");
    expect((await prepareCatchableShutdownForReplay(0)).convIds).toEqual(remaining);
    resetDaemonShutdownModeForTest();
    replay.mockResolvedValue(outcome);
    expect(recoverInterruptedStreams(server)).toEqual(remaining);
  } finally {
    replay.mockRestore();
    convStore.clearActiveJob(other);
    await handle.stop();
    resetDaemonShutdownModeForTest();
    resetPendingSubagentNotificationsForTest();
    clearInterruptedStreamIds();
    for (const id of [child, parent, other]) convStore.remove(id);
  }
});

test.each(["loading", "refused", "Stop before restart", "Stop while loading", "Stop after refusal", "crash"])(
  "a stored first prompt remains replayable during workspace preparation (%s)", async mode => {
    const id = convStore.generateId(), startedAt = Date.now();
    const replies: string[] = [];
    const server = {
      broadcast() {}, subscribe() {}, sendToSubscribers() {},
      sendTo(_client: unknown, event: { type: string }) { replies.push(event.type); },
    } as never;
    const handle = createHandler(server);
    const loading = Promise.withResolvers<void>(), ready = Promise.withResolvers<string>();
    const workspace = spyOn(workspaces, "readyConversationWorkspace").mockImplementationOnce(() => {
      loading.resolve();
      return ready.promise;
    });
    const credentials = spyOn(auth, "hasConfiguredCredentials").mockReturnValue(false).mockReturnValueOnce(true);
    const stop = (expectedStartedAt: number) => handle({} as never, { type: "abort", convId: id, reason: "user", expectedStartedAt });
    setRestartRecoverableJobsListener(journalLiveTurns);
    const created = handle({} as never, {
      type: "new_conversation", convId: id, provider: "openai", model: "gpt-6.1-sol", title: "chat",
      initialMessage: { text: "first", startedAt },
    });
    try {
      await Promise.race([loading.promise, created]);
      expect(replies).toContain("conversation_created");
      const turnId = convStore.getStreamTurnId(id);
      expect(turnId).toBeDefined();
      expect(convStore.getActiveJob(id)).toBeUndefined();
      if (mode === "crash") {
        await diskSettled(liveTurnsPath());
        expect(takeLiveTurnsLeftByUncleanExit()).toEqual([id]);
        expect(readInterruptedTurns().get(id)?.turnId).toBe(turnId);
        return;
      }
      if (mode === "Stop before restart") await stop(startedAt);
      beginDaemonShutdown("restart");
      if (mode !== "refused") {
        await prepareCatchableShutdownForReplay(0);
        expect(readInterruptedStreamIds()).toEqual(mode === "Stop before restart" ? [] : [id]);
      }
      if (mode === "Stop while loading") await stop(startedAt);
      ready.resolve("/work");
      await created;
      if (mode === "Stop after refusal") await stop(startedAt);
      else await stop(startedAt - 1);
      const expected = mode.startsWith("Stop") ? [] : [id];
      expect((await prepareCatchableShutdownForReplay(0)).convIds).toEqual(expected);
      if (expected.length) expect(readInterruptedTurns().get(id)?.turnId).toBe(turnId);
    } finally {
      beginDaemonShutdown("restart");
      ready.resolve("/work");
      await created;
      await handle({} as never, { type: "abort", convId: id, expectedTurnId: readInterruptedTurns().get(id)?.turnId });
      setRestartRecoverableJobsListener(null);
      workspace.mockRestore();
      credentials.mockRestore();
      await handle.stop();
      resetDaemonShutdownModeForTest();
      clearInterruptedStreamIds();
      if (convStore.hasConversation(id)) convStore.remove(id);
    }
  },
);

test("a stale Stop never cancels a new cold admission, even if both prompts share a timestamp", async () => {
  const id = crypto.randomUUID();
  const server = { broadcast() {}, sendToSubscribers() {}, sendTo() {} } as never;
  const handle = createHandler(server);
  try {
    convStore.create(id, "openai", "gpt-5.5");
    const token = convStore.tryBeginStreamHandoff(id, 2000);
    await handle({} as never, { type: "abort", convId: id, expectedStartedAt: 1000 });
    expect(convStore.getStreamHandoffToken(id)).toBe(token);
    await handle({} as never, { type: "abort", convId: id, expectedTurnId: "old", expectedStartedAt: 2000 });
    expect(convStore.getStreamHandoffToken(id)).toBe(token);
    // A local optimistic send can be stopped before the daemon announces its id.
    await handle({} as never, { type: "abort", convId: id, expectedStartedAt: 2000 });
    expect(convStore.isStreaming(id)).toBe(false);
  } finally {
    convStore.clearStreamHandoff(id);
    await handle.stop();
    convStore.remove(id);
  }
});

test("Stop during restart quiescence survives exit before the first preparation", async () => {
  const id = crypto.randomUUID();
  const server = { broadcast() {}, sendToSubscribers() {}, sendTo() {} } as never;
  const handle = createHandler(server);
  try {
    convStore.create(id, "openai", "gpt-5.5");
    convStore.setActiveJob(id, new AbortController(), 1000);
    const turnId = convStore.getStreamTurnId(id);
    beginDaemonShutdown("restart");
    await handle({} as never, { type: "abort", convId: id, expectedTurnId: turnId });
    expect(readInterruptedTurns().get(id)).toEqual({ turnId, stopped: true });
    expect((await prepareCatchableShutdownForReplay(0)).convIds).toEqual([]);
    convStore.clearActiveJob(id);
    resetDaemonShutdownModeForTest();
    expect(recoverInterruptedStreams(server, [id])).toEqual([]);
  } finally {
    convStore.clearActiveJob(id);
    await handle.stop();
    resetDaemonShutdownModeForTest();
    clearInterruptedStreamIds();
    convStore.remove(id);
  }
});

test.each(["abort", "replaced", "message", "retry", "shutdown"] as const)(
  "a prepared Chrono wake held at startup checks ownership after %s", async action => {
    const parent = crypto.randomUUID(), child = crypto.randomUUID(), peer = crypto.randomUUID();
    const server = new DaemonServer("unused", () => {});
    const handle = createHandler(server, { holdQueueDeliveryUntilReady: true });
    const call = spyOn(orchestrator, "orchestrateReplayConversation").mockResolvedValue({
      ok: true, blocks: [], tokens: 0, durationMs: 1, endedAt: Date.now(), notificationsSettled: true,
    });
    try {
      for (const id of [parent, child, peer]) convStore.create(id, "openai", "gpt-5.5");
      await startChronoService();
      const suspend = (conversationId: string) => {
        const toolCallId = "call_0";
        convStore.appendMessages(conversationId, [{
          role: "assistant", metadata: null,
          content: [{ type: "tool_use", id: toolCallId, name: "chrono", input: { action: "sleep", duration: "10m" } }],
        }]);
        return deferChronoSleep({ conversationId, toolCallId, startedAt: Date.now(), durationMs: 600_000 }).sleep!;
      };
      const original = suspend(child);
      if (action === "retry") interruptDeferredChronoSleep(child);
      const independent = suspend(peer);
      await chronoInternalsForTest.processPendingAndDue(independent.dueAt);
      expect(listDeferredChronoSleeps(child)[0].state).toBe("resuming");
      expect(call).not.toHaveBeenCalled();
      if (action === "abort" || action === "replaced") {
        const result = await getExocortexToolRuntime(server)!.execute({ abort: child }, parent);
        expect(JSON.parse(result.output)).toMatchObject({ status: "aborted" });
        expect(listDeferredChronoSleeps(child)).toEqual([]);
        if (action === "replaced") {
          beginPendingSubagentNotification({ convId: parent }, child, "replacement task", Date.now(), 0);
          expect(suspend(child).id).not.toBe(original.id);
        }
      } else if (action !== "shutdown") {
        expect(interruptDeferredChronoSleep(child)?.id).toBe(original.id);
      }
      const retained = listDeferredChronoSleeps(child);
      if (action === "shutdown") {
        await handle.stop();
      } else {
        handle.startQueueDelivery();
      }
      // Wait until the released callbacks have given Chrono their outcomes.
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(call.mock.calls.map(args => args[3])).toEqual(action === "shutdown" ? [] : [peer]);
      if (action === "shutdown") {
        expect(listDeferredChronoSleeps()).toHaveLength(2);
      } else {
        expect(listDeferredChronoSleeps(child)).toEqual(retained);
        expect(listDeferredChronoSleeps(peer)).toEqual([]);
      }
      if (action === "replaced") expect(listPendingSubagentNotifications({ childConvId: child })[0].state).toBe("running");
    } finally {
      if (action !== "shutdown") await handle.stop();
      chronoInternalsForTest.reset();
      call.mockRestore();
      resetPendingSubagentNotificationsForTest();
      for (const id of [parent, child, peer]) convStore.remove(id);
    }
  },
);

test.each(["readFileSync", "unlinkSync"] as const)("Stop released by the startup gate still matches after %s fails", async operation => {
  const id = crypto.randomUUID(), other = crypto.randomUUID();
  const server = { broadcast() {}, sendToSubscribers() {}, sendTo() {} } as never;
  const handle = createHandler(server, { holdQueueDeliveryUntilReady: true });
  try {
    for (const chat of [id, other]) convStore.create(chat, "openai", "gpt-5.5");
    writeInterruptedTurns(new Map([[id, { turnId: "B" }], [other, { turnId: "peer" }]]));
    const waiting = [
      handle({} as never, { type: "abort", convId: other, expectedTurnId: "A" }),
      handle({} as never, { type: "abort", convId: id, expectedTurnId: "B" }),
    ];
    const fault = spyOn(fs, operation).mockImplementationOnce(() => {
      throw Object.assign(new Error("marker I/O failed"), { code: "EIO" });
    });
    try {
      expect(() => recoverInterruptedStreams(server)).toThrow("marker I/O failed");
    } finally {
      fault.mockRestore();
    }
    // main opens the gate after the startup error. No handoff was reserved.
    handle.startQueueDelivery();
    await Promise.all(waiting);
    expect(readInterruptedStreamIds()).toEqual([other]);
    expect(readInterruptedTurns().get(id)).toEqual({ turnId: "B", stopped: true });

    // Admit the next turn and simulate an unclean exit. The stale Stop for B
    // must not suppress the successor's journal, even after this failed boot.
    setRestartRecoverableJobsListener(journalLiveTurns);
    convStore.setActiveJob(id, new AbortController(), 1000);
    const next = convStore.getStreamTurnId(id);
    await handle({} as never, { type: "abort", convId: id, expectedTurnId: "B" });
    setRestartRecoverableJobsListener(null);
    convStore.clearActiveJob(id);
    expect(takeLiveTurnsLeftByUncleanExit()).toEqual([id]);
    expect(readInterruptedTurns().get(id)).toEqual({ turnId: next });
    expect(readInterruptedTurns().get(other)).toEqual({ turnId: "peer" });
  } finally {
    setRestartRecoverableJobsListener(null);
    convStore.clearActiveJob(id);
    await handle.stop();
    clearInterruptedStreamIds();
    for (const chat of [id, other]) convStore.remove(chat);
  }
});

test("a refused live journal leaves the whole startup batch for another boot", async () => {
  const child = crypto.randomUUID(), parent = crypto.randomUUID();
  const server = { broadcast() {}, sendToSubscribers() {} } as never;
  const send = spyOn(orchestrator, "orchestrateSendMessage");
  const replay = spyOn(orchestrator, "orchestrateReplayConversation");
  try {
    for (const id of [parent, child]) convStore.create(id, "openai", "gpt-5.5");
    beginPendingSubagentNotification({ convId: parent }, child, "new task", 1000, 1);
    registerSubagentNotificationRuntime(server, {
      begin: beginPendingSubagentNotification, complete: settlePendingSubagentNotifications, deliverReady() {},
    });
    writeInterruptedTurns(new Map([[parent, { turnId: "in progress" }]]));
    setRestartRecoverableJobsListener(journalLiveTurns);
    const rename = fs.renameSync;
    const fault = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === liveTurnsPath()) throw new Error("journal refused");
      rename(from, to);
    });
    try {
      expect(() => recoverInterruptedStreams(server)).toThrow("journal refused");
    } finally { fault.mockRestore(); }
    for (const id of [parent, child]) expect(convStore.isStreaming(id)).toBe(false);
    await Promise.all([send.mock.results[0].value, replay.mock.results[0].value]);
    expect(readInterruptedTurns().get(parent)?.turnId).toBe("in progress");
    expect(reloadPendingSubagentNotifications()[0]?.state).toBe("running");
  } finally {
    setRestartRecoverableJobsListener(null);
    send.mockRestore();
    replay.mockRestore();
    clearInterruptedStreamIds();
    resetPendingSubagentNotificationsForTest();
    for (const id of [child, parent]) {
      convStore.clearStreamHandoff(id);
      convStore.remove(id);
    }
  }
});

test("a crash while replay is loading preserves the original turn but not cancelled or new admissions", async () => {
  const cold = crypto.randomUUID(), stopped = crypto.randomUUID(), fresh = crypto.randomUUID(), active = crypto.randomUUID();
  const server = { broadcast() {}, sendToSubscribers() {} } as never;
  const run = orchestrator.orchestrateReplayConversation;
  let duringScheduling: string[] = [];
  const replay = spyOn(orchestrator, "orchestrateReplayConversation").mockImplementationOnce((...args) => {
    // A kill midway through the batch must still find both turns.
    duringScheduling = readInterruptedStreamIds();
    return run(...args);
  });
  try {
    for (const id of [cold, stopped, fresh, active]) convStore.create(id, "openai", "gpt-5.5");
    writeInterruptedTurns(new Map([[cold, { turnId: "accepted" }], [stopped, { turnId: "cancelled" }]]));
    setRestartRecoverableJobsListener(journalLiveTurns);
    expect(recoverInterruptedStreams(server)).toEqual([cold, stopped]);
    expect(duringScheduling).toEqual([cold, stopped]);
    expect(readInterruptedStreamIds()).toEqual([]);
    // A second SIGKILL can land before disk-queue runs a single microtask.
    // Read the actual journal: takeLiveTurnsLeftByUncleanExit flushes it first.
    expect(JSON.parse(fs.readFileSync(liveTurnsPath(), "utf-8")).convIds).toEqual([cold, stopped]);
    // Both replays are still awaiting getAsync. Stop one, reserve a new
    // send, and let another chat replace the live journal with its own start.
    convStore.clearStreamHandoff(stopped);
    convStore.tryBeginStreamHandoff(fresh);
    convStore.setActiveJob(active, new AbortController(), 1000);
    expect(takeLiveTurnsLeftByUncleanExit().sort()).toEqual([cold, active].sort());
    expect(readInterruptedTurns().get(cold)?.turnId).toBe("accepted");
  } finally {
    setRestartRecoverableJobsListener(null);
    convStore.clearActiveJob(active);
    for (const id of [cold, stopped, fresh]) convStore.clearStreamHandoff(id);
    await Promise.all(replay.mock.results.map(result => result.value));
    replay.mockRestore();
    clearInterruptedStreamIds();
    for (const id of [cold, stopped, fresh, active]) convStore.remove(id);
  }
});

test("Stop in cold replay closes only the matching adopted turn, before it binds", async () => {
  const id = crypto.randomUUID();
  let journalAtAck: string[] | undefined;
  const server = { broadcast() {}, sendToSubscribers() {}, sendTo(_client: unknown, event: { reqId?: string; type: string }) {
    if (event.type === "ack" && event.reqId === "matching") {
      journalAtAck = fs.existsSync(liveTurnsPath()) ? JSON.parse(fs.readFileSync(liveTurnsPath(), "utf-8")).convIds : [];
    }
  } } as never;
  const handle = createHandler(server);
  const session = spyOn(claude, "getClaudeCodeSession");
  const stopped = mock(() => {});
  const replay = spyOn(orchestrator, "orchestrateReplayConversation");
  try {
    convStore.create(id, "openai", "gpt-5.5");
    writeInterruptedTurns(new Map([[id, { turnId: "next" }]]));
    session.mockReturnValue({ close: stopped } as unknown as claude.ClaudeCodeSession);
    setRestartRecoverableJobsListener(journalLiveTurns);
    expect(recoverInterruptedStreams(server, [id])).toEqual([id]);
    const stale = handle({} as never, { type: "abort", convId: id, expectedTurnId: "old" });
    expect(stopped).not.toHaveBeenCalled();
    const matching = handle({} as never, { type: "abort", convId: id, reqId: "matching", expectedTurnId: "next" });
    await Promise.all([stale, matching]);
    const outcome = await replay.mock.results[0].value as orchestrator.AssistantTurnOutcome;
    expect(outcome.error).toBe("Turn handoff cancelled.");
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(journalAtAck).toEqual([]);
  } finally {
    setRestartRecoverableJobsListener(null);
    session.mockRestore();
    replay.mockRestore();
    await handle.stop();
    clearInterruptedStreamIds();
    convStore.clearStreamHandoff(id);
    convStore.remove(id);
  }
});

test("Stop signals immediately but reports a journal failure, and a retry can confirm it", async () => {
  const id = crypto.randomUUID();
  const replies: { type: string; message?: string }[] = [];
  const server = { broadcast() {}, sendToSubscribers() {}, sendTo(_client: unknown, event: typeof replies[number]) { replies.push(event); } } as never;
  const handle = createHandler(server);
  const running = new AbortController();
  try {
    convStore.create(id, "openai", "gpt-5.5");
    setRestartRecoverableJobsListener(journalLiveTurns);
    convStore.setActiveJob(id, running, 1000);
    await diskSettled(liveTurnsPath());
    const stop = { type: "abort", convId: id, expectedTurnId: convStore.getStreamTurnId(id) } as const;
    const fault = spyOn(files, "rm").mockRejectedValueOnce(new Error("removal refused"));
    try {
      const pending = handle({} as never, stop);
      expect(running.signal.aborted).toBe(true);
      await pending;
    } finally { fault.mockRestore(); }
    expect(replies.at(-1)).toMatchObject({ type: "error", message: expect.stringContaining("removal refused") });
    expect(fs.existsSync(liveTurnsPath())).toBe(true);
    // The provider finished unwinding before the client could retry.
    convStore.clearActiveJob(id);
    await handle({} as never, stop);
    expect(replies.at(-1)?.type).toBe("ack");
    expect(fs.existsSync(liveTurnsPath())).toBe(false);
  } finally {
    setRestartRecoverableJobsListener(null);
    convStore.clearActiveJob(id);
    await handle.stop();
    convStore.remove(id);
  }
});

test("an unrelated notification write failure cannot prevent Stop acknowledgment", async () => {
  const peer = crypto.randomUUID(), child = crypto.randomUUID();
  const replies: string[] = [];
  const server = { broadcast() {}, sendToSubscribers() {}, sendTo(_client: unknown, event: { type: string }) { replies.push(event.type); } } as never;
  const handle = createHandler(server);
  const rename = files.rename;
  const fault = spyOn(files, "rename").mockImplementation((from, to) =>
    to === pendingSubagentNotificationsPath() ? Promise.reject(new Error("notice refused")) : rename(from, to));
  try {
    for (const id of [peer, child]) convStore.create(id, "openai", "gpt-5.5");
    beginPendingSubagentNotification({ convId: peer }, child, "task", 1000, 1);
    await expect(pendingSubagentNotificationsStored()).rejects.toThrow("notice refused");
    convStore.setActiveJob(peer, new AbortController(), 2000);
    await handle({} as never, { type: "abort", convId: peer, expectedTurnId: convStore.getStreamTurnId(peer) });
    expect(replies.at(-1)).toBe("ack");
  } finally {
    fault.mockRestore();
    convStore.clearActiveJob(peer);
    resetPendingSubagentNotificationsForTest();
    await handle.stop();
    for (const id of [child, peer]) convStore.remove(id);
  }
});

test.each(["loading", "running"])("Stop while a child is %s retires its durable prompt before acknowledgment", async phase => {
  const parent = crypto.randomUUID(), child = crypto.randomUUID();
  let stateAtAck: string | undefined;
  const server = { broadcast() {}, sendToSubscribers() {}, sendTo(_client: unknown, event: { type: string }) {
    if (event.type === "ack") {
      // The process can die here, before the loader or provider returns.
      stateAtAck = JSON.parse(fs.readFileSync(pendingSubagentNotificationsPath(), "utf-8")).notifications[0]?.state;
    }
  } } as never;
  const handle = createHandler(server);
  try {
    for (const id of [parent, child]) convStore.create(id, "openai", "gpt-5.5");
    beginPendingSubagentNotification({ convId: parent }, child, "original task", 1000, 1);
    await pendingSubagentNotificationsStored();
    setRestartRecoverableJobsListener(journalLiveTurns);
    convStore.tryBeginStreamHandoff(child, 1000);
    if (phase === "running") convStore.setActiveJob(child, new AbortController(), 1000);
    await handle({} as never, { type: "abort", convId: child, expectedTurnId: convStore.getStreamTurnId(child) });
    expect(stateAtAck).toBe("ready");
    // On a normal stop, the finalizer can still include salvaged output.
    settlePendingSubagentNotifications(child, { ok: false, aborted: true, blocks: [{ type: "text", text: "partial answer" }] });
    expect(reloadPendingSubagentNotifications()[0]?.text).toContain("partial answer");
  } finally {
    setRestartRecoverableJobsListener(null);
    convStore.clearStreamHandoff(child);
    convStore.clearActiveJob(child);
    resetPendingSubagentNotificationsForTest();
    await handle.stop();
    for (const id of [child, parent]) convStore.remove(id);
  }
});

test("a Stop after restart preparation retracts only the matching turn, including after provider cleanup", async () => {
  const id = crypto.randomUUID(), other = crypto.randomUUID();
  const server = { broadcast() {}, sendToSubscribers() {}, sendTo() {} } as never;
  const handle = createHandler(server);
  try {
    for (const conv of [id, other]) {
      convStore.create(conv, "openai", "gpt-5.5");
      convStore.setActiveJob(conv, new AbortController(), 1000);
    }
    const target = convStore.getPendingStreamSnapshot(id)?.metadata?.streamTurnId;
    const running = convStore.getPendingStreamSnapshot(other)?.metadata?.streamTurnId;
    beginDaemonShutdown("restart");
    const first = prepareCatchableShutdownForReplay(1000);
    const second = prepareCatchableShutdownForReplay(1000);
    convStore.clearActiveJob(id);
    await handle({} as never, { type: "abort", convId: id, expectedStartedAt: 1000, expectedTurnId: target });
    expect(readInterruptedStreamIds()).toEqual([other]);
    await handle({} as never, { type: "abort", convId: other, expectedStartedAt: 1000, expectedTurnId: running });
    expect(convStore.isRestartRecoverableJob(other)).toBe(false);
    expect(readInterruptedStreamIds()).toEqual([]);
    convStore.clearActiveJob(other);
    expect((await first).convIds).toEqual([]);
    expect((await second).convIds).toEqual([]);
    expect((await prepareCatchableShutdownForReplay(0)).convIds).toEqual([]);
    resetDaemonShutdownModeForTest();
    // A detached provider process can also signal an interrupted turn.
    expect(recoverInterruptedStreams(server, [id, other])).toEqual([]);
  } finally {
    for (const conv of [id, other]) convStore.clearActiveJob(conv);
    await handle.stop();
    resetDaemonShutdownModeForTest();
    clearInterruptedStreamIds();
    for (const conv of [id, other]) convStore.remove(conv);
  }
});

// A prompt already consumed from the queue has no fallback if the replay marker
// is lost. Model a second restart while that successor is still cold-loading.
test.each([false, true])("a second restart protects an admitted successor from the old Stop (child: %s)", async child => {
  const id = crypto.randomUUID(), parent = crypto.randomUUID();
  const server = { broadcast() {}, sendToSubscribers() {}, sendTo() {} } as never;
  const handle = createHandler(server);
  const replay = spyOn(orchestrator, "orchestrateReplayConversation");
  try {
    for (const conv of [id, parent]) convStore.create(conv, "openai", "gpt-5.5");
    convStore.setActiveJob(id, new AbortController(), 1000);
    const prior = convStore.getStreamTurnId(id);
    expect(prior).toBeString();
    convStore.beginStreamHandoff(id);
    convStore.clearActiveJob(id);
    if (child) beginPendingSubagentNotification({ convId: parent }, id, "successor", 1000, 1);
    convStore.appendMessages(id, [{
      role: "user", content: "successor",
      metadata: { startedAt: 1000, endedAt: 1000, model: "gpt-5.5", tokens: 0, queueEntryId: "accepted" },
    }]);
    const ac = new AbortController();
    convStore.setActiveJob(id, ac, 1000);
    await convStore.saved(id);
    const next = convStore.getStreamTurnId(id);
    expect(next).toBeString();
    expect(next).not.toBe(prior);
    const oldStop = { type: "abort" as const, convId: id, expectedTurnId: prior, expectedStartedAt: 1000 };
    await handle({} as never, oldStop);
    expect(ac.signal.aborted).toBe(false);
    beginDaemonShutdown("restart");
    await prepareCatchableShutdownForReplay(0);
    convStore.clearActiveJob(id);
    resetDaemonShutdownModeForTest();

    expect(recoverInterruptedStreams(server)).toEqual([id]);
    expect(convStore.getStreamTurnId(id)).toBe(next);
    beginDaemonShutdown("restart");
    await prepareCatchableShutdownForReplay(0);
    await handle({} as never, oldStop);
    expect(readInterruptedStreamIds()).toEqual([id]);
    if (child) expect(reloadPendingSubagentNotifications().map(record => record.state)).toEqual(["running"]);
    expect((await replay.mock.results[0].value as orchestrator.AssistantTurnOutcome).shutdownRefused).toBe(true);
    expect((await prepareCatchableShutdownForReplay(0)).convIds).toEqual([id]);
    resetDaemonShutdownModeForTest();

    expect(recoverInterruptedStreams(server)).toEqual([id]);
    expect(convStore.getStreamTurnId(id)).toBe(next);
    // The matching owner can stop the replay, even though its new job has a new clock.
    beginDaemonShutdown("restart");
    await prepareCatchableShutdownForReplay(0);
    await handle({} as never, { ...oldStop, expectedTurnId: next });
    expect(readInterruptedStreamIds()).toEqual([]);
    if (child) expect(reloadPendingSubagentNotifications().map(record => record.state)).toEqual(["ready"]);
    expect((await replay.mock.results[1].value as orchestrator.AssistantTurnOutcome).error).toBe("Turn handoff cancelled.");
    expect((await prepareCatchableShutdownForReplay(0)).convIds).toEqual([]);
    resetDaemonShutdownModeForTest();
    expect(recoverInterruptedStreams(server)).toEqual([]);
    expect(replay).toHaveBeenCalledTimes(2);
  } finally {
    replay.mockRestore();
    convStore.clearActiveJob(id);
    convStore.clearStreamHandoff(id);
    await handle.stop();
    resetDaemonShutdownModeForTest();
    resetPendingSubagentNotificationsForTest();
    clearInterruptedStreamIds();
    for (const conv of [id, parent]) convStore.remove(conv);
  }
});

test("an acknowledged detached task survives restart while its first turn is still loading", async () => {
  const parent = crypto.randomUUID(), child = crypto.randomUUID();
  const events: { type: string }[] = [];
  const server = { broadcast() {}, sendToSubscribers() {}, sendTo(_client: unknown, event: { type: string }) { events.push(event); } } as never;
  const handle = createHandler(server);
  const send = spyOn(orchestrator, "orchestrateSendMessage");
  try {
    for (const id of [parent, child]) convStore.create(id, "openai", "gpt-5.5", "fixture");
    const command = handle({} as never, {
      type: "send_message", convId: child, text: "pending task", startedAt: 123, detached: true, notifyParent: { convId: parent },
    });
    expect(events.map(e => e.type)).toEqual(["ack"]);
    expect(convStore.isStreamHandoffActive(child)).toBe(true);
    beginDaemonShutdown("restart");
    await command;
    const refusal = await send.mock.results[0].value as orchestrator.AssistantTurnOutcome;
    expect(refusal.shutdownRefused).toBe(true);
    await prepareCatchableShutdownForReplay(0);
    expect(reloadPendingSubagentNotifications().map(record => record.state)).toEqual(["running"]);
    expect(convStore.get(child)!.messages).toHaveLength(0);
    resetDaemonShutdownModeForTest();
    send.mockResolvedValue({ ok: true, blocks: [], endedAt: 200, tokens: 0, durationMs: 0 });
    expect(recoverInterruptedStreams(server)).toEqual([child]);
    expect(send.mock.calls[1].slice(3, 6)).toEqual([child, "pending task", 123]);
    await send.mock.results[1].value;
  } finally {
    send.mockRestore();
    resetDaemonShutdownModeForTest();
    resetPendingSubagentNotificationsForTest();
    clearInterruptedStreamIds();
    await handle.stop();
    for (const id of [child, parent]) convStore.remove(id);
  }
});

test("manual replay refused while a child streams does not complete its pending report", async () => {
  const parent = crypto.randomUUID(), child = crypto.randomUUID();
  const sendTo = mock(() => {});
  const server = { broadcast() {}, sendToSubscribers() {}, sendTo } as never;
  const handle = createHandler(server);
  try {
    for (const id of [parent, child]) convStore.create(id, "openai", "gpt-5.5");
    const pending = beginPendingSubagentNotification({ convId: parent }, child, "working", 1000, 0);
    convStore.appendMessages(child, [{
      role: "user", content: "working",
      metadata: { startedAt: 1000, endedAt: 1000, model: "gpt-5.5", tokens: 0 },
    }]);
    for (const id of [parent, child]) convStore.setActiveJob(id, new AbortController(), 1000);
    await handle({} as never, { type: "replay_conversation", convId: child, startedAt: 2000 });
    expect(sendTo).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: "error", message: "Already streaming" }));
    expect(reloadPendingSubagentNotifications()).toEqual([pending]);
    expect(convStore.getQueuedMessages(parent)).toEqual([]);
  } finally {
    await handle.stop();
    resetPendingSubagentNotificationsForTest();
    for (const id of [parent, child]) {
      convStore.clearActiveJob(id);
      convStore.remove(id);
    }
  }
});

test("a terminal replay preflight error clears a tracked child even without a pending notice", async () => {
  const parent = crypto.randomUUID(), child = crypto.randomUUID();
  const sendTo = mock(() => {});
  const server = { broadcast() {}, sendToSubscribers() {}, sendTo } as never;
  const handle = createHandler(server);
  try {
    for (const id of [parent, child]) convStore.create(id, "openai", "gpt-5.5");
    setSubagentActive(parent, child, true, { title: "owner turn", startedAt: 1000 });
    expect(getConversationActivityCounts(parent).subagentCount).toBe(1);
    await handle({} as never, { type: "replay_conversation", convId: child, startedAt: 2000 });
    expect(sendTo).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: "error" }));
    expect(getConversationActivityCounts(parent).subagentCount).toBe(0);
  } finally {
    setSubagentActive(parent, child, false);
    await handle.stop();
    for (const id of [child, parent]) convStore.remove(id);
  }
});

test.each(["owner", "different task", "no answer"])("recovery prefers the marked child reply over a later prompt in the same millisecond (%s)", async mode => {
  const parent = crypto.randomUUID(), child = crypto.randomUUID();
  try {
    for (const id of [parent, child]) convStore.create(id, "openai", "gpt-5.5", "fixture");
    const record = beginPendingSubagentNotification({ convId: parent }, child, "run task", 1000, 0);
    const meta = { model: "gpt-5.5", startedAt: record.childStartedAt, endedAt: 1001, tokens: 0 };
    convStore.appendMessages(child, [
      { role: "user", content: record.task, metadata: meta },
      { role: "assistant", content: "Child report.", metadata: {
        ...meta, startedAt: 1001, subagentTaskResult: record.id, subagentTaskTurnId: "original",
      } },
      { role: "user", content: "Owner input.", metadata: meta },
    ]);
    if (mode !== "no answer") convStore.appendMessages(child, [
      { role: "assistant", content: "Other reply.", metadata: {
        ...meta, ...(mode === "different task" ? { subagentTaskResult: "other" } : {}),
      } },
    ]);
    convStore.flushAll();
    await convStore.saved(child);
    const hot = convStore.completedTaskText(child, record.childStartedAt, record.id);
    const stored = persistence.completedTaskReply(child, record.childStartedAt, record.id);
    convStore.conversationCacheInternalsForTest.evictClean();
    const progress = await readSubagentProgress();
    expect([hot, stored, progress.get(record.id)?.outcome?.blocks]).toEqual([
      ["Child report."],
      { text: ["Child report."], turnId: "original", newerPrompt: true },
      [{ type: "text", text: "Child report." }],
    ]);
  } finally {
    resetPendingSubagentNotificationsForTest();
    for (const id of [child, parent]) convStore.remove(id);
  }
});

for (const interrupted of [false, true]) {
  test(`recovery distinguishes an unfinished provider round from a final child answer (replayed: ${interrupted})`, async () => {
    const child = crypto.randomUUID(), parent = crypto.randomUUID();
    const server = {
      sendTo() {}, broadcast() {}, sendToSubscribers() {}, sendToSubscribersExcept() {},
      hasSubscribers: () => false, hasLegacyHistorySubscribers: () => false, sendHistoryUpdatedToSubscribers() {},
    } as never;
    for (const id of [child, parent]) convStore.create(id, "openai", "gpt-5.5", "fixture");
    const record = beginPendingSubagentNotification({ convId: parent }, child, "run task", 1000, 0);
    // Model a process that never settled its sidecar after the final save.
    registerSubagentNotificationRuntime(server, { begin: beginPendingSubagentNotification, complete() {}, deliverReady() {} });
    const statuses: unknown[] = [];
    let turnId: string | undefined;
    const callbacks: orchestrator.OrchestrationCallbacks = {
      onHeaders() {}, onComplete() {},
      streamMessageFn: async (_provider, _messages, _model, stream) => {
        turnId = convStore.getStreamTurnId(child);
        stream.onProviderRound!({
          messages: [
            { role: "assistant", content: [{ type: "text", text: "still working" }, { type: "tool_use", name: "read", id: "a", input: {} }] },
            { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: "ok" }] },
          ],
          blocks: [], outputTokens: 1,
        });
        await convStore.saved(child);
        // An unclean exit at this point leaves this exact transcript on disk.
        statuses.push(persistence.completedTaskText(child, record.childStartedAt, record.id));
        statuses.push((await readSubagentProgress()).get(record.id)?.outcome);
        // A preempted, text-only round has no tool_use to distinguish it from a final answer.
        stream.onProviderRound!({
          messages: [{ role: "assistant", content: "not done yet" }],
          blocks: [], outputTokens: 1,
        });
        await convStore.saved(child);
        statuses.push(persistence.completedTaskText(child, record.childStartedAt, record.id));
        return { text: "done", thinking: "", stopReason: "stop", blocks: [{ type: "text", text: "done" }], toolCalls: [] };
      },
    };
    try {
      if (interrupted) convStore.appendMessages(child, [
        { role: "user", content: record.task, metadata: { startedAt: 1000, endedAt: 1000, model: "gpt-5.5", tokens: 0 } },
        { role: "system", content: "✗ Daemon restarted", metadata: null },
      ]);
      const outcome = interrupted
        ? await orchestrator.orchestrateReplayConversation(server, null, undefined, child, 2000, callbacks, { resumesInterruptedRun: true })
        : await orchestrator.orchestrateSendMessage(server, null, undefined, child, record.task, 1000, callbacks, undefined,
          { automation: { kind: "exo_send", sourceId: parent } });
      expect(outcome.ok).toBe(true);
      expect(statuses).toEqual([null, null, null]);
      expect(turnId).toBeDefined();
      expect(persistence.completedTaskReply(child, record.childStartedAt, record.id)?.turnId).toBe(turnId);
      expect(completedSubagentOutcomeFromHistory(record)?.blocks).toEqual([{ type: "text", text: "done" }]);
      // A new child turn that happened to start in the same millisecond cannot inherit this answer.
      expect(completedSubagentOutcomeFromHistory({ ...record, id: "other" })).toBeNull();
      await convStore.saved(child);
      convStore.conversationCacheInternalsForTest.evictClean();
      expect(convStore.conversationCacheInternalsForTest.snapshot().ids).not.toContain(child);
      expect(persistence.completedTaskText(child, record.childStartedAt, "other")).toBeNull();
      const progress = await readSubagentProgress();
      expect(progress.get(record.id)?.outcome?.blocks).toEqual([{ type: "text", text: "done" }]);
      writeInterruptedTurns(new Map([[child, { turnId }]]));
      expect(recoverInterruptedStreams(server, [], progress)).toEqual([]);
      expect(reloadPendingSubagentNotifications()).toEqual([
        expect.objectContaining({ state: "ready", text: expect.stringContaining("done") }),
      ]);
    } finally {
      clearInterruptedStreamIds();
      resetPendingSubagentNotificationsForTest();
      for (const id of [child, parent]) convStore.remove(id);
    }
  });
}

function holdColdLoad(child: string) {
  const gate = Promise.withResolvers<void>();
  const get = convStore.getAsync;
  const load = spyOn(convStore, "getAsync").mockImplementation(async id => {
    if (id === child) await gate.promise;
    return get(id);
  });
  return { gate, load };
}

for (const [origin, successor] of [
  ["boot recovery", "sleeping task"], ["detached send", "owner turn"], ["parent message", "task"],
  ["parent message", "held report"], ["parent message", "none"],
] as const) {
  test(`a cancelled ${origin} returning from cold admission respects its successor (${successor})`, async () => {
    const parent = crypto.randomUUID(), child = crypto.randomUUID();
    const server = { broadcast() {}, sendTo() {}, sendToSubscribers() {} } as never;
    const handle = createHandler(server);
    const exo = getExocortexToolRuntime(server)!;
    const { gate, load } = holdColdLoad(child);
    const credentials = spyOn(auth, "hasConfiguredCredentials").mockReturnValue(true);
    const send = spyOn(orchestrator, "orchestrateSendMessage");
    try {
      for (const id of [parent, child]) convStore.create(id, "openai", "gpt-6-astra", "fixture");
      convStore.setSubagentPolicy(child, { parentConversationId: parent, allowEdits: true, parentSystemInstructions: "", depth: 1 });
      convStore.setActiveJob(parent, new AbortController(), 100);
      if (origin === "boot recovery") {
        beginPendingSubagentNotification({ convId: parent }, child, "old", 101, 0);
        expect(recoverInterruptedStreams(server)).toEqual([child]);
      } else if (origin === "detached send") {
        await handle({} as never, {
          type: "send_message", convId: child, text: "old", startedAt: 101, detached: true, legacy: true, notifyParent: { convId: parent },
        });
      } else {
        expect((await exo.execute({ message: { conversation: child, text: "old" } }, parent)).isError).toBe(false);
      }
      expect(convStore.isStreamHandoffActive(child)).toBe(true);
      expect((await exo.execute({ abort: child }, parent)).isError).toBe(false);
      expect(convStore.isStreaming(child)).toBe(false);
      if (successor !== "owner turn" && successor !== "none") {
        beginPendingSubagentNotification({ convId: parent }, child, "replacement", 102, 0);
        if (successor === "held report") settlePendingSubagentNotifications(child, { ok: true, blocks: [], awaitsWake: true });
      }
      const next = listPendingSubagentNotifications({ childConvId: child });
      if (successor !== "none") setSubagentActive(parent, child, true, { title: "replacement", startedAt: 102 });
      if (successor === "owner turn" || successor === "task") convStore.setActiveJob(child, new AbortController(), 102);
      gate.resolve();
      expect((await send.mock.results[0].value as orchestrator.AssistantTurnOutcome).error).toBe("Turn handoff cancelled.");
      expect(listPendingSubagentNotifications({ childConvId: child })).toEqual(next);
      expect(getConversationActivityCounts(parent).subagentCount).toBe(successor === "none" ? 0 : 1);
      expect(convStore.getQueuedMessages(parent)).toEqual([]);
    } finally {
      convStore.clearStreamHandoff(child);
      gate.resolve();
      send.mockRestore();
      credentials.mockRestore();
      load.mockRestore();
      await handle.stop();
      setSubagentActive(parent, child, false);
      resetPendingSubagentNotificationsForTest();
      clearInterruptedStreamIds();
      for (const id of [child, parent]) {
        convStore.clearActiveJob(id);
        convStore.clearStreamHandoff(id);
        convStore.remove(id);
      }
    }
  });
}

test("exo abort closes the adopted process during cold child recovery", async () => {
  const parent = crypto.randomUUID(), child = crypto.randomUUID();
  const server = { broadcast() {}, sendToSubscribers() {} } as never;
  const handle = createHandler(server);
  const { gate, load } = holdColdLoad(child);
  const stopped = mock(() => {});
  const session = spyOn(claude, "getClaudeCodeSession").mockReturnValue({ close: stopped } as unknown as claude.ClaudeCodeSession);
  const replay = spyOn(orchestrator, "orchestrateReplayConversation");
  try {
    for (const id of [parent, child]) convStore.create(id, "openai", "gpt-5.5", "fixture");
    writeInterruptedTurns(new Map([[child, { turnId: "adopted" }]]));
    expect(recoverInterruptedStreams(server, [child])).toEqual([child]);
    expect(convStore.isStreamHandoffActive(child)).toBe(true);
    const result = await getExocortexToolRuntime(server)!.execute({ abort: child }, parent);
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(JSON.parse(result.output).status).toBe("aborted");
    expect(convStore.isStreaming(child)).toBe(false);
    gate.resolve();
    expect((await replay.mock.results[0].value as orchestrator.AssistantTurnOutcome).error).toBe("Turn handoff cancelled.");
  } finally {
    convStore.clearStreamHandoff(child);
    gate.resolve();
    session.mockRestore();
    replay.mockRestore();
    load.mockRestore();
    await handle.stop();
    clearInterruptedStreamIds();
    for (const id of [child, parent]) convStore.remove(id);
  }
});

test("exo abort of a child and its descendants retracts prepared restarts without a stopped notice", async () => {
  const parent = crypto.randomUUID(), child = crypto.randomUUID(), grandchild = crypto.randomUUID(), unrelated = crypto.randomUUID();
  const server = { broadcast() {}, sendToSubscribers() {} } as never;
  const handle = createHandler(server);
  try {
    for (const id of [parent, child, grandchild, unrelated]) convStore.create(id, "openai", "gpt-5.5", "fixture");
    for (const [from, to] of [[parent, child], [child, grandchild]]) {
      beginPendingSubagentNotification({ convId: from }, to, "task", 100, 1);
      setSubagentActive(from, to, true, { title: "task", startedAt: 100 });
    }
    for (const id of [child, grandchild, unrelated]) convStore.setActiveJob(id, new AbortController(), 100);
    beginDaemonShutdown("restart");
    await prepareCatchableShutdownForReplay(0);
    expect(readInterruptedStreamIds().sort()).toEqual([child, grandchild, unrelated].sort());
    const result = await getExocortexToolRuntime(server)!.execute({ abort: child }, parent);
    expect(JSON.parse(result.output)).toMatchObject({ status: "aborted", aborted_subagents: [grandchild] });
    expect(readInterruptedStreamIds()).toEqual([unrelated]);
    expect(reloadPendingSubagentNotifications()).toEqual([]);
    expect((await prepareCatchableShutdownForReplay(0)).convIds).toEqual([unrelated]);
  } finally {
    resetDaemonShutdownModeForTest();
    setSubagentActive(parent, child, false);
    setSubagentActive(child, grandchild, false);
    await handle.stop();
    resetPendingSubagentNotificationsForTest();
    clearInterruptedStreamIds();
    for (const id of [grandchild, child, parent, unrelated]) {
      convStore.clearActiveJob(id);
      convStore.remove(id);
    }
  }
});
