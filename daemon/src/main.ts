/**
 * exocortexd — the Exocortex daemon.
 *
 * A persistent background process that owns all AI state and exposes
 * a Unix socket for clients (TUI, future GUIs, scripts) to connect to.
 *
 * Usage:
 *   bun run src/main.ts          Start the daemon
 *   bun run src/main.ts login [provider] [browser|code|key]    Authenticate a provider (openai key: API key on stdin)
 *   bun run src/main.ts prepare-restart     Save/interrupt streams before service restart
 *   bun run src/main.ts run-requested-restart <token>   Executor for an exo-requested restart
 */

import { dropAllocatorSettings, loadEnvFile } from "./env";
loadEnvFile();
dropAllocatorSettings();
// Every child (bash, Claude Code, tool daemons) reaches this instance's
// socket, e.g. for tools that ask the daemon to make provider calls.
process.env.EXOCORTEX_SOCKET = socketPath();

import { mkdirSync, writeFileSync, readFileSync, unlinkSync, existsSync } from "fs";
import { connect as netConnect } from "net";
import { agentWorkingDirectory, inlineSaves } from "@exocortex/shared/config";
import { localMacroEnvironment } from "@exocortex/shared/macro-environment";
import { diskSettled } from "./disk-queue";
import { log } from "./log";
import { askStoreOffThread, stopConversationLoader } from "./conversation-loader";
import { getAuthByProvider, getAuthInfoByProvider, hasConfiguredCredentials } from "./auth";
import { DaemonServer } from "./server";
import { createHandler } from "./handler";
import { experimentalFeatures } from "./experimental";
import { conversationDefaultsSnapshot } from "./conversation-defaults";
import { handleLogin } from "./cli";
import { readSubagentProgress, type SubagentProgress } from "./subagent-notifications";
import * as convStore from "./conversations";
import { discardLeftOverCopies, hasMessageMetadata, isSqliteConversationStore, readChatListAhead, prepareConversationStoreSchema, startBackgroundCheckpoints, startConversationWriter, startDisplaySplitting, stopConversationPersistence } from "./persistence";
import { OWNER_CHAT_SINCE, runOwnerReplyRestampOnce } from "./owner-reply-restamp";
import { ownerChatShape } from "./owner-chat";
import { stopStoredReads } from "./stored-reads";
import { startPageReader, stopPageReader } from "./page-reads";
import { getRunningConversationIds, prepareRestartForReplay, prepareStopWithoutReplay } from "./control";
import { clearRestartRecoveryForStop, deliverPendingSubagentNotifications, prepareCatchableShutdownForReplay, prepareCatchableShutdownWithoutReplay, journalLiveTurns, recoverActiveGoals, recoverInterruptedStreams } from "./restart-recovery";
import { scheduleActiveGoalTimeLimits } from "./goal-time-limit";
import { finishRequestedRestartBoot, prepareRequestedRestartBoot, runRequestedRestart } from "./requested-restart";
import { waitForBootNetwork } from "./boot-network";
import { startChronoService, stopChronoService, listChronoSchedules, resumeDeferredChronoWaits } from "./chrono-service";
import { startWatchdog, stopWatchdog } from "./watchdog";
import { keepFilesInMemory } from "@exocortex/shared/kept-files";
import { startCommandWorker, stopCommandWorker } from "./commands";
import { job, mark, startFreezeMonitor, stopFreezeMonitor } from "./freeze-monitor";
import { stopCreditSync } from "./providers/anthropic/credit-sync";
import { startApiCreditSync } from "./providers/anthropic/api-credits";
import { onDaemonUpdateStatusChange, startDaemonUpdateStatus, stopDaemonUpdateStatus } from "./update-status";
import { connectivity } from "./connectivity";
import { initExternalTools, stopExternalToolsAsync, getExternalToolCount, getSupervisedDaemonCount, getExternalToolStyles } from "./external-tools";
import { recoverPendingTitles } from "./titlegen";
import { isEphemeralConversation, loadAppRegistry } from "./app-registry";
import { handOffAppConversations, startAppAndQueueRecovery } from "./app-api";
import { beginDaemonShutdown, DAEMON_RESTART_EXIT_CODE, getDaemonShutdownMode, resolveDaemonShutdownMode } from "./daemon-lifecycle";
import { clearLiveTurns, clearStopRequest, hasFreshStopRequest, takeLiveTurnsLeftByUncleanExit } from "./restart-markers";
import { setRestartRecoverableJobsListener } from "./streaming";
import { getToolDisplayInfo } from "./tools/registry";
import { getProviders, refreshProviders, watchProviderConnectivity } from "./providers/registry";
import { socketPath, pidPath, runtimeDir, worktreeName, isWindows, isPrimaryInstance, externalToolsDir, repoRoot } from "@exocortex/shared/paths";
import { warmToolManifestCache } from "./helper-tool-manifest";
import { join } from "path";
import { getActiveBackgroundTaskCount, stopAllBackgroundTasks, waitForBackgroundTasksToStop } from "./conversation-activity";
import { pruneExternalNotificationSubscriptions } from "./external-notifications";
import { startExternalNotificationSoftWakeService, stopExternalNotificationSoftWakeService } from "./external-notification-soft-wakes";
import { startDisplayIndexBackfill } from "./display-index-backfill";
import { broadcastConversationUpdated } from "./conversation-events";
import { BackgroundTaskRecovery } from "./background-task-recovery";
import { adoptClaudeCodeProcesses } from "./providers/anthropic/api";
import { loadClaudeSdks } from "./providers/anthropic/sdk";
import { ensureClaudeRetentionSettings, scheduleClaudeSessionPrune } from "./providers/anthropic/session-prune-schedule";
import { detachAllClaudeCodeSessions, stopAllClaudeCodeSessions } from "./providers/anthropic/session";
import { flushAssignments } from "./providers/anthropic/account-pool";
import { exitAfterIpcProxy, runIpcProxy } from "./ipc-proxy";
import { migrateGlobalInstructions } from "./system";

// ── Startup profiling ────────────────────────────────────────────────

const STARTUP_PROFILE = process.env.EXOCORTEX_PROFILE_STARTUP === "1" || process.argv.includes("--profile-startup");

function profileMark(event: string, details: object = {}): void {
  if (!STARTUP_PROFILE) return;
  const now = performance.now();
  console.error(`[startup-profile] ${JSON.stringify({ process: "daemon", event, elapsedMs: Math.round(now * 1000) / 1000, epochMs: Math.round((performance.timeOrigin + now) * 1000) / 1000, ...details })}`);
}

// ── Working directory / paths ───────────────────────────────────────

function useDefaultWorkingDirectory(): void {
  const cwd = agentWorkingDirectory();
  mkdirSync(cwd, { recursive: true });
  process.chdir(cwd);
}

useDefaultWorkingDirectory();

mkdirSync(runtimeDir(), { recursive: true });

const SOCKET_PATH = socketPath();
const PID_PATH = pidPath();

profileMark("module_ready");

// ── Singleton guard ─────────────────────────────────────────────────

function probeSocket(): Promise<boolean> {
  // Named pipes on Windows don't exist as files — skip the filesystem check
  if (!isWindows && !existsSync(SOCKET_PATH)) return Promise.resolve(false);
  return new Promise((resolve) => {
    const client = netConnect(SOCKET_PATH);
    const timer = setTimeout(() => { client.destroy(); resolve(false); }, 1000);
    client.on("connect", () => { clearTimeout(timer); client.end(); resolve(true); });
    client.on("error", () => { clearTimeout(timer); resolve(false); });
  });
}

async function isAlreadyRunning(): Promise<boolean> {
  if (existsSync(PID_PATH)) {
    try {
      const pid = parseInt(readFileSync(PID_PATH, "utf-8").trim(), 10);
      if (!isNaN(pid) && pid !== process.pid) {
        try { process.kill(pid, 0); if (await probeSocket()) return true; } catch { /* process gone — stale PID */ }
      }
    } catch { /* corrupt PID file — treat as stale */ }
    try { unlinkSync(PID_PATH); } catch { /* already gone */ }
  }
  if (await probeSocket()) return true;
  // Named pipes on Windows don't leave stale files — no cleanup needed
  if (!isWindows && existsSync(SOCKET_PATH)) {
    try { unlinkSync(SOCKET_PATH); } catch { /* already gone */ }
  }
  return false;
}

// ── Daemon startup ──────────────────────────────────────────────────

async function startDaemon(): Promise<void> {
  profileMark("startDaemon_begin");
  log("info", "exocortexd: starting");

  if (await isAlreadyRunning()) {
    console.error("  ✗ exocortexd is already running");
    process.exit(1);
  }
  profileMark("singleton_checked");

  // Write PID file
  writeFileSync(PID_PATH, String(process.pid));
  profileMark("pid_written");
  // A stop request is only for the daemon it stopped. Turns still journaled
  // were cut off by an exit that never reached shutdown (SIGKILL, OOM, power
  // loss); they replay with the rest below. Journal this daemon's from here on.
  clearStopRequest();
  const turnsLeftByUncleanExit = takeLiveTurnsLeftByUncleanExit();
  if (turnsLeftByUncleanExit.length > 0) {
    log("warn", `exocortexd: the previous daemon exited without shutting down; replaying ${turnsLeftByUncleanExit.length} turn(s) it left running: ${turnsLeftByUncleanExit.join(", ")}`);
  }
  // Ephemeral app conversations end with the daemon: never journaled for replay.
  setRestartRecoverableJobsListener(convIds => journalLiveTurns(convIds.filter(convId => !isEphemeralConversation(convId))));

  try {
    const migration = migrateGlobalInstructions();
    if (migration.backup) {
      log("info", `exocortexd: removed ${migration.removed.length} section(s) now in config/system.base.md from config/system.md (${migration.removed.join(", ")}); original kept at ${migration.backup}`);
    }
    if (migration.edited.length) {
      log("info", `exocortexd: config/system.md keeps its own edited copy of base section(s): ${migration.edited.join(", ")}`);
    }
  } catch (error) {
    log("warn", `exocortexd: could not deduplicate config/system.md against config/system.base.md: ${error instanceof Error ? error.message : String(error)}`);
  }

  // Create server — handler is set up with a forward reference
  // since the handler needs the server instance for sending events.
  let commandHandler: import("./handler").DaemonCommandHandler | null = null;
  let backgroundTaskRecovery: BackgroundTaskRecovery | null = null;
  const server = new DaemonServer(
    SOCKET_PATH,
    (client, cmd) => commandHandler?.(client, cmd),
  );
  profileMark("server_constructed");
  const stopProviderRecovery = watchProviderConnectivity(connectivity, broadcastToolsAvailable);

  const formatFatal = (err: unknown): string => err instanceof Error ? (err.stack ?? err.message) : String(err);

  // Graceful shutdown
  let shutdownPromise: Promise<never> | null = null;
  const shutdown = (exitCode = 0, reason = "shutdown"): Promise<never> => {
    if (shutdownPromise) return shutdownPromise;

    shutdownPromise = (async () => {
      // Nobody chose a mode (no `exocortexd stop`, restart or prepare): a signal
      // from systemd stopping the unit, a reboot, a stray kill, or a crash.
      const inferred = getDaemonShutdownMode() === null;
      const requestedMode = resolveDaemonShutdownMode(hasFreshStopRequest());
      const shutdownMode = beginDaemonShutdown(requestedMode);
      // launchd only relaunches a failed exit (KeepAlive SuccessfulExit=false),
      // and `exocortexd stop` there is a plain SIGTERM; a stray kill must come
      // back like it does under systemd's Restart=always.
      const finalExitCode = exitCode === 0 && inferred && shutdownMode === "restart" && process.platform === "darwin"
        ? DAEMON_RESTART_EXIT_CODE
        : exitCode;
      log("info", `exocortexd: shutting down (${reason}, mode=${shutdownMode})`);
      profileMark("shutdown_begin", { reason, mode: shutdownMode });
      // Give connected clients the graceful shutdown reason while the socket is
      // still writable. In particular, this keeps a planned restart from also
      // looking like an unrelated transport failure in the TUI.
      server.broadcast({ type: "daemon_shutdown", mode: shutdownMode });
      stopWatchdog();
      stopFreezeMonitor();
      stopDaemonUpdateStatus();
      stopProviderRecovery();
      stopCreditSync();
      connectivity.stop();
      stopExternalNotificationSoftWakeService();
      stopChronoService();
      // Supervised tool daemons take the longest to exit and depend on none of
      // the conversation work below, so signal them first and await them later.
      const externalToolsStopped = isWindows ? Promise.resolve() : stopExternalToolsAsync();
      await commandHandler?.stop();

      if (shutdownMode === "restart") {
        const replayPrep = await prepareCatchableShutdownForReplay();
        if (replayPrep.convIds.length > 0) {
          log("info", `exocortexd: scheduled ${replayPrep.convIds.length} interrupted conversation(s) for replay on next start: ${replayPrep.convIds.join(", ")}`);
        }
        if (replayPrep.stillStreaming.length > 0) {
          log("warn", `exocortexd: ${replayPrep.stillStreaming.length} conversation(s) still streaming after graceful interrupt timeout: ${replayPrep.stillStreaming.join(", ")}; next start will replay from saved history`);
        }
      } else {
        const stopPrep = await prepareCatchableShutdownWithoutReplay();
        if (stopPrep.convIds.length > 0) {
          log("info", `exocortexd: stopped ${stopPrep.convIds.length} active conversation(s) without scheduling replay: ${stopPrep.convIds.join(", ")}`);
        }
        if (stopPrep.stillStreaming.length > 0) {
          log("warn", `exocortexd: ${stopPrep.stillStreaming.length} conversation(s) still shutting down after stop timeout: ${stopPrep.stillStreaming.join(", ")}`);
        }
      }

      profileMark("shutdown_streams_settled");
      // The next daemon takes over app sessions and ephemeral conversations, now that their turns settled.
      if (shutdownMode === "restart") handOffAppConversations();
      // A clean exit: nothing for the next start to find in the live-turns journal.
      setRestartRecoverableJobsListener(null);
      clearLiveTurns();

      // Claude Code processes (and their background tasks) run under relays
      // that outlive a restart: the next daemon adopts them. A stop ends them.
      if (shutdownMode === "restart") detachAllClaudeCodeSessions("daemon restart");
      else await stopAllClaudeCodeSessions(`daemon ${shutdownMode}`);
      flushAssignments();
      commandHandler?.providerProxies.stop();

      if (shutdownMode === "stop") {
        const stoppedBackgroundTasks = stopAllBackgroundTasks();
        if (stoppedBackgroundTasks > 0) {
          const remaining = await waitForBackgroundTasksToStop();
          log(
            remaining > 0 ? "warn" : "info",
            `exocortexd: requested stop for ${stoppedBackgroundTasks} managed background task(s)${remaining > 0 ? `; ${remaining} still closing` : ""}`,
          );
        }
      } else {
        const preservedBackgroundTasks = getActiveBackgroundTaskCount();
        if (preservedBackgroundTasks > 0) {
          log("info", `exocortexd: preserving ${preservedBackgroundTasks} managed background task(s) for replacement daemon adoption`);
        }
      }
      backgroundTaskRecovery?.stop();

      await externalToolsStopped;
      profileMark("shutdown_external_tools_stopped");
      convStore.flushAll();
      stopConversationLoader();
      stopStoredReads();
      stopPageReader();
      stopCommandWorker();
      await stopConversationPersistence(convStore.flushAll);
      profileMark("shutdown_persistence_closed");
      await server.stop();
      clearStopRequest();
      await diskSettled();
      try { unlinkSync(PID_PATH); } catch { /* best-effort cleanup */ }
      profileMark("shutdown_exit", { exitCode: finalExitCode });
      process.exit(finalExitCode);
    })().catch((err) => {
      log("error", `exocortexd: shutdown failed: ${formatFatal(err)}`);
      try { unlinkSync(PID_PATH); } catch { /* best-effort cleanup */ }
      process.exit(exitCode || 1);
    }) as Promise<never>;

    return shutdownPromise;
  };

  startCommandWorker();
  await prepareConversationStoreSchema();
  // Not waited for: the list is loaded from the table's start, this reads from its end.
  void readChatListAhead();
  if (!inlineSaves()) await startConversationWriter(convStore.saveEvents);
  profileMark("conversation_schema_ready");
  commandHandler = createHandler(server, {
    requestRestart: () => { void shutdown(DAEMON_RESTART_EXIT_CODE, "client restart request"); },
    holdQueueDeliveryUntilReady: true,
  });

  process.on("SIGINT", () => { void shutdown(0, "SIGINT"); });
  process.on("SIGTERM", () => { void shutdown(0, "SIGTERM"); });
  if (!isWindows) {
    process.on("SIGHUP", () => { void shutdown(0, "SIGHUP"); });
    process.on("SIGQUIT", () => { void shutdown(0, "SIGQUIT"); });
    process.on("SIGUSR1", () => { void shutdown(0, "SIGUSR1"); });
    process.on("SIGUSR2", () => { void shutdown(0, "SIGUSR2"); });
  }
  process.on("uncaughtException", (err) => {
    log("error", `exocortexd: uncaught exception: ${formatFatal(err)}`);
    console.error(`\n  ✗ Uncaught exception: ${err instanceof Error ? err.message : String(err)}\n`);
    void shutdown(1, "uncaughtException");
  });
  process.on("unhandledRejection", (reason) => {
    log("error", `exocortexd: unhandled rejection: ${formatFatal(reason)}`);
    console.error(`\n  ✗ Unhandled rejection: ${reason instanceof Error ? reason.message : String(reason)}\n`);
    void shutdown(1, "unhandledRejection");
  });

  // Windows doesn't deliver SIGTERM — ensure cleanup runs on exit regardless
  process.on("exit", () => {
    try { unlinkSync(PID_PATH); } catch { /* best-effort */ }
  });

  startFreezeMonitor();
  keepFilesInMemory();
  await server.start();
  profileMark("clients_can_connect", { socket: SOCKET_PATH });
  // /proxy: restore saved provider proxies and start connecting their links.
  try {
    commandHandler.providerProxies.start();
  } catch (err) {
    log("error", `exocortexd: starting /proxy failed: ${formatFatal(err)}`);
  }

  // Load persisted conversations; app conversations' records first, so hidden ones stay hidden.
  loadAppRegistry();
  const conversationLoadStats = job("start: load chat list", () => convStore.loadFromDisk());
  // Once, before any turn resumes: replies a steered-in automated input took over.
  try {
    runOwnerReplyRestampOnce({
      candidates: () => convStore.listAllSummaries()
        .filter(summary => summary.updatedAt >= OWNER_CHAT_SINCE && !summary.parentConversationId && ownerChatShape(summary.id))
        .filter(summary => hasMessageMetadata(summary.id, { ownerReply: true }, { role: "assistant" }))
        .map(summary => summary.id),
      load: id => convStore.get(id),
      save: id => { convStore.markDirty(id, "messages"); convStore.flush(id); },
    });
  } catch (err) {
    log("error", `exocortexd: owner-reply restamp failed: ${formatFatal(err)}`);
  }
  convStore.requireAsyncConversationLoading();
  startBackgroundCheckpoints();
  if (isSqliteConversationStore()) startPageReader();
  if (isSqliteConversationStore()) setTimeout(async () => {
    const unsplit = await askStoreOffThread("unsplitConversations", []).catch(() => []);
    if (unsplit.length > 0 && !getDaemonShutdownMode()) startDisplaySplitting();
    await askStoreOffThread("unfinishedCopies", []).then(discardLeftOverCopies)
      .catch(err => { log("warn", `exocortexd: unfinished copies were not removed: ${formatFatal(err)}`); });
  }, 10_000).unref?.();
  void commandHandler.startScratchpads();
  profileMark("conversations_loaded", conversationLoadStats);
  const { apps, queuedMessageCount, queueChecked } = startAppAndQueueRecovery();
  profileMark("message_queue_loaded", { queuedMessageCount });
  await apps.catch((err) => {
    log("error", `exocortexd: recovering app conversations failed: ${formatFatal(err)}`);
  });
  backgroundTaskRecovery = new BackgroundTaskRecovery({
    onConversationChanged: (convId) => { broadcastConversationUpdated(server, convId); },
    onComplete: (convId, completion) => commandHandler!.backgroundTaskComplete(convId, completion),
  });
  const adoptedBackgroundTaskCount = job("start: background tasks", () => backgroundTaskRecovery!.start());
  profileMark("background_tasks_recovered", { adoptedCount: adoptedBackgroundTaskCount });
  // Development/source installs can migrate legacy histories off the event loop.
  // Compiled Windows builds may not ship the worker's TypeScript entrypoint;
  // their projections are created lazily on first open/save instead.
  if (!isWindows) startDisplayIndexBackfill();
  const prunedExternalNotificationSubscriptions = pruneExternalNotificationSubscriptions(
    new Set(convStore.listAllSummaries().map(conversation => conversation.id)),
  );
  if (prunedExternalNotificationSubscriptions > 0) {
    log("info", `external notifications: pruned ${prunedExternalNotificationSubscriptions} stale subscription(s)`);
  }
  const pendingExternalSoftWakeCount = startExternalNotificationSoftWakeService();
  profileMark("external_notification_soft_wakes_started", { pendingCount: pendingExternalSoftWakeCount });
  const chronoScheduleCount = await startChronoService({
    deferWaitSubscriptions: true,
    waitForBootNetwork: process.platform === "linux" && isPrimaryInstance() ? waitForBootNetwork : undefined,
  });
  profileMark("chrono_started", { scheduleCount: chronoScheduleCount });
  mark("start: chrono ready");
  recoverPendingTitles(server);
  profileMark("pending_titles_recovered");

  function broadcastToolsAvailable() {
    const externalStyles = isWindows ? [] : getExternalToolStyles();
    server.broadcast({
      type: "tools_available",
      macroEnvironment: localMacroEnvironment(),
      conversationDefaults: conversationDefaultsSnapshot(),
      experimental: experimentalFeatures(),
      providers: getProviders(),
      tools: getToolDisplayInfo(),
      authByProvider: getAuthByProvider(),
      authInfoByProvider: getAuthInfoByProvider(),
      ...(externalStyles.length > 0 ? { externalToolStyles: externalStyles } : {}),
      ...(commandHandler ? { providerProxies: commandHandler.providerProxies.list() } : {}),
    });
  }

  // Initialize external tools (scan + watch for changes)
  if (!isWindows) {
    job("start: external tools", () => initExternalTools(() => {
      // Broadcast updated tool styles to all connected clients
      broadcastToolsAvailable();
    }));
    // Claude Code reports Bash calls synchronously; let it style known tools from the first call.
    void warmToolManifestCache([externalToolsDir(), join(repoRoot(), "helper-tools")]).catch((err) => {
      log("warn", `exocortexd: tool manifest warm-up failed: ${err instanceof Error ? err.message : err}`);
    });
  }
  profileMark("external_tools_initialized", { externalToolCount: isWindows ? 0 : getExternalToolCount(), supervisedDaemonCount: isWindows ? 0 : getSupervisedDaemonCount() });

  void refreshProviders(true).then((changed) => {
    if (!changed) return;
    broadcastToolsAvailable();
  }).catch((err) => {
    log("warn", `exocortexd: initial provider refresh failed: ${err instanceof Error ? err.message : err}`);
  });

  // Start stale stream watchdog. Durable scheduling is owned by Chrono.
  mark("start: watchers");
  startWatchdog();
  // Keep the update status ready for connecting clients and push its changes.
  onDaemonUpdateStatusChange(status => server.broadcastUpdateStatus(status));
  startDaemonUpdateStatus();
  // Read the real API-credit balances from the Claude Console about hourly.
  startApiCreditSync();

  // Check auth status
  const authSummary = getProviders()
    .map((provider) => `${provider.id}=${hasConfiguredCredentials(provider.id) ? "✓" : "✗"}`)
    .join(" ");
  profileMark("auth_checked", { authSummary });

  const wt = worktreeName();
  const chronoSchedules = listChronoSchedules();
  const extToolCount = isWindows ? 0 : getExternalToolCount();
  const supervisedCount = isWindows ? 0 : getSupervisedDaemonCount();
  console.log(`\n  exocortexd running (pid ${process.pid})${wt ? ` [worktree: ${wt}]` : ""}`);
  console.log(`  socket: ${SOCKET_PATH}`);
  console.log(`  auth:   ${authSummary || "none configured"}`);
  console.log(`  chrono: ${chronoSchedules.length} durable schedule(s)`);
  console.log(`  tools:  ${extToolCount} external tool(s)${supervisedCount > 0 ? `, ${supervisedCount} supervised daemon(s)` : ""}`);
  console.log(`\n  Waiting for connections...\n`);

  log("info", `exocortexd: ready on ${SOCKET_PATH} (auth=${authSummary}, chrono=${chronoSchedules.length})`);
  profileMark("ready", { chronoSchedules: chronoSchedules.length, externalToolCount: extToolCount, supervisedDaemonCount: supervisedCount });

  // Before recovery, so goals whose time ran out while the daemon was down do not resume.
  scheduleActiveGoalTimeLimits(server);
  // Reads an old prompt or two of every subagent at work: in the workers, during the next step.
  const subagentProgress = readSubagentProgress().catch((err): SubagentProgress => {
    log("error", `exocortexd: reading the subagents' progress failed: ${formatFatal(err)}`);
    return new Map();
  });
  // Clients have been waiting since the socket opened: they get their sidebar
  // now, before adoption stops the main thread to load the Claude SDK (0.2 s).
  await server.answered(500);
  // Claude Code processes a previous daemon left running; replaying a
  // conversation whose process is mid-turn shows the rest of that turn.
  const adoptedClaudeCodeTurns = await adoptClaudeCodeProcesses((convId) => convStore.hasConversation(convId)).catch((err) => {
    log("error", `exocortexd: adopting Claude Code processes failed: ${formatFatal(err)}`);
    return [];
  });
  profileMark("claude_code_processes_adopted", { runningTurns: adoptedClaudeCodeTurns.length });
  const progress = await subagentProgress;
  profileMark("subagent_progress_read", { count: progress.size });
  profileMark("message_queue_checked", { deduplicated: await queueChecked });
  try {
    const requestedRestart = prepareRequestedRestartBoot();
    const recoveredStreams = job("start: replay turns", () => recoverInterruptedStreams(server, adoptedClaudeCodeTurns, progress));
    if (recoveredStreams.length > 0) {
      console.log(`  replay: scheduled ${recoveredStreams.length} interrupted conversation(s): ${recoveredStreams.join(", ")}`);
      profileMark("interrupted_streams_recovered", { count: recoveredStreams.length });
    }
    const recoveredGoals = recoverActiveGoals(server, recoveredStreams);
    if (recoveredGoals.length > 0) {
      console.log(`  goals: scheduled ${recoveredGoals.length} active goal continuation(s): ${recoveredGoals.join(", ")}`);
      profileMark("active_goals_recovered", { count: recoveredGoals.length });
    }
    if (requestedRestart) void finishRequestedRestartBoot(requestedRestart).catch(error => log("error", `requested-restart: the notice could not be queued: ${formatFatal(error)}`));
    const pendingNotifications = deliverPendingSubagentNotifications(server);
    if (pendingNotifications > 0) {
      console.log(`  subagents: resumed delivery of ${pendingNotifications} parent notification(s)`);
      profileMark("subagent_notifications_recovered", { count: pendingNotifications });
    }
  } catch (err) {
    // Prompts and queued messages wait for this: go on without what it did not reach.
    log("error", `exocortexd: startup recovery failed: ${formatFatal(err)}`);
  }
  backgroundTaskRecovery.enableCompletionDelivery();
  // Replays and adopted Claude Code turns now own their conversations: queued
  // messages and the prompts clients sent meanwhile come after them.
  commandHandler.startQueueDelivery();
  // Instructions saved mid-turn before the restart; streaming ones land when their turns end.
  convStore.applyAllPendingSystemInstructions();
  // Model switches queued mid-turn: the same.
  convStore.setPendingModelAppliedListener((convId) => broadcastConversationUpdated(server, convId));
  convStore.applyAllPendingModels();
  // recoverInterruptedStreams reconstructs notification-linked subagent tasks.
  // Do not mistake those targets for lost tasks while boot is still rebuilding
  // the catalog that suspended Chrono waits subscribe to.
  resumeDeferredChronoWaits();
  // Claude Code keeps the sessions conversations resume; Exocortex prunes the
  // forks they no longer need (session-prune.ts).
  ensureClaudeRetentionSettings();
  if (isSqliteConversationStore()) scheduleClaudeSessionPrune();
  // Unless adoption or a replay did: now, not when the first Claude turn waits for it.
  if (hasConfiguredCredentials("anthropic")) {
    void server.answered(5_000).then(loadClaudeSdks).catch(err => log("warn", `exocortexd: loading the Claude SDK failed: ${formatFatal(err)}`));
  }
}

// ── Main ────────────────────────────────────────────────────────────

const command = process.argv[2];

async function main(): Promise<void> {
  if (command === "proxy") {
    try {
      await runIpcProxy({ socketPath: SOCKET_PATH });
      exitAfterIpcProxy();
      return;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`exocortexd proxy: ${message}`);
      process.exit(1);
    }
  }

  if (command === "login") {
    try {
      await handleLogin(process.argv[3], process.argv[4]);
      return;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`\n  ✗ Login failed: ${message}\n`);
      process.exit(1);
    }
  }

  if (command === "running-conversations") {
    try {
      const convIds = await getRunningConversationIds();
      if (convIds.length > 0) process.stdout.write(`${convIds.join("\n")}\n`);
      return;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`\n  ✗ Failed to query running conversations: ${message}\n`);
      process.exit(1);
    }
  }

  if (command === "prepare-restart") {
    try {
      const result = await prepareRestartForReplay();
      if (result.convIds.length > 0) process.stdout.write(`${result.convIds.join("\n")}\n`);
      if (result.stillStreaming.length > 0) {
        console.error(`  ⚠ Still streaming after graceful interrupt timeout: ${result.stillStreaming.join(", ")}; restart will replay from saved history.`);
      }
      return;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`\n  ✗ Failed to prepare restart: ${message}\n`);
      process.exit(1);
    }
  }

  if (command === "prepare-stop") {
    try {
      await prepareStopWithoutReplay();
      return;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`\n  ✗ Failed to prepare stop: ${message}\n`);
      process.exit(1);
    }
  }

  if (command === "run-requested-restart") {
    const token = process.argv[3];
    if (!token) {
      console.error("  ✗ Usage: run-requested-restart <token>");
      process.exit(2);
    }
    try {
      const outcome = await runRequestedRestart(token);
      console.log(`  requested restart ${token}: ${outcome}`);
      return;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log("error", `requested-restart: executor ${token} failed: ${message}`);
      console.error(`\n  ✗ Requested restart failed: ${message}\n`);
      process.exit(1);
    }
  }

  if (command === "cancel-recovery") {
    clearRestartRecoveryForStop();
    clearStopRequest();
    return;
  }

  await startDaemon();
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  log("error", `exocortexd: fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  console.error(`\n  ✗ Failed to start: ${message}\n`);
  process.exit(1);
});
