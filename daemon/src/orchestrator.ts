import { fastModeServiceTier, supportsNativeAudio, voiceIds } from "@exocortex/shared/messages";
/**
 * Streaming orchestration for exocortexd.
 *
 * Wires the agent loop to the IPC layer: sets up callbacks,
 * runs the loop, handles errors/abort, flushes persistence,
 * and broadcasts events. The only file that connects agent.ts
 * to the server's event dispatch.
 */

import { log } from "./log";
import { job, jobs, mark } from "./freeze-monitor";
import { SUBAGENT_OWNER_REFUSAL, findChatTarget, ownerChatPrompt, ownerLeftUnanswered, ownerPresent, pushToOwner, qualifiesForOwnerChat, type ChatTarget } from "./owner-chat";
import type { OutgoingReaction, OutgoingUserMessage, RefusedOwnerMessage, SentReaction, SentUserMessage, UnknownChatTarget } from "./tools/types";
import { isQueuedObligation, REACTION_KIND, SENT_MESSAGE_KIND, chatMessageId, isOwnerPrompt, runsOwnAgentLoop, splitOwnerMessageId, type SentMessageRoute } from "@exocortex/shared/messages";
import { planClaudePrompt } from "./providers/anthropic/prompt";
import { planGeminiPrompt } from "./providers/gemini/prompt";
import { hostToolDefs } from "./providers/anthropic/host-tools";
import { codexHandlesRequest } from "./providers/openai/codex/api";
import { planCodexThread } from "./providers/openai/codex/prompt";
import { geminiUsageAvailability } from "./providers/gemini/usage";
import { isDeepStrictEqual } from "node:util";
import { prepareArchiveHashes } from "./conversation-loader";
import { archiveWindow, inheritArchiveHashProof, isRecentPart, lacksOlderMessages, storedMessageCount } from "./conversation-window";
import { interruptedRunWorkTimer, sleptLong } from "./work-timer";
import { appendGenerationRate, createGenerationThroughput } from "@exocortex/shared/generation-throughput";
import { hasConfiguredCredentials } from "./auth";
import { runAgentLoop, type AgentCallbacks, type AgentState } from "./agent";
import { getMaxContext, supportsImageInputs } from "./providers/registry";
import { formatModelDisplayName } from "@exocortex/shared/model-display";
import { buildExecutor, summarizeTool, toolCallsRequireWatchdogPause } from "./tools/registry";
import * as convStore from "./conversations";
import type { DaemonServer, ConnectedClient } from "./server";
import { CONTEXT_COMPACTION_FINISHED_KIND, CONTEXT_COMPACTION_FINISHED_TEXT, MAX_EXO_SUBAGENT_DEPTH, PROVIDER_NOTICE_KIND, createMessageMetadata, createStoredUserContextCheckpoint, createStoredUserMessage, currentReplayHistoryPrefix, isHistoryMessage, isRealUserMessage, isReplayHistoryMessage, isValidActiveContextCached, type ActiveContext, type StoredMessage, type SubagentQuestion, type ApiContentBlock, type ApiMessage, type Block, type Conversation, type UserMessageAutomation, type MessageBilling } from "./messages";
import type { ContentBlock as ProviderContentBlock, QueuedInput, QueuedInputSource, StreamRetryMetadata } from "./providers/types";
import type { QueuedMessage } from "./message-queue";
import type { ImageAttachment } from "@exocortex/shared/messages";
import { imagesForEcho } from "./image-requests";
import type { ExocortexToolRuntime, ToolExecutionContext } from "./tools/types";
import { broadcastConversationHistoryUpdated, broadcastConversationUpdated, sendNewestHistory } from "./conversation-events";
import { quarantineActiveContext } from "./active-context-quarantine";
import { goalContinuationPrompt as formatGoalContinuation, goalTimeLimitReason, updateGoalStatus } from "./goals";
import { goalRemainingMs } from "@exocortex/shared/goals";
import { conversationWorkspaceDir } from "@exocortex/shared/paths";
import { LONG_CHRONO_SLEEP_THRESHOLD_MS } from "@exocortex/shared/chrono";
import { isDetachedTurnError, raceAbort } from "./abort";
import { savedTranscript, voicePrompt, voiceTextContent } from "./voice-clips";
import { voiceReadsForReplay, voiceTranscript } from "./voice-transcription";
import { createProviderTurnSession, streamMessage } from "./api";
import type { StreamingStopReason, UnwindConversationCommand } from "./protocol";
import {
  assertBoundedContextReplay,
  buildConversationApiContext,
  compactContextMessages,
  lostSessionInput,
  estimateContextTokens,
  isActiveContextCompatible,
  needsPortableCheckpoint,
  portableCheckpoint,
  shouldAutoCompact,
  type CompactionReason,
} from "./context-compaction";
import { currentCodexThreadScope, getCurrentAccountScope as getCurrentOpenAIAccountScope } from "./providers/openai/auth";
import { sessionHandoff } from "./session-handoff";
import { buildCodexWindowId } from "./providers/openai/identity";
import { resolveToolCallPresentation } from "./helper-tool-manifest";
import { chronoCallPresentation } from "./tools/chrono";
import { announceTurnNotices, loadClientOriginAncestors, pendingTurnNotices, turnNoticeMessages } from "./turn-notices";
import { setBackgroundTaskActive as setConversationBackgroundTaskActive, setChronoTaskActive as setConversationChronoTaskActive } from "./conversation-activity";
import { isScopedSubagent, remainingSubagentDepth } from "./subagent-policy";
import {
  acknowledgeSubagentNotification, getSubagentNotificationRuntime, runningSubagentNotificationId,
  settlePendingSubagentNotifications, stampQueuedSubagentQuestion, subagentQuestionNumber,
} from "./subagent-notifications";
import { noteRequestedRestartTurnEnded } from "./requested-restart-turn";
import { getDaemonShutdownMode } from "./daemon-lifecycle";
import { notifyAssistantTurnEnded, notifyLiveTurnRebased } from "./conversation-lifecycle";
import { appTurnWorkingDirectory } from "./app-workspaces";
import { appToolCallView } from "./app-tools";
import { ensureConversationWorkspace, readyConversationWorkspace } from "./workspace-service";
import {
  RetryableStreamAbortController,
  StaleStreamRetriesExhaustedError,
  StreamPreemptedError,
  isStreamPreemptedError,
  runWithStaleStreamRetries,
} from "./watchdog-retry";
import {
  completeDeferredChronoSleepResume,
  hasPendingDeferredChronoSleep,
  interruptDeferredChronoSleep,
  cancelDeferredChronoSleep,
  listDeferredChronoSleeps,
  type DeferredChronoSleep,
} from "./chrono-service";
import { buildConversationRequestSurface } from "./conversation-request-surface";
import { connectivity as daemonConnectivity, type ConnectivityMonitor } from "./connectivity";
import { runWithNetworkWait } from "./network-wait";
import { runWithProxyLinkWait, type ProxyLinkWaitDeps, type ProxyLinkWaitOptions } from "./proxy-link-wait";
import { isUsageLimitError, runWithUsageLimitWait, UsageLimitedError, type UsageAvailability } from "./usage-limit-wait";
import { conversationAllowsApiCredits, conversationWaitsForUsageLimits, isAppConversation } from "./app-registry";
import { claudeProxyFallbackInMs, claudeUsageAvailability } from "./providers/anthropic/availability";
import { geminiProxyAlias, geminiProxyTrusted } from "./providers/gemini/transport";
import { isolatedRoute, remoteToolsAlias, isProviderProxied, providerProxyConnect, providerProxyRoute } from "./provider-proxy/route";
import { needsHardwareKey, classifyNetworkFailureMessage, ClaudeAccountFailoverError } from "./providers/errors";
import { getModelInfo, cyberAccessProgramForSelection, refreshProviders } from "./providers/registry";
import { isDaybreakModelId } from "@exocortex/shared/daybreak";

// ── Transcript marker helpers ──────────────────────────────────────

/**
 * Interleave status markers into a message array at the correct positions.
 * Each marker's `afterIndex` indicates how many messages should precede it.
 *
 * Example: marker at afterIndex=6 goes between messages[5] and messages[6].
 *
 * Markers must be sorted by afterIndex (ascending). This holds naturally
 * since they're appended chronologically and completed-round counts are
 * monotonically non-decreasing.
 */
interface TranscriptMarker {
  afterIndex: number;
  message: StoredMessage;
}

function formatRetryNotice(
  attempt: number,
  maxAttempts: number,
  errorMessage: string,
  delaySec: number,
  metadata?: StreamRetryMetadata,
): string {
  if (metadata?.kind === "usage_limit_reset") {
    const reset = metadata.resetAt != null ? ` at ${new Date(metadata.resetAt).toLocaleString()}` : "";
    return `${errorMessage} — retrying${reset}…`;
  }
  if (delaySec <= 0) {
    return `⟳ ${errorMessage} — retrying (${attempt}/${maxAttempts})…`;
  }
  return `⟳ ${errorMessage} — retrying in ${delaySec}s (${attempt}/${maxAttempts})…`;
}

function interleaveTranscriptMarkers(
  messages: StoredMessage[],
  markers: TranscriptMarker[],
): StoredMessage[] {
  if (markers.length === 0) return messages;
  const result: StoredMessage[] = [];
  let mi = 0;
  for (let i = 0; i < messages.length; i++) {
    while (mi < markers.length && markers[mi].afterIndex <= i) {
      result.push(markers[mi].message);
      mi++;
    }
    result.push(messages[i]);
  }
  // Trailing markers (after all messages)
  while (mi < markers.length) {
    result.push(markers[mi].message);
    mi++;
  }
  return result;
}

const STREAMING_SNAPSHOT_INTERVAL_MS = 5_000;
/**
 * Back-to-back steer preemptions that deliver nothing (e.g. a drain racing a
 * queue edit) before a turn stops preempting, so a stuck entry cannot spin it.
 */
const MAX_PREEMPTIONS_WITHOUT_DELIVERY = 3;
let usageLimitRetryFloorForTest: number | null = null;

/** Shorten the gap between usage-limit retries; null restores the default. */
export function setUsageLimitRetryFloorForTest(ms: number | null): void {
  usageLimitRetryFloorForTest = ms;
}

// ── Types ──────────────────────────────────────────────────────────

export interface OrchestrationCallbacks {
  /** Only the original restart admission may retry a transient loader refusal. */
  interruptedLoad?: { current(): boolean; defer(): void; queuedReplay?: boolean };
  /** Called with response headers (for usage/rate-limit parsing). */
  onHeaders(headers: Headers): void;
  /** Called after the message completes (for usage refresh). */
  onComplete(): void;
  /** Native current-daemon operations exposed to the model-facing exo tool. */
  exocortex?: ExocortexToolRuntime;
  /** Deliver completion of a detached tool process to its owning conversation. */
  onBackgroundTaskComplete?: ToolExecutionContext["onBackgroundTaskComplete"];
  /** Test seam for provider streaming across compaction and assistant requests. */
  streamMessageFn?: typeof streamMessage;
  /** Test seam for the daemon's shared connectivity monitor. */
  connectivity?: ConnectivityMonitor;
  /** Test seam for capacity; production uses the local or proxied Claude pool. */
  usageAvailability?: () => UsageAvailability;
  /** Test seam for the /proxy link a proxied provider waits for, and how long it waits. */
  proxyLinkWait?: ProxyLinkWaitDeps & Pick<ProxyLinkWaitOptions, "delaysMs" | "budgetMs">;
}

// ── Message history/replay helpers ─────────────────────────────────

/** Convert structurally complete API messages into canonical stored rows. */
function toStoredMessages(messages: import("./messages").ApiMessage[]): StoredMessage[] {
  return messages.map((m) => ({
    role: m.role,
    content: m.content,
    metadata: m.metadata ?? null,
    providerData: m.providerData,
    contextTokens: m.contextTokens ?? null,
    ...(m.contextCheckpoint ? { contextCheckpoint: m.contextCheckpoint } : {}),
  }));
}

function hasReplayableHistory(messages: StoredMessage[]): boolean {
  return (archiveWindow(messages)?.prefixHistoryCount ?? 0) > 0 || messages.some(isHistoryMessage);
}

/**
 * Whether a partially streamed thinking block is safe to persist on abort/error.
 *
 * Empty thinking blocks are junk on replay; non-empty reasoning summaries are
 * worth preserving even when the provider does not attach transport metadata.
 */
function isPersistableThinkingBlock(block: Extract<ApiContentBlock, { type: "thinking" }>): boolean {
  return Boolean(block.thinking && (block.signature || block.thinking.trim().length > 0));
}

// ── Orchestrate assistant turns ────────────────────────────────────

export interface AssistantTurnOutcome {
  ok: boolean;
  blocks: Block[];
  tokens: number;
  durationMs: number;
  endedAt: number;
  error?: string;
  aborted?: boolean;
  watchdog?: boolean;
  /** The abort intentionally handed this stream to restart recovery. */
  daemonRestart?: boolean;
  /** Shutdown refused admission before the turn could install a job. */
  shutdownRefused?: boolean;
  /** This attempt failed before accepting input. A queue or wake can retry it. */
  retryableAdmission?: true;
  /** Failed before consumption. Only "unchecked" allows a changed prompt
   * to be considered afresh. Stop or already checking its contents is final. */
  queueRefused?: "unchecked" | "final";
  /** A correction to a refused report must get its own admission attempt. */
  rejectedNoticeChanged?: () => boolean;
  /** A queued turn was withdrawn before it could accept its input. */
  queueWithdrawn?: boolean;
  /** The turn ended at a deferred Chrono sleep and will continue by replay later. */
  suspended?: boolean;
  /** No route it may use could run it, and it may not wait (an app's `route.whenLimited: "error"`). */
  limited?: { resetAt: number | null };
  /**
   * The turn's own finalizer already settled subagent notifications for it (or
   * left them for a replay or a sleep). Its starter's promise resolves only
   * after the queued turns it drained, so completing with this outcome again
   * would settle a successor's record with this turn's reply.
   */
  notificationsSettled?: boolean;
}

interface AssistantTurnOptions {
  userMessage?: {
    text: string;
    images?: ImageAttachment[];
  };
  /** Stable daemon-authored context that starts an ordinary continuation. */
  goalContinuationPrompt?: string;
  /** Exact objective selected before asynchronous preflight. */
  goalAtAdmission?: import("./messages").ConversationGoal;
  /**
   * Explicitly install a delegation budget for this turn. Omission inherits the
   * conversation's persisted budget for automatic replay/goal continuations.
   */
  subagentMaxDepth?: number | null;
  /** Durable detached-child notification accepted by this user turn. */
  subagentNotificationId?: string;
  directSendId?: string;
  /** A direct message waking a suspended child already marked this question. */
  resumedQuestion?: SubagentQuestion;
  /** Durable daemon queue identity accepted by this user turn. */
  queueEntryId?: string;
  /** His message replies to this chat id (SendMessageCommand.replyTo); a queue entry's own replyTo wins. */
  replyTo?: string;
  /** Provenance for a daemon/model-authored prompt represented as a user turn. */
  automation?: UserMessageAutomation;
  /** Its sender waits on this turn's reply itself (a foreground `exo send`): no report to a parent. */
  replyAwaited?: boolean;
  /** Replays a turn a daemon restart or a short sleep interrupted: its run's work timer continues. */
  resumesInterruptedRun?: boolean;
  /** A restart resumes the logical turn, even though this job gets a new clock. */
  replayTurnId?: string;
  /** With resumesInterruptedRun: the gap was work (a suspended Chrono wait), so the timer counts it. */
  resumedRunChargesGap?: boolean;
  /** The suspended Chrono sleep/wait this replay resumes: the turn's end retires its record. */
  resumesChronoSleep?: DeferredChronoSleep;
  /** The immediate replay or compaction targets the reviewed conversation. */
  expectedLastUser?: UnwindConversationCommand["expectedLastUser"];
  /** Force one context compaction without requesting an assistant response. */
  manualCompaction?: boolean;
  /** This turn is the daemon-owned successor in an already-active stream chain. */
  streamChainHandoff?: boolean;
  /**
   * The turn starts from the owner's queued message: his other messages still
   * waiting for this turn join its first request, so one turn answers
   * them together, in order (docs/owner-chat.md; after Ctrl+Q, A3/F7).
   */
  takesWaitingMessages?: boolean;
  /** Called once the turn's user message is in the transcript (direct-send.ts). */
  onUserMessageCommitted?: () => void;
}

export type SubagentTurnPolicy = Pick<AssistantTurnOptions, "expectedLastUser" | "subagentMaxDepth" | "subagentNotificationId" | "directSendId" | "queueEntryId" | "replyTo" | "automation" | "replyAwaited" | "replayTurnId" | "resumesInterruptedRun" | "resumedRunChargesGap" | "resumesChronoSleep" | "onUserMessageCommitted">;

export async function orchestrateSendMessage(
  server: DaemonServer,
  client: ConnectedClient | null,
  reqId: string | undefined,
  convId: string,
  text: string,
  startedAt: number,
  ext: OrchestrationCallbacks,
  images?: ImageAttachment[],
  policy: SubagentTurnPolicy & Pick<AssistantTurnOptions, "resumedQuestion"> = {},
): Promise<AssistantTurnOutcome> {
  return await orchestrateAssistantTurn(server, client, reqId, convId, startedAt, ext, {
    ...policy,
    userMessage: { text, images },
  });
}

export async function orchestrateReplayConversation(
  server: DaemonServer,
  client: ConnectedClient | null,
  reqId: string | undefined,
  convId: string,
  startedAt: number,
  ext: OrchestrationCallbacks,
  policy: SubagentTurnPolicy = {},
): Promise<AssistantTurnOutcome> {
  return await orchestrateAssistantTurn(server, client, reqId, convId, startedAt, ext, policy);
}

export async function orchestrateCompactConversation(
  server: DaemonServer,
  client: ConnectedClient | null,
  reqId: string | undefined,
  convId: string,
  startedAt: number,
  ext: OrchestrationCallbacks,
  policy: SubagentTurnPolicy = {},
): Promise<AssistantTurnOutcome> {
  return await orchestrateAssistantTurn(server, client, reqId, convId, startedAt, ext, {
    ...policy,
    manualCompaction: true,
  });
}

export async function orchestrateGoalCycle(
  server: DaemonServer,
  convId: string,
  ext: OrchestrationCallbacks,
  policy: SubagentTurnPolicy = {},
): Promise<AssistantTurnOutcome> {
  const conv = convStore.getIndexedSummary(convId);
  if (!conv?.goal || conv.goal.status !== "active") {
    return {
      ok: false,
      blocks: [],
      tokens: 0,
      durationMs: 0,
      endedAt: Date.now(),
      error: "No active goal to continue.",
    };
  }
  if (convStore.isStreaming(convId)) {
    return {
      ok: false,
      blocks: [],
      tokens: 0,
      durationMs: 0,
      endedAt: Date.now(),
      error: "Already streaming",
    };
  }
  convStore.beginStreamHandoff(convId);
  broadcastConversationUpdated(server, convId);
  const handoffToken = convStore.getStreamHandoffToken(convId);
  try {
    return await orchestrateGoalContinuation(server, convId, ext, policy);
  } catch (err) {
    // E.g. the off-thread conversation load failed. Never leave the marker.
    if (convStore.getStreamHandoffToken(convId) === handoffToken && !convStore.getActiveJob(convId)) {
      convStore.clearStreamHandoff(convId);
      broadcastConversationUpdated(server, convId);
    }
    throw err;
  }
}

/** Admit an ordinary assistant turn; there is no separate model/controller. */
async function orchestrateGoalContinuation(
  server: DaemonServer,
  convId: string,
  ext: OrchestrationCallbacks,
  policy: SubagentTurnPolicy = {},
): Promise<AssistantTurnOutcome> {
  const startedAt = Date.now();
  const handoffToken = convStore.getStreamHandoffToken(convId);
  const buildOutcome = (ok: boolean, error?: string, aborted = false): AssistantTurnOutcome => ({
    ok,
    blocks: [],
    tokens: 0,
    durationMs: Date.now() - startedAt,
    endedAt: Date.now(),
    ...(error ? { error } : {}),
    ...(aborted ? { aborted: true } : {}),
  });
  const settleFailedHandoff = () => {
    if (!handoffToken || convStore.getStreamHandoffToken(convId) !== handoffToken) return;
    convStore.clearStreamHandoff(convId);
    broadcastConversationUpdated(server, convId);
  };
  const initial = convStore.getCached(convId) ?? await convStore.getAsync(convId);
  if (handoffToken && convStore.getStreamHandoffToken(convId) !== handoffToken) {
    if (!convStore.isStreaming(convId) && convStore.getQueuedMessages(convId, { forDispatch: true }).length > 0
        && !getDaemonShutdownMode()) {
      convStore.beginStreamHandoff(convId);
      return orchestrateGoalContinuation(server, convId, ext, policy);
    }
    return buildOutcome(false, "Turn handoff cancelled.");
  }
  if (getDaemonShutdownMode()) {
    settleFailedHandoff();
    return buildOutcome(false, "Daemon is shutting down; continuation deferred.");
  }
  const first = convStore.getQueuedMessages(convId, { forDispatch: true })[0];
  if (!first && listDeferredChronoSleeps(convId).length > 0) {
    settleFailedHandoff();
    return buildOutcome(true);
  }
  if (!first && initial?.goal?.status !== "active") {
    settleFailedHandoff();
    return buildOutcome(false, "No active goal to continue.");
  }
  if (!first && initial && getModelInfo(initial.provider, initial.model)?.supportsTools === false) {
    const result = updateGoalStatus(convId, "blocked", "Goal cannot continue without its status tool.", "Select a tool-capable model, then resume.");
    server.sendToSubscribers(convId, { type: "goal_updated", convId, goal: result.goal, message: result.message });
    settleFailedHandoff();
    return buildOutcome(false, result.message);
  }
  if (!first && initial?.goal && goalRemainingMs(initial.goal) === 0) {
    const result = updateGoalStatus(convId, "blocked", "Goal time limit reached.", goalTimeLimitReason(initial.goal));
    server.sendToSubscribers(convId, { type: "goal_updated", convId, ...result });
    settleFailedHandoff();
    return buildOutcome(true);
  }
  const admittedGoal = initial?.goal;
  const outcome = await orchestrateAssistantTurn(server, null, undefined, convId, startedAt, ext, {
    ...policy,
    ...(first ? {
      userMessage: { text: first.text, images: first.images },
      ...(first.subagentMaxDepth !== undefined ? { subagentMaxDepth: first.subagentMaxDepth } : {}),
      subagentNotificationId: first.subagentNotificationId,
      queueEntryId: first.id,
      automation: first.automation,
    } : { goalContinuationPrompt: formatGoalContinuation(initial!.goal!), goalAtAdmission: initial!.goal! }),
    streamChainHandoff: true,
  });
  if (!outcome.ok && !convStore.getActiveJob(convId)) {
    // A replacement during async preflight keeps the handoff but needs a fresh
    // prompt. Never block the new goal because its predecessor was cancelled.
    if (initial?.goal?.status === "active" && initial.goal !== admittedGoal
        && convStore.getStreamHandoffToken(convId) === handoffToken
        && !getDaemonShutdownMode() && !convStore.isHistoryUnwindPending(convId)) {
      return orchestrateGoalContinuation(server, convId, ext, policy);
    }
    // A user may queue input, then stop/clear/complete the goal during preflight.
    // No assistant finalizer exists yet in that case. Drain the durable input,
    // but never take ownership away from a newer handoff or a history mutation.
    if (!getDaemonShutdownMode() && !convStore.isHistoryUnwindPending(convId)
        && (!convStore.isStreamHandoffActive(convId) || (!first && convStore.getStreamHandoffToken(convId) === handoffToken))
        && convStore.getQueuedMessages(convId, { forDispatch: true }).length > 0) {
      if (!convStore.isStreamHandoffActive(convId)) convStore.beginStreamHandoff(convId);
      return orchestrateGoalContinuation(server, convId, ext, policy);
    }
    if (initial?.goal?.status === "active" && !outcome.daemonRestart && !getDaemonShutdownMode()
        && convStore.getStreamHandoffToken(convId) === handoffToken) {
      const result = updateGoalStatus(convId, "blocked", "Goal could not continue.", outcome.error);
      server.sendToSubscribers(convId, { type: "goal_updated", convId, goal: result.goal, message: result.message });
    }
    settleFailedHandoff();
  }
  return outcome;
}

async function orchestrateAssistantTurn(
  server: DaemonServer,
  client: ConnectedClient | null,
  reqId: string | undefined,
  convId: string,
  startedAt: number,
  ext: OrchestrationCallbacks,
  options: AssistantTurnOptions = {},
): Promise<AssistantTurnOutcome> {
  // Reserve ordinary starts before the first async preflight. Previously two
  // daemon producers (notably an early peer send and a Chrono sleep replay)
  // could both observe idle, then one would persist/respond while the other
  // falsely completed its detached notification with "Already streaming".
  // Daemon-owned queue/goal successors already carry their existing handoff.
  const ac = new RetryableStreamAbortController();
  const recovery = ext.interruptedLoad;
  if (recovery) ext = { ...ext, interruptedLoad: undefined };
  const run = async (options: AssistantTurnOptions) => {
    try { return await orchestrateAdmittedAssistantTurn(server, client, reqId, convId, startedAt, ext, options, ac, recovery); }
    catch (error) {
      // It threw before the part of the turn that ends its job whatever happens.
      if (convStore.getActiveJob(convId) === ac) {
        convStore.clearActiveJob(convId, ac);
        broadcastConversationUpdated(server, convId);
      }
      throw error;
    }
  };
  if (options.streamChainHandoff === true) {
    // A successor bypasses the idle pump. Hold a refused edit here too,
    // before releasing the handoff can let the pump send the same row.
    const id = options.subagentNotificationId && options.queueEntryId;
    const changed = id ? convStore.watchRejectedNotice(id) : undefined;
    const outcome = await run(options);
    if (id && outcome.queueRefused && !outcome.queueWithdrawn
        && !(outcome.queueRefused === "unchecked" ? changed : outcome.rejectedNoticeChanged)?.()) {
      getSubagentNotificationRuntime(server)?.noticeRefused?.(id, outcome);
    }
    return outcome;
  }
  const admissionToken = convStore.tryBeginStreamHandoff(convId, startedAt, options.replayTurnId);
  if (!admissionToken) {
    const message = "Already streaming";
    if (client) server.sendTo(client, { type: "error", reqId, convId, message });
    return {
      ok: false,
      blocks: [],
      tokens: 0,
      durationMs: Date.now() - startedAt,
      endedAt: Date.now(),
      error: message,
    };
  }
  try {
    const admitted = { ...options, streamChainHandoff: true };
    if (!recovery) return await run(admitted);
    // Keep the same reservation across a burst of cold loads. The first
    // active job consumes it. A successor must never inherit this retry.
    const deadline = Date.now() + 5_000;
    const delays = [25, 100, 500, 2_000];
    let outcome = await run(admitted);
    while (outcome.retryableAdmission) {
      const delay = delays.shift();
      const haveTime = delay !== undefined && Date.now() + delay <= deadline;
      if (haveTime && !getDaemonShutdownMode()
          && convStore.getStreamHandoffToken(convId) === admissionToken && recovery.current()) {
        await Bun.sleep(delay);
      }
      if (convStore.getStreamHandoffToken(convId) !== admissionToken || !recovery.current()) {
        return { ...outcome, retryableAdmission: undefined, aborted: true, error: "Turn handoff cancelled." };
      }
      if (getDaemonShutdownMode()) return { ...outcome, shutdownRefused: true };
      if (!haveTime || Date.now() >= deadline) {
        recovery.defer();
        return outcome;
      }
      outcome = await run(admitted);
    }
    return outcome;
  } finally {
    // setActiveJob consumes this exact marker. Clear only a reservation that
    // survived failed/cancelled preflight; never erase a newer successor.
    if (convStore.getStreamHandoffToken(convId) === admissionToken) {
      convStore.clearStreamHandoff(convId);
      broadcastConversationUpdated(server, convId);
    }
  }
}

/** null means no older match, undefined means we could not check. */
async function findOlderChatTarget(conv: Conversation, id: string | undefined): Promise<ChatTarget | null | undefined> {
  if (!id || !isRecentPart(conv.messages) || findChatTarget(conv.messages, id)) return null;
  try {
    const message = await convStore.askOffThread("findChatMessage", conv.id, id);
    return message ? findChatTarget([message], id) : null;
  } catch (error) {
    log("warn", `orchestrator: could not look up chat message ${id} of ${conv.id}: ${error instanceof Error ? error.message : error}`);
    return undefined;
  }
}

/** Why a turn needs the messages before those in memory of a chat that begins at a recent prompt; null when it does not. */
function whyOlderMessages(conv: Conversation, manualCompaction: boolean, workingDirectory: () => string): string | null {
  if (!isRecentPart(conv.messages)) return null;
  if (conv.provider !== "anthropic") return `switched to ${conv.provider}`;
  if (manualCompaction) return "compaction";
  // A native OpenAI checkpoint will fail Claude's replay check below by
  // design. Its plaintext replacement needs the entire tail after it.
  if (conv.activeContext && needsPortableCheckpoint(conv.activeContext, conv.provider, conv.model)) return "checkpoint conversion";
  try {
    return planClaudePrompt(buildConversationApiContext(conv, undefined, "left out").messages, workingDirectory()).resume ? null : "no session to resume";
  } catch { return null; /* The turn meets the same error where it can show it. */ }
}

async function orchestrateAdmittedAssistantTurn(
  server: DaemonServer,
  client: ConnectedClient | null,
  reqId: string | undefined,
  convId: string,
  startedAt: number,
  ext: OrchestrationCallbacks,
  options: AssistantTurnOptions,
  ac: RetryableStreamAbortController,
  restart?: OrchestrationCallbacks["interruptedLoad"],
): Promise<AssistantTurnOutcome> {
  using position = options.queueEntryId ? convStore.holdQueuedPosition(options.queueEntryId) : null;
  const acceptedHandoffToken = options.streamChainHandoff === true ? convStore.getStreamHandoffToken(convId) : undefined;
  const handoffLost = () => !acceptedHandoffToken || convStore.getStreamHandoffToken(convId) !== acceptedHandoffToken
    || restart?.current() === false;
  let queuePreflight: AssistantTurnOutcome["queueRefused"] = options.queueEntryId ? "unchecked" : undefined;
  const buildErrorOutcome = (message: string): AssistantTurnOutcome => ({
    ok: false,
    blocks: [],
    tokens: 0,
    durationMs: Date.now() - startedAt,
    endedAt: Date.now(),
    error: message,
    ...(queuePreflight ? { queueRefused: handoffLost() ? "final" : queuePreflight } : {}),
    ...(options.queueEntryId && options.subagentNotificationId && !handoffLost()
      ? { rejectedNoticeChanged: convStore.watchRejectedNotice(options.queueEntryId) } : {}),
  });

  const refuse = (message: string): AssistantTurnOutcome => {
    if (client) server.sendTo(client, { type: "error", reqId, convId, message });
    return buildErrorOutcome(message);
  };
  const couldNotLoad = (error: unknown, phase: "load" | "prepare" = "load"): AssistantTurnOutcome => {
    const reason = error instanceof Error ? error.message : String(error);
    const message = `Could not ${phase} verified conversation: ${reason}`;
    if (phase === "prepare" && !options.queueEntryId) return reportSendError(message);
    // A saturated or replaced worker, or a stale read, says nothing about
    // the prompt's validity. Keep actual verification failures terminal.
    if (reason === "Conversation loader queue is full" || reason === "Conversation loader timed out"
        || reason === "Conversation loader exited" || reason === "Conversation loader stopped"
        || reason.startsWith("Conversation loader failed: ")
        || reason === "Transcript changed during off-thread hashing"
        || reason === `Conversation ${convId} kept changing during asynchronous loading`) {
      if (handoffLost()) return refuse("Turn handoff cancelled.");
      return { ...refuse(message), retryableAdmission: true };
    }
    return phase === "load" ? refuse(message) : reportSendError(message);
  };
  const { manualCompaction = false } = options;
  // Only a switch waiting at admission belongs to this turn. Commands that
  // arrive during workspace preparation already see us as streaming and
  // queue their switch for the following turn. An interrupted turn resumes
  // on the model it started with.
  const pendingAtAdmission = !options.resumesInterruptedRun && convStore.getPendingModel(convId);
  let conv;
  let readyWorkspace: string | null = null;
  try {
    conv = await convStore.getAsync(convId);
    if (handoffLost()) return refuse("Turn handoff cancelled.");
    if (!conv) return refuse(`Conversation ${convId} not found`);
    if (pendingAtAdmission && convStore.getPendingModel(convId) === pendingAtAdmission) {
      convStore.applyPendingModel(convId, true);
    }
    [readyWorkspace] = await Promise.all([readyConversationWorkspace(convId), prepareArchiveHashes(conv.messages)]);
  } catch (error) { return couldNotLoad(error); }
  if (handoffLost()) return refuse("Turn handoff cancelled.");
  // A long Claude chat may be in memory from a recent prompt on (load-start.ts), which is enough only for a turn that resumes its session.
  const older = whyOlderMessages(conv, manualCompaction, () => appTurnWorkingDirectory(convId) ?? readyWorkspace ?? conversationWorkspaceDir(convId));
  if (older) {
    try {
      conv = await convStore.getWholeAsync(conv, older, acceptedHandoffToken);
      await prepareArchiveHashes(conv.messages);
    } catch (error) { return couldNotLoad(error); }
    if (handoffLost()) return refuse("Turn handoff cancelled.");
  }
  // Admission owns the handoff, and even an archived prefix now has the
  // hashes needed to check the client's last prompt. Do this before adding
  // a replay prompt, changing the task depth or calling the provider.
  if (options.expectedLastUser && !convStore.reviewedPromptMatches(conv, options.expectedLastUser)) {
    return refuse(convStore.STALE_REVIEWED_PROMPT);
  }
  const liveConv = conv;

  if (Object.prototype.hasOwnProperty.call(options, "subagentMaxDepth")) {
    const requestedDepth = options.subagentMaxDepth;
    conv.subagentMaxDepth = typeof requestedDepth === "number"
      && Number.isInteger(requestedDepth)
      && requestedDepth >= 0
      && requestedDepth <= MAX_EXO_SUBAGENT_DEPTH
      ? requestedDepth
      : null;
  }
  // A subagent's budget follows its stored depth, whoever started this turn.
  if (isScopedSubagent(conv)) conv.subagentMaxDepth = remainingSubagentDepth(conv);
  const subagentMaxDepth = conv.subagentMaxDepth ?? null;

  const {
    userMessage: requestedUserMessage,
    goalContinuationPrompt,
  } = options;
  // Goal continuations are daemon-authored notification turns, just like
  // background-task and subagent completion notifications. Persist and
  // broadcast them through the ordinary user-message path so the TUI shows
  // the prompt instead of keeping it as provider-only synthetic context.
  const goalContinuation = typeof goalContinuationPrompt === "string";
  const userMessage = goalContinuation && conv.goal?.status === "active"
    ? { text: goalContinuationPrompt }
    : requestedUserMessage;
  const automation: UserMessageAutomation | undefined = goalContinuation
    ? { kind: "goal_continuation" }
    : options.automation;
  // A fresh notification is a distinct turn, even for a terminal provider
  // error. Keep accepting the reports into history without asking the same
  // session again. The transcript also carries this across daemon restarts.
  const lastOutcome = conv.provider === "openai" && isQueuedObligation(automation)
    ? conv.messages.findLast(m => m.role === "assistant" || m.role === "system"
      || (isRealUserMessage(m) && !m.metadata?.automation))
    : undefined;
  const blockedByKey = lastOutcome?.role === "system" && lastOutcome.metadata?.model === conv.model
    && typeof lastOutcome.content === "string" && lastOutcome.content.startsWith("✗ ")
    && needsHardwareKey(lastOutcome.content) ? lastOutcome.content : null;
  const replaying = !userMessage;
  let interruptedSleep: DeferredChronoSleep | null = null;

  // ── Preflight/error helpers ───────────────────────────────────────

  const reportSendError = (message: string): AssistantTurnOutcome => {
    log("error", `orchestrator: send failed for ${convId}: ${message}`);
    if (client) {
      server.sendTo(client, { type: "error", reqId, convId, message });
      return buildErrorOutcome(message);
    }

    const text = `✗ ${message}`;
    const updatedAt = Date.now();
    if (!convStore.appendMessages(
      convId,
      [{ role: "system", content: text, metadata: null }],
      { updatedAt },
    )) return buildErrorOutcome(text);
    broadcastConversationUpdated(server, convId);
    server.sendToSubscribers(convId, { type: "system_message", convId, text, color: "error" });
    return buildErrorOutcome(text);
  };

  let cyberAccessProgram: ReturnType<typeof cyberAccessProgramForSelection>;
  try {
    // Restart recovery and automation use the same account-scoped validation.
    if (isDaybreakModelId(conv.model)) await refreshProviders();
    cyberAccessProgram = cyberAccessProgramForSelection(conv.provider, conv.model);
  } catch (error) {
    return reportSendError(error instanceof Error ? error.message : String(error));
  }

  let workingDirectory: string;
  try {
    // Existing conversations are migrated lazily; startup remains summary-only
    // and does not create one directory per archived conversation.
    workingDirectory = appTurnWorkingDirectory(convId) ?? readyWorkspace ?? job("open workspace", () => ensureConversationWorkspace(convId));
  } catch (err) {
    const message = `Could not prepare conversation workspace: ${err instanceof Error ? err.message : String(err)}`;
    if (client) server.sendTo(client, { type: "error", reqId, convId, message });
    return buildErrorOutcome(message);
  }

  const shutdownRefusal = (): AssistantTurnOutcome | null => {
    const mode = getDaemonShutdownMode();
    if (!mode) return null;
    const message = `Daemon is shutting down (${mode}); refusing to start another turn.`;
    if (client) server.sendTo(client, { type: "error", reqId, convId, message, reason: "daemon_shutting_down" });
    return { ...buildErrorOutcome(message), shutdownRefused: true };
  };
  const shuttingDown = shutdownRefusal();
  if (shuttingDown) return shuttingDown;

  if (!ext.streamMessageFn && !hasConfiguredCredentials(conv.provider)) {
    const message = `Not authenticated for provider ${conv.provider}. Run: bun run src/main.ts login ${conv.provider}`;
    if (client) server.sendTo(client, {
      type: "error",
      reqId,
      convId,
      message,
    });
    return buildErrorOutcome(message);
  }
  const acceptingStreamChainHandoff = acceptedHandoffToken !== undefined;
  if (convStore.isStreaming(convId) && !acceptingStreamChainHandoff) {
    const message = "Already streaming";
    if (client) server.sendTo(client, { type: "error", reqId, convId, message });
    return buildErrorOutcome(message);
  }
  if (convStore.isHistoryUnwindPending(convId) || convStore.isHistoryPreparationPending(convId)) {
    const message = "Conversation unwind in progress";
    if (client) server.sendTo(client, { type: "error", reqId, convId, message });
    return buildErrorOutcome(message);
  }
  const rejectUnsupportedImages = (images?: ImageAttachment[]) => images?.length && !supportsImageInputs(conv.provider, conv.model)
    ? reportSendError(`Image inputs are not supported by ${conv.provider}/${conv.model}. Remove the attachment or switch to a vision-capable model.`)
    : null;
  // The queue snapshot used to select this turn can already be out of date.
  const imageError = !options.queueEntryId && rejectUnsupportedImages(userMessage?.images);
  if (imageError) return imageError;

  if (goalContinuation && conv.goal?.status !== "active") {
    return buildErrorOutcome("No active goal to continue.");
  }
  // Preserve the asynchronous admission boundary: queued input/Stop can win.
  await Promise.resolve();
  // A strict pullback may still be saving. Commands have no prompt save
  // below to wait for it, so settle their queue changes here.
  if (replaying && options.queueEntryId) {
    let edit;
    while ((edit = convStore.queuedMessageEdit(options.queueEntryId))) await edit.catch(() => {});
  }
  // The preflight above can yield: Stop, a goal edit, or queued user input wins
  // over a continuation selected before that await.
  if (acceptedHandoffToken && handoffLost()) {
    return buildErrorOutcome("Turn handoff cancelled.");
  }
  // Queued /replay and /compact have no prompt to commit. Like ordinary
  // messages, they can be withdrawn while the conversation is loading.
  if (replaying && options.queueEntryId && !convStore.getQueuedMessageById(options.queueEntryId)) {
    return { ...buildErrorOutcome("Queued command was withdrawn before its turn started."), queueWithdrawn: true };
  }
  const olderTargets = new Map<string, ChatTarget | null>();
  // An adopted Claude session matches its receipts and can finish from
  // buffered frames synchronously. Waiting until pending() to start an
  // archive read would leave an already answered prompt queued to run again.
  if (restart?.queuedReplay && isRecentPart(conv.messages) && qualifiesForOwnerChat(convId, conv)) {
    for (const entry of convStore.getQueuedMessages(convId, { forDelivery: true })) {
      const id = entry.replyTo;
      if (!id || entry.automation || convStore.waitsForTurnEnd(entry) || olderTargets.has(id)) continue;
      const target = await findOlderChatTarget(conv, id);
      if (handoffLost()) return refuse("Turn handoff cancelled.");
      if (target === undefined) return { ...refuse("Could not load a quoted message for replay."), retryableAdmission: true };
      olderTargets.set(id, target);
    }
  }
  const shutdownAfterPreflight = replaying && shutdownRefusal();
  if (shutdownAfterPreflight) return shutdownAfterPreflight;
  if (replaying && !goalContinuation && !hasReplayableHistory(conv.messages)) {
    return reportSendError("No conversation history to replay.");
  }
  if (goalContinuation) {
    if (conv.goal?.status !== "active" || conv.goal !== options.goalAtAdmission
        || !convStore.isStreamHandoffActive(convId) || getDaemonShutdownMode()) {
      return buildErrorOutcome("Goal continuation cancelled.");
    }
    if (convStore.getQueuedMessages(convId, { forDispatch: true }).length > 0) {
      return orchestrateGoalContinuation(server, convId, ext);
    }
  }
  const goalAtTurnStart = conv.goal ?? null;
  const hadGoalAtStart = !!goalAtTurnStart;
  // The turn's identity for awaiting clients (turn_result.turnId): its prompt,
  // or for a replay the latest prompt it replays.
  let turnPromptStartedAt: number | undefined = userMessage ? startedAt : undefined;
  /** What an earlier job of the turn showed, after its prompt: a replay continues it (app turn catch-ups). */
  let turnShownBefore: Block[] = [];
  for (let index = conv.messages.length - 1; !userMessage && index >= 0; index--) {
    const message = conv.messages[index];
    if (!message || !isRealUserMessage(message)) continue;
    turnPromptStartedAt = message.metadata?.startedAt ?? undefined;
    if (!manualCompaction && isAppConversation(convId)) turnShownBefore = convStore.turnBlocksAfter(conv, index);
    break;
  }
  if (goalContinuation && conv.goal?.status === "active") conv.goal.turns += 1;

  // ── Start stream and broadcast initial state ──────────────────────

  let acceptedUserMessage: StoredMessage | null = null;
  /** What the model is told before the new message. */
  let turnNotices: StoredMessage[] = [];
  // Only a direct owner turn needs an answer, even when follow-ups are allowed.
  let ownerInTurn = false;
  let admittedText = userMessage?.text ?? "";
  let admittedImages = userMessage?.images;
  let admittedReplyTo = options.replyTo;
  let admittedQueuedAt: number | undefined;
  if (userMessage) {
    // Resolve a reply before interrupting a sleep or appending notices.
    // A missing target is allowed, a failed read cannot authorize dropping
    // the quote. Queue edits preserve the reply ID.
    const targetId = options.queueEntryId ? convStore.getQueuedMessageById(options.queueEntryId)?.replyTo : admittedReplyTo;
    let olderTarget: ChatTarget | null | undefined = null;
    if (targetId && !automation && isRecentPart(conv.messages) && qualifiesForOwnerChat(convId, conv)) {
      olderTarget = await findOlderChatTarget(conv, targetId);
      if (handoffLost()) return refuse("Turn handoff cancelled.");
      if (olderTarget === undefined) {
        const error = refuse("Message not sent. Could not load the message you are replying to.");
        return options.queueEntryId ? { ...error, retryableAdmission: true } : error;
      }
    }
    // Waking a suspended turn appends a tool result before its next prompt.
    // Settle edits first and reserve this input from that first side effect
    // through preparation. Ordinary prompts stay editable until their save.
    const wakeId = options.queueEntryId && hasPendingDeferredChronoSleep(convId) ? options.queueEntryId : undefined;
    if (wakeId) {
      queuePreflight = "final";
      let edit;
      while ((edit = convStore.queuedMessageEdit(wakeId))) await edit.catch(() => {});
      if (handoffLost()) return refuse("Turn handoff cancelled.");
      const current = convStore.getQueuedMessageById(wakeId);
      if (!current || (current.source === "daemon" && convStore.waitsForTurnEnd(current))) {
        // A handoff was already announced. The withdrawn or retimed input
        // leaves this turn suspended, with no worker to end that handoff.
        convStore.clearStreamHandoff(convId);
        broadcastConversationUpdated(server, convId, "suspended");
        if (!current) return { ...buildErrorOutcome("Queued message was withdrawn before its turn started."), queueWithdrawn: true };
        return { ok: true, suspended: true, blocks: [], tokens: 0, durationMs: Date.now() - startedAt, endedAt: Date.now() };
      }
      const error = rejectUnsupportedImages(current.images);
      if (error) return error;
    }
    const shutdownBeforeWake = shutdownRefusal();
    if (shutdownBeforeWake) return shutdownBeforeWake;
    using wake = wakeId ? convStore.holdQueuedInputs([{ id: wakeId }]) : null;
    try {
      interruptedSleep = interruptDeferredChronoSleep(convId, startedAt);
    } catch (error) {
      return reportSendError(`Could not resume the pending Chrono sleep: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      const handoffCancelled = () => {
        // Preparation and queue edits can outlast the shutdown snapshot.
        // Leave an interrupted sleep's durable resume record for its retry.
        if (!handoffLost()) return shutdownRefusal();
        // Stop won after this turn ended a sleep: close the sleep the way Stop
        // does, rather than leaving chrono to replay it 30 s later.
        if (interruptedSleep) completeDeferredChronoSleepResume(interruptedSleep);
        const message = "Turn handoff cancelled.";
        if (client) server.sendTo(client, { type: "error", reqId, convId, message });
        return buildErrorOutcome(message);
      };
      await prepareArchiveHashes(conv.messages);
      const cancelled = handoffCancelled();
      if (cancelled) return cancelled;
      // Tell the model about state that changed since it was last told (the
      // client machine, the goal, the agents in its folder). They
      // precede the message's checkpoint, so unwinding the message keeps what
      // was true when it was sent.
      const conversationById = await loadClientOriginAncestors(conv, id => convStore.getAsync(id));
      const cancelledAfterAncestors = handoffCancelled();
      if (cancelledAfterAncestors) return cancelledAfterAncestors;
      const notices = pendingTurnNotices({ ...conv, conversationById, folderAgents: convStore.currentFolderAgents(convId) });
      if (notices.length > 0) {
        turnNotices = turnNoticeMessages(notices, conv.model, startedAt);
        convStore.appendMessages(convId, turnNotices);
        await prepareArchiveHashes(conv.messages);
        const cancelledAfterNotice = handoffCancelled();
        if (cancelledAfterNotice) return cancelledAfterNotice;
      }
      // An edit can race the archive reads. Admit only the version the
      // writer accepted, including the original when the edit was refused.
      if (options.queueEntryId) {
        let edit;
        while ((edit = convStore.queuedMessageEdit(options.queueEntryId))) await edit.catch(() => {});
      }
      const cancelledAfterTarget = handoffCancelled();
      if (cancelledAfterTarget) return cancelledAfterTarget;
      // Admission yielded since this queue entry was selected: the user may
      // have withdrawn or edited it meanwhile. Commit what the queue holds now.
      if (options.queueEntryId) {
        queuePreflight = "final";
        const current = convStore.getQueuedMessageById(options.queueEntryId);
        if (!current) return { ...buildErrorOutcome("Queued message was withdrawn before its turn started."), queueWithdrawn: true };
        admittedQueuedAt = current.createdAt;
        if (!current.command) {
          admittedText = current.text;
          admittedImages = current.images;
          admittedReplyTo = current.replyTo;
          const error = rejectUnsupportedImages(admittedImages);
          if (error) return error;
        }
      }
      const contextCheckpoint = createStoredUserContextCheckpoint(conv);
      const prompt = ownerChatPrompt(convId, conv, admittedText, automation, options.queueEntryId, { id: admittedReplyTo, messages: () => conv.messages, older: olderTarget });
      admittedText = prompt.text;
      acceptedUserMessage = createStoredUserMessage(admittedText, conv.model, startedAt, admittedImages, {
        subagentNotificationId: options.subagentNotificationId,
        directSendId: options.directSendId,
        queueEntryId: options.queueEntryId,
        ...(admittedQueuedAt !== undefined ? { queuedAt: admittedQueuedAt } : {}),
        automation,
        contextCheckpoint,
        ...(prompt.messageId ? { messageId: prompt.messageId } : {}),
        ...(prompt.replyTo ? { replyTo: prompt.replyTo } : {}),
      });
      if (options.resumedQuestion && runningSubagentNotificationId(convId) === options.resumedQuestion.id) {
        // A crash can leave the earlier report on disk alongside
        // this new prompt. Recovery must see which question the prompt asks.
        acceptedUserMessage.metadata = { ...acceptedUserMessage.metadata!, subagentPromptQuestion: options.resumedQuestion };
      } else if (!blockedByKey && !options.replyAwaited) stampQueuedSubagentQuestion(convId, acceptedUserMessage, admittedText);
    } catch (error) {
      return couldNotLoad(error, "prepare");
    }
  }

  // Stop pauses the goal before aborting. A resume or replacement can arrive
  // while the provider winds down. Only pause a goal still active at abort.
  let activeGoalAtAbort: typeof goalAtTurnStart = null;
  const startJob = () => {
    ac.signal.addEventListener("abort", () => {
      if (conv.goal?.status === "active") activeGoalAtAbort = conv.goal;
    }, { once: true });
    // A standalone compaction has no unfinished assistant turn to replay after a
    // daemon restart. It is still an active job so abort, queueing, and shutdown
    // can coordinate with it normally.
    convStore.setActiveJob(convId, ac, startedAt, !manualCompaction);
    convStore.initStreamingState(convId);
  };

  conv.updatedAt = Date.now();
  if (acceptedUserMessage) {
    using writing = options.queueEntryId ? convStore.holdQueuedInputs([{ id: options.queueEntryId }]) : null;
    if (!convStore.appendMessages(convId, [acceptedUserMessage], { updatedAt: conv.updatedAt })) {
      throw new Error(`Conversation ${convId} disappeared before its user turn could be committed`);
    }
    // Its turn runs from here on, so that Stop, undo and delete reach it during the wait.
    if (!blockedByKey) startJob();
    try { await convStore.saved(convId); }
    catch (error) {
      convStore.withdrawUnsaved(convId, [acceptedUserMessage]);
      throw new Error(`Could not save the message: ${error instanceof Error ? error.message : String(error)}`);
    }
    options.onUserMessageCommitted?.();
    if (blockedByKey ? !convStore.hasConversation(convId) : convStore.getActiveJob(convId) !== ac) {
      return { ...buildErrorOutcome("The conversation was deleted."), aborted: true };
    }
    // A subagent woken by automated input after its task reported: its reply goes up too.
    if (automation) {
      if (!blockedByKey && !options.replyAwaited && !options.resumedQuestion) {
        getSubagentNotificationRuntime(server)?.relayFollowUp?.(convId, automation, admittedText, startedAt);
      }
    } else {
      ownerInTurn = true;
      convStore.noteOwnerTurnInChain(convId);
      getSubagentNotificationRuntime(server)?.trackOwnerTurn?.(convId, startedAt);
    }
  } else {
    // Replay/manual compaction has no new user message, but its metadata
    // mutation still needs an explicit commit before provider work starts.
    convStore.markDirty(convId);
    convStore.flush(convId);
    if (options.queueEntryId) {
      const queueId = options.queueEntryId;
      try {
        if (!await convStore.consumeQueuedCommand(queueId, handoffLost, () => !!getDaemonShutdownMode())) {
          return { ...buildErrorOutcome("Queued command was withdrawn before its turn started."), queueWithdrawn: true };
        }
      } catch (error) {
        if (!handoffLost()) {
          const detail = error instanceof Error ? error.message : String(error);
          return { ...buildErrorOutcome(`Could not store queued command removal: ${detail}`), retryableAdmission: true };
        }
        server.broadcast({ type: "queue_notice", queueId, convId, level: "error",
          message: "Stopped this command, but could not save its removal. It may run again after a restart." });
      }
      queuePreflight = undefined;
      if (handoffLost()) return { ...buildErrorOutcome("Turn handoff cancelled."), aborted: true };
    }
    // A replay (after a restart, a Chrono sleep, or /replay) continues the turn
    // its latest prompt started: the owner waits on it if they wrote that prompt.
    const resumedPrompt = manualCompaction ? undefined : conv.messages.findLast(isRealUserMessage);
    if (resumedPrompt && !resumedPrompt.metadata?.automation) {
      ownerInTurn = true;
      convStore.noteOwnerTurnInChain(convId);
      getSubagentNotificationRuntime(server)?.trackOwnerTurn?.(convId, resumedPrompt.metadata?.startedAt ?? startedAt);
    }
  }

  if (interruptedSleep) {
    // Rebuild only after both the deferred tool result and incoming user message
    // are canonical. Rebuilding earlier would erase the sender's optimistic user
    // bubble, while a later incremental user_message would duplicate it.
    broadcastConversationHistoryUpdated(server, convId);
    broadcastConversationUpdated(server, convId);
  }

  if (userMessage && !interruptedSleep) {
    announceTurnNotices(server, convId, turnNotices);
    // Notify every subscriber, the sender included. Admission above can yield,
    // and a sender that reopened the conversation meanwhile (or reconnected)
    // holds a snapshot without its optimistic copy. A sender that kept its
    // copy recognizes this echo by startedAt.
    server.sendToSubscribers(convId, {
      type: "user_message",
      convId,
      // Views never show his message's chat id line.
      text: acceptedUserMessage?.metadata?.messageId ? splitOwnerMessageId(admittedText).text : admittedText,
      startedAt,
      images: imagesForEcho(admittedImages),
      ...(options.queueEntryId ? { queueId: options.queueEntryId } : {}),
      ...(acceptedUserMessage?.metadata?.queuedAt !== undefined ? { queuedAt: acceptedUserMessage.metadata.queuedAt } : {}),
      ...(automation ? { automation } : {}),
      ...(options.directSendId ? { directSendId: options.directSendId } : {}),
      ...(acceptedUserMessage?.metadata?.messageId ? { messageId: acceptedUserMessage.metadata.messageId } : {}),
      ...(acceptedUserMessage?.metadata?.replyTo ? { replyTo: acceptedUserMessage.metadata.replyTo } : {}),
    });
  }
  let persistedTurnMessageCount = 0;
  // Direct reference for the rare abort-metadata update. This is not a transcript
  // mirror: completed content remains exclusively in canonical conversation state.
  let lastCanonicalTurnAssistant: StoredMessage | null = null;

  // The user turn was committed above before any potentially long pre-turn
  // compaction. A daemon crash before the first streamed block cannot lose it.
  // The transcript now durably records this queue identity. Removing the queue
  // only after that flush closes the message-loss window on daemon crashes.
  if (options.queueEntryId && acceptedUserMessage) {
    convStore.removeDeliveredMessages([options.queueEntryId]);
    queuePreflight = undefined;
  }
  if (options.subagentNotificationId) acknowledgeSubagentNotification(options.subagentNotificationId);

  if (blockedByKey && acceptedUserMessage) {
    // No stream to finalize. The admission/handoff caller releases its
    // reservation and the queue pump takes the next entry.
    if (client) server.sendTo(client, { type: "error", reqId, convId, message: blockedByKey });
    return buildErrorOutcome(blockedByKey);
  }

  // An explicit /replay takes over a suspended turn. Wait until preflight
  // and command removal succeed before ending its wait. Automatic recovery
  // and Chrono's own replays have their own wake records.
  if (replaying && !manualCompaction && (client || options.queueEntryId)
      && !options.resumesInterruptedRun && !options.resumesChronoSleep && hasPendingDeferredChronoSleep(convId)) {
    try {
      interruptedSleep = interruptDeferredChronoSleep(convId, startedAt, "replay");
    } catch (error) {
      return reportSendError(`Could not resume the pending Chrono sleep: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (interruptedSleep) broadcastConversationHistoryUpdated(server, convId);
  }
  mark("turn admitted");
  if (!acceptedUserMessage) startJob();
  // The work timer counts the run: it starts at 0 when the conversation goes
  // from idle to working, and turns the chain hands off to (queued messages,
  // goal continuations) keep it.
  let workTimerStartedAt = convStore.getStreamingWorkTimerStartedAt(convId)
    ?? (options.resumesInterruptedRun ? interruptedRunWorkTimer(conv.messages, startedAt, options.resumedRunChargesGap) : startedAt);
  // One invocation produces one assistant message. Never seed its rate from
  // earlier messages, even when the independent work timer continues.
  let generationThroughput = createGenerationThroughput(conv.provider, conv.model);
  convStore.setStreamingGenerationThroughput(convId, generationThroughput);
  // Set when a turn of the run went to API credits instead of the subscription; shown in its metadata.
  let billing: MessageBilling | undefined;
  convStore.setStreamingWorkTimerStartedAt(convId, workTimerStartedAt);
  convStore.setStreamingCommittedMessageCount(convId, storedMessageCount(conv.messages));
  if (!manualCompaction) convStore.setStreamingTurn(convId, String(turnPromptStartedAt ?? ""), turnShownBefore);

  // Delete releases the id immediately. A provider or tool can still report a
  // final round after undo started a replacement turn. Check the controller,
  // not signal.aborted: an ordinary Stop still owns its partial output.
  const turnIsCurrent = () => convStore.getActiveJob(convId) === ac && !convStore.isHistoryUnwindPending(convId, ac);

  // ── Instant steering ──────────────────────────────────────────────
  // Queued user steering should reach the model now rather than at the next
  // tool boundary. A steer preempts the provider request (or retry backoff)
  // in flight; the agent loop keeps the partial reply, injects the steer and
  // requests again. Tool output is never discarded: running tools are moved
  // to the background when they can be, and are otherwise awaited.

  /** Tool calls (including a provider's own, e.g. Claude Code's) awaiting results. */
  const openToolCallIds = new Set<string>();
  // Codex and Claude Code manage delivery inside their own agent loops.
  // While subscribed, they own the request and acknowledge what they take.
  const queuedInputSubscriptions = new Set<() => void>();
  // Reports, completions and ordinary queued follow-ups all join at the
  // next tool boundary, including while answering the owner. Their automation
  // metadata (not queue timing) keeps them out of the owner's chat bubbles.
  const inputTiming = (entry: QueuedMessage) =>
    entry.timing === "steer" && conv.provider === "openai" && !entry.automation ? "steer" : "next-turn";
  /** Entries as last offered, to commit one taken before it changed or left the queue. */
  const offeredQueueEntries = new Map<string, QueuedMessage>();
  const ownerChat = qualifiesForOwnerChat(convId, conv);
  const lookingUp = new Map<string, Promise<ChatTarget | null | undefined>>();
  const inputListeners = new Set<() => void>();
  const lookupNeeded = ({ replyTo, automation }: QueuedMessage) => {
    if (!replyTo || automation || !ownerChat || olderTargets.has(replyTo) || !isRecentPart(liveConv.messages)) return;
    if (!findChatTarget(transcriptSoFar(), replyTo)) return replyTo;
  };
  const lookup = (id: string) => {
    const existing = lookingUp.get(id);
    if (existing) return existing;
    const read = findOlderChatTarget(liveConv, id).then(target => {
      lookingUp.delete(id);
      if (target !== undefined) olderTargets.set(id, target);
      return target;
    });
    lookingUp.set(id, read);
    return read;
  };
  // A switch can take effect between upload and delivery. Only text models
  // need the words before accepting a prompt. Share the upload's ASR, or
  // finish an interrupted one after restart. A missing file must not stall FIFO.
  const nativeAudio = supportsNativeAudio(conv.provider, conv.model);
  const voiceReads = new Map<string, Promise<void> | null>();
  const waitingForVoice = (text: string) => {
    if (nativeAudio || !text.includes("[voice:")) return;
    const reads: Promise<void>[] = [];
    for (const id of voiceIds(text)) {
      let read = voiceReads.get(id);
      if (read === undefined) {
        read = savedTranscript(id) ? null : voiceTranscript(id).catch(() => undefined).then(() => {
          voiceReads.set(id, null);
          for (const listener of inputListeners) listener();
        });
        voiceReads.set(id, read);
      }
      if (read) reads.push(read);
    }
    return reads.length ? Promise.all(reads) : undefined;
  };
  const queuedInput: QueuedInputSource = {
    pending() {
      // A later prompt cannot overtake an unresolved reply. Wake the
      // provider on a definite answer, never spin on a read failure.
      const pending: QueuedInput[] = [];
      for (const entry of convStore.getQueuedMessages(convId, { forDelivery: true })) {
        if (convStore.waitsForTurnEnd(entry)) continue;
        if (!entry.automation && waitingForVoice(entry.text)) break;
        const id = lookupNeeded(entry);
        if (id) {
          if (!lookingUp.has(id)) void lookup(id).then(target => {
            if (target !== undefined) for (const listener of inputListeners) listener();
          });
          break;
        }
        offeredQueueEntries.set(entry.id, entry);
        const text = ownerChatPrompt(convId, liveConv, entry.text, entry.automation, entry.id, {
          id: entry.replyTo, messages: () => transcriptSoFar(), older: olderTargets.get(entry.replyTo ?? ""),
        }).text;
        const words = conv.provider !== "openai" && !entry.automation ? voicePrompt(text) : text;
        pending.push({ id: entry.id, timing: inputTiming(entry), text: words, ...(words !== text ? { originalText: text } : {}),
          ...(entry.automation ? { automation: entry.automation } : {}), ...(entry.images ? { images: entry.images } : {}) });
      }
      return pending;
    },
    subscribe(listener, offers) {
      const unsubscribe = convStore.observeQueuedMessages(listener, convId, offers);
      queuedInputSubscriptions.add(unsubscribe);
      inputListeners.add(listener);
      return () => {
        queuedInputSubscriptions.delete(unsubscribe);
        inputListeners.delete(listener);
        unsubscribe();
      };
    },
  };
  const takenQueueEntry = (input: QueuedInput): QueuedMessage => {
    const entry = convStore.getQueuedMessageById(input.id) ?? offeredQueueEntries.get(input.id)
      ?? { id: input.id, convId, text: input.text, timing: "next-turn", source: "daemon", createdAt: Date.now() };
    return { ...entry, text: input.originalText ?? input.text, images: input.images };
  };
  // A steer signaled during this turn that has not been delivered yet. Input
  // queued before the turn started waits for a boundary, so the turn's own
  // prompt is sampled first.
  let steerRequested = false;
  let preemptionsWithoutDelivery = 0;
  // A Claude Code turn runs long chrono sleeps and waits inside the call rather
  // than suspending: the chrono task ids of those in progress.
  const inlineLongSleeps = new Set<string>();
  // The work timer's subset: sleeps. A wait is for the turn's own task, so it is work and the timer runs through it.
  const inlineTimerSleeps = new Set<string>();
  let inlineSleepStartedAt = 0;
  const hasQueuedSteer = () => conv.provider === "openai" && convStore.hasQueuedUserSteer(convId);
  const steerTurn = () => {
    if (!turnIsCurrent()) return;
    // A long sleep is a tool explicitly waiting for input. End the wait
    // without interrupting generation or pulling in message-end entries.
    if (inlineLongSleeps.size > 0 && convStore.hasQueuedNextTurn(convId)) {
      convStore.backgroundActiveTool(convId, "steer");
      return;
    }
    if (!hasQueuedSteer()) return;
    steerRequested = true;
    if (openToolCallIds.size > 0 || queuedInputSubscriptions.size > 0) {
      convStore.backgroundActiveTool(convId, "steer");
      return;
    }
    ac.preemptAttempt();
  };
  // A provider with its own tool loop but no input subscription (Gemini)
  // must return control to the agent at a completed tool round. A local
  // tool round has no active provider attempt and drains normally below.
  let preemptedAtBoundary = false;
  const toolRoundSettled = () => {
    if (openToolCallIds.size || queuedInputSubscriptions.size || ac.signal.aborted) return;
    if (convStore.hasQueuedNextTurn(convId) && ac.preemptAttempt()) preemptedAtBoundary = true;
  };
  convStore.setActiveSteerHandler(convId, steerTurn);

  // ── Network outages ───────────────────────────────────────────────
  // While the network is down the turn waits for it instead of failing (see
  // network-wait.ts), and clients show "Waiting for connection" with the time
  // since the turn first lost it. A provider still retrying by itself (Claude
  // Code) shows the same while the shared monitor finds the network down.
  const connectivity = ext.connectivity ?? daemonConnectivity;
  /** In runWithNetworkWait's wait (probe or outage). */
  let awaitingConnectivity = false;
  /** The provider's own retry hit a network-level error and it has made no progress since. */
  let providerNetworkTrouble = false;
  /** When the turn first lost the network; kept across brief reconnects until the provider makes progress. */
  let connectionLostAt: number | null = null;
  let connectionWaitShown = false;
  const syncConnectionWait = () => {
    if (!turnIsCurrent()) return;
    const show = !connectivity.isOnline() && (awaitingConnectivity || providerNetworkTrouble);
    if (show) connectionLostAt ??= Date.now();
    if (show === connectionWaitShown) return;
    connectionWaitShown = show;
    const waitStartedAt = show ? connectionLostAt : null;
    convStore.setConnectionWaitStartedAt(convId, waitStartedAt);
    server.sendToSubscribers(convId, {
      type: "connection_wait_status",
      convId,
      streamSeq: convStore.nextStreamSeq(convId),
      active: show,
      ...(waitStartedAt != null ? { startedAt: waitStartedAt } : {}),
      ...(show ? { reason: "network" as const } : {}),
    });
  };
  const noteNetworkTrouble = () => {
    providerNetworkTrouble = true;
    connectivity.reportTrouble();
    syncConnectionWait();
  };
  /** The provider responded: the connection is fine again. */
  const noteProviderProgress = () => {
    if (!providerNetworkTrouble && connectionLostAt === null) return;
    providerNetworkTrouble = false;
    if (!awaitingConnectivity) connectionLostAt = null;
    connectivity.reportSuccess();
    syncConnectionWait();
  };
  const unsubscribeConnectivity = connectivity.subscribe(syncConnectionWait);

  /** Compaction keeps the watchdog paused for its whole run, through any provider waits inside it. */
  let compacting = false;

  /** A provider wait with its own label (usage limit, /proxy link): yellow in the sidebar, the label in the chat. */
  const showProviderWait = (label: string, detail: { reason: "network" | "proxy_link" | "usage_limit"; resetAt?: number | null } = { reason: "proxy_link" }) => {
    if (!turnIsCurrent()) return;
    convStore.pauseActivity(convId);
    convStore.setConnectionWaitStartedAt(convId, Date.now(), label);
    broadcastConversationUpdated(server, convId);
    server.sendToSubscribers(convId, {
      type: "connection_wait_status", convId, streamSeq: convStore.nextStreamSeq(convId),
      active: true, startedAt: Date.now(), label, ...detail,
    });
  };
  const endProviderWait = () => {
    if (!turnIsCurrent()) return;
    if (!compacting) convStore.resumeActivity(convId);
    convStore.setConnectionWaitStartedAt(convId, null);
    broadcastConversationUpdated(server, convId);
    server.sendToSubscribers(convId, {
      type: "connection_wait_status", convId, streamSeq: convStore.nextStreamSeq(convId), active: false,
    });
  };

  /**
   * Wait out network outages, /proxy link drops and usage limits around one
   * provider request, sending it again after each wait. Turn requests and
   * context compaction both go through here.
   */
  const runWithProviderWaits = <T>(provider: Parameters<typeof streamMessage>[0], attempt: () => Promise<T>): Promise<T> => {
    // A /proxy link down for a reason that may clear up (proxy-link-wait.ts).
    const proxyLink: ProxyLinkWaitDeps = ext.proxyLinkWait ?? {
      alias: () => providerProxyRoute(provider)?.alias ?? null,
      connect: (signal) => providerProxyConnect(provider as Parameters<typeof providerProxyConnect>[0], signal),
      ...(provider === "anthropic" ? { fallbackInMs: () => claudeProxyFallbackInMs(convId) } : {}),
    };
    return runWithUsageLimitWait(ac, () => runWithNetworkWait(ac, connectivity, () => runWithProxyLinkWait(ac, attempt, proxyLink, {
      start: (alias) => showProviderWait(`Waiting for network / ${alias}…`),
      end: endProviderWait,
    }, {
      label: convId,
      delaysMs: ext.proxyLinkWait?.delaysMs,
      budgetMs: ext.proxyLinkWait?.budgetMs,
    }), {
      onWaitStart() {
        if (!turnIsCurrent()) return;
        awaitingConnectivity = true;
        // A wait can last hours; it is not a stalled stream.
        convStore.pauseActivity(convId);
        syncConnectionWait();
      },
      onWaitEnd() {
        if (!turnIsCurrent()) return;
        awaitingConnectivity = false;
        if (!compacting) convStore.resumeActivity(convId);
        syncConnectionWait();
      },
    }, { label: convId }), () => provider === "anthropic" && !isolatedRoute(provider)
      ? (ext.usageAvailability?.() ?? (ext.streamMessageFn ? { ready: true, resetAt: null } : claudeUsageAvailability(Date.now(), { apiCredits: conversationAllowsApiCredits(convId) })))
      : provider === "gemini" && !ext.streamMessageFn ? geminiUsageAvailability(conv.model)
      : { ready: true, resetAt: null }, {
      start: (resetAt) => showProviderWait("Waiting for usage limit" + (resetAt == null ? "…" : ` · resets ${new Date(resetAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`), { reason: "usage_limit", resetAt }),
      end: endProviderWait,
    }, {
      shouldRetry: error => (provider === "anthropic" || provider === "gemini") && isUsageLimitError(error),
      // Its Claude account's login ended and another account can take the turn (anthropic/api.ts).
      retryAtOnce: error => provider === "anthropic" && error instanceof ClaudeAccountFailoverError,
      // An app conversation may choose to fail rather than wait (docs/app-api.md).
      failInsteadOfWaiting: (provider === "anthropic" || provider === "gemini") && !conversationWaitsForUsageLimits(convId),
      // The remote already tries an alternative account. With an old/unknown
      // pool snapshot, do not hammer its refused request once per second.
      retryFloorMs: usageLimitRetryFloorForTest ?? (isProviderProxied("anthropic") ? 30_000 : 1_000),
    });
  };

  // A remote-only turn must never acquire a local executor or silently retry
  // on another machine after a route change.
  const remoteOnly = remoteToolsAlias(conv.provider);
  const assertToolRoute = () => {
    if (remoteToolsAlias(conv.provider) !== remoteOnly) throw new Error("Proxy tool placement changed. Send a new turn.");
  };
  // Watchdog retries get fresh signals under the terminal turn signal.
  const streamMessageWithWatchdogRetries: typeof streamMessage = async (
    provider,
    messages,
    model,
    callbacks,
    streamOptions = {},
  ) => {
    // Steering that arrived while no request was running (pre-turn or
    // mid-turn compaction, the end of a tool round) joins this request.
    if (steerRequested && preemptionsWithoutDelivery < MAX_PREEMPTIONS_WITHOUT_DELIVERY
        && hasQueuedSteer()) {
      throw new StreamPreemptedError();
    }
    // `messages` is the agent loop's live array: rounds the provider commits
    // during a failed attempt are in it, so a retry resumes after them. Its
    // uncommitted streamed output is discarded before each re-send.
    let attempted = false;
    const attempt = () => {
      if (attempted) callbacks.onAttemptDiscarded?.();
      attempted = true;
      return runWithStaleStreamRetries(ac, callbacks, attemptSignal => {
        assertToolRoute();
        return (ext.streamMessageFn ?? streamMessage)(provider, messages, model, callbacks, {
          ...streamOptions,
          wholeHistory: historyForNewSession,
          signal: attemptSignal,
        });
      });
    };
    return runWithProviderWaits(provider, attempt);
  };

  // Broadcast sidebar update (streaming indicator)
  broadcastConversationUpdated(server, convId);
  server.sendToSubscribers(convId, {
    type: "streaming_started",
    convId,
    provider: conv.provider,
    model: conv.model,
    streamSeq: convStore.nextStreamSeq(convId),
    snapshotKind: "start",
    streamTurnId: convStore.getStreamTurnId(convId),
    startedAt,
    workTimerStartedAt,
    generationThroughput,
  });
  notifyLiveTurnRebased(convId);

  // The request surface appends current goal state after the stable system
  // prefix; continuation instructions are ordinary daemon-authored user turns.
  const systemInstructionsText = convStore.getEffectiveSystemInstructions(convId);

  // The visible transcript remains append-only. Provider replay may start from
  // a compact checkpoint and append only the transcript tail written since it.
  const accountScope = conv.provider === "openai" ? getCurrentOpenAIAccountScope() ?? undefined : undefined;
  let apiMessages: ApiMessage[] = [];
  let contextPreparationError: unknown;
  try {
    if (conv.activeContext && !job("check compacted context", () => isValidActiveContextCached(conv.activeContext!, conv.messages))) {
      const quarantinePath = quarantineActiveContext(
        convId,
        conv.activeContext,
        "Active context failed integrity validation before provider replay",
      );
      log("warn", `orchestrator: copied invalid active context for ${convId} to ${quarantinePath}; refusing archive replay`);
      // Preserve the checkpoint in place as well: clearing it would make the
      // next /replay silently submit the full archive again.
    }
    if (!nativeAudio) {
      const waiting = voiceReadsForReplay(conv, acceptedUserMessage ?? conv.messages.findLast(isRealUserMessage));
      if (waiting) await raceAbort(waiting, ac.signal);
    }
    apiMessages = job("build model context", () => buildConversationApiContext(conv, accountScope, "left out").messages);
  } catch (error) {
    // Surface preparation failures through the normal turn error/finally path
    // below, so streaming state, subscriptions and the abort controller settle.
    contextPreparationError = error;
  }

  const firstMessage = apiMessages[0];
  let olderApiMessages: Promise<ApiMessage[]> | null = null;
  /**
   * These messages of the turn with those before them that were left out of
   * memory: what a compaction or a new session of the provider needs. A
   * compaction's replacement begins with its summary and is complete.
   */
  const withOlder = async (messages: ApiMessage[]): Promise<ApiMessage[]> => {
    if (!lacksOlderMessages(liveConv) || !firstMessage || messages[0] !== firstMessage) return messages;
    olderApiMessages ??= convStore.readOlderMessages(liveConv, "session lost or compaction during a turn")
      .then(older => {
        const whole = buildConversationApiContext(liveConv, accountScope, older).messages;
        return whole.slice(0, whole.length - liveConv.messages.filter(isReplayHistoryMessage).length);
      });
    try { return [...await olderApiMessages, ...messages]; }
    catch (error) { olderApiMessages = null; throw error; }
  };

  // Track whether any next-turn messages were injected mid-stream.
  // When true, the success path sends history_updated so the TUI
  // rebuilds its display with correct interleaving.
  let hadNextTurnInjections = false;
  // Queue entries a drain is committing or has committed into this turn. Two
  // drains can overlap (the provider taking input in while the loop drains at
  // a boundary), and an entry stays queued until its drain commits it: each
  // entry joins the turn once.
  const claimedQueueIds = new Set<string>();

  // Status markers are tracked with their position (number of completed
  // messages at the time) so retries and compaction boundaries remain in
  // chronological order in both live snapshots and persisted history.
  const transcriptMarkers: TranscriptMarker[] = [];

  const toolContext: ToolExecutionContext = {
    goalAtTurnStart,
    provider: conv.provider,
    conversationId: convId,
    cwd: workingDirectory,
    subagentMaxDepth,
    model: conv.model,
    exocortex: ext.exocortex,
    setBackgroundTaskActive: (taskId, active, details) => {
      if (setConversationBackgroundTaskActive(convId, taskId, active, details)) {
        broadcastConversationUpdated(server, convId);
      }
    },
    setChronoTaskActive: (taskId, active, details) => {
      if (active && details?.dueAt !== undefined && (details.chronoMode === "sleep" || details.chronoMode === "wait")
          && details.dueAt - details.startedAt > LONG_CHRONO_SLEEP_THRESHOLD_MS) {
        inlineLongSleeps.add(taskId);
        if (details.chronoMode === "sleep") {
          if (inlineTimerSleeps.size === 0) inlineSleepStartedAt = details.startedAt;
          inlineTimerSleeps.add(taskId);
        }
        // Automated input queued earlier would end a suspended sleep at once.
        queueMicrotask(steerTurn);
      }
      if (!active) inlineLongSleeps.delete(taskId);
      if (!active && inlineTimerSleeps.delete(taskId) && inlineTimerSleeps.size === 0) {
        // As after a suspended turn's wake, work after a long sleep starts a
        // new timer, and after a short one the timer picks up where it stopped:
        // the sleep is never charged. Overlapping sleeps are one.
        const wokeAt = Date.now();
        workTimerStartedAt = sleptLong(inlineSleepStartedAt, wokeAt)
          ? wokeAt
          : workTimerStartedAt + wokeAt - inlineSleepStartedAt;
        if (turnIsCurrent()) convStore.setStreamingWorkTimerStartedAt(convId, workTimerStartedAt);
        // Before the task leaves the sidebar, which unfreezes the TUI clock.
        sendStreamingSnapshot();
      }
      if (setConversationChronoTaskActive(convId, taskId, active, details)) {
        broadcastConversationUpdated(server, convId);
      }
    },
    onBackgroundTaskComplete: ext.onBackgroundTaskComplete,
    ...(ownerChat ? {
      sendUserMessage: (message) => deliverUserMessage(message),
      reactToMessage: (reaction) => reactToOwnerMessage(reaction),
    } : {}),
    registerBackgrounder: (backgrounder) => {
      if (!turnIsCurrent()) return;
      if (!backgrounder) {
        convStore.clearActiveToolBackgrounder(convId);
        return;
      }
      convStore.setActiveToolBackgrounder(convId, backgrounder);
      // A steer signaled before this tool started still should not wait for it.
      if (steerRequested) queueMicrotask(steerTurn);
    },
  };

  // ── Streaming runtime state ───────────────────────────────────────

  // Agent state for abort recovery — the agent populates completedMessages
  // after each full round. partialContent tracks the in-flight round only
  // (cleared via onRoundComplete between rounds).
  const agentState: AgentState = {
    completedMessages: [],
    completedBlocks: [],
    contextMessages: [...apiMessages],
    contextCompacted: false,
    tokens: 0,
  };
  /** An informational provider notice: shown muted, live and after reload (display.ts). */
  const pushProviderNotice = (text: string, route?: import("./protocol").ConversationRouteNotice, reminder = false): void => {
    if (!turnIsCurrent()) return;
    // Moves onto or off API credits show in the usage block: apps still get the
    // event, but chat views don't show it and history doesn't keep it.
    const hidden = route?.kind === "api_credits" || route?.kind === "subscription";
    const now = Date.now();
    const metadata: import("./messages").MessageMetadata = {
      ...createMessageMetadata(now, liveConv.model, { endedAt: now }), kind: PROVIDER_NOTICE_KIND, ...(reminder ? { reminder: true as const } : {}),
    };
    if (!hidden) {
      transcriptMarkers.push({ afterIndex: agentState.completedMessages.length, message: { role: "system", content: text, metadata } });
    }
    server.sendToSubscribers(convId, { type: "system_message", convId, streamSeq: convStore.nextStreamSeq(convId), text, color: "muted", ...(reminder ? { metadata } : {}), ...(route ? { route } : {}), ...(hidden ? { hidden: true } : {}) });
  };
  /** The agent's own session is gone: the same messages when they can be sent again, else what is worth sending of them. */
  const shortenForLostSession = (messages: ApiMessage[], projectedTokens: number): ApiMessage[] =>
    lostSessionInput(messages, projectedTokens, contextLimit, conv.provider, conv.model);
  const noteShortenedHistory = (): void => pushProviderNotice(
    `The model's earlier session could not be continued, and this conversation is too long to send again in full. ${formatModelDisplayName(liveConv.model)} goes on from a shortened history: a summary of the opening request, the recent messages and the latest tool results. Nothing was removed from the conversation itself.`,
  );
  /** The transcript as it stands mid-turn: what is committed, then this turn's rounds and entries not yet. */
  const transcriptSoFar = (): StoredMessage[] => [
    ...liveConv.messages,
    ...interleaveTranscriptMarkers(completedDisplayMessages(), transcriptMarkers).slice(persistedTurnMessageCount),
  ];
  /**
   * A display-only entry of this turn (a sent message or reaction).
   * A message is new: it marks the conversation unread
   * unless a client is viewing it and pings (`ownerMessage`). A reaction is
   * not a new message: it only shows on his.
   */
  const addOwnerChatEntry = (text: string, metadata: import("./messages").MessageMetadata, message = true): void => {
    if (!turnIsCurrent()) return;
    transcriptMarkers.push({
      afterIndex: agentState.completedMessages.length,
      message: { role: "system", content: text, metadata },
    });
    // A client can open from the badge while this tool round is still running.
    // Commit at the completed boundary now. Moving this marker after a future
    // tool result would also invalidate the prefix already saved on disk.
    persistCompletedTurnPrefix();
    server.sendToSubscribers(convId, { type: "system_message", convId, streamSeq: convStore.nextStreamSeq(convId), text, color: "muted", metadata });
    if (message && !server.hasSubscribers(convId)) {
      convStore.markUnread(convId);
    }
    broadcastConversationUpdated(server, convId, undefined, false, message ? { ownerMessage: true } : {});
  };
  // A promised follow-up may arrive on a parent turn or a wake. Only the
  // owner's own chat prompt opens that route, including in an archived prefix.
  const ownerMaySend = () => !liveConv.subagentPolicy || ownerInTurn
    || convStore.askOffThread("hasOwnerChatPrompt", convId);
  /**
   * send_user_message: a display-only entry in this turn's transcript, shown
   * to the owner as the agent's message (quoting the one it answers, with
   * reply_to); the conversation goes unread unless a client is viewing it,
   * and while he is away from every terminal the push command takes it to
   * his phone (owner-chat.ts).
   */
  const deliverUserMessage = async (message: OutgoingUserMessage): Promise<SentUserMessage | UnknownChatTarget | RefusedOwnerMessage> => {
    if (!(await ownerMaySend())) return { refused: SUBAGENT_OWNER_REFUSAL };
    const target = message.replyTo !== undefined
      ? findChatTarget(transcriptSoFar(), message.replyTo) ?? await findOlderChatTarget(liveConv, message.replyTo) : null;
    if (message.replyTo !== undefined && !target) return { unknownTarget: message.replyTo };
    const id = chatMessageId();
    let route: SentMessageRoute = ownerPresent() ? "terminal" : "chat";
    let pushError: string | undefined;
    if (route === "chat") {
      const pushed = await pushToOwner({
        convId,
        title: convStore.getSummary(convId)?.title ?? "",
        message: message.text,
        attachmentPaths: message.paths,
      });
      if (pushed?.ok) route = "phone";
      else if (pushed) pushError = pushed.reason;
    }
    const now = Date.now();
    const metadata: import("./messages").MessageMetadata = {
      ...createMessageMetadata(now, liveConv.model, { endedAt: now }),
      kind: SENT_MESSAGE_KIND,
      sent: {
        route,
        id,
        ...(pushError ? { pushFailed: true as const } : {}),
        ...(message.images.length > 0 ? { images: message.images } : {}),
        ...(target ? { replyTo: target } : {}),
      },
    };
    addOwnerChatEntry(message.text, metadata);
    log("info", `orchestrator: ${convId} sent the owner a message ${id} (${route}${target ? `, reply to ${target.id}` : ""}${pushError ? `, push failed: ${pushError}` : ""})`);
    return { route, id, ...(pushError ? { pushError } : {}) };
  };
  /** react_to_message: a display-only reaction entry, drawn under his message. It is never pushed, marks nothing unread and doesn't ping. */
  const reactToOwnerMessage = async (reaction: OutgoingReaction): Promise<SentReaction | UnknownChatTarget | RefusedOwnerMessage> => {
    if (!(await ownerMaySend())) return { refused: SUBAGENT_OWNER_REFUSAL };
    const target = findChatTarget(transcriptSoFar(), reaction.messageId, true) ?? await findOlderChatTarget(liveConv, reaction.messageId);
    if (target?.author !== "owner") return { unknownTarget: reaction.messageId };
    const now = Date.now();
    const metadata: import("./messages").MessageMetadata = {
      ...createMessageMetadata(now, liveConv.model, { endedAt: now }),
      kind: REACTION_KIND,
      reaction: { emoji: reaction.emoji, target },
    };
    addOwnerChatEntry(`reacted ${reaction.emoji} to "${target.excerpt}"`, metadata, false);
    log("info", `orchestrator: ${convId} reacted ${reaction.emoji} to ${target.id}`);
    return {};
  };
  const partialContent: import("./messages").ApiContentBlock[] = [];
  /** Blocks that survived persistence on abort/error — sent to TUI so it can trim display. */
  let abortPersistedBlocks: import("./messages").Block[] | undefined;
  let outcome: AssistantTurnOutcome | undefined;
  /** message_complete is out: the next prompt may come at once, so the conversation is freed without waiting for the disk. */
  let announced = false;
  /** Everything the turn left is stored before anyone is told that it ended. */
  const saveTurn = async () => {
    if (!turnIsCurrent()) return;
    convStore.markDirty(convId);
    convStore.flush(convId);
    // A refused save is kept in memory and tried again (conversations.ts).
    await convStore.saved(convId).catch(() => {});
  };
  let streamingSnapshotTimer: ReturnType<typeof setInterval> | null = null;

  // One provider turn session spans pre-turn compaction and every subsequent
  // model/tool round. OpenAI can therefore append compaction_trigger as an
  // incremental item, then safely falls back to full replay of the checkpoint.
  const providerTurnSession = ext.streamMessageFn ? null : createProviderTurnSession(conv.provider);
  const codexTurnId = `${convId}:${startedAt}`;
  const requestSurface = buildConversationRequestSurface(liveConv, {
    conversationInstructions: systemInstructionsText || undefined,
    conversationId: convId,
    workingDirectory,
    subagentMaxDepth,
  });
  if (requestSurface.sandbox) toolContext.sandbox = requestSurface.sandbox;
  const systemPrompt = requestSurface.system;
  const toolDefs = requestSurface.tools;
  const allowedToolNames = requestSurface.toolNames;
  const requestOverheadTokens = Math.ceil((systemPrompt.length + JSON.stringify(toolDefs).length) / 4);
  const contextLimit = getMaxContext(conv.provider, conv.model);
  const codexConversation = conv.provider === "openai" && codexHandlesRequest(conv.model, {
    tools: toolDefs, tracking: { source: "conversation", conversationId: convId },
    claudeCodeApp: requestSurface.claudeCodeApp,
  });
  let handoffAnnounced = false;
  const selectSessionHistory = async (pending: ApiMessage[], resumed: boolean) => {
    const handoff = await sessionHandoff(pending, {
      id: convId, provider: conv.provider, window: contextLimit ?? 160_000, overhead: requestOverheadTokens, resumed, signal: ac.signal,
    });
    ac.signal.throwIfAborted();
    if (handoff !== pending) {
      log("info", `orchestrator: local session handoff for ${convId} (resumed=${resumed}, pending=${pending.length}->${handoff.length}, estimated=${estimateContextTokens(handoff, conv.provider)})`);
      if (!handoffAnnounced) pushProviderNotice(`${formatModelDisplayName(conv.model)} is starting from selected history. The full conversation is still available.`);
      handoffAnnounced = true;
    }
    return handoff;
  };

  // Resume can fail after preflight. The new thread needs a selection from
  // the entire conversation, including turns its predecessor had already seen.
  let originalBeforeHandoff: ApiMessage[] | undefined;
  const historyForNewSession = async (messages: ApiMessage[]) => {
    const whole = await withOlder(originalBeforeHandoff && messages[0] === apiMessages[0]
      ? [...originalBeforeHandoff, ...messages.slice(apiMessages.length)] : messages);
    return !remoteOnly && (codexConversation || conv.provider === "anthropic" || conv.provider === "gemini")
      ? selectSessionHistory(whole, false) : whole;
  };

  const startingCompactionCount = conv.activeContext?.compactionCount ?? 0;
  let currentWindowNumber = conv.activeContext?.windowNumber ?? 0;
  let currentWindowId = conv.activeContext?.windowId ?? buildCodexWindowId(convId);
  let compactionsThisTurn = 0;
  let latestCompactionKind: ActiveContext["kind"] | null = null;
  let latestCompactionAccountScope: string | undefined;
  let latestCompactedAt: number | null = null;

  /**
   * Compact, or for an automatic pre-turn/tool-round compaction that fails,
   * warn and return null so the turn continues on its uncompacted replay.
   * Those compactions are pre-emptive: the estimate is an upper bound, and a
   * real context-window error still gets its own reactive compaction.
   */
  async function performContextCompaction(
    messages: ApiMessage[],
    reason: CompactionReason,
    projectedTokens: number,
  ): Promise<ApiMessage[] | null> {
    try {
      return await compactContextNow(messages, reason, projectedTokens);
    } catch (error) {
      if (ac.signal.aborted || reason === "manual") throw error;
      const detail = error instanceof Error ? error.message : String(error);
      if (reason !== "pre_turn" && reason !== "tool_round") {
        // The provider already refused the uncompacted context, so the turn
        // cannot continue; the user's message stays in history for a retry.
        throw new Error(`The conversation no longer fits the model's context window, and compacting it failed: ${detail} Your message is kept; /replay retries it, or /compact first.`);
      }
      // Nothing was installed, but a failed request must not become the
      // incremental base of the next one.
      try {
        await providerTurnSession?.resetAfterCompaction?.();
      } catch (resetError) {
        log("warn", `orchestrator: could not reset the provider session after a failed compaction for ${convId}: ${resetError instanceof Error ? resetError.message : String(resetError)}`);
        throw error;
      }
      log("warn", `orchestrator: automatic context compaction failed for ${convId} (reason=${reason}); continuing without it: ${detail}`);
      const warning = `⚠ Automatic context compaction failed; continuing without it. ${detail}`;
      transcriptMarkers.push({
        afterIndex: agentState.completedMessages.length,
        message: { role: "system", content: warning, metadata: null },
      });
      persistCompletedTurnPrefix();
      server.sendToSubscribers(convId, {
        type: "system_message",
        convId,
        streamSeq: convStore.nextStreamSeq(convId),
        text: warning,
        color: "warning",
      });
      return null;
    }
  }

  async function compactContextNow(
    messages: ApiMessage[],
    reason: CompactionReason,
    projectedTokens: number,
  ): Promise<ApiMessage[]> {
    convStore.pauseActivity(convId);
    compacting = true;
    let compactionStatusActive = false;
    const stopCompactionStatus = () => {
      if (!compactionStatusActive) return;
      compactionStatusActive = false;
      setContextCompactionStatus(false);
    };
    try {
      const trigger = reason === "manual" ? "manual" : "automatic";
      log("info", `orchestrator: ${trigger} context compaction starting for ${convId} (reason=${reason}, projected=${Number.isFinite(projectedTokens) ? projectedTokens : "overflow"}, limit=${contextLimit ?? "unknown"})`);
      // Automatic plaintext fallback deliberately has no separate progress UI,
      // but an explicit /compact remains visibly active for every provider and
      // through an OpenAI native-to-plaintext fallback.
      if (liveConv.provider === "openai" || reason === "manual") {
        compactionStatusActive = true;
        setContextCompactionStatus(true);
      }
      const result = await compactContextMessages(messages, {
        provider: liveConv.provider,
        model: liveConv.model,
        system: systemPrompt,
        signal: ac.signal,
        tools: toolDefs,
        effort: liveConv.effort,
        serviceTier: fastModeServiceTier(liveConv.fastMode),
        cyberAccessProgram,
        promptCacheKey: convId,
        tracking: { source: "context_compaction", conversationId: convId },
        turnSession: providerTurnSession ?? undefined,
        contextLimit,
        accountScope,
        codexWindowId: currentWindowId,
        codexTurnId,
        codexTurnStartedAtMs: startedAt,
        reason,
        onHeaders: ext.onHeaders,
        onNativeRetry: (attempt, maxAttempts, errorMessage, delaySec, metadata) => {
          recordStreamRetry(attempt, maxAttempts, errorMessage, delaySec, metadata, true);
        },
        onPlaintextFallback: (warning) => {
          if (!turnIsCurrent()) return;
          if (reason !== "manual") stopCompactionStatus();
          transcriptMarkers.push({
            afterIndex: agentState.completedMessages.length,
            message: { role: "system", content: warning, metadata: null },
          });
          // The warning describes a semantic context transition. Persist it
          // before starting the potentially long plaintext summary so a crash
          // cannot make that transition invisible in the canonical transcript.
          persistCompletedTurnPrefix();
          server.sendToSubscribers(convId, {
            type: "system_message",
            convId,
            streamSeq: convStore.nextStreamSeq(convId),
            text: warning,
            color: "warning",
          });
        },
        // Compaction pauses the app watchdog for its full operation. Preserve the
        // direct stream seam here so native request-budget accounting can still
        // distinguish production transports from test doubles.
        streamMessageFn: ext.streamMessageFn,
        // Network, /proxy and usage-limit waits apply as for any turn request.
        // A steer does not interrupt compaction: one that preempts a wait
        // restarts it, and the steer joins the next turn request.
        withProviderWaits: async (provider, request) => {
          while (true) {
            try {
              return await runWithProviderWaits(provider, request);
            } catch (error) {
              if (ac.signal.aborted || !isStreamPreemptedError(error)) throw error;
            }
          }
        },
      });
      // Session invalidation is part of the atomic install. If it fails, leave
      // the previous active replay/counters untouched and recover from transcript.
      await providerTurnSession?.resetAfterCompaction?.();
      compactionsThisTurn += 1;
      latestCompactionKind = result.kind;
      latestCompactionAccountScope = result.accountScope;
      const completedAt = Date.now();
      latestCompactedAt = completedAt;
      currentWindowNumber += 1;
      currentWindowId = `${convId}:${currentWindowNumber}`;
      liveConv.lastContextTokens = null;
      transcriptMarkers.push({
        afterIndex: agentState.completedMessages.length,
        message: {
          role: "system",
          content: CONTEXT_COMPACTION_FINISHED_TEXT,
          metadata: {
            startedAt: completedAt,
            endedAt: completedAt,
            workTimerStartedAt,
            generationThroughput,
            model: liveConv.model,
            tokens: 0,
            kind: CONTEXT_COMPACTION_FINISHED_KIND,
          },
        },
      });
      // Make the successful boundary durable before the next provider request,
      // together with the replay it identifies, then replace the spinner with
      // the matching live divider.
      await syncActiveContext(result.messages);
      persistCompletedTurnPrefix();
      compactionStatusActive = false;
      setContextCompactionStatus(false, completedAt);
      log("info", `orchestrator: ${trigger} context compaction complete for ${convId} (kind=${result.kind}, messages=${messages.length}->${result.messages.length})`);
      return result.messages;
    } finally {
      compacting = false;
      stopCompactionStatus();
      if (turnIsCurrent()) convStore.resumeActivity(convId);
    }
  }

  /**
   * `/model` moved the conversation off the OpenAI account whose native
   * checkpoint holds its earlier history: have that account's model rewrite
   * it as plaintext the new model can read (docs/model-switching.md).
   */
  async function makeCheckpointPortable(active: ActiveContext): Promise<void> {
    const sourceScope = getCurrentOpenAIAccountScope() ?? undefined;
    if (!sourceScope || sourceScope !== active.accountScope) {
      throw new Error(
        `This conversation's earlier history is an OpenAI checkpoint that only the OpenAI account that wrote it can read, and that account is not signed in. `
        + `Sign in to it, or switch back to ${formatModelDisplayName(active.model)}.`,
      );
    }
    convStore.pauseActivity(convId);
    compacting = true;
    setContextCompactionStatus(true);
    try {
      log("info", `orchestrator: rewriting ${convId}'s OpenAI checkpoint (${active.model}) as plaintext for ${liveConv.provider}/${liveConv.model}`);
      const portable = await portableCheckpoint(active, {
        signal: ac.signal,
        effort: "medium",
        promptCacheKey: convId,
        tracking: { source: "context_compaction", conversationId: convId },
        contextLimit: getMaxContext(active.provider, active.model),
        accountScope: sourceScope,
        reason: "provider_switch",
        onHeaders: ext.onHeaders,
        streamMessageFn: ext.streamMessageFn,
        withProviderWaits: (provider, request) => runWithProviderWaits(provider, request),
      });
      if (!isValidActiveContextCached(portable, liveConv.messages)) {
        throw new Error("Refusing to install an invalid portable checkpoint");
      }
      liveConv.activeContext = portable;
      apiMessages = buildConversationApiContext(liveConv, accountScope).messages;
      agentState.contextMessages = [...apiMessages];
      pushProviderNotice(`${formatModelDisplayName(active.model)}'s compacted history was summarised for ${formatModelDisplayName(liveConv.model)}.`);
      persistCompletedTurnPrefix();
      log("info", `orchestrator: ${convId} now replays a plaintext checkpoint (${portable.messages.length} messages)`);
    } finally {
      compacting = false;
      setContextCompactionStatus(false);
      if (turnIsCurrent()) convStore.resumeActivity(convId);
    }
  }

  async function syncActiveContext(messages: ApiMessage[]): Promise<void> {
    const previous = liveConv.activeContext;
    // activeContext is the immutable output of the latest compaction, not a
    // second copy of all later turns. Ordinary success/abort paths call this
    // helper too, but their canonical transcript tail is replayed directly by
    // buildConversationApiContext and must not overwrite the rewind base.
    const installingNewCompaction = compactionsThisTurn > 0
      && previous?.windowId !== currentWindowId;
    if (!installingNewCompaction) return;
    await prepareArchiveHashes(liveConv.messages);
    const checkpointAccountScope = compactionsThisTurn > 0
      ? latestCompactionAccountScope
      : previous?.accountScope ?? accountScope;
    const replayPrefix = currentReplayHistoryPrefix(liveConv.messages);
    const transcriptHistoryCount = replayPrefix.historyCount;
    const candidate: ActiveContext = {
      version: 1,
      ...(archiveWindow(liveConv.messages)?.hashAnchor ? { historyHashMode: "checkpoint_tail_v1" as const } : {}),
      kind: latestCompactionKind ?? previous!.kind,
      provider: liveConv.provider,
      model: liveConv.model,
      ...(checkpointAccountScope ? { accountScope: checkpointAccountScope } : {}),
      messages: structuredClone(messages),
      transcriptHistoryCount,
      transcriptPrefixHash: replayPrefix.hash,
      compactionHistoryCount: transcriptHistoryCount,
      compactionPrefixHash: replayPrefix.hash,
      windowId: currentWindowId,
      windowNumber: currentWindowNumber,
      compactedAt: latestCompactedAt ?? previous!.compactedAt,
      compactionCount: startingCompactionCount + compactionsThisTurn,
    };
    // A compaction result is derived, disposable state, but installing an
    // invalid result makes the next turn discard its only bounded replay and
    // fall back to an arbitrarily large canonical transcript. Enforce the
    // integrity invariant before the replacement becomes durable.
    if (!isValidActiveContextCached(candidate, liveConv.messages)) {
      throw new Error("Refusing to install an invalid context-compaction checkpoint");
    }
    liveConv.activeContext = candidate;
  }

  function completedDisplayMessages(): StoredMessage[] {
    return toStoredMessages(agentState.completedMessages);
  }

  function appendCompletedTurnSnapshot(completed: StoredMessage[], final = false): void {
    if (!turnIsCurrent()) return;
    if (completed.length < persistedTurnMessageCount) {
      throw new Error(
        `Completed turn prefix regressed for ${convId}: ${completed.length}/${persistedTurnMessageCount}`,
      );
    }
    const appended = completed.slice(persistedTurnMessageCount);
    if (appended.length === 0) return;
    const updatedAt = Date.now();
    const notificationId = runningSubagentNotificationId(convId);
    const answer = notificationId && final && !outcome?.suspended
      ? appended.findLast(message => message.role === "assistant") : undefined;
    const question = notificationId && answer ? subagentQuestionNumber(notificationId) : undefined;
    // Completed rounds must retain the clock too: compaction, suspension or a
    // restart can leave this prefix as the only durable assistant progress.
    for (const message of appended) {
      if (message.role !== "assistant") continue;
      if (!message.metadata) {
        message.metadata = {
          startedAt, endedAt: updatedAt, workTimerStartedAt,
          generationThroughput,
          ...(billing ? { billing } : {}),
          model: liveConv.model, tokens: agentState.tokens,
        };
      }
      if (notificationId) {
        message.metadata = {
          ...message.metadata, subagentTaskResult: message === answer ? notificationId : false,
          ...(message === answer ? {
            subagentTaskTurnId: convStore.getStreamTurnId(convId),
            ...(question ? { subagentTaskQuestion: question } : {}),
          } : {}),
        };
      }
    }
    if (!convStore.appendMessages(convId, appended, { updatedAt, preservePendingAssistant: !final })) {
      throw new Error(`Conversation ${convId} disappeared while committing a completed provider round`);
    }
    for (const message of appended) {
      if (message.role === "assistant") lastCanonicalTurnAssistant = message;
    }
    persistedTurnMessageCount = completed.length;
  }

  function persistCompletedTurnPrefix(additionalMessages: StoredMessage[] = []): void {
    appendCompletedTurnSnapshot([
      ...interleaveTranscriptMarkers(completedDisplayMessages(), transcriptMarkers),
      ...additionalMessages,
    ]);
  }

  function setContextCompactionStatus(active: boolean, completedAt?: number): void {
    if (!turnIsCurrent()) return;
    const compactionStartedAt = active ? Date.now() : null;
    convStore.setContextCompactionStartedAt(convId, compactionStartedAt);
    server.sendToSubscribers(convId, {
      type: "context_compaction_status",
      convId,
      streamSeq: convStore.nextStreamSeq(convId),
      active,
      ...(compactionStartedAt != null ? { startedAt: compactionStartedAt } : {}),
      ...(completedAt != null ? { completedAt } : {}),
    });
  }

  /** Drop the failed attempt's uncommitted output; completed rounds stay. */
  function resetPartialStream(): void {
    partialContent.length = 0;
    convStore.initStreamingState(convId);
    convStore.setStreamingCommittedBlocks(convId, agentState.completedBlocks);
  }

  function recordStreamRetry(
    attempt: number,
    maxAttempts: number,
    errorMessage: string,
    delaySec: number,
    metadata?: StreamRetryMetadata,
    _persistImmediately = false,
  ): void {
    if (!turnIsCurrent()) return;
    convStore.touchActivity(convId);
    // Provider retry → clear partial state so the retry starts clean.
    // Completed rounds remain visible through canonical display entries.
    resetPartialStream();
    const sysText = formatRetryNotice(attempt, maxAttempts, errorMessage, delaySec, metadata);
    transcriptMarkers.push({
      afterIndex: agentState.completedMessages.length,
      message: { role: "system", content: sysText, metadata: null },
    });
    // Retry markers are canonical lifecycle events. Commit the completed raw
    // prefix plus this marker immediately instead of retaining a second display
    // history that overlaps the durable transcript.
    persistCompletedTurnPrefix();
    server.sendToSubscribers(convId, {
      type: "stream_retry",
      convId,
      streamSeq: convStore.nextStreamSeq(convId),
      attempt,
      maxAttempts,
      errorMessage,
      delaySec,
      ...(metadata?.kind ? { kind: metadata.kind } : {}),
      ...(metadata?.resetAt != null ? { resetAt: metadata.resetAt } : {}),
    });
  }

  function sendStreamingSnapshot(): void {
    if (!turnIsCurrent() || !server.hasSubscribers(convId)) return;
    const pendingAI = convStore.getPendingStreamSnapshot(convId);
    if (!pendingAI) return;

    server.sendToSubscribers(convId, {
      type: "streaming_started",
      convId,
      provider: liveConv.provider,
      model: liveConv.model,
      streamSeq: convStore.nextStreamSeq(convId),
      snapshotKind: "heartbeat",
      streamTurnId: convStore.getStreamTurnId(convId),
      startedAt: pendingAI.metadata?.startedAt ?? startedAt,
      workTimerStartedAt,
      blocks: pendingAI.blocks,
      blockOffset: pendingAI.blockOffset,
      tokens: pendingAI.metadata?.tokens ?? 0,
      generationThroughput: pendingAI.metadata?.generationThroughput,
      compactionStartedAt: convStore.getContextCompactionStartedAt(convId) ?? null,
      connectionWaitStartedAt: convStore.getConnectionWaitStartedAt(convId) ?? null,
      connectionWaitLabel: convStore.getConnectionWaitLabel(convId) ?? null,
    });
  }

  function startStreamingSnapshotHeartbeat(): void {
    if (streamingSnapshotTimer) return;
    streamingSnapshotTimer = setInterval(sendStreamingSnapshot, STREAMING_SNAPSHOT_INTERVAL_MS);
    if (typeof streamingSnapshotTimer === "object" && "unref" in streamingSnapshotTimer) {
      (streamingSnapshotTimer as { unref(): void }).unref();
    }
  }

  function stopStreamingSnapshotHeartbeat(): void {
    if (!streamingSnapshotTimer) return;
    clearInterval(streamingSnapshotTimer);
    streamingSnapshotTimer = null;
  }

  function ensurePartialContentTail(type: "text" | "thinking"): ApiContentBlock {
    const last = partialContent[partialContent.length - 1];
    if (type === "text") {
      if (last?.type === "text") return last;
      const block: ApiContentBlock = { type: "text", text: "" };
      partialContent.push(block);
      return block;
    }
    if (last?.type === "thinking") return last;
    const block: ApiContentBlock = { type: "thinking", thinking: "", signature: "" };
    partialContent.push(block);
    return block;
  }

  function replacePartialContentFromBlocks(blocks: ProviderContentBlock[]): void {
    partialContent.length = 0;
    for (const block of blocks) {
      if (block.type === "thinking") {
        partialContent.push({ type: "thinking", thinking: block.text, signature: block.signature });
      } else if (block.type === "text") {
        partialContent.push({ type: "text", text: block.text });
      }
    }
  }

  function toStreamingSyncBlocks(blocks: ProviderContentBlock[]): Array<{ type: "text" | "thinking"; text: string }> {
    return blocks
      .filter((block): block is Extract<ProviderContentBlock, { type: "text" | "thinking" }> => block.type === "text" || block.type === "thinking")
      .map((block) => ({ type: block.type, text: block.text }));
  }

  // ── Agent callbacks: stream events and live display state ─────────

  const callbacks: AgentCallbacks = jobs("turn", {
    onProviderActivity() {
      if (!turnIsCurrent()) return;
      convStore.touchActivity(convId);
    },
    onBlockStart(blockType) {
      if (!turnIsCurrent()) return;
      convStore.touchActivity(convId);
      noteProviderProgress();
      server.sendToSubscribers(convId, { type: "block_start", convId, streamSeq: convStore.nextStreamSeq(convId), blockType });
      if (blockType === "text") {
        partialContent.push({ type: "text", text: "" });
      } else if (blockType === "thinking") {
        partialContent.push({ type: "thinking", thinking: "", signature: "" });
      }
      // Track for late-joining clients
      convStore.pushStreamingBlock(convId, { type: blockType, text: "" });
      // The user turn was already flushed before streaming started. The empty
      // live block exists only in streaming state, so rewriting the complete
      // retained audit transcript here neither improves crash recovery nor
      // helps late joiners.
      convStore.resetChunkCounter(convId);
    },
    onTextChunk(chunk) {
      if (!turnIsCurrent()) return;
      server.sendToSubscribers(convId, { type: "text_chunk", convId, streamSeq: convStore.nextStreamSeq(convId), text: chunk });
      const block = ensurePartialContentTail("text");
      if (block.type === "text") block.text += chunk;
      convStore.appendToStreamingBlock(convId, "text", chunk);
      // touchActivity piggybacks on the chunk counter rather than firing on
      // every single SSE event, keeping overhead negligible.
      if (convStore.onChunk(convId)) convStore.touchActivity(convId);
    },
    onThinkingChunk(chunk) {
      if (!turnIsCurrent()) return;
      server.sendToSubscribers(convId, { type: "thinking_chunk", convId, streamSeq: convStore.nextStreamSeq(convId), text: chunk });
      const block = ensurePartialContentTail("thinking");
      if (block.type === "thinking") block.thinking += chunk;
      convStore.appendToStreamingBlock(convId, "thinking", chunk);
      if (convStore.onChunk(convId)) convStore.touchActivity(convId);
    },
    onBlocksUpdate(blocks) {
      if (!turnIsCurrent()) return;
      const syncedBlocks = toStreamingSyncBlocks(blocks);
      convStore.touchActivity(convId);
      replacePartialContentFromBlocks(blocks);
      convStore.replaceCurrentStreamingBlocks(convId, syncedBlocks);
      server.sendToSubscribers(convId, { type: "streaming_sync", convId, streamSeq: convStore.nextStreamSeq(convId), blocks: syncedBlocks });
      notifyLiveTurnRebased(convId);
    },
    onSignature(signature) {
      for (let i = partialContent.length - 1; i >= 0; i--) {
        if (partialContent[i].type === "thinking") {
          (partialContent[i] as { type: "thinking"; thinking: string; signature: string }).signature = signature;
          break;
        }
      }
    },
    onToolCall(block) {
      if (!turnIsCurrent()) return;
      convStore.touchActivity(convId);
      noteProviderProgress();
      openToolCallIds.add(block.toolCallId);
      server.sendToSubscribers(convId, {
        type: "tool_call", convId,
        streamSeq: convStore.nextStreamSeq(convId),
        toolCallId: block.toolCallId,
        toolName: block.toolName,
        input: block.input,
        summary: block.summary,
        ...(block.presentation ? { presentation: block.presentation } : {}),
      });
      convStore.pushStreamingBlock(convId, {
        type: "tool_call",
        toolCallId: block.toolCallId,
        toolName: block.toolName,
        input: block.input,
        summary: block.summary,
        ...(block.presentation ? { presentation: block.presentation } : {}),
      });
    },
    onToolResult(block) {
      if (!turnIsCurrent()) return;
      convStore.touchActivity(convId);
      // Let the provider commit the tool results before handing back control.
      if (openToolCallIds.delete(block.toolCallId) && openToolCallIds.size === 0) queueMicrotask(toolRoundSettled);
      server.sendToSubscribers(convId, {
        type: "tool_result", convId,
        streamSeq: convStore.nextStreamSeq(convId),
        toolCallId: block.toolCallId,
        toolName: block.toolName,
        output: block.output,
        isError: block.isError,
        ...(block.images?.length ? { images: block.images } : {}),
      });
      convStore.pushStreamingBlock(convId, {
        type: "tool_result",
        toolCallId: block.toolCallId,
        toolName: block.toolName,
        output: block.output,
        isError: block.isError,
        ...(block.images?.length ? { images: block.images } : {}),
      });
    },
    onGenerationRate(rate) {
      if (!turnIsCurrent()) return;
      generationThroughput = appendGenerationRate(generationThroughput, conv.provider, conv.model, rate) ?? generationThroughput;
      convStore.setStreamingGenerationThroughput(convId, generationThroughput);
    },
    onTokensUpdate(tokens) {
      if (!turnIsCurrent()) return;
      noteProviderProgress();
      convStore.setStreamingTokens(convId, tokens);
      server.sendToSubscribers(convId, { type: "tokens_update", convId, streamSeq: convStore.nextStreamSeq(convId), tokens, generationThroughput });
    },
    onContextUpdate(contextTokens) {
      if (!turnIsCurrent()) return;
      // Per-message attribution is deliberately not recalibrated here: it has no
      // reader, and rescaling every message hashed the whole transcript and
      // rewrote every stored row (and its overflow content) on each round.
      conv.lastContextTokens = contextTokens;
      server.sendToSubscribers(convId, { type: "context_update", convId, streamSeq: convStore.nextStreamSeq(convId), contextTokens });
    },
    onProviderCompaction({ trigger, preTokens, postTokens }) {
      if (!turnIsCurrent()) return;
      const sizes = preTokens != null
        ? ` (${preTokens.toLocaleString("en-US")}${postTokens != null ? ` → ${postTokens.toLocaleString("en-US")}` : ""} tokens)`
        : "";
      const text = `${conv.provider === "anthropic" ? "Claude Code" : conv.provider === "gemini" ? "The Antigravity CLI" : conv.provider === "openai" ? "Codex" : "The provider"} ${trigger === "manual" ? "compacted" : "automatically compacted"} its context${sizes}.`;
      log("info", `orchestrator: provider compaction for ${convId}: ${text}`);
      pushProviderNotice(text);
      if (postTokens != null) {
        conv.lastContextTokens = postTokens;
        server.sendToSubscribers(convId, { type: "context_update", convId, streamSeq: convStore.nextStreamSeq(convId), contextTokens: postTokens });
      }
    },
    onProviderNotice(text, route) {
      log("info", `orchestrator: provider notice for ${convId}: ${text}`);
      pushProviderNotice(text, route);
    },
    onProviderReminder(text) {
      // An app's own chat has no view for it.
      if (!isAppConversation(convId)) pushProviderNotice(text, undefined, true);
    },
    onBilling(next) {
      billing = next;
    },
    onHeaders(headers) {
      if (!turnIsCurrent()) return;
      convStore.touchActivity(convId);
      noteProviderProgress();
      ext.onHeaders(headers);
    },
    onRetry(attempt, maxAttempts, errorMessage, delaySec, metadata) {
      if (!turnIsCurrent()) return;
      if (classifyNetworkFailureMessage(errorMessage)) noteNetworkTrouble();
      recordStreamRetry(attempt, maxAttempts, errorMessage, delaySec, metadata);
    },
    onAttemptDiscarded() {
      if (!turnIsCurrent()) return;
      const hadPartial = partialContent.length > 0;
      resetPartialStream();
      // An empty sync drops the client's live text/thinking tail.
      if (hadPartial) {
        server.sendToSubscribers(convId, { type: "streaming_sync", convId, streamSeq: convStore.nextStreamSeq(convId), blocks: [] });
        notifyLiveTurnRebased(convId);
      }
    },
    onRetryWaitStart() {
      if (!turnIsCurrent()) return;
      convStore.pauseActivity(convId);
    },
    onRetryWaitEnd() {
      if (!turnIsCurrent()) return;
      convStore.resumeActivity(convId);
    },
    onNetworkTrouble() {
      if (!turnIsCurrent()) return;
      noteNetworkTrouble();
    },
    historySaved: () => convStore.saved(convId),
    onRoundComplete() {
      if (!turnIsCurrent()) return;
      // Clear partial content — completed rounds are tracked via agentState.completedMessages.
      // Without this, partialContent accumulates across rounds and abort would double-persist.
      partialContent.length = 0;
      convStore.clearCurrentStreamingBlocks(convId);
      convStore.setStreamingCommittedBlocks(convId, agentState.completedBlocks);
      // Persist the structurally complete tool-call/result prefix before any
      // potentially long mid-turn compaction or next provider request.
      persistCompletedTurnPrefix();
    },
    drainNextTurnMessages: (taken, reason, previousReceipt) => convStore.storeTakenMessages(taken, async () => {
      // A steer can interrupt generation before any tool call. Other input
      // must stay queued until a real boundary, even when a steer arrives.
      const steerOnly = reason === "preemption" && !preemptedAtBoundary;
      preemptedAtBoundary = false;
      // Peek first. Queue entries are removed only after their user messages are
      // durably committed below, preventing a crash between dequeue and history.
      // Input the provider already took is committed as it was sent.
      const waiting = () => convStore.getQueuedMessages(convId, { forDelivery: true }).filter(message => steerOnly
        ? inputTiming(message) === "steer" : !convStore.waitsForTurnEnd(message));
      const drained = (taken ? taken.map(takenQueueEntry) : waiting())
        .filter(message => {
          // Claim during selection so a repeated ID in one batch also
          // counts as already taken, just like overlapping callbacks.
          if (claimedQueueIds.has(message.id)) return false;
          claimedQueueIds.add(message.id);
          return true;
        });
      if (taken && drained.length < taken.length) {
        log("warn", `orchestrator: ${convId}: provider took ${taken.length - drained.length} queued message(s) already in the turn; not injecting again`);
      }
      // Claim before waiting so an overlapping duplicate cannot retry
      // a failed save. Then build on the preceding stored and live prefix.
      if (previousReceipt) await previousReceipt;
      if (drained.length === 0) return [];
      // Only a durable prompt keeps its claim. An early exit (including a
      // rejected hash lookup) must let the provider repeat the receipt.
      using claim = {
        stored: false,
        [Symbol.dispose]() {
          if (!this.stored) for (const qm of drained) claimedQueueIds.delete(qm.id);
        },
      };

      // A provider can already have acted on an offered prompt when Stop
      // arrives. Record that receipt ahead of its results, so a successor
      // cannot send it again. Leave fresh input and restart replay alone.
      const confirmed = taken && drained.every(entry => offeredQueueEntries.has(entry.id));
      const canStore = () => turnIsCurrent() && (!ac.signal.aborted
        || (confirmed && ac.signal.reason !== "daemon-restart" && !getDaemonShutdownMode()));
      const apiMsgs: import("./messages").ApiMessage[] = [];
      const injectedStored: StoredMessage[] = [];
      // Multiple queued prompts can be accepted in one drain. Build each rewind
      // cursor against the preceding accepted prompt, even though persistence is
      // intentionally batched below.
      const checkpointTranscript = [...liveConv.messages];
      // A zero-header window (not yet compacted) still carries worker hash
      // proofs; shallow copies must not silently return to foreground hashing.
      await prepareArchiveHashes(liveConv.messages);
      inheritArchiveHashProof(liveConv.messages, checkpointTranscript);
      // A provider that keeps its own session has compacted much of what the transcript still holds.
      let checkpointContextTokens = runsOwnAgentLoop(liveConv.provider) && liveConv.lastContextTokens != null
        ? liveConv.lastContextTokens
        : Math.max(liveConv.lastContextTokens ?? 0, estimateContextTokens(agentState.contextMessages, liveConv.provider));
      for (const qm of drained) {
        const waiting = !taken && !qm.automation && waitingForVoice(qm.text);
        if (waiting) await raceAbort(waiting, ac.signal);
        await prepareArchiveHashes(checkpointTranscript);
        if (!canStore()) return [];
        const injectedStartedAt = Date.now();
        const contextCheckpoint = createStoredUserContextCheckpoint(
          liveConv,
          checkpointTranscript,
          checkpointContextTokens,
        );
        // A provider receipt records the exact input it already took.
        // For a new batch, leave the queue intact until every reply is known.
        const targetId = lookupNeeded(qm);
        if (targetId && (await lookup(targetId)) === undefined && !taken) return [];
        const prompt = ownerChatPrompt(convId, liveConv, qm.text, qm.automation, qm.id, {
          id: qm.replyTo, messages: () => transcriptSoFar(), older: olderTargets.get(qm.replyTo ?? ""),
        });
        const storedUser = createStoredUserMessage(prompt.text, conv.model, injectedStartedAt, qm.images, {
          subagentNotificationId: qm.subagentNotificationId,
          queueEntryId: qm.id,
          queuedAt: qm.createdAt,
          automation: qm.automation,
          contextCheckpoint,
          ...(prompt.messageId ? { messageId: prompt.messageId } : {}),
          ...(prompt.replyTo ? { replyTo: prompt.replyTo } : {}),
        });
        if (!options.replyAwaited) stampQueuedSubagentQuestion(convId, storedUser, qm.text);
        apiMsgs.push({
          role: "user",
          content: storedUser.metadata?.audio && conv.provider !== "openai" ? voiceTextContent(storedUser.content) : storedUser.content,
          metadata: storedUser.metadata,
          contextCheckpoint: storedUser.contextCheckpoint,
        });
        injectedStored.push(storedUser);
        checkpointTranscript.push(storedUser);
        checkpointContextTokens += estimateContextTokens([apiMsgs.at(-1)!], liveConv.provider);
        log("info", `orchestrator: injected next-turn message: "${qm.text.slice(0, 50)}"`);
      }

      // Commit the accepted user prompts before removing their durable queue
      // copies or broadcasting them.
      if (!canStore()) return [];
      if (!taken) {
        // A move while preparing checkpoints can leave every entry unchanged
        // but invalidate the batch. Leave it queued for the next boundary.
        const current = waiting();
        if (drained.some((qm, index) => !isDeepStrictEqual(current[index], qm))) return [];
      }
      using writing = taken ? null : convStore.holdQueuedInputs(drained);
      const latestHuman = injectedStored.findLast(message => !message.metadata?.automation);
      persistCompletedTurnPrefix(injectedStored);
      try { await convStore.saved(convId); }
      catch (error) {
        // They are still queued, and go out again from there.
        persistedTurnMessageCount -= convStore.withdrawUnsaved(convId, injectedStored);
        throw error;
      }
      claim.stored = true;
      hadNextTurnInjections = true;
      // The footer above a human prompt is final: abort metadata stamps only
      // what follows it. The work timer runs on; the prompt arrived mid-turn.
      if (latestHuman) {
        lastCanonicalTurnAssistant = null;
        ownerInTurn = true;
        convStore.noteOwnerTurnInChain(convId);
        getSubagentNotificationRuntime(server)?.trackOwnerTurn?.(convId, latestHuman.metadata?.startedAt ?? Date.now());
      }
      convStore.removeDeliveredMessages(drained.map(message => message.id));
      for (const qm of drained) {
        if (qm.subagentNotificationId) acknowledgeSubagentNotification(qm.subagentNotificationId);
      }
      // Automated input joining a subagent's turn that nothing reports (a
      // parent's or sibling's message, a task's result): its end goes up too.
      if (!options.replyAwaited) {
        for (let index = 0; index < drained.length; index++) {
          const automation = drained[index].automation;
          if (!automation) continue;
          getSubagentNotificationRuntime(server)?.relayFollowUp?.(convId, automation, drained[index].text,
            injectedStored[index].metadata?.startedAt ?? Date.now());
        }
      }
      for (let index = 0; index < drained.length; index++) {
        const qm = drained[index];
        const storedUser = injectedStored[index];
        server.sendToSubscribers(convId, {
          type: "user_message",
          convId,
          streamSeq: convStore.nextStreamSeq(convId),
          text: storedUser.metadata?.messageId ? splitOwnerMessageId(qm.text).text : qm.text,
          startedAt: storedUser.metadata?.startedAt ?? Date.now(),
          images: imagesForEcho(qm.images),
          queueId: qm.id,
          ...(storedUser.metadata?.queuedAt !== undefined ? { queuedAt: storedUser.metadata.queuedAt } : {}),
          ...(qm.automation ? { automation: qm.automation } : {}),
          ...(storedUser.metadata?.messageId ? { messageId: storedUser.metadata.messageId } : {}),
          ...(storedUser.metadata?.replyTo ? { replyTo: storedUser.metadata.replyTo } : {}),
        });
      }
      steerRequested = hasQueuedSteer();
      preemptionsWithoutDelivery = 0;
      return apiMsgs;
    }),
    takePreemptedOutput() {
      preemptionsWithoutDelivery += 1;
      // Same salvage rule as an interrupted stream, minus empty blocks: the
      // result becomes a normal assistant message in provider replay.
      const output = partialContent.filter(block => block.type === "thinking"
        ? isPersistableThinkingBlock(block)
        : block.type === "text" && block.text.length > 0);
      partialContent.length = 0;
      return output;
    },
    onRecoveryStateUpdate() {
      // The agent invokes this again after queued next-turn messages have been
      // folded into completedMessages, closing the crash window before compact.
      persistCompletedTurnPrefix();
    },
    async compactContext(kept, reason, projectedTokens) {
      const messages = await withOlder(kept);
      const input = reason === "context_error" && (codexConversation || conv.provider === "anthropic")
        ? shortenForLostSession(messages, estimateContextTokens(messages, conv.provider) + requestOverheadTokens) : messages;
      const compacted = await performContextCompaction(input, reason, projectedTokens);
      if (compacted && input !== messages) noteShortenedHistory();
      return compacted;
    },
  });

  // ── Tool executor wrapper ─────────────────────────────────────────

  // Bounded tools retain the stream watchdog as a second line of defense.
  // Pause it only for tools such as bash that intentionally own a separate
  // long-running/background lifecycle.
  const rawExecutor = buildExecutor(toolContext, allowedToolNames);
  const executor: typeof rawExecutor = async (calls, signal?) => {
    assertToolRoute();
    if (remoteOnly) throw new Error("Local tools are unavailable on an untrusted proxy.");
    const pauseWatchdog = toolCallsRequireWatchdogPause(calls, convId);
    if (pauseWatchdog && turnIsCurrent()) convStore.pauseActivity(convId);
    try {
      const results = await rawExecutor(calls, signal);
      if (turnIsCurrent() && calls.some(call => call.name === "goal")) {
        server.sendToSubscribers(convId, { type: "goal_updated", convId, goal: conv.goal ?? null });
        broadcastConversationUpdated(server, convId);
      }
      return results;
    } finally {
      if (turnIsCurrent()) {
        if (pauseWatchdog) convStore.resumeActivity(convId);
        else convStore.touchActivity(convId);
      }
    }
  };

  // ── Run provider/agent loop ───────────────────────────────────────

  startStreamingSnapshotHeartbeat();
  mark("turn ready");

  try {
    if (contextPreparationError && liveConv.activeContext
        && needsPortableCheckpoint(liveConv.activeContext, liveConv.provider, liveConv.model, accountScope)) {
      await makeCheckpointPortable(liveConv.activeContext);
      contextPreparationError = undefined;
    }
    if (contextPreparationError) throw contextPreparationError;
    // Session providers handle their own context. Count only the prompt
    // they need to receive, including any history sent to a new session.
    const claudePlan = conv.provider === "anthropic" && !remoteOnly ? planClaudePrompt(apiMessages, workingDirectory) : null;
    const geminiPlan = conv.provider === "gemini" ? planGeminiPrompt(apiMessages, workingDirectory, geminiProxyAlias() ?? undefined, geminiProxyTrusted()) : null;
    let pendingPrompt = manualCompaction ? null
      : claudePlan ? claudePlan.pending
      : geminiPlan ? geminiPlan.pending
      : codexConversation
        ? planCodexThread(apiMessages, workingDirectory, systemPrompt, hostToolDefs(toolDefs), currentCodexThreadScope()).pending
      : null;
    if (pendingPrompt) {
      // The session plan already removed everything the destination has seen.
      // Replace only its unseen suffix, leaving its resume/fork point intact.
      const prefix = apiMessages.length - pendingPrompt.length;
      const handoff = await selectSessionHistory(pendingPrompt, prefix > 0);
      if (handoff !== pendingPrompt) {
        if (prefix > 0) originalBeforeHandoff = apiMessages;
        apiMessages = [...apiMessages.slice(0, prefix), ...handoff];
        pendingPrompt = handoff;
      }
    }
    let projectedTokens = estimateContextTokens(pendingPrompt ?? apiMessages, conv.provider) + requestOverheadTokens;
    if (!pendingPrompt
        && (!conv.activeContext || isActiveContextCompatible(conv.activeContext, conv.provider, conv.model, accountScope))) {
      projectedTokens = Math.max(conv.lastContextTokens ?? 0, projectedTokens);
      if (userMessage) {
        const latestUser = [...conv.messages].reverse().find(isHistoryMessage);
        if (latestUser?.role === "user" && conv.lastContextTokens != null) {
          projectedTokens = Math.max(
            projectedTokens,
            conv.lastContextTokens + estimateContextTokens([{
              role: "user",
              content: latestUser.content,
              metadata: latestUser.metadata,
              providerData: latestUser.providerData,
            }], conv.provider),
          );
        }
      }
    }

    const recovery = codexConversation || (claudePlan && !claudePlan.resume) || (geminiPlan && !geminiPlan.resume)
      ? shortenForLostSession(apiMessages, projectedTokens) : apiMessages;
    // A replacement for an oversized archive must succeed before opening a
    // thread. Never fall through to the original transcript on failure.
    if (recovery === apiMessages) assertBoundedContextReplay(projectedTokens, contextLimit);
    if (manualCompaction || recovery !== apiMessages) {
      const shortened = recovery !== apiMessages;
      apiMessages = await compactContextNow(recovery, manualCompaction ? "manual" : "pre_turn", projectedTokens);
      if (shortened) noteShortenedHistory();
      await syncActiveContext(apiMessages);
      convStore.markDirty(convId);
      convStore.flush(convId);
    } else if (shouldAutoCompact(projectedTokens, contextLimit)) {
      apiMessages = await performContextCompaction(await withOlder(apiMessages), "pre_turn", projectedTokens) ?? apiMessages;
      await syncActiveContext(apiMessages);
      convStore.markDirty(convId);
      convStore.flush(convId);
    }

    if (manualCompaction) {
      const endedAt = Date.now();
      outcome = {
        ok: true,
        blocks: [],
        tokens: 0,
        durationMs: endedAt - startedAt,
        endedAt,
      };
    } else {
      const result = await runAgentLoop(apiMessages, conv.provider, conv.model, callbacks, {
        system: systemPrompt,
        ...(options.takesWaitingMessages ? { drainQueuedFirst: true } : {}),
        ...(requestSurface.claudeCodeApp ? { claudeCodeApp: requestSurface.claudeCodeApp } : {}),
        signal: ac.signal,
        tools: toolDefs,
        executor: remoteOnly ? undefined : executor,
        summarizer: (name, input) => {
          const s = summarizeTool(name, input, convId);
          return s.detail || s.label;
        },
        presentationResolver: async (name, input) => {
          const presentation = appToolCallView(convId)(name, input)?.presentation
            ?? (name === "chrono" ? chronoCallPresentation(input) : await resolveToolCallPresentation(name, input, workingDirectory));
          return presentation ?? undefined;
        },
        effort: conv.effort,
        serviceTier: fastModeServiceTier(conv.fastMode),
        cyberAccessProgram,
        promptCacheKey: convId,
        tracking: { source: "conversation", conversationId: convId },
        turnSession: providerTurnSession ?? undefined,
        workingDirectory,
        queuedInput,
        getCodexWindowId: () => currentWindowId,
        accountScope,
        codexTurnId,
        codexTurnStartedAtMs: startedAt,
        state: agentState,
        streamMessageFn: streamMessageWithWatchdogRetries,
      });

      const endedAt = Date.now();
      if (conv.lastContextTokens != null && result.lastOutputTokens > 0) {
        conv.lastContextTokens += result.lastOutputTokens;
        server.sendToSubscribers(convId, {
          type: "context_update",
          convId,
          streamSeq: convStore.nextStreamSeq(convId),
          contextTokens: conv.lastContextTokens,
        });
      }
      outcome = {
        ok: true,
        blocks: result.blocks,
        tokens: result.tokens,
        durationMs: endedAt - startedAt,
        endedAt,
        ...(result.suspended ? { suspended: true } : {}),
      };

      // ── Success path: persist assistant turn ────────────────────────

      // Convert ApiMessage[] → StoredMessage[], stamp metadata on last assistant
      const storedMessages: StoredMessage[] = result.newMessages.map(m => ({
        role: m.role,
        content: m.content,
        metadata: m.metadata ?? null,
        providerData: m.providerData,
        contextTokens: m.contextTokens ?? null,
        ...(m.contextCheckpoint ? { contextCheckpoint: m.contextCheckpoint } : {}),
      }));
      const lastAssistant = [...storedMessages].reverse().find(m => m.role === "assistant");
      // A remote-only agent cannot call send_user_message. Deliver only text
      // from its final assistant entry, never tool output, thoughts or files.
      // Read the completed session's route, since /proxy may have changed.
      const gemini = lastAssistant?.providerData?.gemini;
      const needsDelivery = conv.provider === "gemini" ? gemini?.ssh && !gemini.trusted : remoteOnly;
      if (ownerChat && ownerInTurn && !result.suspended && needsDelivery
        && lastAssistant && turnIsCurrent() && !ac.signal.aborted) {
        const content = lastAssistant.content;
        const text = typeof content === "string" ? content : content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
        if (text.trim()) await deliverUserMessage({ text, paths: [], images: [] });
      }
      const interleavedMessages = interleaveTranscriptMarkers(storedMessages, transcriptMarkers);
      // A turn that finished (not one suspended in a long sleep) in a chat
      // is a work log: the owner hears only what it sent him
      // (owner-chat.ts). One that leaves his message without a message or a
      // reaction is only logged, to spot a model that forgets.
      const ownerReply = ownerChat && !result.suspended ? false : undefined;
      if (ownerReply === false && ownerLeftUnanswered(liveConv.messages.slice(0, liveConv.messages.length - persistedTurnMessageCount), interleavedMessages)) {
        log("info", `owner-chat: unanswered: ${convId} ended without a message or reaction for the owner (${conv.provider}/${conv.model})`);
      }
      if (lastAssistant) {
        lastAssistant.metadata = {
          startedAt,
          workTimerStartedAt,
          endedAt,
          model: conv.model,
          tokens: result.tokens,
          generationThroughput,
          ...(billing ? { billing } : {}),
          ...(ownerReply !== undefined ? { ownerReply } : {}),
        };
      }

      // Push the actual conversation messages — preserves the full
      // multi-turn structure (assistant → user[tool_result] → assistant → ...)
      // Interleave status markers at the correct positions so system messages
      // appear between the rounds where they actually occurred (above).
      await syncActiveContext(result.contextMessages);
      appendCompletedTurnSnapshot(interleavedMessages, true);
      conv.updatedAt = Date.now();
      // Only human input reorders the sidebar. Completion must leave automated
      // turns in place and preserve any manual reordering during the stream.
      await saveTurn();
      if (!turnIsCurrent()) return outcome;

      announced = true;
      server.sendToSubscribers(convId, {
        type: "message_complete",
        convId,
        streamSeq: convStore.nextStreamSeq(convId),
        blocks: result.blocks,
        endedAt,
        tokens: result.tokens,
        generationThroughput,
        ...(billing ? { billing } : {}),
        ...(ownerReply !== undefined ? { ownerReply } : {}),
      });

      log("info", `orchestrator: message complete for ${convId} (${result.tokens} tokens, ${result.blocks.length} blocks, ${endedAt - startedAt}ms)`);

      if (!result.suspended && conv.goal?.status === "active" && conv.goal === goalAtTurnStart) {
        const hasOutput = result.blocks.some(block => block.type === "tool_call" || (block.type === "text" && block.text.trim()));
        conv.goal.emptyTurns = hasOutput ? 0 : (conv.goal.emptyTurns ?? 0) + 1;
        if (conv.goal.emptyTurns >= 2) {
          updateGoalStatus(convId, "blocked", "Goal blocked after repeated empty responses.", "Two consecutive empty responses. Check the provider before resuming.");
        }
      }

      // Chat counts sends at delivery. A turn ending without an assistant
      // entry must not fall back to the legacy completion badge either.
      if (!ownerChat && !result.suspended && !server.hasSubscribers(convId)) {
        convStore.markUnread(convId);
      }

      // Persist and notify sidebar
      convStore.markDirty(convId);
      convStore.flush(convId);
      broadcastConversationUpdated(server, convId, undefined, false);
    }

  } catch (err) {
    // ── Error/abort path: persist salvageable state ─────────────────
    const isAbort = ac.signal.aborted;

    const staleRetriesExhausted = err instanceof StaleStreamRetriesExhaustedError;
    // A root user/lifecycle abort wins races with stale-retry exhaustion.
    const isWatchdog = isAbort
      ? ac.signal.reason === "watchdog"
      : staleRetriesExhausted;
    const isDaemonRestart = isAbort && ac.signal.reason === "daemon-restart";

    if (isWatchdog) {
      log("warn", `orchestrator: stream timed out for ${convId} (watchdog${staleRetriesExhausted ? ", retries exhausted" : ""})`);
    } else if (!isAbort) {
      const msg = err instanceof Error ? err.message : String(err);
      log("error", `orchestrator: stream error for ${convId}: ${msg}`);
      // Don't also emit a conversation-scoped `error` event here: the catch
      // path already persists and broadcasts a canonical `system_message`
      // below, and sending both makes the TUI render the same failure twice.
    } else if (isDaemonRestart) {
      log("info", `orchestrator: stream interrupted for daemon restart for ${convId}`);
    } else {
      log("info", `orchestrator: stream interrupted for ${convId}`);
    }

    const endedAt = Date.now();
    // Deleting a conversation aborts its turn and discards its job at once. If
    // it was restored (undo), perhaps with a new turn already running, this
    // turn no longer owns it and must write nothing into it.
    const supersededAtAbort = convStore.getActiveJob(convId) !== ac;
    const historyUnwindPendingAtAbort = supersededAtAbort || convStore.isHistoryUnwindPending(convId, ac);
    const affectedGoal = isAbort && !isWatchdog ? activeGoalAtAbort : goalAtTurnStart;
    if (conv.goal?.status === "active" && conv.goal === affectedGoal
        && !isDaemonRestart && !getDaemonShutdownMode() && !historyUnwindPendingAtAbort) {
      updateGoalStatus(convId, isAbort && !isWatchdog ? "paused" : "blocked",
        isAbort && !isWatchdog ? "Goal paused." : "Goal blocked by a turn error.",
        isAbort && !isWatchdog ? "Interrupted. Resume explicitly to continue." : String(err));
    }

    // Persist any completed round not already committed by onRoundComplete,
    // interleaving retry markers at the correct positions. A targeted unwind owns
    // the replacement transaction and must never race a newly durable suffix.
    const completedStored: StoredMessage[] = agentState.completedMessages.map(m => ({
      role: m.role,
      content: m.content,
      metadata: m.metadata ?? null,
      providerData: m.providerData,
      contextTokens: m.contextTokens ?? null,
      ...(m.contextCheckpoint ? { contextCheckpoint: m.contextCheckpoint } : {}),
    }));
    const interleavedCompleted = interleaveTranscriptMarkers(completedStored, transcriptMarkers);
    if (!historyUnwindPendingAtAbort) appendCompletedTurnSnapshot(interleavedCompleted);

    // Completed tool rounds were appended before the next provider invocation.
    // Stamp the actual canonical object (not the fresh recovery clone above) so
    // abort metadata is retained even when the append delta is empty.
    let completedAssistantMetadataChanged = false;
    if (!historyUnwindPendingAtAbort) {
      const hasCompletedAssistant = interleavedCompleted.some(message => message.role === "assistant");
      const canonicalAssistant = lastCanonicalTurnAssistant as StoredMessage | null;
      if (hasCompletedAssistant && canonicalAssistant?.role === "assistant") {
        canonicalAssistant.metadata = {
          ...(canonicalAssistant.metadata?.subagentTaskResult === false ? { subagentTaskResult: false } : {}),
          startedAt,
          workTimerStartedAt,
          endedAt,
          model: conv.model,
          tokens: agentState.tokens,
          generationThroughput,
          ...(billing ? { billing } : {}),
        };
        completedAssistantMetadataChanged = true;
      }
    }

    // Persist the in-flight partial response (current round's streamed content),
    // dropping empty thinking placeholders while keeping non-empty reasoning text.
    // A turn the provider keeps running is shown in full when picked up again.
    if (isDetachedTurnError(err)) partialContent.length = 0;
    const safeContent = partialContent.filter(b => {
      if (b.type === "thinking") return isPersistableThinkingBlock(b);
      return true;
    });
    const hasContent = safeContent.some(b =>
      (b.type === "text" && b.text) || (b.type === "thinking" && b.thinking)
    );
    // Convert safe content to display blocks for the TUI.
    // Start with blocks from fully completed rounds (already persisted via
    // completedMessages above), then append any salvageable in-flight content.
    const partialBlocks: import("./messages").Block[] = safeContent
      .filter(b => (b.type === "text" && b.text) || (b.type === "thinking" && b.thinking))
      .map(b => {
        if (b.type === "thinking") return { type: "thinking" as const, text: b.thinking };
        if (b.type === "text") return { type: "text" as const, text: b.text };
        return { type: "text" as const, text: "" };
      });
    abortPersistedBlocks = [...agentState.completedBlocks, ...partialBlocks];

    const canAdvanceExistingContext = conv.activeContext != null
      && isActiveContextCompatible(conv.activeContext, conv.provider, conv.model, accountScope);
    if (!supersededAtAbort && (canAdvanceExistingContext || compactionsThisTurn > 0)) {
      const recoveredContext = [...agentState.contextMessages];
      if (hasContent) {
        recoveredContext.push({ role: "assistant", content: safeContent });
      }
      await syncActiveContext(recoveredContext);
    }

    const outcomeError = isWatchdog
      ? staleRetriesExhausted
        ? `✗ ${err.message}`
        : "✗ Timed out (stale stream)"
      : isDaemonRestart
        ? "✗ Daemon restarted"
        : isAbort
          ? "✗ Interrupted"
          : `✗ ${err instanceof Error ? err.message : String(err)}`;

    if (!historyUnwindPendingAtAbort && turnIsCurrent()) {
      const salvageTail: StoredMessage[] = [];
      if (hasContent) {
        salvageTail.push({
          role: "assistant",
          content: safeContent,
          metadata: {
            startedAt,
            workTimerStartedAt,
            endedAt,
            model: conv.model,
            tokens: agentState.tokens,
            generationThroughput,
            ...(billing ? { billing } : {}),
          },
          providerData: undefined,
        });
      }
      // The turn's times and model, so the chat shows the error like the reply it replaced (docs/owner-chat.md).
      const outcomeMetadata = createMessageMetadata(startedAt, conv.model, { endedAt });
      salvageTail.push({ role: "system", content: outcomeError, metadata: outcomeMetadata });
      if (!convStore.appendMessages(convId, salvageTail, { updatedAt: endedAt })) {
        throw new Error(`Conversation ${convId} disappeared while committing interrupted stream recovery`);
      }
      // The save finds the stamped message by its metadata and writes from there.
      if (completedAssistantMetadataChanged) convStore.markDirty(convId);
      server.sendToSubscribers(convId, {
        type: "system_message",
        convId,
        streamSeq: convStore.nextStreamSeq(convId),
        text: outcomeError,
        color: "error",
        metadata: outcomeMetadata,
      });
    }

    outcome = {
      ok: false,
      blocks: abortPersistedBlocks ?? [...agentState.completedBlocks],
      tokens: agentState.tokens,
      durationMs: endedAt - startedAt,
      endedAt,
      error: outcomeError,
      aborted: isAbort || isWatchdog,
      watchdog: isWatchdog,
      daemonRestart: isDaemonRestart,
      ...(err instanceof UsageLimitedError ? { limited: { resetAt: err.resetAt } } : {}),
    };
  } finally {
    if (providerTurnSession) {
      try {
        // Ordinary successful turns may park OpenAI's websocket briefly for
        // reuse. A long Chrono sleep/wait is not an idle live turn: tear
        // down the physical transport now and establish a fresh one on replay.
        if (outcome?.ok && !outcome.suspended) await providerTurnSession.close();
        else if (providerTurnSession.destroy) await providerTurnSession.destroy();
        else await providerTurnSession.close();
      } catch (err) {
        log("warn", `orchestrator: provider turn-session cleanup failed for ${convId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    stopStreamingSnapshotHeartbeat();
    unsubscribeConnectivity();
    // What changed since (a goal, unread) is saved below, and not waited for.
    if (!announced) await saveTurn();
    if (convStore.getActiveJob(convId) !== ac) {
      // Deleted mid-turn (see supersededAtAbort): the conversation's streaming
      // state, queue, job and notifications now belong to nobody or to a newer
      // turn after an undo. Release only what this turn itself holds.
      convStore.clearActiveSteerHandler(convId, steerTurn);
      for (const unsubscribe of queuedInputSubscriptions) unsubscribe();
      queuedInputSubscriptions.clear();
      ext.onComplete();
      // eslint-disable-next-line no-unsafe-finally
      return outcome ?? buildErrorOutcome("Assistant turn ended without an outcome.");
    }
    if (connectionWaitShown) {
      connectionWaitShown = false;
      convStore.setConnectionWaitStartedAt(convId, null);
      server.sendToSubscribers(convId, { type: "connection_wait_status", convId, streamSeq: convStore.nextStreamSeq(convId), active: false });
    }
    // Decide whether the conversation remains active before clearing this turn's
    // job. The daemon owns both queues and goal continuations, so clients no
    // longer need to guess whether a streaming=false update is only transient.
    const shutdownMode = getDaemonShutdownMode();
    // A replaced goal must not inherit a sleep requested by the old turn.
    // Ordinary sleeps still remain suspended until their original wake.
    if (!shutdownMode && outcome?.suspended && conv.goal?.status === "active" && conv.goal !== goalAtTurnStart) {
      if (cancelDeferredChronoSleep(convId)) broadcastConversationHistoryUpdated(server, convId);
      outcome.suspended = false;
    }
    // A turn suspended in a long sleep or wait has not ended: all
    // message-end input waits for the turn that resumes it.
    const queuedSuccessors = () => convStore.getQueuedMessages(convId, { forDispatch: true })
      .filter(entry => !outcome?.suspended || !convStore.waitsForTurnEnd(entry));
    const allQueued = shutdownMode ? [] : queuedSuccessors();
    let shouldContinueGoal = false;
    if (shutdownMode) {
      convStore.clearGoalContinuationAfterStream(convId);
      log("info", `orchestrator: preserved queued messages for ${convId} during daemon ${shutdownMode}`);
    } else if (allQueued.length === 0) {
      const resumeRequestedAfterStream = convStore.consumeGoalContinuationAfterStream(convId);
      shouldContinueGoal = conv.goal?.status === "active"
        && !outcome?.suspended && (!manualCompaction || resumeRequestedAfterStream)
        && (resumeRequestedAfterStream || (outcome?.ok === true && !outcome.aborted));
    }
    const streamChainContinues = allQueued.length > 0 || shouldContinueGoal;
    if (streamChainContinues) {
      convStore.beginStreamHandoff(convId);
    }
    const successorHandoffToken = convStore.getStreamHandoffToken(convId);

    const stoppedStreamSeq = convStore.nextStreamSeq(convId);
    const streamStopReason: StreamingStopReason | undefined = ac.signal.aborted && ac.signal.reason === "daemon-restart"
      ? "daemon-restart"
      : outcome?.suspended
        ? "suspended"
        : undefined;
    const publishedStopReason: StreamingStopReason | undefined = streamChainContinues
      ? "handoff"
      : streamStopReason;
    // The chain is over and the owner is waiting on it: it took in their own
    // message, and it ended rather than being stopped (a watchdog timeout still
    // leaves the conversation waiting for them). Read before clearActiveJob
    // ends the chain's record.
    const ownerTurnFinished = publishedStopReason === undefined
      && convStore.hasOwnerTurnInChain(convId)
      && (!outcome?.aborted || outcome.watchdog === true);
    convStore.clearActiveSteerHandler(convId, steerTurn);
    for (const unsubscribe of queuedInputSubscriptions) unsubscribe();
    queuedInputSubscriptions.clear();
    convStore.clearActiveJob(convId, ac);
    convStore.clearCurrentStreamingBlocks(convId);
    convStore.resetChunkCounter(convId);
    // The turn, not whichever producer started it, owns subagent completion: after
    // a restart the child's turn may be a queued message admitted into an adopted
    // Claude Code process, which no starter callback follows. The runtime settles,
    // clears the parent's task and delivers; starters completing again are no-ops.
    if (outcome && !manualCompaction && !outcome.suspended && !(outcome.aborted && outcome.daemonRestart)) {
      const notifications = getSubagentNotificationRuntime(server);
      if (notifications) notifications.complete(convId, outcome);
      else settlePendingSubagentNotifications(convId, outcome);
    }
    // Starters completing again are no-ops. Set after the call above, before
    // the queued successors below: a restart can interrupt one of those, and
    // its record must stay running for the replay to report.
    if (outcome) outcome.notificationsSettled = true;
    if (interruptedSleep) completeDeferredChronoSleepResume(interruptedSleep);
    // Before the successors below: a goal continuation doesn't start while a sleep is pending.
    if (options.resumesChronoSleep) completeDeferredChronoSleepResume(options.resumesChronoSleep);
    // unwindTo persists a small truncation overlay after this finalizer stops.
    // Saving the interrupted suffix here would be both obsolete and a full-file
    // rewrite on the unwind critical path.
    const historyUnwindPending = convStore.isHistoryUnwindPending(convId, ac);
    let historySent: Promise<void> | undefined;
    if (!historyUnwindPending) {
      convStore.markDirty(convId);
      convStore.flush(convId);

      server.sendToSubscribers(convId, {
        type: "streaming_stopped",
        convId,
        streamSeq: stoppedStreamSeq,
        ...(publishedStopReason ? { reason: publishedStopReason } : {}),
        persistedBlocks: abortPersistedBlocks,
      });
      // During a handoff getSummary remains streaming=true. The final turn in
      // the chain is the only one that publishes streaming=false/unread=true.
      broadcastConversationUpdated(server, convId, publishedStopReason, ownerTurnFinished, { ownerTurnFailed: outcome?.ok === false && !outcome.aborted });

      // Reconcile clients after multi-round/marker/queued-turn event streams from
      // the canonical committed ordering. Paginated clients receive the bounded
      // durable projection; only compatibility clients require a full rebuild.
      if (agentState.completedMessages.length > 0 || transcriptMarkers.length > 0 || hadNextTurnInjections) {
        historySent = sendNewestHistory(server, convId, shutdownMode !== null);
      }
    } else {
      // Preserve the stream lifecycle for diagnostics and clients that clear
      // spinners on stop, without publishing the suffix the targeted unwind is
      // about to discard.
      server.sendToSubscribers(convId, {
        type: "streaming_stopped",
        convId,
        streamSeq: stoppedStreamSeq,
        reason: "unwind",
      });
    }

    if (hadGoalAtStart || conv.goal) {
      server.sendToSubscribers(convId, { type: "goal_updated", convId, goal: conv.goal ?? null });
    }

    ext.onComplete();
    if (outcome) {
      notifyAssistantTurnEnded({
        convId,
        promptStartedAt: turnPromptStartedAt,
        ok: outcome.ok,
        blocks: outcome.blocks,
        tokens: outcome.tokens,
        durationMs: outcome.durationMs,
        error: outcome.error,
        aborted: outcome.aborted,
        daemonRestart: outcome.daemonRestart,
        suspended: outcome.suspended,
        manualCompaction,
        ...(billing ? { billing } : {}),
        ...(outcome.limited ? { limited: outcome.limited } : {}),
        turnBlocks: [...turnShownBefore, ...outcome.blocks],
      });
    }
    // Releases (or, when aborted, cancels) a daemon restart this turn requested.
    if (!shutdownMode) noteRequestedRestartTurnEnded(convId, outcome?.aborted === true);

    const settleFailedStreamHandoff = () => {
      // A successor can fail preflight before setActiveJob atomically replaces
      // the handoff marker. In that case publish the real terminal state now.
      if (!successorHandoffToken || convStore.getStreamHandoffToken(convId) !== successorHandoffToken) return;
      convStore.clearStreamHandoff(convId);
      broadcastConversationUpdated(server, convId);
    };

    // Start the first remaining queued message as a new turn. "next-turn"
    // messages that arrived too late join message-end messages here. The entry
    // remains durable until the successor persists its user message.
    if (allQueued.length > 0) {
      let first: QueuedMessage | undefined = allQueued[0];
      // Await to keep queued turns in one promise. The private handoff option
      // is intentionally unavailable to ordinary callers.
      let queuedOk = false;
      try {
        // A swap already saving when the turn ended can change the head.
        // Keep the handoff reserved until the writer accepts or refuses it.
        let pending;
        while (first && (pending = convStore.queuedMessageEdit(first.id))) {
          await pending.catch(() => {});
          first = !getDaemonShutdownMode() && convStore.getStreamHandoffToken(convId) === successorHandoffToken
            ? queuedSuccessors()[0] : undefined;
        }
        if (first) {
          log("info", `orchestrator: draining queued message: "${first.text.slice(0, 50)}"`);
          queuedOk = (await orchestrateAssistantTurn(server, null, undefined, convId, Date.now(), ext, {
            userMessage: { text: first.text, images: first.images },
            ...(first.subagentMaxDepth !== undefined ? { subagentMaxDepth: first.subagentMaxDepth } : {}),
            subagentNotificationId: first.subagentNotificationId,
            queueEntryId: first.id,
            automation: first.automation,
            streamChainHandoff: true,
            ...(isOwnerPrompt(first.text, { automation: first.automation }) ? { takesWaitingMessages: true } : {}),
          })).ok;
        }
      } catch (err) {
        // A throwing successor preflight must not replace this turn's outcome
        // or leave its handoff marker holding the conversation "streaming".
        log("error", `orchestrator: queued turn failed to start for ${convId}: ${err instanceof Error ? err.message : String(err)}`);
      }
      // A successful queued worker may have installed its own continuation
      // handoff. Clear only a marker left unconsumed by failed preflight.
      if (!queuedOk && !convStore.getActiveJob(convId)) settleFailedStreamHandoff();
    } else if (shouldContinueGoal) {
      queueMicrotask(() => {
        if (convStore.getStreamHandoffToken(convId) !== successorHandoffToken) return;
        void orchestrateGoalContinuation(server, convId, ext).catch((err) => {
          log("error", `orchestrator: goal continuation failed for ${convId}: ${err instanceof Error ? err.message : String(err)}`);
          settleFailedStreamHandoff();
        });
      });
    }
    await historySent;
  }

  return outcome ?? buildErrorOutcome("Assistant turn ended without an outcome.");
}
