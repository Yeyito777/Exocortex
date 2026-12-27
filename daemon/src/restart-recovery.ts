import { log } from "./log";
import { journalReplayHandoffs } from "./streaming";
import { flushDiskSync } from "./disk-queue";
import { getDaemonShutdownMode } from "./daemon-lifecycle";
import type { AbortCommand } from "./protocol";
import { cancelRequestedRestartForStop } from "./requested-restart";
import { appWorkingDirectoryGone } from "./app-workspaces";
import { getClaudeCodeSession } from "./providers/anthropic/session";
import { listDeferredChronoSleeps } from "./chrono-service";
import {
  clearActiveGoalRestartMarker,
  clearInterruptedStreamIds,
  clearLiveTurns,
  liveTurnsPath,
  consumeActiveGoalRestartMarker,
  normalizeConvIds,
  PREPARE_RESTART_MAX_SETTLE_MS,
  preparedTurns,
  readInterruptedTurns,
  writeInterruptedTurns,
  writeLiveTurns,
  replayIds,
  type InterruptedTurns,
} from "./restart-markers";
import { orchestrateGoalCycle, orchestrateReplayConversation, orchestrateSendMessage, type AssistantTurnOutcome } from "./orchestrator";
import { broadcastUsageUpdate, type DaemonServer } from "./server";
import * as convStore from "./conversations";
import { handleUsageHeaders, refreshUsage } from "./usage";
import { getDefaultProvider } from "./providers/registry";
import { getTokenStatsSnapshot } from "./token-stats";
import { getExocortexToolRuntime } from "./exocortex-tool-runtime";
import { broadcastConversationUpdated } from "./conversation-events";
import { setSubagentActive } from "./conversation-activity";
import { subagentTaskLabel } from "./subagent-policy";
import { describeSubagentPendingWork, subagentAwaitsWake } from "./subagent-pending-work";
import {
  acknowledgeSubagentNotification,
  canFinishSubagentAdmission,
  clearPendingSubagentNotifications,
  getSubagentNotificationRuntime,
  taskProgressFromHistory,
  type PendingSubagentNotification,
  type SubagentProgress,
  type SubagentNotificationOutcome,
  parentsAwaitingSubagentReports,
  recoverSubagentQuestion,
  runningSubagentNotificationId,
  listPendingSubagentNotifications,
  pendingSubagentNotificationsPath,
  settlePendingSubagentNotifications,
} from "./subagent-notifications";

export {
  activeGoalRestartPath,
  clearActiveGoalRestartMarker,
  clearInterruptedStreamIds,
  consumeActiveGoalRestartMarker,
  hasActiveGoalRestartMarker,
  interruptedStreamsPath,
  readInterruptedStreamIds,
  writeActiveGoalRestartMarker,
  writeInterruptedStreamIds,
} from "./restart-markers";

export interface PrepareShutdownReplayResult {
  convIds: string[];
  stillStreaming: string[];
}

/**
 * Interrupted turns usually settle within tens of milliseconds and these
 * checks are in-memory, so poll finely: the old 250ms step was most of the
 * graceful-restart time whenever anything was streaming.
 */
const SHUTDOWN_SETTLE_POLL_MS = 10;

interface ReplaySource {
  notificationId?: string;
  /** A local Stop may name a newly saved prompt before learning its turn id. */
  firstPromptStartedAt?: number;
  adopted?: ReturnType<typeof getClaudeCodeSession>;
}

/**
 * Conversations this daemon is to replay whose turn has not begun: a big one
 * takes seconds to load. Stopped again before that, it leaves them to the next.
 */
const notReplayedYet = new Map<string, ReplaySource & {
  turnId?: string;
  handoff?: symbol;
}>();

/** A first prompt committed after restart preparation began. Keep its
 * reservation so a late Stop still identifies it by timestamp or turn id. */
export function holdFirstPromptForRestart(id: string, startedAt: number): void {
  const turnId = convStore.getStreamTurnId(id);
  const turns = preparedTurns();
  turns.set(id, { turnId });
  writeInterruptedTurns(turns);
  notReplayedYet.set(id, { turnId, handoff: convStore.getStreamHandoffToken(id), firstPromptStartedAt: startedAt });
}

/** Creation already committed the prompt. Until its workspace is ready it
 * needs the same journal and shutdown coverage as a cold startup replay. */
export function trackFirstPromptAdmission(id: string, startedAt: number, turn: Promise<AssistantTurnOutcome>): void {
  if (!convStore.isStreamHandoffActive(id)) return;
  trackReplay(id, turn, { firstPromptStartedAt: startedAt });
  journalReplayHandoffs([id]);
}

function trackReplay<T extends AssistantTurnOutcome>(convId: string, turn: Promise<T>, source: ReplaySource): Promise<T> {
  // The orchestrator reserves the handoff synchronously before loading.
  const pending = { turnId: convStore.getStreamTurnId(convId), handoff: convStore.getStreamHandoffToken(convId), ...source };
  notReplayedYet.set(convId, pending);
  const forget = () => {
    if (notReplayedYet.get(convId) === pending) notReplayedYet.delete(convId);
  };
  turn.then((outcome) => {
    // A shutdown refusal releases the reservation itself. It still needs replay.
    if (outcome.shutdownRefused) pending.handoff = undefined;
    else forget();
  }, forget);
  return turn;
}

// If startup I/O fails, main opens the gate with the previous marker still
// on disk. A newly admitted prompt supersedes only that chat's old record.
// Successful boots never need synchronous marker I/O on this path.
let unconsumedRecovery = false;

/** An unreadable journal may belong to a later owner prompt. Cancel only
 * the named task and let the next readable boot check that distinction. */
export function cancelDeferredTaskReplays(cancelled: ReadonlyMap<string, string>): void {
  if (!unconsumedRecovery || !cancelled.size) return;
  const turns = readInterruptedTurns();
  let changed = false;
  for (const [taskId, id] of cancelled) {
    const task = turns.get(id)?.verifyTask;
    if (task?.id !== taskId || task.cancelled) continue;
    task.cancelled = true;
    changed = true;
  }
  if (changed) writeInterruptedTurns(turns);
}

export function journalLiveTurns(ids: string[]): void {
  if (unconsumedRecovery && ids.length && !getDaemonShutdownMode()) {
    try {
      const turns = readInterruptedTurns();
      const size = turns.size;
      for (const id of ids) turns.delete(id);
      if (size !== turns.size) writeInterruptedTurns(turns);
      unconsumedRecovery = turns.size > 0;
    } catch (err) {
      log("error", `restart-recovery: cannot retire obsolete restart records: ${err}`);
    }
  }
  writeLiveTurns(ids, convStore.getStreamTurnId);
}

/**
 * Check the intended turn before clearing a reservation, pausing a goal or
 * touching disk. A replay keeps its logical id, but runs with a new startedAt.
 * A legacy timestamp with no matching job must not stop a queued successor.
 */
export function acceptStreamStop(cmd: AbortCommand): boolean {
  const id = cmd.convId;
  const loading = notReplayedYet.get(id);
  const restarting = getDaemonShutdownMode() === "restart";
  // A replay refused by shutdown can already have released its reservation.
  const active = convStore.getStreamTurnId(id);
  const refused = restarting && !active && !loading?.handoff ? loading : undefined;
  const current = active ?? refused?.turnId;
  // A failed startup can release waiting Stops without having consumed the
  // marker. Consult it only for an idle, explicitly named turn or at shutdown.
  const checkMarker = restarting || (!current && cmd.expectedTurnId !== undefined);
  const turns = checkMarker && cmd.reason !== "daemon-restart" ? preparedTurns() : undefined;
  const prepared = turns?.get(id);
  // The controller may already have unwound. Only an explicit id can still
  // target a prepared turn. A timestamp does not survive a restart.
  const target = current ?? (cmd.expectedTurnId !== undefined ? prepared?.turnId : undefined);
  if (cmd.expectedTurnId !== undefined) {
    if (target !== cmd.expectedTurnId) return false;
  } else if (cmd.expectedStartedAt !== undefined
      && cmd.expectedStartedAt !== (convStore.getStreamingStartedAt(id) ?? convStore.getHandoffStartedAt(id) ?? refused?.firstPromptStartedAt)) {
    return false;
  }
  if (cmd.reason === "daemon-restart") return true;

  // A restart request may have selected shutdown mode before its snapshot.
  // Keep a negative record even then: the relay or journal may request replay.
  if (turns && target && !prepared?.stopped) {
    turns.set(id, { turnId: target, stopped: true });
    writeInterruptedTurns(turns);
    convStore.cancelRestartRecovery(id);
    notReplayedYet.delete(id);
    settlePendingSubagentNotifications(id, { ok: false, aborted: true, blocks: [] });
  }
  // Until the provider binds, clearing the reservation alone leaves an
  // adopted relay running. Close only the process captured for that replay.
  if (loading?.handoff && loading.handoff === convStore.getStreamHandoffToken(id)) {
    loading.adopted?.close("the user stopped this turn during restart");
  }
  return true;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Cancel every daemon-owned source of autonomous work on a later startup. */
export function clearRestartRecoveryForStop(): number {
  // A saved first prompt may have no orchestrator left to release it.
  for (const [id, pending] of notReplayedYet) {
    if (pending.firstPromptStartedAt === undefined) continue;
    if (pending.handoff === convStore.getStreamHandoffToken(id)) convStore.clearStreamHandoff(id);
    notReplayedYet.delete(id);
  }
  cancelRequestedRestartForStop();
  clearInterruptedStreamIds();
  clearLiveTurns();
  clearActiveGoalRestartMarker();
  return clearPendingSubagentNotifications();
}

/**
 * Preserve active stream progress before this daemon exits because of a
 * catchable shutdown signal.
 *
 * This is the in-process sibling of the `prepare-restart` control command: it
 * records running conversations in the restart-recovery file, aborts their
 * active jobs with the daemon-restart reason so orchestrators persist
 * salvageable partial turns, and waits briefly for those orchestrators to run
 * their normal cleanup path. If a stream refuses to stop before the deadline,
 * the recovery file is still enough for the next daemon to replay from the
 * persisted history.
 */
export async function prepareCatchableShutdownForReplay(timeoutMs = PREPARE_RESTART_MAX_SETTLE_MS): Promise<PrepareShutdownReplayResult> {
  // Several preparations can overlap. Only add newly observed turns to
  // the current marker, never rewrite a stale snapshot after a Stop or another
  // preparation updated the file while we were awaiting provider cleanup.
  const observed = new Map<string, string | undefined>();
  const record = (ids: string[]): void => {
    let turns: InterruptedTurns | undefined;
    for (const id of ids) {
      const turnId = convStore.getStreamTurnId(id) ?? notReplayedYet.get(id)?.turnId;
      if (observed.has(id) && observed.get(id) === turnId) continue;
      observed.set(id, turnId);
      turns ??= preparedTurns();
      const prior = turns.get(id);
      if (!prior || (turnId && prior.turnId !== turnId)) turns.set(id, { turnId });
    }
    if (turns) writeInterruptedTurns(turns);
  };

  const abortRunning = (ids: string[]): void => {
    for (const id of ids) {
      const ac = convStore.getActiveJob(id);
      if (!ac || ac.signal.aborted) continue;
      ac.abort("daemon-restart");
    }
  };

  // A replay still being loaded has nothing to save, and is refused once it is: not waited for.
  const running = () => convStore.listRunningConversationIds().filter(id => convStore.getActiveJob(id) || !notReplayedYet.has(id));
  const loading: string[] = [];
  for (const [id, pending] of notReplayedYet) {
    // An active job alone decides recoverability, including during user Stop.
    if (!convStore.hasConversation(id) || convStore.getActiveJob(id)) continue;
    if (pending.handoff && pending.handoff !== convStore.getStreamHandoffToken(id)) {
      // Stop cancelled this admission. Shutdown need not wait for the load
      // to return, so close its durable task before the next boot can send it.
      notReplayedYet.delete(id);
      if (pending.notificationId && listPendingSubagentNotifications({ childConvId: id, state: "running" })
        .some(record => record.id === pending.notificationId)) {
        settlePendingSubagentNotifications(id, { ok: false, aborted: true, blocks: [] });
      }
      continue;
    }
    loading.push(id);
  }
  let stillStreaming = running();
  record([...convStore.listRestartRecoverableConversationIds(), ...loading]);
  abortRunning(stillStreaming);

  const deadline = Date.now() + timeoutMs;
  while (stillStreaming.length > 0 && Date.now() < deadline) {
    const delayMs = Math.min(SHUTDOWN_SETTLE_POLL_MS, Math.max(0, deadline - Date.now()));
    if (delayMs > 0) await sleep(delayMs);
    stillStreaming = running();
    record(convStore.listRestartRecoverableConversationIds());
    abortRunning(stillStreaming);
  }

  return {
    convIds: replayIds(preparedTurns()),
    stillStreaming,
  };
}

/**
 * Stop the daemon without scheduling any autonomous work for its next start.
 * Active turns are still aborted through the normal orchestrator cleanup path
 * so salvageable transcript state is flushed, but restart markers, queues,
 * goals-after-stream requests, and durable subagent deliveries are cancelled.
 */
export async function prepareCatchableShutdownWithoutReplay(timeoutMs = 5_000): Promise<PrepareShutdownReplayResult> {
  clearRestartRecoveryForStop();

  const interrupted = new Set<string>();
  const stopRunning = (ids: string[]): void => {
    for (const id of ids) {
      interrupted.add(id);
      // Queued user intent is durable and survives both stop and restart. Only
      // autonomous continuation requests are intentionally discarded here.
      convStore.clearGoalContinuationAfterStream(id);
      const ac = convStore.getActiveJob(id);
      if (ac && !ac.signal.aborted) ac.abort("daemon-stop");
    }
  };

  let stillStreaming = convStore.listRunningConversationIds();
  stopRunning(stillStreaming);
  const deadline = Date.now() + timeoutMs;
  while (stillStreaming.length > 0 && Date.now() < deadline) {
    const delayMs = Math.min(SHUTDOWN_SETTLE_POLL_MS, Math.max(0, deadline - Date.now()));
    if (delayMs > 0) await sleep(delayMs);
    stillStreaming = convStore.listRunningConversationIds();
    stopRunning(stillStreaming);
  }

  // A stop always wins over stale/partially prepared restart state.
  clearRestartRecoveryForStop();
  return { convIds: [...interrupted], stillStreaming };
}

function buildRecoveryCallbacks(server: DaemonServer, convId: string) {
  const broadcastUsage = (provider: import("./messages").ProviderId, usage: import("./messages").UsageData | null) => {
    broadcastUsageUpdate(server, provider, usage);
  };
  const broadcastTokenStats = () => {
    server.broadcastLegacyTokenStats(getTokenStatsSnapshot);
  };

  return {
    onHeaders: (headers: Headers) => {
      const provider = convStore.getIndexedSummary(convId)?.provider ?? getDefaultProvider().id;
      handleUsageHeaders(provider, headers, (usage) => broadcastUsage(provider, usage));
    },
    onComplete: () => {
      // The replay promise also awaits queued successors. During their
      // preflight there is no active job, but this replay already finished.
      notReplayedYet.delete(convId);
      const provider = convStore.getIndexedSummary(convId)?.provider ?? getDefaultProvider().id;
      refreshUsage(provider, (usage) => broadcastUsage(provider, usage));
      broadcastTokenStats();
    },
    exocortex: getExocortexToolRuntime(server),
  };
}

/** Only before accepting a prompt or invoking its provider. A concurrent
 * Stop or a newer journal entry takes precedence over this refused read. */
function deferInterruptedLoad(server: DaemonServer, convId: string, notification?: PendingSubagentNotification): void {
  unconsumedRecovery = true;
  try {
    const turns = readInterruptedTurns();
    if (!turns.has(convId)) {
      const verifyTask = notification && { id: notification.id, startedAt: notification.childStartedAt };
      turns.set(convId, { turnId: convStore.getStreamTurnId(convId), ...(verifyTask ? { verifyTask } : {}) });
      writeInterruptedTurns(turns);
    }
    log("warn", `restart-recovery: deferred interrupted turn for ${convId} after transient load refusals`);
  } catch (error) {
    // The child's independent running notice can still restore its prompt.
    // Do not convert a journal failure into a terminal reply to its parent.
    log("error", `restart-recovery: could not retain deferred replay of ${convId}: ${error}`);
    server.sendToSubscribers(convId, {
      type: "error", convId,
      message: "The turn could not resume and its restart record could not be saved. Check the conversation before replaying.",
    });
  }
}

/**
 * `alsoReplay`: conversations to replay even if no stream was recorded as interrupted.
 * `progress`: what readSubagentProgress found; what it lacks is read here.
 */
export function recoverInterruptedStreams(server: DaemonServer, alsoReplay: readonly string[] = [], progress: SubagentProgress = new Map()): string[] {
  unconsumedRecovery = true;
  let interrupted: InterruptedTurns;
  try {
    interrupted = readInterruptedTurns();
  } catch (err) {
    // Only discard malformed content. A temporary I/O failure must leave all
    // prepared turns and Stop records available for a subsequent recovery.
    if (!(err instanceof SyntaxError)) throw err;
    log("error", `restart-recovery: cannot read interrupted streams file: ${err.message}`);
    clearInterruptedStreamIds();
    // Durable subagent records below remain independently recoverable even if
    // the generic interrupted-stream marker was damaged.
    interrupted = new Map();
  }
  // A detached session can still be working despite a Stop after preparation.
  // Startup gates new prompts until this takeover has finished.
  let convIds = normalizeConvIds([...replayIds(interrupted), ...alsoReplay]).filter(id => {
    if (!interrupted.get(id)?.stopped) return true;
    getClaudeCodeSession(id)?.close("the user stopped this turn during restart");
    return false;
  });

  // Stop writes its marker synchronously, but an interrupted notification save
  // may still show the child as running. Retire it before consuming the marker
  // so a second boot cannot start the task again.
  let settledStop = false;
  for (const [id, turn] of interrupted) {
    if (turn.verifyTask?.cancelled && acknowledgeSubagentNotification(turn.verifyTask.id)) settledStop = true;
    if (!turn.stopped) continue;
    const { ready, removed } = settlePendingSubagentNotifications(id, { ok: false, aborted: true, blocks: [] });
    if (ready.length || removed.length) settledStop = true;
  }
  if (settledStop) flushDiskSync(pendingSubagentNotificationsPath(), { throwOnError: true });

  const persistedRunningNotifications = listPendingSubagentNotifications({ state: "running" });
  // A child suspended in a deferred Chrono sleep/wait is still working: its
  // suspended turn stamped turn-end metadata, but the sleep replays it later.
  const sleepingChildren = new Set(listDeferredChronoSleeps().map((sleep) => sleep.conversationId));
  const completedBeforeSettlement = new Map<string, SubagentNotificationOutcome>();
  const finishedTurns = new Set<string>();
  // Decide whether each task needs a replay or its original prompt before
  // consuming any markers. A failed read must not lose unrelated turns.
  const checked = new Map(progress);
  for (const record of persistedRunningNotifications) {
    if (!checked.has(record.id) && !sleepingChildren.has(record.childConvId)) {
      checked.set(record.id, taskProgressFromHistory(record));
    }
  }
  const unreadable = new Map<string, { id: string; startedAt: number }>();
  const markFinished = (id: string, reply: { newerPrompt: boolean; turnId?: string }) => {
    const recorded = interrupted.get(id)?.turnId;
    // Old rows lack a journal identity. A newer prompt still proves that a
    // distinct turn started. A manual replay can have only the new identity.
    if (!reply.newerPrompt && (!recorded || !reply.turnId || recorded === reply.turnId)) finishedTurns.add(id);
  };
  for (const [id, task] of checked) {
    if (task.completed) markFinished(task.completed.childConvId, task.completed);
    if (task.unreadable) unreadable.set(task.unreadable.childConvId, { id, startedAt: task.unreadable.startedAt });
  }
  // A previous startup may have paid the report before it could check
  // whether this journal entry belonged to the finished task or a later turn.
  for (const [id, { verifyTask, stopped }] of interrupted) {
    if (!verifyTask || stopped || (!verifyTask.cancelled && checked.has(verifyTask.id)) || !convStore.hasConversation(id)) continue;
    try {
      const reply = convStore.completedTaskReply(id, verifyTask.startedAt, verifyTask.id);
      if (reply) {
        markFinished(id, reply);
        if (verifyTask.cancelled && !finishedTurns.has(id)) convIds.push(id);
      }
    } catch (error) {
      log("error", `restart-recovery: still cannot verify interrupted task in ${id}: ${error}`);
      unreadable.set(id, verifyTask);
      if (verifyTask.cancelled) convIds.push(id); // Retain the unresolved check below.
    }
  }
  const runningNotifications = persistedRunningNotifications.filter((record) => {
    const known = checked.get(record.id);
    if (known && !known.unreadable && (known.questionNumber || record.previousParentConvId)) {
      recoverSubagentQuestion(record.id, known.questionNumber);
    }
    if (sleepingChildren.has(record.childConvId)) return true;
    const completedOutcome = known?.outcome;
    if (!completedOutcome) return true;
    completedBeforeSettlement.set(record.childConvId, completedOutcome);
    if (!known?.completed) finishedTurns.add(record.childConvId);
    log("info", `restart-recovery: recovered completed subagent outcome from durable history for ${record.childConvId}`);
    return false;
  });
  if (completedBeforeSettlement.size > 0) {
    // The answer is durable but its notice is not. Apply the same hold rule
    // as a live completion before any parent starts replaying or gets woken.
    const waiting = parentsAwaitingSubagentReports(completedBeforeSettlement);
    for (const [id, outcome] of completedBeforeSettlement) {
      const pendingWork = describeSubagentPendingWork(id);
      if (waiting.has(id) && !pendingWork.length) pendingWork.push("a pending notification");
      settlePendingSubagentNotifications(id, { ...outcome, pendingWork, awaitsWake: waiting.has(id) || subagentAwaitsWake(id) });
    }
  }
  // An adopted relay is independently showing a live turn, even if the
  // previous delegated turn ended and no journal entry survived for this one.
  convIds = convIds.filter(convId => !finishedTurns.has(convId) || alsoReplay.includes(convId));
  const deferred: InterruptedTurns = new Map();
  convIds = normalizeConvIds([...convIds, ...runningNotifications.map((record) => record.childConvId)])
    .filter((id) => {
      if (sleepingChildren.has(id)) return false;
      const verifyTask = unreadable.get(id);
      if (!verifyTask || alsoReplay.includes(id) || !convStore.hasConversation(id)) return true;
      const turn = interrupted.get(id);
      if (turn && !turn.stopped) deferred.set(id, { ...turn, verifyTask });
      // Without a journal entry the running notice itself survives for retry.
      return false;
    });
  for (const record of runningNotifications) {
    if (!record.trackAsSubagent) continue;
    const childTitle = convStore.subagentTaskTitle(record.childConvId)
      || subagentTaskLabel(record.task)
      || "Subagent task";
    if (setSubagentActive(record.parentConvId, record.childConvId, true, {
      title: childTitle,
      startedAt: record.childStartedAt,
    })) {
      broadcastConversationUpdated(server, record.parentConvId);
    }
  }

  // A held notice's child is idle but still working (its subagents, a wake or
  // queued input will wake it): it stays in its parent's Tasks. The handler's
  // sweep sends the notice if nothing is left to wake it.
  for (const record of listPendingSubagentNotifications({ state: "held" })) {
    if (!record.trackAsSubagent || !convStore.hasConversation(record.childConvId)) continue;
    if (setSubagentActive(record.parentConvId, record.childConvId, true, {
      title: convStore.subagentTaskTitle(record.childConvId) || subagentTaskLabel(record.task) || "Subagent task",
      startedAt: record.childStartedAt,
    })) broadcastConversationUpdated(server, record.parentConvId);
  }

  const scheduled: string[] = [];
  const replays: string[] = [];
  let committed = false;
  for (const convId of convIds) {
    if (!convStore.hasConversation(convId)) {
      log("warn", `restart-recovery: interrupted conversation ${convId} no longer exists; skipping`);
      const orphaned = runningNotifications.find((record) => record.childConvId === convId);
      if (orphaned) {
        settlePendingSubagentNotifications(convId, {
          ok: false,
          blocks: [],
          error: `Subagent conversation ${convId} no longer exists after restart.`,
        });
        if (orphaned.trackAsSubagent && setSubagentActive(orphaned.parentConvId, convId, false)) {
          broadcastConversationUpdated(server, orphaned.parentConvId);
        }
      }
      continue;
    }
    if (convStore.isStreaming(convId)) {
      // E.g. a queued message admitted into an adopted Claude Code process. A
      // pending subagent notification still completes when that turn ends: the
      // orchestrator hands every turn's outcome to the notification runtime.
      log("warn", `restart-recovery: interrupted conversation ${convId} is already streaming; skipping`);
      continue;
    }
    if (appWorkingDirectoryGone(convId)) {
      // An app conversation whose app has removed its working directory (a
      // finished job): no turn can run there, so nothing to replay, and its
      // adopted Claude Code process waits for nothing.
      getClaudeCodeSession(convId)?.close("its app working directory is gone");
      log("info", `restart-recovery: not replaying ${convId}: its app working directory is gone`);
      continue;
    }

    scheduled.push(convId);
    const replayTurnId = interrupted.get(convId)?.turnId;
    const adopted = alsoReplay.includes(convId) ? getClaudeCodeSession(convId) : undefined;
    const pendingNotification = runningNotifications.find((record) => record.childConvId === convId);
    const callbacks = {
      ...buildRecoveryCallbacks(server, convId),
      interruptedLoad: {
        queuedReplay: adopted?.hasQueuedReplay,
        current: () => convStore.hasConversation(convId) && runningSubagentNotificationId(convId) === pendingNotification?.id,
        defer: () => deferInterruptedLoad(server, convId, pendingNotification),
      },
    };
    if (pendingNotification) {
      const taskAlreadyStarted = checked.get(pendingNotification.id)?.started ?? alsoReplay.includes(convId);
      log("info", `restart-recovery: ${taskAlreadyStarted ? "replaying" : "restoring"} interrupted subagent ${convId} for parent ${pendingNotification.parentConvId}`);
      if (taskAlreadyStarted) replays.push(convId);
      const turn = taskAlreadyStarted
        ? orchestrateReplayConversation(
            server,
            null,
            undefined,
            convId,
            Date.now(),
            callbacks,
            { subagentMaxDepth: pendingNotification.subagentMaxDepth, resumesInterruptedRun: true, replayTurnId },
          )
        : orchestrateSendMessage(
            server,
            null,
            undefined,
            convId,
            pendingNotification.task,
            pendingNotification.childStartedAt,
            callbacks,
            undefined,
            {
              subagentMaxDepth: pendingNotification.subagentMaxDepth,
              replayTurnId,
              automation: {
                kind: "exo_send",
                sourceId: pendingNotification.parentConvId,
              },
            },
          );
      void trackReplay(convId, turn, { adopted, notificationId: pendingNotification.id }).then((outcome) => {
        // The running record may still be the only copy of the task prompt.
        // Settling it as failed would leave an empty conversation to replay.
        if (!committed || outcome.shutdownRefused || outcome.retryableAdmission || !canFinishSubagentAdmission(convId, pendingNotification.id)) return;
        getSubagentNotificationRuntime(server)?.complete(convId, outcome);
        if (outcome.ok) {
          log("info", `restart-recovery: subagent replay completed for ${convId}`);
        } else {
          log("warn", `restart-recovery: subagent replay did not complete for ${convId}: ${outcome.error ?? "unknown error"}`);
        }
      }).catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        log("error", `restart-recovery: subagent replay failed for ${convId}: ${message}`);
        if (!committed || !canFinishSubagentAdmission(convId, pendingNotification.id)) return;
        getSubagentNotificationRuntime(server)?.complete(convId, {
          ok: false,
          blocks: [],
          error: `✗ ${message}`,
        });
      });
      continue;
    }
    // Always restore the interrupted turn itself first, including when the
    // conversation has an active goal. A successful replay will schedule the
    // ordinary post-turn continuation from the orchestrator finalizer.
    // Starting with a fresh goal continuation here would instead skip the interrupted
    // worker turn entirely.
    log("info", `restart-recovery: replaying interrupted conversation ${convId}`);
    replays.push(convId);
    void trackReplay(convId, orchestrateReplayConversation(
      server,
      null,
      undefined,
      convId,
      Date.now(),
      callbacks,
      { resumesInterruptedRun: true, replayTurnId },
    ), { adopted }).then((outcome) => {
      if (outcome.ok) {
        log("info", `restart-recovery: replay completed for ${convId}`);
      } else {
        log("warn", `restart-recovery: replay did not complete for ${convId}: ${outcome.error ?? "unknown error"}`);
      }
    }).catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      log("error", `restart-recovery: replay failed for ${convId}: ${message}`);
    });
  }

  // Keep the old marker through the whole scheduling loop and the live
  // journal rename. A crash with both files present is safe: boot merges
  // them by conversation. Don't let journalLiveTurns retire it early.
  unconsumedRecovery = false;
  try {
    journalReplayHandoffs(replays);
    if (replays.length) flushDiskSync(liveTurnsPath(), { throwOnError: true });
    writeInterruptedTurns(deferred);
    committed = true;
    unconsumedRecovery = deferred.size > 0;
  } catch (error) {
    // No async admission has started a provider yet. Leave the old marker
    // and running child records intact for the next readable boot.
    for (const id of scheduled) {
      const pending = notReplayedYet.get(id);
      if (pending?.handoff && pending.handoff === convStore.getStreamHandoffToken(id)) convStore.clearStreamHandoff(id);
      notReplayedYet.delete(id);
    }
    unconsumedRecovery = true;
    throw error;
  }
  if (scheduled.length > 0) {
    log("info", `restart-recovery: scheduled ${scheduled.length} interrupted conversation replay(s): ${scheduled.join(", ")}`);
  }

  return scheduled;
}

/** Queue/send every completed child notification after interrupted parents start replaying. */
export function deliverPendingSubagentNotifications(server: DaemonServer): number {
  const ready = listPendingSubagentNotifications({ state: "ready" });
  getSubagentNotificationRuntime(server)?.deliverReady();
  return ready.length;
}

export function recoverActiveGoals(server: DaemonServer, excludeConvIds: Iterable<string> = []): string[] {
  if (!consumeActiveGoalRestartMarker()) return [];

  const excluded = new Set(excludeConvIds);
  // An automatic continuation would supersede the unresolved turn.
  if (unconsumedRecovery) for (const id of readInterruptedTurns().keys()) excluded.add(id);
  const scheduled: string[] = [];

  for (const summary of convStore.listAllSummaries()) {
    const convId = summary.id;
    if (excluded.has(convId)) continue;
    // The summary index already carries goal state. Do not parse every canonical
    // transcript on boot just to reject virtually all of them.
    if (summary.goal?.status !== "active") continue;
    if (convStore.getIndexedSummary(convId)?.goal?.status !== "active") continue;
    if (convStore.isStreaming(convId)) continue;
    if (convStore.getQueuedMessages(convId, { forDispatch: true }).length > 0) continue;

    scheduled.push(convId);
    log("info", `restart-recovery: resuming active goal ${convId}`);
    void orchestrateGoalCycle(server, convId, buildRecoveryCallbacks(server, convId)).then((outcome) => {
      if (outcome.ok) {
        log("info", `restart-recovery: resumed goal completed for ${convId}`);
      } else {
        log("warn", `restart-recovery: resumed goal did not complete for ${convId}: ${outcome.error ?? "unknown error"}`);
      }
    }).catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      log("error", `restart-recovery: resumed goal failed for ${convId}: ${message}`);
    });
  }

  if (scheduled.length > 0) {
    log("info", `restart-recovery: scheduled ${scheduled.length} active goal continuation(s): ${scheduled.join(", ")}`);
  }

  return scheduled;
}
