import { fastModeServiceTier, isFastMode, outstandingToolCallIds, runsOwnAgentLoop, type FastMode } from "@exocortex/shared/messages";
import { forgetClientPresence, ownerChatEnabled, ownerChatPrompt, setClientPresence } from "./owner-chat";
import { daybreakSelectionError } from "./providers/registry";
/**
 * Command handler for exocortexd.
 *
 * Routes IPC commands to the appropriate action. Thin dispatcher —
 * orchestration lives in orchestrator.ts, conversation data
 * transformations live in conversations.ts, usage state lives
 * in usage.ts.
 */

import { isDeepStrictEqual } from "node:util";
import { log } from "./log";
import { job } from "./freeze-monitor";
import { isSqliteConversationStore } from "./persistence";
import { scheduleConversationPrewarm,loadToolOutputsOffThread } from "./conversation-loader";
import { ConversationIntegrityError } from "./checkpoint-tail-integrity";
import { localMacroEnvironment } from "@exocortex/shared/macro-environment";
import type { UserMacro } from "@exocortex/shared/user-macros";
import { deleteUserMacro, listUserMacros, saveUserMacro } from "./user-macros";
import { getDaemonUpdateStatus, peekDaemonUpdateStatus } from "./update-status";
import { setApiKeyUsageRecordedListener } from "./providers/openai/api-key-usage";
import { API_CREDIT_ACCOUNT_KEY_PREFIX } from "./providers/anthropic/api-credits";
import { setCreditSyncListener } from "./providers/anthropic/credit-sync";
import { emitClaudeAccountsChanged } from "./providers/anthropic/account-events";
import { encodeHistoryDelta, queueContentHash, type HistoryResponse } from "@exocortex/shared/history-delta";
import { describeLiveBlocks, encodeLiveBlocks, isLiveBlocksBase } from "@exocortex/shared/live-delta";
import { chatPreview } from "./chat-preview";
import { encodePagePush, pageBase, type PageBase } from "@exocortex/shared/history-push";
import { effectiveConversationDefaults } from "@exocortex/shared/config";
import { isDurationMs } from "@exocortex/shared/duration";
import { experimentalFeatures } from "./experimental";
import { conversationDefaultsSnapshot, resetDaemonConversationDefaults, setDaemonConversationDefaults } from "./conversation-defaults";
import { consumeUsageReset, refreshUsage, handleUsageHeaders, getLastUsage, clearUsage, withAnnouncedReset } from "./usage";
import { announcedResets, setAnnouncedResetChangeListener, validateAnnouncedReset } from "./announced-resets";
import { connectivity } from "./connectivity";
import { orchestrateCompactConversation, orchestrateGoalCycle, orchestrateReplayConversation, orchestrateSendMessage, type AssistantTurnOutcome } from "./orchestrator";
import { complete } from "./llm";
import { buildClaudeCodeSystemAppend, buildSystemPrompt, getBaseInstructions, getUserAddendum, reloadUserAddendum, setUserAddendum } from "./system";
import { ensureConversationWorkspace, readyConversationWorkspace } from "./workspace-service";
import { scopedSubagentPromptOptions } from "./subagent-policy";
import { describeToolInstructions } from "./tool-instructions";
import { saveToolInstructions, ToolInstructionsSaveError } from "./tool-instructions-save";
import { assertDelegationModel, parseRequestedModel, resolveDelegationModel } from "./delegation-models";
import { getConversationToolNames, getToolDisplayInfo } from "./tools/registry";
import { getExternalToolStyles, manageExternalToolDaemon } from "./external-tools";
import { EFFORT_LEVELS, SUBAGENTS_FOLDER_NAME, isProviderId, isQueuedObligation, type Block, type ConversationSummary, type SidebarItemRef, type StoredMessage, type UserMessageAutomation } from "./messages";
import { describeSubagentPendingWork, subagentAwaitsWake } from "./subagent-pending-work";
import { getDefaultProvider, getDefaultModel, getProvider, getProviders, isKnownModel, allowsCustomModels, refreshProviders, refreshProvidersAfterRouteChange, normalizeEffort, supportsEffort, getSupportedEfforts, supportsFastMode, supportsImageInputs } from "./providers/registry";
import { transcribeRequest, voiceTranscript } from "./voice-transcription";
import { saveVoiceClips, voiceClip, voiceHistory } from "./voice-clips";
import { voiceIds, type VoiceClip } from "@exocortex/shared/messages";
import { generateImage } from "./providers/openai/image-generation";
import { startTitleGeneration, isPendingTitle, PENDING_TITLE } from "./titlegen";
import * as convStore from "./conversations";
import { rememberSentImages, resolveImageForPreview } from "./image-requests";
import { cachedImagePreview, renderImagePreview, validatePreviewRequest, isImageId } from "./attachments";
import { VideoPlayback } from "./video-playback";
import { DaemonServer, broadcastUsageUpdate, type ConnectedClient } from "./server";
import { listStreamingConversationIds, refreshRestartRecoverableJobs, setLiveChangeListener } from "./streaming";
import { diskSettled } from "./disk-queue";
import { isSidebarDigest, sidebarListDelta } from "@exocortex/shared/sidebar-digest";
import { isSidebarViewHint, sidebarFirstPageConversationIds, sidebarFolderConversationCounts } from "@exocortex/shared/sidebar-first-page";
import { isQueueTiming } from "./protocol";
import type { AIMessagePayload, Command, ConversationHistoryLoadedEvent, ConversationLoadedEvent, Event, HistoryPushEvent, LiveBlocksBase, LoadConversationCommand, LoadConversationHistoryCommand, QueuedMessageInfo, SidebarItemOrderUpdate } from "./protocol";
import { clearAuth, ensureAuthenticated, getAuthByProvider, getAuthInfoByProvider, hasConfiguredCredentials, invalidateCredentialsCache } from "./auth";
import { addAccount as addOpenAIAccount, listAccounts as listOpenAIAccounts, removeAccount as removeOpenAIAccount, switchAccount as switchOpenAIAccount } from "./providers/openai/auth";
import { getProviderAdapter } from "./providers/catalog";
import { getTokenStatsSnapshot, readOtherTokenStats } from "./token-stats";
import {
  broadcastConversationHistoryUpdated,
  broadcastConversationInstructionsUpdated,
  broadcastConversationUpdated,
  broadcastFolderInstructionsUpdated,
} from "./conversation-events";
import { applyUserGoalAction, setGoal as setConversationGoal } from "./goals";
import { scheduleGoalTimeLimit } from "./goal-time-limit";
import { createExocortexToolRuntime } from "./exocortex-tool-runtime";
import { attachClientHost, clientExecAlive, noteUserWroteFrom, settleClientExec } from "./client-hosts";
import { announceTurnNotices, pendingTurnNotices, turnNoticeMessages } from "./turn-notices";
import { ProviderProxyManager, setActiveProviderProxyManager } from "./provider-proxy/manager";
import { ProviderProxyEndpoint } from "./provider-proxy/endpoint";
import { remoteAccountsSource } from "./provider-proxy/remote-accounts";
import { createProxiedClaudeRouter } from "./provider-proxy/claude-routing";
import type { ProviderProxyLinkCommand } from "@exocortex/shared/provider-proxy";
import type { BackgroundTaskCompletion, ExocortexToolRuntime } from "./tools/types";
import { getSubagentParentConversationId, isSubagentActive, listActiveConversationTasks, onConversationTaskEnded, setSubagentActive, stopBackgroundTask } from "./conversation-activity";
import {
  acknowledgeSubagentNotification,
  beginPendingSubagentNotification,
  cancelRunningSubagentNotifications,
  canFinishSubagentAdmission,
  runningSubagentNotificationId,
  followUpTrigger,
  mayHaveBeenDelivered,
  pullingBackSubagentNotification,
  notificationDeliveryFailed,
  onHeldSubagentReceipt,
  resolveUncertainNotifications,
  listPendingSubagentNotifications,
  isEditedQueuedNotice,
  recordNoticeEdit,
  markSubagentNotificationsAsked,
  registerSubagentNotificationRuntime,
  releaseHeldSubagentNotifications,
  retargetSubagentNotifications,
  settlePendingSubagentNotifications,
  rememberSubagentStop,
  pendingSubagentNotificationsStored,
  subagentQuestionSource,
  withdrawQueuedSubagentNotification,
  type PendingSubagentNotification,
} from "./subagent-notifications";
import { beginDaemonShutdown, getDaemonShutdownMode } from "./daemon-lifecycle";
import { deliveryEpoch, directSendStored, noteDirectSendStored, runDirectSendOnce } from "./direct-send";
import { acceptStreamStop, cancelDeferredTaskReplays, holdFirstPromptForRestart, prepareCatchableShutdownForReplay, trackFirstPromptAdmission } from "./restart-recovery";
import { liveTurnsPath, PREPARE_RESTART_MAX_SETTLE_MS, writeActiveGoalRestartMarker } from "./restart-markers";
import { buildBackgroundTaskNotificationText } from "./background-task-notifications";
import { configureChronoService, cancelDeferredChronoSleep, hasPendingDeferredChronoSleep, queuedWakeBeforeWithdrawal } from "./chrono-service";
import { sleptLong } from "./work-timer";
import { cancelSuspendedTurn } from "./suspended-turns";
import { runChronoCommand } from "./chrono-commands";
import { inlineLongSleepStartedAt } from "@exocortex/shared/chrono";
import { configureClaudeCodeSessions, getClaudeCodeSession } from "./providers/anthropic/session";
import { configureGeminiSessions } from "./providers/gemini/session";
import { setGeminiUsageListener } from "./providers/gemini/usage";
import { abandonAppCreate, announceAppConversation, appClientGuard, appConversationInfo, appConversationOwner, appTurnSentByAnother, noteAppTurnSender, appTitleFromPrompt, attachAppConversation, checkAppToolsForModel, configureAppApi, dropTurnAwait, endAppConversation, endAppSession, ensureAppFolder, finishAppRun, listAppConversations, parseAppCreate, registerAppCreate, registerTurnAwait, repeatedTurnResult, setAppConversationOwner, shutdownAppConversations, welcomeAppClient, type AppCreateSpec } from "./app-api";
import { checkAppSandboxSurface } from "./app-sandbox";
import { appWorkingDirectory, getAppRecord, isAppConversation, isEphemeralConversation, isHiddenConversation, touchAppConversation } from "./app-registry";
import { appWorkingDirectoryGone } from "./app-workspaces";
import { appToolBroker } from "./app-tools";
import { addClaudeAccount, claudeLoginCommand, removeClaudeAccount } from "./providers/anthropic/accounts";
import { claudeAccountReports } from "./providers/anthropic/account-pool";
import { changeClaudeRouting, claudeRoutingSettings } from "./providers/anthropic/routing-settings";
import { formatClaudeAccountReports } from "./providers/anthropic/account-report";
import { createAccountsWatch } from "./accounts-watch";
import { createMachineResourcesWatch } from "./machine-resources";
import { createResourcesBreakdownWatch, readRelayRecords } from "./resources-breakdown";
import { relaysDir } from "./providers/anthropic/relay-client";
import { shellRunnerOwners } from "./tools/shell-runner";
import { currentCodexServer } from "./providers/openai/codex/server";
import { isAppCommand, StartupGate } from "./startup-gate";
import { isDrawingHash } from "@exocortex/shared/scratchpad";
import { createDrawingFiles } from "./drawing-files";
import { createScratchpadIndex, setActiveScratchpadIndex } from "./scratchpad";
import { conversationWorkspacesDir } from "@exocortex/shared/paths";
import { DISPLAY_BLOCKS_RESPONSE_BYTES, HISTORY_PAGE_BYTE_BUDGET, INITIAL_HISTORY_TURNS, MAX_DISPLAY_BLOCK_RANGES, MAX_HISTORY_REQUEST_TURNS, buildHistoryUpdatedEvents, isValidHistoryViewport, isValidInitialBackfill, compactHistoryImages, pageDisplayHistory, type HistoryViewport, type HistoryWindowOptions } from "./history-pagination";
import { PERFORMANCE_PROFILING_ENABLED } from "@exocortex/shared/performance-profiling";
import { randomUUID } from "crypto";
import { openAllToolOutputs, openWholeDisplay, type StoredRead } from "./stored-reads";
import type { WholeDisplayHead } from "./sqlite-conversation-store";
import { pageFor, pageRequest, type PageAnswer } from "./page-reads";
import type { PageRead } from "./conversations";
import { sidebarStateChanges, type SidebarState } from "./sidebar-changes";
import {
  buildExternalNotificationEnvelope,
  externalNotificationsSaved,
  hasExternalNotificationReceipt,
  listExternalNotificationSources,
  listExternalNotificationSubscriptions,
  recordExternalNotificationReceipt,
  registerExternalNotificationSource,
  setExternalNotificationsChangedListener,
  subscribeExternalNotification,
  unsubscribeExternalNotification,
  updateExternalNotificationSubscription,
} from "./external-notifications";
import { BtwSessionManager } from "./btw";
import { enqueueExternalNotificationSoftWake } from "./external-notification-soft-wakes";
import { listPathDirectoryWithLookahead } from "./path-completion";
import { resolveFileLink } from "./file-links";

// ── Handler ─────────────────────────────────────────────────────────

let queueSchedulerGeneration = 0;

export interface HandlerLifecycle {
  /** Restart the process that owns this exact server/socket instance. */
  requestRestart?: () => void;
  /** How long a prepared restart may wait for its service before restarting itself. */
  preparedRestartTimeoutMs?: number;
}

export interface DaemonCommandHandler {
  (client: ConnectedClient, cmd: Command): Promise<void>;
  /** Once the chat list is loaded: read every scratchpad (clients hear of each as it is found) and follow them. */
  startScratchpads(): Promise<void>;
  stop(): Promise<void>;
  backgroundTaskComplete(convId: string, completion: BackgroundTaskCompletion): Promise<boolean>;
  /** /proxy links of this daemon; main.ts starts and stops them. */
  providerProxies: ProviderProxyManager;
  /** Release what `holdQueueDeliveryUntilReady` held. */
  startQueueDelivery(): void;
}

export interface HandlerOptions extends HandlerLifecycle {
  providerProxies?: ProviderProxyManager;
  /**
   * Daemon boot: dispatch no queued message, and start no turn a client asks
   * for (startup-gate.ts), until startup recovery has adopted
   * surviving Claude Code processes and scheduled interrupted-turn replays.
   * Otherwise a preserved queue entry starts a fresh turn that replaces the
   * adopted process, or answers instead of the interrupted turn's replay.
   */
  holdQueueDeliveryUntilReady?: boolean;
}

/**
 * A prompt the `exo` CLI sends or queues (`delegation`) is never the owner's
 * keyboard: it is stored as an automated exo_send from the conversation that
 * ran the CLI, when that conversation exists, else from `fallbackSourceId`.
 */
/** get_history_revisions answers at most this many conversations. */
const MAX_HISTORY_REVISION_IDS = 512;
/** Rows of the chat list made and sent at once: about 2 ms. */
const CHAT_LIST_SLICE = 500;
/** Copies a client keeps current with history_push: the most recently opened or peeked. */
const MAX_WATCHED_COPIES = 16;
/** Changes to watched copies within this window go out as one history_push each. */
let historyPushDelayMs = 500;
export function setHistoryPushDelayForTest(ms: number): void { historyPushDelayMs = ms; }
/** How often the daemon-owned queue re-checks readiness, and the soonest a timed entry is re-checked. */
const QUEUE_PUMP_DELAY_MS = 120;
let queuePumpDelayMs = QUEUE_PUMP_DELAY_MS;
/** Shorten the queue readiness poll; null restores the default. */
export function setQueuePumpDelayForTest(ms: number | null): void { queuePumpDelayMs = ms ?? QUEUE_PUMP_DELAY_MS; }

/** How often held subagent notices are checked for a child nothing will wake again. */
const HELD_SWEEP_MS = 30_000;
let heldSweepMs = HELD_SWEEP_MS;
/** After a task ends, how long to let what it wakes start before checking held notices. */
let heldReleaseDelayMs = 250;
/** Takes effect for handlers created afterwards; null restores the defaults. */
export function setHeldNoticeTimingForTest(timing: { sweepMs: number; releaseDelayMs: number } | null): void {
  heldSweepMs = timing?.sweepMs ?? HELD_SWEEP_MS;
  heldReleaseDelayMs = timing?.releaseDelayMs ?? 250;
}

let stopNoticeWatch: (() => void) | null = null;

/** Revision changes within this window go out as one history_revisions push. */
let historyRevPushDelayMs = 250;
export function setHistoryRevPushDelayForTest(ms: number): void { historyRevPushDelayMs = ms; }

/** A client's reply target (SendMessageCommand.replyTo): a chat id, else nothing. */
function chatReplyId(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z0-9]{1,64}$/i.test(value) ? value : undefined;
}

export function cliDelegationAutomation(
  cmd: { delegation?: boolean; sender?: unknown },
  fallbackSourceId?: string,
): UserMessageAutomation | undefined {
  if (!cmd.delegation) return undefined;
  const sender = typeof cmd.sender === "string" ? cmd.sender.trim() : "";
  const sourceId = sender && convStore.hasConversation(sender) ? sender : fallbackSourceId;
  return { kind: "exo_send", ...(sourceId ? { sourceId } : {}) };
}

/** Why a turn could not start yet, as opposed to never: whoever asked for it keeps it and tries again. */
function isRetryableRefusal({ error = "", retryableAdmission }: Pick<AssistantTurnOutcome, "error" | "retryableAdmission">): boolean {
  return retryableAdmission === true
    || error.includes("Not authenticated")
    || error.includes("Already streaming")
    // Preparing an unwind gates admission before the cut is verified. A
    // committed cut removes its own queue entries, a refused one keeps them.
    || error === "Conversation unwind in progress"
    || error.includes("shutting down")
    || error.includes("account authentication");
}

export function createHandler(server: DaemonServer, options: HandlerOptions = {}): DaemonCommandHandler {
  const lifecycle = options;
  const copyRecords = new Map<ConnectedClient, Map<string, CopyRecord>>();
  // A quiet daemon may never flush another history push. Release the
  // disconnected client's copies now, including any pending page updates.
  const stopPresence = typeof server.onClientClosed === "function" ? server.onClientClosed(client => {
    forgetClientPresence(client.id);
    copyRecords.get(client)?.clear();
    copyRecords.delete(client);
    attachedDrawings.forget(client);
  }) : () => {};
  /** The attached .ansi drawings each client has on screen. */
  const attachedDrawings = createDrawingFiles<ConnectedClient>({ send: (client, event) => server.sendTo(client, event) });
  /** Until startup recovery is done (startQueueDelivery), queued messages, turns and app clients' commands wait. */
  const startup = new StartupGate();
  if (!options.holdQueueDeliveryUntilReady) startup.open();
  const stopAppApi = configureAppApi(server);
  const acceptVoice = (client: ConnectedClient, reqId: string | undefined, convId: string,
    target: { provider: string; model: string } | null | undefined,
    prompt: { text: string; voiceClips?: VoiceClip[] }): boolean => {
    if (!prompt.voiceClips && !voiceIds(prompt.text).length) return true;
    try {
      // Text pasted from a log must never reattach an old recording.
      if (!prompt.voiceClips) throw new Error("Missing voice attachment. Send the transcript as text.");
      if (!target) throw new Error("This conversation can't take a voice message.");
      saveVoiceClips(prompt.text, prompt.voiceClips);
      for (const { id } of prompt.voiceClips) {
        void voiceTranscript(id).then(text => server.sendTo(client, { type: "voice_transcript", id, text }))
          .catch(() => log("warn", "Voice transcript unavailable"));
      }
      return true;
    } catch (error) {
      server.sendTo(client, { type: "error", reqId, convId, message: error instanceof Error ? error.message : String(error) });
      return false;
    }
  };
  let videoPlayback: VideoPlayback | null = null;
  const videos = () => videoPlayback ??= new VideoPlayback({
    sendTo: (client, event) => server.sendTo(client, event),
    ...(typeof server.onClientClosed === "function" ? { onClientClosed: listener => server.onClientClosed(listener) } : {}),
  });
  /** The queue a client is told of: the TUI's never shows hidden app conversations' entries, an app client's only its own conversations'. */
  const queuedMessagesFor = (client: ConnectedClient) => convStore.listQueuedMessages()
    .filter(message => client.app ? client.subscriptions.has(message.convId) : !isHiddenConversation(message.convId));

  // History revisions of conversations that clients see (not app ones).
  const visibleHistoryRevs = (ids: Iterable<string>): Record<string, string> => {
    const revs: Record<string, string> = {};
    for (const id of ids) {
      if (!isHiddenConversation(id) && convStore.hasConversation(id) && !convStore.firstPromptSave(id)) revs[id] = convStore.getHistoryRev(id);
    }
    return revs;
  };
  // Pushed revisions: coalesced, so a running turn sends a few small events a second at most.
  const changedHistoryRevs = new Set<string>();
  let historyRevTimer: ReturnType<typeof setTimeout> | null = null;
  convStore.setHistoryRevListener((id) => {
    markHistoryPushDirty(id);
    changedHistoryRevs.add(id);
    if (historyRevTimer) return;
    historyRevTimer = setTimeout(() => {
      historyRevTimer = null;
      const revs = visibleHistoryRevs(changedHistoryRevs);
      changedHistoryRevs.clear();
      if (Object.keys(revs).length > 0) server.broadcastHistoryRevisions?.(revs);
    }, historyRevPushDelayMs);
    historyRevTimer.unref?.();
  });
  // ── Watched copies (history_push) ────────────────────────────────
  // What each history-push client holds of the conversations it watches, as
  // last sent: the next update goes against it. Per connection, in memory.
  type CopyBase = Pick<CopyRecord, "seq" | "page" | "backfill" | "live">;
  const copyBase = ({ seq, page, backfill, live }: CopyBase): CopyBase => ({ seq, page, backfill, live });
  interface CopyRecord {
    seq: number;
    /** An open can cross the push sent just as the client left this conversation. */
    previous?: CopyBase;
    request: { turns?: number; viewport?: HistoryViewport; backfillTurns?: number };
    rev: string;
    page: PageBase;
    backfill: PageBase | null;
    backfillCursors?: string;
    live: LiveBlocksBase | null;
    liveKey: string | null;
    /** The client has just left it: the next update goes out even when nothing changed. */
    left?: boolean;
    /** An update of it is queued behind other page reads. */
    waitsForPage?: boolean;
  }
  /** What a copy's live part shows besides token counts (`described` its blocks): an update goes out when it changes. */
  const liveKeyOf = (live: AIMessagePayload | null, described: LiveBlocksBase | null): string | null => live
    ? JSON.stringify([described, live.blockOffset ?? 0, live.metadata?.startedAt ?? null,
      live.compactionStartedAt ?? null, live.connectionWaitStartedAt ?? null, live.connectionWaitLabel ?? null])
    : null;
  const backfillCursorsOf = (page: ConversationHistoryLoadedEvent): string => JSON.stringify([page.historyStartIndex, page.historyStartBlockIndex ?? 0,
    page.historyEndIndex, page.historyEndBlockIndex ?? 0, page.historyTotalEntries, page.hasOlderHistory]);
  let nextCopySeq = 1;
  const dirtyHistoryPushes = new Set<string>();
  let historyPushTimer: ReturnType<typeof setTimeout> | null = null;
  function markHistoryPushDirty(convId: string): void {
    if (copyRecords.size === 0) return;
    dirtyHistoryPushes.add(convId);
    if (historyPushTimer) return;
    historyPushTimer = setTimeout(flushHistoryPushes, historyPushDelayMs);
    historyPushTimer.unref?.();
  }
  setLiveChangeListener(markHistoryPushDirty);

  /**
   * Every durable entry for a conversation, delivery-suspended or not.
   * Deduplication must see entries an in-progress unwind is gating.
   */
  const queuedEntriesFor = (convId: string) => convStore.listInternalQueuedMessages()
    .filter(entry => entry.convId === convId && entry.source === "daemon");
  // ── Local helper functions ────────────────────────────────────────

  const broadcastSidebarStatePatch = (before: SidebarState, affectedRows?: SidebarState): void => {
    const after = affectedRows ?? convStore.listSidebarState();
    const event = sidebarStateChanges(before, after);
    const legacy = () => ({ type: "conversation_moved" as const, ...(affectedRows ? convStore.listSidebarState() : after) });
    const capabilitySender = (server as DaemonServer & {
      broadcastSidebarStatePatched?: DaemonServer["broadcastSidebarStatePatched"];
    }).broadcastSidebarStatePatched;
    if (capabilitySender) {
      capabilitySender.call(server, event, legacy);
    } else {
      // Minimal test doubles and older embedded servers retain the full snapshot.
      server.broadcast(legacy());
    }
  };

  // Moving or muting a folder can also affect the conversations inside it.
  type PatchScope = "rows" | "contents";
  const prepareSidebarPatch = (items: SidebarItemRef[], scope: PatchScope = "rows"): ((createdFolderId?: string) => void) => {
    const conversations = new Set<string>(), folders = new Set<string>();
    for (const item of items) (item.type === "conversation" ? conversations : folders).add(item.id);
    if (scope === "contents" && folders.size) {
      const members = convStore.leafFolderConversationIds(folders);
      if (!members) {
        const before = convStore.listSidebarState();
        return () => broadcastSidebarStatePatch(before);
      }
      for (const id of members) conversations.add(id);
    }
    const snapshot = (): SidebarState => ({
      conversations: conversations.size ? [...convStore.summaryRows(conversations)] : [],
      folders: folders.size ? convStore.listFolders(folders) : [],
    });
    const before = snapshot();
    return createdFolderId => {
      if (createdFolderId) folders.add(createdFolderId);
      broadcastSidebarStatePatch(before, snapshot());
    };
  };

  const changeSidebar = (items: SidebarItemRef[], apply: () => boolean, scope: PatchScope = "rows"): boolean => {
    const publish = prepareSidebarPatch(items, scope);
    if (!apply()) return false;
    publish();
    return true;
  };

  const broadcastSidebarItemOrderUpdates = (updates: SidebarItemOrderUpdate[]): void => {
    const event: Extract<Event, { type: "sidebar_items_reordered" }> = { type: "sidebar_items_reordered", updates };
    const capabilitySender = (server as DaemonServer & {
      broadcastSidebarItemsReordered?: DaemonServer["broadcastSidebarItemsReordered"];
    }).broadcastSidebarItemsReordered;
    if (capabilitySender) {
      capabilitySender.call(server, event, () => ({ type: "conversation_moved", ...convStore.listSidebarState() }));
    } else {
      // Minimal test doubles and older embedded servers retain the canonical full snapshot.
      server.broadcast({ type: "conversation_moved", ...convStore.listSidebarState() });
    }
  };

  let openAIAccountMutationInFlight = false;
  let openAIUsageResetInFlight = false;
  let exocortexRuntime: ExocortexToolRuntime | undefined;
  let btwManager: BtwSessionManager;
  let asideStopped = false;
  const pendingBackgroundNotifications = new Map<string, {
    convId: string;
    completion: BackgroundTaskCompletion;
    storing?: Promise<boolean>;
  }>();
  const notifiedBackgroundTasks = new Set<string>();
  const sendBackgroundToolWarning = (convId: string, text: string): void => {
    server.sendToSubscribers(convId, {
      type: "system_message",
      convId,
      streamSeq: convStore.isStreaming(convId) ? convStore.nextStreamSeq(convId) : undefined,
      text,
      color: "warning",
    });
  };
  configureChronoService(
    (convId) => broadcastConversationUpdated(server, convId),
    async (sleep, stillPending) => {
      // The scheduler has already attached the missing tool_result. Reconcile
      // clients before replaying so the resumed provider and TUI share history.
      broadcastConversationHistoryUpdated(server, sleep.conversationId);
      broadcastConversationUpdated(server, sleep.conversationId);
      const notificationId = runningSubagentNotificationId(sleep.conversationId);
      const outcome = await startup.start(async () => {
        // Stop or an incoming turn can claim this wake while recovery is running.
        if (!stillPending()) return;
        if (!startup.recovered) throw new Error("Startup stopped before the Chrono replay was admitted.");
        return orchestrateReplayConversation(
          server,
          null,
          undefined,
          sleep.conversationId,
          Date.now(),
          buildOrchestrationCallbacks(sleep.conversationId),
          // A wait is work: the run goes on and counts it. A sleep past five minutes starts a new timer.
          {
            resumesChronoSleep: sleep,
            ...(sleep.wait
              ? { resumesInterruptedRun: true, resumedRunChargesGap: true }
              : { resumesInterruptedRun: !sleptLong(sleep.startedAt, sleep.resumedAt ?? Date.now()) }),
          },
        );
      });
      if (!outcome) return;
      // Chrono owns a durable replay, but it does not own an unrelated active
      // detached-send notification. A lost admission must remain retryable;
      // settling by child id here would falsely report that active send failed.
      // A turn that ran settled its own notices; its errors are never refusals.
      if (!outcome.ok && !outcome.notificationsSettled && isRetryableRefusal(outcome)) {
        throw new Error(`Deferred Chrono sleep replay for ${sleep.conversationId} lost turn admission: ${outcome.error}`);
      }
      if (!outcome.suspended && canFinishSubagentAdmission(sleep.conversationId, notificationId)) {
        notificationRuntime.complete(sleep.conversationId, outcome);
      }
    },
    (convId) => { broadcastConversationHistoryUpdated(server, convId); },
  );
  // Gemini turns list the commands the Antigravity CLI moved to the background.
  configureGeminiSessions({ tasksChanged: (convId) => broadcastConversationUpdated(server, convId) });
  // Claude Code processes outliving a turn report their background tasks, and
  // queue a turn when Claude Code starts work by itself (a task finished).
  configureClaudeCodeSessions({
    tasksChanged: (convId) => broadcastConversationUpdated(server, convId),
    wake: (convId, text, wakeId) => {
      const conversation = convStore.getPolicyMetadata(convId);
      if (!conversation || getDaemonShutdownMode()) return false;
      return convStore.pushQueuedMessage(
        convId,
        text,
        "next-turn",
        undefined,
        conversation.subagentMaxDepth ?? null,
        undefined,
        undefined,
        undefined,
        { kind: "background_task_completion", sourceId: wakeId },
      );
    },
    cancelWake: (convId, wakeId) => {
      const queued = convStore.getQueuedMessages(convId).find(message => (
        message.automation?.kind === "background_task_completion" && message.automation.sourceId === wakeId
      ));
      if (queued) convStore.removeQueuedMessageById(queued.id);
    },
    backgroundFailed: (convId, reason) => sendBackgroundToolWarning(convId, `Claude Code could not move the tool call to the background: ${reason}`),
  });
  setExternalNotificationsChangedListener((convIds) => {
    for (const convId of convIds) broadcastConversationUpdated(server, convId);
  });

  const broadcastUsage = (provider: import("./messages").ProviderId, usage: import("./messages").UsageData | null) => {
    broadcastUsageUpdate(server, provider, withAnnouncedReset(provider, usage));
    // Gemini's limits show on the Accounts screen too (Claude's push through the account events).
    if (provider === "gemini") accountsWatch.changed();
  };
  // An announced reset set, cleared, landed or expired: the usage bars follow.
  setAnnouncedResetChangeListener((provider) => broadcastUsage(provider, getLastUsage(provider)));
  // A turn the plan refused shows on the usage bars and Accounts screen at once, and again after the /usage read it starts.
  setGeminiUsageListener((usage) => broadcastUsage("gemini", usage));
  // An API key's spend changes with every response, image and transcription:
  // push it as each one is counted, and again when the local day rolls over
  // (Today restarts at 0). Clients never ask; unchanged payloads aren't resent.
  setApiKeyUsageRecordedListener((accountKey) => {
    const provider = accountKey.startsWith(API_CREDIT_ACCOUNT_KEY_PREFIX) ? "anthropic" : "openai";
    broadcastUsage(provider, getLastUsage(provider));
  });
  // A Console sync changed a credit balance: the Accounts screen and the usage block show it.
  setCreditSyncListener(() => {
    emitClaudeAccountsChanged();
    broadcastUsage("anthropic", getLastUsage("anthropic"));
  });
  let apiKeyDayTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleApiKeyDayRollover = () => {
    const midnight = new Date();
    midnight.setHours(24, 0, 1, 0);
    apiKeyDayTimer = setTimeout(() => {
      broadcastUsage("openai", getLastUsage("openai"));
      scheduleApiKeyDayRollover();
    }, midnight.getTime() - Date.now());
    apiKeyDayTimer.unref?.();
  };
  scheduleApiKeyDayRollover();
  /** The Accounts screen's structured data and its live watchers (`accounts`). */
  const accountsWatch = createAccountsWatch({
    onClientClosed: server.onClientClosed?.bind(server),
    send: (client, event) => { server.sendTo(client, event); },
    onClaudeUsage: (usage) => broadcastUsage("anthropic", usage),
    onGeminiUsage: (usage) => broadcastUsage("gemini", usage),
  });
  /** The status bar's resources block: this machine's CPU, RAM, GPU and VRAM, for machine-resources clients (dropped at the first sample after they disconnect). */
  const machineResources = createMachineResourcesWatch({ send: (client, event) => { server.sendTo(client, event); } });
  /** The resources block's breakdown (what uses the CPU and RAM), read only while a client has it open (dropped at the first reading after it disconnects). */
  const resourcesBreakdown = createResourcesBreakdownWatch({
    send: (client, event) => { server.sendTo(client, event); },
    conversationTitle: (convId) => convStore.getIndexedSummary(convId)?.title ?? "",
    relays: () => readRelayRecords(relaysDir()),
    shellRunners: shellRunnerOwners,
    codexConversation: threadId => currentCodexServer()?.threadConversations.get(threadId),
  });
  /**
   * The Scratchpad panel (scratchpad.ts): every conversation's scratchpad, its
   * hash in the summaries, its contents sent to scratchpad clients that lack
   * them (the bootstrap, a change, a subscribe).
   */
  const scratchpadClients = (): ConnectedClient[] => typeof server.clientList === "function"
    ? server.clientList().filter(client => client.capabilities?.has("scratchpad"))
    : [];
  const sendScratchpad = (client: ConnectedClient, convId: string, entry: { content: string; hash: string }, subscribing = false) => {
    const known = client.scratchpadHashes ??= new Set();
    if (isDrawingHash(entry.hash)) {
      // A client keeps a conversation's newest drawing only (a script may draw many a second), and big ones
      // push each other out of what it holds: only the last one sent counts as held, and opening sends it again.
      const sent = client.scratchpadDrawings ??= new Map();
      const held = sent.get(convId) ?? (known.has(entry.hash) ? entry.hash : undefined);
      if (held === entry.hash && !subscribing) return;
      sent.set(convId, entry.hash);
      if (client.capabilities.has("drawings-shown")) {
        client.drawingsUnshown = (client.drawingsUnshown ?? 0) + 1;
        server.sendTo(client, { type: "scratchpad_updated", convId, content: entry.content, hash: entry.hash, ack: true });
        return;
      }
    } else {
      if (known.has(entry.hash)) return;
      known.add(entry.hash);
    }
    server.sendTo(client, { type: "scratchpad_updated", convId, content: entry.content, hash: entry.hash });
  };
  /**
   * Drawings have no set rate: a client gets the next as soon as it showed the last. One more is on its way
   * meanwhile, so a slow link isn't idle between them.
   */
  const DRAWINGS_UNDER_WAY = 2;
  const takesDrawing = (client: ConnectedClient, convId: string) => client.subscriptions.has(convId)
    && (client.capabilities.has("drawings-shown") ? (client.drawingsUnshown ?? 0) < DRAWINGS_UNDER_WAY : client.socket.writableLength === 0);
  const drawingsShown = (client: ConnectedClient, convIds: readonly string[]) => {
    client.drawingsUnshown = Math.max(0, (client.drawingsUnshown ?? 0) - convIds.length);
    for (const convId of new Set(convIds)) {
      // What was drawn while it could take no more.
      void scratchpads.check(convId).then(() => {
        const entry = scratchpads.get(convId);
        if (entry && isDrawingHash(entry.hash) && takesDrawing(client, convId)) sendScratchpad(client, convId, entry);
      });
    }
  };
  /** A conversation's drawings reach clients that don't have it open, and its summary everyone, at most this often. */
  const DRAWING_SUMMARY_MS = 1_000;
  const drawingsTold = new Map<string, { at: number; timer: ReturnType<typeof setTimeout> | null }>();
  /** The contents first, so the summary's new hash never names contents a client lacks. */
  const tellScratchpad = (convId: string, entry: { content: string; hash: string } | null) => {
    if (entry) {
      const hidden = isHiddenConversation(convId);
      for (const client of scratchpadClients()) {
        if (!hidden || client.subscriptions.has(convId)) sendScratchpad(client, convId, entry);
      }
    }
    broadcastConversationUpdated(server, convId);
  };
  const scratchpads = createScratchpadIndex({
    workspacesDir: conversationWorkspacesDir,
    activeConversationIds: listStreamingConversationIds,
    takesDrawing: convId => scratchpadClients().some(client => takesDrawing(client, convId)),
    onChange: (convId, entry, previous) => {
      const now = Date.now();
      const told = drawingsTold.get(convId);
      const redrawn = entry !== null && isDrawingHash(entry.hash) && isDrawingHash(previous);
      if (redrawn && told && (told.timer || now - told.at < DRAWING_SUMMARY_MS)) {
        for (const client of scratchpadClients()) {
          if (takesDrawing(client, convId)) sendScratchpad(client, convId, entry);
        }
        told.timer ??= setTimeout(() => {
          told.timer = null;
          told.at = Date.now();
          tellScratchpad(convId, scratchpads.get(convId));
        }, DRAWING_SUMMARY_MS - (now - told.at));
        return;
      }
      if (told?.timer) clearTimeout(told.timer);
      if (redrawn) drawingsTold.set(convId, { at: now, timer: null });
      else drawingsTold.delete(convId);
      tellScratchpad(convId, entry);
    },
  });
  setActiveScratchpadIndex(scratchpads);
  /** The bootstrap's scratchpad contents the client lacks: the conversations it shows first, then the most recent, up to this many bytes. */
  const SCRATCHPAD_BOOTSTRAP_BYTES = 256 * 1024;
  const sendBootstrapScratchpads = (client: ConnectedClient, firstIds: readonly string[]) => {
    if (!client.capabilities?.has("scratchpad")) return;
    const known = client.scratchpadHashes ??= new Set();
    const recency = (id: string) => convStore.getIndexedSummary(id)?.updatedAt ?? 0;
    const first = new Set(firstIds);
    const ids = scratchpads.conversationIds()
      .filter(id => !isHiddenConversation(id))
      .sort((a, b) => Number(first.has(b)) - Number(first.has(a)) || recency(b) - recency(a));
    const out: Array<{ hash: string; content: string }> = [];
    let bytes = 0;
    for (const id of ids) {
      const entry = scratchpads.get(id);
      if (!entry || known.has(entry.hash)) continue;
      const size = Buffer.byteLength(entry.content);
      if (bytes + size > SCRATCHPAD_BOOTSTRAP_BYTES) continue;
      bytes += size;
      known.add(entry.hash);
      out.push(entry);
    }
    if (out.length > 0) server.sendTo(client, { type: "scratchpads", scratchpads: out });
  };
  const stopScratchpadSubscriptions = typeof server.onSubscriptionChanged === "function"
    ? server.onSubscriptionChanged((client, convId, subscribed) => {
        if (!client.capabilities.has("scratchpad")) return;
        if (!subscribed) {
          scratchpads.unwatch(convId);
          return;
        }
        scratchpads.watch(convId);
        // What is known now; onChange tells of anything newer.
        void scratchpads.check(convId);
        const entry = scratchpads.get(convId);
        if (entry) sendScratchpad(client, convId, entry, true);
      })
    : () => {};

  // ── /proxy ────────────────────────────────────────────────────────

  const providerProxies = options.providerProxies ?? new ProviderProxyManager();
  setActiveProviderProxyManager(providerProxies);
  let providerProxyBroadcastQueued = false;
  providerProxies.setListeners({
    onChange: () => {
      // Link state and the remote's account change together; send one update.
      if (providerProxyBroadcastQueued) return;
      providerProxyBroadcastQueued = true;
      queueMicrotask(() => {
        providerProxyBroadcastQueued = false;
        server.broadcast({ type: "provider_proxies", proxies: providerProxies.list() });
        broadcastToolsAvailable();
        for (const proxy of providerProxies.list()) broadcastUsage(proxy.provider, getLastUsage(proxy.provider));
      });
    },
    onAccountsChange: () => {
      // The remote's Claude pool: the bars combine it, the Accounts screen lists it.
      broadcastUsage("anthropic", getLastUsage("anthropic"));
      accountsWatch.changed();
    },
    onRouteChange: (provider) => {
      // The other account's usage must not linger: the bars follow the route.
      // setGeminiProxy already switched quota caches. clearUsage would also
      // erase the new account's persisted limit refusal.
      if (provider !== "gemini") getProviderAdapter(provider).usage.clearUsage();
      invalidateCredentialsCache(provider);
      broadcastUsage(provider, getLastUsage(provider));
      if (hasConfiguredCredentials(provider)) refreshUsage(provider, (usage) => {
        broadcastUsage(provider, usage);
        if (provider === "gemini") broadcastToolsAvailable();
      });
      void refreshProvidersAfterRouteChange().then(() => broadcastToolsAvailable()).catch((err) => {
        log("warn", `handler: provider refresh after /proxy change failed: ${err instanceof Error ? err.message : err}`);
      });
    },
  });
  /** Routes proxied Claude requests from other daemons across this daemon's accounts. */
  const proxiedClaudeRouter = createProxiedClaudeRouter();
  /** Remote end of /proxy links: one endpoint per connection that said provider_proxy_hello. */
  const providerProxyEndpoints = new Map<ConnectedClient, ProviderProxyEndpoint>();
  const providerProxyEndpointFor = (client: ConnectedClient, create: boolean): ProviderProxyEndpoint | null => {
    const existing = providerProxyEndpoints.get(client);
    if (existing || !create) return existing ?? null;
    client.providerProxyLink = true;
    const endpoint = new ProviderProxyEndpoint({
      send: (event) => { server.sendTo(client, event); },
      needsDrain: () => client.socket.writableNeedDrain,
      waitDrain: signal => new Promise<void>(resolve => {
        if (signal.aborted || client.socket.destroyed) return resolve();
        const done = () => {
          client.socket.off("drain", done);
          client.socket.off("close", done);
          signal.removeEventListener("abort", done);
          resolve();
        };
        client.socket.once("drain", done);
        client.socket.once("close", done);
        signal.addEventListener("abort", done, { once: true });
      }),
    }, { accounts: remoteAccountsSource(), claudeRouter: proxiedClaudeRouter });
    providerProxyEndpoints.set(client, endpoint);
    client.socket.once("close", () => {
      endpoint.close();
      providerProxyEndpoints.delete(client);
    });
    return endpoint;
  };
  const rejectProxiedProviderAuth = (client: ConnectedClient, reqId: string | undefined, provider: string, action: string): boolean => {
    const alias = providerProxies.aliasFor(provider);
    if (!alias) return false;
    server.sendTo(client, {
      type: "auth_status",
      reqId,
      message: provider === "gemini"
        ? `Gemini uses the Antigravity CLI on ${alias}. Manage its login there with agy acp --login, or run /proxy gemini off first.`
        : `${getProviderAdapter(provider as import("./messages").ProviderId).label} goes through /proxy on ${alias}, which uses that machine's login: ${action} there, or run /proxy ${provider} off first.`,
    });
    return true;
  };
  /**
   * A conversations_list of many rows, made and sent a slice at a time: the
   * 8 MB of 20,000 chats at once hold everything else up for 60-180 ms. What
   * changes meanwhile reaches the client after the list.
   */
  const sendConversationRows = (client: ConnectedClient, event: Omit<Extract<Event, { type: "conversations_list" }>, "conversations">, rows: Iterator<ConversationSummary>): void => {
    // Behind another answer still being read, all of it takes its place in the queue now.
    const length = client.sendingRead ? Infinity : CHAT_LIST_SLICE;
    const take = () => {
      const slice: ConversationSummary[] = [];
      while (slice.length < length) {
        const { value, done } = rows.next();
        if (done) break;
        slice.push(value);
      }
      return slice;
    };
    const conversations = job("send chat list", take);
    if (conversations.length < length) { server.sendTo(client, { ...event, conversations }); return; }
    void server.sendRead(client, { ...event, conversations }, "conversations", {
      head: null,
      inMemory: true,
      async next() {
        await new Promise(resolve => setImmediate(resolve));
        return job("send chat list", () => {
          const slice = take();
          return slice.length > 0 ? Buffer.from(JSON.stringify(slice).slice(1, -1)) : null;
        });
      },
      close() {},
    });
  };
  /** The sidebar, reduced to changed rows when the client sent a digest. */
  const sendConversationsList = (client: ConnectedClient, reqId?: string, state?: SidebarState): void => {
    const digest = client.sidebarDigest;
    client.sidebarDigest = undefined;
    if (digest) {
      state ??= convStore.listSidebarState();
      const delta = sidebarListDelta(state.conversations, state.folders, digest);
      if (delta) { server.sendTo(client, { type: "conversations_list", reqId, ...delta }); return; }
    }
    sendConversationRows(client, { type: "conversations_list", reqId, folders: state?.folders ?? convStore.listFolders() }, state?.conversations.values() ?? convStore.summaryRows());
  };
  /**
   * The bootstrap's conversation list: with sidebar-incremental and a view, a
   * first page for that view and then the rest (or, given a digest, what
   * changed since), worked out once the page is on its way; both come from one
   * snapshot, sent with nothing that changes the sidebar in between.
   */
  const bootstrapConversationsLists = (client: ConnectedClient): { firstPage?: Extract<Event, { type: "conversations_list" }>; sendRest: () => void } => {
    const view = client.sidebarView;
    client.sidebarView = undefined;
    if (!view || !client.capabilities?.has("sidebar-incremental")) return { sendRest: () => sendConversationsList(client) };
    const state = convStore.listSidebarState();
    const { conversations, folders } = state;
    const first = new Set([
      ...sidebarFirstPageConversationIds(conversations, folders, view),
      ...view.conversationIds,
      ...convStore.listQueuedMessages().map(message => message.convId),
    ]);
    for (const conversation of conversations) {
      // Rows whose state shows in folder badges, the activity panel or attention navigation.
      if (conversation.streaming || conversation.unread || conversation.providerWaiting
          || (conversation.tasks?.length ?? 0) > 0 || (conversation.subagentCount ?? 0) > 0
          || (conversation.backgroundTaskCount ?? 0) > 0) first.add(conversation.id);
    }
    const page = conversations.filter(conversation => first.has(conversation.id));
    const rest = conversations.filter(conversation => !first.has(conversation.id));
    return {
      firstPage: {
        type: "conversations_list",
        conversations: page,
        folders,
        sidebarPartial: { remaining: rest.length, folderConversationCounts: sidebarFolderConversationCounts(conversations, folders) },
      },
      sendRest: () => client.sidebarDigest
        ? sendConversationsList(client, undefined, state)
        : sendConversationRows(client, { type: "conversations_list", sidebarRest: true }, rest.values()),
    };
  };
  const broadcastTokenStats = () => {
    server.broadcastLegacyTokenStats(getTokenStatsSnapshot);
  };
  const describeAvailableModels = (provider: import("./messages").ProviderId): string => {
    const available = getProvider(provider)?.models.map((model) => model.id) ?? [];
    return available.length > 0 ? available.join(", ") : "none";
  };
  const unknownModelMessage = (provider: import("./messages").ProviderId, model: string): string => {
    return `Unknown model for provider ${provider}: ${model}. Available models: ${describeAvailableModels(provider)}`;
  };
  const inferProviderForModel = (model: string | undefined): import("./messages").ProviderId | undefined => {
    const lowered = model?.trim().toLowerCase();
    if (!lowered) return undefined;
    if (isKnownModel("openrouter", lowered)) return "openrouter";
    if (lowered.startsWith("claude-") || ["opus", "sonnet", "haiku", "fable"].includes(lowered)) return "anthropic";
    if (lowered === "pro" || lowered === "flash" || lowered.startsWith("deepseek-") || lowered.startsWith("v4-")) return "deepseek";
    if (lowered.startsWith("gpt-") || lowered.startsWith("o1") || lowered.startsWith("o3") || lowered.startsWith("o4")) return "openai";
    if (lowered === "ox" || lowered === "ox-alpha" || lowered === "ox-alpha-free") return "opencode";
    if (lowered.startsWith("gemini-") || ["neon", "carbon", "hydrogen", "argon"].includes(lowered)) return "gemini";
    return undefined;
  };
  const modelDefaultForProvider = (provider: import("./messages").ProviderId): string => {
    const defaults = effectiveConversationDefaults();
    return provider === defaults.provider ? defaults.model : getDefaultModel(provider);
  };
  const effortDefaultForSelection = (provider: import("./messages").ProviderId, model: string): import("./messages").EffortLevel | undefined => {
    const defaults = effectiveConversationDefaults();
    return provider === defaults.provider && model === defaults.model ? defaults.effort : undefined;
  };
  const fastDefaultForSelection = (provider: import("./messages").ProviderId, model: string): FastMode => {
    const defaults = effectiveConversationDefaults();
    return provider === defaults.provider && model === defaults.model && defaults.fastMode;
  };
  /** `/account claude`: list Claude accounts, or add/remove one. Routing between them is automatic. */
  const handleClaudeAccountCommand = (client: ConnectedClient, cmd: Extract<Command, { type: "account" }>): void => {
    const proxyAlias = providerProxies.aliasFor("anthropic");
    if (proxyAlias) {
      // Accounts belong to the remote: adding one needs Claude Code's own login in a terminal there.
      const pool = providerProxies.remoteAccounts();
      const count = pool?.pool.accounts.length ?? 0;
      const listed = count > 1 ? ` Its ${count} Claude accounts are on the Accounts screen (/accounts or g a).` : "";
      server.sendTo(client, {
        type: "auth_status",
        reqId: cmd.reqId,
        message: `Claude goes through /proxy on ${proxyAlias}, which runs this machine's turns on its main account.${listed} `
          + `Claude accounts are managed on ${proxyAlias}: add, remove or sign them in there, or run /proxy anthropic off first.`,
      });
      return;
    }
    const sendList = (prefix: string) => {
      void claudeAccountReports().then((reports) => {
        const usage = getLastUsage("anthropic");
        broadcastUsage("anthropic", usage);
        const text = formatClaudeAccountReports(reports, usage, Date.now(), claudeRoutingSettings().mode);
        server.sendTo(client, { type: "auth_status", reqId: cmd.reqId, message: prefix ? `${prefix}\n\n${text}` : text });
      }).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        server.sendTo(client, { type: "error", reqId: cmd.reqId, message: `Checking Claude accounts failed: ${msg}` });
      });
    };
    const target = cmd.target?.trim();
    if (!cmd.action) {
      sendList(target ? "Claude accounts are chosen per conversation automatically; there is nothing to switch." : "");
      return;
    }
    if (cmd.action === "route" || cmd.action === "ends" || cmd.action === "pause" || cmd.action === "resume") {
      const result = changeClaudeRouting({ action: cmd.action, target: cmd.target, mode: cmd.mode, endsAt: cmd.endsAt });
      if ("error" in result) {
        server.sendTo(client, { type: "error", reqId: cmd.reqId, message: result.error });
        return;
      }
      log("info", `handler: Claude routing changed: ${result.done}`);
      emitClaudeAccountsChanged();
      sendList(result.done);
      return;
    }
    if (!target) {
      server.sendTo(client, { type: "error", reqId: cmd.reqId, message: `Usage: /account claude ${cmd.action} <name>` });
      return;
    }
    try {
      if (cmd.action === "add") {
        const added = addClaudeAccount(target, cmd.configDir);
        log("info", `handler: Claude account ${added.account.id} added (${added.account.configDir}, linked ${added.linked.join(", ") || "nothing"})`);
        sendList([
          `Added Claude account "${added.account.id}" (${added.created ? "created" : "using"} ${added.account.configDir}; shares sessions and settings with the main account).`,
          "Sign it in from a terminal with Claude Code's own login, then run /account claude to check it:",
          `  ${claudeLoginCommand(added.account)}`,
        ].join("\n"));
      } else {
        const removed = removeClaudeAccount(target);
        log("info", `handler: Claude account ${removed.id} removed`);
        sendList(`Removed Claude account "${removed.id}". Its directory and login are left as they are (${removed.configDir}).`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      server.sendTo(client, { type: "error", reqId: cmd.reqId, message: `Claude account ${cmd.action} failed: ${msg}` });
    }
  };
  const formatOpenAIAccount = (account: ReturnType<typeof listOpenAIAccounts>[number]): string => {
    const marker = account.current ? "*" : " ";
    const label = account.email ?? account.displayName ?? account.accountId ?? `account-${account.index}`;
    const plan = account.plan ?? "unknown";
    return `${marker} ${account.index}. ${label} — ${plan}`;
  };
  const formatOpenAIAccountList = (): string => {
    const accounts = listOpenAIAccounts();
    if (accounts.length === 0) return "No OpenAI accounts are connected. Use /login openai to authenticate.";
    return [
      "OpenAI accounts:",
      ...accounts.map(formatOpenAIAccount),
      "",
      "* = current account",
    ].join("\n");
  };
  const hasStreamingOpenAIConversation = (): boolean => (
    convStore.listRunningConversationIds().some(convId => !isHiddenConversation(convId) && convStore.getSummary(convId)?.provider === "openai")
    || btwManager?.hasRunningProvider("openai") === true
  );
  const rejectOpenAIAccountMutationWhileStreaming = (client: ConnectedClient, reqId?: string): boolean => {
    if (!hasStreamingOpenAIConversation()) return false;
    server.sendTo(client, {
      type: "error",
      reqId,
      message: "Cannot change OpenAI accounts while an OpenAI conversation is streaming.",
    });
    return true;
  };
  const rejectDuringOpenAIAccountMutation = (
    client: ConnectedClient,
    reqId: string | undefined,
    convId?: string,
  ): boolean => {
    if (!openAIAccountMutationInFlight) return false;
    server.sendTo(client, {
      type: "error",
      reqId,
      ...(convId ? { convId } : {}),
      message: "Cannot start or change an OpenAI conversation while account authentication is still in progress.",
    });
    return true;
  };
  // ── Outbound status/tool broadcasts ───────────────────────────────

  // Every OpenAI response re-reads account headers; the registry they feed
  // rarely changes, so identical snapshots are not re-sent to every client.
  let lastToolsAvailable: string | null = null;
  const broadcastToolsAvailable = () => {
    const externalStyles = getExternalToolStyles();
    const event: Extract<Event, { type: "tools_available" }> = {
      type: "tools_available",
      macroEnvironment: localMacroEnvironment(),
      conversationDefaults: conversationDefaultsSnapshot(),
      experimental: experimentalFeatures(),
      providers: getProviders(),
      tools: getToolDisplayInfo(),
      authByProvider: getAuthByProvider(),
      authInfoByProvider: getAuthInfoByProvider(),
      ...(externalStyles.length > 0 ? { externalToolStyles: externalStyles } : {}),
      providerProxies: providerProxies.list(),
    };
    // OpenAI account switches and /proxy changes show on the Accounts screen too.
    accountsWatch.changed();
    const serialized = JSON.stringify(event);
    if (serialized === lastToolsAvailable) return;
    lastToolsAvailable = serialized;
    server.broadcast(event);
  };
  const buildOrchestrationCallbacks = (convId: string) => ({
    onHeaders: (h: Headers) => {
      const provider = convStore.getIndexedSummary(convId)?.provider ?? getDefaultProvider().id;
      if (provider === "openai") broadcastToolsAvailable();
      handleUsageHeaders(provider, h, (usage) => broadcastUsage(provider, usage));
    },
    onComplete: () => {
      const provider = convStore.getIndexedSummary(convId)?.provider ?? getDefaultProvider().id;
      refreshUsage(provider, (usage) => broadcastUsage(provider, usage));
      broadcastTokenStats();
    },
    onBackgroundTaskComplete: (completion: BackgroundTaskCompletion) => enqueueBackgroundTaskCompletion(convId, completion),
    exocortex: exocortexRuntime,
  });

  btwManager = new BtwSessionManager(server, {
    onHeaders: (provider, headers) => {
      if (provider === "openai") broadcastToolsAvailable();
      handleUsageHeaders(provider, headers, (usage) => broadcastUsage(provider, usage));
    },
    onComplete: (provider) => {
      refreshUsage(provider, (usage) => broadcastUsage(provider, usage));
      broadcastTokenStats();
    },
    cannotStart: (provider) => {
      if (provider === "openai" && openAIAccountMutationInFlight) {
        return "Cannot start an OpenAI BTW session while account authentication is still in progress.";
      }
      return null;
    },
  });

  const getRenderSnapshot = (
    convId: string,
    diagnostics?: Partial<convStore.RenderSnapshotDiagnostics>,
  ) => convStore.getRenderSnapshot(convId, false, diagnostics);

  const shouldAutoGenerateTitle = (convId: string): boolean => {
    // App conversations never cost a title model call (docs/app-api.md).
    if (isAppConversation(convId)) return false;
    const title = convStore.getIndexedSummary(convId)?.title.trim() ?? "";
    return title === "" || isPendingTitle(title);
  };

  const maybeStartAutoTitleGeneration = (convId: string): void => {
    if (shouldAutoGenerateTitle(convId)) startTitleGeneration(server, convId);
  };

  // ── Durable subagent parent notifications ────────────────────────

  let notificationRetryTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleNotificationRetry = (): void => {
    if (notificationRetryTimer || stopNoticeWatch !== stopThisWatch) return;
    notificationRetryTimer = setTimeout(async () => {
      if (stopNoticeWatch !== stopThisWatch) return;
      try { await resolveUncertainNotifications(); }
      catch (error) { log("error", `handler: could not read whether subagent notices were delivered: ${error instanceof Error ? error.message : String(error)}`); }
      notificationRetryTimer = null;
      // An off-thread receipt read can finish after shutdown or replacement.
      if (stopNoticeWatch !== stopThisWatch) return;
      deliverReadyParentNotifications();
      deliverPendingBackgroundNotifications();
    }, 1_000);
    notificationRetryTimer.unref?.();
  };

  function deliverPendingBackgroundNotifications(): void {
    for (const { convId, completion, storing } of pendingBackgroundNotifications.values()) {
      if (!storing) void enqueueBackgroundTaskCompletion(convId, completion);
    }
  }

  /** Both the live runner and recovery may report a task while its queue write is in flight.
   * They share the acknowledgement. A refusal leaves the runner record for the next daemon. */
  function enqueueBackgroundTaskCompletion(convId: string, completion: BackgroundTaskCompletion): Promise<boolean> {
    const task = `${convId} ${completion.taskId}`;
    const storing = pendingBackgroundNotifications.get(task)?.storing;
    if (storing) return storing;
    const parent = convStore.getPolicyMetadata(convId);
    const shutdown = getDaemonShutdownMode();
    if (!parent || shutdown) {
      pendingBackgroundNotifications.delete(task);
      if (!parent) log("warn", `handler: dropping background task notification for missing conversation ${convId}`);
      return Promise.resolve(shutdown !== "restart");
    }

    const automation = { kind: "background_task_completion" as const, sourceId: completion.taskId };
    if (notifiedBackgroundTasks.has(task) || queuedEntriesFor(convId).some(message => (
      message.automation?.kind === automation.kind && message.automation.sourceId === automation.sourceId
    ))) {
      pendingBackgroundNotifications.delete(task);
      return Promise.resolve(true);
    }

    const ack = Promise.withResolvers<boolean>();
    pendingBackgroundNotifications.set(task, { convId, completion, storing: ack.promise });
    void convStore.pushQueuedMessage(
      convId,
      buildBackgroundTaskNotificationText(completion),
      "next-turn",
      undefined,
      parent.subagentMaxDepth ?? null,
      undefined,
      undefined,
      undefined,
      automation,
    ).then(() => {
      notifiedBackgroundTasks.add(task);
      pendingBackgroundNotifications.delete(task);
      ack.resolve(true);
      log("info", `queued durable background task completion notification ${completion.taskId} for ${convId}`);
    }, () => {
      pendingBackgroundNotifications.set(task, { convId, completion });
      ack.resolve(false);
      scheduleNotificationRetry();
    });
    return ack.promise;
  }

  const isParentNotificationQueued = (record: PendingSubagentNotification): boolean => (
    !!convStore.noticeInTrash(record.id) || queuedEntriesFor(record.parentConvId).some((message) => message.subagentNotificationId === record.id)
  );

  const queueReadyParentNotification = (record: PendingSubagentNotification): void => {
    convStore.pushQueuedMessage(
      record.parentConvId,
      record.text!,
      "next-turn",
      undefined,
      convStore.getPolicyMetadata(record.parentConvId)?.subagentMaxDepth ?? null,
      record.id,
      undefined,
      undefined,
      { kind: "subagent_completion", sourceId: record.childConvId },
    ).catch(() => scheduleNotificationRetry());
    log("info", `handler: queued durable subagent completion notification ${record.childConvId} -> parent ${record.parentConvId}`);
  };

  /**
   * A subagent woken after its task already reported has nobody waiting on
   * this turn: a message from its parent or a sibling, its own subagent's late
   * result, a finished background task, a wake. Report the turn to its parent
   * like a task (the turn's end completes the record), unless it was started
   * detached. Runs at turn admission, so every path that starts the turn (idle
   * delivery, a queued successor, the queue pump) is covered, and when such
   * input joins a running turn that nothing reports (drainNextTurnMessages).
   * A goal continuation starts a turn after the last one reported, so it
   * reports too; a restart notice carries on a turn already accounted for.
   */
  const relaySubagentFollowUp = (
    convId: string,
    automation: UserMessageAutomation,
    text: string,
    startedAt: number,
  ): void => {
    const policy = convStore.getPolicyMetadata(convId);
    const upstreamId = policy?.subagentPolicy?.parentConversationId;
    if (!policy || !upstreamId || upstreamId === convId || policy.subagentPolicy?.detached) return;
    if (!isQueuedObligation(automation) && automation.kind !== "goal_continuation") return;
    if (!convStore.getPolicyMetadata(upstreamId)) return;
    const asked = subagentQuestionSource(automation, text) === upstreamId;
    // A running record (its task, or an exo message's own record) already reports this turn.
    if (listPendingSubagentNotifications({ childConvId: convId, state: "running" }).length > 0) {
      // A later message from the parent joined the turn; the task's own prompt
      // (admitted with the record's start time) is not the parent asking.
      if (asked) markSubagentNotificationsAsked(convId, upstreamId, startedAt);
      return;
    }
    try {
      beginPendingSubagentNotification({ convId: upstreamId }, convId, text, startedAt, policy.subagentMaxDepth ?? null, true,
        followUpTrigger(automation, upstreamId), asked);
    } catch (err) {
      log("warn", `handler: could not relay follow-up of subagent ${convId} to ${upstreamId}: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (setSubagentActive(upstreamId, convId, true, {
      title: convStore.subagentTaskTitle(convId) || "Subagent task",
      startedAt,
    })) broadcastConversationUpdated(server, upstreamId);
  };

  /**
   * The owner typed into a subagent (or its turn resumes their prompt): the
   * child shows as working under its parent while the turn runs. The turn is
   * theirs, so nothing reports it; its end clears the entry like any turn's.
   */
  const trackOwnerSubagentTurn = (convId: string, startedAt: number): void => {
    const policy = convStore.getPolicyMetadata(convId);
    const upstreamId = policy?.subagentPolicy?.parentConversationId;
    if (!policy || !upstreamId || upstreamId === convId || policy.subagentPolicy?.detached) return;
    if (!convStore.getPolicyMetadata(upstreamId) || isSubagentActive(upstreamId, convId)) return;
    if (setSubagentActive(upstreamId, convId, true, {
      title: convStore.subagentTaskTitle(convId) || "Subagent task",
      startedAt,
    })) broadcastConversationUpdated(server, upstreamId);
  };

  /** Sends admitted but not yet accepted; a repeated completion must not resend or queue them. */
  const deliveringNotificationIds = new Set<string>();

  const deliverReadyParentNotifications = (childConvId?: string, parents?: ReadonlySet<string>): void => {
    for (const record of listPendingSubagentNotifications({ childConvId, state: "ready" })) {
      if (parents && !parents.has(record.parentConvId)) continue;
      if (deliveringNotificationIds.has(record.id)) continue;
      if (record.pendingReports?.length || mayHaveBeenDelivered(record.id) || pullingBackSubagentNotification(record.id)) {
        scheduleNotificationRetry();
        continue;
      }
      if (record.parentConvId === record.childConvId) {
        log("warn", `handler: dropping self-notification for ${record.childConvId}`);
        acknowledgeSubagentNotification(record.id);
        continue;
      }
      const parent = convStore.getPolicyMetadata(record.parentConvId);
      if (!parent) {
        log("warn", `handler: parent conversation ${record.parentConvId} not found for subagent ${record.childConvId}; keeping notification pending`);
        continue;
      }
      // Its parent's queue delivers it, also once that parent is idle.
      if (isParentNotificationQueued(record)) continue;
      // Undo restores the queued report before reporting results that
      // arrived during deletion. Keep those later results behind the edit.
      if (convStore.isStreaming(record.parentConvId) || (parents && convStore.getQueuedMessages(record.parentConvId, { forDispatch: true })
          .some(entry => entry.subagentNotificationId && isEditedQueuedNotice(entry)))) {
        queueReadyParentNotification(record);
        continue;
      }
      if (!hasConfiguredCredentials(parent.provider)) {
        log("info", `handler: deferring parent notification ${record.childConvId}; ${parent.provider} is not authenticated`);
        scheduleNotificationRetry();
        continue;
      }
      if (openAIAccountMutationInFlight && parent.provider === "openai") {
        log("info", `handler: deferring parent notification ${record.childConvId} while OpenAI account authentication is in progress`);
        scheduleNotificationRetry();
        continue;
      }

      log("info", `handler: sending durable subagent completion notification ${record.childConvId} -> parent ${record.parentConvId}`);
      deliveringNotificationIds.add(record.id);
      const startedAt = Date.now();
      void orchestrateSendMessage(
        server,
        null,
        undefined,
        record.parentConvId,
        record.text!,
        startedAt,
        buildOrchestrationCallbacks(record.parentConvId),
        undefined,
        {
          subagentMaxDepth: parent.subagentMaxDepth ?? null,
          subagentNotificationId: record.id,
          automation: { kind: "subagent_completion", sourceId: record.childConvId },
        },
      ).then(() => {
        deliveringNotificationIds.delete(record.id);
        // Preflight failures do not accept the user message and therefore leave
        // the durable record in place. Retry without duplicating accepted turns.
        if (listPendingSubagentNotifications().some((candidate) => candidate.id === record.id)) {
          notificationDeliveryFailed(record.id);
          scheduleNotificationRetry();
        }
      }).catch((err) => {
        deliveringNotificationIds.delete(record.id);
        notificationDeliveryFailed(record.id);
        const msg = err instanceof Error ? err.message : String(err);
        log("error", `handler: parent notification send failed for ${record.parentConvId}: ${msg}`);
        scheduleNotificationRetry();
      });
    }
  };

  const completeParentNotification = (childConvId: string, outcome: AssistantTurnOutcome): void => {
    // The turn's finalizer already did all of this; its starter resolves later,
    // after queued successors that may still be running or awaiting replay.
    if (outcome.notificationsSettled) return;
    // A detached task can be acknowledged while its conversation is still
    // loading. Its running notice is then the next daemon's only copy.
    if (outcome.shutdownRefused && getDaemonShutdownMode() === "restart") return;
    const related = listPendingSubagentNotifications({ childConvId });
    // A daemon stop ends every turn on purpose and schedules nothing for later:
    // no "stopped" notices (a restart's aborts stay running for replay instead).
    if (outcome.aborted && !outcome.watchdog && !outcome.daemonRestart && getDaemonShutdownMode() === "stop") {
      cancelRunningSubagentNotifications(childConvId, { keepHeld: true });
    }
    const reporting = related.some((record) => record.state === "running");
    settlePendingSubagentNotifications(childConvId, reporting && !outcome.aborted
      ? { ...outcome, pendingWork: describeSubagentPendingWork(childConvId), awaitsWake: childAwaitsWake(childConvId) }
      : outcome);
    if (!(outcome.aborted && outcome.daemonRestart)) {
      const parentIds = new Set(
        related.filter((record) => record.trackAsSubagent).map((record) => record.parentConvId),
      );
      const knownParent = getSubagentParentConversationId(childConvId);
      if (knownParent) parentIds.add(knownParent);
      // A held notice means the child is still working: it stays in its parent's Tasks.
      const holding = new Set(listPendingSubagentNotifications({ childConvId, state: "held" }).map((record) => record.parentConvId));
      for (const parentConvId of parentIds) {
        if (holding.has(parentConvId)) continue;
        if (setSubagentActive(parentConvId, childConvId, false)) {
          broadcastConversationUpdated(server, parentConvId);
        }
      }
    }
    deliverReadyParentNotifications(childConvId);
    // A turn nothing reported (the owner's) can end the wait a held notice is on.
    if (!reporting) scheduleHeldRelease(childConvId);
  };

  /**
   * Whether something will surely wake the child again soon: its own
   * subagents, a one-shot wake due within SUBAGENT_WAKE_SOON_MS, queued input,
   * or a report to it that is ready but not yet delivered (its subagent's, a
   * background task's).
   */
  const childAwaitsWake = (convId: string): boolean => subagentAwaitsWake(convId)
    || listPendingSubagentNotifications({ state: "ready" }).some(record => record.parentConvId === convId && !convStore.noticeCannotWake(record.id))
    || [...pendingBackgroundNotifications.values()].some((pending) => pending.convId === convId);

  /**
   * Send the held notices of children that stopped working without a new
   * turn: idle, with nothing left that will wake them soon (a wake or subagent
   * cancelled or aborted, queued input withdrawn, or only wakes hours away,
   * also on records an older daemon held for those). Never sends one twice: the
   * record leaves "held" before delivery, and a newer turn replaces it.
   */
  const releaseHeldNotifications = (childConvId?: string): void => {
    // A task-ended timeout can already be pending when this handler is stopped or replaced.
    if (stopNoticeWatch !== stopThisWatch || getDaemonShutdownMode() || !startup.recovered) return;
    const held = listPendingSubagentNotifications({ childConvId, state: "held" });
    if (held.some(record => record.pendingReports?.length && mayHaveBeenDelivered(record.id))) scheduleNotificationRetry();
    for (const convId of new Set(held.map((record) => record.childConvId))) {
      if (convStore.isStreaming(convId) || convStore.getActiveJob(convId) || hasPendingDeferredChronoSleep(convId)) continue;
      if (childAwaitsWake(convId)) continue;
      const released = releaseHeldSubagentNotifications(convId);
      log("info", `handler: releasing ${released.length} held subagent notice(s) for ${convId}; nothing will wake it soon`);
      for (const record of released) {
        if (record.trackAsSubagent && setSubagentActive(record.parentConvId, convId, false)) {
          broadcastConversationUpdated(server, record.parentConvId);
        }
      }
      deliverReadyParentNotifications(convId);
    }
  };

  // Deferred, so the event that ended a wait (a subagent's completion) has
  // queued or started what it wakes before the check runs.
  const scheduledHeldReleases = new Set<string>();
  const scheduleHeldRelease = (convId: string): void => {
    if (scheduledHeldReleases.has(convId)) return;
    if (listPendingSubagentNotifications({ childConvId: convId, state: "held" }).length === 0) return;
    scheduledHeldReleases.add(convId);
    const timer = setTimeout(() => {
      scheduledHeldReleases.delete(convId);
      releaseHeldNotifications(convId);
    }, heldReleaseDelayMs);
    timer.unref?.();
  };
  // Waits that end without any event here (a wake cancelled, queued input
  // withdrawn) and held notices restored at boot are found by a sweep. One
  // handler runs per daemon; a newer one (tests) takes these over.
  stopNoticeWatch?.();
  const stopTaskWatch = onConversationTaskEnded((ownerId) => scheduleHeldRelease(ownerId));
  const stopReceiptWatch = onHeldSubagentReceipt(({ trackAsSubagent, parentConvId, childConvId }) => {
    if (trackAsSubagent && canFinishSubagentAdmission(childConvId, undefined) && !hasPendingDeferredChronoSleep(childConvId)
      && setSubagentActive(parentConvId, childConvId, false)) broadcastConversationUpdated(server, parentConvId);
  });
  const heldSweep = setInterval(() => releaseHeldNotifications(), heldSweepMs);
  heldSweep.unref?.();
  const stopThisWatch = () => {
    stopTaskWatch();
    stopReceiptWatch();
    clearInterval(heldSweep);
    if (notificationRetryTimer) clearTimeout(notificationRetryTimer);
  };
  stopNoticeWatch = stopThisWatch;

  const retargetParentNotifications = (childConvId: string, fromParentId: string, toParentId: string, subagentMaxDepth: number | null): number => {
    const moved = retargetSubagentNotifications(childConvId, fromParentId, toParentId, subagentMaxDepth, deliveringNotificationIds);
    const movedIds = new Set(moved.map((record) => record.id));
    // A ready notice already waiting in the old parent's queue goes to the new one instead.
    const queuedInOld = queuedEntriesFor(fromParentId).filter((entry) => entry.subagentNotificationId && movedIds.has(entry.subagentNotificationId));
    if (queuedInOld.length > 0) convStore.removeQueuedMessagesById(queuedInOld.map((entry) => entry.id));
    deliverReadyParentNotifications(childConvId);
    return moved.length;
  };

  const notificationRuntime = {
    begin: beginPendingSubagentNotification,
    complete: completeParentNotification,
    deliverReady: deliverReadyParentNotifications,
    noticeRefused(id: string, outcome: Pick<AssistantTurnOutcome, "error" | "retryableAdmission">) {
      if (isRetryableRefusal(outcome) || convStore.queuedMessageEdit(id)) return;
      const entry = convStore.getQueuedMessageById(id);
      if (entry) holdEditedNotice(entry, outcome.error ?? "unknown error");
    },
    relayFollowUp: relaySubagentFollowUp,
    trackOwnerTurn: trackOwnerSubagentTurn,
    releaseHeld: releaseHeldNotifications,
    retarget: retargetParentNotifications,
  };
  registerSubagentNotificationRuntime(server, notificationRuntime);

  exocortexRuntime = createExocortexToolRuntime({
    server,
    runTurn: (convId, text, maxDepth, startedAt, automation, resumedQuestion, onUserMessageCommitted) => {
      const turn = startup.start(() => orchestrateSendMessage(
        server,
        null,
        undefined,
        convId,
        text,
        startedAt,
        buildOrchestrationCallbacks(convId),
        undefined,
        { subagentMaxDepth: maxDepth, automation, resumedQuestion, onUserMessageCommitted },
      ));
      maybeStartAutoTitleGeneration(convId);
      return turn;
    },
    beginParentNotification: notificationRuntime.begin,
    recordStreamStop: convId => acceptStreamStop({ type: "abort", convId, reason: "user" }),
    cancelDeferredTaskReplays,
    completeParentNotification: notificationRuntime.complete,
    retargetNotifications: notificationRuntime.retarget,
    cannotStart: (provider) => {
      const shutdownMode = getDaemonShutdownMode();
      if (shutdownMode) return `Cannot start a subagent while the daemon is shutting down (${shutdownMode}).`;
      return provider === "openai" && openAIAccountMutationInFlight
        ? "Cannot start or change an OpenAI conversation while account authentication is still in progress."
        : null;
    },
  });

  // ── Compact conversation payload helpers ─────────────────────────

  interface ConversationLoadMetrics {
    snapshot: Partial<convStore.RenderSnapshotDiagnostics>;
    compactMs: number;
    paginateMs: number;
    sendMs: number;
    responseBytes: number;
    responseEntries: number;
    historyTotalEntries: number;
  }

  const createConversationLoadMetrics = (): ConversationLoadMetrics => ({
    snapshot: {},
    compactMs: 0,
    paginateMs: 0,
    sendMs: 0,
    responseBytes: 0,
    responseEntries: 0,
    historyTotalEntries: 0,
  });

  const sendCompactHistoryUpdated = (convId: string, resetHistoryWindow = false): boolean => {
    const data = getRenderSnapshot(convId);
    if (!data) return false;
    const events = buildHistoryUpdatedEvents(data, { resetHistoryWindow });
    const capabilitySender = (server as DaemonServer & {
      sendHistoryUpdatedToSubscribers?: DaemonServer["sendHistoryUpdatedToSubscribers"];
    }).sendHistoryUpdatedToSubscribers;
    if (capabilitySender) capabilitySender.call(server, convId, events.legacy, events.paginated);
    else server.sendToSubscribers(convId, events.legacy); // safe compatibility fallback for minimal test doubles
    return true;
  };

  /**
   * Clients that understand partial AI entries receive byte-bounded windows;
   * ones that fold turns and can fetch elided blocks, without the folded work.
   */
  const historyWindowOptions = (target: ConnectedClient, convId: string, folded = false): HistoryWindowOptions => ({
    ...(target.capabilities?.has("history-block-pagination") ? { byteBudget: HISTORY_PAGE_BYTE_BUDGET } : {}),
    ...(folded && target.capabilities?.has("history-folded-elision")
      ? { elideFoldedWork: true, chatRanges: target.capabilities.has("history-chat-ranges"), ...(convStore.hasRunningTurn(convId) ? { turnRunning: true } : {}) }
      : {}),
  });

  /** How a page goes out: delta-encoded and sent, or with `build` handed back whole (history_push). */
  interface PageEmit {
    chatPreview?: boolean;
    chatViewport?: HistoryViewport;
    throughUserIndex?: number;
    /** The client's copy of the live blocks: pendingAI goes against it. */
    liveBase?: LiveBlocksBase;
    rememberLive?: (next: LiveBlocksBase) => void;
    copySeq?: number;
    build?: boolean;
    /** The daemon's record of the client's copy (baseCopy): the page goes against it instead of cachedEntryHashes. */
    fromCopy?: { seq: number; page: PageBase; remember?: (next: PageBase) => void };
    /** The entries come from this read (stored-reads.ts), after the pinned ones. */
    whole?: StoredRead<WholeDisplayHead>;
    /** The page as read in a worker (readPagesAhead). */
    read?: PageRead | null;
    /** The page before the one `rev` was sent with, of the same snapshot. */
    older?: { answer: PageAnswer; rev: string | undefined };
  }

  /** How `target` gets the newest page of a chat. */
  const openingWindow = (target: ConnectedClient, convId: string, turns: number | undefined, viewport: HistoryViewport | undefined) => {
    const options = historyWindowOptions(target, convId, viewport?.folded === true);
    // A byte-budgeted client's viewport sizes the window in rendered rows.
    if (viewport && options.byteBudget !== undefined) {
      // A client that shows owner chats as the chat sends chat for every open; only an owner chat is shown so.
      options.viewport = viewport.chat && !(ownerChatEnabled() && convStore.hasOwnerChatShape(convId))
        ? { ...viewport, chat: false }
        : viewport;
      if (viewport.folded) options.isOwnSubagent = convStore.ownSubagentTest(convId);
      turns = MAX_HISTORY_REQUEST_TURNS;
    }
    return { turns: turns ?? INITIAL_HISTORY_TURNS, options };
  };

  /** How `target` gets a page that ends before the newest one, or before what it has. */
  const olderWindow = (target: ConnectedClient, convId: string, folded: boolean, emit: PageEmit): HistoryWindowOptions => {
    const options = historyWindowOptions(target, convId, folded);
    options.throughUserIndex = emit.throughUserIndex;
    if (emit.chatViewport?.chat && options.elideFoldedWork && options.byteBudget !== undefined
        && ownerChatEnabled() && convStore.hasOwnerChatShape(convId)) {
      options.viewport = emit.chatViewport;
      // Older pages cannot contain the live tail.
      options.turnRunning = false;
    }
    return options;
  };

  /** The pages an open or a load of older history will send, read in a worker; null when the store has none for it. */
  const readPagesFor = async (client: ConnectedClient, cmd: LoadConversationCommand | LoadConversationHistoryCommand): Promise<PageRead | null> => {
    const { convId } = cmd;
    if (cmd.type === "load_conversation_history") {
      if (!isValidHistoryPageRequest(cmd)) return null;
      const options = olderWindow(client, convId, cmd.folded === true, olderEmit(cmd));
      return convStore.readPagesAhead({ id: convId, first: pageRequest(cmd.turns, cmd.beforeEntryIndex, { ...options, beforeBlockIndex: cmd.beforeBlockIndex ?? 0 }) });
    }
    if (cmd.turns === undefined ? !client.capabilities?.has("history-pagination") : !isValidHistoryTurns(cmd.turns)) return null;
    if (cmd.viewport !== undefined && !isValidHistoryViewport(cmd.viewport)) return null;
    return readNewestPages(client, convId, cmd.turns, cmd.viewport, isValidInitialBackfill(cmd.initialBackfill) ? cmd.initialBackfill.turns : undefined);
  };
  const readNewestPages = (client: ConnectedClient, convId: string, turns: number | undefined, viewport: HistoryViewport | undefined, backfillTurns: number | undefined, attempts?: number): Promise<PageRead | null> => {
    const newest = openingWindow(client, convId, turns, viewport);
    return convStore.readPagesAhead({
      id: convId,
      first: pageRequest(newest.turns, undefined, newest.options),
      ...(backfillTurns ? { older: pageRequest(backfillTurns, undefined,
        olderWindow(client, convId, viewport?.folded === true, { chatViewport: viewport })) } : {}),
    }, attempts);
  };
  const isValidHistoryTurns = (turns: number) => Number.isSafeInteger(turns) && turns >= 1 && turns <= MAX_HISTORY_REQUEST_TURNS;
  const isValidHistoryPageRequest = ({ beforeEntryIndex, beforeBlockIndex = 0, turns }: LoadConversationHistoryCommand) =>
    Number.isSafeInteger(beforeEntryIndex) && beforeEntryIndex >= 0 && Number.isSafeInteger(beforeBlockIndex) && beforeBlockIndex >= 0
    && Number.isSafeInteger(turns) && turns >= 1 && turns <= 100;
  const olderEmit = (cmd: LoadConversationHistoryCommand): PageEmit => ({
    chatViewport: isValidHistoryViewport(cmd.viewport) && cmd.viewport.chat && cmd.viewport.folded ? cmd.viewport : undefined,
    throughUserIndex: Number.isSafeInteger(cmd.throughUserIndex) && cmd.throughUserIndex! >= 0 ? cmd.throughUserIndex : undefined,
  });

  // A retry can replace a call at the very same offset in the same turn.
  // Pending snapshots share the actual result block until it is replaced.
  const liveOutputs = new WeakMap<Block, string>();
  const liveOutputRef = (block: Block) => {
    let ref = liveOutputs.get(block);
    if (!ref) liveOutputs.set(block, ref = `~${randomUUID()}`);
    return ref;
  };

  /** A running turn's live part as `target` takes it: history-push clients get it without tool output, with its status rows. */
  const livePayload = (target: ConnectedClient, convId: string, pending: AIMessagePayload): AIMessagePayload => {
    if (!target.capabilities?.has("history-push")) return pending;
    return {
      blocks: pending.blocks.map(block => block.type === "tool_result"
        ? { ...block, output: "", outputRef: liveOutputRef(block) }
        : block),
      ...(pending.blockOffset !== undefined ? { blockOffset: pending.blockOffset } : {}),
      metadata: pending.metadata,
      compactionStartedAt: convStore.getContextCompactionStartedAt(convId) ?? null,
      connectionWaitStartedAt: convStore.getConnectionWaitStartedAt(convId) ?? null,
      connectionWaitLabel: convStore.getConnectionWaitLabel(convId) ?? null,
    };
  };

  /** Live blocks against a client's copy of them. */
  const liveAgainst = (payload: AIMessagePayload, base: LiveBlocksBase | null | undefined, remember?: PageEmit["rememberLive"]): AIMessagePayload => {
    const encoded = encodeLiveBlocks(payload.blocks, base ?? undefined, remember);
    return encoded ? { ...payload, blocks: encoded.blocks, blocksBase: encoded.delta } : payload;
  };

  const emitPage = (target: ConnectedClient, event: HistoryResponse, cachedEntryHashes: string[] | undefined, measure: boolean, emit: PageEmit): number => {
    if (emit.build) return 0;
    const wire = event.type === "conversation_loaded" && event.pendingAI && emit.liveBase
      ? { ...event, pendingAI: liveAgainst(event.pendingAI, emit.liveBase, emit.rememberLive) }
      : event;
    return server.sendTo(target, emit.fromCopy
      ? { ...encodePagePush(wire, emit.fromCopy.page, emit.fromCopy.remember), baseCopy: emit.fromCopy.seq }
      : encodeHistoryDelta(wire, cachedEntryHashes), measure);
  };

  const sendCompactConversationLoaded = (
    target: ConnectedClient,
    convId: string,
    reqId?: string,
    turns?: number,
    metrics?: ConversationLoadMetrics,
    cachedEntryHashes?: string[],
    viewport?: HistoryViewport,
    initialBackfillReqId?: string,
    emit: PageEmit = {},
  ) => {
    const paginated = target.capabilities?.has("history-pagination") || turns !== undefined;
    const { turns: pageTurns, options: windowOptions } = openingWindow(target, convId, turns, viewport);
    if (paginated) {
      const snapshotDiagnostics: Partial<convStore.RenderSnapshotDiagnostics> | undefined = metrics ? {} : undefined;
      const page = convStore.getStoredDisplayPage(convId, pageTurns, undefined, snapshotDiagnostics, windowOptions, emit.read ?? undefined);
      if (page) {
        const queued = target.capabilities?.has("queue-image-reuse") ? [] : convStore.listQueuedMessages(page.convId);
        const summary = convStore.getSummary(page.convId);
        const responseEntries = [...page.pinnedEntries, ...page.entries];
        const sendStartedAt = metrics ? performance.now() : 0;
        const btw = btwManager.getSnapshot(page.convId);
        const pending = convStore.getPendingStreamSnapshot(page.convId);
        const full: ConversationLoadedEvent = {
          type: "conversation_loaded",
          reqId,
          convId: page.convId,
          provider: summary?.provider ?? page.provider,
          model: summary?.model ?? page.model,
          effort: summary?.effort ?? page.effort,
          fastMode: summary?.fastMode ?? page.fastMode,
          entries: voiceHistory(responseEntries),
          historyStartIndex: page.startIndex,
          ...(page.startBlockIndex > 0 ? { historyStartBlockIndex: page.startBlockIndex } : {}),
          historyStartUserIndex: page.startUserIndex,
          historyTotalEntries: page.totalEntries,
          hasOlderHistory: page.hasOlder,
          ...(initialBackfillReqId && page.hasOlder ? { initialBackfillReqId } : {}),
          historyRev: convStore.getHistoryRev(page.convId),
          ...(emit.copySeq !== undefined ? { copySeq: emit.copySeq } : {}),
          ...(pending ? {
            pendingAI: livePayload(target, page.convId, {
              blocks: pending.blocks,
              blockOffset: pending.blockOffset,
              metadata: pending.metadata,
            }),
          } : {}),
          contextTokens: page.contextTokens,
          toolOutputsIncluded: false,
          queuedMessages: queued.length > 0 ? queued : undefined,
          goal: summary?.goal ?? null,
          btw,
        };
        const preview = emit.chatPreview && !windowOptions.chatRanges && windowOptions.viewport?.chat && windowOptions.viewport.folded
          && !emit.build && !emit.fromCopy && !emit.liveBase && !cachedEntryHashes?.length
          ? chatPreview(full) : null;
        const previewBytes = preview ? server.sendTo(target, preview, metrics !== undefined) : 0;
        const responseBytes = emitPage(target, full, cachedEntryHashes, metrics !== undefined, emit) + previewBytes;
        if (metrics) {
          metrics.snapshot = snapshotDiagnostics ?? {};
          metrics.compactMs = 0;
          metrics.paginateMs = 0;
          metrics.sendMs = performance.now() - sendStartedAt;
          metrics.responseBytes = typeof responseBytes === "number" ? responseBytes : 0;
          metrics.responseEntries = responseEntries.length;
          metrics.historyTotalEntries = page.totalEntries;
        }
        return {
          convId: page.convId,
          btwSessionId: btw?.sessionId ?? null,
          olderCursor: page.hasOlder ? { beforeEntryIndex: page.startIndex, beforeBlockIndex: page.startBlockIndex } : null,
          full,
        };
      }
    }

    // Tool-result bodies are fetched separately only when the TUI expands them.
    const snapshotDiagnostics: Partial<convStore.RenderSnapshotDiagnostics> | undefined = metrics ? {} : undefined;
    const data = emit.whole ? convStore.wholeDisplaySnapshot(convId, emit.whole.head) : getRenderSnapshot(convId, snapshotDiagnostics);
    if (!data) return null;
    const compactStartedAt = metrics ? performance.now() : 0;
    const compactData = compactHistoryImages(data);
    const compactMs = metrics ? performance.now() - compactStartedAt : 0;
    const paginateStartedAt = metrics ? performance.now() : 0;
    const page = paginated ? pageDisplayHistory(compactData.entries, pageTurns, undefined, windowOptions) : null;
    const paginateMs = metrics ? performance.now() - paginateStartedAt : 0;
    const queued = target.capabilities?.has("queue-image-reuse") ? [] : convStore.listQueuedMessages(data.convId);
    const summary = convStore.getSummary(data.convId);
    const responseEntries = page ? [...page.pinnedEntries, ...page.entries] : compactData.entries;
    const sendStartedAt = metrics ? performance.now() : 0;
    const btw = btwManager.getSnapshot(data.convId);
    const full: ConversationLoadedEvent = {
      type: "conversation_loaded",
      reqId,
      convId: compactData.convId,
      provider: compactData.provider,
      model: compactData.model,
      effort: compactData.effort,
      fastMode: compactData.fastMode,
      entries: voiceHistory(responseEntries),
      ...(page ? {
        historyStartIndex: page.startIndex,
        ...(page.startBlockIndex > 0 ? { historyStartBlockIndex: page.startBlockIndex } : {}),
        historyStartUserIndex: page.startUserIndex,
        historyTotalEntries: page.totalEntries,
        hasOlderHistory: page.hasOlder,
        ...(initialBackfillReqId && page.hasOlder ? { initialBackfillReqId } : {}),
      } : {}),
      historyRev: convStore.getHistoryRev(compactData.convId),
      ...(emit.copySeq !== undefined ? { copySeq: emit.copySeq } : {}),
      ...(compactData.pendingAI ? { pendingAI: livePayload(target, compactData.convId, compactData.pendingAI) } : {}),
      contextTokens: compactData.contextTokens,
      toolOutputsIncluded: compactData.toolOutputsIncluded,
      queuedMessages: queued.length > 0 ? queued : undefined,
      goal: summary?.goal ?? null,
      btw,
    };
    if (emit.whole) void server.sendRead(target, full, "entries", emit.whole);
    const responseBytes = emit.whole ? 0 : emitPage(target, full, cachedEntryHashes, metrics !== undefined, emit);
    if (metrics) {
      metrics.snapshot = snapshotDiagnostics ?? {};
      metrics.compactMs = compactMs;
      metrics.paginateMs = paginateMs;
      metrics.sendMs = performance.now() - sendStartedAt;
      metrics.responseBytes = typeof responseBytes === "number" ? responseBytes : 0;
      metrics.responseEntries = responseEntries.length;
      metrics.historyTotalEntries = page?.totalEntries ?? compactData.entries.length;
    }
    return {
      convId: data.convId,
      btwSessionId: btw?.sessionId ?? null,
      olderCursor: page?.hasOlder ? { beforeEntryIndex: page.startIndex, beforeBlockIndex: page.startBlockIndex } : null,
      full,
    };
  };

  const sendCompactConversationHistory = (
    target: ConnectedClient,
    convId: string,
    beforeEntryIndex: number,
    beforeBlockIndex: number,
    turns: number,
    reqId?: string,
    requestSource?: "initial-backfill" | "viewport",
    metrics?: ConversationLoadMetrics,
    cachedEntryHashes?: string[],
    folded = false,
    emit: PageEmit = {},
  ): ConversationHistoryLoadedEvent | null => {
    const windowOptions: HistoryWindowOptions = { ...olderWindow(target, convId, folded, emit), beforeBlockIndex };
    {
      const snapshotDiagnostics: Partial<convStore.RenderSnapshotDiagnostics> | undefined = metrics ? {} : undefined;
      const page = (emit.older && pageFor(emit.older.answer, pageRequest(turns, beforeEntryIndex, windowOptions)))
        ?? convStore.getStoredDisplayPage(convId, turns, beforeEntryIndex, snapshotDiagnostics, windowOptions, emit.read ?? undefined);
      if (page) {
        const sendStartedAt = metrics ? performance.now() : 0;
        const full: ConversationHistoryLoadedEvent = {
          type: "conversation_history_loaded",
          reqId,
          convId,
          requestSource,
          entries: voiceHistory(page.entries),
          historyStartIndex: page.startIndex,
          ...(page.startBlockIndex > 0 ? { historyStartBlockIndex: page.startBlockIndex } : {}),
          historyStartUserIndex: page.startUserIndex,
          historyEndIndex: page.endIndex,
          ...(page.endBlockIndex > 0 ? { historyEndBlockIndex: page.endBlockIndex } : {}),
          historyTotalEntries: page.totalEntries,
          hasOlderHistory: page.hasOlder,
          historyRev: emit.older ? emit.older.rev : convStore.getHistoryRev(convId),
        };
        const responseBytes = emitPage(target, full, cachedEntryHashes, metrics !== undefined, emit);
        if (metrics) {
          metrics.snapshot = snapshotDiagnostics ?? {};
          metrics.compactMs = 0;
          metrics.paginateMs = 0;
          metrics.sendMs = performance.now() - sendStartedAt;
          metrics.responseBytes = typeof responseBytes === "number" ? responseBytes : 0;
          metrics.responseEntries = page.entries.length;
          metrics.historyTotalEntries = page.totalEntries;
        }
        return full;
      }
    }

    const snapshotDiagnostics: Partial<convStore.RenderSnapshotDiagnostics> | undefined = metrics ? {} : undefined;
    const data = getRenderSnapshot(convId, snapshotDiagnostics);
    if (!data) return null;
    const compactStartedAt = metrics ? performance.now() : 0;
    const compactData = compactHistoryImages(data);
    const compactMs = metrics ? performance.now() - compactStartedAt : 0;
    const paginateStartedAt = metrics ? performance.now() : 0;
    const page = pageDisplayHistory(compactData.entries, turns, beforeEntryIndex, windowOptions);
    const paginateMs = metrics ? performance.now() - paginateStartedAt : 0;
    const sendStartedAt = metrics ? performance.now() : 0;
    const full: ConversationHistoryLoadedEvent = {
      type: "conversation_history_loaded",
      reqId,
      convId,
      requestSource,
      entries: voiceHistory(page.entries),
      historyStartIndex: page.startIndex,
      ...(page.startBlockIndex > 0 ? { historyStartBlockIndex: page.startBlockIndex } : {}),
      historyStartUserIndex: page.startUserIndex,
      historyEndIndex: page.endIndex,
      ...(page.endBlockIndex > 0 ? { historyEndBlockIndex: page.endBlockIndex } : {}),
      historyTotalEntries: page.totalEntries,
      hasOlderHistory: page.hasOlder,
      historyRev: convStore.getHistoryRev(convId),
    };
    const responseBytes = emitPage(target, full, cachedEntryHashes, metrics !== undefined, emit);
    if (metrics) {
      metrics.snapshot = snapshotDiagnostics ?? {};
      metrics.compactMs = compactMs;
      metrics.paginateMs = paginateMs;
      metrics.sendMs = performance.now() - sendStartedAt;
      metrics.responseBytes = typeof responseBytes === "number" ? responseBytes : 0;
      metrics.responseEntries = page.entries.length;
      metrics.historyTotalEntries = page.totalEntries;
    }
    return full;
  };

  // ── Watched copies: records and updates ──────────────────────────

  /** Start (or restart) keeping `client`'s copy of `convId` current; the least recently watched beyond the limit stop. */
  function watchCopy(client: ConnectedClient, convId: string, record: CopyRecord): void {
    let records = copyRecords.get(client);
    if (!records) copyRecords.set(client, records = new Map());
    records.delete(convId);
    records.set(convId, record);
    while (records.size > MAX_WATCHED_COPIES) {
      const oldest = records.keys().next().value!;
      records.delete(oldest);
      server.sendTo(client, { type: "history_push", convId: oldest, unwatched: true });
    }
  }

  function flushHistoryPushes(): void {
    historyPushTimer = null;
    const dirty = [...dirtyHistoryPushes];
    dirtyHistoryPushes.clear();
    for (const [client, records] of copyRecords) {
      if (client.socket?.destroyed) {
        copyRecords.delete(client);
        continue;
      }
      for (const convId of dirty) {
        const record = records.get(convId);
        // An open conversation's events follow it; leaving it marks it again.
        if (record && !client.subscriptions?.has(convId)) pushCopyUpdate(client, records, convId, record);
      }
    }
  }

  /** The pages of watched copies are read one after another: an open waits for one of them at most. */
  let copyReads = Promise.resolve();

  /**
   * Bring one watched copy up to date: now when its page is the same, else
   * once a save under way is stored and the page reader has the new one. A
   * chat that changes meanwhile is pushed once, as it is by then.
   */
  function pushCopyUpdate(client: ConnectedClient, records: Map<string, CopyRecord>, convId: string, record: CopyRecord): void {
    if (!convStore.hasConversation(convId) || isHiddenConversation(convId) || convStore.getHistoryRev(convId) === record.rev) {
      return sendCopyUpdate(client, records, convId, record);
    }
    if (record.waitsForPage) return;
    record.waitsForPage = true;
    // Opened again, an open's events follow it, and leaving it marks it again.
    const gone = () => client.socket?.destroyed || records.get(convId) !== record || client.subscriptions?.has(convId);
    const update = async () => {
      record.waitsForPage = false;
      if (gone()) return;
      const { turns, viewport, backfillTurns } = record.request;
      const read = convStore.saving(convId) ? undefined : await readNewestPages(client, convId, turns, viewport, backfillTurns, 1);
      const older = await read?.stored?.older ?? null;
      if (gone()) return;
      if (read === undefined || (read && (convStore.saving(convId) || !(read.failed || convStore.isCurrentRead(convId, read))))) return markHistoryPushDirty(convId);
      job("history_push page", () => sendCopyUpdate(client, records, convId, record, read, older));
    };
    // The save is waited for outside the queue: a slow one holds up no other chat's update.
    void convStore.saved(convId).catch(() => {}).then(() => {
      copyReads = copyReads.then(update).catch(error => log("warn", `handler: updating a client's copy of ${convId} failed: ${error instanceof Error ? error.message : String(error)}`));
    });
  }

  /**
   * Send what changed: the page against the last one sent, the live blocks
   * against theirs. A copy the client has just left is confirmed current too
   * when nothing did (it followed events until then).
   */
  function sendCopyUpdate(client: ConnectedClient, records: Map<string, CopyRecord>, convId: string, record: CopyRecord, read: PageRead | null = null, older: PageAnswer | null = null): void {
    const unwatch = () => {
      records.delete(convId);
      server.sendTo(client, { type: "history_push", convId, unwatched: true });
    };
    if (!convStore.hasConversation(convId) || isHiddenConversation(convId)) return unwatch();
    const push: HistoryPushEvent = { type: "history_push", convId, base: record.seq };
    let live: AIMessagePayload | null;
    const previous = copyBase(record);
    const rev = convStore.getHistoryRev(convId);
    if (rev !== record.rev) {
      const { turns, viewport, backfillTurns } = record.request;
      const built = sendCompactConversationLoaded(client, convId, undefined, turns, undefined, undefined, viewport, backfillTurns ? "push" : undefined, { build: true, read });
      if (!built) return unwatch();
      const { pendingAI, initialBackfillReqId: _backfill, ...page } = built.full;
      push.loaded = encodePagePush(page, record.page, next => { record.page = next; });
      // The backfill from the same snapshot, as an open would follow it with.
      const backfill = backfillTurns && built.olderCursor
        ? sendCompactConversationHistory(client, convId, built.olderCursor.beforeEntryIndex, built.olderCursor.beforeBlockIndex,
          backfillTurns, undefined, "initial-backfill", undefined, undefined, viewport?.folded === true, { build: true, chatViewport: viewport, ...(older ? { older: { answer: older, rev } } : {}) })
        : null;
      if (backfill) {
        let next = record.backfill ?? pageBase(backfill.entries);
        const delta = record.backfill ? encodePagePush(backfill, record.backfill, base => { next = base; }) : backfill;
        const cursors = backfillCursorsOf(backfill);
        // Older history rarely changes with a round: an unchanged backfill is not sent again.
        if (!record.backfill || cursors !== record.backfillCursors || next.hashes.join() !== record.backfill.hashes.join()) {
          push.backfill = delta;
          record.backfill = next;
          record.backfillCursors = cursors;
        }
      } else if (record.backfill) {
        push.backfill = null;
        record.backfill = null;
      }
      push.rev = record.rev = rev;
      live = pendingAI ?? null;
    } else {
      const pending = convStore.getPendingStreamSnapshot(convId);
      live = pending ? livePayload(client, convId, { blocks: pending.blocks, blockOffset: pending.blockOffset, metadata: pending.metadata }) : null;
    }
    let described: LiveBlocksBase | null = null;
    const encoded = live ? liveAgainst(live, record.live, next => { described = next; }) : null;
    const liveKey = liveKeyOf(live, described);
    if (liveKey !== record.liveKey) {
      push.live = encoded;
      record.live = described;
      record.liveKey = liveKey;
    }
    if (!record.left && !push.loaded && push.live === undefined) return;
    record.left = false;
    record.previous = previous;
    push.copySeq = record.seq = nextCopySeq++;
    server.sendTo(client, push);
  }

  const sendGoalUpdated = (convId: string, reqId: string | undefined, message?: string) => {
    const goal = convStore.getIndexedSummary(convId)?.goal ?? null;
    server.sendToSubscribers(convId, { type: "goal_updated", reqId, convId, goal, message });
    broadcastConversationUpdated(server, convId);
    return goal;
  };

  const broadcastSidebarUndoResult = async (
    target: ConnectedClient,
    reqId: string | undefined,
    result: convStore.UndoDeleteResult | convStore.AsyncUndoDeleteResult | null,
    emptyMessage: string,
    previousSidebarState: SidebarState,
  ): Promise<void> => {
    const broadcastUndoPatch = async (restoredIds?: string[]) => {
      broadcastSidebarStatePatch(previousSidebarState);
      // A broadcast could belong to another client's change. Confirm this
      // request after its patch, without waiting for restored child reports.
      if (reqId !== undefined) server.sendTo(target, { type: "ack", reqId });
      // Deleting a parent clears its queue. Retry its outstanding notices
      // using the actual restore result: concurrent undo and redo commands
      // may have captured the same sidebar snapshot.
      if (!restoredIds?.length) return;
      const restored = new Set(restoredIds);
      // Queue admission may have saved the prompt before deletion stopped
      // the turn short of acknowledgement. Use the same check as on restart.
      const ids = new Set(listPendingSubagentNotifications({ state: "ready" })
        .filter(record => restored.has(record.parentConvId) && !deliveringNotificationIds.has(record.id))
        .map(record => record.id));
      // The edited queue row can outlive its original retry record.
      for (const id of convStore.trashedNoticeIds(restored)) ids.add(id);
      if (!ids.size) return;
      for (const id of ids) notificationDeliveryFailed(id);
      try { await resolveUncertainNotifications(ids); }
      catch (error) {
        log("error", `handler: could not check restored parent notices: ${error}`);
        scheduleNotificationRetry();
      }
      deliverReadyParentNotifications(undefined, restored);
    };
    if (result?.type === "conversation") {
      const summary = convStore.getSummary(result.conversation.id);
      if (summary) {
        server.broadcast({ type: "conversation_restored", reqId, summary });
        return broadcastUndoPatch([result.conversation.id]);
      }
    } else if (result?.type === "conversations") {
      for (const conv of result.conversations) {
        const summary = convStore.getSummary(conv.id);
        if (summary) server.broadcast({ type: "conversation_restored", reqId, summary });
      }
      return broadcastUndoPatch(result.conversations.map(conv => conv.id));
    } else if (result?.type === "sidebar_state") {
      for (const convId of result.deletedConvIds ?? []) {
        server.broadcast({ type: "conversation_deleted", convId });
      }
      for (const convId of result.updatedConvIds ?? []) {
        broadcastConversationUpdated(server, convId);
      }
      for (const update of result.folderInstructions ?? []) {
        server.broadcast({ type: "folder_instructions_updated", reqId, folderId: update.folderId, text: update.text });
        for (const convId of convStore.listFolderConversationIds(update.folderId)) {
          broadcastConversationHistoryUpdated(server, convId);
        }
      }
      return broadcastUndoPatch(result.restoredConvIds);
    }

    server.sendTo(target, { type: "error", reqId, message: emptyMessage });
  };

  const isSafeClientConversationId = (id: string): boolean => /^\d+-[a-z0-9]{6}$/.test(id);
  // App registration and draft insertion precede creation of the chat itself.
  const conversationIdTaken = (id: string): boolean => convStore.hasConversation(id) || convStore.hasDeletedConversation(id)
    || isAppConversation(id) || convStore.hasQueuedDraftConversation(id);

  // ── Daemon-owned queue scheduler ──────────────────────────────────

  let queuePumpTimer: ReturnType<typeof setTimeout> | null = null;
  let queuePumpAt = 0;
  const schedulerGeneration = ++queueSchedulerGeneration;
  const dispatchingQueueIds = new Set<string>();
  const dispatchingConversationIds = new Set<string>();
  /**
   * `/queue` is one global FIFO, so accepting/removing its head from durable
   * storage must not release the next entry while the accepted turn streams.
   * The per-entry dispatch set cannot provide that gate after removal because
   * the new head has a different id.
   */
  let globalIdleDispatchInFlight = false;
  const queueRetryAfter = new Map<string, number>();
  /** Re-check timed entries at least this often so wall-clock jumps (suspend/resume) cannot strand them. */
  const QUEUE_DELAY_MAX_TIMER_MS = 60_000;

  const scheduleQueuePump = (delayMs = queuePumpDelayMs): void => {
    if (schedulerGeneration !== queueSchedulerGeneration || getDaemonShutdownMode()) return;
    const pumpAt = Date.now() + delayMs;
    if (queuePumpTimer) {
      // A long timed-queue wake must not hold back an earlier readiness pump.
      if (queuePumpAt <= pumpAt) return;
      clearTimeout(queuePumpTimer);
    }
    queuePumpAt = pumpAt;
    queuePumpTimer = setTimeout(() => {
      queuePumpTimer = null;
      if (schedulerGeneration !== queueSchedulerGeneration) return;
      job("deliver queued messages", pumpQueuedMessages);
    }, delayMs);
  };

  /** Due time of a timed `/queue <duration>` entry, or null for idle-wait and stream entries. */
  const queueDelayDueAt = (entry: import("./message-queue").QueuedMessage): number | null => (
    entry.source === "global-idle" && entry.waitTarget?.type === "delay"
      ? entry.createdAt + entry.waitTarget.delayMs
      : null
  );

  const queueWaitStatus = (entry: import("./message-queue").QueuedMessage): "ready" | "waiting" | "missing-target" => {
    const waitTarget = entry.waitTarget ?? { type: "global" as const };
    if (waitTarget.type === "delay") return Date.now() >= entry.createdAt + waitTarget.delayMs ? "ready" : "waiting";
    const hasStreamQueue = (convId: string) => convStore.isQueuedMessageDeliverySuspended(convId)
      || convStore.getQueuedMessages(convId, { forDispatch: true }).length > 0;
    // A Claude Code turn sleeping inside a long chrono call is as idle as a
    // suspended one, which no longer streams.
    const isWorking = (convId: string): boolean => {
      if (!convStore.isStreaming(convId)) return false;
      const summary = convStore.getSummary(convId);
      return !!summary && inlineLongSleepStartedAt(summary) === null;
    };
    // Hidden app conversations are nothing the owner waits for.
    const isListed = (convId: string) => convStore.hasConversation(convId) && !isHiddenConversation(convId);

    if (waitTarget.type === "global") {
      // This runs every readiness poll. Check active turns and handoffs
      // directly, leaving out jobs outside the owner's sidebar.
      if (listStreamingConversationIds().some(convId => isListed(convId) && isWorking(convId))) return "waiting";
      if (convStore.listInternalQueuedMessages({ forDispatch: true }).some(message => message.source === "daemon" && isListed(message.convId))) return "waiting";
      return "ready";
    }
    if (waitTarget.type === "conversation") {
      if (!isListed(waitTarget.convId)) return "missing-target";
      return isWorking(waitTarget.convId) || hasStreamQueue(waitTarget.convId) ? "waiting" : "ready";
    }
    if (!convStore.hasFolder(waitTarget.folderId)) return "missing-target";
    return convStore.listFolderConversationIds(waitTarget.folderId)
      .some(convId => isListed(convId) && (isWorking(convId) || hasStreamQueue(convId))) ? "waiting" : "ready";
  };

  type DurableQueueEntry = import("./message-queue").QueuedMessage;
  interface QueuedCommandDefinition {
    validate(text: string): string | null;
    execute(entry: DurableQueueEntry): Promise<AssistantTurnOutcome>;
  }

  const noArgumentQueuedCommand = (name: string) => (text: string): string | null => (
    text.trim() === name ? null : `Usage: ${name}`
  );

  const replayTask = (childConvId: string) => listPendingSubagentNotifications({ childConvId, state: "running" })[0];
  const staleReplay = "The delegated task changed before replay could start. Check the current task before retrying.";

  // A replay that lost admission cannot settle the winner's report. Preserve
  // ordinary preflight cleanup (including an owner's unreported task) unless
  // another turn took over, the command was withdrawn, or the queue will retry.
  const finishReplay = (convId: string, pending: PendingSubagentNotification | undefined, outcome: AssistantTurnOutcome) => {
    if (outcome.notificationsSettled || outcome.queueWithdrawn || outcome.error === "Already streaming"
        || outcome.error === convStore.STALE_REVIEWED_PROMPT) return;
    const running = listPendingSubagentNotifications({ childConvId: convId, state: "running" })[0];
    if (running?.id === pending?.id && !convStore.isStreaming(convId)) notificationRuntime.complete(convId, outcome);
  };

  const queuedCommandDefinitions = new Map<string, QueuedCommandDefinition>([
    ["/replay", {
      validate: noArgumentQueuedCommand("/replay"),
      execute: async (entry) => {
        let pending = replayTask(entry.convId);
        // The pump has selected this head. A delegated replay can yield before
        // it reaches the orchestrator's own position guard.
        using position = pending ? convStore.holdQueuedPosition(entry.id) : null;
        let stored = false;
        if (pending) {
          const expected = pending.id;
          try {
            stored = await convStore.askOffThread("hasUserTask", pending.childConvId, pending.childStartedAt, pending.task);
          } catch (error) {
            // A failed read should retry only while this task still exists.
            if (runningSubagentNotificationId(entry.convId) === expected) throw error;
          }
          // Abort or replacement invalidates this replay. A move preserves
          // the task but can change its recipient and remaining depth.
          pending = replayTask(entry.convId);
          if (pending?.id !== expected) return { ok: false, blocks: [], tokens: 0, durationMs: 0, endedAt: Date.now(), error: staleReplay };
        }
        const outcome = pending && !stored
          ? await orchestrateSendMessage(
              server,
              null,
              undefined,
              entry.convId,
              pending.task,
              pending.childStartedAt,
              buildOrchestrationCallbacks(entry.convId),
              undefined,
              {
                subagentMaxDepth: pending.subagentMaxDepth,
                queueEntryId: entry.id,
                automation: { kind: "exo_send", sourceId: pending.parentConvId },
              },
            )
          : await orchestrateReplayConversation(
              server,
              null,
              undefined,
              entry.convId,
              Date.now(),
              buildOrchestrationCallbacks(entry.convId),
              {
                ...(entry.subagentMaxDepth !== undefined ? { subagentMaxDepth: entry.subagentMaxDepth } : {}),
                queueEntryId: entry.id,
              },
            );
        // A cold read can fail before orchestration checks for a pullback.
        // After consumption the command is also gone, but the failure is real.
        if (outcome.queueRefused) {
          let edit;
          while ((edit = convStore.queuedMessageEdit(entry.id))) await edit.catch(() => {});
          if (!convStore.getQueuedMessageById(entry.id)) return { ...outcome, queueWithdrawn: true };
        }
        const retrying = !outcome.ok && isRetryableRefusal(outcome) && convStore.getQueuedMessageById(entry.id);
        if (!retrying) finishReplay(entry.convId, pending, outcome);
        return outcome;
      },
    }],
    ["/compact", {
      validate: noArgumentQueuedCommand("/compact"),
      execute: async (entry) => await orchestrateCompactConversation(
        server,
        null,
        undefined,
        entry.convId,
        Date.now(),
        buildOrchestrationCallbacks(entry.convId),
        { queueEntryId: entry.id },
      ),
    }],
  ]);

  const holdEditedNotice = (entry: DurableQueueEntry, error: string): boolean => {
    if (!isEditedQueuedNotice(entry)) return false;
    // Dropping the owner's edit would leave the original work log ready
    // for redelivery. Keep this row visible but out of automatic delivery.
    const notice = (message: string) => server.broadcast({
      type: "queue_notice", queueId: entry.id, convId: entry.convId, message, level: "error",
    });
    void convStore.holdRejectedNotice(entry.id).catch(failure => {
      log("error", `handler: could not save the hold on edited notice ${entry.id}: ${failure}`);
      if (convStore.getQueuedMessageById(entry.id)?.rejectedNotice) {
        notice("Could not save the hold on this edited report. It may retry after restart.");
      }
    });
    notice(`Queued report held for correction. ${error}`);
    return true;
  };

  const dispatchQueuedMessage = async (entry: DurableQueueEntry): Promise<void> => {
    if (dispatchingQueueIds.has(entry.id) || dispatchingConversationIds.has(entry.convId) || convStore.queuedMessageEdit(entry.id)) return;
    if (convStore.isQueuedMessageDeliverySuspended(entry.convId)) return;
    if ((queueRetryAfter.get(entry.id) ?? 0) > Date.now()) return;
    dispatchingQueueIds.add(entry.id);
    dispatchingConversationIds.add(entry.convId);
    const holdsIdleFifo = entry.source === "global-idle" && queueDelayDueAt(entry) === null;
    if (holdsIdleFifo) globalIdleDispatchInFlight = true;
    try {
      const queuedCommand = entry.command && entry.source === "global-idle"
        && entry.target !== "new-conversation" && !entry.images?.length
        ? queuedCommandDefinitions.get(entry.command.name)
        : undefined;
      if (entry.command && !queuedCommand) {
        convStore.removeQueuedMessageById(entry.id);
        server.broadcast({
          type: "queue_notice",
          queueId: entry.id,
          convId: entry.convId,
          message: `Queued command is invalid or no longer supported: ${entry.command.name}`,
          level: "error",
        });
        return;
      }

      const outcome = queuedCommand
        ? await queuedCommand.execute(entry)
        : await orchestrateSendMessage(
          server,
          null,
          undefined,
          entry.convId,
          entry.text,
          Date.now(),
          buildOrchestrationCallbacks(entry.convId),
          entry.images,
          {
            ...(entry.subagentMaxDepth !== undefined ? { subagentMaxDepth: entry.subagentMaxDepth } : {}),
            subagentNotificationId: entry.subagentNotificationId,
            queueEntryId: entry.id,
            automation: entry.automation,
          },
        );
      // Preflight failures happen before orchestration accepts/removes
      // the queue entry. Drop it with an explicit shared notice rather than
      // retrying forever and blocking FIFO progress.
      if (!outcome.ok && !outcome.queueWithdrawn) {
        // A staged pullback needs this exact row until its write finishes.
        // Likewise, let an edit finish before deciding which attempt failed.
        let edit;
        while ((edit = convStore.queuedMessageEdit(entry.id))) await edit.catch(() => {});
        const current = convStore.getQueuedMessageById(entry.id);
        if (!current) return;
        const error = outcome.error ?? "unknown error";
        if (isRetryableRefusal(outcome)) {
          // A cold read or an account change can recover. Keep the
          // durable queue entry and retry at a low cadence instead of dropping
          // accepted intent or hot-looping while no client is connected.
          queueRetryAfter.set(entry.id, Date.now() + 5_000);
          log("info", `handler: preserving queued message ${entry.id} after retryable preflight: ${error}`);
        } else if (entry.automation && appWorkingDirectoryGone(entry.convId)) {
          // An automatic wake (e.g. a background task ending) of an app
          // conversation whose app has removed its working directory: the app
          // is done with it, so drop the wake without an error to every client.
          queueRetryAfter.delete(entry.id);
          convStore.removeQueuedMessageById(entry.id);
          // Its Claude Code process would otherwise wait for this wake's turn forever.
          getClaudeCodeSession(entry.convId)?.close("its app working directory is gone");
          log("info", `handler: dropped queued ${entry.automation.kind} ${entry.id} for ${entry.convId}: its app working directory is gone`);
        } else if (outcome.rejectedNoticeChanged?.() || (outcome.queueRefused === "unchecked" && !entry.command
            && (current.text !== entry.text || current.timing !== entry.timing || !isDeepStrictEqual(current.images, entry.images)))) {
          // The failure preceded even a read of the replacement. Let the pump
          // select it afresh. An unchanged failure or a Stop stays terminal.
          queueRetryAfter.delete(entry.id);
        } else {
          queueRetryAfter.delete(entry.id);
          if (holdEditedNotice(current, error)) return;
          convStore.removeQueuedMessageById(entry.id);
          log("error", `handler: dropped queued ${entry.command?.name ?? entry.automation?.kind ?? "user message"} ${entry.id} for ${entry.convId}: ${error}`);
          server.broadcast({
            type: "queue_notice",
            queueId: entry.id,
            convId: entry.convId,
            message: `Queued ${entry.command?.name ?? "send"} failed: ${error}`,
            level: "error",
          });
        }
      }
    } catch (err) {
      log("error", `handler: queued turn failed for ${entry.id}: ${err instanceof Error ? err.message : String(err)}`);
      if (convStore.getQueuedMessageById(entry.id)) queueRetryAfter.set(entry.id, Date.now() + 5_000);
    } finally {
      dispatchingQueueIds.delete(entry.id);
      dispatchingConversationIds.delete(entry.convId);
      if (holdsIdleFifo) globalIdleDispatchInFlight = false;
      scheduleQueuePump();
    }
  };

  /** Recreate a queued draft conversation if the daemon died between enqueue and creation. */
  const recoverQueuedDraftConversation = (entry: DurableQueueEntry): void => {
    if (entry.target !== "new-conversation"
        || convStore.hasConversation(entry.convId)
        || convStore.hasDeletedConversation(entry.convId)) return;
    const defaults = effectiveConversationDefaults();
    const provider = entry.provider ?? defaults.provider;
    if (!getProvider(provider)) return;
    const model = entry.model && (isKnownModel(provider, entry.model) || allowsCustomModels(provider))
      ? entry.model
      : (provider === defaults.provider ? defaults.model : getDefaultModel(provider));
    const effort = normalizeEffort(provider, model, entry.effort);
    const requestedFastMode = entry.fastMode ?? false;
    const fastMode = supportsFastMode(provider, model, requestedFastMode) ? requestedFastMode : false;
    const folderId = entry.folderId
      && convStore.hasFolder(entry.folderId)
      ? entry.folderId
      : null;
    convStore.create(entry.convId, provider, model, PENDING_TITLE, effort, fastMode, folderId);
    broadcastConversationUpdated(server, entry.convId);
    startTitleGeneration(server, entry.convId, { extraContext: entry.text });
    log("info", `handler: recovered queued draft conversation ${entry.convId} from durable queue ${entry.id}`);
  };

  let preparedRestartTimer: ReturnType<typeof setTimeout> | null = null;
  const pumpQueuedMessages = (): void => {
    if (getDaemonShutdownMode() || !startup.recovered) return;
    const queued = convStore.listInternalQueuedMessages({ forDispatch: true });
    const queuedIds = new Set(queued.map(entry => entry.id));
    for (const id of queueRetryAfter.keys()) {
      if (!queuedIds.has(id)) queueRetryAfter.delete(id);
    }
    if (queued.length === 0) return;

    const now = Date.now();
    let needsReadinessPoll = false;
    let earliestRetryAt = Number.POSITIVE_INFINITY;
    const retryIsDeferred = (id: string): boolean => {
      const retryAt = queueRetryAfter.get(id) ?? 0;
      if (retryAt <= now) return false;
      earliestRetryAt = Math.min(earliestRetryAt, retryAt);
      return true;
    };

    // Ordinary per-conversation FIFO queues can make progress concurrently.
    const seenConversations = new Set<string>();
    for (const entry of queued) {
      if (entry.source !== "daemon" || seenConversations.has(entry.convId)) continue;
      // Message-end input waits for the turn a suspended sleep or
      // wait resumes. Next-turn input behind it can wake the sleep.
      if (convStore.waitsForTurnEnd(entry) && hasPendingDeferredChronoSleep(entry.convId)) {
        needsReadinessPoll = true;
        continue;
      }
      seenConversations.add(entry.convId);
      // Active providers have their own receipt path. The idle pump must
      // wait before it can start or discard an entry. A write finishing
      // (including rollback) schedules a fresh pass.
      if (convStore.isQueuedMessageChanging(entry.id)) continue;
      if (!convStore.hasConversation(entry.convId)) {
        convStore.removeQueuedMessageById(entry.id);
        server.broadcast({ type: "queue_notice", queueId: entry.id, convId: entry.convId, message: "Dropped queued message because its conversation no longer exists.", level: "error" });
        continue;
      }
      if (!convStore.isStreaming(entry.convId) && !convStore.isQueuedMessageDeliverySuspended(entry.convId)) {
        if (!retryIsDeferred(entry.id)) void dispatchQueuedMessage(entry);
      } else {
        needsReadinessPoll = true;
      }
    }

    const sleepsInline = (entry: DurableQueueEntry): boolean => {
      if (entry.command || entry.target === "new-conversation" || convStore.isQueuedMessageDeliverySuspended(entry.convId)) return false;
      const summary = convStore.getSummary(entry.convId);
      return !!summary && inlineLongSleepStartedAt(summary) !== null;
    };

    const pumpIdleWaitEntry = (entry: DurableQueueEntry): void => {
      const status = queueWaitStatus(entry);
      if (status === "missing-target" || !convStore.hasConversation(entry.convId)) {
        convStore.removeQueuedMessageById(entry.id);
        server.broadcast({
          type: "queue_notice",
          queueId: entry.id,
          convId: entry.convId,
          message: status === "missing-target"
            ? "Dropped queued message because its wait target no longer exists."
            : "Dropped queued message because its conversation no longer exists.",
          level: "error",
        });
      } else if (status === "ready"
          && !convStore.isStreaming(entry.convId)
          && !convStore.isQueuedMessageDeliverySuspended(entry.convId)) {
        if (!retryIsDeferred(entry.id)) void dispatchQueuedMessage(entry);
      } else if (status === "ready" && sleepsInline(entry)
          && convStore.steerGlobalIdleQueuedMessage(entry.id)) {
        // A turn sleeping inside a long chrono call takes the message now, as
        // a suspended one would by starting a turn for it.
        convStore.steerActiveTurn(entry.convId);
      } else {
        needsReadinessPoll = true;
      }
    };

    // `/queue` intentionally remains one global FIFO. Its first entry blocks
    // later idle-wait entries until its dependency is ready and its turn ends.
    const idleEntry = queued.find(entry => entry.source === "global-idle" && queueDelayDueAt(entry) === null);
    if (idleEntry && !globalIdleDispatchInFlight && !dispatchingQueueIds.has(idleEntry.id)
        && !convStore.isQueuedMessageChanging(idleEntry.id)) {
      recoverQueuedDraftConversation(idleEntry);
      pumpIdleWaitEntry(idleEntry);
    }

    // Timed `/queue <duration>` entries run on their own clocks outside that
    // FIFO: once due, each waits only for its own conversation to be idle.
    let earliestDueAt = Number.POSITIVE_INFINITY;
    for (const entry of queued) {
      const dueAt = queueDelayDueAt(entry);
      if (dueAt === null || dispatchingQueueIds.has(entry.id) || convStore.isQueuedMessageChanging(entry.id)) continue;
      recoverQueuedDraftConversation(entry);
      if (dueAt > now) earliestDueAt = Math.min(earliestDueAt, dueAt);
      else pumpIdleWaitEntry(entry);
    }

    const nextWakeAt = Math.min(earliestRetryAt, earliestDueAt);
    if (needsReadinessPoll) scheduleQueuePump();
    else if (Number.isFinite(nextWakeAt)) {
      scheduleQueuePump(Math.min(QUEUE_DELAY_MAX_TIMER_MS, Math.max(queuePumpDelayMs, nextWakeAt - Date.now())));
    }
  };

  // One monitor per daemon: every client sees the same online/offline state.
  const unsubscribeConnectivity = connectivity.subscribe((snapshot) => {
    server.broadcast({ type: "connectivity_status", ...snapshot });
  });

  convStore.setSaveRefusedListener((convId, reason) => {
    server.sendToSubscribers(convId, { type: "error", convId, message: `This conversation could not be saved and is being tried again: ${reason}` });
  });

  convStore.setQueuedMessagesChangedListener((messages) => {
    server.broadcast({ type: "queue_updated", messages: messages.filter(message => !isHiddenConversation(message.convId)) });
    // Automated input waits for a boundary, but would end a suspended chrono
    // sleep; let a turn sleeping inside a chrono call decide.
    const queuedConvIds = new Set(messages
      .filter(message => message.source === "daemon" && !convStore.waitsForTurnEnd(message))
      .map(message => message.convId));
    for (const convId of queuedConvIds) {
      if (convStore.getActiveBackgroundableToolName(convId) === "chrono") convStore.steerActiveTurn(convId);
    }
    scheduleQueuePump();
  });

  // Only commands which actually need live canonical state warm the runtime
  // window. Read-only paging, Stop, scheduling and turn admission stay cheap.
  const warmCommands = new Set([
    "btw_query", "btw_followup", "set_goal", "set_model", "set_effort",
    "set_fast_mode", "get_system_prompt", "load_tool_instructions",
    "save_tool_instructions",
  ]);
  const READS_STORED = new Set([
    "load_conversation", "load_conversation_history", "load_display_blocks", "load_tool_outputs", "get_conversation_info",
  ]);
  /** A turn that is storing this entry has taken it, and removes it from the queue once it has. One just added may still be on its way in. */
  const queueEntryTaken = async (queueId: string | undefined) => {
    const joining = queueId && joiningQueue.get(queueId);
    if (joining) await joining;
    const arriving = queueId && convStore.queuedMessageSettled(queueId);
    if (arriving) await arriving;
    const convId = queueId && convStore.getQueuedMessageById(queueId)?.convId;
    if (convId && convStore.saving(convId)) await convStore.saved(convId).catch(() => {});
    const taken = queueId && convStore.storingTakenMessage(queueId);
    if (taken) await taken;
  };
  // Check before trying a provider withdrawal, and again in the callback:
  // a peer can edit the queue while the command is waiting.
  const queueChanged = (current: QueuedMessageInfo, cmd: Extract<Command, { type: "unqueue_message" | "update_queued_message" }>) =>
    (cmd.expectedTiming !== undefined && cmd.expectedTiming !== current.timing)
    || (cmd.expectedContent !== undefined && queueContentHash(current) !== cmd.expectedContent);
  // Commands for one conversation take effect in arrival order. An inline
  // `/model` arrives as set_model … send_message in one burst; without this the
  // warm-up let the turn be admitted first, under the old model. A command
  // waits only behind an earlier one that is still warming.
  const startingConversationCommands = new Map<string, Promise<void>>();
  // Only the creation phase. Replays must be able to attach during the turn.
  const appRunCreates = new Map<string, Promise<void>>();
  // Retries can arrive before the first publisher has a durable delivery receipt.
  const deliveringNotifications = new Map<string, Promise<void>>();
  /** Per client, the opens and older pages asked for that are not answered yet. */
  const pagesUnderWay = new WeakMap<ConnectedClient, Set<Promise<void>>>();
  /** Latest command looking up each entry, including a retry that arrived during the first lookup. */
  const joiningQueue = new Map<string, Promise<void>>();
  const directId = (cmd: Extract<Command, { type: "send_message" }>) =>
    cmd.acceptAck && !cmd.awaitResult && !cmd.detached && typeof cmd.directSendId === "string" && cmd.directSendId
      ? cmd.directSendId : undefined;
  /** How to read whether this command's prompt is stored already; null when that needs no reading or doesn't matter. */
  const storedLookup = (cmd: Command, queueId: string): (() => Promise<boolean>) | null => {
    if (cmd.type === "queue_message") {
      return queueId !== "" && cmd.deliveryEpoch !== deliveryEpoch
          && !convStore.getQueuedMessageById(queueId) && !convStore.queuedMessageDelivered(queueId)
        ? () => convStore.queueEntryDelivered(cmd.convId, queueId) : null;
    }
    if (cmd.type === "send_message") {
      const { convId, startedAt } = cmd;
      const directSendId = directId(cmd);
      if (directSendId && cmd.deliveryEpoch === deliveryEpoch) return null;
      return (cmd.acceptAck === true || (cmd.awaitResult === true && isAppConversation(convId)))
          && Number.isFinite(startedAt) && directSendStored(convId, startedAt, directSendId) === undefined
        ? () => convStore.askOffThread("hasMessageMetadata", convId, directSendId ? { startedAt, directSendId } : { startedAt }, { since: startedAt }) : null;
    }
    return null;
  };
  // A question can be waiting behind startup recovery or a cold history
  // read when shutdown begins. No new receipt belongs to the old daemon.
  const deferAside = (client: ConnectedClient, cmd: Command): boolean => {
    if (cmd.type !== "btw_query" && cmd.type !== "btw_followup" && cmd.type !== "btw_close") return false;
    if (!asideStopped && !getDaemonShutdownMode()) return false;
    server.sendTo(client, {
      type: "error", reqId: cmd.reqId, convId: cmd.convId, reason: "daemon_shutting_down",
      message: "Daemon is shutting down. The aside request was not processed.",
    });
    return true;
  };
  const handleCommand = async function handleCommand(client: ConnectedClient, cmd: Command): Promise<void> {
    const recovery = startup.hold(client, cmd);
    if (recovery) {
      const stillCurrent = isAppCommand(client, cmd) ? appClientGuard(client) : null;
      await recovery;
      // A replacement connection replays its requests. Running the old copy
      // now could create an ephemeral workspace with no session to end it.
      if (stillCurrent && !stillCurrent()) {
        if (!client.socket.destroyed && "reqId" in cmd && cmd.reqId) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: "App session changed during startup" });
        }
        return;
      }
    }
    const convId = "convId" in cmd && typeof cmd.convId === "string" ? cmd.convId : null;
    if (deferAside(client, cmd)) return;
    // Any command on a temporary app conversation keeps it from expiring.
    if (convId !== null && isAppConversation(convId)) touchAppConversation(convId);
    const firstPrompt = convId ? convStore.firstPromptSave(convId) : undefined;
    const earlier = convId === null || (cmd.type === "abort" && firstPrompt) ? undefined : startingConversationCommands.get(convId);
    // Keep instruction reads ordered with saves, without loading the transcript.
    let conversationInstructions: string | null = null;
    const warms = warmCommands.has(cmd.type) || cmd.type === "load_instructions"
      || cmd.type === "trim_conversation" || cmd.type === "set_system_instructions";
    // Only a chat's old prompts say whether something sent before this daemon started is among them.
    const queueId = cmd.type === "queue_message" && typeof cmd.queueId === "string" ? cmd.queueId.trim() : "";
    const replay = cmd.type === "replay_conversation" ? replayTask(cmd.convId) : undefined;
    const lookup = replay
      ? () => convStore.askOffThread("hasUserTask", replay.childConvId, replay.childStartedAt, replay.task)
      : storedLookup(cmd, queueId);
    let storedBefore = false;
    let olderForAside: StoredMessage[] | undefined;
    // The database's writer has what these are about to read: let it finish without holding everyone up.
    const waitsForSave = () => convId !== null && READS_STORED.has(cmd.type) && convStore.saving(convId);
    let read: PageRead | null = null;
    const readsPages = cmd.type === "load_conversation" || cmd.type === "load_conversation_history";
    let answered: (() => void) | undefined;
    if (readsPages) {
      const { promise, resolve } = Promise.withResolvers<void>();
      let underWay = pagesUnderWay.get(client);
      if (!underWay) pagesUnderWay.set(client, underWay = new Set());
      underWay.add(promise);
      answered = () => { underWay.delete(promise); resolve(); };
    }
    let markStarted: (() => void) | undefined;
    if (convId !== null && (earlier || (firstPrompt && cmd.type !== "abort") || warms || lookup || readsPages || waitsForSave())) {
      const started = new Promise<void>(resolve => { markStarted = resolve; });
      startingConversationCommands.set(convId, started);
      if (queueId) joiningQueue.set(queueId, started);
      void started.then(() => {
        if (startingConversationCommands.get(convId) === started) startingConversationCommands.delete(convId);
        if (queueId && joiningQueue.get(queueId) === started) joiningQueue.delete(queueId);
      });
    }
    try {
      // Follow-ups and reconnect lookups must see either a stored chat or a
      // refused creation. Stop can cancel the reservation during the wait.
      if (earlier) await earlier;
      if (convId && cmd.type !== "abort") {
        const first = convStore.firstPromptSave(convId);
        if (first) await first.catch(() => {});
      }
      for (let tries = 0; tries < 5 && waitsForSave(); tries++) await convStore.saved(convId!).catch(() => {});
      if (cmd.type === "load_conversation" || cmd.type === "load_conversation_history") {
        read = await readPagesFor(client, cmd);
      } else if (cmd.type === "load_instructions" && convId) {
        conversationInstructions = await convStore.loadSystemInstructions(convId);
      } else if (warmCommands.has(cmd.type) && convId !== null) {
        const conv = await convStore.getAsync(convId);
        if (conv && (cmd.type === "btw_query" || cmd.type === "btw_followup")) olderForAside = await convStore.readOlderMessages(conv, "/btw");
      } else if (lookup) {
        storedBefore = await lookup();
      }
      if (cmd.type === "trim_conversation" || cmd.type === "set_system_instructions") {
        if (convStore.isStreaming(cmd.convId)) {
          if (cmd.type === "trim_conversation") {
            server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: "Cannot rewrite conversation history while it is streaming." });
            return;
          }
          // Instructions saved mid-turn wait for the turn to end (setSystemInstructions).
        } else {
          try {
            await convStore.getFullAsync(cmd.convId, cmd.type === "trim_conversation" ? "trimmed" : "instructions edited");
          } catch (error) {
            // A turn started meanwhile: the instructions wait for it instead.
            if (cmd.type === "trim_conversation" || !convStore.isStreaming(cmd.convId)) throw error;
          }
        }
      }
    } catch (error) {
      if (deferAside(client, cmd)) return;
      server.sendTo(client, {
        type: "error", reqId: "reqId" in cmd ? cmd.reqId : undefined,
        ...("convId" in cmd && typeof cmd.convId === "string" ? { convId: cmd.convId } : {}),
        message: `Could not load verified conversation: ${error instanceof Error ? error.message : String(error)}`,
      });
      answered?.();
      return;
    } finally {
      // Waiters resume in a microtask, after this command's synchronous body.
      if (!read?.stored?.older) markStarted?.();
    }
    if (deferAside(client, cmd)) return;
    try { switch (cmd.type) {

      // ── Connection/bootstrap commands ──────────────────────────────

      case "set_conversation_defaults":
      case "reset_conversation_defaults": {
        let snapshot: ReturnType<typeof conversationDefaultsSnapshot>;
        try {
          if (cmd.reqId !== undefined && typeof cmd.reqId !== "string") {
            throw new Error("Invalid conversation defaults request id");
          }
          snapshot = cmd.type === "set_conversation_defaults"
            ? setDaemonConversationDefaults(cmd.defaults)
            : resetDaemonConversationDefaults();
        } catch (error) {
          server.sendTo(client, {
            type: "error",
            reqId: typeof cmd.reqId === "string" ? cmd.reqId : undefined,
            message: error instanceof Error ? error.message : String(error),
          });
          break;
        }
        server.broadcast({ type: "conversation_defaults", ...snapshot });
        server.sendTo(client, {
          type: "conversation_defaults",
          reqId: cmd.reqId,
          ...snapshot,
          message: cmd.type === "set_conversation_defaults"
            ? "Default model saved"
            : "Default model reset to app default",
        });
        break;
      }

      case "save_user_macro":
      case "delete_user_macro": {
        const reqId = typeof cmd.reqId === "string" ? cmd.reqId : undefined;
        let result: { macro: UserMacro; macros: UserMacro[]; action: "created" | "updated" | "deleted" };
        try {
          if (cmd.type === "save_user_macro") {
            const saved = await saveUserMacro(cmd.macro, { create: cmd.create === true });
            result = { ...saved, action: saved.replaced ? "updated" : "created" };
          } else {
            result = { ...await deleteUserMacro(cmd.name), action: "deleted" };
          }
        } catch (error) {
          server.sendTo(client, { type: "error", reqId, message: error instanceof Error ? error.message : String(error) });
          break;
        }
        server.broadcast({ type: "user_macros", macros: result.macros });
        server.sendTo(client, {
          type: "user_macros", reqId, macros: result.macros,
          change: { action: result.action, macro: result.macro },
        });
        break;
      }

      case "ping": {
        // App clients get no bootstrap (docs/app-api.md).
        if (client.app) {
          server.sendTo(client, { type: "pong", reqId: cmd.reqId });
          break;
        }
        if (cmd.updateStatusOnly) {
          server.sendTo(client, { type: "pong", reqId: cmd.reqId, updateStatus: await getDaemonUpdateStatus() });
          break;
        }
        server.sendTo(client, { type: "pong", reqId: cmd.reqId, nativeAudio: true, voiceMessages: true, directSendIds: true, deliveryEpoch, sidebarUndoAck: true });
        // A client that opens its chat ahead of this shows it first, and has it before the megabytes below.
        await Promise.all(pagesUnderWay.get(client) ?? []);
        // Read before taking the sidebar snapshot so no changes can interleave
        // with its two pages. Shortcuts must arrive ahead of the bulk rows.
        const macros = await listUserMacros();
        // Scratchpad contents lead the list, so a summary's hash never names contents the client lacks.
        sendBootstrapScratchpads(client, client.sidebarView?.conversationIds ?? []);
        // An incremental first page is small and drawn together with the
        // conversation, so it leads; a whole list stays behind the small events.
        const { firstPage, sendRest } = bootstrapConversationsLists(client);
        if (firstPage) server.sendTo(client, firstPage);
        const externalStyles = getExternalToolStyles();
        server.sendTo(client, {
          type: "tools_available",
          macroEnvironment: localMacroEnvironment(),
          conversationDefaults: conversationDefaultsSnapshot(),
      experimental: experimentalFeatures(),
          providers: getProviders(),
          tools: getToolDisplayInfo(),
          authByProvider: getAuthByProvider(),
          authInfoByProvider: getAuthInfoByProvider(),
          ...(externalStyles.length > 0 ? { externalToolStyles: externalStyles } : {}),
          providerProxies: providerProxies.list(),
        });
        server.sendTo(client, { type: "user_macros", macros });
        for (const provider of getProviders()) {
          const lastUsage = getLastUsage(provider.id);
          server.sendTo(client, { type: "usage_update", provider: provider.id, usage: lastUsage });
        }
        // Small first-screen state goes ahead of the large sidebar list. A
        // status still being worked out right after startup is pushed when known.
        const updateStatus = client.capabilities?.has("update-status-push") ? peekDaemonUpdateStatus() : null;
        if (updateStatus) server.sendTo(client, { type: "update_status", status: updateStatus });
        // The sidebar is the startup-critical payload. Token statistics can be
        // large and are independent, so never put them ahead of first paint.
        if (!firstPage) sendRest();
        if (!client.capabilities?.has("token-stats-on-demand")) {
          void readOtherTokenStats().then(() => server.sendTo(client, { type: "token_stats", stats: getTokenStatsSnapshot() }));
        }
        server.sendTo(client, { type: "queue_updated", messages: queuedMessagesFor(client) });
        server.sendTo(client, { type: "connectivity_status", ...connectivity.snapshot() });
        if (firstPage) sendRest();
        for (const provider of getProviders()) {
          if (!hasConfiguredCredentials(provider.id)) continue;
          refreshUsage(provider.id, (usage) => broadcastUsage(provider.id, usage));
        }
        void refreshProviders().then((changed) => {
          if (changed) broadcastToolsAvailable();
        }).catch((err) => {
          log("warn", `handler: provider refresh failed: ${err instanceof Error ? err.message : err}`);
        });
        break;
      }

      case "get_history_revisions": {
        if (!Array.isArray(cmd.convIds) || cmd.convIds.length > MAX_HISTORY_REVISION_IDS
            || cmd.convIds.some(id => typeof id !== "string")) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: "Invalid history revisions request" });
          break;
        }
        server.sendTo(client, { type: "history_revisions", reqId: cmd.reqId, revs: visibleHistoryRevs(cmd.convIds) });
        break;
      }

      case "get_token_stats": {
        await readOtherTokenStats();
        server.sendTo(client, { type: "token_stats", reqId: cmd.reqId, stats: getTokenStatsSnapshot() });
        break;
      }

      case "list_path_directory": {
        const listings = await listPathDirectoryWithLookahead(cmd.directory, cmd.prefix);
        server.sendTo(client, {
          type: "path_directory_entries",
          reqId: cmd.reqId,
          listings,
        });
        break;
      }

      case "resolve_file_link": {
        const reqId = typeof cmd.reqId === "string" ? cmd.reqId : undefined;
        const convId = typeof cmd.convId === "string" ? cmd.convId : undefined;
        if (!reqId || !convId || typeof cmd.target !== "string") {
          server.sendTo(client, {
            type: "error",
            reqId,
            convId,
            message: "Invalid resolve_file_link command",
          });
          break;
        }
        if (!convStore.hasConversation(cmd.convId)) {
          server.sendTo(client, {
            type: "error",
            reqId: cmd.reqId,
            convId: cmd.convId,
            message: `Conversation ${cmd.convId} not found`,
          });
          break;
        }
        try {
          const resolved = await resolveFileLink(cmd.convId, cmd.target);
          server.sendTo(client, {
            type: "file_link_resolved",
            reqId: cmd.reqId,
            convId: cmd.convId,
            ...resolved,
          });
        } catch (error) {
          server.sendTo(client, {
            type: "error",
            reqId: cmd.reqId,
            convId: cmd.convId,
            message: error instanceof Error ? error.message : String(error),
          });
        }
        break;
      }

      case "consume_usage_reset": {
        const provider = cmd.provider ?? "openai";
        if (provider !== "openai") {
          server.sendTo(client, {
            type: "error",
            reqId: cmd.reqId,
            message: `Usage resets are not supported for ${provider}.`,
          });
          break;
        }
        if (openAIAccountMutationInFlight) {
          server.sendTo(client, {
            type: "error",
            reqId: cmd.reqId,
            message: "Cannot reset OpenAI usage while account authentication is still in progress.",
          });
          break;
        }
        if (openAIUsageResetInFlight) {
          server.sendTo(client, {
            type: "error",
            reqId: cmd.reqId,
            message: "An OpenAI usage reset is already in progress.",
          });
          break;
        }

        openAIUsageResetInFlight = true;
        server.sendTo(client, { type: "ack", reqId: cmd.reqId });
        void consumeUsageReset(provider).then((result) => {
          const usage = getLastUsage(provider);
          broadcastUsage(provider, usage);
          server.sendTo(client, {
            type: "usage_reset_result",
            reqId: cmd.reqId,
            provider,
            outcome: result.outcome,
            windowsReset: result.windowsReset,
            ...(result.remainingResets !== undefined ? { remainingResets: result.remainingResets } : {}),
          });
        }).catch((err) => {
          const message = err instanceof Error ? err.message : String(err);
          log("error", `handler: OpenAI usage reset failed: ${message}`);
          server.sendTo(client, {
            type: "error",
            reqId: cmd.reqId,
            message: `OpenAI usage reset failed: ${message}`,
          });
        }).finally(() => {
          openAIUsageResetInFlight = false;
        });
        break;
      }

      case "announce_reset": {
        const store = announcedResets();
        const provider = cmd.provider;
        if (provider !== undefined && !isProviderId(provider)) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: `Unknown provider: ${String(provider)}` });
          break;
        }
        const landsBy = cmd.landsBy;
        if (provider && landsBy === null) store.clear(provider);
        if (provider && landsBy != null) {
          const input = { landsBy, url: cmd.url ?? null, note: cmd.note?.trim() || null };
          const problem = validateAnnouncedReset(input, Date.now());
          if (problem) {
            server.sendTo(client, { type: "error", reqId: cmd.reqId, message: problem });
            break;
          }
          store.set(provider, input);
          log("info", `handler: ${provider} reset announced for ${new Date(landsBy).toISOString()}`);
        }
        server.sendTo(client, { type: "announced_resets", reqId: cmd.reqId, resets: store.list() });
        break;
      }

      case "prepare_shutdown": {
        const mode = beginDaemonShutdown(cmd.mode);
        log("info", `handler: service requested daemon shutdown mode=${mode}`);
        if (mode === "restart" && lifecycle.requestRestart && !preparedRestartTimer) {
          // Prepared, the daemon only winds down: no queue pump, no finalizer
          // continuations, every restart request refused. If its service never
          // restarts it (the caller died after preparing), finish the restart.
          preparedRestartTimer = setTimeout(() => {
            log("warn", "handler: prepared restart was never carried out; restarting now");
            lifecycle.requestRestart?.();
          }, lifecycle.preparedRestartTimeoutMs ?? PREPARE_RESTART_MAX_SETTLE_MS + 90_000);
          preparedRestartTimer.unref?.();
        }
        if (cmd.interruptForReplay && mode === "restart") {
          // One round trip instead of the control process polling and aborting
          // over the socket: settle in-process, then report what will replay.
          writeActiveGoalRestartMarker();
          const timeoutMs = typeof cmd.timeoutMs === "number" && Number.isFinite(cmd.timeoutMs)
            ? Math.min(Math.max(cmd.timeoutMs, 0), PREPARE_RESTART_MAX_SETTLE_MS)
            : PREPARE_RESTART_MAX_SETTLE_MS;
          const prepared = await prepareCatchableShutdownForReplay(timeoutMs);
          if (prepared.convIds.length > 0) log("info", `handler: interrupted for restart replay: ${prepared.convIds.join(", ")}`);
          server.sendTo(client, { type: "shutdown_prepared", reqId: cmd.reqId, convIds: prepared.convIds, stillStreaming: prepared.stillStreaming });
          break;
        }
        server.sendTo(client, { type: "ack", reqId: cmd.reqId });
        break;
      }

      case "restart_daemon": {
        if (!lifecycle.requestRestart) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: "This daemon instance cannot restart itself." });
          break;
        }
        beginDaemonShutdown("restart");
        server.sendTo(client, { type: "ack", reqId: cmd.reqId });
        log("info", "handler: connected client requested an instance-local daemon restart");
        // Let the acknowledgement enter the socket buffer before shutdown closes
        // every client. The owning service/exotest supervisor performs relaunch.
        setTimeout(() => lifecycle.requestRestart?.(), 0);
        break;
      }

      // ── Conversation lifecycle commands ───────────────────────────

      case "new_conversation": {
        let id = cmd.convId ?? convStore.generateId();
        while (!cmd.convId && (convStore.hasConversation(id) || convStore.hasDeletedConversation(id))) {
          id = convStore.generateId();
        }
        if (cmd.draftToolPolicyId !== undefined) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: id, message: "Tool selection is retired." });
          break;
        }
        if (cmd.convId && (!isSafeClientConversationId(cmd.convId) || conversationIdTaken(cmd.convId))) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: "Invalid or duplicate client-supplied conversation id" });
          break;
        }
        // An app conversation (docs/app-api.md): validate its own fields first.
        let appSpec: AppCreateSpec | null;
        try {
          appSpec = parseAppCreate(cmd, client);
          if (appSpec) {
            const refused = (["subagent", "delegation", "goalObjective", "initialMessage", "folderId", "titleContext"] as const)
              .find(field => cmd[field] !== undefined && cmd[field] !== null && cmd[field] !== false);
            if (refused) throw new Error(`${refused} is not available for app conversations`);
          }
        } catch (error) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: id, message: error instanceof Error ? error.message : String(error) });
          break;
        }
        const conversationDefaults = effectiveConversationDefaults();
        let delegationSelection: ReturnType<typeof resolveDelegationModel> | undefined;
        if (cmd.subagent || cmd.delegation) {
          try { delegationSelection = resolveDelegationModel(cmd); }
          catch (error) {
            server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: id, message: error instanceof Error ? error.message : String(error) });
            break;
          }
        }
        const inferredProvider = inferProviderForModel(cmd.model);
        const provider = delegationSelection?.provider ?? cmd.provider ?? inferredProvider ?? conversationDefaults.provider;
        const requestedModel = delegationSelection?.model ?? cmd.model;
        const providerInfo = getProvider(provider);
        if (!providerInfo) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: id, message: `Unknown provider: ${provider}` });
          break;
        }
        if (requestedModel && !isKnownModel(provider, requestedModel) && !allowsCustomModels(provider)) {
          server.sendTo(client, {
            type: "error",
            reqId: cmd.reqId,
            convId: id,
            message: unknownModelMessage(provider, requestedModel),
          });
          break;
        }
        const model = requestedModel ?? (provider === conversationDefaults.provider ? conversationDefaults.model : getDefaultModel(provider));
        const daybreakError = daybreakSelectionError(provider, model);
        if (daybreakError) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: id, message: daybreakError });
          break;
        }
        const defaultEffort = provider === conversationDefaults.provider && model === conversationDefaults.model
          ? conversationDefaults.effort
          : undefined;
        const effort = delegationSelection?.effort ?? normalizeEffort(provider, model, cmd.effort ?? defaultEffort);
        const requestedFastMode = isFastMode(cmd.fastMode)
          ? cmd.fastMode
          : (delegationSelection?.fastMode ?? (provider === conversationDefaults.provider && model === conversationDefaults.model ? conversationDefaults.fastMode : false));
        if (cmd.fastMode !== undefined && (!isFastMode(cmd.fastMode) || (cmd.fastMode && !supportsFastMode(provider, model, cmd.fastMode)))) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: id, message: `Fast mode is only available for ${provider} conversations that support it.` });
          break;
        }
        const fastMode = supportsFastMode(provider, model, requestedFastMode) ? requestedFastMode : false;
        if (appSpec) {
          try { checkAppToolsForModel(appSpec, provider, model); } catch (error) {
            server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: id, message: error instanceof Error ? error.message : String(error) });
            break;
          }
        }
        const initialMessage = cmd.initialMessage;
        const goalObjective = cmd.goalObjective?.trim();
        if (goalObjective && cmd.goalMaxTimeMs !== undefined && (!Number.isSafeInteger(cmd.goalMaxTimeMs) || cmd.goalMaxTimeMs <= 0)) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: "Goal max time must be a positive number of milliseconds." });
          break;
        }
        const titleContext = cmd.titleContext?.trim();
        if (provider === "openai" && (initialMessage || goalObjective)
            && rejectDuringOpenAIAccountMutation(client, cmd.reqId, id)) break;
        if (goalObjective && !hasConfiguredCredentials(provider)) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: id, message: `Not authenticated for provider ${provider}. Run: bun run src/main.ts login ${provider}` });
          break;
        }
        if (initialMessage) {
          if (!hasConfiguredCredentials(provider)) {
            server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: id, message: `Not authenticated for provider ${provider}. Run: bun run src/main.ts login ${provider}` });
            break;
          }
          if (initialMessage.images?.length && !supportsImageInputs(provider, model)) {
            server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: id, message: `Image inputs are not supported by ${provider}/${model}. Remove the attachment or switch to a vision-capable model.` });
            break;
          }
        }

        if (initialMessage && !acceptVoice(client, cmd.reqId, id, { provider, model }, initialMessage)) break;
        const stillCurrent = appSpec && appClientGuard(client);
        if (appSpec) {
          try { await registerAppCreate(id, appSpec); } catch (error) {
            abandonAppCreate(id);
            server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: id, message: error instanceof Error ? error.message : String(error) });
            break;
          }
          if (appSpec.lifetime === "ephemeral" && !stillCurrent?.()) {
            abandonAppCreate(id);
            if (!client.socket.destroyed) server.sendTo(client, { type: "error", reqId: cmd.reqId, message: "App session changed during creation" });
            break;
          }
        }
        const title = cmd.title ?? (initialMessage || goalObjective || titleContext ? PENDING_TITLE : undefined);
        // Creation can add folders and one chat. Building every other chat's
        // live summary twice here stalls clients during a burst of agents.
        const previousFolders = cmd.subagent || appSpec?.lifetime === "saved" ? convStore.listFolders() : null;
        const subagentFolder = cmd.subagent
          ? convStore.ensureTopLevelFolder(SUBAGENTS_FOLDER_NAME, { mutedOnCreate: true })
          : null;
        if (cmd.subagent && !subagentFolder) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: `Failed to create ${SUBAGENTS_FOLDER_NAME} folder` });
          break;
        }
        let appFolderId: string | null = null;
        if (appSpec) {
          try {
            if (appSpec.lifetime === "saved") appFolderId = ensureAppFolder(appSpec.app);
          } catch (error) {
            abandonAppCreate(id);
            server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: id, message: error instanceof Error ? error.message : String(error) });
            break;
          }
        }
        const folderId = subagentFolder?.id ?? appFolderId ?? cmd.folderId ?? null;
        // Its first message is told about the client machines (and which one
        // it was written on) and the goal (set just below) like any other.
        if (initialMessage) noteUserWroteFrom(client, id);
        const subagentPolicy = cmd.subagent ? { parentConversationId: null, allowEdits: false, parentSystemInstructions: "" } : undefined;
        const notices = initialMessage ? turnNoticeMessages(pendingTurnNotices({
          id,
          provider,
          messages: [],
          subagentPolicy: subagentPolicy ?? null,
          goal: goalObjective ? { status: "active", objective: goalObjective } : null,
          folderAgents: convStore.currentFolderAgents(id, { folderId }),
        }), model, initialMessage.startedAt) : [];
        let stopped = false;
        let restartWarning: string | undefined;
        if (initialMessage) {
          const created = convStore.createWithInitialUserMessage(
            id,
            provider,
            model,
            title,
            effort,
            fastMode,
            cmd.subagent
              ? { ...initialMessage, automation: { kind: "exo_send" } }
              : appSpec ? initialMessage : { ...initialMessage, ...ownerChatPrompt(id, { subagentPolicy: null }, initialMessage.text, undefined) },
            folderId,
            notices,
            subagentPolicy,
          );
          const save = convStore.confirmFirstPrompt(created);
          const reservation = convStore.tryBeginStreamHandoff(id, initialMessage.startedAt);
          try {
            await save;
          } catch (error) {
            server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: id,
              message: `Could not save the message: ${error instanceof Error ? error.message : String(error)}` });
            break;
          }
          stopped = !reservation || convStore.getStreamHandoffToken(id) !== reservation;
          const shutdown = getDaemonShutdownMode();
          if (!stopped && shutdown === "restart") {
            try {
              holdFirstPromptForRestart(id, initialMessage.startedAt);
            } catch (error) {
              convStore.clearStreamHandoff(id);
              // Rejecting the creation now would give the client another copy.
              restartWarning = `The message is saved, but could not be scheduled for replay after restart: ${error instanceof Error ? error.message : String(error)}`;
              log("error", `handler: ${id}: ${restartWarning}`);
            }
          } else if (!stopped) {
            convStore.clearStreamHandoff(id);
            stopped = shutdown === "stop";
          }
          if (!convStore.hasConversation(id)) {
            server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: id, message: "The conversation was deleted." });
            break;
          }
        } else if (appSpec) {
          try {
            convStore.create(id, provider, model, title?.trim().slice(0, 200), effort, fastMode, folderId);
          } catch (error) {
            abandonAppCreate(id);
            throw error;
          }
          // It may have left while the record was stored.
          if (stillCurrent?.()) setAppConversationOwner(id, client);
        } else {
          convStore.create(id, provider, model, title, effort, fastMode, folderId);
        }
        if (subagentPolicy && !initialMessage) convStore.setSubagentPolicy(id, subagentPolicy);
        // Stop may already have cancelled the first prompt while it was saving.
        const goalResult = goalObjective ? setConversationGoal(id, goalObjective, { maxTimeMs: cmd.goalMaxTimeMs, pausedByUser: stopped }) : null;
        const goal = goalResult?.goal ?? null;
        if (goal) scheduleGoalTimeLimit(server, id);
        log("info", `handler: created conversation ${id} (provider=${provider}, model=${model}, fastMode=${fastMode}, ${appSpec ? `app=${appSpec.app}, lifetime=${appSpec.lifetime}` : `title="${title ?? ""}"`}, initialMessage=${Boolean(initialMessage)}, folderId=${folderId ?? "root"})`);

        const appRecord = appSpec ? getAppRecord(id) : undefined;
        // An app may put files there before the first turn.
        if (appRecord && !appWorkingDirectory(id)) await readyConversationWorkspace(id);
        server.sendTo(client, {
          type: "conversation_created",
          reqId: cmd.reqId,
          convId: id,
          provider,
          model,
          effort,
          fastMode,
          goal,
          ...(appRecord ? { app: appConversationInfo(appRecord) } : {}),
        });
        if (restartWarning) server.sendTo(client, { type: "error", convId: id, message: restartWarning });
        if (appRecord) announceAppConversation(id, client);
        broadcastConversationUpdated(server, id);
        if (previousFolders) {
          const summary = isHiddenConversation(id) ? null : convStore.getSummary(id);
          broadcastSidebarStatePatch(
            { folders: previousFolders, conversations: [] },
            { folders: convStore.listFolders(), conversations: summary ? [summary] : [] },
          );
        }

        if (goalObjective && !initialMessage) {
          server.subscribe(client, id);
          server.sendToSubscribers(id, { type: "goal_updated", reqId: cmd.reqId, convId: id, goal, message: goalResult?.message ?? `Goal set: ${goalObjective}` });
          startTitleGeneration(server, id, { extraContext: goalObjective });
          void orchestrateGoalCycle(server, id, buildOrchestrationCallbacks(id)).catch((err) => {
            log("error", `handler: initial new-conversation goal continuation failed for ${id}: ${err instanceof Error ? err.message : String(err)}`);
          });
        } else if (titleContext && !initialMessage) {
          startTitleGeneration(server, id, { extraContext: titleContext });
        }

        if (initialMessage) {
          // The creating client already has the local user echo and pending AI.
          // Subscribe it before starting the turn so it receives the stream as
          // soon as it processes the preceding conversation_created event.
          server.subscribe(client, id);
          announceTurnNotices(server, id, notices);
          if (stopped || getDaemonShutdownMode()) break;
          const turn = orchestrateReplayConversation(
            server,
            client,
            cmd.reqId,
            id,
            initialMessage.startedAt,
            buildOrchestrationCallbacks(id),
            { subagentMaxDepth: null },
          );
          trackFirstPromptAdmission(id, initialMessage.startedAt, turn);
          maybeStartAutoTitleGeneration(id);
          await turn;
        }
        break;
      }

      case "subscribe": {
        server.subscribe(client, cmd.convId);
        btwManager.sendSnapshot(client, cmd.convId);
        // Clear unread when a client views the conversation
        if (convStore.clearUnread(cmd.convId)) {
          broadcastConversationUpdated(server, cmd.convId);
        }
        server.sendTo(client, { type: "ack", reqId: cmd.reqId, convId: cmd.convId });
        break;
      }

      case "client_capabilities": {
        for (const capability of cmd.capabilities) {
          if (capability === "targeted-unwind"
              || capability === "sidebar-reorder-delta"
              || capability === "sidebar-state-patch"
              || capability === "history-block-pagination"
              || capability === "token-stats-on-demand"
              || capability === "sidebar-digest-sync"
              || capability === "update-status-push"
              || capability === "sidebar-incremental"
              || capability === "client-exec-alive"
              || capability === "queue-image-reuse"
              || capability === "history-folded-elision"
              || capability === "history-chat-ranges"
              || capability === "history-revisions"
              || capability === "history-push"
              || capability === "turn-catchup" || capability === "drawings-shown") client.capabilities.add(capability);
        }
        if (cmd.capabilities.includes("scratchpad") && !client.app && !client.providerProxyLink
            && !client.capabilities.has("scratchpad")) {
          client.capabilities.add("scratchpad");
          client.scratchpadHashes = new Set(Array.isArray(cmd.scratchpadHashes)
            ? cmd.scratchpadHashes.filter((hash): hash is string => typeof hash === "string").slice(0, 1024)
            : []);
          for (const convId of client.subscriptions) {
            scratchpads.watch(convId);
            const entry = scratchpads.get(convId);
            if (entry) sendScratchpad(client, convId, entry);
          }
        }
        if (cmd.capabilities.includes("machine-resources") && !client.app && !client.providerProxyLink) {
          client.capabilities.add("machine-resources");
          machineResources.add(client);
        }
        if (client.capabilities.has("sidebar-digest-sync") && isSidebarDigest(cmd.sidebarDigest)) {
          client.sidebarDigest = cmd.sidebarDigest;
        }
        if (client.capabilities.has("sidebar-incremental") && isSidebarViewHint(cmd.sidebarView)) {
          client.sidebarView = cmd.sidebarView;
        }
        if (cmd.localTerminal === true && !client.app) client.localTerminal = true;
        if (cmd.clientHost) {
          attachClientHost(client, cmd.clientHost, event => server.sendTo(client, event), {
            via: "tui",
            reportsAlive: client.capabilities.has("client-exec-alive"),
          });
        }
        if (cmd.app !== undefined) welcomeAppClient(client, cmd);
        break;
      }

      case "client_exec_result":
      case "provider_proxy_client_exec_result": {
        settleClientExec(client, cmd);
        break;
      }

      case "client_exec_alive":
      case "provider_proxy_client_exec_alive": {
        clientExecAlive(client, cmd.execIds);
        break;
      }

      // ── /proxy ─────────────────────────────────────────────────────

      case "provider_proxy": {
        const reply = (message?: string, error = false) => server.sendTo(client, {
          type: "provider_proxies", reqId: cmd.reqId, proxies: providerProxies.list(),
          ...(message ? { message } : {}), ...(error ? { error } : {}),
        });
        try {
          if (cmd.action === "status") reply();
          else if (cmd.action === "off") reply(providerProxies.off(String(cmd.provider ?? "")));
          else if (cmd.action === "set" || cmd.action === "set_untrusted") {
            // Clients predating trust selection only knew remote-only Gemini.
            const untrusted = cmd.action === "set_untrusted" || (cmd.provider === "gemini" && cmd.trusted !== true);
            reply(await providerProxies.set(String(cmd.provider ?? ""), String(cmd.alias ?? ""), untrusted));
          } else reply(`Unknown /proxy action: ${String(cmd.action)}`, true);
        } catch (error) {
          reply(error instanceof Error ? error.message : String(error), true);
        }
        break;
      }

      case "provider_proxy_hello":
        providerProxyEndpointFor(client, true)!.handle(cmd);
        // The linking daemon's machine: client_bash runs there over this link.
        if (cmd.clientHost) attachClientHost(client, cmd.clientHost, event => server.sendTo(client, event), { via: "daemon", reportsAlive: true });
        break;

      case "provider_proxy_open":
      case "provider_proxy_ws_send":
      case "provider_proxy_cancel":
      case "provider_proxy_status":
      case "provider_proxy_consume_reset":
      case "provider_proxy_accounts":
      case "provider_proxy_exec":
      case "provider_proxy_exec_cancel":
      case "provider_proxy_ping": {
        const endpoint = providerProxyEndpointFor(client, false);
        if (endpoint) {
          endpoint.handle(cmd as ProviderProxyLinkCommand);
          break;
        }
        const message = "Send provider_proxy_hello first.";
        if (cmd.type === "provider_proxy_open") server.sendTo(client, { type: "provider_proxy_end", streamId: cmd.streamId, error: message });
        else if (cmd.type === "provider_proxy_exec") server.sendTo(client, { type: "provider_proxy_exec_result", execId: cmd.execId, output: "", byteTruncated: false, exitCode: null, signal: null, timedOut: false, error: message });
        else server.sendTo(client, { type: "error", reqId: "reqId" in cmd ? cmd.reqId : undefined, message });
        break;
      }
      case "unsubscribe": {
        server.unsubscribe(client, cmd.convId);
        // Its copy, followed by events while open, is brought up to date (or confirmed) now and kept current from here.
        const records = copyRecords.get(client);
        const record = records?.get(cmd.convId);
        if (records && record) {
          record.left = true;
          pushCopyUpdate(client, records, cmd.convId, record);
        }
        server.sendTo(client, { type: "ack", reqId: cmd.reqId, convId: cmd.convId });
        break;
      }

      case "abort": {
        const ac = convStore.getActiveJob(cmd.convId);
        const activeStartedAt = convStore.getStreamingStartedAt(cmd.convId);
        const targetsActiveStream = acceptStreamStop(cmd);
        const userStop = targetsActiveStream && cmd.reason !== "daemon-restart";
        if (userStop) {
          // Cancel admission immediately, even while a cold worker read is in
          // flight. Never wait for archive loading before acknowledging Stop.
          if (convStore.isStreaming(cmd.convId) && convStore.getActiveJobKind(cmd.convId) !== "maintenance"
              && !hasPendingDeferredChronoSleep(cmd.convId)) rememberSubagentStop(cmd.convId);
          if (!ac) convStore.clearStreamHandoff(cmd.convId);
          const conv = convStore.getCached(cmd.convId);
          if ((conv?.goal ?? convStore.getIndexedSummary(cmd.convId)?.goal)?.status === "active") {
            if (conv) applyUserGoalAction(conv, "pause");
            else convStore.updateGoalStatus(cmd.convId, "paused", { reason: "Paused by user." });
            convStore.clearGoalContinuationAfterStream(cmd.convId);
            convStore.clearStreamHandoff(cmd.convId);
            cancelSuspendedTurn(server, cmd.convId);
            sendGoalUpdated(cmd.convId, cmd.reqId, "Goal paused. Use /goal resume to continue.");
          }
        }
        if (ac && targetsActiveStream) {
          ac.abort(cmd.reason === "daemon-restart" ? "daemon-restart" : undefined);
          log("info", `handler: abort requested for ${cmd.convId}${cmd.reason ? ` (${cmd.reason})` : ""}`);
        } else if (ac && !targetsActiveStream) {
          log("info", `handler: ignored stale abort for ${cmd.convId} (expected stream ${cmd.expectedStartedAt}, active stream ${activeStartedAt})`);
        }
        // The TUI stops retrying on ack. Signal immediately, but do not
        // confirm Stop while a crash would still replay the cancelled turn.
        // A retry can arrive after cleanup, when the same Stop looks stale.
        if (cmd.reason !== "daemon-restart") {
          try {
            await Promise.all([
              diskSettled(liveTurnsPath(), refreshRestartRecoverableJobs), pendingSubagentNotificationsStored(cmd.convId),
              // Otherwise a reconnect could replay a still-unconfirmed first prompt without its Stop.
              convStore.firstPromptSave(cmd.convId)?.catch(() => {}),
            ]);
          } catch (error) {
            server.sendTo(client, {
              type: "error", reqId: cmd.reqId, convId: cmd.convId,
              message: `Stop requested, but could not save it for restart: ${error instanceof Error ? error.message : String(error)}`,
            });
            break;
          }
        }
        server.sendTo(client, { type: "ack", reqId: cmd.reqId, convId: cmd.convId });
        break;
      }

      case "background_tool": {
        const session = getClaudeCodeSession(cmd.convId);
        const changedTurn = cmd.expectedTurnId !== undefined
          ? cmd.expectedTurnId !== convStore.getStreamTurnId(cmd.convId)
          : cmd.expectedStartedAt !== undefined && cmd.expectedStartedAt !== convStore.getStreamingStartedAt(cmd.convId);
        const expected = cmd.expectedToolCallIds;
        let changedTools = false;
        if (expected !== undefined) {
          const running = outstandingToolCallIds(
            convStore.getStreamingCommittedBlocks(cmd.convId), convStore.getCurrentStreamingBlocks(cmd.convId) ?? [],
          );
          changedTools = !Array.isArray(expected) || running.length !== expected.length
            || running.some((id, i) => id !== expected[i])
            || (session !== undefined && !session.foregroundCallsAreVisible(running))
            || (!running.length && convStore.getActiveBackgroundableToolName(cmd.convId) !== null);
        }
        if (changedTurn || changedTools) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: "The running tools changed." });
          break;
        }
        // Claude Code runs its own tools, so its process moves those; a chrono call it made is Exocortex's.
        const movingInClaudeCode = session?.backgroundForegroundCalls() ?? false;
        const result = convStore.backgroundActiveTool(cmd.convId);
        if (result === "none" && !movingInClaudeCode) sendBackgroundToolWarning(cmd.convId, "No backgroundable tool call is currently running.");
        log("info", `handler: background_tool requested for ${cmd.convId}: ${movingInClaudeCode ? "moving in Claude Code" : result}`);
        server.sendTo(client, { type: "ack", reqId: cmd.reqId, convId: cmd.convId });
        break;
      }

      case "prewarm_conversation": {
        const summary = convStore.getSummary(cmd.convId);
        const draft = !summary && cmd.draft === true && typeof cmd.convId === "string" && cmd.convId.length <= 80
          && isSafeClientConversationId(cmd.convId) && !convStore.hasDeletedConversation(cmd.convId);
        if ((!summary && !draft) || (summary && summary.provider !== "openai") || convStore.isStreaming(cmd.convId)
            || openAIAccountMutationInFlight) {
          if (cmd.reqId) server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: "Conversation cannot be prewarmed now." });
          break;
        }
        void getProviderAdapter("openai").prewarmConversation?.(cmd.convId)
          .then(() => {
            if (cmd.reqId) server.sendTo(client, { type: "ack", reqId: cmd.reqId, convId: cmd.convId });
          })
          .catch((err) => {
            log("debug", `openai prewarm failed for ${cmd.convId}: ${err instanceof Error ? err.message : err}`);
            if (cmd.reqId) server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: "OpenAI prewarm failed; normal send can still connect." });
          });
        break;
      }

      case "btw_query": {
        if (isAppConversation(cmd.convId)) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: "BTW is not available in app conversations." });
          break;
        }
        await btwManager.start(client, cmd, olderForAside);
        break;
      }

      case "btw_followup": {
        if (isAppConversation(cmd.convId)) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: "BTW is not available in app conversations." });
          break;
        }
        await btwManager.followup(client, cmd, olderForAside);
        break;
      }

      case "btw_close": {
        const result = await btwManager.close(client, cmd.convId, cmd.sessionId, true, cmd);
        if (result === "already_closed" && !cmd.sessionId) {
          server.sendTo(client, { type: "ack", reqId: cmd.reqId });
        }
        break;
      }

      case "set_goal": {
        const conv = convStore.get(cmd.convId);
        if (!conv) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Conversation ${cmd.convId} not found` });
          break;
        }
        if (conv.provider === "openai" && (cmd.action === "set" || cmd.action === "resume")
            && rejectDuringOpenAIAccountMutation(client, cmd.reqId, cmd.convId)) break;

        if (cmd.action === "set") {
          const objective = cmd.objective?.trim();
          if (!objective) {
            server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: "Usage: /goal <objective>" });
            break;
          }
          const result = setConversationGoal(cmd.convId, objective, { maxTimeMs: cmd.maxTimeMs });
          if (!result.ok) {
            server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: result.message });
            break;
          }
          scheduleGoalTimeLimit(server, cmd.convId);
          if (cancelDeferredChronoSleep(cmd.convId)) broadcastConversationHistoryUpdated(server, cmd.convId);
          const goal = sendGoalUpdated(cmd.convId, cmd.reqId, result.message);
          log("info", `handler: set goal for ${cmd.convId}: "${objective.slice(0, 80)}"`);
          if (goal?.status === "active" && convStore.isStreaming(cmd.convId)) {
            convStore.requestGoalContinuationAfterStream(cmd.convId);
          } else if (goal?.status === "active") {
            void orchestrateGoalCycle(server, cmd.convId, buildOrchestrationCallbacks(cmd.convId), { subagentMaxDepth: null }).catch((err) => {
              log("error", `handler: initial goal continuation failed for ${cmd.convId}: ${err instanceof Error ? err.message : String(err)}`);
            });
          }
          break;
        }

        if (cmd.action === "resume") {
          const result = applyUserGoalAction(conv, "resume");
          if (result.ok) scheduleGoalTimeLimit(server, cmd.convId);
          const goal = sendGoalUpdated(cmd.convId, cmd.reqId, result.message);
          if (result.ok && goal?.status === "active" && !convStore.isStreaming(cmd.convId)) {
            void orchestrateGoalCycle(server, cmd.convId, buildOrchestrationCallbacks(cmd.convId), { subagentMaxDepth: null }).catch((err) => {
              log("error", `handler: resumed goal continuation failed for ${cmd.convId}: ${err instanceof Error ? err.message : String(err)}`);
            });
          } else if (result.ok && goal?.status === "active") {
            convStore.requestGoalContinuationAfterStream(cmd.convId);
            log("info", `handler: resumed goal for ${cmd.convId} while streaming; continuation will run after the active stream stops`);
          }
          break;
        }

        const hadGoal = !!conv.goal;
        const result = applyUserGoalAction(conv, cmd.action);
        if (cmd.action !== "show" && result.ok && hadGoal) {
          convStore.clearGoalContinuationAfterStream(cmd.convId);
          if (cmd.action === "pause") {
            convStore.clearStreamHandoff(cmd.convId);
            cancelSuspendedTurn(server, cmd.convId);
            convStore.getActiveJob(cmd.convId)?.abort("goal-state-changed");
          }
        }
        const goalEvent = { type: "goal_updated" as const, reqId: cmd.reqId, convId: cmd.convId, goal: result.goal, message: result.message };
        server.sendTo(client, goalEvent);
        if (cmd.action !== "show") server.sendToSubscribersExcept(cmd.convId, goalEvent, client);
        if (cmd.action !== "show") broadcastConversationUpdated(server, cmd.convId);

        break;
      }

      case "chrono": {
        if (!convStore.hasConversation(cmd.convId)) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Conversation ${cmd.convId} not found` });
          break;
        }
        const outcome = await runChronoCommand(cmd);
        server.sendTo(client, outcome.event ?? { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: outcome.error ?? "Chrono command failed." });
        if (cmd.action !== "list" && outcome.event) log("info", `handler: /chrono ${cmd.action} for ${cmd.convId}`);
        break;
      }

      case "manage_external_tool_daemon": {
        try {
          const status = await manageExternalToolDaemon(cmd.toolName, cmd.action);
          server.sendTo(client, { type: "external_tool_daemon_result", reqId: cmd.reqId, status });
          log("info", `handler: external tool daemon ${cmd.action} ${cmd.toolName} -> ${status.message}`);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message });
        }
        break;
      }

      // ── External notification routing ─────────────────────────────

      case "register_external_notification_source": {
        try {
          const source = registerExternalNotificationSource({ toolName: cmd.toolName, ...cmd.source });
          server.sendTo(client, { type: "external_notification_source", reqId: cmd.reqId, source });
        } catch (err) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: err instanceof Error ? err.message : String(err) });
        }
        break;
      }

      case "list_external_notification_sources": {
        server.sendTo(client, {
          type: "external_notification_sources",
          reqId: cmd.reqId,
          sources: listExternalNotificationSources(cmd.toolName),
        });
        break;
      }

      case "list_external_notification_subscriptions": {
        server.sendTo(client, {
          type: "external_notification_subscriptions",
          reqId: cmd.reqId,
          subscriptions: listExternalNotificationSubscriptions({
            toolName: cmd.toolName,
            sourceId: cmd.sourceId,
            convId: cmd.convId,
          }),
        });
        break;
      }

      case "subscribe_external_notification": {
        try {
          if (!convStore.getSummary(cmd.convId)) throw new Error(`Conversation ${cmd.convId} not found`);
          const subscription = subscribeExternalNotification({
            toolName: cmd.toolName,
            sourceId: cmd.sourceId,
            sourceLabel: cmd.sourceLabel,
            sourceDescription: cmd.sourceDescription,
            name: cmd.name,
            convId: cmd.convId,
            delivery: cmd.delivery,
            softWake: cmd.softWake,
          });
          server.sendTo(client, { type: "external_notification_subscription", reqId: cmd.reqId, subscription });
        } catch (err) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: err instanceof Error ? err.message : String(err) });
        }
        break;
      }

      case "unsubscribe_external_notification": {
        try {
          const removed = unsubscribeExternalNotification({
            subscriptionId: cmd.subscriptionId,
            toolName: cmd.toolName,
            sourceId: cmd.sourceId,
            convId: cmd.convId,
          });
          server.sendTo(client, {
            type: "external_notification_subscriptions",
            reqId: cmd.reqId,
            removed,
            subscriptions: listExternalNotificationSubscriptions({
              toolName: cmd.toolName,
              sourceId: cmd.sourceId,
              convId: cmd.convId,
            }),
          });
        } catch (err) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: err instanceof Error ? err.message : String(err) });
        }
        break;
      }

      case "update_external_notification_subscription": {
        try {
          const subscription = updateExternalNotificationSubscription(cmd.subscriptionId, {
            delivery: cmd.delivery,
            softWake: cmd.softWake,
            enabled: cmd.enabled,
            name: cmd.name,
          });
          server.sendTo(client, { type: "external_notification_subscription", reqId: cmd.reqId, subscription });
        } catch (err) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: err instanceof Error ? err.message : String(err) });
        }
        break;
      }

      case "publish_external_notification": {
        const deliveries: import("./protocol").ExternalNotificationPublishDelivery[] = [];
        const eventId = cmd.eventId?.trim();
        const text = cmd.text?.trim();
        if (!eventId || eventId.length > 300 || /[\r\n\0]/.test(eventId)) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: "Invalid external notification eventId" });
          break;
        }
        if (!text || text.length > 100_000) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: "External notification text must contain 1-100000 characters" });
          break;
        }
        if (cmd.data !== undefined) {
          let serializedData: string;
          try {
            serializedData = JSON.stringify(cmd.data);
          } catch {
            server.sendTo(client, { type: "error", reqId: cmd.reqId, message: "External notification data must be JSON-serializable" });
            break;
          }
          if (serializedData.length > 100_000) {
            server.sendTo(client, { type: "error", reqId: cmd.reqId, message: "External notification data must contain no more than 100000 characters" });
            break;
          }
        }

        for (const subscription of listExternalNotificationSubscriptions({ toolName: cmd.toolName, sourceId: cmd.sourceId })) {
          if (!subscription.enabled) continue;
          const deliveryKey = `${subscription.id}\0${eventId}`;
          while (deliveringNotifications.has(deliveryKey)) await deliveringNotifications.get(deliveryKey);
          if (hasExternalNotificationReceipt(subscription.id, eventId)) {
            deliveries.push({ subscriptionId: subscription.id, convId: subscription.convId, status: "duplicate" });
            continue;
          }
          if (!convStore.getSummary(subscription.convId)) {
            deliveries.push({ subscriptionId: subscription.id, convId: subscription.convId, status: "failed", message: "Conversation not found" });
            continue;
          }

          const envelope = buildExternalNotificationEnvelope(subscription, {
            eventId,
            text,
            occurredAt: cmd.occurredAt,
            ...(cmd.data !== undefined ? { data: cmd.data } : {}),
          });
          const finished = Promise.withResolvers<void>();
          deliveringNotifications.set(deliveryKey, finished.promise);
          try {
            if (subscription.delivery === "soft") {
              const queued = await enqueueExternalNotificationSoftWake(subscription, {
                eventId,
                text,
                ...(cmd.data !== undefined ? { data: cmd.data } : {}),
                ...(Number.isFinite(cmd.occurredAt) ? { occurredAt: cmd.occurredAt } : {}),
              });
              recordExternalNotificationReceipt(subscription.id, eventId);
              deliveries.push({
                subscriptionId: subscription.id,
                convId: subscription.convId,
                status: queued.duplicate ? "duplicate" : "queued",
              });
            } else if (subscription.delivery === "inbox") {
              if (!await convStore.appendExternalInboxNotification(subscription.convId, envelope, Date.now(), subscription.id)) {
                throw new Error("Conversation not found");
              }
              recordExternalNotificationReceipt(subscription.id, eventId);
              broadcastConversationHistoryUpdated(server, subscription.convId);
              broadcastConversationUpdated(server, subscription.convId);
              deliveries.push({ subscriptionId: subscription.id, convId: subscription.convId, status: "inbox" });
            } else {
              // A durable queue entry closes the crash window between accepting an
              // external event and starting its autonomous model turn. The normal
              // queue scheduler starts it immediately when idle or after the
              // conversation's active turn when busy.
              const queueId = `external:${subscription.id}:${eventId}`;
              await convStore.pushQueuedMessage(
                subscription.convId,
                envelope,
                "next-turn",
                undefined,
                null,
                undefined,
                queueId,
                Date.now(),
                { kind: "external_notification", sourceId: subscription.id },
              );
              recordExternalNotificationReceipt(subscription.id, eventId);
              deliveries.push({ subscriptionId: subscription.id, convId: subscription.convId, status: "queued" });
            }
          } catch (err) {
            deliveries.push({
              subscriptionId: subscription.id,
              convId: subscription.convId,
              status: "failed",
              message: err instanceof Error ? err.message : String(err),
            });
          } finally {
            deliveringNotifications.delete(deliveryKey);
            finished.resolve();
          }
        }

        // The publisher does not send these again. What was delivered stays so if the note of it cannot be saved.
        await externalNotificationsSaved().catch(() => {});
        server.sendTo(client, {
          type: "external_notification_publish_result",
          reqId: cmd.reqId,
          toolName: cmd.toolName,
          sourceId: cmd.sourceId,
          eventId,
          deliveries,
        });
        break;
      }

      // ── Assistant turn commands ───────────────────────────────────

      case "send_message": {
        // Written on one of the user's machines: the model is told which.
        noteUserWroteFrom(client, cmd.convId);
        // App clients may leave the prompt's time to the daemon's clock.
        if (typeof cmd.startedAt !== "number" || !Number.isFinite(cmd.startedAt)) cmd.startedAt = Date.now();
        // An app client resending a prompt after a reconnect (same startedAt): wait for that turn, never run it twice.
        if (cmd.awaitResult === true && isAppConversation(cmd.convId)
            && (directSendStored(cmd.convId, cmd.startedAt) || storedBefore)
            && !appTurnSentByAnother(cmd.convId, cmd.startedAt, client)) {
          const turnId = String(cmd.startedAt);
          const last = getAppRecord(cmd.convId)?.lastTurnResult;
          if (last?.turnId === turnId) server.sendTo(client, { ...repeatedTurnResult(client, last), ...(cmd.reqId ? { reqId: cmd.reqId } : {}) });
          else if (convStore.isStreaming(cmd.convId)) registerTurnAwait(client, cmd.reqId, cmd.convId, turnId);
          else server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: "That prompt was sent before and its turn's result is no longer known" });
          break;
        }
        rememberSentImages(cmd.convId, cmd.images);
        if (isAppConversation(cmd.convId)) {
          // App conversations get no generated title: the first line of their first prompt.
          const summary = convStore.getIndexedSummary(cmd.convId);
          if (summary && !summary.title.trim() && cmd.text.trim()) convStore.rename(cmd.convId, appTitleFromPrompt(cmd.text), false);
        }
        const awaited = cmd.awaitResult === true ? { client, reqId: cmd.reqId, convId: cmd.convId, turnId: String(cmd.startedAt) } : null;
        // Answered with turn_result when its turn ends (app-api.ts), unless refused before it starts.
        if (awaited) registerTurnAwait(client, awaited.reqId, awaited.convId, awaited.turnId);
        const dropAwait = (outcome?: AssistantTurnOutcome) => {
          if (awaited && !outcome?.suspended) dropTurnAwait(client, awaited.reqId, awaited.convId, awaited.turnId);
        };
        const target = convStore.getPolicyMetadata(cmd.convId);
        // Reconnects need the original admission's verdict, even if /model
        // has since selected a destination that cannot take a new upload.
        const directSendId = directId(cmd);
        const repeat = cmd.acceptAck === true && !awaited && !cmd.detached
          && (storedBefore || directSendStored(cmd.convId, cmd.startedAt, directSendId) !== undefined);
        if (!repeat && !acceptVoice(client, cmd.reqId, cmd.convId, target, cmd)) {
          dropAwait();
          break;
        }
        if (target && (cmd.delegation || target.subagentPolicy)) {
          try { assertDelegationModel(target.provider, target.model, cmd.legacy); }
          catch (error) {
            dropAwait();
            server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: error instanceof Error ? error.message : String(error) });
            break;
          }
        }
        if (target?.provider === "openai"
            && rejectDuringOpenAIAccountMutation(client, cmd.reqId, cmd.convId)) {
          dropAwait();
          break;
        }
        const callbacks = buildOrchestrationCallbacks(cmd.convId);
        if (cmd.detached) {
          if (cmd.notifyParent?.convId === cmd.convId) {
            dropAwait();
            server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: "Cannot notify the same conversation that is running the detached task." });
            break;
          }
          if (convStore.isStreaming(cmd.convId)) {
            dropAwait();
            server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: "Already streaming" });
            break;
          }
          const trackedParentId = cmd.notifyParent?.convId;
          let notificationId: string | undefined;
          // Detached sends to ordinary existing conversations are not child
          // subagent tasks. Conversations explicitly created as subagents retain
          // that classification when another turn is sent to them.
          const trackAsSubagent = Boolean(target?.subagentPolicy);
          if (cmd.notifyParent) {
            try {
              // The sender asked to hear this turn's reply, so it reports even while the target still works.
              notificationId = notificationRuntime.begin(cmd.notifyParent, cmd.convId, cmd.text, cmd.startedAt, null, trackAsSubagent, undefined, true).id;
            } catch (err) {
              dropAwait();
              server.sendTo(client, {
                type: "error",
                reqId: cmd.reqId,
                convId: cmd.convId,
                message: err instanceof Error ? err.message : String(err),
              });
              break;
            }
          }
          if (trackAsSubagent && trackedParentId && setSubagentActive(trackedParentId, cmd.convId, true, {
            title: convStore.subagentTaskTitle(cmd.convId) || "Subagent task",
            startedAt: cmd.startedAt,
          })) {
            broadcastConversationUpdated(server, trackedParentId);
          }
          const finishTrackedSubagent = () => {
            if (trackAsSubagent && trackedParentId && setSubagentActive(trackedParentId, cmd.convId, false)) {
              broadcastConversationUpdated(server, trackedParentId);
            }
          };
          server.sendTo(client, { type: "ack", reqId: cmd.reqId, convId: cmd.convId });
          const turn = orchestrateSendMessage(
            server, null, undefined, cmd.convId, cmd.text, cmd.startedAt, callbacks, cmd.images,
            {
              subagentMaxDepth: null,
              automation: cliDelegationAutomation({ ...cmd, delegation: true }, trackedParentId),
              onUserMessageCommitted: () => noteDirectSendStored(cmd.convId, cmd.startedAt),
            },
          );
          maybeStartAutoTitleGeneration(cmd.convId);
          void turn.then((outcome) => {
            dropAwait(outcome);
            if (outcome.suspended || outcome.notificationsSettled || !canFinishSubagentAdmission(cmd.convId, notificationId)) return;
            finishTrackedSubagent();
            if (cmd.notifyParent) notificationRuntime.complete(cmd.convId, outcome);
          }).catch((err) => {
            dropAwait();
            if (!canFinishSubagentAdmission(cmd.convId, notificationId)) return;
            finishTrackedSubagent();
            const message = err instanceof Error ? err.message : String(err);
            log("error", `handler: detached send failed for ${cmd.convId}: ${message}`);
            if (cmd.notifyParent) {
              notificationRuntime.complete(cmd.convId, {
                ok: false,
                blocks: [],
                tokens: 0,
                durationMs: 0,
                endedAt: Date.now(),
                error: `✗ ${message}`,
              });
            }
          });
          break;
        }
        // In the tick the turn is admitted, so a send that loses the race changes nothing
        // and no running turn's tool calls ever move.
        if (isAppConversation(cmd.convId) && !convStore.isStreaming(cmd.convId)) {
          noteAppTurnSender(cmd.convId, cmd.startedAt, client);
          if (cmd.own === true) setAppConversationOwner(cmd.convId, client);
        }
        const automation = cliDelegationAutomation(cmd);
        // The CLI waits for this reply itself; the parent gets no report too.
        const policy = automation ? { subagentMaxDepth: null, automation, replyAwaited: true } : { subagentMaxDepth: null };
        const startedAt = cmd.startedAt;
        const run = (onUserMessageCommitted?: () => void) => {
          const turn = orchestrateSendMessage(
            server, client, cmd.reqId, cmd.convId, cmd.text, startedAt,
            callbacks,
            cmd.images,
            {
              ...policy, directSendId,
              onUserMessageCommitted: () => {
                noteDirectSendStored(cmd.convId, startedAt, directSendId);
                onUserMessageCommitted?.();
              },
              ...(chatReplyId(cmd.replyTo) ? { replyTo: chatReplyId(cmd.replyTo) } : {}),
            },
          );
          maybeStartAutoTitleGeneration(cmd.convId);
          return turn;
        };
        const outcome = cmd.acceptAck === true && !awaited
          ? runDirectSendOnce(server, client, { reqId: cmd.reqId, convId: cmd.convId, startedAt, directSendId },
              storedBefore, run)
          : run();
        try {
          const settled = await outcome;
          dropAwait(settled ?? undefined);
        } catch (error) {
          dropAwait();
          throw error;
        }
        break;
      }

      case "replay_conversation": {
        const target = convStore.getPolicyMetadata(cmd.convId);
        if (target?.provider === "openai"
            && rejectDuringOpenAIAccountMutation(client, cmd.reqId, cmd.convId)) break;
        const pending = replayTask(cmd.convId);
        if (pending?.id !== replay?.id) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: staleReplay });
          break;
        }
        const outcome = pending && !storedBefore
          ? await orchestrateSendMessage(
              server,
              client,
              cmd.reqId,
              cmd.convId,
              pending.task,
              pending.childStartedAt,
              buildOrchestrationCallbacks(cmd.convId),
              undefined,
              {
                expectedLastUser: cmd.expectedLastUser,
                subagentMaxDepth: pending.subagentMaxDepth,
                automation: { kind: "exo_send", sourceId: pending.parentConvId },
              },
            )
          : await orchestrateReplayConversation(
              server,
              client,
              cmd.reqId,
              cmd.convId,
              cmd.startedAt,
              buildOrchestrationCallbacks(cmd.convId),
              { subagentMaxDepth: pending?.subagentMaxDepth ?? null, expectedLastUser: cmd.expectedLastUser },
            );
        finishReplay(cmd.convId, pending, outcome);
        break;
      }

      case "compact_conversation": {
        const target = convStore.getPolicyMetadata(cmd.convId);
        if (target?.provider === "openai"
            && rejectDuringOpenAIAccountMutation(client, cmd.reqId, cmd.convId)) break;
        await orchestrateCompactConversation(
          server,
          client,
          cmd.reqId,
          cmd.convId,
          cmd.startedAt,
          buildOrchestrationCallbacks(cmd.convId),
          { expectedLastUser: cmd.expectedLastUser },
        );
        break;
      }

      // ── Conversation configuration/edit commands ──────────────────

      case "set_model": {
        const conv = convStore.get(cmd.convId);
        if (!conv) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Conversation ${cmd.convId} not found` });
          break;
        }
        let requested: ReturnType<typeof parseRequestedModel>;
        try {
          requested = parseRequestedModel(cmd.provider, cmd.model);
          if (cmd.delegation) assertDelegationModel(requested.provider ?? conv.provider, requested.model!, cmd.legacy);
        } catch (error) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: error instanceof Error ? error.message : String(error) });
          break;
        }
        const nextProvider = requested.provider ?? conv.provider;
        const nextModel = requested.model!;
        const daybreakError = daybreakSelectionError(nextProvider, nextModel);
        if (daybreakError) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: daybreakError });
          break;
        }
        // A sandboxed app conversation may move only to a provider that can enforce its sandbox.
        const sandboxedApp = getAppRecord(cmd.convId);
        if (sandboxedApp?.sandbox && nextProvider !== conv.provider) {
          try { checkAppSandboxSurface(sandboxedApp.builtin, nextProvider, sandboxedApp.sandbox); } catch (error) {
            server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: error instanceof Error ? error.message : String(error) });
            break;
          }
        }
        if (!getProvider(nextProvider)) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Unknown provider: ${nextProvider}` });
          break;
        }
        if (!isKnownModel(nextProvider, nextModel) && !allowsCustomModels(nextProvider)) {
          server.sendTo(client, {
            type: "error",
            reqId: cmd.reqId,
            convId: cmd.convId,
            message: unknownModelMessage(nextProvider, nextModel),
          });
          break;
        }
        if (cmd.fastMode !== undefined && (!isFastMode(cmd.fastMode) || (cmd.fastMode && !supportsFastMode(nextProvider, nextModel, cmd.fastMode)))) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Requested speed is unavailable for ${nextProvider}/${nextModel}.` });
          break;
        }
        const requestedEffort = cmd.effort && EFFORT_LEVELS.includes(cmd.effort) ? cmd.effort : conv.effort;
        const nextEffort = normalizeEffort(nextProvider, nextModel, requestedEffort);
        const nextFastMode = cmd.fastMode ?? (supportsFastMode(nextProvider, nextModel, conv.fastMode) ? conv.fastMode : false);
        if (convStore.isStreaming(cmd.convId)) {
          // Mid-turn the running turn keeps its model: the switch waits for
          // the turn to end. Returning to the current model cancels the
          // switch and applies its settings like /effort and /fast.
          if (nextProvider === conv.provider && nextModel === conv.model) {
            convStore.setPendingModel(cmd.convId, null);
            if (nextEffort !== conv.effort || nextFastMode !== conv.fastMode) {
              convStore.setModel(cmd.convId, nextProvider, nextModel, nextEffort, nextFastMode);
            }
          } else {
            convStore.setPendingModel(cmd.convId, {
              provider: nextProvider, model: nextModel, effort: nextEffort,
              ...(cmd.fastMode !== undefined ? { fastMode: cmd.fastMode } : {}),
            });
          }
          server.sendTo(client, { type: "ack", reqId: cmd.reqId, convId: cmd.convId });
          broadcastConversationUpdated(server, cmd.convId);
          log("info", `handler: conversation ${cmd.convId} queued ${nextProvider}/${nextModel} (effort=${nextEffort}) for when its turn ends`);
          break;
        }
        // Chosen while idle: nothing waits any more.
        convStore.setPendingModel(cmd.convId, null);
        // Keep the checkpoint: native OpenAI compaction can cross models on
        // the same account. An incompatible/invalid checkpoint hard-fails on
        // the next turn instead of rebuilding the unbounded canonical archive.
        // Model selection itself never submits a provider request.
        const ok = convStore.setModel(cmd.convId, nextProvider, nextModel, nextEffort, nextFastMode);
        if (ok) {
          server.sendTo(client, { type: "ack", reqId: cmd.reqId, convId: cmd.convId });
          broadcastConversationUpdated(server, cmd.convId);
          log("info", `handler: conversation ${cmd.convId} switched to ${nextProvider}/${nextModel} (effort=${nextEffort}, fastMode=${nextFastMode})`);
        } else {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Conversation ${cmd.convId} not found` });
        }
        break;
      }

      case "trim_conversation": {
        const conv = convStore.get(cmd.convId);
        if (!conv) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Conversation ${cmd.convId} not found` });
          break;
        }
        if (convStore.isStreaming(cmd.convId)) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: "Cannot trim the conversation while it is streaming." });
          break;
        }
        if (cmd.expectedLastUser && !convStore.reviewedPromptMatches(conv, cmd.expectedLastUser)) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: convStore.STALE_REVIEWED_PROMPT });
          break;
        }
        const result = convStore.trimConversation(cmd.convId, cmd.mode, cmd.count);
        if (!result) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Conversation ${cmd.convId} not found` });
          break;
        }
        server.sendTo(client, { type: "ack", reqId: cmd.reqId, convId: cmd.convId });
        if (result.changed) {
          sendCompactHistoryUpdated(cmd.convId, true);
          broadcastConversationUpdated(server, cmd.convId);
          server.sendToSubscribers(cmd.convId, { type: "system_message", convId: cmd.convId, text: result.message });
          log("info", `handler: trimmed ${cmd.mode} (${cmd.count}) for ${cmd.convId}`);
        } else {
          server.sendTo(client, { type: "system_message", convId: cmd.convId, text: result.message });
        }
        break;
      }

      case "set_effort": {
        if (!EFFORT_LEVELS.includes(cmd.effort)) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Invalid effort level: ${cmd.effort}. Valid: ${EFFORT_LEVELS.join(", ")}` });
          break;
        }
        const conv = convStore.get(cmd.convId);
        if (!conv) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Conversation ${cmd.convId} not found` });
          break;
        }
        const queued = convStore.getPendingModel(cmd.convId);
        if (queued) {
          // A model waits for the turn to end: the effort goes with it.
          if (!supportsEffort(queued.provider, queued.model, cmd.effort)) {
            const valid = getSupportedEfforts(queued.provider, queued.model).map((candidate) => candidate.effort);
            server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Invalid effort for ${queued.provider}/${queued.model}: ${cmd.effort}. Valid: ${valid.join(", ")}` });
            break;
          }
          convStore.setPendingModel(cmd.convId, { ...queued, effort: cmd.effort });
          server.sendTo(client, { type: "ack", reqId: cmd.reqId, convId: cmd.convId });
          broadcastConversationUpdated(server, cmd.convId);
          break;
        }
        if (!supportsEffort(conv.provider, conv.model, cmd.effort)) {
          const valid = getSupportedEfforts(conv.provider, conv.model).map((candidate) => candidate.effort);
          server.sendTo(client, {
            type: "error",
            reqId: cmd.reqId,
            convId: cmd.convId,
            message: `Invalid effort for ${conv.provider}/${conv.model}: ${cmd.effort}. Valid: ${valid.join(", ")}`,
          });
          break;
        }
        const ok = convStore.setEffort(cmd.convId, cmd.effort);
        if (ok) {
          server.sendTo(client, { type: "ack", reqId: cmd.reqId, convId: cmd.convId });
          broadcastConversationUpdated(server, cmd.convId);
          log("info", `handler: effort set to ${cmd.effort} for ${cmd.convId}`);
        } else {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Conversation ${cmd.convId} not found` });
        }
        break;
      }

      case "set_fast_mode": {
        const conv = convStore.get(cmd.convId);
        if (!conv) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Conversation ${cmd.convId} not found` });
          break;
        }
        if (!isFastMode(cmd.enabled) || (cmd.enabled && !supportsFastMode(conv.provider, conv.model, cmd.enabled))) {
          server.sendTo(client, {
            type: "error",
            reqId: cmd.reqId,
            convId: cmd.convId,
            message: `Fast mode is only available for ${conv.provider} conversations that support it.`,
          });
          break;
        }
        const ok = convStore.setFastMode(cmd.convId, cmd.enabled);
        if (ok) {
          server.sendTo(client, { type: "ack", reqId: cmd.reqId, convId: cmd.convId });
          broadcastConversationUpdated(server, cmd.convId);
          log("info", `handler: fast mode ${cmd.enabled === "ultrafast" ? "ultrafast" : cmd.enabled ? "enabled" : "disabled"} for ${cmd.convId}`);
        } else {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Conversation ${cmd.convId} not found` });
        }
        break;
      }

      // ── Sidebar/list commands ─────────────────────────────────────

      case "reload_store_changes": {
        const before = convStore.listSidebarState();
        const result = convStore.reloadStoreChanges(cmd.changed, cmd.removed);
        broadcastSidebarStatePatch(before);
        for (const id of result.changed) {
          broadcastConversationHistoryUpdated(server, id);
        }
        server.sendTo(client, { type: "store_changes_reloaded", reqId: cmd.reqId, ...result });
        break;
      }

      case "get_conversation_info": {
        const info = convStore.getConversationInfo(cmd.convId);
        if (!info) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Conversation ${cmd.convId} not found` });
          break;
        }
        server.sendTo(client, { type: "conversation_info", reqId: cmd.reqId, ...info });
        break;
      }

      case "list_conversations": {
        client.queueImages = undefined; // Also serves as a full queue resync.
        sendConversationsList(client, cmd.reqId);
        server.sendTo(client, { type: "queue_updated", messages: queuedMessagesFor(client) });
        break;
      }

      case "delete_conversation": {
        // App conversations are deleted for good, with what the daemon created for them.
        if (isAppConversation(cmd.convId)) {
          if (!await endAppConversation(cmd.convId, "deleted", { client, reqId: cmd.reqId })) {
            server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Conversation ${cmd.convId} not found` });
          }
          break;
        }
        const ok = convStore.remove(cmd.convId);
        if (ok) {
          log("info", `handler: deleted conversation ${cmd.convId}`);
          server.broadcast({ type: "conversation_deleted", convId: cmd.convId });
        } else {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Conversation ${cmd.convId} not found` });
        }
        break;
      }

      case "delete_conversations": {
        const appIds = cmd.convIds.filter(isAppConversation);
        for (const convId of appIds) await endAppConversation(convId, "deleted");
        const ordinaryIds = cmd.convIds.filter(convId => !appIds.includes(convId));
        const deleted = ordinaryIds.length > 0 ? convStore.removeMany(ordinaryIds) : [];
        if (appIds.length > 0 && deleted.length === 0) break;
        if (deleted.length > 0) {
          log("info", `handler: deleted ${deleted.length} conversations`);
          for (const convId of deleted) server.broadcast({ type: "conversation_deleted", convId });
        } else {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: "No conversations found to delete" });
        }
        break;
      }

      case "mark_conversation": {
        const ok = convStore.mark(cmd.convId, cmd.marked);
        if (ok) {
          server.broadcast({ type: "conversation_marked", convId: cmd.convId, marked: cmd.marked });
        }
        break;
      }

      case "pin_conversation": {
        changeSidebar([{ type: "conversation", id: cmd.convId }], () => convStore.pin(cmd.convId, cmd.pinned));
        break;
      }

      case "mute_conversation": {
        if (convStore.mute(cmd.convId, cmd.muted)) {
          broadcastConversationUpdated(server, cmd.convId);
        }
        break;
      }

      case "client_presence": {
        setClientPresence(client.id, {
          focused: typeof cmd.focused === "boolean" ? cmd.focused : null,
          lastInputAt: typeof cmd.lastInputAt === "number" && Number.isFinite(cmd.lastInputAt) ? cmd.lastInputAt : 0,
        });
        break;
      }

      case "set_conversation_unread": {
        const wasUnread = convStore.isUnread(cmd.convId);
        const previousCount = convStore.unreadCount(cmd.convId);
        if (cmd.unread) convStore.markUnread(cmd.convId, 0);
        else convStore.clearUnread(cmd.convId);
        if (convStore.isUnread(cmd.convId) !== wasUnread || convStore.unreadCount(cmd.convId) !== previousCount) {
          broadcastConversationUpdated(server, cmd.convId);
        }
        break;
      }

      case "move_conversation": {
        const updates = convStore.moveSidebarItemWithUpdates({ type: "conversation", id: cmd.convId }, cmd.direction);
        if (updates) broadcastSidebarItemOrderUpdates(updates);
        break;
      }

      case "rename_conversation": {
        const ok = convStore.rename(cmd.convId, cmd.title);
        if (ok) {
          server.sendTo(client, { type: "ack", reqId: cmd.reqId, convId: cmd.convId });
          broadcastConversationUpdated(server, cmd.convId);
          log("info", `handler: renamed conversation ${cmd.convId} to "${cmd.title}"`);
        } else {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Conversation ${cmd.convId} not found` });
        }
        break;
      }

      case "generate_title": {
        if (!convStore.hasConversation(cmd.convId)) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Conversation ${cmd.convId} not found` });
          break;
        }
        const started = startTitleGeneration(server, cmd.convId, { force: true });
        server.sendTo(client, { type: "ack", reqId: cmd.reqId, convId: cmd.convId });
        log("info", `handler: title generation ${started ? "started" : "skipped"} for ${cmd.convId}`);
        break;
      }

      case "clone_conversation": {
        const previousSidebarState = convStore.listSidebarState();
        const cloned = await convStore.clone(cmd.convId);
        if (cloned) {
          log("info", `handler: cloned conversation ${cmd.convId} → ${cloned.id}`);
          server.broadcast({ type: "conversation_restored", reqId: cmd.reqId, summary: cloned });
          broadcastSidebarStatePatch(previousSidebarState);
        } else {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Conversation ${cmd.convId} not found` });
        }
        break;
      }

      // ── Folder/sidebar organization commands ──────────────────────

      case "create_folder": {
        const items = cmd.items ?? [];
        const publish = prepareSidebarPatch(items, "contents");
        const folder = convStore.createFolder(cmd.name, cmd.parentId ?? null, items, true, false, cmd.after);
        if (folder) {
          server.sendTo(client, { type: "ack", reqId: cmd.reqId });
          publish(folder.id);
          log("info", `handler: created folder ${folder.id} (${folder.name})`);
        } else {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: "Folder name cannot be empty" });
        }
        break;
      }

      case "rename_folder": {
        const publish = prepareSidebarPatch([{ type: "folder", id: cmd.folderId }]);
        const ok = convStore.renameFolder(cmd.folderId, cmd.name);
        if (ok) {
          server.sendTo(client, { type: "ack", reqId: cmd.reqId });
          publish();
        } else {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: `Folder ${cmd.folderId} not found` });
        }
        break;
      }

      case "pin_folder": {
        changeSidebar([{ type: "folder", id: cmd.folderId }], () => convStore.pinFolder(cmd.folderId, cmd.pinned));
        break;
      }

      case "mute_folder": {
        changeSidebar([{ type: "folder", id: cmd.folderId }], () => convStore.muteFolder(cmd.folderId, cmd.muted), "contents");
        break;
      }

      case "pin_sidebar_items": {
        changeSidebar(cmd.pins.map(pin => pin.item), () => convStore.pinSidebarItems(cmd.pins));
        break;
      }

      case "move_sidebar_item": {
        const updates = convStore.moveSidebarItemWithUpdates(cmd.item, cmd.direction);
        if (updates) {
          broadcastSidebarItemOrderUpdates(updates);
        } else if (cmd.reqId) {
          // The initiating TUI already swapped these rows; the authoritative
          // list lets it roll that back.
          server.sendTo(client, { type: "conversations_list", reqId: cmd.reqId, ...convStore.listSidebarState() });
        }
        break;
      }

      case "move_sidebar_items": {
        const moved = changeSidebar(cmd.items, () => convStore.moveSidebarItems(cmd.items, cmd.parentId, cmd.before, {
          preservePinned: cmd.preservePinned, placement: cmd.placement,
        }), "contents");
        if (!moved) {
          // An optimistic TUI may already have projected this move. Return a
          // complete authoritative sidebar when stale/invalid input prevents the
          // mutation so the initiating client can immediately roll it back.
          server.sendTo(client, { type: "conversations_list", reqId: cmd.reqId, ...convStore.listSidebarState() });
        }
        break;
      }

      case "delete_folder": {
        const previousSidebarState = convStore.listSidebarState();
        const mode = cmd.mode ?? "recursive";
        const deletedConvIds = mode === "recursive" ? convStore.listFolderConversationIds(cmd.folderId) : [];
        if (convStore.deleteFolder(cmd.folderId, mode)) {
          for (const convId of deletedConvIds) {
            server.broadcast({ type: "conversation_deleted", convId });
          }
          broadcastSidebarStatePatch(previousSidebarState);
        } else {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: `Folder ${cmd.folderId} not found` });
        }
        break;
      }

      case "undo_delete": {
        const previousSidebarState = convStore.listSidebarState();
        await broadcastSidebarUndoResult(client, cmd.reqId, await convStore.undoDeleteAsync(), "Nothing to undo", previousSidebarState);
        break;
      }

      case "redo_delete": {
        const previousSidebarState = convStore.listSidebarState();
        await broadcastSidebarUndoResult(client, cmd.reqId, await convStore.redoDeleteAsync(), "Nothing to redo", previousSidebarState);
        break;
      }

      // ── Queue/system/history commands ─────────────────────────────

      case "queue_message": {
        noteUserWroteFrom(client, cmd.convId);
        rememberSentImages(cmd.convId, cmd.images);
        const delegationTarget = convStore.getPolicyMetadata(cmd.convId);
        if (delegationTarget && (cmd.delegation || delegationTarget.subagentPolicy)) {
          try { assertDelegationModel(delegationTarget.provider, delegationTarget.model, cmd.legacy); }
          catch (error) {
            server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: error instanceof Error ? error.message : String(error) });
            break;
          }
        }
        const queueId = cmd.queueId?.trim();
        let queuedCommand: { name: string } | undefined;
        let queuedDraftSettings: {
          provider: import("./messages").ProviderId;
          model: import("./messages").ModelId;
          effort: import("./messages").EffortLevel;
          fastMode: FastMode;
          folderId: string | null;
        } | null = null;
        if (queueId && (queueId.length > 200 || /[\r\n]/.test(queueId))) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: "Invalid queue id" });
          server.sendTo(client, { type: "queue_updated", messages: queuedMessagesFor(client), settledQueueIds: [queueId] });
          break;
        }
        if (cmd.source !== "global-idle" && !isQueueTiming(cmd.timing)) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: "Invalid queue timing" });
          server.sendTo(client, { type: "queue_updated", messages: queuedMessagesFor(client), ...(queueId ? { settledQueueIds: [queueId] } : {}) });
          break;
        }
        const arriving = queueId && convStore.queuedMessageSettled(queueId);
        if (arriving) await arriving;
        if (queueId && convStore.getQueuedMessageById(queueId)) {
          // Idempotent replay after a socket reconnect.
          server.sendTo(client, { type: "ack", reqId: cmd.reqId, convId: cmd.convId });
          server.sendTo(client, { type: "queue_updated", messages: queuedMessagesFor(client), settledQueueIds: [queueId] });
          break;
        }
        if (queueId && (convStore.queuedMessageDelivered(queueId) || storedBefore)) {
          // The daemon may have accepted and removed this entry before the
          // caller observed its acknowledgement. Durable history deduplicates
          // that replay as well as queue-file crash recovery.
          if (storedBefore) convStore.noteQueueDelivery(queueId);
          server.sendTo(client, { type: "ack", reqId: cmd.reqId, convId: cmd.convId });
          server.sendTo(client, { type: "queue_updated", messages: queuedMessagesFor(client), settledQueueIds: [queueId] });
          break;
        }

        let queuedCommandError: string | null = null;
        const rawWaitTarget = cmd.waitTarget as unknown as Record<string, unknown> | undefined;
        if (rawWaitTarget?.type === "delay"
            && (cmd.source !== "global-idle" || !isDurationMs(rawWaitTarget.delayMs) || typeof rawWaitTarget.label !== "string")) {
          queuedCommandError = "Invalid queue delay";
        } else if (cmd.command !== undefined) {
          const rawCommand = cmd.command as unknown;
          const name = rawCommand && typeof rawCommand === "object"
            ? (rawCommand as Record<string, unknown>).name
            : undefined;
          if (typeof name !== "string" || !name.startsWith("/") || name.length > 100 || /[\r\n]/.test(name)) {
            queuedCommandError = "Invalid queued command";
          } else {
            const definition = queuedCommandDefinitions.get(name);
            if (!definition) queuedCommandError = `Unsupported queued command: ${name}`;
            else if (cmd.source !== "global-idle" || cmd.target === "new-conversation" || (cmd.images?.length ?? 0) > 0) {
              queuedCommandError = `Queued ${name} must target an existing conversation through the global-idle queue without attachments`;
            } else {
              queuedCommandError = definition.validate(cmd.text);
              if (!queuedCommandError) queuedCommand = { name };
            }
          }
        }

        if (queuedCommandError) {
          server.sendTo(client, {
            type: "error",
            reqId: cmd.reqId,
            convId: cmd.convId,
            message: queuedCommandError,
          });
          server.sendTo(client, {
            type: "queue_updated",
            messages: queuedMessagesFor(client),
            ...(queueId ? { settledQueueIds: [queueId] } : {}),
          });
          break;
        }

        if (cmd.draftToolPolicyId !== undefined) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: "Tool selection is retired." });
          break;
        }

        if (cmd.source === "global-idle" && cmd.target === "new-conversation") {
          if (!isSafeClientConversationId(cmd.convId) || conversationIdTaken(cmd.convId)) {
            server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: "Invalid or duplicate client-supplied conversation id" });
            server.sendTo(client, { type: "queue_updated", messages: queuedMessagesFor(client), ...(queueId ? { settledQueueIds: [queueId] } : {}) });
            break;
          }
          const defaults = effectiveConversationDefaults();
          const provider = cmd.provider ?? inferProviderForModel(cmd.model) ?? defaults.provider;
          if (!getProvider(provider)) {
            server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Unknown provider: ${provider}` });
            server.sendTo(client, { type: "queue_updated", messages: queuedMessagesFor(client), ...(queueId ? { settledQueueIds: [queueId] } : {}) });
            break;
          }
          if (cmd.model && !isKnownModel(provider, cmd.model) && !allowsCustomModels(provider)) {
            server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: unknownModelMessage(provider, cmd.model) });
            server.sendTo(client, { type: "queue_updated", messages: queuedMessagesFor(client), ...(queueId ? { settledQueueIds: [queueId] } : {}) });
            break;
          }
          const model = cmd.model ?? (provider === defaults.provider ? defaults.model : getDefaultModel(provider));
          const daybreakError = daybreakSelectionError(provider, model);
          if (daybreakError) {
            server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: daybreakError });
            server.sendTo(client, { type: "queue_updated", messages: queuedMessagesFor(client), ...(queueId ? { settledQueueIds: [queueId] } : {}) });
            break;
          }
          const effort = normalizeEffort(provider, model, cmd.effort ?? effortDefaultForSelection(provider, model));
          if (cmd.fastMode !== undefined && (!isFastMode(cmd.fastMode) || (cmd.fastMode && !supportsFastMode(provider, model, cmd.fastMode)))) {
            server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Fast mode is only available for ${provider} conversations that support it.` });
            server.sendTo(client, { type: "queue_updated", messages: queuedMessagesFor(client), ...(queueId ? { settledQueueIds: [queueId] } : {}) });
            break;
          }
          const requestedFastMode = cmd.fastMode ?? fastDefaultForSelection(provider, model);
          const fastMode = supportsFastMode(provider, model, requestedFastMode) ? requestedFastMode : false;
          const folderId = cmd.folderId ?? null;
          if (folderId && !convStore.hasFolder(folderId)) {
            server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Folder ${folderId} not found` });
            server.sendTo(client, { type: "queue_updated", messages: queuedMessagesFor(client), ...(queueId ? { settledQueueIds: [queueId] } : {}) });
            break;
          }
          queuedDraftSettings = { provider, model, effort, fastMode, folderId };
        } else if (!convStore.hasConversation(cmd.convId)) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Conversation ${cmd.convId} not found` });
          server.sendTo(client, { type: "queue_updated", messages: queuedMessagesFor(client), ...(queueId ? { settledQueueIds: [queueId] } : {}) });
          break;
        }

        if (!acceptVoice(client, cmd.reqId, cmd.convId, queuedDraftSettings ?? delegationTarget, cmd)) {
          server.sendTo(client, { type: "queue_updated", messages: queuedMessagesFor(client), ...(queueId ? { settledQueueIds: [queueId] } : {}) });
          break;
        }
        if (cmd.source === "global-idle") {
          await convStore.pushGlobalIdleQueuedMessage(cmd.convId, cmd.text, cmd.images, {
            id: queueId,
            command: queuedCommand,
            automation: cliDelegationAutomation(cmd),
            replyTo: chatReplyId(cmd.replyTo),
            target: cmd.target ?? "conversation",
            provider: queuedDraftSettings?.provider ?? cmd.provider,
            model: queuedDraftSettings?.model ?? cmd.model,
            effort: queuedDraftSettings?.effort ?? cmd.effort,
            fastMode: queuedDraftSettings?.fastMode ?? cmd.fastMode,
            folderId: queuedDraftSettings?.folderId ?? cmd.folderId,
            waitTarget: cmd.waitTarget,
          });
        } else {
          // Message-end input waits for the turn to end, even one sleeping or
          // waiting in chrono.
          const automation = cliDelegationAutomation(cmd);
          const timing = cmd.timing === "steer" && (automation || delegationTarget?.provider !== "openai")
            ? "next-turn" : cmd.timing;
          await convStore.pushQueuedMessage(cmd.convId, cmd.text, timing, cmd.images, undefined, undefined, queueId,
            undefined, automation, chatReplyId(cmd.replyTo));
          if (timing === "steer") convStore.steerActiveTurn(cmd.convId);
        }
        // The same command sent twice may have created it meanwhile.
        if (queuedDraftSettings && !convStore.hasConversation(cmd.convId)) {
          const { provider, model, effort, fastMode, folderId } = queuedDraftSettings;
          // Queue persistence happens first. If the daemon dies before creation,
          // the scheduler reconstructs this draft from the captured settings.
          convStore.create(
            cmd.convId,
            provider,
            model,
            PENDING_TITLE,
            effort,
            fastMode,
            folderId,
          );
          server.sendTo(client, {
            type: "conversation_created",
            reqId: cmd.reqId,
            convId: cmd.convId,
            provider,
            model,
            effort,
            fastMode,
          });
          broadcastConversationUpdated(server, cmd.convId);
          startTitleGeneration(server, cmd.convId, { extraContext: cmd.text });
        }
        server.sendTo(client, { type: "ack", reqId: cmd.reqId, convId: cmd.convId });
        log("info", `handler: queued ${queuedCommand?.name ?? `${cmd.timing} message`} for ${cmd.convId}: "${cmd.text.slice(0, 50)}"`);
        break;
      }

      case "unqueue_message": {
        // Resolve legacy text-based requests once, before waiting. A second
        // entry with identical text must not be removed if the first was taken.
        const id = cmd.queueId || (cmd.convId && cmd.text ? queuedEntriesFor(cmd.convId).find(message => message.text === cmd.text)?.id : undefined);
        await queueEntryTaken(id);
        // A legacy pullback can race an edit while the initial lookup
        // yields. Classify the actual report version before removing it.
        let changing;
        if (!cmd.requirePresent && id && convStore.getQueuedMessageById(id)?.subagentNotificationId) {
          while ((changing = convStore.queuedMessageEdit(id))) await changing.catch(() => {});
        }
        let entry = id ? convStore.getQueuedMessageById(id) : undefined;
        if (id && !entry && convStore.getQueuedMessageById(id, { includeTrash: true })) {
          throw new Error("This queued report is in the trash. Restore its conversation first.");
        }
        if (entry) {
          const receipt = queuedWakeBeforeWithdrawal(entry);
          if (receipt) {
            await receipt;
            await queueEntryTaken(entry.id);
            const current = convStore.getQueuedMessageById(entry.id);
            if (current && (current.convId !== entry.convId || current.automation?.kind !== entry.automation?.kind
                || current.automation?.sourceId !== entry.automation?.sourceId)) {
              throw new Error("This queued wake changed. Review the queue before removing it.");
            }
            entry = current;
          }
        }
        let saving: Promise<unknown> | undefined;
        let changed = !!entry && !!cmd.requirePresent && queueChanged(entry, cmd);
        const remove = () => {
          if (entry && (cmd.requirePresent || isEditedQueuedNotice(entry))) {
            const current = convStore.getQueuedMessageById(entry.id);
            if (!current) return false;
            if (queueChanged(current, cmd)) {
              changed = true;
              return false;
            }
            const pullback = convStore.pullBackQueuedMessage(entry.id, () => withdrawQueuedSubagentNotification(current.id, current), recordNoticeEdit);
            if (!pullback) return false;
            saving = pullback;
            return true;
          }
          const ok = !!entry && convStore.removeQueuedMessageById(entry.id);
          // A queued child report also has a durable retry record. Cancel both
          // copies before acknowledging, or a restart can bring the report back.
          saving = Promise.all([convStore.queuedChangesStored(), id && withdrawQueuedSubagentNotification(id, entry)]);
          return ok;
        };
        const ok = cmd.requirePresent ? entry && !changed && await convStore.tryChangeQueuedInput(entry.id, remove) : remove();
        if (!ok && cmd.requirePresent) {
          // A peer or a provider already took this entry. Settling its ID
          // would let the requester restore another copy into its draft.
          await convStore.queuedChangesStored();
          server.sendTo(client, { type: "error", reqId: cmd.reqId,
            message: changed ? "This queued message changed."
              : id && convStore.getQueuedMessageById(id) ? "This message is being delivered." : "This message is no longer queued." });
          server.sendTo(client, { type: "queue_updated", messages: queuedMessagesFor(client) });
          break;
        }
        await saving;
        server.sendTo(client, { type: "ack", reqId: cmd.reqId, ...(cmd.convId ? { convId: cmd.convId } : {}),
          ...(cmd.requirePresent && id ? { removedQueueId: id } : {}) });
        if (cmd.queueId) {
          server.sendTo(client, { type: "queue_updated", messages: queuedMessagesFor(client), settledQueueIds: [cmd.queueId] });
        }
        if (ok) log("info", `handler: unqueued message ${cmd.queueId ?? `${cmd.convId}: ${cmd.text?.slice(0, 50)}`}`);
        break;
      }

      case "update_queued_message": {
        await queueEntryTaken(cmd.queueId);
        const existing = convStore.getQueuedMessageById(cmd.queueId);
        if (existing?.command) {
          const definition = queuedCommandDefinitions.get(existing.command.name);
          const validationError = cmd.images?.length
            ? `Queued ${existing.command.name} cannot have attachments`
            : definition ? definition.validate(cmd.text) : `Unsupported queued command: ${existing.command.name}`;
          if (validationError) {
            server.sendTo(client, { type: "error", reqId: cmd.reqId, message: validationError });
            break;
          }
        }
        if (!isQueueTiming(cmd.timing)) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: "Invalid queue timing" });
          break;
        }
        const timing = cmd.timing === "steer" && existing &&
          (existing.automation || convStore.getPolicyMetadata(existing.convId)?.provider !== "openai")
          ? "next-turn" : cmd.timing;
        let saving: Promise<void> | undefined;
        let changed = !!existing && queueChanged(existing, cmd);
        const ok = existing && !changed && await convStore.tryChangeQueuedInput(cmd.queueId, () => {
          const current = convStore.getQueuedMessageById(cmd.queueId);
          if (!current) return false;
          if (queueChanged(current, cmd)) {
            changed = true;
            return false;
          }
          if (!convStore.updateQueuedMessage(cmd.queueId, cmd.text, timing, cmd.images, recordNoticeEdit)) return false;
          saving = convStore.queuedMessageEdit(cmd.queueId);
          return true;
        });
        if (ok) {
          await saving;
          rememberSentImages(existing.convId, cmd.images);
          if (timing === "steer" && existing.source === "daemon") convStore.steerActiveTurn(existing.convId);
          server.sendTo(client, { type: "ack", reqId: cmd.reqId });
        } else {
          server.sendTo(client, { type: "error", reqId: cmd.reqId,
            message: changed ? "This queued message changed."
              : convStore.getQueuedMessageById(cmd.queueId) ? "This message is being delivered." : `Queued message ${cmd.queueId} not found` });
          if (changed) server.sendTo(client, { type: "queue_updated", messages: queuedMessagesFor(client) });
        }
        break;
      }

      case "move_queued_message": {
        await queueEntryTaken(cmd.queueId);
        const moved = await convStore.moveQueuedMessage(cmd.queueId, cmd.direction, cmd.expectedPair);
        if (!moved && cmd.expectedPair !== undefined) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: "The queue changed. Review it and try again." });
          server.sendTo(client, { type: "queue_updated", messages: queuedMessagesFor(client) });
        } else if (moved || convStore.getQueuedMessageById(cmd.queueId)) {
          if (!moved) await convStore.queuedChangesStored();
          server.sendTo(client, { type: "ack", reqId: cmd.reqId });
        } else server.sendTo(client, { type: "error", reqId: cmd.reqId, message: `Queued message ${cmd.queueId} not found` });
        break;
      }

      case "set_system_instructions": {
        const ok = convStore.setSystemInstructions(cmd.convId, cmd.text);
        if (ok) {
          server.sendTo(client, { type: "ack", reqId: cmd.reqId, convId: cmd.convId });
          broadcastConversationInstructionsUpdated(server, cmd.convId, cmd.text);
          log("info", `handler: system instructions ${cmd.text ? "set" : "cleared"} for ${cmd.convId}`);
        } else {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Conversation ${cmd.convId} not found` });
        }
        break;
      }

      case "load_folder_instructions": {
        const text = convStore.getFolderInstructions(cmd.folderId);
        if (text !== null) {
          server.sendTo(client, { type: "folder_instructions_loaded", reqId: cmd.reqId, folderId: cmd.folderId, text });
        } else {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: `Folder ${cmd.folderId} not found` });
        }
        break;
      }

      case "set_folder_instructions": {
        const ok = convStore.setFolderInstructions(cmd.folderId, cmd.text);
        if (ok) {
          broadcastFolderInstructionsUpdated(server, cmd.folderId, cmd.text.trim(), cmd.reqId);
          log("info", `handler: folder instructions ${cmd.text.trim() ? "set" : "cleared"} for ${cmd.folderId}`);
        } else {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: `Folder ${cmd.folderId} not found` });
        }
        break;
      }

      case "load_instructions": {
        const convId = cmd.convId ?? null;
        const folderId = cmd.folderId ?? null;
        const conversation = conversationInstructions;
        if (convId && conversation === null) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: `Conversation ${convId} not found` });
          break;
        }
        const folder = folderId ? convStore.getFolderInstructions(folderId) : null;
        let global: string;
        try {
          global = reloadUserAddendum();
        } catch {
          global = getUserAddendum();
        }
        server.sendTo(client, {
          type: "instructions_loaded", reqId: cmd.reqId, convId, folderId: folder === null ? null : folderId,
          conversation, folder, global, globalBase: getBaseInstructions(),
        });
        break;
      }

      case "set_global_instructions": {
        try {
          setUserAddendum(cmd.text, cmd.expectedText);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: `Could not save global instructions: ${message}` });
          break;
        }
        server.broadcast({ type: "global_instructions_updated", reqId: cmd.reqId, text: getUserAddendum() });
        log("info", `handler: global instructions ${cmd.text.trim() ? "set" : "cleared"}`);
        break;
      }

      case "unwind_conversation": {
        // Reconnecting clients can replay this before restoring their socket
        // subscription. Subscribe even if validation later rejects the unwind so
        // an error cannot leave the active TUI detached from future events.
        server.subscribe(client, cmd.convId);
        // An unwind is a durable rewrite; an ephemeral conversation has nothing durable.
        if (isEphemeralConversation(cmd.convId)) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: "Ephemeral app conversations cannot be unwound." });
          break;
        }
        // operationId was introduced together with the targeted response. It is
        // also a reconnect-safe capability signal if the hello has not arrived.
        if (typeof cmd.operationId === "string" && cmd.operationId.length > 0) {
          client.capabilities.add("targeted-unwind");
        }
        const targetedRequester = client.capabilities.has("targeted-unwind");
        if (targetedRequester && cmd.expectedStartedAt === undefined && !cmd.targetFingerprint) {
          server.sendTo(client, {
            type: "error",
            reqId: cmd.reqId,
            convId: cmd.convId,
            message: "Cannot unwind without a stable target identity",
          });
          break;
        }
        const operationId = typeof cmd.operationId === "string" && cmd.operationId.length > 0
          ? cmd.operationId
          : randomUUID();
        const deliverResult = (
          unwindResult: convStore.ConversationUnwindResult,
          broadcast: boolean,
          releaseLease: boolean,
        ): void => {
          try {
            log("info", `handler: unwound conversation ${cmd.convId} to before user message ${cmd.userMessageIndex}`);
            const event = {
              type: "conversation_unwound" as const,
              ...unwindResult,
              // A replay receipt may outlive unrelated sidebar mutations. Always
              // patch with the summary current at this synchronous publication.
              summary: convStore.getSummary(cmd.convId) ?? unwindResult.summary,
            };
            const needsLegacyHistory = !targetedRequester
              || (broadcast && server.hasLegacyUnwindSubscribers(cmd.convId));
            const legacyHistory = needsLegacyHistory
              ? (() => {
                  const data = getRenderSnapshot(cmd.convId);
                  return data ? buildHistoryUpdatedEvents(data, { resetHistoryWindow: true }) : undefined;
                })()
              : undefined;
            if (!targetedRequester) sendCompactConversationLoaded(client, cmd.convId, cmd.reqId);
            server.deliverConversationUnwind(
              event,
              client,
              { ...event, reqId: cmd.reqId },
              broadcast,
              legacyHistory,
            );
          } finally {
            if (releaseLease) convStore.releaseHistoryUnwindLease(cmd.convId, operationId);
          }
        };
        let result: convStore.ConversationUnwindResult | null;
        try {
          result = await convStore.unwindTo(
            cmd.convId,
            cmd.userMessageIndex,
            operationId,
            cmd.expectedStartedAt,
            cmd.targetFingerprint,
            true,
            (committed) => deliverResult(committed, true, true),
            cmd,
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          log("error", `handler: unwind failed for ${cmd.convId}: ${message}`);
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message });
          if (err instanceof convStore.HistoryUnwindRefreshRequiredError) {
            try {
              // The stream finalizer intentionally withheld its obsolete tail
              // while the cut was pending. Publish the restored canonical state
              // before releasing the mutation lease.
              sendCompactHistoryUpdated(cmd.convId, true);
              broadcastConversationUpdated(server, cmd.convId);
            } finally {
              convStore.releaseHistoryUnwindLease(cmd.convId, operationId);
            }
          }
          break;
        }
        if (!result) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Cannot unwind conversation ${cmd.convId}` });
          break;
        }
        // Applied results were published by the synchronous commit callback.
        // Replays only need a correlated response for their requesting client.
        if (result.status === "already_applied") deliverResult(result, false, false);
        break;
      }

      case "get_image": {
        const request = { format: cmd.format, width: cmd.width, height: cmd.height, ...(cmd.purpose ? { purpose: cmd.purpose } : {}), ...(cmd.jpeg !== undefined ? { jpeg: cmd.jpeg } : {}) };
        const invalid = !isImageId(cmd.imageId) ? "Invalid image id" : validatePreviewRequest(request);
        if (invalid) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: `get_image: ${invalid}` });
          break;
        }
        try {
          // A rendered preview needs neither the image's bytes nor a conversation scan.
          let preview = cachedImagePreview(cmd.imageId, request);
          if (!preview) {
            const source = await resolveImageForPreview(cmd.imageId, cmd.convId);
            if (!source) {
              server.sendTo(client, { type: "error", reqId: cmd.reqId, message: "get_image: image not found" });
              break;
            }
            preview = await renderImagePreview(cmd.imageId, source, request);
          }
          server.sendTo(client, {
            type: "image_data",
            reqId: cmd.reqId,
            imageId: cmd.imageId,
            format: preview.format,
            width: preview.width,
            height: preview.height,
            base64: preview.data.toString("base64"),
          });
        } catch (error) {
          log("warn", `get_image ${cmd.imageId.slice(0, 12)} failed: ${error instanceof Error ? error.message : String(error)}`);
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: `get_image: ${error instanceof Error ? error.message : String(error)}` });
        }
        break;
      }

      case "video_play":
        videos().play(client, cmd);
        break;

      case "video_input":
        videoPlayback?.input(client, cmd.playbackId, cmd.data);
        break;

      case "video_control":
        videoPlayback?.control(client, cmd);
        break;

      case "video_stop":
        videoPlayback?.stop(client, cmd.playbackId);
        break;

      case "load_display_blocks": {
        const ranges = cmd.ranges;
        if (!Array.isArray(ranges) || ranges.length === 0 || ranges.length > MAX_DISPLAY_BLOCK_RANGES
            || ranges.some((range) => !range || !Number.isSafeInteger(range.entry) || range.entry < 0
              || !Number.isSafeInteger(range.start) || range.start < 0
              || !Number.isSafeInteger(range.end) || range.end <= range.start)
            || (cmd.maxBytes !== undefined && (!Number.isSafeInteger(cmd.maxBytes) || cmd.maxBytes < 1))) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: "Invalid display block selection" });
          break;
        }
        let blocks;
        try {
          blocks = await convStore.loadDisplayBlocks(cmd.convId, { ranges, folded: cmd.folded === true, maxBytes: Math.min(cmd.maxBytes ?? DISPLAY_BLOCKS_RESPONSE_BYTES, DISPLAY_BLOCKS_RESPONSE_BYTES) });
        } catch (error) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Could not load display blocks: ${error instanceof Error ? error.message : String(error)}` });
          break;
        }
        if (!blocks) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Conversation ${cmd.convId} not found` });
          break;
        }
        server.sendWith(client, { type: "display_blocks_loaded", reqId: cmd.reqId, convId: cmd.convId, ranges: [], ...(blocks.truncated ? { truncated: true } : {}) }, "ranges", blocks.ranges);
        break;
      }

      case "load_tool_outputs": {
        if (cmd.toolCallIds !== undefined && (
          !Array.isArray(cmd.toolCallIds)
          || cmd.toolCallIds.length > 50_000
          || cmd.toolCallIds.some((id) => typeof id !== "string" || id.length === 0 || id.length > 1_024)
        )) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: "Invalid tool output selection" });
          break;
        }
        const loadStartedAt = PERFORMANCE_PROFILING_ENABLED ? performance.now() : 0;
        let outputs;
        try {
          if (cmd.toolCallIds === undefined && isSqliteConversationStore()) {
            const read = await openAllToolOutputs(cmd.convId);
            if (!read) server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Conversation ${cmd.convId} not found` });
            else await server.sendRead(client, { type: "tool_outputs_loaded", reqId: cmd.reqId, convId: cmd.convId, outputs: [] }, "outputs", read);
            break;
          }
          outputs=isSqliteConversationStore()
            ? await loadToolOutputsOffThread(cmd.convId,cmd.toolCallIds)
            : convStore.getToolOutputs(cmd.convId,cmd.toolCallIds);
        } catch(error) {
          server.sendTo(client,{type:"error",reqId:cmd.reqId,convId:cmd.convId,message:`Could not load verified archive output: ${error instanceof Error?error.message:String(error)}`});
          break;
        }
        const loadMs = PERFORMANCE_PROFILING_ENABLED ? performance.now() - loadStartedAt : 0;
        if (!outputs) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Conversation ${cmd.convId} not found` });
          break;
        }
        // A running round's results are not stored yet; history-push clients get its live blocks without them.
        if (cmd.toolCallIds?.length) {
          const compact = client.capabilities?.has("history-push");
          const wanted = new Set(cmd.toolCallIds);
          if (!compact) for (const output of outputs) wanted.delete(output.toolCallId);
          const pending = wanted.size ? convStore.getPendingStreamSnapshot(cmd.convId) : null;
          if (pending) {
            const live = pending.blocks.flatMap(block => block.type === "tool_result" && wanted.has(block.toolCallId)
              ? [{ toolCallId: block.toolCallId, output: block.output, ...(compact ? { outputRef: liveOutputRef(block) } : {}) }]
              : []);
            if (live.length) outputs = outputs.concat(live);
          }
        }
        const sendStartedAt = PERFORMANCE_PROFILING_ENABLED ? performance.now() : 0;
        const responseBytes = server.sendTo(
          client,
          { type: "tool_outputs_loaded", reqId: cmd.reqId, convId: cmd.convId, outputs },
          PERFORMANCE_PROFILING_ENABLED,
        );
        if (PERFORMANCE_PROFILING_ENABLED) {
          const sendMs = performance.now() - sendStartedAt;
          log(loadMs + sendMs >= 100 ? "warn" : "info", `perf: tool_outputs daemon_response ${JSON.stringify({
            reqId: cmd.reqId ?? null,
            convId: cmd.convId,
            requested: cmd.toolCallIds?.length ?? null,
            returned: outputs.length,
            loadMs,
            sendMs,
            responseBytes,
          })}`);
        }
        break;
      }

      case "load_conversation": {
        const startedAt = PERFORMANCE_PROFILING_ENABLED ? performance.now() - (read?.ms ?? 0) : 0;
        const queueDelayMs = PERFORMANCE_PROFILING_ENABLED
          && typeof cmd.requestedAt === "number" && Number.isFinite(cmd.requestedAt)
          ? Math.max(0, Date.now() - cmd.requestedAt - (read?.ms ?? 0))
          : null;
        if (PERFORMANCE_PROFILING_ENABLED) {
          log("info", `perf: conversation_open daemon_start ${JSON.stringify({
            reqId: cmd.reqId ?? null,
            convId: cmd.convId,
            clientId: client.id ?? null,
            turns: cmd.turns ?? null,
            viewport: cmd.viewport ?? null,
            queueDelayMs,
          })}`);
        }
        if (cmd.turns !== undefined && !isValidHistoryTurns(cmd.turns)) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: "Invalid conversation history turn count" });
          break;
        }
        if (cmd.viewport !== undefined && !isValidHistoryViewport(cmd.viewport)) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: "Invalid conversation history viewport" });
          break;
        }
        if (cmd.turns !== undefined) client.capabilities?.add("history-pagination");
        const metrics = PERFORMANCE_PROFILING_ENABLED ? createConversationLoadMetrics() : undefined;
        // The page the client would ask for next rides right behind this one.
        const backfill = isValidInitialBackfill(cmd.initialBackfill) ? cmd.initialBackfill : undefined;
        // A client keeping this copy gets updates of it (history_push) from here on.
        const watch = cmd.watch === true && client.capabilities?.has("history-push") === true && !isHiddenConversation(cmd.convId);
        const copySeq = watch ? nextCopySeq++ : undefined;
        // A copy the daemon keeps a record of needs no description of it.
        const record = typeof cmd.baseCopy === "number" ? copyRecords.get(client)?.get(cmd.convId) : undefined;
        // A push can advance the record between the first answer and its
        // backfill. Keep both deltas relative to the copy in this request.
        const fromCopy = record && record.seq === cmd.baseCopy ? copyBase(record)
          : record?.previous?.seq === cmd.baseCopy ? record?.previous : undefined;
        const liveBase = fromCopy ? fromCopy.live ?? undefined
          : client.capabilities?.has("history-push") && isLiveBlocksBase(cmd.liveBase) ? cmd.liveBase : undefined;
        // A whole chat can be a hundred megabytes: a worker reads it. When the
        // chat changed since the read began, it is read once more; after that, here.
        let loaded: ReturnType<typeof sendCompactConversationLoaded> = null;
        const whole = cmd.turns === undefined && !client.capabilities?.has("history-pagination");
        for (let attempt = 0; whole && !loaded && attempt < 2 && convStore.displayIsStored(cmd.convId); attempt++) {
          await convStore.saved(cmd.convId).catch(() => {});
          // Looking may have started a save.
          if (convStore.saving(cmd.convId)) await convStore.saved(cmd.convId).catch(() => {});
          const read = await openWholeDisplay(cmd.convId).catch(error => {
            log("warn", `handler: reading ${cmd.convId} off the main thread failed: ${error instanceof Error ? error.message : String(error)}`);
            return null;
          });
          if (!read) break;
          while (client.sendingRead) await client.sendingRead;
          if (client.socket?.destroyed) { read.close(); return; }
          loaded = sendCompactConversationLoaded(client, cmd.convId, cmd.reqId, undefined, metrics, undefined, undefined, undefined, { whole: read });
          if (!loaded) read.close();
        }
        let nextPage: PageBase | undefined, nextBackfill: PageBase | undefined, nextLive: LiveBlocksBase | undefined;
        loaded ??= sendCompactConversationLoaded(client, cmd.convId, cmd.reqId, cmd.turns, metrics, cmd.cachedEntryHashes, cmd.viewport, backfill?.reqId, {
          read, liveBase, copySeq, chatPreview: cmd.chatPreview === true && !cmd.peek && !backfill,
          rememberLive: watch ? next => { nextLive = next; } : undefined,
          fromCopy: fromCopy && { seq: fromCopy.seq, page: fromCopy.page, remember: watch ? next => { nextPage = next; } : undefined },
        });
        if (!loaded) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Conversation ${cmd.convId} not found` });
          if (PERFORMANCE_PROFILING_ENABLED) {
            log("warn", `perf: conversation_open daemon_missing ${JSON.stringify({
              reqId: cmd.reqId ?? null,
              convId: cmd.convId,
              durationMs: performance.now() - startedAt,
              queueDelayMs,
            })}`);
          }
          break;
        }
        const loadedConvId = loaded.convId;
        // A peek only refreshes a client's copy: it opens nothing.
        const peek = cmd.peek === true;
        if (!peek && cmd.turns !== undefined && isSqliteConversationStore()
            && !convStore.getCached(loadedConvId) && !convStore.isStreaming(loadedConvId)) {
          scheduleConversationPrewarm(loadedConvId);
        }
        if (!peek) {
          const chat = cmd.viewport?.chat && client.capabilities?.has("history-chat-ranges")
            && ownerChatEnabled() && convStore.hasOwnerChatShape(loadedConvId);
          server.subscribe(client, loadedConvId, cmd.viewport?.folded === true, !!chat);
        }
        // Reconcile any BTW updates emitted between the load snapshot and this
        // subscription, just like the active-turn catch-up below. An all-null
        // pair needs no redundant event; a loaded panel followed by a close must
        // still send the authoritative null snapshot.
        if (!peek && (loaded.btwSessionId || btwManager.getSnapshot(loadedConvId))) {
          btwManager.sendSnapshot(client, loadedConvId);
        }
        // After subscribing, send a fresh streaming snapshot for late-join catch-up.
        // This covers any chunks emitted between the initial load snapshot and the
        // moment the new subscriber was attached.
        if (!peek && convStore.isStreaming(loadedConvId)) {
          const pendingAI = convStore.getPendingStreamSnapshot(loadedConvId);
          const loadedSummary = convStore.getSummary(loadedConvId);
          if (pendingAI && loadedSummary) {
            server.sendTo(client, {
              type: "streaming_started",
              convId: loadedConvId,
              provider: loadedSummary.provider,
              model: loadedSummary.model,
              streamSeq: convStore.getStreamSeq(loadedConvId),
              snapshotKind: "catchup",
              streamTurnId: convStore.getStreamTurnId(loadedConvId),
              startedAt: pendingAI.metadata?.startedAt ?? Date.now(),
              workTimerStartedAt: pendingAI.metadata?.workTimerStartedAt,
              // Nothing ran since the loaded event, which carried these blocks: history-push clients are not sent them twice.
              ...(client.capabilities?.has("history-push") ? {} : { blocks: pendingAI.blocks }),
              blockOffset: pendingAI.blockOffset,
              tokens: pendingAI.metadata?.tokens ?? 0,
              generationThroughput: pendingAI.metadata?.generationThroughput,
              compactionStartedAt: convStore.getContextCompactionStartedAt(loadedConvId) ?? null,
              connectionWaitStartedAt: convStore.getConnectionWaitStartedAt(loadedConvId) ?? null,
              connectionWaitLabel: convStore.getConnectionWaitLabel(loadedConvId) ?? null,
            });
          }
        }
        // Live text blocks grow in place while the worker reads the older
        // page. Remember the text the client received before yielding.
        const live = loaded.full.pendingAI ?? null;
        const described = copySeq !== undefined && live ? nextLive ?? describeLiveBlocks(live.blocks) : null;
        // Last, so nothing the first paint needs waits behind it on the wire.
        // Of the same snapshot as the loaded page, so it ends where that begins.
        let backfillPage: ConversationHistoryLoadedEvent | null = null;
        if (backfill && loaded.olderCursor) {
          const answer = read?.used ? await read.stored?.older : null;
          if (client.socket?.destroyed) return;
          const sent = backfillPage = sendCompactConversationHistory(
            client,
            loadedConvId,
            loaded.olderCursor.beforeEntryIndex,
            loaded.olderCursor.beforeBlockIndex,
            backfill.turns,
            backfill.reqId,
            "initial-backfill",
            undefined,
            backfill.cachedEntryHashes,
            cmd.viewport?.folded === true,
            {
              ...(answer ? { older: { answer, rev: loaded.full.historyRev } } : {}), chatViewport: cmd.viewport,
              fromCopy: fromCopy?.backfill ? { seq: fromCopy.seq, page: fromCopy.backfill, remember: watch ? next => { nextBackfill = next; } : undefined } : undefined,
            },
          );
          if (!sent) server.sendTo(client, { type: "error", reqId: backfill.reqId, convId: loadedConvId, message: `Conversation ${loadedConvId} not found` });
        }
        // The connection may have closed while we awaited either page.
        if (copySeq !== undefined && !client.socket?.destroyed) {
          watchCopy(client, loadedConvId, {
            seq: copySeq,
            ...(fromCopy ? { previous: fromCopy } : {}),
            request: { turns: cmd.turns, viewport: cmd.viewport, ...(backfill ? { backfillTurns: backfill.turns } : {}) },
            rev: loaded.full.historyRev ?? convStore.getHistoryRev(loadedConvId),
            page: nextPage ?? pageBase(loaded.full.entries),
            backfill: backfillPage ? (nextBackfill ?? pageBase(backfillPage.entries)) : null,
            ...(backfillPage ? { backfillCursors: backfillCursorsOf(backfillPage) } : {}),
            live: described,
            liveKey: liveKeyOf(live, described),
          });
          // What happened while the older page was read.
          if (backfillPage) markHistoryPushDirty(loadedConvId);
        }
        // Clear unread when a client views the conversation
        if (!peek && convStore.clearUnread(loadedConvId)) {
          broadcastConversationUpdated(server, loadedConvId);
        }
        if (PERFORMANCE_PROFILING_ENABLED && metrics) {
          const durationMs = performance.now() - startedAt;
          log(durationMs >= 250 || (queueDelayMs ?? 0) >= 250 ? "warn" : "info", `perf: conversation_open daemon_complete ${JSON.stringify({
            reqId: cmd.reqId ?? null,
            convId: cmd.convId,
            clientId: client.id ?? null,
            durationMs,
            queueDelayMs,
            ...metrics,
          })}`);
        }
        break;
      }

      case "load_conversation_history": {
        const startedAt = PERFORMANCE_PROFILING_ENABLED ? performance.now() - (read?.ms ?? 0) : 0;
        if (PERFORMANCE_PROFILING_ENABLED) {
          log("info", `perf: conversation_history daemon_start ${JSON.stringify({
            reqId: cmd.reqId ?? null,
            convId: cmd.convId,
            clientId: client.id ?? null,
            requestSource: cmd.requestSource ?? null,
            turns: cmd.turns,
            beforeEntryIndex: cmd.beforeEntryIndex,
            beforeBlockIndex: cmd.beforeBlockIndex ?? null,
          })}`);
        }
        const beforeBlockIndex = cmd.beforeBlockIndex ?? 0;
        if (!isValidHistoryPageRequest(cmd)) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: "Invalid conversation history page request" });
          break;
        }
        client.capabilities?.add("history-pagination");
        const metrics = PERFORMANCE_PROFILING_ENABLED ? createConversationLoadMetrics() : undefined;
        const sent = sendCompactConversationHistory(
          client,
          cmd.convId,
          cmd.beforeEntryIndex,
          beforeBlockIndex,
          cmd.turns,
          cmd.reqId,
          cmd.requestSource,
          metrics,
          cmd.cachedEntryHashes,
          cmd.folded === true,
          { ...olderEmit(cmd), read },
        );
        if (!sent) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, convId: cmd.convId, message: `Conversation ${cmd.convId} not found` });
        }
        if (PERFORMANCE_PROFILING_ENABLED && metrics) {
          const durationMs = performance.now() - startedAt;
          log(durationMs >= 250 ? "warn" : "info", `perf: conversation_history daemon_complete ${JSON.stringify({
            reqId: cmd.reqId ?? null,
            convId: cmd.convId,
            clientId: client.id ?? null,
            requestSource: cmd.requestSource ?? null,
            durationMs,
            sent: sent !== null,
            ...metrics,
          })}`);
        }
        break;
      }

      // ── Utility/tool/auth commands ────────────────────────────────

      case "load_tool_instructions": {
        const conversation = cmd.convId ? convStore.get(cmd.convId) : undefined;
        if (cmd.convId && !conversation) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: `Conversation ${cmd.convId} not found` });
          break;
        }
        const provider = conversation?.provider ?? (cmd.provider && getProvider(cmd.provider) ? cmd.provider : getDefaultProvider().id);
        const model = conversation?.model ?? cmd.model ?? getDefaultModel(provider);
        server.sendTo(client, {
          type: "tool_instructions_loaded",
          reqId: cmd.reqId,
          convId: cmd.convId ?? null,
          provider,
          model,
          ...describeToolInstructions(provider, model, cmd.convId),
        });
        break;
      }

      case "save_tool_instructions": {
        const conversation = cmd.convId ? convStore.get(cmd.convId) : undefined;
        if (cmd.convId && !conversation) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: `Conversation ${cmd.convId} not found` });
          break;
        }
        const provider = conversation?.provider ?? (cmd.provider && getProvider(cmd.provider) ? cmd.provider : getDefaultProvider().id);
        const model = conversation?.model ?? cmd.model ?? getDefaultModel(provider);
        // Committing and pushing take a while: answer when they finish.
        void saveToolInstructions({ provider, model, ...(cmd.convId ? { convId: cmd.convId } : {}) }, cmd.edits, cmd.force === true)
          .then((result) => server.sendTo(client, { type: "tool_instructions_saved", reqId: cmd.reqId, ...result }))
          .catch((error) => {
            const message = error instanceof ToolInstructionsSaveError ? error.message : `Could not save tool instructions: ${error instanceof Error ? error.message : String(error)}`;
            if (!(error instanceof ToolInstructionsSaveError)) log("error", `handler: save_tool_instructions: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
            server.sendTo(client, { type: "error", reqId: cmd.reqId, message });
          });
        break;
      }

      case "get_system_prompt": {
        const instructions = cmd.convId ? convStore.getEffectiveSystemInstructions(cmd.convId) : null;
        const conversation = cmd.convId ? convStore.get(cmd.convId) : undefined;
        const subagentMaxDepth = conversation?.subagentMaxDepth ?? null;
        const scopedPromptOptions = conversation
          ? scopedSubagentPromptOptions(conversation, subagentMaxDepth)
          : null;
        if (conversation && (conversation.provider === "anthropic" || conversation.provider === "gemini"
            || (conversation.provider === "openai" && runsOwnAgentLoop("openai") && !getAppRecord(conversation.id)))) {
          const append = buildClaudeCodeSystemAppend({
            conversationInstructions: instructions ?? undefined,
            ...(scopedPromptOptions ?? {}),
          });
          const agent = conversation.provider === "gemini" ? "The Antigravity CLI's" : conversation.provider === "openai" ? "Codex's" : "Claude Code's";
          const appends = conversation.provider === "openai" ? "adding as developer instructions" : "appending";
          server.sendTo(client, {
            type: "system_prompt",
            reqId: cmd.reqId,
            systemPrompt: append
              ? `${agent} own system prompt, with Exocortex ${appends}:\n\n${append}`
              : `${agent} own system prompt (Exocortex adds nothing).`,
          });
          break;
        }
        const workingDirectory = conversation ? ensureConversationWorkspace(conversation.id) : undefined;
        server.sendTo(client, {
          type: "system_prompt",
          reqId: cmd.reqId,
          systemPrompt: buildSystemPrompt({
            conversationInstructions: instructions ?? undefined,
            conversationId: cmd.convId,
            workingDirectory,
            subagentMaxDepth,
            ...(scopedPromptOptions ?? {}),
            toolNames: getConversationToolNames(conversation?.provider),
            provider: conversation?.provider,
          }),
        });
        break;
      }

      case "list_tasks": {
        if (cmd.convId !== undefined && !convStore.getSummary(cmd.convId)) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: "Conversation not found." });
          break;
        }
        server.sendTo(client, { type: "tasks_list", reqId: cmd.reqId, tasks: listActiveConversationTasks(cmd.convId) });
        break;
      }

      case "stop_task": {
        const task = listActiveConversationTasks(cmd.convId).find(task => task.id === cmd.taskId);
        if (!task || task.ownerConversationId !== cmd.convId) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: "Exact managed task not found for this conversation." });
          break;
        }
        if (task.kind !== "background") {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: "Use abort for subagent conversations or Chrono cancellation for schedules." });
          break;
        }
        const stopped = stopBackgroundTask(cmd.taskId, true);
        if (stopped.result !== "stopping" && stopped.result !== "already-stopping") {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: `Cannot stop task: ${stopped.result}.` });
          break;
        }
        broadcastConversationUpdated(server, cmd.convId);
        server.sendTo(client, { type: "task_stopped", reqId: cmd.reqId, convId: cmd.convId, taskId: cmd.taskId, status: "stopping" });
        break;
      }

      // Explicit errors for old clients; no policy runtime is loaded.
      case "get_tool_policy":
      case "get_draft_tool_policy":
      case "set_draft_tool_policy":
      case "clear_draft_tool_policy":
      case "set_tool_policy": {
        server.sendTo(client, { type: "error", reqId: cmd.reqId, message: "Tool selection is retired." });
        break;
      }

      case "llm_complete": {
        let delegationSelection: ReturnType<typeof resolveDelegationModel> | undefined;
        if (cmd.delegation) {
          try { delegationSelection = resolveDelegationModel(cmd); }
          catch (error) {
            server.sendTo(client, { type: "error", reqId: cmd.reqId, message: error instanceof Error ? error.message : String(error) });
            break;
          }
        }
        const provider = delegationSelection?.provider ?? cmd.provider ?? inferProviderForModel(cmd.model) ?? effectiveConversationDefaults().provider;
        if (!getProvider(provider)) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: `Unknown provider: ${provider}` });
          break;
        }
        const model = delegationSelection?.model ?? cmd.model ?? modelDefaultForProvider(provider);
        if (!isKnownModel(provider, model) && !allowsCustomModels(provider)) {
          server.sendTo(client, {
            type: "error",
            reqId: cmd.reqId,
            message: unknownModelMessage(provider, model),
          });
          break;
        }
        // Default must exceed the thinking budget (10000) for non-adaptive
        // models, otherwise all tokens go to thinking and text is empty.
        const maxTokens = cmd.maxTokens ?? 16000;
        log("info", `handler: llm_complete (provider=${provider}, model=${model}, maxTokens=${maxTokens}, input=${cmd.userText.length} chars)`);

        // Fire-and-forget — ack immediately, send result when ready
        server.sendTo(client, { type: "ack", reqId: cmd.reqId });

        complete(cmd.system, cmd.userText, {
          provider,
          model,
          maxTokens,
          effort: delegationSelection?.effort ?? cmd.effort ?? effortDefaultForSelection(provider, model),
          serviceTier: supportsFastMode(provider, model, delegationSelection?.fastMode ?? fastDefaultForSelection(provider, model))
            ? fastModeServiceTier(delegationSelection?.fastMode ?? fastDefaultForSelection(provider, model)) : undefined,
          tracking: { source: cmd.trackingSource ?? "llm_complete" },
        })
          .then((result) => {
            server.sendTo(client, { type: "llm_complete_result", reqId: cmd.reqId, text: result.text });
            broadcastTokenStats();
          })
          .catch((err) => {
            const msg = err instanceof Error ? err.message : String(err);
            log("error", `handler: llm_complete failed: ${msg}`);
            server.sendTo(client, { type: "error", reqId: cmd.reqId, message: `llm_complete failed: ${msg}` });
          });
        break;
      }

      case "get_voice_transcript": {
        void voiceTranscript(cmd.id).then(text => server.sendTo(client, { type: "voice_transcript", id: cmd.id, text }))
          .catch(() => server.sendTo(client, { type: "voice_transcript", id: cmd.id, text: "[Recording unavailable]" }));
        break;
      }
      case "get_voice_clip": {
        try {
          server.sendTo(client, { type: "voice_clip", reqId: cmd.reqId, ...voiceClip(cmd.id) });
        } catch {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: "This recording isn't available." });
        }
        break;
      }
      case "transcribe_audio": {
        const audioBytes = Buffer.from(cmd.audioBase64, "base64");
        log("info", `handler: transcribe_audio (${audioBytes.length} bytes)`);
        server.sendTo(client, { type: "ack", reqId: cmd.reqId });

        transcribeRequest(audioBytes, cmd.voiceId ? { ...cmd, reqId: "voice:" + cmd.voiceId } : cmd)
          .then((text) => {
            server.sendTo(client, { type: "transcription_result", reqId: cmd.reqId, text });
          })
          .catch((err) => {
            const msg = err instanceof Error ? err.message : String(err);
            log("error", `handler: transcribe_audio failed: ${msg}`);
            server.sendTo(client, { type: "error", reqId: cmd.reqId, message: `Voice transcription failed: ${msg}` });
          });
        break;
      }

      case "generate_image": {
        // The `image` tool's request: the daemon makes the call with its own
        // OpenAI login so no credential is handed to the tool's process.
        log("info", `handler: generate_image (${cmd.prompt.length} chars)`);
        server.sendTo(client, { type: "ack", reqId: cmd.reqId });
        generateImage(cmd.prompt)
          .then((image) => {
            server.sendTo(client, { type: "image_generation_result", reqId: cmd.reqId, ...image });
          })
          .catch((err) => {
            const msg = err instanceof Error ? err.message : String(err);
            log("error", `handler: generate_image failed: ${msg}`);
            server.sendTo(client, { type: "error", reqId: cmd.reqId, message: `Image generation failed: ${msg}` });
          });
        break;
      }

      case "login": {
        // Fire-and-forget — ack immediately, send result when ready
        server.sendTo(client, { type: "ack", reqId: cmd.reqId });

        const statusMessages = {
          already_authenticated: (e: string) => `Already authenticated as ${e}`,
          refreshed: (e: string) => `Session refreshed (${e})`,
          logged_in: (e: string) => `Authenticated as ${e}`,
        };

        const provider = cmd.provider ?? getDefaultProvider().id;
        if (rejectProxiedProviderAuth(client, cmd.reqId, provider, "log in")) break;

        if (provider === "openai" && cmd.action) {
          if (rejectDuringOpenAIAccountMutation(client, cmd.reqId)) break;
          if (rejectOpenAIAccountMutationWhileStreaming(client, cmd.reqId)) break;
          if (cmd.action === "remove") {
            try {
              // Account-pool mutations are synchronous. Keep them on this event
              // loop turn so a new provider stream cannot start in the gap
              // between the streaming check and the selected-account change.
              const removed = removeOpenAIAccount(cmd.target);
              invalidateCredentialsCache("openai");
              const label = removed.email ?? removed.displayName ?? removed.accountId ?? `#${removed.index}`;
              server.sendTo(client, { type: "auth_status", reqId: cmd.reqId, message: `Removed OpenAI account ${label}.\n\n${formatOpenAIAccountList()}` });
              broadcastToolsAvailable();
              refreshUsage(provider, (usage) => broadcastUsage(provider, usage));
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              log("error", `handler: openai account remove failed: ${msg}`);
              server.sendTo(client, { type: "error", reqId: cmd.reqId, message: `OpenAI account remove failed: ${msg}` });
            }
            break;
          }

          if (cmd.action === "add") {
            openAIAccountMutationInFlight = true;
            void addOpenAIAccount({
              onProgress: (msg) => {
                server.sendTo(client, {
                  type: "auth_status",
                  reqId: cmd.reqId,
                  message: msg === "Opening browser for OpenAI authentication..."
                    ? "Preparing OpenAI authentication link..."
                    : msg,
                });
              },
              onOpenUrl: (url) => {
                server.sendTo(client, {
                  type: "auth_status",
                  reqId: cmd.reqId,
                  message: `Paste this URL into a browser to add an OpenAI account:\n\n${url}\n\nOn a remote or headless machine, use /login openai add code instead.`,
                });
                return true;
              },
              onDeviceCode: (deviceCode) => {
                server.sendTo(client, { type: "auth_status", reqId: cmd.reqId, deviceCode });
              },
            }, cmd.method ? { method: cmd.method } : undefined).then((result) => {
              invalidateCredentialsCache("openai");
              const label = result.profile?.email ?? result.profile?.displayName ?? provider;
              server.sendTo(client, { type: "auth_status", reqId: cmd.reqId, message: `Added OpenAI account ${label}.\n\n${formatOpenAIAccountList()}` });
              log("info", `handler: openai account added (${label})`);
              broadcastToolsAvailable();
              refreshUsage(provider, (usage) => broadcastUsage(provider, usage));
              void refreshProviders(true).then((changed) => {
                if (changed) broadcastToolsAvailable();
              }).catch((err) => {
                log("warn", `handler: provider refresh after OpenAI account add failed: ${err instanceof Error ? err.message : err}`);
              });
            }).catch((err) => {
              const msg = err instanceof Error ? err.message : String(err);
              log("error", `handler: openai account add failed: ${msg}`);
              server.sendTo(client, { type: "error", reqId: cmd.reqId, message: `OpenAI account add failed: ${msg}` });
            }).finally(() => {
              openAIAccountMutationInFlight = false;
            });
            break;
          }

          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: `Unsupported OpenAI login action: ${cmd.action}` });
          break;
        }

        if (provider === "openai") {
          if (rejectDuringOpenAIAccountMutation(client, cmd.reqId)) break;
          // Plain /login is same-account recovery, not an account switch. Keep
          // active turns alive while OAuth replaces rejected credentials; their
          // OpenAI turn sessions will detect the auth fingerprint change and
          // reconnect from the last completed round. Explicit add/remove/switch
          // operations remain blocked above while any OpenAI turn is streaming.
          openAIAccountMutationInFlight = true;
        }
        const loginOptions = {
          ...(cmd.apiKey ? { apiKey: cmd.apiKey } : {}),
          ...(cmd.method ? { method: cmd.method } : {}),
          ...(provider === "openai" && hasStreamingOpenAIConversation() ? { requireSameAccount: true } : {}),
          // An explicit `/login openai browser|code` signs in again even when
          // the stored session works, so a stronger sign-in (hardware key) can
          // replace it. Same account only; active turns reconnect as above.
          ...(provider === "openai" && cmd.method && !cmd.apiKey ? { forceReauth: true } : {}),
        };
        void ensureAuthenticated(provider, {
          onProgress: (msg) => {
            server.sendTo(client, { type: "auth_status", reqId: cmd.reqId, message: msg });
          },
          onOpenUrl: (url) => {
            server.sendTo(client, { type: "auth_status", reqId: cmd.reqId, openUrl: url });
            return true;
          },
          onDeviceCode: (deviceCode) => {
            server.sendTo(client, { type: "auth_status", reqId: cmd.reqId, deviceCode });
          },
        }, loginOptions).then(({ status, email }) => {
          const label = email ?? provider;
          server.sendTo(client, { type: "auth_status", reqId: cmd.reqId, message: statusMessages[status](label) });
          log("info", `handler: login ${status} (${label})`);
          broadcastToolsAvailable();
          refreshUsage(provider, (usage) => broadcastUsage(provider, usage));
          void refreshProviders(true).then((changed) => {
            if (changed) broadcastToolsAvailable();
          }).catch((err) => {
            log("warn", `handler: provider refresh after login failed: ${err instanceof Error ? err.message : err}`);
          });
        }).catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          log("error", `handler: login failed: ${msg}`);
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: `Login failed: ${msg}` });
        }).finally(() => {
          if (provider === "openai") openAIAccountMutationInFlight = false;
        });
        break;
      }

      case "accounts":
        accountsWatch.handle(client, cmd);
        break;

      case "drawings_shown":
        if (client.capabilities.has("drawings-shown") && Array.isArray(cmd.convIds)) drawingsShown(client, cmd.convIds);
        if (Array.isArray(cmd.keys)) attachedDrawings.shown(client, cmd.keys);
        break;

      case "watch_drawings":
        // It names files: for the owner's own clients only.
        if (!client.app && !client.providerProxyLink && Array.isArray(cmd.drawings)) attachedDrawings.watch(client, cmd.drawings);
        break;

      case "resources_breakdown":
        if (client.app || client.providerProxyLink) {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: "resources_breakdown is for TUI clients." });
          break;
        }
        resourcesBreakdown.handle(client, cmd);
        break;

      case "account": {
        server.sendTo(client, { type: "ack", reqId: cmd.reqId });
        const provider = cmd.provider ?? "openai";
        if (provider === "anthropic") {
          handleClaudeAccountCommand(client, cmd);
          break;
        }
        if (provider !== "openai") {
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: `Account switching is only supported for OpenAI and Claude.` });
          break;
        }
        if (rejectProxiedProviderAuth(client, cmd.reqId, provider, "switch accounts")) break;

        if (!cmd.target?.trim()) {
          server.sendTo(client, { type: "auth_status", reqId: cmd.reqId, message: formatOpenAIAccountList() });
          break;
        }

        if (rejectOpenAIAccountMutationWhileStreaming(client, cmd.reqId)) break;
        if (rejectDuringOpenAIAccountMutation(client, cmd.reqId)) break;

        try {
          // See the account-removal path above: do not yield between checking
          // active streams and changing the account used by future requests.
          const switched = switchOpenAIAccount(cmd.target);
          invalidateCredentialsCache("openai");
          const label = switched.email ?? switched.displayName ?? switched.accountId ?? `account-${switched.index}`;
          server.sendTo(client, { type: "auth_status", reqId: cmd.reqId, message: `Switched OpenAI account to ${label}.\n\n${formatOpenAIAccountList()}` });
          broadcastToolsAvailable();
          refreshUsage(provider, (usage) => broadcastUsage(provider, usage));
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log("error", `handler: openai account switch failed: ${msg}`);
          server.sendTo(client, { type: "error", reqId: cmd.reqId, message: `OpenAI account switch failed: ${msg}` });
        }
        break;
      }

      case "logout": {
        const provider = cmd.provider ?? getDefaultProvider().id;
        if (rejectProxiedProviderAuth(client, cmd.reqId, provider, "log out")) break;
        if (getProviderAdapter(provider).auth.publicAccessLabel) {
          server.sendTo(client, { type: "auth_status", reqId: cmd.reqId, message: `${getProviderAdapter(provider).label} uses public access and has no session to log out.` });
          break;
        }
        if (provider === "openai" && rejectDuringOpenAIAccountMutation(client, cmd.reqId)) break;
        if (provider === "openai" && rejectOpenAIAccountMutationWhileStreaming(client, cmd.reqId)) break;
        clearAuth(provider);
        clearUsage(provider);
        broadcastUsage(provider, null);
        broadcastToolsAvailable();
        server.sendTo(client, { type: "auth_status", reqId: cmd.reqId, message: `Logged out from ${provider}` });
        log("info", `handler: logout (${provider})`);
        break;
      }

      // ── App API (docs/app-api.md) ─────────────────────────────────

      case "attach_app_conversation": {
        await attachAppConversation(client, cmd);
        break;
      }

      case "end_app_session": {
        await endAppSession(client, cmd);
        break;
      }

      case "app_tool_result": {
        // Late, duplicate and unknown results are ignored.
        appToolBroker.resolve(cmd.convId, cmd.callId, cmd.output, cmd.isError);
        break;
      }

      case "list_app_conversations": {
        listAppConversations(client, cmd);
        break;
      }

      case "app_run": {
        const fail = (message: string) => server.sendTo(client, { type: "error", reqId: cmd.reqId, message });
        if (typeof cmd.prompt !== "string" || (!cmd.prompt.trim() && !cmd.images?.length)) {
          fail("app_run needs a prompt");
          break;
        }
        if (cmd.app === undefined && !client.app) {
          fail("app_run needs an app: name it (app) or declare one in client_capabilities");
          break;
        }
        let id = cmd.convId ?? convStore.generateId();
        while (!cmd.convId && (convStore.hasConversation(id) || convStore.hasDeletedConversation(id))) id = convStore.generateId();
        const lifetime = cmd.lifetime ?? "ephemeral";
        const startedAt = typeof cmd.startedAt === "number" && Number.isFinite(cmd.startedAt) ? cmd.startedAt : Date.now();
        const stillCurrent = appClientGuard(client);
        // A reconnect may see the app record before the conversation exists.
        // Wait for that create to settle before deciding whether to attach.
        while (appRunCreates.has(id) && stillCurrent()) await appRunCreates.get(id);
        if (!stillCurrent()) {
          if (!client.socket.destroyed) fail("App session changed during creation");
          break;
        }
        // The same app_run sent again after a reconnect (its own convId): carry on with it instead of creating it twice.
        const resumedRun = cmd.convId !== undefined ? getAppRecord(cmd.convId) : undefined;
        if (resumedRun && convStore.hasConversation(id)) {
          if (resumedRun.app !== (cmd.app ?? client.app?.name)) {
            fail(`Conversation ${id} belongs to app ${resumedRun.app}`);
            break;
          }
          // Answered on this reqId: an error ends the run's request, a success is ignored by clients.
          await attachAppConversation(client, { type: "attach_app_conversation", reqId: cmd.reqId, convId: id });
          if (appConversationOwner(id) !== client) break;
          await handleCommand(client, {
            type: "send_message", reqId: cmd.reqId, convId: id, text: cmd.prompt, startedAt,
            ...(cmd.images?.length ? { images: cmd.images } : {}), awaitResult: true,
          });
          break;
        }
        // Validation answers `error` with this reqId before anything is created.
        const creating = handleCommand(client, {
          type: "new_conversation",
          reqId: cmd.reqId,
          convId: id,
          ...(cmd.app !== undefined ? { app: cmd.app } : {}),
          lifetime,
          ...(cmd.idleTtlMs !== undefined ? { idleTtlMs: cmd.idleTtlMs } : {}),
          title: cmd.title ?? appTitleFromPrompt(cmd.prompt),
          ...(cmd.system !== undefined ? { system: cmd.system } : {}),
          ...(cmd.tools !== undefined ? { tools: cmd.tools } : {}),
          ...(cmd.provider !== undefined ? { provider: cmd.provider } : {}),
          ...(cmd.model !== undefined ? { model: cmd.model } : {}),
          ...(cmd.effort !== undefined ? { effort: cmd.effort } : {}),
          ...(cmd.cwd !== undefined ? { cwd: cmd.cwd } : {}),
          ...(cmd.route !== undefined ? { route: cmd.route } : {}),
          ...(cmd.sandbox !== undefined ? { sandbox: cmd.sandbox } : {}),
        });
        appRunCreates.set(id, creating);
        try {
          await creating;
        } finally {
          appRunCreates.delete(id);
        }
        if (!isAppConversation(id) || !convStore.hasConversation(id)) break;
        // Ends with its turn, also one the next daemon replays after a restart.
        const runRecord = getAppRecord(id);
        if (runRecord && lifetime === "ephemeral" && cmd.keep !== true) runRecord.endAfterTurn = true;
        // The store or workspace may have taken long enough for a reconnect.
        // Leave the new conversation for that client's replay to attach and send.
        if (!stillCurrent()) {
          if (!client.socket.destroyed) fail("App session changed during creation");
          break;
        }
        try {
          await handleCommand(client, {
            type: "send_message",
            reqId: cmd.reqId,
            convId: id,
            text: cmd.prompt,
            startedAt,
            ...(cmd.images?.length ? { images: cmd.images } : {}),
            awaitResult: true,
          });
        } finally {
          if (lifetime === "ephemeral" && cmd.keep !== true) await finishAppRun(id);
        }
        break;
      }

      default: {
        const unknown = cmd as unknown as Record<string, unknown>;
        server.sendTo(client, {
          type: "error",
          reqId: unknown.reqId as string | undefined,
          message: `Unknown command: ${unknown.type}`,
        });
      }
    } } catch(error) {
      if(!(error instanceof ConversationIntegrityError))throw error;
      server.sendTo(client,{
        type:"error",reqId:"reqId" in cmd?cmd.reqId:undefined,
        ...("convId" in cmd?{convId:cmd.convId}:{}),
        message:`Could not load verified archive chunk: ${error.message}`,
      });
    } finally {
      answered?.();
      markStarted?.();
    }
  };

  return Object.assign(handleCommand, {
    startScratchpads: () => scratchpads.start(),
    stop: async () => {
      asideStopped = true;
      startup.stop();
      btwManager.dispose();
      if (stopNoticeWatch === stopThisWatch) {
        stopThisWatch();
        stopNoticeWatch = null;
      }
      await shutdownAppConversations();
      stopAppApi();
      stopPresence();
      videoPlayback?.dispose();
      accountsWatch.dispose();
      machineResources.dispose();
      resourcesBreakdown.dispose();
      stopScratchpadSubscriptions();
      for (const { timer } of drawingsTold.values()) if (timer) clearTimeout(timer);
      drawingsTold.clear();
      scratchpads.stop();
      attachedDrawings.stop();
      setActiveScratchpadIndex(null);
      unsubscribeConnectivity();
      setApiKeyUsageRecordedListener(null);
      setCreditSyncListener(null);
      if (apiKeyDayTimer) clearTimeout(apiKeyDayTimer);
      if (preparedRestartTimer) clearTimeout(preparedRestartTimer);
    },
    backgroundTaskComplete: enqueueBackgroundTaskCompletion,
    providerProxies,
    startQueueDelivery: () => {
      if (startup.recovered) return;
      startup.open();
      scheduleQueuePump(0);
    },
  });
}
