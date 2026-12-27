/**
 * In-flight stream tracking.
 *
 * Manages the runtime state of active streams: abort controllers,
 * accumulated display blocks (for late-joining clients), throttled
 * activity counters, and startedAt timestamps.
 *
 * This is ephemeral runtime state — nothing here is persisted.
 * Conversation data and persistence live in conversations.ts.
 */

import type { Block, GenerationThroughput } from "./messages";
import type { ActiveToolBackgrounder, ActiveToolBackgroundReason } from "./tools/types";

// ── State ───────────────────────────────────────────────────────────

const activeJobs = new Map<string, AbortController>();
export type ConversationJobKind = "assistant" | "maintenance";
const activeJobKinds = new Map<string, ConversationJobKind>();
/** Conversations reserved for preflight or handing a completed turn to a daemon-owned continuation. */
const streamHandoffs = new Map<string, { token: symbol; turnId: string; startedAt?: number }>();
/** Stable across restart replays. Unlike an app's turn_result id, this never reuses a prompt timestamp. */
const streamTurnIds = new Map<string, string>();
/** Conversations whose current turn chain took in a message the owner wrote themselves. */
const ownerTurnChains = new Set<string>();
/** Active model turns, including the cold handoffs of previously interrupted turns. */
const restartRecoverableJobs = new Set<string>();
const chunkCounters = new Map<string, number>();
/** Current in-flight assistant blocks for late-joining clients. */
const streamingBlocks = new Map<string, Block[]>();
/** Canonical block count in structurally completed rounds of the active turn. */
const streamingCommittedBlockCounts = new Map<string, number>();
/** Those blocks themselves, for catching an app client up with the turn (turn_catchup). */
const streamingCommittedBlocks = new Map<string, Block[]>();
/**
 * The turn an assistant job runs: its identity (turn_result.turnId) and the
 * blocks an earlier job of the same turn showed (one a daemon restart cut off).
 */
const streamingTurns = new Map<string, { turnId: string; prefix: Block[] }>();
/** Exact canonical message count observed by the active partial accumulator. */
const streamingCommittedMessageCounts = new Map<string, number>();
/** Whether the current provider response still has a non-canonical partial tail. */
const streamingPendingAssistantOpen = new Set<string>();
/** Original startedAt timestamp per streaming job (for late-joining clients). */
const streamingStartedAt = new Map<string, number>();
/**
 * Work timer origin of the running turn chain. It survives handoffs to queued
 * turns and goal continuations, and ends with the chain: the next turn that
 * starts from idle starts its own timer.
 */
const streamingWorkTimerStartedAt = new Map<string, number>();
/** Accumulated output token count per streaming job (for late-joining clients). */
const streamingTokens = new Map<string, number>();
const streamingGenerationThroughput = new Map<string, GenerationThroughput>();
/** Context compaction currently shown to clients. */
const contextCompactionStartedAt = new Map<string, number>();
const connectionWaitStartedAt = new Map<string, number>();
const connectionWaitLabels = new Map<string, string>();
/** Monotonic event sequence per active stream, used by clients to diagnose missed IPC events. */
const streamSequences = new Map<string, number>();
/** Continuations explicitly requested while a stream was already active. */
const pendingGoalContinuations = new Set<string>();
/** Last meaningful activity timestamp per streaming job (for stale stream detection). */
const lastActivityAt = new Map<string, number>();
/** Streams paused from staleness tracking (e.g. during tool execution). */
const pausedStreams = new Set<string>();
/** Currently executing tool call that can be manually backgrounded by the user. */
const activeToolBackgrounders = new Map<string, ActiveToolBackgrounder>();
/** Active turn's reaction to newly queued user steering (instant steering). */
const activeSteerHandlers = new Map<string, () => void>();
interface PendingHistoryUnwind {
  operationId: string;
  controller: AbortController | null;
}

/** Exact stream/mutation owner whose transient suffix is being superseded. */
const pendingHistoryUnwinds = new Map<string, PendingHistoryUnwind>();

const CHUNK_ACTIVITY_INTERVAL = 5;

let idleListener: ((convId: string) => void) | null = null;
let runStateListener: ((convId: string) => void) | null = null;
let liveChangeListener: ((convId: string) => void) | null = null;

/** Called whenever what a late joiner's snapshot would show changes: live blocks or status rows. */
export function setLiveChangeListener(listener: ((convId: string) => void) | null): void {
  liveChangeListener = listener;
}

/** Called whenever a conversation's job or handoff starts or ends. */
export function setRunStateListener(listener: ((convId: string) => void) | null): void {
  runStateListener = listener;
}

/** Called when a conversation stops streaming: its turn chain ended, or an unwind released it. */
export function setStreamingIdleListener(listener: ((convId: string) => void) | null): void {
  idleListener = listener;
}

function notifyIfIdle(convId: string, wasBusy: boolean): void {
  if (wasBusy && !isStreaming(convId) && !pendingHistoryUnwinds.has(convId)) idleListener?.(convId);
}

/**
 * How long a stream can be inactive before the watchdog considers it stale.
 *
 * This is deliberately longer than provider-level stream idle timeouts. OpenAI's
 * Codex transport defaults to 5 minutes of provider idle time before it retries
 * or fails a stream; if the app watchdog uses the same window it can abort a
 * legitimate long-thinking provider round before the provider's own recovery
 * path gets a chance to run.
 */
export const STALE_STREAM_TIMEOUT = 15 * 60 * 1000; // 15 minutes

// ── Active jobs (abort controllers for in-flight streams) ───────────

/**
 * User-visible conversation activity spans both provider work and daemon-owned
 * handoffs to queued turns and goal continuations. Keeping the handoff in this
 * canonical runtime state prevents clients from observing a false idle state.
 */
export function isStreaming(convId: string): boolean {
  return activeJobs.has(convId) || streamHandoffs.has(convId);
}

/** Conversations streaming now (isStreaming). */
export function listStreamingConversationIds(): string[] {
  return [...new Set([...activeJobs.keys(), ...streamHandoffs.keys()])];
}

/** True only while a completed turn is being handed to its immediate successor. */
export function isStreamHandoffActive(convId: string): boolean {
  return streamHandoffs.has(convId);
}

/** Identity prevents a cancelled preflight from consuming a newer handoff. */
export function getStreamHandoffToken(convId: string): symbol | undefined {
  return streamHandoffs.get(convId)?.token;
}

export function getStreamTurnId(convId: string): string | undefined {
  return streamTurnIds.get(convId) ?? streamHandoffs.get(convId)?.turnId;
}

/** Legacy Stop can name a direct prompt before it starts, but not an unknown successor. */
export function getHandoffStartedAt(convId: string): number | undefined {
  return streamHandoffs.get(convId)?.startedAt;
}

/** Forget the per-chain records once the chain is over (or before a new one starts). */
function endTurnChain(convId: string): void {
  ownerTurnChains.delete(convId);
  streamingWorkTimerStartedAt.delete(convId);
}

export function beginStreamHandoff(convId: string): void {
  if (!isStreaming(convId)) endTurnChain(convId);
  streamHandoffs.set(convId, { token: Symbol("stream-handoff"), turnId: crypto.randomUUID() });
  runStateListener?.(convId);
}

/**
 * Atomically reserve an idle conversation for a turn that has not installed
 * its AbortController yet. JavaScript execution is synchronous between the
 * occupancy check and marker write, so competing daemon entry points cannot
 * both pass preflight and later race at setActiveJob().
 */
export function tryBeginStreamHandoff(convId: string, startedAt?: number, replayTurnId?: string): symbol | undefined {
  if (isStreaming(convId)) return undefined;
  endTurnChain(convId);
  const token = Symbol("stream-handoff");
  streamHandoffs.set(convId, { token, turnId: replayTurnId ?? crypto.randomUUID(), startedAt });
  runStateListener?.(convId);
  return token;
}

export function clearStreamHandoff(convId: string): void {
  const wasBusy = streamHandoffs.delete(convId);
  if (!isStreaming(convId)) endTurnChain(convId);
  if (wasBusy && !activeJobs.has(convId)) cancelRestartRecovery(convId);
  if (wasBusy) runStateListener?.(convId);
  notifyIfIdle(convId, wasBusy);
}

/**
 * Record that the running turn chain (a turn plus the queued turns and goal
 * continuations handed off from it) took in the owner's own message. The flag
 * lives until the chain ends; a chain made only of automated prompts never
 * sets it.
 */
export function noteOwnerTurnInChain(convId: string): void {
  if (isStreaming(convId)) ownerTurnChains.add(convId);
}

export function hasOwnerTurnInChain(convId: string): boolean {
  return ownerTurnChains.has(convId);
}

let restartRecoverableJobsListener: ((convIds: string[]) => void) | null = null;

/** Told whenever the set of replayable running turns changes (the live-turns journal). */
export function setRestartRecoverableJobsListener(listener: ((convIds: string[]) => void) | null): void {
  restartRecoverableJobsListener = listener;
}

/** A second crash can interrupt startup while the transcript is loading.
 * Include only reserved replays, never a fresh send still in preflight. */
export function journalReplayHandoffs(ids: readonly string[]): void {
  const prior = restartRecoverableJobs.size;
  for (const id of ids) if (streamHandoffs.has(id)) restartRecoverableJobs.add(id);
  noteRestartRecoverableJobs(restartRecoverableJobs.size !== prior);
}

export function refreshRestartRecoverableJobs(): void {
  restartRecoverableJobsListener?.([...restartRecoverableJobs]);
}

function noteRestartRecoverableJobs(changed: boolean): void {
  if (changed) refreshRestartRecoverableJobs();
}

export function setActiveJob(
  convId: string,
  ac: AbortController,
  startedAt: number,
  restartRecoverable = true,
  kind: ConversationJobKind = restartRecoverable ? "assistant" : "maintenance",
): void {
  // Replacing the handoff marker and installing the next active job happen in
  // one synchronous operation, so summaries remain continuously streaming.
  streamTurnIds.set(convId, streamHandoffs.get(convId)?.turnId ?? crypto.randomUUID());
  streamHandoffs.delete(convId);
  activeJobs.set(convId, ac);
  activeJobKinds.set(convId, kind);
  const wasRecoverable = restartRecoverableJobs.has(convId);
  // Stop takes effect before a provider finishes unwinding. Keep waiting for
  // cleanup, but neither the live journal nor graceful restart may revive it.
  if (ac.signal.aborted && ac.signal.reason !== "daemon-restart") restartRecoverable = false;
  if (restartRecoverable) {
    restartRecoverableJobs.add(convId);
    ac.signal.addEventListener("abort", () => {
      if (ac.signal.reason !== "daemon-restart" && activeJobs.get(convId) === ac) {
        noteRestartRecoverableJobs(restartRecoverableJobs.delete(convId));
      }
    }, { once: true });
  } else restartRecoverableJobs.delete(convId);
  noteRestartRecoverableJobs(wasRecoverable || restartRecoverable);
  streamingStartedAt.set(convId, startedAt);
  if (kind === "assistant") {
    streamingPendingAssistantOpen.add(convId);
    streamSequences.set(convId, 0);
  } else {
    streamingPendingAssistantOpen.delete(convId);
    streamSequences.delete(convId);
  }
  lastActivityAt.set(convId, startedAt);
  runStateListener?.(convId);
}

export function getActiveJob(convId: string): AbortController | undefined {
  return activeJobs.get(convId);
}

export function getActiveJobKind(convId: string): ConversationJobKind | undefined {
  return activeJobKinds.get(convId);
}

export function requestHistoryUnwind(
  convId: string,
  operationId: string,
  controller: AbortController | null,
): boolean {
  if (pendingHistoryUnwinds.has(convId)) return false;
  pendingHistoryUnwinds.set(convId, { operationId, controller });
  return true;
}

export function isHistoryUnwindPending(convId: string, controller?: AbortController): boolean {
  const pending = pendingHistoryUnwinds.get(convId);
  return pending !== undefined && (controller === undefined || pending.controller === controller);
}

export function clearHistoryUnwindPending(convId: string, operationId?: string): void {
  const pending = pendingHistoryUnwinds.get(convId);
  if (!pending || (operationId !== undefined && pending.operationId !== operationId)) return;
  pendingHistoryUnwinds.delete(convId);
  notifyIfIdle(convId, true);
}

/** A Stop can follow the shutdown abort, whose signal reason cannot be changed. */
export function cancelRestartRecovery(convId: string): void {
  noteRestartRecoverableJobs(restartRecoverableJobs.delete(convId));
}

export function isRestartRecoverableJob(convId: string): boolean {
  return activeJobs.has(convId) && restartRecoverableJobs.has(convId);
}

/** Clear a conversation's job; with `owner`, only while that job is still the active one. */
export function clearActiveJob(convId: string, owner?: AbortController): void {
  if (owner && activeJobs.get(convId) !== owner) return;
  const wasBusy = activeJobs.delete(convId);
  activeJobKinds.delete(convId);
  noteRestartRecoverableJobs(restartRecoverableJobs.delete(convId));
  streamingBlocks.delete(convId);
  streamTurnIds.delete(convId);
  streamingStartedAt.delete(convId);
  streamingTokens.delete(convId);
  streamingGenerationThroughput.delete(convId);
  contextCompactionStartedAt.delete(convId);
  connectionWaitStartedAt.delete(convId);
  connectionWaitLabels.delete(convId);
  streamSequences.delete(convId);
  streamingCommittedBlockCounts.delete(convId);
  streamingCommittedBlocks.delete(convId);
  streamingTurns.delete(convId);
  streamingCommittedMessageCounts.delete(convId);
  streamingPendingAssistantOpen.delete(convId);
  lastActivityAt.delete(convId);
  pausedStreams.delete(convId);
  activeToolBackgrounders.delete(convId);
  if (!isStreaming(convId)) endTurnChain(convId);
  if (wasBusy) runStateListener?.(convId);
  notifyIfIdle(convId, wasBusy);
}

export function setStreamingWorkTimerStartedAt(convId: string, startedAt: number): void {
  streamingWorkTimerStartedAt.set(convId, startedAt);
}

export function getStreamingWorkTimerStartedAt(convId: string): number | undefined {
  return streamingWorkTimerStartedAt.get(convId);
}

// ── Active backgroundable tool calls ─────────────────────────────────

export type BackgroundActiveToolResult = "backgrounded" | "none" | "already-settled";

export function setActiveToolBackgrounder(convId: string, backgrounder: ActiveToolBackgrounder): void {
  activeToolBackgrounders.set(convId, backgrounder);
}

export function clearActiveToolBackgrounder(convId: string, backgrounder?: ActiveToolBackgrounder): void {
  if (backgrounder && activeToolBackgrounders.get(convId) !== backgrounder) return;
  activeToolBackgrounders.delete(convId);
}

/** Name of the running tool a steer would move to the background, if any. */
export function getActiveBackgroundableToolName(convId: string): string | null {
  return activeToolBackgrounders.get(convId)?.toolName ?? null;
}

export function backgroundActiveTool(
  convId: string,
  reason: ActiveToolBackgroundReason = "manual",
): BackgroundActiveToolResult {
  const backgrounder = activeToolBackgrounders.get(convId);
  if (!backgrounder) return "none";
  return backgrounder.background(reason) ? "backgrounded" : "already-settled";
}

// ── Instant steering ─────────────────────────────────────────────────

export function setActiveSteerHandler(convId: string, handler: () => void): void {
  activeSteerHandlers.set(convId, handler);
}

export function clearActiveSteerHandler(convId: string, handler: () => void): void {
  if (activeSteerHandlers.get(convId) === handler) activeSteerHandlers.delete(convId);
}

/** Let the active turn yield to user steering that was just queued for it. */
export function steerActiveTurn(convId: string): void {
  activeSteerHandlers.get(convId)?.();
}

export function getStreamingStartedAt(convId: string): number | undefined {
  return streamingStartedAt.get(convId);
}

// ── Streaming token count (for late-joining clients) ──────────────

/** Update the accumulated output token count for an in-flight stream. */
export function setStreamingTokens(convId: string, tokens: number): void {
  streamingTokens.set(convId, tokens);
}

/** Get the accumulated output token count for an in-flight stream. */
export function getStreamingTokens(convId: string): number {
  return streamingTokens.get(convId) ?? 0;
}

export function setStreamingGenerationThroughput(convId: string, throughput: GenerationThroughput | undefined): void {
  if (throughput) streamingGenerationThroughput.set(convId, throughput);
  else streamingGenerationThroughput.delete(convId);
}

export function getStreamingGenerationThroughput(convId: string): GenerationThroughput | undefined {
  return streamingGenerationThroughput.get(convId);
}

export function setContextCompactionStartedAt(convId: string, startedAt: number | null): void {
  liveChangeListener?.(convId);
  if (startedAt == null) contextCompactionStartedAt.delete(convId);
  else if (activeJobs.has(convId)) contextCompactionStartedAt.set(convId, startedAt);
}

export function getContextCompactionStartedAt(convId: string): number | undefined {
  return contextCompactionStartedAt.get(convId);
}

/** When the active turn started waiting for the network (see network-wait.ts). */
export function setConnectionWaitStartedAt(convId: string, startedAt: number | null, label?: string): void {
  liveChangeListener?.(convId);
  if (startedAt == null || !label) connectionWaitLabels.delete(convId);
  else connectionWaitLabels.set(convId, label);
  if (startedAt == null) connectionWaitStartedAt.delete(convId);
  else if (activeJobs.has(convId)) connectionWaitStartedAt.set(convId, startedAt);
}

export function getConnectionWaitStartedAt(convId: string): number | undefined {
  return connectionWaitStartedAt.get(convId);
}

export function getConnectionWaitLabel(convId: string): string | undefined {
  return connectionWaitLabels.get(convId);
}

// ── Streaming event sequence numbers (diagnostics) ─────────────────

/** Increment and return the stream event sequence for an active conversation. */
export function nextStreamSeq(convId: string): number {
  const next = (streamSequences.get(convId) ?? 0) + 1;
  streamSequences.set(convId, next);
  return next;
}

/** Return the current stream event sequence without incrementing it. */
export function getStreamSeq(convId: string): number {
  return streamSequences.get(convId) ?? 0;
}

// ── Activity tracking (for stale stream detection) ──────────────────

/** Record meaningful activity (including hidden tool-input progress, chunks,
 * completed tool calls/results, and retries), not just renderable output. */
export function touchActivity(convId: string): void {
  if (activeJobs.has(convId)) lastActivityAt.set(convId, Date.now());
}

/**
 * Pause staleness tracking for a stream (e.g. during tool execution).
 * The watchdog ignores paused streams entirely — tools can run for hours.
 */
export function pauseActivity(convId: string): void {
  if (activeJobs.has(convId)) pausedStreams.add(convId);
}

/**
 * Resume staleness tracking for a stream (e.g. after tool execution).
 * Resets the activity clock so the stream gets a fresh window.
 */
export function resumeActivity(convId: string): void {
  pausedStreams.delete(convId);
  if (activeJobs.has(convId)) lastActivityAt.set(convId, Date.now());
}

/**
 * Return all streams that have been inactive for longer than STALE_STREAM_TIMEOUT.
 * Skips paused streams (tool execution in progress).
 * Returns [convId, AbortController, inactiveMs][] for the watchdog to act on.
 */
export function getStaleStreams(): Array<[string, AbortController, number]> {
  const now = Date.now();
  const stale: Array<[string, AbortController, number]> = [];
  for (const [convId, ac] of activeJobs) {
    if (pausedStreams.has(convId)) continue; // tools running — not our business
    const last = lastActivityAt.get(convId) ?? 0;
    const inactive = now - last;
    if (inactive >= STALE_STREAM_TIMEOUT) {
      stale.push([convId, ac, inactive]);
    }
  }
  return stale;
}

// ── Chunk counting (for periodic activity updates) ────────────────

/**
 * Track chunk count. Returns true when the count crosses the
 * activity-update threshold.
 */
export function onChunk(convId: string): boolean {
  const count = (chunkCounters.get(convId) ?? 0) + 1;
  chunkCounters.set(convId, count);
  if (count >= CHUNK_ACTIVITY_INTERVAL) {
    chunkCounters.set(convId, 0);
    return true;
  }
  return false;
}

/** Reset chunk counter (call on block boundaries / message complete). */
export function resetChunkCounter(convId: string): void {
  chunkCounters.delete(convId);
}

// ── Late-join streaming display state ───────────────────────────────

/** Initialize all transient streaming state for a new stream or retry. */
export function initStreamingState(convId: string): void {
  streamingBlocks.set(convId, []);
  streamingCommittedBlockCounts.set(convId, 0);
  streamingCommittedBlocks.set(convId, []);
  streamingPendingAssistantOpen.add(convId);
  liveChangeListener?.(convId);
}

/** Get the current in-flight assistant blocks for a late-joining client. */
export function getCurrentStreamingBlocks(convId: string): Block[] | undefined {
  return streamingBlocks.get(convId);
}

/** Record how much of the eventual message_complete block stream is committed. */
export function setStreamingCommittedBlockCount(convId: string, count: number): void {
  streamingCommittedBlockCounts.set(convId, Math.max(0, count));
  liveChangeListener?.(convId);
}

export function getStreamingCommittedBlockCount(convId: string): number {
  return streamingCommittedBlockCounts.get(convId) ?? 0;
}

/** The structurally completed rounds' blocks (a copy the caller no longer changes), and their count. */
export function setStreamingCommittedBlocks(convId: string, blocks: Block[]): void {
  streamingCommittedBlocks.set(convId, blocks);
  setStreamingCommittedBlockCount(convId, blocks.length);
}

export function getStreamingCommittedBlocks(convId: string): Block[] {
  return streamingCommittedBlocks.get(convId) ?? [];
}

/** The turn the active assistant job runs (see streamingTurns). */
export function setStreamingTurn(convId: string, turnId: string, prefix: Block[]): void {
  if (activeJobs.has(convId)) streamingTurns.set(convId, { turnId, prefix });
}

export function getStreamingTurn(convId: string): { turnId: string; prefix: Block[] } | undefined {
  return streamingTurns.get(convId);
}

/** Advance the non-overlapping durable boundary after a canonical append. */
export function setStreamingCommittedMessageCount(convId: string, count: number): void {
  if (!activeJobs.has(convId)) return;
  streamingCommittedMessageCounts.set(convId, Math.max(0, Math.floor(count)));
}

export function getStreamingCommittedMessageCount(convId: string): number | undefined {
  return streamingCommittedMessageCounts.get(convId);
}

/** Close the pending overlay once the final assistant response is canonical. */
export function markStreamingAssistantCommitted(convId: string): void {
  streamingPendingAssistantOpen.delete(convId);
  liveChangeListener?.(convId);
}

export function hasPendingStreamingAssistant(convId: string): boolean {
  return activeJobs.has(convId) && streamingPendingAssistantOpen.has(convId);
}

/** Push a new block to the current in-flight assistant accumulator. */
export function pushStreamingBlock(convId: string, block: Block): void {
  const blocks = streamingBlocks.get(convId);
  if (blocks) blocks.push(block);
  liveChangeListener?.(convId);
}

/** Replace the current in-flight assistant accumulator for exact provider syncs. */
export function replaceCurrentStreamingBlocks(convId: string, blocks: Block[]): void {
  streamingBlocks.set(convId, [...blocks]);
  liveChangeListener?.(convId);
}

/** Append text to the live tail, creating a new block if streaming resumed after another type. */
export function appendToStreamingBlock(convId: string, type: "text" | "thinking", chunk: string): void {
  const blocks = streamingBlocks.get(convId);
  if (!blocks) return;
  liveChangeListener?.(convId);
  const last = blocks[blocks.length - 1];
  if (last?.type === type) {
    last.text += chunk;
    return;
  }
  blocks.push({ type, text: chunk });
}

/**
 * Clear only the current in-flight assistant blocks.
 *
 * While a stream is still active this must leave an empty accumulator behind:
 * the next provider round may begin with ordinary text/thinking chunks, and the
 * late-join/refocus snapshot path depends on appendToStreamingBlock being able
 * to capture those chunks.  Once the active job is gone, remove the accumulator
 * entirely as final cleanup.
 */
export function clearCurrentStreamingBlocks(convId: string): void {
  liveChangeListener?.(convId);
  if (activeJobs.has(convId)) {
    streamingBlocks.set(convId, []);
  } else {
    streamingBlocks.delete(convId);
  }
}

// ── Goal continuation requests ────────────────────────────────────────

/** Remember an explicit resume during an already active turn. */
export function requestGoalContinuationAfterStream(convId: string): void {
  pendingGoalContinuations.add(convId);
}

/** Consume an explicit resume request, if one exists. */
export function consumeGoalContinuationAfterStream(convId: string): boolean {
  const pending = pendingGoalContinuations.delete(convId);
  return pending;
}

/** Cancel an explicit resume request. */
export function clearGoalContinuationAfterStream(convId: string): void {
  pendingGoalContinuations.delete(convId);
}
