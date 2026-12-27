import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as fs from "fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { registerAppConversation, resetAppRegistryForTests, setAppRegistryPathForTests } from "./app-registry";
import { clearActiveJob, consumeGoalContinuationAfterStream, conversationCacheInternalsForTest, create, get, getQueuedMessages, getSummary, pushQueuedMessage, remove, requestGoalContinuationAfterStream, setActiveJob, setGoal, updateGoalStatus } from "./conversations";
import * as usage from "./usage";
import { flushDiskSync } from "./disk-queue";
import { readInterruptedTurns, writeInterruptedTurns, takeLiveTurnsLeftByUncleanExit, writeLiveTurns } from "./restart-markers";
import { prepareRequestedRestartBoot, requestDaemonRestart, resetRequestedRestartForTest, RESTART_MIN_UPTIME_MS } from "./requested-restart";
import { DEFAULT_EFFORT } from "./messages";
import { beginDaemonShutdown, resetDaemonShutdownModeForTest } from "./daemon-lifecycle";
import { beginStreamHandoff, clearStreamHandoff, setRestartRecoverableJobsListener } from "./streaming";

const orchestrateReplayConversation = mock(async (): Promise<{ ok: boolean; shutdownRefused?: boolean }> => ({ ok: true }));
const orchestrateGoalCycle = mock(async () => ({ ok: true }));
const orchestrateSendMessage = mock(async () => ({
  ok: true,
  blocks: [{ type: "text" as const, text: "recovered" }],
  tokens: 1,
  durationMs: 1,
  endedAt: Date.now(),
}));

mock.module("./orchestrator", () => ({
  orchestrateReplayConversation,
  orchestrateGoalCycle,
  orchestrateSendMessage,
}));

import {
  activeGoalRestartPath,
  clearActiveGoalRestartMarker,
  clearInterruptedStreamIds,
  hasActiveGoalRestartMarker,
  prepareCatchableShutdownForReplay,
  prepareCatchableShutdownWithoutReplay,
  recoverActiveGoals,
  recoverInterruptedStreams,
  interruptedStreamsPath,
  readInterruptedStreamIds,
  writeActiveGoalRestartMarker,
  writeInterruptedStreamIds,
} from "./restart-recovery";
import {
  beginPendingSubagentNotification,
  listPendingSubagentNotifications,
  pendingSubagentNotificationsPath,
  registerSubagentNotificationRuntime,
  reloadPendingSubagentNotifications,
  resetPendingSubagentNotificationsForTest,
  settlePendingSubagentNotifications,
} from "./subagent-notifications";
import { resetConversationActivityForTest } from "./conversation-activity";
import { chronoInternalsForTest, deferChronoSleep, listDeferredChronoSleeps } from "./chrono-service";

const IDS: string[] = [];

beforeEach(() => {
  resetPendingSubagentNotificationsForTest();
  resetConversationActivityForTest();
});

afterEach(() => {
  chronoInternalsForTest.reset();
  clearInterruptedStreamIds();
  clearActiveGoalRestartMarker();
  orchestrateReplayConversation.mockClear();
  orchestrateGoalCycle.mockClear();
  orchestrateSendMessage.mockClear();
  resetPendingSubagentNotificationsForTest();
  resetConversationActivityForTest();
  for (const id of IDS.splice(0)) remove(id);
});

function makeConversation(suffix: string): string {
  const id = `restart-recovery-${suffix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  IDS.push(id);
  create(id, "openai", "gpt-5.5", suffix, DEFAULT_EFFORT, false, null);
  expect(get(id)).toBeTruthy();
  return id;
}

function makeServer() {
  return {
    broadcast: mock(() => {}),
    broadcastLegacyTokenStats: mock(() => {}),
    sendToSubscribers: mock(() => {}),
  } as never;
}

describe("restart recovery file", () => {
  test("writes and reads a deduplicated interrupted stream list", () => {
    const written = writeInterruptedStreamIds(["conv-a", "conv-b", "conv-a", "  ", "conv-c"]);

    expect(written).toEqual(["conv-a", "conv-b", "conv-c"]);
    expect(readInterruptedStreamIds()).toEqual(["conv-a", "conv-b", "conv-c"]);

    const payload = JSON.parse(readFileSync(interruptedStreamsPath(), "utf-8"));
    expect(payload).toMatchObject({
      version: 1,
      reason: "restart",
      convIds: ["conv-a", "conv-b", "conv-c"],
    });
    expect(typeof payload.createdAt).toBe("number");
  });

  test("empty writes clear the recovery file", () => {
    writeInterruptedStreamIds(["conv-a"]);
    expect(existsSync(interruptedStreamsPath())).toBe(true);

    writeInterruptedStreamIds([]);
    expect(existsSync(interruptedStreamsPath())).toBe(false);
    expect(readInterruptedStreamIds()).toEqual([]);
  });

  test("a second restart before startup recovery preserves turns from an unclean exit", async () => {
    const live = makeConversation("crash"), prepared = makeConversation("prepared");
    writeInterruptedStreamIds([prepared]);
    writeLiveTurns([live, prepared]);
    expect(takeLiveTurnsLeftByUncleanExit()).toEqual([live, prepared]);
    flushDiskSync();
    // The new process exits before loading its chat list and scheduling replays.
    await prepareCatchableShutdownForReplay(0);
    expect(takeLiveTurnsLeftByUncleanExit()).toEqual([]);
    expect(recoverInterruptedStreams(makeServer())).toEqual([prepared, live]);
  });

  test("a malformed interrupted streams marker does not swallow a valid live journal", () => {
    const live = makeConversation("valid-live");
    writeLiveTurns([live]);
    flushDiskSync();
    writeFileSync(interruptedStreamsPath(), "null");
    takeLiveTurnsLeftByUncleanExit();
    expect(recoverInterruptedStreams(makeServer())).toEqual([live]);
  });

  test("a delayed live write cannot replace a prepared successor or revive it after Stop", () => {
    const id = makeConversation("journal"), other = makeConversation("peer");
    writeLiveTurns([id, other], () => "older");
    writeInterruptedTurns(new Map([[id, { turnId: "first", stopped: true }], [other, { turnId: "peer" }]]));
    takeLiveTurnsLeftByUncleanExit();
    expect(readInterruptedTurns().get(other)).toEqual({ turnId: "peer" });
    expect(recoverInterruptedStreams(makeServer())).toEqual([other]);
    // The startup gate opens after consumption. New admissions can now supersede the Stop.
    let live = "second";
    writeLiveTurns([id], () => live);
    live = "third";
    takeLiveTurnsLeftByUncleanExit();
    expect(readInterruptedTurns().get(id)).toEqual({ turnId: "second" });
  });

  test("a stopped child stays stopped when the notification write missed the crash", () => {
    const child = makeConversation("child"), parent = makeConversation("parent");
    beginPendingSubagentNotification({ convId: parent }, child, "task", 123456, 1);
    const path = pendingSubagentNotificationsPath();
    flushDiskSync(path);
    writeInterruptedTurns(new Map([[child, { turnId: "stopped", stopped: true }]]));
    expect(recoverInterruptedStreams(makeServer(), [child])).toEqual([]);
    expect(readInterruptedTurns().size).toBe(0);
    // Check what a second boot will see even if the daemon exits before the next tick.
    expect(JSON.parse(readFileSync(path, "utf-8")).notifications[0].state).toBe("ready");
    reloadPendingSubagentNotifications();
    expect(recoverInterruptedStreams(makeServer())).toEqual([]);
    expect(orchestrateSendMessage).not.toHaveBeenCalled();
  });

  test("a failed notification write keeps the stopped marker for the next boot", () => {
    const parent = makeConversation("parent"), child = makeConversation("child");
    beginPendingSubagentNotification({ convId: parent }, child, "task", 123456, 1);
    flushDiskSync(pendingSubagentNotificationsPath());
    writeInterruptedTurns(new Map([[child, { turnId: "stopped", stopped: true }]]));
    const rename = spyOn(fs, "renameSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("rename failed"), { code: "EIO" });
    });
    try {
      expect(() => recoverInterruptedStreams(makeServer())).toThrow("rename failed");
    } finally {
      rename.mockRestore();
    }
    expect(readInterruptedTurns().get(child)?.stopped).toBe(true);
    expect(reloadPendingSubagentNotifications()[0]?.state).toBe("running");
    expect(recoverInterruptedStreams(makeServer())).toEqual([]);
    expect(reloadPendingSubagentNotifications()[0]?.state).toBe("ready");
    expect(orchestrateSendMessage).not.toHaveBeenCalled();
  });

  test("a transient read error leaves the recovery list intact", () => {
    writeInterruptedStreamIds(["a", "b"]);
    const read = spyOn(fs, "readFileSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("read failed"), { code: "EIO" });
    });
    try {
      expect(() => recoverInterruptedStreams(makeServer())).toThrow("read failed");
    } finally {
      read.mockRestore();
    }
    expect(readInterruptedStreamIds()).toEqual(["a", "b"]);
  });

  test("the crash journal cannot reintroduce a still-running restart requester", () => {
    const caller = makeConversation("requester"), other = makeConversation("other");
    try {
      requestDaemonRestart(caller, "deploy", {
        pid: 4242, startedAt: Date.now() - RESTART_MIN_UPTIME_MS - 1000, target: "instance", schedule: () => "fake",
      });
      writeLiveTurns([caller, other], id => "turn-" + id);
      expect(takeLiveTurnsLeftByUncleanExit()).toEqual([caller, other]);
      expect(prepareRequestedRestartBoot(4243)?.requestedBy).toBe(caller);
      expect(readInterruptedTurns().get(other)?.turnId).toBe("turn-" + other);
      expect(recoverInterruptedStreams(makeServer())).toEqual([other]);
    } finally {
      resetRequestedRestartForTest();
    }
  });

  test("interrupted active goals replay the interrupted turn before continuation", () => {
    const goalConvId = makeConversation("goal");
    setGoal(goalConvId, "finish the goal");
    const normalConvId = makeConversation("normal");
    writeInterruptedStreamIds([goalConvId, normalConvId]);

    const scheduled = recoverInterruptedStreams(makeServer());

    expect(scheduled).toEqual([goalConvId, normalConvId]);
    expect(orchestrateReplayConversation).toHaveBeenCalledTimes(2);
    expect(orchestrateReplayConversation.mock.calls.map(call => (call as unknown[])[3])).toEqual([
      goalConvId,
      normalConvId,
    ]);
    // The interrupted runs continue: their work timers are not restarted.
    expect(orchestrateReplayConversation.mock.calls.map(call => (call as unknown[])[6])).toEqual([
      { resumesInterruptedRun: true },
      { resumesInterruptedRun: true },
    ]);
    expect(orchestrateGoalCycle).not.toHaveBeenCalled();
  });

  test("an app conversation whose app removed its working directory is not replayed", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "exo-rr-app-"));
    setAppRegistryPathForTests(join(scratch, "app-conversations.json"));
    try {
      const jobConvId = makeConversation("finished-job");
      const liveJobConvId = makeConversation("live-job");
      const base = { app: "t", lifetime: "saved" as const, createdAt: 1, lastActivityAt: 1, system: { text: "", base: "none" as never }, builtin: [] as string[], appTools: [] };
      mkdirSync(join(scratch, "live"));
      await registerAppConversation({ ...base, convId: jobConvId, cwd: join(scratch, "removed") });
      await registerAppConversation({ ...base, convId: liveJobConvId, cwd: join(scratch, "live") });
      writeInterruptedStreamIds([jobConvId, liveJobConvId]);

      expect(recoverInterruptedStreams(makeServer())).toEqual([liveJobConvId]);
      expect(orchestrateReplayConversation.mock.calls.map(call => (call as unknown[])[3])).toEqual([liveJobConvId]);
    } finally {
      resetAppRegistryForTests();
      setAppRegistryPathForTests(null);
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("user Stop during teardown excludes both new and replayed turns from restart", async () => {
    const ordinary = makeConversation("stopped");
    const replay = makeConversation("stopped-replay");
    const live = makeConversation("still-running");
    let finish!: (outcome: { ok: boolean }) => void;
    orchestrateReplayConversation.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    expect(recoverInterruptedStreams(makeServer(), [replay])).toEqual([replay]);
    const journal: string[][] = [];
    setRestartRecoverableJobsListener(ids => journal.push(ids));
    try {
      const a = new AbortController(), b = new AbortController();
      setActiveJob(ordinary, a, Date.now());
      setActiveJob(replay, b, Date.now());
      setActiveJob(live, new AbortController(), Date.now());
      // The handler acknowledges Stop before provider cleanup clears the job.
      a.abort();
      b.abort();
      const prepared = await prepareCatchableShutdownForReplay(0);
      expect(prepared.stillStreaming).toHaveLength(3);
      expect(prepared.convIds).toEqual([live]);
      expect(readInterruptedStreamIds()).toEqual([live]);
      expect(journal.at(-1)).toEqual([live]);
    } finally {
      setRestartRecoverableJobsListener(null);
      finish({ ok: false });
      for (const id of [ordinary, replay, live]) clearActiveJob(id);
    }
  });

  test("catchable shutdown records and aborts active streams for replay", async () => {
    const convId = makeConversation("shutdown");
    const ac = new AbortController();
    setActiveJob(convId, ac, Date.now());

    setTimeout(() => clearActiveJob(convId), 5);
    const result = await prepareCatchableShutdownForReplay(1_000);

    expect(result.convIds).toEqual([convId]);
    expect(result.stillStreaming).toEqual([]);
    expect(ac.signal.aborted).toBe(true);
    expect(ac.signal.reason).toBe("daemon-restart");
    expect(readInterruptedStreamIds()).toEqual([convId]);
  });

  test("a daemon restarted before a replay began leaves it to the next one", async () => {
    const [loading, refused, done] = ["loading", "refused", "done"].map(makeConversation);
    let refuse!: (outcome: { ok: boolean; shutdownRefused?: boolean }) => void;
    orchestrateReplayConversation
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockImplementationOnce(() => new Promise(resolve => { refuse = resolve; }))
      .mockImplementationOnce(async () => ({ ok: true }));
    writeInterruptedStreamIds([loading!, refused!, done!]);
    expect(recoverInterruptedStreams(makeServer())).toEqual([loading!, refused!, done!]);
    expect(readInterruptedStreamIds()).toEqual([]);
    await Bun.sleep(0);
    beginStreamHandoff(loading!); // as the orchestrator does while it loads the chat
    beginDaemonShutdown("restart");
    try {
      refuse({ ok: false, shutdownRefused: true });
      await Bun.sleep(0);
      expect(await prepareCatchableShutdownForReplay(30)).toEqual({ convIds: [loading!, refused!], stillStreaming: [] });
      expect(readInterruptedStreamIds()).toEqual([loading!, refused!]);
    } finally { resetDaemonShutdownModeForTest(); clearStreamHandoff(loading!); }
  });

  test("catchable shutdown returns as soon as interrupted turns settle", async () => {
    const convId = makeConversation("prompt-settle");
    const ac = new AbortController();
    setActiveJob(convId, ac, Date.now());
    ac.signal.addEventListener("abort", () => setTimeout(() => clearActiveJob(convId), 20));

    const startedAt = performance.now();
    const result = await prepareCatchableShutdownForReplay(5_000);

    expect(result.stillStreaming).toEqual([]);
    // The settle wait used to step in 250ms increments.
    expect(performance.now() - startedAt).toBeLessThan(150);
  });

  test("catchable shutdown does not schedule replay for a handoff without a model turn", async () => {
    const convId = makeConversation("handoff");
    beginStreamHandoff(convId);
    try {
      const result = await prepareCatchableShutdownForReplay(30);

      expect(result.convIds).toEqual([]);
      expect(result.stillStreaming).toEqual([convId]);
      expect(readInterruptedStreamIds()).toEqual([]);
    } finally {
      clearStreamHandoff(convId);
    }
  });

  test("restart in a replay's queued handoff does not replay its completed answer again", async () => {
    const id = makeConversation("replay-handoff");
    const refresh = spyOn(usage, "refreshUsage").mockImplementation(() => {});
    let finish!: (outcome: { ok: boolean }) => void;
    orchestrateReplayConversation.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    try {
      expect(recoverInterruptedStreams(makeServer(), [id])).toEqual([id]);
      const callbacks = (orchestrateReplayConversation.mock.calls[0] as unknown[])[5] as { onComplete(): void };
      setActiveJob(id, new AbortController(), Date.now());
      await pushQueuedMessage(id, "follow-up", "next-turn");
      // The finalizer signals completion while the replay promise still
      // waits for the queued successor's preflight.
      beginStreamHandoff(id);
      clearActiveJob(id);
      callbacks.onComplete();
      beginDaemonShutdown("restart");
      expect((await prepareCatchableShutdownForReplay(0)).convIds).toEqual([]);
      expect(readInterruptedStreamIds()).toEqual([]);
      expect(getQueuedMessages(id).map(entry => entry.text)).toEqual(["follow-up"]);
    } finally {
      resetDaemonShutdownModeForTest();
      clearActiveJob(id);
      clearStreamHandoff(id);
      finish?.({ ok: true });
      refresh.mockRestore();
    }
  });

  test("catchable shutdown aborts maintenance jobs without scheduling an assistant replay", async () => {
    const convId = makeConversation("maintenance");
    const ac = new AbortController();
    setActiveJob(convId, ac, Date.now(), false);

    setTimeout(() => clearActiveJob(convId), 5);
    const result = await prepareCatchableShutdownForReplay(1_000);

    expect(result.convIds).toEqual([]);
    expect(result.stillStreaming).toEqual([]);
    expect(ac.signal.aborted).toBe(true);
    expect(ac.signal.reason).toBe("daemon-restart");
    expect(readInterruptedStreamIds()).toEqual([]);
  });

  test("explicit stop aborts active work while preserving queued user intent", async () => {
    const parentConvId = makeConversation("stop-parent");
    const childConvId = makeConversation("stop-child");
    const ac = new AbortController();
    setActiveJob(childConvId, ac, Date.now());
    pushQueuedMessage(childConvId, "do not run after start", "next-turn", undefined, 0);
    requestGoalContinuationAfterStream(childConvId);
    beginPendingSubagentNotification(
      { convId: parentConvId },
      childConvId,
      "do not recover me",
      444_555,
      0,
    );
    writeInterruptedStreamIds([childConvId]);
    writeActiveGoalRestartMarker();

    setTimeout(() => clearActiveJob(childConvId), 5);
    const result = await prepareCatchableShutdownWithoutReplay(1_000);

    expect(result.convIds).toEqual([childConvId]);
    expect(result.stillStreaming).toEqual([]);
    expect(ac.signal.aborted).toBe(true);
    expect(ac.signal.reason).toBe("daemon-stop");
    expect(readInterruptedStreamIds()).toEqual([]);
    expect(hasActiveGoalRestartMarker()).toBe(false);
    expect(listPendingSubagentNotifications()).toEqual([]);
    expect(getQueuedMessages(childConvId)).toEqual([
      expect.objectContaining({
        convId: childConvId,
        text: "do not run after start",
        timing: "next-turn",
        source: "daemon",
      }),
    ]);
    expect(consumeGoalContinuationAfterStream(childConvId)).toBe(false);
  });

  test("restores a persisted subagent task even if restart happened before its user message was appended", async () => {
    const parentConvId = makeConversation("subagent-parent");
    const childConvId = makeConversation("subagent-child");
    beginPendingSubagentNotification(
      { convId: parentConvId },
      childConvId,
      "durable child task",
      987_654,
      2,
    );
    const server = makeServer();
    const complete = mock(() => {});
    registerSubagentNotificationRuntime(server as object, {
      begin: beginPendingSubagentNotification,
      complete,
      deliverReady: () => {},
    });

    const scheduled = recoverInterruptedStreams(server);
    expect(getSummary(parentConvId)?.tasks).toEqual([
      { id: childConvId, kind: "subagent", title: "subagent-child", startedAt: 987_654 },
    ]);
    await Promise.resolve();

    expect(scheduled).toContain(childConvId);
    expect(orchestrateSendMessage).toHaveBeenCalledWith(
      server,
      null,
      undefined,
      childConvId,
      "durable child task",
      987_654,
      expect.any(Object),
      undefined,
      {
        subagentMaxDepth: 2,
        automation: { kind: "exo_send", sourceId: parentConvId },
      },
    );
    expect(orchestrateReplayConversation).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      childConvId,
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
    expect(complete).toHaveBeenCalledWith(childConvId, expect.objectContaining({ ok: true }));
  });

  test("another restart during subagent admission leaves the task running until a turn can start", async () => {
    const parent = makeConversation("restarting-parent");
    const child = makeConversation("restarting-child");
    const record = beginPendingSubagentNotification({ convId: parent }, child, "original task", 123_456, 1);
    const server = makeServer();
    registerSubagentNotificationRuntime(server, {
      begin: beginPendingSubagentNotification,
      complete: settlePendingSubagentNotifications,
      deliverReady: () => {},
    });

    // The orchestrator refuses a turn that finishes loading after shutdown
    // begins. No active job, prompt, or restart abort exists in that case.
    for (let restart = 0; restart < 2; restart++) {
      const refusal = { ok: false, shutdownRefused: true, blocks: [], tokens: 0, durationMs: 0, endedAt: Date.now() };
      orchestrateSendMessage.mockResolvedValueOnce(refusal);
      expect(recoverInterruptedStreams(server)).toEqual([child]);
      beginDaemonShutdown("restart");
      try {
        await Promise.resolve();
        expect((await prepareCatchableShutdownForReplay(0)).convIds).toEqual([child]);
        expect(reloadPendingSubagentNotifications()).toEqual([record]);
      } finally {
        resetDaemonShutdownModeForTest();
      }
    }

    expect(recoverInterruptedStreams(server)).toEqual([child]);
    await Promise.resolve();
    expect(orchestrateSendMessage).toHaveBeenCalledTimes(3);
    expect(orchestrateReplayConversation).not.toHaveBeenCalled();
    expect(reloadPendingSubagentNotifications()).toEqual([
      expect.objectContaining({ id: record.id, state: "ready", text: expect.stringContaining("recovered") }),
    ]);
  });

  test("a subagent preflight failure outside shutdown still reaches its parent", async () => {
    const parent = makeConversation("failure-parent");
    const child = makeConversation("failure-child");
    beginPendingSubagentNotification({ convId: parent }, child, "task", 123_456, 1);
    const server = makeServer();
    registerSubagentNotificationRuntime(server, {
      begin: beginPendingSubagentNotification,
      complete: settlePendingSubagentNotifications,
      deliverReady: () => {},
    });
    orchestrateSendMessage.mockResolvedValueOnce({ ok: false, blocks: [], tokens: 0, durationMs: 0, endedAt: Date.now() });
    expect(recoverInterruptedStreams(server)).toEqual([child]);
    await Promise.resolve();
    expect(reloadPendingSubagentNotifications()).toEqual([
      expect.objectContaining({ state: "ready", text: expect.stringContaining("Subagent failed") }),
    ]);
    expect((await prepareCatchableShutdownForReplay(0)).convIds).toEqual([]);
  });

  test("recovers a detached existing-conversation send without projecting subagent activity", async () => {
    const parentConvId = makeConversation("existing-send-parent");
    const targetConvId = makeConversation("existing-send-target");
    beginPendingSubagentNotification(
      { convId: parentConvId },
      targetConvId,
      "continue the existing conversation",
      789_123,
      0,
      false,
    );
    const server = makeServer();
    const complete = mock(() => {});
    registerSubagentNotificationRuntime(server as object, {
      begin: beginPendingSubagentNotification,
      complete,
      deliverReady: () => {},
    });

    const scheduled = recoverInterruptedStreams(server);
    expect(scheduled).toContain(targetConvId);
    expect(getSummary(parentConvId)).toMatchObject({ subagentCount: 0, tasks: [] });
    await Promise.resolve();

    expect(orchestrateSendMessage).toHaveBeenCalledWith(
      server,
      null,
      undefined,
      targetConvId,
      "continue the existing conversation",
      789_123,
      expect.any(Object),
      undefined,
      {
        subagentMaxDepth: 0,
        automation: { kind: "exo_send", sourceId: parentConvId },
      },
    );
    expect(complete).toHaveBeenCalledWith(targetConvId, expect.objectContaining({ ok: true }));
    expect(getSummary(parentConvId)).toMatchObject({ subagentCount: 0, tasks: [] });
  });

  test("replays an in-progress persisted subagent and retains its parent completion callback", async () => {
    const parentConvId = makeConversation("replay-subagent-parent");
    const childConvId = makeConversation("replay-subagent-child");
    const childStartedAt = 123_987;
    beginPendingSubagentNotification(
      { convId: parentConvId },
      childConvId,
      "continue after restart",
      childStartedAt,
      1,
    );
    get(childConvId)!.messages.push({
      role: "user",
      content: "continue after restart",
      metadata: { startedAt: childStartedAt, endedAt: childStartedAt, model: "gpt-5.5", tokens: 0 },
    });
    const server = makeServer();
    const complete = mock(() => {});
    registerSubagentNotificationRuntime(server as object, {
      begin: beginPendingSubagentNotification,
      complete,
      deliverReady: () => {},
    });

    const scheduled = recoverInterruptedStreams(server);
    await Promise.resolve();

    expect(scheduled).toContain(childConvId);
    expect(orchestrateReplayConversation).toHaveBeenCalledWith(
      server,
      null,
      undefined,
      childConvId,
      expect.any(Number),
      expect.any(Object),
      { subagentMaxDepth: 1, resumesInterruptedRun: true },
    );
    expect(orchestrateSendMessage).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      childConvId,
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
    expect(complete).toHaveBeenCalledWith(childConvId, expect.objectContaining({ ok: true }));
  });

  test.each(["tool round", "restart marker", "explicit stop"])("recovery of legacy child history after %s", async reason => {
    const parent = makeConversation("legacy-parent");
    const child = makeConversation("legacy-child");
    const startedAt = 123456;
    beginPendingSubagentNotification({ convId: parent }, child, "unfinished", startedAt, 1);
    const metadata = { startedAt, endedAt: startedAt + 1, model: "gpt-5.5" as const, tokens: 1 };
    const history = get(child)!.messages;
    history.push({ role: "user", content: "unfinished", metadata });
    if (reason === "tool round") {
      history.push(
        { role: "assistant", content: [{ type: "text", text: "working" }, { type: "tool_use", id: "a", name: "read", input: {} }], metadata },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: "ok" }], metadata: null },
      );
    } else {
      history.push({ role: "assistant", content: "partial reply", metadata });
      if (reason === "restart marker") history.push({ role: "system", content: "✗ Daemon restarted", metadata: null });
    }
    const stopped = reason === "explicit stop";
    if (stopped) writeInterruptedTurns(new Map([[child, { stopped: true, turnId: "stopped" }]]));
    else writeInterruptedStreamIds([child]);
    expect(recoverInterruptedStreams(makeServer())).toEqual(stopped ? [] : [child]);
    await Promise.resolve();
    expect(orchestrateSendMessage).not.toHaveBeenCalled();
    expect(orchestrateReplayConversation).toHaveBeenCalledTimes(stopped ? 0 : 1);
    if (stopped) expect(reloadPendingSubagentNotifications()).toEqual([
      expect.objectContaining({ state: "ready", text: expect.stringContaining("stopped") }),
    ]);
  });

  test("does not replay a child whose completed answer beat the sidecar settlement during a crash", () => {
    const parentConvId = makeConversation("settlement-race-parent");
    const childConvId = makeConversation("settlement-race-child");
    const childStartedAt = 222_333;
    beginPendingSubagentNotification(
      { convId: parentConvId },
      childConvId,
      "answer before crash",
      childStartedAt,
      0,
    );
    get(childConvId)!.messages.push(
      {
        role: "user",
        content: "answer before crash",
        metadata: { startedAt: childStartedAt, endedAt: childStartedAt, model: "gpt-5.5", tokens: 0 },
      },
      {
        role: "assistant",
        content: "already durable",
        metadata: { startedAt: childStartedAt, endedAt: childStartedAt + 1, model: "gpt-5.5", tokens: 1 },
      },
    );
    writeInterruptedStreamIds([childConvId]);

    const scheduled = recoverInterruptedStreams(makeServer());

    expect(scheduled).not.toContain(childConvId);
    expect(orchestrateReplayConversation).not.toHaveBeenCalled();
    expect(orchestrateSendMessage).not.toHaveBeenCalled();
    expect(listPendingSubagentNotifications({ childConvId })).toEqual([
      expect.objectContaining({ state: "ready", text: expect.stringContaining("already durable") }),
    ]);
  });

  test("a subagent suspended in a deferred chrono sleep is neither completed nor replayed at boot", () => {
    const parentConvId = makeConversation("sleeping-child-parent");
    const childConvId = makeConversation("sleeping-child");
    const childStartedAt = 444_555;
    beginPendingSubagentNotification({ convId: parentConvId }, childConvId, "build then report", childStartedAt, 0);
    // The suspended turn persisted its chrono tool call with turn-end metadata.
    get(childConvId)!.messages.push(
      {
        role: "user",
        content: "build then report",
        metadata: { startedAt: childStartedAt, endedAt: childStartedAt, model: "gpt-5.5", tokens: 0 },
      },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Started the build; waiting for it." },
          { type: "tool_call", toolCallId: "call-wait", toolName: "chrono", input: { action: "wait" }, summary: "wait" },
        ],
        metadata: { startedAt: childStartedAt, endedAt: childStartedAt + 1, model: "gpt-5.5", tokens: 1 },
      } as never,
    );
    expect(deferChronoSleep({ conversationId: childConvId, toolCallId: "call-wait", startedAt: Date.now(), durationMs: 2 * 3_600_000 }).error).toBeUndefined();

    const scheduled = recoverInterruptedStreams(makeServer());

    expect(scheduled).not.toContain(childConvId);
    expect(orchestrateReplayConversation).not.toHaveBeenCalled();
    expect(listPendingSubagentNotifications({ childConvId })).toEqual([expect.objectContaining({ state: "running" })]);
    expect(listDeferredChronoSleeps(childConvId)).toHaveLength(1);
  });

  test("an unreadable interrupted turn also holds back its own goal continuation", async () => {
    const store = await import("./conversations");
    const child = makeConversation("unreadable"), peer = makeConversation("peer");
    writeInterruptedTurns(new Map([[child, { turnId: "pending" }]]));
    const progress = new Map([["task", { unreadable: { childConvId: child, startedAt: 1 } }]]);
    const replays = recoverInterruptedStreams(makeServer(), [], progress);
    expect(replays).toEqual([]);
    const summaries = [child, peer].map(id => ({ id, goal: { status: "active" } }));
    const all = spyOn(store, "listAllSummaries").mockReturnValue(summaries as never);
    const indexed = spyOn(store, "getIndexedSummary").mockImplementation(id => summaries.find(item => item.id === id) as never);
    try {
      writeActiveGoalRestartMarker();
      expect(recoverActiveGoals(makeServer(), replays)).toEqual([peer]);
      expect(readInterruptedStreamIds()).toEqual([child]);
    } finally {
      indexed.mockRestore();
      all.mockRestore();
    }
    expect(recoverInterruptedStreams(makeServer())).toEqual([child]);
  });

  test("daemon boot resumes active goals that were not in interrupted-stream recovery", () => {
    const activeConvId = makeConversation("active-goal");
    setGoal(activeConvId, "keep working");
    const excludedConvId = makeConversation("excluded-goal");
    setGoal(excludedConvId, "already scheduled");
    const pausedConvId = makeConversation("paused-goal");
    setGoal(pausedConvId, "do not resume");
    updateGoalStatus(pausedConvId, "paused");
    conversationCacheInternalsForTest.evictClean();
    expect(conversationCacheInternalsForTest.snapshot().ids).not.toContain(pausedConvId);
    writeActiveGoalRestartMarker();
    expect(existsSync(activeGoalRestartPath())).toBe(true);

    const scheduled = recoverActiveGoals(makeServer(), [excludedConvId]);

    expect(scheduled).toEqual([activeConvId]);
    expect(existsSync(activeGoalRestartPath())).toBe(false);
    expect(orchestrateGoalCycle).toHaveBeenCalledTimes(1);
    expect((orchestrateGoalCycle.mock.calls[0] as unknown[] | undefined)?.[1]).toBe(activeConvId);
    expect(orchestrateReplayConversation).not.toHaveBeenCalled();
    // Recovery selects from indexed goal metadata; the admitted turn owns the
    // asynchronous runtime-window load rather than startup hydrating the archive.
    expect(conversationCacheInternalsForTest.snapshot().ids).not.toContain(activeConvId);
    expect(conversationCacheInternalsForTest.snapshot().ids).not.toContain(pausedConvId);
  });

  test("daemon boot does not resume copied active goals without a restart marker", () => {
    const activeConvId = makeConversation("fresh-clone-active-goal");
    setGoal(activeConvId, "do not auto-start from copied data");

    const scheduled = recoverActiveGoals(makeServer());

    expect(scheduled).toEqual([]);
    expect(orchestrateGoalCycle).not.toHaveBeenCalled();
    expect(orchestrateReplayConversation).not.toHaveBeenCalled();
  });
});
