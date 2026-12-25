import { expect, spyOn, test } from "bun:test";
import * as convStore from "./conversations";
import { beginDaemonShutdown, resetDaemonShutdownModeForTest } from "./daemon-lifecycle";
import * as orchestrator from "./orchestrator";
import {
  clearInterruptedStreamIds, prepareCatchableShutdownForReplay, readInterruptedStreamIds, recoverInterruptedStreams,
} from "./restart-recovery";
import {
  beginPendingSubagentNotification, registerSubagentNotificationRuntime, reloadPendingSubagentNotifications,
  resetPendingSubagentNotificationsForTest, settlePendingSubagentNotifications,
} from "./subagent-notifications";

for (const prepareFirst of [true, false]) {
  test(`Stop during child admission wins when restart records turns ${prepareFirst ? "before" : "after"} loading finishes`, async () => {
    const parent = `stop-parent-${prepareFirst}`, child = `stop-child-${prepareFirst}`;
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
