import { isFastMode, type FastMode } from "@exocortex/shared/messages";
import { performanceProfilingEnabled, wholeChatLoads } from "@exocortex/shared/config";
/**
 * In-memory conversation store with persistence.
 *
 * Owns the conversation map and dirty/flush mechanism for saving
 * to disk. Persistence operations are delegated to persistence.ts.
 * In-flight stream tracking lives in streaming.ts.
 */

import type { Conversation, ProviderId, ModelId, EffortLevel, ConversationSummary, ExternalIntegrationSummary, FolderSummary, SidebarItemRef, StoredMessage, Block, MessageMetadata, MetadataSearch, PersistedConversationSummary, PersistedFolderSummary, ConversationGoal, ConversationGoalStatus, SubagentPolicy, UserMessageAutomation, FolderAgentRef } from "./messages";
import { CONTEXT_COMPACTION_FINISHED_KIND, SUBAGENTS_FOLDER_NAME, isQueuedObligation, DEFAULT_MODEL_BY_PROVIDER, DEFAULT_PROVIDER_ID, cachedValidatedHistoryPrefixHashBeforeMessage, createConversation, countConversationMessages, createMessageMetadata, createModelVisibleSystemNotice, createStoredUserContextCheckpoint, createStoredUserMessage, historyPrefixHash, isRealUserMessage, isReplayHistoryMessage, isToolResultMessage, isValidActiveContextCached, taskReplyIndex, messageHasMetadata, taskReplyFromHistory, type TaskReply, rememberValidatedActiveContext, rewindActiveContextToHistoryCount, rewindValidatedActiveContextToHistoryCount, topUnpinnedOrder, bottomPinnedOrder, summarizeConversation, type StoredUserContextCheckpoint, validatedActiveContextCompactionHistoryCount } from "./messages";
import { matchToolOutputs, type ImageAttachment, type ToolResultBlock } from "@exocortex/shared/messages";
import { applyGoalStatus } from "@exocortex/shared/goals";
import type { MoveSidebarItemsOptions, SidebarItemOrderUpdate, TrimMode, ToolOutputInfo, TurnCatchupEvent, UnwindConversationCommand } from "./protocol";
import { trimConversationInPlace, type TrimConversationResult } from "./conversation-trim";
import { buildDisplayData, countDisplayEntries, collectToolOutputs, type ConversationDisplayData, type DisplayEntry } from "./display";
import { summarizeTool } from "./tools/registry";
import * as persistence from "./persistence";
import type { WholeDisplayHead } from "./sqlite-conversation-store";
import { getConversationActivityCounts, getConversationTasks, onConversationTaskEnded, stopBackgroundTasksForConversation } from "./conversation-activity";
import { scratchpadSummaryFields } from "./scratchpad";
import { ConversationWorkspaceRestoreError, assertConversationWorkspaceRestorable, clearConversationWorkspace, reconcileConversationWorkspaces, restoreConversationWorkspace, trashConversationWorkspace } from "./workspace-service";
import * as streaming from "./streaming";
import { getDaemonShutdownMode } from "./daemon-lifecycle";
import * as messageQueue from "./message-queue";
import { acknowledgeSubagentNotification, isEditedQueuedNotice } from "./subagent-notifications";
import { log } from "./log";
import { job } from "./freeze-monitor";
import { notifyConversationRemoved, notifyConversationRemoving } from "./conversation-lifecycle";
import { hasProvider, normalizeEffort, supportsFastMode } from "./providers/registry";
import type { PendingModelSelection } from "@exocortex/shared/messages";
import { totalmem } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { contextMessageChars } from "./context-token-attribution";
import { externalIntegrationsByConversation, getConversationExternalIntegrations } from "./external-notifications";
import * as displayPageStore from "./display-page-store";
import type { HistoryWindowOptions } from "./history-pagination";
import { answerDisplayBlocks, type DisplayBlocksAnswer, type DisplayBlocksRequest } from "./display-blocks";
import { pageFor, pageRequest, readBlocks, readPages, type PagesRequest, type StoredPages } from "./page-reads";
import type { SqliteConversationStore } from "./sqlite-conversation-store";
import { scheduleDisplayIndex } from "./display-index-backfill";
import { askStoreOffThread, loadConversationOffThread, loadInstructionsOffThread, prepareArchiveHashes, releaseArchiveWindow } from "./conversation-loader";
import { recordLoadStarts } from "./load-start";
import type { ConversationLoadResult } from "./conversation-load-protocol";
import { archiveWindow, isRecentPart, lacksOlderMessages, forgetFullArchiveWindow, inheritArchiveHashProof, isArchivedMessage, storedMessageCount, archivedUserCount, systemInstructionMessages } from "./conversation-window";
import { workingFolderAgents, type FolderAgentCandidate } from "./folder-agents";
import { appWorkingDirectory, ephemeralConversationsSurviveRestart, isAppConversation, isEphemeralConversation, isHiddenConversation } from "./app-registry";
import { ownerChatEnabled, ownerChatShape } from "./owner-chat";

// Re-export streaming functions so existing `convStore.*` call sites keep working
export {
  isStreaming, isStreamHandoffActive, getStreamHandoffToken, getStreamTurnId, getHandoffStartedAt, cancelRestartRecovery, beginStreamHandoff, tryBeginStreamHandoff, clearStreamHandoff,
  noteOwnerTurnInChain, hasOwnerTurnInChain,
  setActiveJob, getActiveJob, getActiveJobKind, isRestartRecoverableJob, clearActiveJob, getStreamingStartedAt,
  setStreamingTokens, getStreamingTokens, nextStreamSeq, getStreamSeq,
  setStreamingGenerationThroughput, getStreamingGenerationThroughput,
  setStreamingWorkTimerStartedAt, getStreamingWorkTimerStartedAt,
  setContextCompactionStartedAt, getContextCompactionStartedAt,
  setConnectionWaitStartedAt, getConnectionWaitStartedAt, getConnectionWaitLabel,
  requestHistoryUnwind, isHistoryUnwindPending, clearHistoryUnwindPending,
  touchActivity, pauseActivity, resumeActivity,
  setActiveToolBackgrounder, clearActiveToolBackgrounder, backgroundActiveTool, getActiveBackgroundableToolName,
  setActiveSteerHandler, clearActiveSteerHandler, steerActiveTurn,
  resetChunkCounter,
  initStreamingState, getCurrentStreamingBlocks, replaceCurrentStreamingBlocks,
  setStreamingCommittedBlockCount, getStreamingCommittedBlockCount, setStreamingCommittedBlocks, getStreamingCommittedBlocks, setStreamingTurn,
  setStreamingCommittedMessageCount, getStreamingCommittedMessageCount,
  pushStreamingBlock, appendToStreamingBlock, clearCurrentStreamingBlocks,
  requestGoalContinuationAfterStream, consumeGoalContinuationAfterStream, clearGoalContinuationAfterStream,
} from "./streaming";
export {
  countQueuedMessages, getQueuedMessages, getQueuedMessageById, listQueuedMessages, listInternalQueuedMessages, hasQueuedUserSteer, hasQueuedNextTurn, waitsForTurnEnd,
  holdQueuedPosition, holdQueuedInputs, storeTakenMessages, storingTakenMessage, pushQueuedMessage, pushGlobalIdleQueuedMessage, queuedMessageSettled, queuedMessageEdit, queuedChangesStored, steerGlobalIdleQueuedMessage, drainQueuedMessages,
  clearQueuedMessages, clearAllQueuedMessages, removeQueuedMessage, removeQueuedMessageById, pullBackQueuedMessage,
  removeQueuedMessagesById, removeDeliveredMessages, noteQueueDelivery, queuedMessageDelivered, updateQueuedMessage, moveQueuedMessage, tryChangeQueuedInput,
  persistQueuedMessagesSnapshot,
  suspendQueuedMessageDelivery, resumeQueuedMessageDelivery, isQueuedMessageDeliverySuspended,
  loadQueuedMessagesFromDisk, setQueuedMessagesChangedListener, observeQueuedMessages, setMessageQueuePersistenceFailureForTest,
  isQueuedMessageChanging, hasQueuedDraftConversation, consumeQueuedCommand, watchRejectedNotice, holdRejectedNotice, noticeCannotWake,
  noticeInTrash, restoreNoticeFromTrash, trashedNoticeIds,
} from "./message-queue";

// ── State ───────────────────────────────────────────────────────────

const conversations = new Map<string, Conversation>();
const PROFILE_RUNTIME_LOADS = performanceProfilingEnabled();
const cachePins = new Map<string, number>();
/** Owners retain the live window while they still need it resident. */
export function pinConversationCache(id: string): () => void {
  cachePins.set(id, (cachePins.get(id) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = (cachePins.get(id) ?? 1) - 1;
    if (count > 0) cachePins.set(id, count);
    else {
      cachePins.delete(id);
      scheduleCachePrune();
    }
  };
}
let asyncLoadingRequired = false;
const pendingLoads = new Map<string, Promise<Conversation | undefined>>();
/** Production cold misses must never silently run archive work on the IPC thread. */
export function requireAsyncConversationLoading(): void { asyncLoadingRequired = true; }
export function getCached(id: string): Conversation | undefined { return conversations.get(id); }
const summaries = new Map<string, PersistedConversationSummary>();
const folders = new Map<string, PersistedFolderSummary>();
const folderInstructions = new Map<string, string>();
/**
 * Conversation instructions saved while the conversation streams. Its history
 * entry cannot be rewritten mid-turn, so the newest text waits here, persisted,
 * and every read sees it at once: the next turn's system prompt, /instructions,
 * the pinned history entry. It lands in history once the conversation is idle.
 */
const pendingSystemInstructions = new Map<string, string>();
/**
 * Model switches asked for while the conversation streams (set_model). The
 * running turn keeps its model; the newest selection waits here, persisted,
 * and takes effect when the turn ends, before the next one starts.
 */
const pendingModelSelections = new Map<string, PendingModelSelection>();
let pendingModelAppliedListener: ((convId: string) => void) | null = null;
const dirty = new Set<string>();
/** Transcript content was mutated in place and requires field-level comparison. */
const messageContentDirty = new Set<string>();
/** Dirty state containing only rebuildable context-token attribution. */
const contextAttributionDirty = new Set<string>();
const unread = new Set<string>();
/** Chat counts for unread conversations. An absent count means one, zero means inbox only. */
const unreadCounts = new Map<string, number>();
const renderSnapshotCache = new Map<string, Map<boolean, ConversationRenderSnapshot>>();

// ── History revisions (protocol HistoryRevisionsEvent) ──────────────
// Clients that keep opened pages compare these to tell a current copy from a
// stale one. In memory only: a restart starts a new epoch, so a revision from
// before it never matches one after it.
const HISTORY_REV_EPOCH = Date.now().toString(36);
let historyRevCounter = 0;
const historyRevs = new Map<string, number>();
let historyRevListener: ((id: string) => void) | null = null;

/** The revision a page built now carries. Changes whenever what pages show may have. */
export function getHistoryRev(id: string): string {
  return `${HISTORY_REV_EPOCH}.${historyRevs.get(id) ?? 0}`;
}

/** Told (synchronously) after every revision change; the handler pushes them. */
export function setHistoryRevListener(listener: ((id: string) => void) | null): void {
  historyRevListener = listener;
}

function bumpHistoryRev(id: string): void {
  historyRevs.set(id, ++historyRevCounter);
  historyRevListener?.(id);
}

/** A history mutation: drop the cached render and move the revision. */
function invalidateRender(id: string): void {
  renderSnapshotCache.delete(id);
  bumpHistoryRev(id);
}

// A turn starting or ending changes which folded work its pages elide.
streaming.setRunStateListener(bumpHistoryRev);

// Full transcripts are lazy-loaded, but historically every load stayed resident
// for the lifetime of the daemon. A startup scan (or enough ordinary opens) could
// therefore materialize the entire conversation corpus and retain several GiB.
// Keep summaries unbounded and cheap, while bounding only canonical transcripts.
const DEFAULT_CONVERSATION_CACHE_MAX_ENTRIES = 64;
// A chat of 50,000 messages is 160 MB and takes seconds to load again: with
// room for less than the few in use, each pushes out the others. A 16 GB
// machine reports a little under 16 GiB.
const DEFAULT_CONVERSATION_CACHE_MAX_FILE_BYTES = (totalmem() >= 16e9 ? 512 : 256) * 1024 * 1024;
let conversationCacheMaxEntries = DEFAULT_CONVERSATION_CACHE_MAX_ENTRIES;
let conversationCacheMaxFileBytes = DEFAULT_CONVERSATION_CACHE_MAX_FILE_BYTES;
const conversationCacheLru = new Map<string, true>();
const conversationCacheFileBytes = new Map<string, number>();
let conversationCacheTotalFileBytes = 0;

// SQLite's content_bytes counts message content only. A native checkpoint
// or the provider data of one reply can also hold megabytes of opaque text.
// Count string lengths in the JSON we already hold, without serializing it
// again on the main thread. For non-ASCII text this is a lower bound.
function retainedTextSize(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (!value || typeof value !== "object") return 0;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  let size = 0;
  for (const child of Array.isArray(value) ? value : Object.values(value)) size += retainedTextSize(child);
  return size;
}

const extraCacheSizes = new WeakMap<StoredMessage[], {
  length: number; last?: StoredMessage; providerBytes: number;
  context?: Conversation["activeContext"]; checkpointBytes: number;
}>();

/** Appends only add new provider data. Edits invalidate the estimate in markDirty. */
function extraCacheSize({ messages, activeContext }: Conversation): number {
  let known = extraCacheSizes.get(messages);
  if (!known || known.length > messages.length || (known.length && messages[known.length - 1] !== known.last)) {
    known = { length: 0, providerBytes: 0, checkpointBytes: 0 };
    extraCacheSizes.set(messages, known);
  }
  for (let i = known.length; i < messages.length; i++) {
    const data = messages[i].providerData;
    if (data) known.providerBytes += retainedTextSize(data);
  }
  known.length = messages.length;
  known.last = messages.at(-1);
  if (activeContext !== known.context) {
    known.checkpointBytes = retainedTextSize(activeContext);
    known.context = activeContext;
  }
  return known.providerBytes + known.checkpointBytes;
}

function cachedFileSize(id: string): number {
  if (isEphemeralConversation(id)) return 0;
  try {
    const bytes = persistence.getConversationFileStat(id).fileSize;
    const conv = conversations.get(id);
    const window = conv ? archiveWindow(conv.messages) : null;
    // Charge materialized bodies and the small descriptor, not archive rows.
    const content = window ? Math.max(0, bytes - window.archivedBytes) + (window.sparse ? 4096 : window.prefixSequence * 512) : bytes;
    return content + (conv && persistence.isSqliteConversationStore() ? extraCacheSize(conv) : 0);
  } catch {
    return 0;
  }
}

function setCachedFileSize(id: string, fileBytes: number): void {
  const previous = conversationCacheFileBytes.get(id) ?? 0;
  const normalized = Number.isFinite(fileBytes) && fileBytes > 0 ? fileBytes : 0;
  conversationCacheFileBytes.set(id, normalized);
  conversationCacheTotalFileBytes += normalized - previous;
}

function touchCachedConversation(id: string): void {
  conversationCacheLru.delete(id);
  conversationCacheLru.set(id, true);
}

function cacheIsOverLimit(): boolean {
  return conversations.size > conversationCacheMaxEntries
    || conversationCacheTotalFileBytes > conversationCacheMaxFileBytes;
}

function canEvictCachedConversation(id: string): boolean {
  // An ephemeral app conversation exists only here.
  if (isEphemeralConversation(id)) return false;
  if (cachePins.has(id)) return false;
  // A save under way may yet be refused, and then only memory has it.
  if (dirty.has(id) || persistence.saving(id)) return false;
  if (streaming.isStreaming(id) || streaming.isHistoryUnwindPending(id)) return false;
  const activity = getConversationActivityCounts(id);
  return activity.subagentCount === 0 && activity.backgroundTaskCount === 0;
}

function evictCachedConversation(id: string): boolean {
  const conv = conversations.get(id);
  if (!conv) return false;
  releaseArchiveWindow(conv.messages);
  persistence.releaseLoadedConversation(conv);
  conversations.delete(id);
  renderSnapshotCache.delete(id);
  conversationCacheLru.delete(id);
  conversationCacheTotalFileBytes -= conversationCacheFileBytes.get(id) ?? 0;
  conversationCacheFileBytes.delete(id);
  return true;
}

function pruneConversationCache(protectedId?: string): void {
  if (!cacheIsOverLimit()) return;
  for (const id of conversationCacheLru.keys()) {
    if (!cacheIsOverLimit()) break;
    if (id === protectedId || !canEvictCachedConversation(id)) continue;
    evictCachedConversation(id);
  }
}

// A burst of active chats can exceed the budget until their last owners
// finish. Prune after the current finalizers and reads, rechecking every
// guard then: another turn may have taken over in the meantime.
let pruneSoon: ReturnType<typeof setImmediate> | undefined;
function scheduleCachePrune(): void {
  if (cacheIsOverLimit()) pruneSoon ??= setImmediate(() => { pruneSoon = undefined; pruneConversationCache(); });
}
onConversationTaskEnded((_id, _task, kind) => {
  if (kind === "background" || kind === "subagent") scheduleCachePrune();
});

/** `isNew`: nothing of it is stored, so its size is not looked up: that would wait for the disk. */
function retainConversation(conv: Conversation, isNew = false): void {
  conversations.set(conv.id, conv);
  touchCachedConversation(conv.id);
  setCachedFileSize(conv.id, isNew ? 0 : cachedFileSize(conv.id));
  // Never evict the object being returned by the current synchronous operation.
  pruneConversationCache(conv.id);
}

function unreadState() {
  const ids = [...unread].filter((id) =>
    (summaries.has(id) || conversations.has(id)) && !areConversationNotificationsMuted(id)
  );
  const counts: Record<string, number> = {};
  for (const id of ids) {
    const count = unreadCounts.get(id) ?? 1;
    if (count !== 1) counts[id] = count;
  }
  return { ids, counts };
}

function saveUnreadState(): void { persistence.saveUnreadState(unreadState); }

// ── Summary/index persistence helpers ──────────────────────────────

// Reordering large sidebars can persist several conversation files per keypress.
// Keep those file writes synchronous, but debounce the monolithic summary index
// rewrite so repeated e/Shift+E moves do not stat/stringify every chat twice per
// step. If the daemon exits before the debounce fires, the next load repairs the
// stale index from the changed conversation file mtimes; graceful shutdown calls
// flushAll(), which writes it immediately.
const SUMMARY_INDEX_DEBOUNCE_MS = 1000;
let summaryIndexDirty = false;
let summaryIndexSaveTimer: ReturnType<typeof setTimeout> | null = null;

type SummaryIndexFlushMode = "immediate" | "defer";

function saveSummaryIndexNow(): void {
  // Normalized conversation rows are themselves the summary index. Avoid walking
  // every sidebar item after each append merely to call SQLite's intentional
  // no-op compatibility shim.
  if (persistence.isSqliteConversationStore()) return;
  const entries: persistence.ConversationIndexEntry[] = [];
  for (const summary of summaries.values()) {
    if (isEphemeralConversation(summary.id)) continue;
    const loaded = conversations.get(summary.id);
    if (loaded) {
      entries.push(persistence.indexEntryFromConversation(loaded));
      continue;
    }
    try {
      entries.push(persistence.indexEntryFromSummary(summary));
    } catch {
      // The file disappeared between a mutation and the index write; omit it.
    }
  }
  persistence.saveConversationIndex(entries);
}

function clearSummaryIndexSaveTimer(): void {
  if (!summaryIndexSaveTimer) return;
  clearTimeout(summaryIndexSaveTimer);
  summaryIndexSaveTimer = null;
}

function scheduleSummaryIndexSave(): void {
  summaryIndexDirty = true;
  clearSummaryIndexSaveTimer();
  summaryIndexSaveTimer = setTimeout(() => {
    summaryIndexSaveTimer = null;
    if (!summaryIndexDirty) return;
    summaryIndexDirty = false;
    saveSummaryIndexNow();
  }, SUMMARY_INDEX_DEBOUNCE_MS);
  summaryIndexSaveTimer.unref?.();
}

function saveSummaryIndex(mode: SummaryIndexFlushMode = "immediate"): void {
  if (persistence.isSqliteConversationStore()) {
    summaryIndexDirty = false;
    clearSummaryIndexSaveTimer();
    return;
  }
  if (mode === "defer") {
    scheduleSummaryIndexSave();
    return;
  }
  summaryIndexDirty = false;
  clearSummaryIndexSaveTimer();
  saveSummaryIndexNow();
}

function updateSummaryFromConversation(conv: Conversation): void {
  summaries.set(conv.id, summarizeConversation(conv));
}

/** Refresh sidebar metadata by counting only the newly committed delta. */
function updateSummaryAfterAppend(conv: Conversation, appended: readonly StoredMessage[]): void {
  const previous = summaries.get(conv.id);
  const messageCount = previous
    ? previous.messageCount + countConversationMessages(appended)
    : countConversationMessages(conv.messages);
  summaries.set(conv.id, summarizeConversation(conv, messageCount));
}

// ── Sidebar/folder ordering helpers ───────────────────────────────

type SidebarOrderEntry = { type: "conversation" | "folder"; id: string; pinned: boolean; sortOrder: number };

function sidebarItemKey(item: SidebarItemRef): string {
  return `${item.type}:${item.id}`;
}

function sortSidebarEntries<T extends Pick<SidebarOrderEntry, "pinned" | "sortOrder">>(entries: T[]): T[] {
  return entries.sort((a, b) => (a.pinned === b.pinned ? 0 : a.pinned ? -1 : 1) || a.sortOrder - b.sortOrder);
}

function sidebarEntries(parentId: string | null): SidebarOrderEntry[] {
  const entries: SidebarOrderEntry[] = [];
  for (const summary of summaries.values()) {
    if ((summary.folderId ?? null) === parentId && !isHiddenConversation(summary.id)) {
      entries.push({ type: "conversation", id: summary.id, pinned: summary.pinned, sortOrder: summary.sortOrder });
    }
  }
  for (const folder of folders.values()) {
    if ((folder.parentId ?? null) === parentId) {
      entries.push({ type: "folder", id: folder.id, pinned: folder.pinned, sortOrder: folder.sortOrder });
    }
  }
  return sortSidebarEntries(entries);
}

/** Placement needs one extreme, not a sorted copy of all siblings for every new chat. */
function* placementCandidates(folderId: string | null, pinned: boolean) {
  for (const summary of summaries.values()) {
    if (!!summary.pinned === pinned && (summary.folderId ?? null) === folderId && !isHiddenConversation(summary.id)) yield summary;
  }
  for (const folder of folders.values()) {
    if (!!folder.pinned === pinned && (folder.parentId ?? null) === folderId) yield folder;
  }
}

function nextUnpinnedOrderInFolder(folderId: string | null, excludeId?: string): number {
  return topUnpinnedOrder(placementCandidates(folderId, false), excludeId);
}

function nextPinnedOrderInFolder(folderId: string | null, excludeId?: string): number {
  return bottomPinnedOrder(placementCandidates(folderId, true), excludeId ?? "");
}

/** Between an unpinned row and the one below it; null when it is not such a row of this folder. */
function orderBelow(item: SidebarItemRef, folderId: string | null): number | null {
  const entries = sidebarEntries(folderId).filter(entry => !entry.pinned);
  const index = entries.findIndex(entry => entry.type === item.type && entry.id === item.id);
  if (index === -1) return null;
  const next = entries[index + 1];
  return next ? (entries[index].sortOrder + next.sortOrder) / 2 : entries[index].sortOrder + 1;
}

function saveFolderState(): void {
  // Folder ancestry determines the instructions pinned into render snapshots.
  renderSnapshotCache.clear();
  persistence.saveFolders(sortSidebarEntries([...folders.values()]));
  pruneMutedUnreadState();
}

function saveFolderInstructionsState(): void {
  renderSnapshotCache.clear();
  persistence.saveFolderInstructions(folderInstructions);
}

/** For a folder deletion's undo entry: the instructions its stored folder rows take with them. */
function folderInstructionSnapshots(folderIds: Iterable<string>): { instructions?: persistence.TrashFolderInstructions[] } {
  const instructions = [...folderIds].flatMap(folderId => {
    const text = folderInstructions.get(folderId);
    return text ? [{ folderId, text }] : [];
  });
  return instructions.length > 0 ? { instructions } : {};
}

/** Undo of a folder deletion: write its instructions back, once its folders are saved. */
function restoreFolderInstructions(instructions: persistence.TrashFolderInstructions[] | undefined): void {
  if (!instructions?.length) return;
  for (const { folderId, text } of instructions) folderInstructions.set(folderId, text);
  saveFolderInstructionsState();
}

function getItemParent(item: SidebarItemRef): string | null | undefined {
  // Memory-only app rows have no sidebar placement to journal, even when
  // assembling a folder from a stale selection.
  if (item.type === "conversation" && isEphemeralConversation(item.id)) return undefined;
  if (item.type === "conversation") return summaries.get(item.id)?.folderId ?? null;
  return folders.get(item.id)?.parentId ?? null;
}

function getItemPinned(item: SidebarItemRef): boolean | undefined {
  if (item.type === "conversation") return summaries.get(item.id)?.pinned;
  return folders.get(item.id)?.pinned;
}

function getItemSortOrder(item: SidebarItemRef): number | undefined {
  if (item.type === "conversation") return summaries.get(item.id)?.sortOrder;
  return folders.get(item.id)?.sortOrder;
}

function setConversationSidebarState(
  id: string,
  state: Pick<persistence.ConversationSidebarState, "folderId" | "pinned" | "sortOrder">,
): boolean {
  const summary = summaries.get(id);
  if (!summary || isEphemeralConversation(id)) return false; // Also guard older undo entries.
  const folderChanged = (summary.folderId ?? null) !== state.folderId;
  summary.folderId = state.folderId;
  summary.pinned = state.pinned;
  summary.sortOrder = state.sortOrder;
  const loaded = conversations.get(id);
  if (loaded) {
    loaded.folderId = state.folderId;
    loaded.pinned = state.pinned;
    loaded.sortOrder = state.sortOrder;
  }
  if (folderChanged) invalidateRender(id);
  return true;
}

function persistConversationSidebarStates(ids: Iterable<string>): void {
  const seen = new Set<string>();
  let persisted = false;
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const summary = summaries.get(id);
    if (!summary) continue;
    persistence.saveConversationSidebarState({
      id,
      folderId: summary.folderId ?? null,
      pinned: summary.pinned,
      sortOrder: summary.sortOrder,
    });
    persisted = true;
  }
  if (persisted) saveSummaryIndex("defer");
  pruneMutedUnreadState();
}

/** Update one item's order in memory. The caller batches the small durable writes. */
function setItemSortOrder(item: SidebarItemRef, sortOrder: number): boolean {
  if (item.type === "conversation") {
    const summary = summaries.get(item.id);
    if (!summary) return false;
    return setConversationSidebarState(item.id, {
      folderId: summary.folderId ?? null,
      pinned: summary.pinned,
      sortOrder,
    });
  }
  const folder = folders.get(item.id);
  if (!folder) return false;
  folder.sortOrder = sortOrder;
  folder.updatedAt = Date.now();
  return true;
}

function isDescendantFolder(folderId: string, candidateParentId: string | null): boolean {
  let current = candidateParentId;
  while (current) {
    if (current === folderId) return true;
    current = folders.get(current)?.parentId ?? null;
  }
  return false;
}

/** Folder muting is inherited through all ancestors. */
function areFolderNotificationsMuted(folderId: string | null | undefined): boolean {
  let currentId = folderId ?? null;
  const seen = new Set<string>();
  while (currentId && !seen.has(currentId)) {
    seen.add(currentId);
    const folder = folders.get(currentId);
    if (!folder) return false;
    if (folder.muted === true) return true;
    currentId = folder.parentId;
  }
  return false;
}

function areConversationNotificationsMuted(id: string): boolean {
  if (isDirectlyMuted(id)) return true;
  const loaded = conversations.get(id);
  return areFolderNotificationsMuted(loaded ? loaded.folderId : summaries.get(id)?.folderId);
}

/** Muted whatever its folder says. App conversations are never unread and never notify. */
function isDirectlyMuted(id: string): boolean {
  if (isAppConversation(id)) return true;
  return (conversations.get(id) ?? summaries.get(id))?.muted === true;
}

/** Keep the durable unread set aligned when folder topology changes. */
function pruneMutedUnreadState(): void {
  let changed = false;
  for (const id of unread) {
    if (!areConversationNotificationsMuted(id)) continue;
    unread.delete(id);
    changed = true;
  }
  if (changed) saveUnreadState();
}

function descendantFolderIdsIncluding(folderId: string): Set<string> {
  const ids = new Set<string>();
  const queue = [folderId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (ids.has(current)) continue;
    ids.add(current);
    for (const folder of folders.values()) {
      if ((folder.parentId ?? null) === current) queue.push(folder.id);
    }
  }
  return ids;
}

function childSnapshots(folderId: string): persistence.TrashSidebarItemSnapshot[] {
  return sidebarEntries(folderId).map((entry) => ({
    item: { type: entry.type, id: entry.id },
    parentId: getItemParent({ type: entry.type, id: entry.id }) ?? null,
    pinned: entry.pinned,
    sortOrder: entry.sortOrder,
  }));
}

function sidebarItemSnapshot(item: SidebarItemRef): persistence.TrashSidebarItemSnapshot | null {
  const parentId = getItemParent(item);
  const pinned = getItemPinned(item);
  const sortOrder = getItemSortOrder(item);
  if (parentId === undefined || pinned === undefined || sortOrder === undefined) return null;
  return { item: { type: item.type, id: item.id }, parentId, pinned, sortOrder };
}

function sidebarItemSnapshots(items: SidebarItemRef[]): persistence.TrashSidebarItemSnapshot[] {
  const seen = new Set<string>();
  const snapshots: persistence.TrashSidebarItemSnapshot[] = [];
  for (const item of items) {
    const key = sidebarItemKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    const snapshot = sidebarItemSnapshot(item);
    if (snapshot) snapshots.push(snapshot);
  }
  return snapshots;
}

function recordSidebarUndo(entry: persistence.TrashStackEntry): void {
  try {
    persistence.pushTrashEntry(entry);
  } catch (err) {
    log("error", `conversations: failed to record sidebar undo entry: ${err}`);
  }
}

function restoreSidebarItemSnapshots(snapshots: persistence.TrashSidebarItemSnapshot[], folderChanged = false): boolean {
  let conversationChanged = false;
  const changedConversationIds: string[] = [];

  for (const snapshot of snapshots) {
    if (snapshot.item.type === "conversation") {
      if (!setConversationSidebarState(snapshot.item.id, {
        folderId: snapshot.parentId,
        pinned: snapshot.pinned,
        sortOrder: snapshot.sortOrder,
      })) continue;
      changedConversationIds.push(snapshot.item.id);
      conversationChanged = true;
      continue;
    }

    const folder = folders.get(snapshot.item.id);
    if (!folder) continue;
    folder.parentId = snapshot.parentId && folders.has(snapshot.parentId) ? snapshot.parentId : null;
    folder.pinned = snapshot.pinned;
    folder.sortOrder = snapshot.sortOrder;
    folder.updatedAt = Date.now();
    folderChanged = true;
  }

  if (folderChanged) saveFolderState();
  if (conversationChanged) persistConversationSidebarStates(changedConversationIds);
  return conversationChanged || folderChanged;
}

function folderInstructionEntriesForFolder(folderId: string | null): string[] {
  if (!folderId) return [];
  const chain: string[] = [];
  const seen = new Set<string>();
  let current: string | null = folderId;
  while (current && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    current = folders.get(current)?.parentId ?? null;
  }
  return chain.reverse().flatMap((id) => {
    const text = folderInstructions.get(id)?.trim();
    return text ? [text] : [];
  });
}

function formatFolderInstructionsForDisplay(folderId: string | null): string | null {
  const entries = folderInstructionEntriesForFolder(folderId);
  if (entries.length === 0) return null;
  return entries
    .map(text => `# Context from AGENTS.md:\n${text}`)
    .join("\n\n");
}

// ── Conversation loading/mutation helpers ─────────────────────────

/** Whether this conversation's durable reads come from the SQLite store (never an ephemeral one's). */
function storedInSqlite(id: string): boolean {
  return persistence.isSqliteConversationStore() && !isEphemeralConversation(id);
}

function loadConversation(id: string): Conversation | undefined {
  const cached = conversations.get(id);
  if (cached) {
    touchCachedConversation(id);
    pruneConversationCache(id);
    return cached;
  }

  if (asyncLoadingRequired && persistence.isSqliteConversationStore()) {
    if (!hasConversation(id)) return undefined;
    throw new Error(`Cold conversation ${id} requires asynchronous loading`);
  }
  const conv = persistence.load(id);
  if (!conv) return undefined;
  const normalizedEffort = normalizeEffort(conv.provider, conv.model, conv.effort);
  if (normalizedEffort !== conv.effort) {
    conv.effort = normalizedEffort;
    markDirty(conv.id);
  }
  retainConversation(conv);
  updateSummaryFromConversation(conv);
  if (dirty.has(conv.id)) flush(conv.id);
  return conv;
}

function applyConversationMutation(id: string, conv: Conversation, replayChanged = true): void {
  releaseArchiveWindow(conv.messages);
  forgetFullArchiveWindow(conv.messages);
  if (replayChanged) {
    conv.lastContextTokens = null;
    conv.activeContext = null;
    // The whole history replays again, so no compaction divider holds any
    // more. One left without its checkpoint reads as corruption at the next load.
    for (let i = conv.messages.length - 1; i >= 0; i--) {
      if (conv.messages[i].metadata?.kind === CONTEXT_COMPACTION_FINISHED_KIND) conv.messages.splice(i, 1);
    }
    conv.updatedAt = Date.now();
  }
  markDirty(id, "messages");
  flush(id);
}

export function trimConversation(id: string, mode: TrimMode, count: number): TrimConversationResult | null {
  const conv = get(id);
  if (!conv) return null;

  const result = trimConversationInPlace(conv, mode, count);
  if (result.changed) applyConversationMutation(id, conv, mode !== "duplicate-errors");
  return result;
}

// ── IDs ─────────────────────────────────────────────────────────────

export function generateId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

// ── Conversation CRUD/configuration ─────────────────────────────────

/**
 * What only memory holds of an ephemeral app conversation: everything the
 * store would otherwise write (its history, its queued messages, instructions
 * saved mid-turn). A graceful restart hands it to the next daemon (app-api.ts).
 */
export interface EphemeralConversationState {
  conversation: Conversation;
  queued?: messageQueue.QueuedMessage[];
  pendingInstructions?: string;
}

export function ephemeralConversationState(id: string): EphemeralConversationState | null {
  const conversation = isEphemeralConversation(id) ? conversations.get(id) : undefined;
  if (!conversation) return null;
  const queued = messageQueue.listInternalQueuedMessages().filter(entry => entry.convId === id);
  const pendingInstructions = pendingSystemInstructions.get(id);
  return {
    conversation,
    ...(queued.length > 0 ? { queued } : {}),
    ...(pendingInstructions !== undefined ? { pendingInstructions } : {}),
  };
}

/**
 * An ephemeral app conversation an earlier daemon handed over at a graceful
 * restart (app-api.ts): back in memory, as it was. Its app record is
 * registered first, so it is never written. Its queued messages are delivered
 * and its pending instructions applied as everyone's are after a restart.
 */
export function adoptEphemeralConversation({ conversation: conv, queued, pendingInstructions }: EphemeralConversationState): void {
  if (!isEphemeralConversation(conv.id)) throw new Error(`Conversation ${conv.id} is not an ephemeral app conversation`);
  if (hasConversation(conv.id)) throw new Error(`Conversation ${conv.id} already exists`);
  retainConversation(conv);
  updateSummaryFromConversation(conv);
  if (typeof pendingInstructions === "string") pendingSystemInstructions.set(conv.id, pendingInstructions);
  if (Array.isArray(queued)) messageQueue.adoptQueuedMessages(queued.filter(entry => entry?.convId === conv.id));
}

export function create(id: string, provider: ProviderId, model: ModelId, title?: string, effort?: EffortLevel, fastMode: FastMode = false, folderId: string | null = null): Conversation {
  if (hasConversation(id) || persistence.hasDeletedConversation(id)) {
    throw new Error(`Conversation ${id} already exists or is recoverable from trash`);
  }
  // An app's own cwd or an ephemeral temporary directory replaces the workspace.
  if (!appWorkingDirectory(id)) clearConversationWorkspace(id);
  const parentId = folderId && folders.has(folderId) ? folderId : null;
  const conv = createConversation(id, provider, model, nextUnpinnedOrderInFolder(parentId), title, effort, fastMode, parentId);
  retainConversation(conv, true);
  markDirty(id);
  flush(id);
  return conv;
}

// A first prompt reserves its id and sidebar position, but a client seeing
// the row can retire its only copy. Publish it only once the save commits.
const firstPromptSaves = new Map<string, Promise<void>>();
export function firstPromptSave(id: string): Promise<void> | undefined { return firstPromptSaves.get(id); }

export function createWithInitialUserMessage(
  id: string,
  provider: ProviderId,
  model: ModelId,
  title: string | undefined,
  effort: EffortLevel | undefined,
  fastMode: FastMode,
  message: { text: string; startedAt: number; images?: ImageAttachment[]; automation?: UserMessageAutomation; messageId?: string },
  folderId: string | null = null,
  /** Model-visible notices that precede the message, such as the client host notice. */
  leadingNotices: readonly StoredMessage[] = [],
  subagentPolicy?: SubagentPolicy,
): Conversation {
  if (hasConversation(id) || persistence.hasDeletedConversation(id)) {
    throw new Error(`Conversation ${id} already exists or is recoverable from trash`);
  }
  if (!appWorkingDirectory(id)) clearConversationWorkspace(id);
  const parentId = folderId && folders.has(folderId) ? folderId : null;
  const conv = createConversation(id, provider, model, nextUnpinnedOrderInFolder(parentId), title, effort, fastMode, parentId);
  if (subagentPolicy) conv.subagentPolicy = subagentPolicy;
  conv.messages.push(...leadingNotices);
  conv.messages.push(createStoredUserMessage(message.text, model, message.startedAt, message.images, {
    automation: message.automation,
    contextCheckpoint: createStoredUserContextCheckpoint(conv),
    ...(message.messageId ? { messageId: message.messageId } : {}),
  }));
  retainConversation(conv, true);
  markDirty(id);
  try { flush(id); } catch (error) {
    removeConversationState(id);
    throw error;
  }
  return conv;
}

/** For IPC, a refusal returns the entire first prompt to its sender. */
export function confirmFirstPrompt(conv: Conversation): Promise<void> {
  const { id } = conv;
  const save = persistence.saved(id, { newChat: true }).catch(error => {
    if (conversations.get(id) === conv) removeConversationState(id);
    throw error;
  }).finally(() => firstPromptSaves.delete(id));
  firstPromptSaves.set(id, save);
  return save;
}

export function setSubagentPolicy(id: string, policy: SubagentPolicy): boolean {
  const conv = get(id);
  if (!conv) return false;
  conv.subagentPolicy = {
    parentConversationId: policy.parentConversationId,
    allowEdits: policy.allowEdits === true,
    parentSystemInstructions: policy.parentSystemInstructions.trim(),
    ...(policy.depth !== undefined ? { depth: policy.depth } : {}),
    ...(policy.detached ? { detached: true } : {}),
    ...(policy.taskLabel?.trim() ? { taskLabel: policy.taskLabel.trim() } : {}),
    ...(policy.reparented ? { reparented: true } : {}),
  };
  markDirty(id);
  flush(id);
  return true;
}

/** A validated reparent changes the whole tree in memory. An inline
 * refusal must leave the same visible policy and retry as a writer refusal. */
export async function saveMovedSubagentPolicy(id: string, policy: SubagentPolicy): Promise<void> {
  try {
    setSubagentPolicy(id, policy);
  } catch (error) {
    const conv = conversations.get(id);
    if (conv) {
      updateSummaryFromConversation(conv);
      saveEvents.failed(conv, error instanceof Error ? error : new Error(String(error)));
    }
    throw error;
  }
  await saved(id);
}

/** Copy the latest checkpoint/tail with a new ID, placed right after the original. */
export async function clone(id: string): Promise<ConversationSummary | null> {
  if (dirty.has(id)) flush(id);
  const source = summaries.get(id);
  if (!source) return null;

  let newId = generateId();
  while (hasConversation(newId) || persistence.hasDeletedConversation(newId)) newId = generateId();
  const now = Date.now();
  // Cloning copies transcript/configuration state, not potentially huge or
  // sensitive filesystem contents. Every clone starts with an empty workspace.
  clearConversationWorkspace(newId);

  // Compute a sortOrder between the original and the item after it in the same folder.
  const siblings = sidebarEntries(source.folderId ?? null);
  const srcIdx = siblings.findIndex(s => s.type === "conversation" && s.id === id);
  let newOrder: number;
  if (srcIdx >= 0 && srcIdx + 1 < siblings.length && siblings[srcIdx + 1].pinned === source.pinned) {
    // Place between the original and the next item in the same section
    newOrder = (source.sortOrder + siblings[srcIdx + 1].sortOrder) / 2;
  } else {
    // Last item in its section — place after it
    newOrder = source.sortOrder + 1;
  }

  const cloned = await persistence.cloneConversation(id, {
    id: newId,
    title: (source.title || "clone") + " 📋",
    sortOrder: newOrder,
    createdAt: now,
    updatedAt: now,
  });
  if (!cloned) return null;
  // Its folder may have been deleted meanwhile.
  if (cloned.folderId && !folders.has(cloned.folderId)) cloned.folderId = null;
  summaries.set(newId, cloned);
  saveSummaryIndex();
  return getSummary(newId);
}

export function get(id: string): Conversation | undefined {
  return loadConversation(id);
}

/** Whether a synchronous read of this conversation would throw until getAsync loads it. */
export function needsAsyncLoad(id: string): boolean {
  return asyncLoadingRequired && !conversations.has(id) && persistence.isSqliteConversationStore() && hasConversation(id);
}

/** One line per load: how much of the chat came into memory, and why all of it. */
function logRuntimeLoad(result: ConversationLoadResult, started: number, more: { attempt?: number; why?: string }): void {
  if (PROFILE_RUNTIME_LOADS) log("info", `perf: conversation_runtime_load ${JSON.stringify({
    convId: result.conversation.id, durationMs: performance.now() - started, rows: result.conversation.messages.length,
    ...result.loadDiagnostics, ...more, archivedHeaders: result.window?.prefixSequence ?? 0,
  })}`);
}

/** Coalesce cold reads and adopt only the exact still-current durable generation. */
export async function getAsync(id: string): Promise<Conversation | undefined> {
  const cached = conversations.get(id);
  if (cached) return loadConversation(id);
  if (!persistence.isSqliteConversationStore()) return loadConversation(id);
  const inFlight = pendingLoads.get(id);
  if (inFlight) return inFlight;
  const loading = (async () => {
    for (let attempt = 0; attempt < 8; attempt++) {
      const started = PROFILE_RUNTIME_LOADS ? performance.now() : 0;
      await persistence.saved(id).catch(() => {});
      const result = await loadConversationOffThread(id, false, undefined, !wholeChatLoads());
      const newer = conversations.get(id);
      if (newer) {
        if (result) releaseArchiveWindow(result.conversation.messages, result.window?.handle);
        return newer;
      }
      if (!result) return undefined;
      // A delete that the writer will retry still has a readable live row.
      // Do not bring it back into the cache and block its eventual undo.
      if (!summaries.has(id) && persistence.hasDeletedConversation(id)) {
        releaseArchiveWindow(result.conversation.messages, result.window?.handle);
        return undefined;
      }
      if (!persistence.adoptLoadedConversation(result)) {
        releaseArchiveWindow(result.conversation.messages, result.window?.handle);
        continue;
      }
      const conv = result.conversation;
      conv.effort = normalizeEffort(conv.provider, conv.model, conv.effort);
      retainConversation(conv);
      updateSummaryFromConversation(conv);
      logRuntimeLoad(result, started, { attempt, ...(wholeChatLoads() ? { why: "wholeChatLoads" } : {}) });
      if (result.leftLoadStart) persistence.saveLoadStart(id, result.leftLoadStart);
      return conv;
    }
    throw new Error(`Conversation ${id} kept changing during asynchronous loading`);
  })();
  pendingLoads.set(id, loading);
  try { return await loading; }
  finally { if (pendingLoads.get(id) === loading) pendingLoads.delete(id); }
}

/** Explicit archive rewrites opt into full materialization; ordinary turns never do. */
export async function getFullAsync(id: string, why: string): Promise<Conversation | undefined> {
  const current = await getAsync(id);
  if (!current) return undefined;
  const busy = () => streaming.isStreaming(id) || streaming.isHistoryUnwindPending(id) || isHistoryPreparationPending(id);
  if (busy()) throw new Error("Cannot materialize a changing archive");
  const window = archiveWindow(current.messages);
  // A copy of a compacted chat begins at its summary: nothing before it, and still not to be rewritten as it is.
  return window?.prefixSequence || window?.sparse ? replaceByLoad(current, true, why, busy) : current;
}

/**
 * All rows in use of a chat that is in memory from a recent prompt on
 * (load-start.ts), for a turn that cannot go on from there, which gives its
 * handoff token. No other may be running or starting: it holds the object that
 * is replaced here.
 */
export async function getWholeAsync(conv: Conversation, why: string, turn?: symbol): Promise<Conversation> {
  const busy = () => streaming.getActiveJob(conv.id) !== undefined
    || (streaming.isStreamHandoffActive(conv.id) && streaming.getStreamHandoffToken(conv.id) !== turn);
  return isRecentPart(conv.messages) ? replaceByLoad(conv, false, why, busy) : conv;
}

/** Until no turn is starting: it runs, or gave up. */
async function startingTurnSettled(id: string, timeoutMs = 10_000): Promise<void> {
  for (const deadline = Date.now() + timeoutMs; streaming.isStreamHandoffActive(id) && Date.now() < deadline;) await Bun.sleep(10);
}

/** The only place where an object in memory is replaced; `busy` says whether anyone else holds it. */
async function replaceByLoad(current: Conversation, full: boolean, why: string, busy: () => boolean): Promise<Conversation> {
  const id = current.id;
  if (busy()) throw new Error("Cannot materialize a changing archive");
  const started = PROFILE_RUNTIME_LOADS ? performance.now() : 0;
  for (let attempt = 0; attempt < 8; attempt++) {
    flush(id);
    await persistence.saved(id);
    const result = await loadConversationOffThread(id, full);
    if (result && conversations.get(id) === current && !busy() && !dirty.has(id) && persistence.adoptLoadedConversation(result)) {
      releaseArchiveWindow(current.messages);
      // All of it is stored as it was in memory. A turn about to continue the goal knows it by the object (goalAtAdmission).
      result.conversation.goal = current.goal;
      result.conversation.effort = normalizeEffort(current.provider, current.model, result.conversation.effort);
      retainConversation(result.conversation);
      logRuntimeLoad(result, started, { why });
      return result.conversation;
    }
    if (result) releaseArchiveWindow(result.conversation.messages, result.window?.handle);
    // A rename or a mark meanwhile is no reason to give up; anything else is.
    if (!result || conversations.get(id) !== current || busy()) break;
  }
  throw new Error("Conversation changed while materializing its archive");
}

/**
 * The messages in use before those in memory of a chat that begins at a recent
 * prompt, for what needs them once while the conversation goes on. Nothing in
 * memory changes: older rows are never rewritten while a recent part is held.
 * None when a compaction since stands for them.
 */
export async function readOlderMessages(conv: Conversation, why: string): Promise<StoredMessage[]> {
  const window = archiveWindow(conv.messages);
  if (!window || !lacksOlderMessages(conv)) return [];
  const started = PROFILE_RUNTIME_LOADS ? performance.now() : 0;
  await persistence.saved(conv.id).catch(() => {});
  const result = await loadConversationOffThread(conv.id);
  if (!result) throw new Error(`Conversation ${conv.id} is no longer stored`);
  try {
    const { messages } = result.conversation, from = result.window?.sparse?.userCount === undefined ? 0 : result.window.prefixSequence;
    const older = messages.slice(0, window.prefixSequence - from);
    const replayed = (from ? result.window!.prefixHistoryCount : 0) + older.filter(isReplayHistoryMessage).length;
    if (from > window.prefixSequence || older.length !== window.prefixSequence - from || replayed !== window.prefixHistoryCount) {
      throw new Error(`The older messages of ${conv.id} no longer fit those in memory`);
    }
    logRuntimeLoad(result, started, { why });
    return older;
  } finally { releaseArchiveWindow(result.conversation.messages, result.window?.handle); }
}

/** What a conversation in memory says of these; undefined where only the store knows. */
const inMemory = {
  hasOwnerChatPrompt(id: string): boolean | undefined {
    const cached = conversations.get(id);
    if (cached?.messages.some(m => m.metadata?.messageId && !m.metadata.automation && isRealUserMessage(m))) return true;
    return cached && !archiveWindow(cached.messages) ? false : undefined;
  },
  findChatMessage(id: string): null | undefined {
    const cached = conversations.get(id);
    return cached && !archiveWindow(cached.messages)?.sparse ? null : undefined;
  },
  hasMessageMetadata(id: string, fields: Record<string, string | number | boolean>, search: MetadataSearch = {}): boolean | undefined {
    const cached = conversations.get(id);
    if (cached?.messages.some(message => messageHasMetadata(message, fields, search.role))) return true;
    return cached && !archiveWindow(cached.messages)?.sparse ? false : undefined;
  },
  hasUserTask(id: string, startedAt: number, task: string): boolean | undefined {
    return conversations.get(id)?.messages.some(message => !isArchivedMessage(message) && message.role === "user"
      && message.metadata?.system !== true && message.metadata?.startedAt === startedAt
      && (typeof message.content === "string" ? message.content === task
        : message.content.some(block => block.type === "text" && block.text === task))) || undefined;
  },
  completedTaskReply(id: string, startedAt: number, notificationId?: string): TaskReply | null | undefined {
    const messages = conversations.get(id)?.messages;
    const index = messages ? taskReplyIndex(messages, startedAt, notificationId) : -1;
    if (!messages || index < 0 || isArchivedMessage(messages[index])) return undefined;
    // A time match in the loaded tail cannot rule out an earlier marked answer.
    if (notificationId !== undefined && messages[index].metadata?.subagentTaskResult !== notificationId
        && archiveWindow(messages)?.sparse) return undefined;
    return taskReplyFromHistory(messages, index, notificationId);
  },
};

/** An outstanding offer or a prompt still being stored can already belong to the old parent. */
export function isSubagentNotificationInFlight(id: string, notificationId: string): boolean {
  return messageQueue.isSubagentNotificationInFlight(id, notificationId)
    || conversations.get(id)?.messages.findLast(message => message.metadata?.subagentNotificationId === notificationId) !== undefined;
}

export function hasUserTask(id: string, startedAt: number, task: string): boolean {
  return inMemory.hasUserTask(id, startedAt, task) ?? persistence.hasUserTask(id, startedAt, task);
}
export function completedTaskReply(id: string, startedAt: number, notificationId?: string): TaskReply | null {
  const known = inMemory.completedTaskReply(id, startedAt, notificationId);
  return known === undefined ? persistence.completedTaskReply(id, startedAt, notificationId) : known;
}
export function completedTaskText(id: string, startedAt: number, notificationId?: string): string[] | null {
  return completedTaskReply(id, startedAt, notificationId)?.text ?? null;
}
/**
 * Look up a delivery receipt or another question about stored messages.
 * The worker can read old prompts without loading the chat on the main
 * thread. It does not see saves under way.
 */
export async function askOffThread<Q extends keyof typeof inMemory>(question: Q, ...args: Parameters<SqliteConversationStore[Q]>): Promise<ReturnType<SqliteConversationStore[Q]>> {
  type Answer = ReturnType<SqliteConversationStore[Q]>;
  const known = (inMemory[question] as (...args: unknown[]) => Answer | undefined)(...args);
  if (known !== undefined) return known;
  if (storedInSqlite(args[0])) {
    try { return await askStoreOffThread(question, args); }
    catch (error) { log("warn", `conversations: ${question} is read on the main thread: ${error instanceof Error ? error.message : error}`); }
  }
  return (persistence[question] as (...args: unknown[]) => Answer)(...args);
}
/** A pasted image's base64 as its chat's stored rows have it, looked for in a worker: that reads all of the chat's images. */
export async function findStoredImage(id: string, imageId: string): Promise<string | null> {
  if (!storedInSqlite(id)) return null;
  await persistence.saved(id).catch(() => {});
  return askStoreOffThread("findImage", [id, imageId]);
}
/** Whether a queue entry's prompt is in its chat, by this daemon or an earlier one. The caller waited: look again at what it relies on. */
export async function queueEntryDelivered(convId: string, queueEntryId: string, createdAt?: number): Promise<boolean> {
  const known = messageQueue.queuedMessageDelivered(queueEntryId, createdAt);
  return known ?? (await askOffThread("hasMessageMetadata", convId, { queueEntryId }, Number.isFinite(createdAt) ? { since: createdAt } : {})
    || messageQueue.queuedMessageDelivered(queueEntryId, createdAt) === true);
}
/** At the start: forget the loaded queue entries that are in their chats already. Until that is read, no turn takes any of those chats. */
export async function dropDeliveredQueueEntries(): Promise<number> {
  const entries = messageQueue.listInternalQueuedMessages();
  // A prompt that reached history before a crash is no longer editable or
  // available to pull into a draft. Reserve only the IDs under review.
  using checking = messageQueue.holdQueuedInputs(entries);
  const chats = new Set(entries.map(entry => entry.convId));
  for (const id of chats) messageQueue.suspendQueuedMessageDelivery(id);
  try {
    const checks = await Promise.allSettled(entries.map(entry => queueEntryDelivered(entry.convId, entry.id)));
    return messageQueue.finishReceiptChecks(entries, checks);
  } finally {
    for (const id of chats) messageQueue.resumeQueuedMessageDelivery(id);
  }
}
/** Who runs a chat and what it may do, from memory: chats nobody opened are asked about on every kind of wake. */
export function getPolicyMetadata(id: string): Pick<Conversation, "provider" | "model"> & NonNullable<PersistedConversationSummary["policy"]> | null {
  const summary = conversations.get(id) ?? summaries.get(id);
  if (!summary) return null;
  const { subagentMaxDepth = null, subagentPolicy = null } = "messages" in summary ? summary : summary.policy ?? {};
  return { provider: summary.provider, model: summary.model, subagentMaxDepth, subagentPolicy };
}
/** What a subagent's entry in its parent's Tasks panel shows: its prompt excerpt, else (older records) its title. */
export function subagentTaskTitle(id: string): string | undefined {
  return getPolicyMetadata(id)?.subagentPolicy?.taskLabel?.trim() || getIndexedSummary(id)?.title.trim() || undefined;
}
export function hasToolBlock(id: string, type: "tool_use" | "tool_result", toolId: string, name?: string): boolean {
  const cached = conversations.get(id);
  if (cached?.messages.some(message => !isArchivedMessage(message) && Array.isArray(message.content)
    && message.content.some(block => type === "tool_use"
      ? block.type === type && block.id === toolId && (!name || block.name === name)
      : block.type === type && block.tool_use_id === toolId))) return true;
  return persistence.hasToolBlock(id, type, toolId, name);
}
/** Check indexed existence without parsing and retaining the canonical transcript. */
export function hasConversation(id: string): boolean {
  return summaries.has(id) || conversations.has(id);
}

export function hasFolder(id: string): boolean {
  return folders.has(id);
}

/** Check whether a soft-deleted conversation still reserves this ID for undo. */
export function hasDeletedConversation(id: string): boolean {
  return persistence.hasDeletedConversation(id);
}

export interface SetGoalOptions {
  maxTimeMs?: number;
  pausedByUser?: boolean;
}

export function setGoal(id: string, objective: string, options: SetGoalOptions = {}): ConversationGoal | null {
  const conv = get(id);
  const trimmed = objective.trim();
  if (!conv || !trimmed) return null;
  const now = Date.now();
  conv.goal = {
    objective: trimmed,
    status: "active",
    ...(options.maxTimeMs === undefined ? {} : { maxTimeMs: options.maxTimeMs }),
    createdAt: now,
    updatedAt: now,
    turns: 0,
    activeMs: 0,
    activeSince: now,
  };
  if (options.pausedByUser) applyGoalStatus(conv.goal, "paused", "Paused by user.", now);
  markDirty(id);
  flush(id);
  return conv.goal;
}

export function updateGoalStatus(
  id: string,
  status: ConversationGoalStatus,
  options: { reason?: string } = {},
): ConversationGoal | null {
  if (!conversations.has(id) && persistence.isSqliteConversationStore()) {
    const goal = persistence.updateIndexedGoalStatus(id, status, options.reason);
    const summary = summaries.get(id);
    if (summary && goal) summary.goal = goal;
    return goal;
  }
  const conv = get(id);
  if (!conv?.goal) return null;
  applyGoalStatus(conv.goal, status, options.reason);
  markDirty(id);
  flush(id);
  return conv.goal;
}

export function clearGoal(id: string): boolean {
  const conv = get(id);
  if (!conv?.goal) return false;
  conv.goal = null;
  markDirty(id);
  flush(id);
  return true;
}

export function incrementGoalTurns(id: string): ConversationGoal | null {
  const conv = get(id);
  if (!conv?.goal) return null;
  conv.goal.turns += 1;
  conv.goal.updatedAt = Date.now();
  markDirty(id);
  flush(id);
  return conv.goal;
}

function removeConversationState(id: string, trash = false): boolean {
  const existed = summaries.has(id) || conversations.has(id);
  if (!existed) return false;
  // Foreground tools are not yet in the detached-task registry. Abort the turn
  // before discarding its controller so their tool signal can terminate them.
  streaming.getActiveJob(id)?.abort();
  stopBackgroundTasksForConversation(id);
  notifyConversationRemoved(id);
  evictCachedConversation(id);
  renderSnapshotCache.delete(id);
  historyRevs.delete(id);
  summaries.delete(id);
  dirty.delete(id);
  messageContentDirty.delete(id);
  contextAttributionDirty.delete(id);
  const wasUnread = unread.delete(id);
  streaming.clearActiveJob(id);
  streaming.clearStreamHandoff(id);
  streaming.resetChunkCounter(id);
  try {
    messageQueue.clearQueuedMessages(id, entry => {
      if (!isEditedQueuedNotice(entry)) return;
      if (trash) return "park";
      // Permanent removal has no undo. Its other copy must never be sent
      // to a new app that happens to reuse the same conversation ID.
      acknowledgeSubagentNotification(entry.subagentNotificationId!);
      return "purge";
    });
    if (persistence.hasConversationUnwindReceipt(id)) {
      // Deletion can follow a recovered unwind whose prior queue write failed. Make
      // the current snapshot durable before removing its last tombstone receipt.
      messageQueue.persistQueuedMessagesSnapshot();
      persistence.removeConversationUnwindReceipt(id);
    }
  } catch (err) {
    // The deletion is already committed: stopping here would leave the rest of
    // its batch in memory, where undo refuses to restore over it. The queue
    // scheduler drops entries whose conversation is gone.
    log("error", `conversations: failed to clear queued messages of deleted ${id}: ${err instanceof Error ? err.message : String(err)}`);
  }
  streaming.clearGoalContinuationAfterStream(id);
  streaming.clearHistoryUnwindPending(id);
  return wasUnread;
}

function stopConversationWorkspaceUsers(id: string): void {
  notifyConversationRemoving(id);
  streaming.getActiveJob(id)?.abort();
  stopBackgroundTasksForConversation(id);
}

/**
 * Moves deleted conversations' files to the trash at its second call: made once
 * the deletion is stored (one that comes back after a crash still has its
 * files) and once nothing of theirs is running, in either order.
 */
function trashWorkspacesAfter(ids: readonly string[]): () => void {
  let calls = 0;
  return () => { if (++calls === 2) ids.forEach(trashWorkspaceAfterConversation); };
}

function trashWorkspaceAfterConversation(id: string): void {
  try {
    trashConversationWorkspace(id);
  } catch (err) {
    // The durable conversation deletion already committed. Preserve data in its
    // live location rather than risking overwrite or destructive cleanup.
    log("error", `conversations: failed to trash workspace for ${id}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Fold targeted overlays through the canonical live object before trashing. */
function materializeConversationOverlaysForTrash(id: string): void {
  // SQLite writes sidebar changes and unwinds to the canonical rows (an
  // unwind's receipt only guards its queue cleanup): there is nothing to fold,
  // so a cold conversation is not loaded, which would throw. Only a loaded
  // one's unsaved changes are saved.
  if (storedInSqlite(id)) {
    flush(id);
    return;
  }
  if (!dirty.has(id)
      && !persistence.hasConversationSidebarState(id)
      && !persistence.hasConversationUnwindReceipt(id)) return;
  const conv = get(id);
  if (!conv) return;
  markDirty(id);
  flush(id);
}

export function removeMany(ids: string[], recordUndo = true): string[] {
  const seen = new Set<string>();
  const existing: string[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (streaming.isHistoryUnwindPending(id) || inFlightUnwinds.has(id)) {
      log("warn", `conversations: refusing to delete ${id} while a history unwind is pending`);
      continue;
    }
    if (summaries.has(id) || conversations.has(id)) existing.push(id);
  }
  if (existing.length === 0) return [];

  for (const id of existing) materializeConversationOverlaysForTrash(id);
  const trashFiles = trashWorkspacesAfter(existing);
  const moved = persistence.trashConversations(existing, recordUndo, trashFiles);
  if (moved.length === 0) return [];

  for (const id of moved) stopConversationWorkspaceUsers(id);
  trashFiles();
  let unreadChanged = false;
  for (const id of moved) {
    displayPageStore.removeDisplayProjection(id);
    unreadChanged = removeConversationState(id, true) || unreadChanged;
  }
  if (unreadChanged) saveUnreadState();
  saveSummaryIndex();
  return moved;
}

export function remove(id: string): boolean {
  return removeMany([id]).length > 0;
}

function deleteConversationWithoutUndo(id: string): boolean {
  if (streaming.isHistoryUnwindPending(id) || inFlightUnwinds.has(id)) {
    log("warn", `conversations: refusing to delete ${id} while a history unwind is pending`);
    return false;
  }
  materializeConversationOverlaysForTrash(id);
  const trashFiles = trashWorkspacesAfter([id]);
  if (persistence.trashConversations([id], false, trashFiles).length === 0) return false;
  stopConversationWorkspaceUsers(id);
  trashFiles();
  displayPageStore.removeDisplayProjection(id);
  const unreadChanged = removeConversationState(id, true);
  if (unreadChanged) saveUnreadState();
  saveSummaryIndex();
  return true;
}

/**
 * Delete an app conversation for good: no trash, no undo entry. Its
 * workspace is the caller's (app-api.ts), which removes only one the daemon
 * created and never an app-supplied cwd.
 */
export function purge(id: string): boolean {
  if (!summaries.has(id) && !conversations.has(id)) return false;
  if (streaming.isHistoryUnwindPending(id) || inFlightUnwinds.has(id)) {
    log("warn", `conversations: refusing to delete ${id} while a history unwind is pending`);
    return false;
  }
  stopConversationWorkspaceUsers(id);
  if (!isEphemeralConversation(id)) persistence.purgeConversation(id);
  if (pendingSystemInstructions.delete(id)) savePendingSystemInstructions();
  if (pendingModelSelections.delete(id)) savePendingModelSelections();
  displayPageStore.removeDisplayProjection(id);
  const unreadChanged = removeConversationState(id);
  if (unreadChanged) saveUnreadState();
  saveSummaryIndex();
  return true;
}

export type UndoDeleteResult =
  | { type: "conversation"; conversation: Conversation }
  | { type: "conversations"; conversations: Conversation[] }
  | {
      type: "sidebar_state";
      deletedConvIds?: string[];
      restoredConvIds?: string[];
      updatedConvIds?: string[];
      folderInstructions?: { folderId: string; text: string }[];
    };

type SidebarUndoDirection = "undo" | "redo";

function pushOppositeSidebarEntry(direction: SidebarUndoDirection, entry: persistence.TrashStackEntry): void {
  try {
    if (direction === "undo") persistence.pushRedoEntry(entry);
    else persistence.pushUndoEntry(entry);
  } catch (err) {
    log("error", `conversations: failed to record sidebar ${direction === "undo" ? "redo" : "undo"} entry: ${err}`);
  }
}

function restoreConversationsFromTrash(conversationIds: string[]): Conversation[] {
  for (const id of conversationIds) {
    if (hasConversation(id)) {
      throw new ConversationWorkspaceRestoreError(
        `Refusing to overwrite existing live conversation: ${id}`,
      );
    }
    assertConversationWorkspaceRestorable(id);
  }

  let restored: Conversation[];
  try {
    restored = persistence.restoreConversationsFromTrash(conversationIds);
  } catch (err) {
    throw new ConversationWorkspaceRestoreError(`Conversation restore failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  for (const conv of restored) {
    try {
      // Transcript state commits first. A crash before this rename is repaired by
      // ensureConversationWorkspace on first use, so the deleted data always
      // remains recoverable rather than being attached to a different transcript.
      restoreConversationWorkspace(conv.id);
    } catch (err) {
      log("error", `conversations: restored ${conv.id}, but its workspace remains recoverable in trash: ${err instanceof Error ? err.message : String(err)}`);
    }
    retainConversation(conv);
    updateSummaryFromConversation(conv);
    if (!persistence.isSqliteConversationStore()) scheduleDisplayIndex(conv.id);
  }
  if (restored.length > 0) saveSummaryIndex();
  return restored;
}

function sidebarStateWithDeleted(deletedConvIds: string[]): UndoDeleteResult | null {
  return deletedConvIds.length > 0 ? { type: "sidebar_state", deletedConvIds } : null;
}

function applySidebarStackEntry(entry: persistence.TrashStackEntry, direction: SidebarUndoDirection): UndoDeleteResult | null {
  if (entry.type === "conversation") {
    const restored = restoreConversationsFromTrash([entry.id]);
    if (restored.length === 0) return null;
    pushOppositeSidebarEntry(direction, { type: "conversation_removed", id: restored[0].id });
    log("info", `conversations: restored ${restored[0].id} from trash`);
    return { type: "conversation", conversation: restored[0] };
  }

  if (entry.type === "conversations") {
    const restored = restoreConversationsFromTrash(entry.ids);
    if (restored.length === 0) return null;
    const ids = restored.map(conv => conv.id);
    pushOppositeSidebarEntry(direction, { type: "conversations_removed", ids });
    log("info", `conversations: restored ${restored.length} conversations from trash`);
    return { type: "conversations", conversations: restored };
  }

  if (entry.type === "conversation_removed") {
    const deleted = deleteConversationWithoutUndo(entry.id);
    if (!deleted) return null;
    pushOppositeSidebarEntry(direction, { type: "conversation", id: entry.id });
    return { type: "sidebar_state", deletedConvIds: [entry.id] };
  }

  if (entry.type === "conversations_removed") {
    const deletedIds = removeMany(entry.ids, false);
    if (deletedIds.length === 0) return null;
    pushOppositeSidebarEntry(direction, deletedIds.length === 1 ? { type: "conversation", id: deletedIds[0] } : { type: "conversations", ids: deletedIds });
    return sidebarStateWithDeleted(deletedIds);
  }

  if (entry.type === "folder_recursive") {
    const restored = restoreConversationsFromTrash(entry.conversationIds);
    for (const folder of entry.folders) {
      folders.set(folder.id, { ...folder });
    }
    saveFolderState();
    restoreFolderInstructions(entry.instructions);
    saveSummaryIndex();
    pushOppositeSidebarEntry(direction, { type: "folder_recursive_removed", folderId: entry.folderId });
    log("info", `conversations: restored folder tree from trash (${entry.folders.length} folders, ${restored.length} conversations)`);
    return { type: "sidebar_state", restoredConvIds: restored.map(conv => conv.id) };
  }

  if (entry.type === "folder_recursive_removed") {
    const folderIds = descendantFolderIdsIncluding(entry.folderId);
    const folderSnapshots = [...folders.values()]
      .filter(candidate => folderIds.has(candidate.id))
      .map(candidate => ({ ...candidate }));
    const conversationIds = [...summaries.values()]
      .filter(summary => summary.folderId && folderIds.has(summary.folderId))
      .map(summary => summary.id);
    if (folderSnapshots.length === 0 && conversationIds.length === 0) return null;
    const instructions = folderInstructionSnapshots(folderIds);
    if (!deleteFolder(entry.folderId, "recursive", false)) return null;
    pushOppositeSidebarEntry(direction, { type: "folder_recursive", folderId: entry.folderId, folders: folderSnapshots, conversationIds, ...instructions });
    return sidebarStateWithDeleted(conversationIds) ?? { type: "sidebar_state" };
  }

  if (entry.type === "folder_unwrap") {
    folders.set(entry.folder.id, { ...entry.folder });
    // Apply the whole undo before a later move can interleave. Restoring
    // sidebar columns needs no transcript, even for a cold child.
    restoreSidebarItemSnapshots(entry.children, true);
    restoreFolderInstructions(entry.instructions);
    saveSummaryIndex();
    pushOppositeSidebarEntry(direction, { type: "folder_unwrapped", folderId: entry.folder.id });
    log("info", `conversations: restored unwrapped folder ${entry.folder.id}`);
    return { type: "sidebar_state" };
  }

  if (entry.type === "folder_unwrapped") {
    const folder = folders.get(entry.folderId);
    if (!folder) return null;
    const undoEntry: persistence.TrashStackEntry = { type: "folder_unwrap", folder: { ...folder }, children: childSnapshots(entry.folderId), ...folderInstructionSnapshots([entry.folderId]) };
    if (!deleteFolder(entry.folderId, "unwrap", false)) return null;
    pushOppositeSidebarEntry(direction, undoEntry);
    return { type: "sidebar_state" };
  }

  if (entry.type === "sidebar_items") {
    const inverseItems = sidebarItemSnapshots(entry.items.map(snapshot => snapshot.item));
    if (!restoreSidebarItemSnapshots(entry.items)) return null;
    if (inverseItems.length > 0) pushOppositeSidebarEntry(direction, { type: "sidebar_items", items: inverseItems });
    return { type: "sidebar_state" };
  }

  if (entry.type === "folder_created") {
    restoreSidebarItemSnapshots(entry.movedItems);
    const folder = folders.get(entry.folder.id);
    if (folder) {
      const remainingChildren: SidebarItemRef[] = sidebarEntries(entry.folder.id).map(child => ({ type: child.type, id: child.id }));
      if (remainingChildren.length > 0) {
        moveSidebarItems(remainingChildren, entry.folder.parentId ?? null, { type: "folder", id: entry.folder.id }, {}, false);
      }
      folders.delete(entry.folder.id);
      if (folderInstructions.delete(entry.folder.id)) saveFolderInstructionsState();
      saveFolderState();
    }
    saveSummaryIndex();
    pushOppositeSidebarEntry(direction, { type: "folder_create", folder: entry.folder, items: entry.movedItems.map(snapshot => snapshot.item) });
    log("info", `conversations: removed created folder ${entry.folder.id}`);
    return { type: "sidebar_state", folderInstructions: [{ folderId: entry.folder.id, text: "" }] };
  }

  if (entry.type === "folder_create") {
    if (folders.has(entry.folder.id)) return null;
    const movedItems = sidebarItemSnapshots(entry.items);
    folders.set(entry.folder.id, { ...entry.folder });
    saveFolderState();
    if (entry.items.length > 0) moveSidebarItems(entry.items, entry.folder.id, undefined, {}, false);
    pushOppositeSidebarEntry(direction, { type: "folder_created", folder: entry.folder, movedItems });
    return { type: "sidebar_state" };
  }

  if (entry.type === "folder_renamed") {
    const folder = folders.get(entry.folderId);
    if (!folder) return null;
    const inverse = { type: "folder_renamed" as const, folderId: entry.folderId, previousName: folder.name, previousUpdatedAt: folder.updatedAt };
    folder.name = entry.previousName;
    folder.updatedAt = entry.previousUpdatedAt;
    saveFolderState();
    pushOppositeSidebarEntry(direction, inverse);
    return { type: "sidebar_state" };
  }

  if (entry.type === "conversation_marked" && !conversations.has(entry.convId) && persistence.isSqliteConversationStore()) {
    // A conversation that isn't loaded: like mark(), change its presentation
    // row only. A synchronous get() here throws once async loading is
    // required, and the failed entry then sat on top of the undo stack.
    const summary = summaries.get(entry.convId);
    if (!summary || !persistence.updateConversationPresentation(entry.convId, { marked: entry.marked })) return null;
    pushOppositeSidebarEntry(direction, { type: "conversation_marked", convId: entry.convId, marked: summary.marked });
    summary.marked = entry.marked; saveSummaryIndex();
    return { type: "sidebar_state", updatedConvIds: [entry.convId] };
  }

  if (entry.type === "conversation_marked") {
    const conv = get(entry.convId);
    if (!conv) return null;
    const inverse = { type: "conversation_marked" as const, convId: entry.convId, marked: conv.marked };
    conv.marked = entry.marked;
    markDirty(conv.id);
    flush(conv.id);
    pushOppositeSidebarEntry(direction, inverse);
    return { type: "sidebar_state", updatedConvIds: [conv.id] };
  }

  if (entry.type === "conversation_renamed" && !conversations.has(entry.convId) && persistence.isSqliteConversationStore()) {
    const summary = summaries.get(entry.convId);
    if (!summary || !persistence.updateConversationPresentation(entry.convId, { title: entry.title })) return null;
    pushOppositeSidebarEntry(direction, { type: "conversation_renamed", convId: entry.convId, title: summary.title });
    summary.title = entry.title; saveSummaryIndex();
    return { type: "sidebar_state", updatedConvIds: [entry.convId] };
  }

  if (entry.type === "conversation_renamed") {
    const conv = get(entry.convId);
    if (!conv) return null;
    const inverse = { type: "conversation_renamed" as const, convId: entry.convId, title: conv.title };
    conv.title = entry.title;
    markDirty(conv.id);
    flush(conv.id);
    pushOppositeSidebarEntry(direction, inverse);
    return { type: "sidebar_state", updatedConvIds: [conv.id] };
  }

  if (entry.type === "conversation_cloned") {
    const deleted = deleteConversationWithoutUndo(entry.convId);
    if (!deleted) return null;
    pushOppositeSidebarEntry(direction, { type: "conversation", id: entry.convId });
    return { type: "sidebar_state", deletedConvIds: [entry.convId] };
  }

  if (entry.type === "folder_instructions") {
    const folder = folders.get(entry.folderId);
    if (!folder) return null;
    const current = folderInstructions.get(entry.folderId) ?? "";
    if (entry.text) folderInstructions.set(entry.folderId, entry.text);
    else folderInstructions.delete(entry.folderId);
    folder.updatedAt = Date.now();
    saveFolderInstructionsState();
    saveFolderState();
    pushOppositeSidebarEntry(direction, { type: "folder_instructions", folderId: entry.folderId, text: current });
    return { type: "sidebar_state", folderInstructions: [{ folderId: entry.folderId, text: entry.text }] };
  }

  return null;
}

/** Restore the most recent undoable sidebar operation, or null if the undo stack is empty. */
export type AsyncUndoDeleteResult = Exclude<UndoDeleteResult, { type: "conversation" | "conversations" }>
  | { type: "conversation"; conversation: Pick<Conversation, "id"> }
  | { type: "conversations"; conversations: Array<Pick<Conversation, "id">> };

let sidebarHistoryTail: Promise<unknown> = Promise.resolve();
function applySidebarHistoryAsync(direction: SidebarUndoDirection): Promise<AsyncUndoDeleteResult | null> {
  const operation = sidebarHistoryTail.catch(() => {}).then(() => {
    if (!persistence.isSqliteConversationStore()) return direction === "undo" ? undoDelete() : redoDelete();
    const entry = direction === "undo" ? persistence.popUndoEntry() : persistence.popRedoEntry();
    if (!entry) return null;
    try {
      if (entry.type === "conversation" || entry.type === "conversations" || entry.type === "folder_recursive") {
        const ids = entry.type === "conversation" ? [entry.id] : entry.type === "conversations" ? entry.ids : entry.conversationIds;
        for (const id of ids) {
          if (hasConversation(id)) throw new ConversationWorkspaceRestoreError(`Refusing to overwrite live conversation ${id}`);
          assertConversationWorkspaceRestorable(id);
        }
        const restored = persistence.restoreConversationSummariesFromTrash(ids);
        for (const summary of restored) {
          summaries.set(summary.id, summary);
          try { restoreConversationWorkspace(summary.id); }
          catch (error) { log("error", `conversations: restored ${summary.id}, workspace remains recoverable: ${error}`); }
        }
        if (entry.type === "folder_recursive") {
          for (const folder of entry.folders) folders.set(folder.id, { ...folder });
          saveFolderState();
          restoreFolderInstructions(entry.instructions);
          pushOppositeSidebarEntry(direction, { type: "folder_recursive_removed", folderId: entry.folderId });
          return { type: "sidebar_state" as const, restoredConvIds: restored.map(summary => summary.id) };
        }
        if (!restored.length) return null;
        pushOppositeSidebarEntry(direction, entry.type === "conversation"
          ? { type: "conversation_removed", id: restored[0].id }
          : { type: "conversations_removed", ids: restored.map(summary => summary.id) });
        return entry.type === "conversation"
          ? { type: "conversation" as const, conversation: restored[0] }
          : { type: "conversations" as const, conversations: restored };
      }
      return applySidebarStackEntry(entry, direction);
    } catch (error) {
      if (direction === "undo") persistence.pushUndoEntry(entry);
      else persistence.pushRedoEntry(entry);
      log("error", `conversations: failed async ${direction}: ${error}`);
      return null;
    }
  });
  sidebarHistoryTail = operation;
  return operation;
}

export function undoDeleteAsync(): Promise<AsyncUndoDeleteResult | null> { return applySidebarHistoryAsync("undo"); }
export function redoDeleteAsync(): Promise<AsyncUndoDeleteResult | null> { return applySidebarHistoryAsync("redo"); }

export function undoDelete(): UndoDeleteResult | null {
  let entry: persistence.TrashStackEntry | null = null;
  try {
    entry = persistence.popUndoEntry();
    return entry ? applySidebarStackEntry(entry, "undo") : null;
  } catch (err) {
    if (entry && err instanceof ConversationWorkspaceRestoreError) {
      try { persistence.pushUndoEntry(entry); } catch (restoreErr) {
        log("error", `conversations: failed to preserve blocked undo entry: ${restoreErr}`);
      }
    }
    log("error", `conversations: failed to undo sidebar entry: ${err}`);
    return null;
  }
}

/** Re-apply the most recently undone sidebar operation, or null if redo is empty. */
export function redoDelete(): UndoDeleteResult | null {
  let entry: persistence.TrashStackEntry | null = null;
  try {
    entry = persistence.popRedoEntry();
    return entry ? applySidebarStackEntry(entry, "redo") : null;
  } catch (err) {
    if (entry && err instanceof ConversationWorkspaceRestoreError) {
      try { persistence.pushRedoEntry(entry); } catch (restoreErr) {
        log("error", `conversations: failed to preserve blocked redo entry: ${restoreErr}`);
      }
    }
    log("error", `conversations: failed to redo sidebar entry: ${err}`);
    return null;
  }
}
export function setModel(
  id: string,
  provider: ProviderId,
  model: ModelId,
  effort: EffortLevel,
  fastMode: FastMode,
): boolean {
  const conv = get(id);
  if (!conv) return false;
  // Another provider counts tokens its own way; one provider's models keep the last figure
  // until the next turn reports theirs.
  if (conv.provider !== provider) conv.lastContextTokens = null;
  conv.provider = provider;
  conv.model = model;
  conv.effort = effort;
  conv.fastMode = fastMode;
  conv.updatedAt = Date.now();
  markDirty(id);
  flush(id);
  return true;
}

function savePendingModelSelections(): void {
  const durable = [...pendingModelSelections].filter(([id]) => !isEphemeralConversation(id));
  persistence.savePendingModelSelectionsJson(Object.fromEntries(durable));
}

function parsePendingModelSelection(value: unknown): PendingModelSelection | null {
  if (!value || typeof value !== "object") return null;
  const { provider, model, effort, fastMode } = value as Record<string, unknown>;
  if (typeof provider !== "string" || typeof model !== "string" || typeof effort !== "string") return null;
  return { provider: provider as ProviderId, model, effort: effort as EffortLevel, ...(isFastMode(fastMode) ? { fastMode } : {}) };
}

/** The model switch waiting for this conversation's turn to end, if any. */
export function getPendingModel(id: string): PendingModelSelection | null {
  return pendingModelSelections.get(id) ?? null;
}

/**
 * Queue (or with null, drop) a model switch for when the running turn ends.
 * Only the newest selection counts.
 */
export function setPendingModel(id: string, selection: PendingModelSelection | null): boolean {
  if (!summaries.has(id) && !conversations.has(id)) return false;
  if (selection) pendingModelSelections.set(id, { ...selection });
  else if (!pendingModelSelections.delete(id)) return true;
  savePendingModelSelections();
  return true;
}

/** Called after a queued model switch took effect (the daemon broadcasts the new summary). */
export function setPendingModelAppliedListener(listener: ((convId: string) => void) | null): void {
  pendingModelAppliedListener = listener;
}

/**
 * Make a queued model switch the conversation's model. `atTurnStart` is the
 * next turn starting (the conversation already counts as streaming then);
 * otherwise only an idle conversation takes it.
 */
export function applyPendingModel(id: string, atTurnStart = false): boolean {
  const selection = pendingModelSelections.get(id);
  if (!selection) return false;
  if (!atTurnStart && streaming.isStreaming(id)) return false;
  let conv: Conversation | undefined;
  try {
    conv = get(id);
  } catch {
    // Not loaded yet: the next turn's start applies it.
    return false;
  }
  // Deleted with undo mid-turn: it waits for the conversation to come back.
  if (!conv && hasDeletedConversation(id)) return false;
  pendingModelSelections.delete(id);
  savePendingModelSelections();
  if (!conv || !hasProvider(selection.provider)) {
    log("warn", `conversations: dropped queued model ${selection.provider}/${selection.model} for ${id}`);
    return false;
  }
  const effort = normalizeEffort(selection.provider, selection.model, selection.effort);
  const requestedSpeed = selection.fastMode ?? conv.fastMode;
  const fastMode = supportsFastMode(selection.provider, selection.model, requestedSpeed) ? requestedSpeed : false;
  setModel(id, selection.provider, selection.model, effort, fastMode);
  log("info", `conversations: queued model ${selection.provider}/${selection.model} (effort=${effort}) took effect for ${id}`);
  pendingModelAppliedListener?.(id);
  return true;
}

/** Apply every queued model switch whose conversation is idle (startup). */
export function applyAllPendingModels(): void {
  for (const id of [...pendingModelSelections.keys()]) applyPendingModel(id);
}

export function setEffort(id: string, effort: EffortLevel): boolean {
  const conv = get(id);
  if (!conv) return false;
  conv.effort = effort;
  markDirty(id);
  flush(id);
  return true;
}

export function setFastMode(id: string, enabled: FastMode): boolean {
  const conv = get(id);
  if (!conv) return false;
  conv.fastMode = enabled;
  markDirty(id);
  flush(id);
  return true;
}

export function rename(id: string, title: string, recordUndo = true): boolean {
  if (!conversations.has(id) && persistence.isSqliteConversationStore()) {
    const summary = summaries.get(id);
    if (!summary) return false;
    if (summary.title === title) return true;
    if (recordUndo) recordSidebarUndo({ type: "conversation_renamed", convId: id, title: summary.title });
    if (!persistence.updateConversationPresentation(id, { title })) return false;
    summary.title = title; saveSummaryIndex();
    return true;
  }
  const conv = get(id);
  if (!conv) return false;
  if (conv.title === title) return true;
  if (recordUndo) recordSidebarUndo({ type: "conversation_renamed", convId: id, title: conv.title });
  conv.title = title;
  markDirty(id);
  flush(id);
  return true;
}

function systemInstructionsLocked(id: string): boolean {
  return streaming.isStreaming(id) || streaming.isHistoryUnwindPending(id) || isHistoryPreparationPending(id);
}

function savePendingSystemInstructions(): void {
  const ephemeral = [...pendingSystemInstructions.keys()].filter(isEphemeralConversation);
  persistence.savePendingConversationInstructions(ephemeral.length === 0 ? pendingSystemInstructions
    : new Map([...pendingSystemInstructions].filter(([id]) => !isEphemeralConversation(id))));
}

/**
 * Set or update per-conversation system instructions. Empty text clears them.
 * While the conversation streams they wait (see pendingSystemInstructions) and
 * land when it goes idle; reads see them at once either way.
 */
export function setSystemInstructions(id: string, text: string): boolean {
  const conv = get(id);
  if (!conv) return false;
  const locked = systemInstructionsLocked(id);
  if (locked || archiveWindow(conv.messages)?.sparse) {
    if (text === (storedSystemInstructions(conv) ?? "")) pendingSystemInstructions.delete(id);
    else pendingSystemInstructions.set(id, text);
    savePendingSystemInstructions();
    invalidateRender(id);
    // Idle but not materialized (a turn ended just now): load it and apply.
    if (!locked) void applyPendingSystemInstructions(id);
    return true;
  }

  const hasExisting = conv.messages.length > 0 && conv.messages[0].role === "system_instructions";
  let changed = false;

  if (text === "") {
    // Clear: remove the system_instructions message if present
    if (hasExisting) {
      conv.messages.splice(0, 1);
      changed = true;
    }
  } else if (hasExisting) {
    // Update existing
    if (conv.messages[0].content !== text) {
      conv.messages[0].content = text;
      changed = true;
    }
  } else {
    // Insert new at the front
    conv.messages.unshift({ role: "system_instructions", content: text, metadata: null });
    changed = true;
  }

  if (changed) conv.updatedAt = Date.now();
  markDirty(id, "messages");
  flush(id);
  renderSnapshotCache.delete(id);
  if (pendingSystemInstructions.delete(id)) savePendingSystemInstructions();
  return true;
}

/** Write instructions saved mid-turn into history, once the conversation is idle. */
export async function applyPendingSystemInstructions(id: string): Promise<boolean> {
  if (!pendingSystemInstructions.has(id) || systemInstructionsLocked(id)) return false;
  let conv: Conversation | undefined;
  try {
    conv = await getFullAsync(id, "instructions edited");
  } catch (error) {
    // A turn started meanwhile; its end tries again.
    log("warn", `conversations: pending instructions for ${id} not applied yet: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
  if (!conv) {
    // Deleted with undo mid-turn: they wait for it to come back.
    if (!hasDeletedConversation(id) && pendingSystemInstructions.delete(id)) savePendingSystemInstructions();
    return false;
  }
  const text = pendingSystemInstructions.get(id);
  if (text === undefined || systemInstructionsLocked(id)) return false;
  if (archiveWindow(conv.messages)?.sparse) {
    // Setting them would come back here at once, without end.
    log("error", `conversations: pending instructions for ${id} not applied: its full load is still a part`);
    return false;
  }
  setSystemInstructions(id, text);
  log("info", `conversations: applied instructions saved mid-turn for ${id}`);
  return true;
}

/** Apply every pending instruction save whose conversation is idle (startup, after a restart). */
export function applyAllPendingSystemInstructions(): void {
  for (const id of [...pendingSystemInstructions.keys()]) void applyPendingSystemInstructions(id);
}

streaming.setStreamingIdleListener((id) => {
  // A restart also clears jobs, but an interrupted turn still owns its model.
  // Startup reserves replays before applying idle switches. On an ordinary
  // stop, apply synchronously so the stop's summary carries the new model.
  if (pendingModelSelections.has(id) && getDaemonShutdownMode() !== "restart") applyPendingModel(id);
  // After the finalizer that cleared the job has published its stop.
  if (pendingSystemInstructions.has(id)) queueMicrotask(() => void applyPendingSystemInstructions(id));
  scheduleCachePrune();
});

function storedSystemInstructions(conv: Conversation): string | null {
  const instruction = systemInstructionMessages(conv.messages)[0];
  if (instruction) return typeof instruction.content === "string" ? instruction.content : null;
  return null;
}

/** Get the per-conversation system instructions text, or null if none. */
export function getSystemInstructions(id: string): string | null {
  const conv = get(id);
  if (!conv) return null;
  const pending = pendingSystemInstructions.get(id);
  if (pending !== undefined) return pending || null;
  return storedSystemInstructions(conv);
}

/** Editor lookup. Null means missing, while an empty string is a valid clear.
 * Cold SQLite reads never admit a runtime window or displace an active chat. */
export async function loadSystemInstructions(id: string): Promise<string | null> {
  if (!storedInSqlite(id) || conversations.has(id)) {
    return getSystemInstructions(id) ?? (get(id) ? "" : null);
  }
  for (let attempt = 0; attempt < 8; attempt++) {
    await persistence.saved(id).catch(() => {});
    const read = await loadInstructionsOffThread(id);
    // A turn or pending save may have arrived while the worker was reading.
    const live = conversations.get(id);
    if (live) return pendingSystemInstructions.get(id) ?? storedSystemInstructions(live) ?? "";
    if (!persistence.conversationReadIsCurrent(id, read?.readRevision ?? null)) continue;
    return read ? pendingSystemInstructions.get(id) ?? read.text : null;
  }
  throw new Error(`Conversation ${id} kept changing during instruction loading`);
}

export function getFolderInstructions(folderId: string): string | null {
  return folders.has(folderId) ? folderInstructions.get(folderId) ?? "" : null;
}

export function getEffectiveFolderInstructions(folderId: string): string | null {
  return folders.has(folderId) ? formatFolderInstructionsForDisplay(folderId) ?? "" : null;
}

export function setFolderInstructions(folderId: string, text: string): boolean {
  const folder = folders.get(folderId);
  if (!folder) return false;
  const normalized = text.trim();
  const current = folderInstructions.get(folderId) ?? "";
  if (normalized === current) return true;
  recordSidebarUndo({ type: "folder_instructions", folderId, text: current });
  if (normalized) folderInstructions.set(folderId, normalized);
  else folderInstructions.delete(folderId);
  folder.updatedAt = Date.now();
  saveFolderInstructionsState();
  saveFolderState();
  return true;
}

export function getEffectiveSystemInstructions(id: string): string | null {
  const conv = get(id);
  if (!conv) return null;
  const parts: string[] = [];
  const inheritedText = typeof conv.subagentPolicy?.parentSystemInstructions === "string"
    ? conv.subagentPolicy.parentSystemInstructions.trim()
    : "";
  if (inheritedText) parts.push(`Inherited parent instructions:\n${inheritedText}`);
  const folderText = formatFolderInstructionsForDisplay(conv.folderId ?? null);
  if (folderText) parts.push(folderText);
  const conversationText = getSystemInstructions(id)?.trim();
  if (conversationText) parts.push(`Conversation instructions:\n${conversationText}`);
  return parts.length > 0 ? parts.join("\n\n") : null;
}

/**
 * Unwind a conversation to before the Nth user message (0-based).
 * Removes that user message and everything after it.
 * Also aborts any active stream and clears any queued messages.
 * Returns a promise that resolves when any active stream has stopped.
 */
export interface ConversationUnwindResult {
  status: "applied" | "already_applied";
  operationId: string;
  convId: string;
  userMessageIndex: number;
  historyTotalEntries: number;
  contextTokens: number | null;
  summary: ConversationSummary;
}

export class HistoryUnwindRefreshRequiredError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "HistoryUnwindRefreshRequiredError";
  }
}

const inFlightUnwinds = new Map<string, {
  operationId: string;
  promise: Promise<ConversationUnwindResult | null>;
}>();

/** Includes read/hash preflight, before destructive interruption acquires its lease. */
export function isHistoryPreparationPending(id: string): boolean { return inFlightUnwinds.has(id); }

export function releaseHistoryUnwindLease(id: string, operationId: string): void {
  streaming.clearHistoryUnwindPending(id, operationId);
}

type UnwindReview = Pick<UnwindConversationCommand, "expectedLastUser" | "expectedQueue">;

function requireReviewedTail(conv: Conversation, review: UnwindReview): void {
  if (review.expectedQueue && !messageQueue.canDiscardReviewedQueue(conv.id, review.expectedQueue)) {
    throw new Error("The queue changed. Review it before rewinding.");
  }
  if (review.expectedLastUser && !reviewedPromptMatches(conv, review.expectedLastUser)) {
    throw new Error("The conversation changed. Review it before rewinding.");
  }
}

export const STALE_REVIEWED_PROMPT = "The conversation changed. Review the last prompt before trying again.";

export function reviewedPromptMatches(conv: Conversation, expected: NonNullable<UnwindReview["expectedLastUser"]>): boolean {
  const window = archiveWindow(conv.messages);
  let index = archivedUserCount(conv.messages) - 1;
  let historyCount = window?.sparse ? window.prefixHistoryCount : 0;
  let last: StoredMessage | undefined;
  let lastHistoryCount = 0;
  for (const message of conv.messages) {
    if (isReplayHistoryMessage(message)) historyCount++;
    if (isRealUserMessage(message)) {
      last = message;
      lastHistoryCount = historyCount;
      index++;
    }
  }
  // Right after compaction the resident tail can contain just a divider
  // and assistant work. Its last prompt is still the one on the TUI page.
  if (!last && window?.sparse && index >= 0 && index === expected.index) {
    return persistence.archivedPromptMatches(conv.id, window.prefixSequence, expected);
  }
  const { startedAt, messageId, fingerprint } = expected;
  return !!last && index === expected.index
    && (startedAt === undefined || last.metadata?.startedAt === startedAt)
    && (messageId === undefined || last.metadata?.messageId === messageId)
    && (fingerprint === undefined || (displayPageStore.isPagedUserFingerprint(fingerprint)
      ? displayPageStore.pagedUserFingerprintMatches(fingerprint, conv.id, index, last)
      : historyPrefixHash(conv.messages, lastHistoryCount) === fingerprint));
}

export function unwindTo(
  id: string,
  userMessageIndex: number,
  operationId = `unwind-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  expectedStartedAt?: number,
  targetFingerprint?: string,
  deferLeaseRelease = false,
  onCommitted?: (result: ConversationUnwindResult) => void,
  review: UnwindReview = {},
): Promise<ConversationUnwindResult | null> {
  const inFlight = inFlightUnwinds.get(id);
  if (inFlight) {
    if (inFlight.operationId !== operationId) return Promise.resolve(null);
    return inFlight.promise.then((result) => result ? { ...result, status: "already_applied" } : null);
  }

  const promise = performUnwindTo(
    id,
    userMessageIndex,
    operationId,
    expectedStartedAt,
    targetFingerprint,
    deferLeaseRelease,
    onCommitted,
    review,
  );
  inFlightUnwinds.set(id, { operationId, promise });
  const clear = () => {
    if (inFlightUnwinds.get(id)?.promise === promise) inFlightUnwinds.delete(id);
  };
  void promise.then(clear, clear);
  return promise;
}

async function stopForUnwind(id: string, job: AbortController): Promise<boolean> {
  job.abort();
  const stopped = await waitForStreamStop(id);
  if (!stopped) log("warn", `conversations: stream for ${id} did not stop within timeout; refusing unsafe unwind`);
  return stopped;
}

/**
 * The conversation with the prompt an unwind goes back to: one that begins at
 * a later prompt has to be loaded whole. A running turn is stopped for that
 * only once the prompt is known to be there.
 */
async function conversationReaching(
  conv: Conversation, userMessageIndex: number, operationId: string, expectedStartedAt: number | undefined,
  review: UnwindReview,
): Promise<{ conv: Conversation; stopped: boolean } | null> {
  const id = conv.id, before = archivedUserCount(conv.messages), why = "unwind to an older prompt";
  if (!isRecentPart(conv.messages) || userMessageIndex >= before
      || persistence.getLastUnwindReceipt(conv)?.operationId === operationId) return { conv, stopped: false };
  if (streaming.getActiveJob(id)) {
    const target = (await readOlderMessages(conv, why)).filter(isRealUserMessage).at(userMessageIndex - before);
    if (!target || (expectedStartedAt !== undefined && target.metadata?.startedAt !== expectedStartedAt)) {
      log("warn", `conversations: refusing unwind to a prompt not among the older ones of ${id}: user index ${userMessageIndex}`);
      return null;
    }
  }
  const job = streaming.getActiveJob(id);
  if (!job) return { conv: await getWholeAsync(conv, why), stopped: false };
  // Reaching a prompt outside the recent window may itself stop a turn.
  const fingerprint = review.expectedLastUser?.fingerprint;
  if (fingerprint && !displayPageStore.isPagedUserFingerprint(fingerprint)) {
    await prepareArchiveHashes(conv.messages);
    if (streaming.getActiveJob(id) !== job || conversations.get(id) !== conv) return null;
  }
  requireReviewedTail(conv, review);
  if (!streaming.requestHistoryUnwind(id, operationId, job)) return null;
  messageQueue.suspendQueuedMessageDelivery(id);
  const continueGoal = streaming.consumeGoalContinuationAfterStream(id);
  try {
    if (!await stopForUnwind(id, job)) return null;
    // The lease made the stopped turn leave its last save out. It is needed if
    // the unwind fails after all, and the load has to see it.
    markDirty(id);
    return { conv: await getWholeAsync(conv, why), stopped: true };
  } catch (error) {
    throw new HistoryUnwindRefreshRequiredError(error instanceof Error ? error.message : String(error), { cause: error });
  } finally {
    // Until the unwind takes its own, isHistoryPreparationPending keeps turns away.
    messageQueue.resumeQueuedMessageDelivery(id);
    streaming.clearHistoryUnwindPending(id, operationId);
    if (streaming.consumeGoalContinuationAfterStream(id) || continueGoal) streaming.requestGoalContinuationAfterStream(id);
  }
}

async function performUnwindTo(
  id: string,
  userMessageIndex: number,
  operationId: string,
  expectedStartedAt: number | undefined,
  targetFingerprint: string | undefined,
  deferLeaseRelease: boolean,
  onCommitted: ((result: ConversationUnwindResult) => void) | undefined,
  review: UnwindReview,
): Promise<ConversationUnwindResult | null> {
  let loaded = conversations.get(id) ?? await getAsync(id);
  if (loaded && isRecentPart(loaded.messages)) {
    // A turn that is starting may need the whole chat too, and replace what is in memory.
    await startingTurnSettled(id);
    loaded = conversations.get(id) ?? await getAsync(id);
  }
  const reaching = loaded && await conversationReaching(loaded, userMessageIndex, operationId, expectedStartedAt, review);
  if (!reaching) return null;
  const conv = reaching.conv;
  if (archiveWindow(conv.messages)) await prepareArchiveHashes(conv.messages);
  const receipt = persistence.getLastUnwindReceipt(conv);
  if (receipt?.operationId === operationId) {
    return {
      status: "already_applied",
      operationId,
      convId: id,
      userMessageIndex: receipt.userMessageIndex,
      historyTotalEntries: receipt.historyTotalEntries,
      contextTokens: conv.lastContextTokens,
      summary: getSummary(id)!,
    };
  }

  // An already-committed operation above is safe to replay even after later turns.
  requireReviewedTail(conv, review);

  // Validate the index before doing anything destructive.
  // Only count real user messages — tool_result messages also have
  // role="user" but are invisible in the TUI (folded into AI entries).
  // Skip system_instructions (always at index 0) — they're never unwound.
  let spliceAt = -1;
  let userCount = archivedUserCount(conv.messages);
  const window = archiveWindow(conv.messages);
  let historyCount = window?.sparse ? window.prefixHistoryCount : 0;
  let targetHistoryCount = -1;
  let targetContextCheckpoint: StoredUserContextCheckpoint | undefined;
  let targetMessage: StoredMessage | undefined;
  for (let i = 0; i < conv.messages.length; i++) {
    const message = conv.messages[i];
    if (message.role === "system_instructions") continue;
    if (isRealUserMessage(message)) {
      if (userCount === userMessageIndex) {
        spliceAt = i;
        targetHistoryCount = historyCount;
        targetContextCheckpoint = message.contextCheckpoint;
        targetMessage = message;
        break;
      }
      userCount++;
    }
    if (isReplayHistoryMessage(message)) historyCount++;
  }
  if (spliceAt === -1 || !targetMessage) return null;
  if (expectedStartedAt !== undefined && targetMessage.metadata?.startedAt !== expectedStartedAt) {
    log("warn", `conversations: refusing unwind with stale target identity for ${id} at user index ${userMessageIndex}`);
    return null;
  }
  const targetFingerprintMatches = (): boolean => targetFingerprint === undefined
    || (displayPageStore.isPagedUserFingerprint(targetFingerprint)
      ? displayPageStore.pagedUserFingerprintMatches(targetFingerprint, id, userMessageIndex, targetMessage!)
      : historyPrefixHash(conv.messages, targetHistoryCount + 1) === targetFingerprint);
  if (!targetFingerprintMatches()) {
    log("warn", `conversations: refusing unwind with stale target fingerprint for ${id} at user index ${userMessageIndex}`);
    return null;
  }

  // A compaction item is irreversible: only the one-to-one transcript tail
  // written after its fixed boundary can be edited. Enforce this in the daemon
  // as well as the TUI so stale/third-party clients cannot destroy the checkpoint.
  if (conv.activeContext) {
    const compactionHistoryCount = validatedActiveContextCompactionHistoryCount(conv.activeContext, conv.messages);
    if (compactionHistoryCount == null || targetHistoryCount < compactionHistoryCount) {
      log("warn", `conversations: refusing unwind before active compaction boundary for ${id} (target=${targetHistoryCount}, boundary=${compactionHistoryCount ?? "unknown"})`);
      return null;
    }
  } else if (conv.messages.some((message) => message.metadata?.kind === CONTEXT_COMPACTION_FINISHED_KIND)) {
    // A divider without its derived replay means the checkpoint was discarded or
    // corrupted. There is no safe generation to rewind, so freeze sent history
    // until a later successful compaction establishes a new one.
    log("warn", `conversations: refusing unwind for ${id}; transcript has a compaction boundary but no active checkpoint`);
    return null;
  }

  // Aborting below can race with a successful compaction install or discard.
  // Remember whether a checkpoint existed so a disappearing replay base causes
  // a non-destructive refusal rather than a fallback to the full transcript.
  const hadActiveContextBeforeAbort = conv.activeContext != null;
  const ac = streaming.getActiveJob(id) ?? null;
  if (!streaming.requestHistoryUnwind(id, operationId, ac)) return null;

  // Gate delivery without removing durable entries. If the process crashes
  // during the abort wait, suspension disappears on restart and the queue is
  // still intact; a successful unwind explicitly clears it below.
  messageQueue.suspendQueuedMessageDelivery(id);
  const goalContinuationBeforeAbort = streaming.consumeGoalContinuationAfterStream(id);
  let committed = false;
  let stoppedAbortedStream = reaching.stopped;
  try {
    // Abort any active stream and wait for that exact job to release the turn.
    if (ac) {
      if (!await stopForUnwind(id, ac)) return null;
      stoppedAbortedStream = true;
      // A mid-turn delivery may have won the race with the interrupt.
      requireReviewedTail(conv, review);
    }

    // A compaction or another destructive mutation can win the race with abort.
    // Revalidate both the immutable boundary and the exact target object before
    // committing a durable cut.
    const postAbortCompactionHistoryCount = conv.activeContext
      ? validatedActiveContextCompactionHistoryCount(conv.activeContext, conv.messages)
      : null;
    const lostCheckpointDuringAbort = hadActiveContextBeforeAbort && conv.activeContext == null;
    if (conversations.get(id) !== conv
        || lostCheckpointDuringAbort
        || conv.messages[spliceAt] !== targetMessage
        || !targetFingerprintMatches()
        || (conv.activeContext != null
          && (postAbortCompactionHistoryCount == null || targetHistoryCount < postAbortCompactionHistoryCount))) {
      throw new Error(
        `Conversation state changed while unwinding ${id} `
        + `(target=${targetHistoryCount}, boundary=${postAbortCompactionHistoryCount ?? "missing"})`,
      );
    }

    // Build an immutable result first. The sidecar rename below is the operation's
    // linearization point; live history and queue state remain untouched until it
    // succeeds.
    const plannedMessages = conv.messages.slice(0, spliceAt);
    inheritArchiveHashProof(conv.messages, plannedMessages);
    const targetCheckpointPrefixHash = trustedUserCheckpointPrefixHash(
      conv,
      targetMessage,
      targetContextCheckpoint,
      targetHistoryCount,
      conv.activeContext?.windowId ?? null,
    );
    const recoveredActiveContext = conv.activeContext
      ? (postAbortCompactionHistoryCount != null
        && targetHistoryCount >= conv.activeContext.transcriptHistoryCount
        // The cut removes only canonical history that this compact replay has
        // never represented, so its already-validated cursor is unchanged.
        ? conv.activeContext
        : (postAbortCompactionHistoryCount != null && targetCheckpointPrefixHash
          ? rewindValidatedActiveContextToHistoryCount(
            conv.activeContext,
            targetHistoryCount,
            postAbortCompactionHistoryCount,
            targetCheckpointPrefixHash,
          )
          : rewindActiveContextToHistoryCount(conv.activeContext, plannedMessages, targetHistoryCount)))
      : null;
    const plannedConversation: Conversation = {
      ...conv,
      messages: plannedMessages,
      activeContext: recoveredActiveContext,
      updatedAt: Date.now(),
    };
    plannedConversation.lastContextTokens = contextTokensAtUserCheckpoint(
      plannedConversation,
      targetContextCheckpoint,
      targetHistoryCount,
      recoveredActiveContext?.windowId ?? null,
      targetCheckpointPrefixHash,
    ) ?? estimateRewoundReplayTokens(conv, plannedConversation, spliceAt);
    const historyTotalEntries = persistence.displayEntryCountBeforeUser(id, userMessageIndex)
      ?? buildSnapshotDisplayData(
        plannedConversation,
        plannedMessages,
        false,
        true,
        undefined,
        false,
      ).entries.filter((entry) => entry.type !== "system_instructions").length;
    const plannedSummary = summarizeConversation(plannedConversation);
    // The user's own queued follow-ups belonged to the discarded future;
    // completions, wakes and notifications still have to be delivered.
    const supersededQueueIds = messageQueue.listInternalQueuedMessages()
      .filter((entry) => entry.convId === id && !isQueuedObligation(entry.automation))
      .map((entry) => entry.id);

    if (dirty.has(id) && !contextAttributionDirty.has(id)) {
      throw new Error(`Cannot persist targeted unwind for ${id} with unrelated dirty state`);
    }
    persistence.saveUnwind(conv, plannedConversation, targetHistoryCount, {
      operationId,
      userMessageIndex,
      historyTotalEntries,
      messageCount: plannedSummary.messageCount,
      supersededQueueIds,
    });
    if (!persistence.isSqliteConversationStore()) scheduleDisplayIndex(id);
    committed = true;

    conv.messages.splice(spliceAt);
    conv.activeContext = recoveredActiveContext;
    if (recoveredActiveContext) rememberValidatedActiveContext(recoveredActiveContext, conv.messages);
    conv.lastContextTokens = plannedConversation.lastContextTokens;
    conv.updatedAt = plannedConversation.updatedAt;
    invalidateRender(id);
    dirty.delete(id);
    messageContentDirty.delete(id);
    contextAttributionDirty.delete(id);
    updateSummaryFromConversation(conv);
    try {
      messageQueue.discardUnwoundMessages(supersededQueueIds);
      persistence.acknowledgeUnwindQueueCleanup(id, operationId);
    } catch (err) {
      // The committed sidecar carries these exact tombstones, so restart recovery
      // will finish the queue cleanup without deleting later queue entries.
      log("error", `conversations: failed to persist queue cleanup after unwind ${id}: ${err instanceof Error ? err.message : String(err)}`);
    }
    streaming.clearGoalContinuationAfterStream(id);
    const result: ConversationUnwindResult = {
      status: "applied",
      operationId,
      convId: id,
      userMessageIndex,
      historyTotalEntries,
      contextTokens: conv.lastContextTokens,
      summary: getSummary(id)!,
    };
    // Publish synchronously while this operation still owns the mutation lease.
    // No other command can observe the committed cut and then race a stale event.
    onCommitted?.(result);
    return result;
  } catch (err) {
    if (stoppedAbortedStream && !committed) {
      throw new HistoryUnwindRefreshRequiredError(
        err instanceof Error ? err.message : String(err),
        { cause: err },
      );
    }
    throw err;
  } finally {
    messageQueue.resumeQueuedMessageDelivery(id);
    if (!deferLeaseRelease || (!committed && !stoppedAbortedStream)) {
      streaming.clearHistoryUnwindPending(id, operationId);
    }
    if (!committed) {
      const goalContinuationDuringWait = streaming.consumeGoalContinuationAfterStream(id);
      if (goalContinuationBeforeAbort || goalContinuationDuringWait) {
        streaming.requestGoalContinuationAfterStream(id);
      }
      // A pending unwind makes the exact aborted stream skip its obsolete final
      // save. If the cut did not commit, restore that interrupted state now.
      if (ac && conversations.get(id) === conv && streaming.getActiveJob(id) !== ac) {
        markDirty(id);
        flush(id);
      }
    }
  }
}

function contextTokensAtUserCheckpoint(
  conv: Conversation,
  checkpoint: StoredUserContextCheckpoint | undefined,
  targetHistoryCount: number,
  windowId: string | null,
  trustedPrefixHash: string | null = null,
): number | null {
  if (!checkpoint
      || checkpoint.version !== 1
      || checkpoint.provider !== conv.provider
      || checkpoint.model !== conv.model
      || checkpoint.windowId !== windowId
      || checkpoint.transcriptHistoryCount !== targetHistoryCount
      || checkpoint.contextTokens == null
      || !Number.isFinite(checkpoint.contextTokens)
      || checkpoint.contextTokens < 0
      // Without a compaction the prompt was stored for exactly the messages
      // before it. Its hash also says where the load before it began, so it is
      // no comparison (load-start.ts).
      || (conv.activeContext && checkpoint.transcriptPrefixHash !== (trustedPrefixHash ?? historyPrefixHash(conv.messages, targetHistoryCount)))) return null;
  return checkpoint.contextTokens;
}

/**
 * A user checkpoint is written atomically with the canonical message and is
 * immutable under the generation/target-identity checks above. Prefer its
 * already-computed rolling prefix hash when it either matches the value captured
 * during full active-context validation or lies in the canonical append-only
 * tail beyond that validated cursor. Malformed, stale, and legacy checkpoints
 * inside represented history fall back to full hashing.
 */
function trustedUserCheckpointPrefixHash(
  conv: Conversation,
  targetMessage: StoredMessage,
  checkpoint: StoredUserContextCheckpoint | undefined,
  targetHistoryCount: number,
  windowId: string | null,
): string | null {
  if (!checkpoint
      || checkpoint.version !== 1
      || checkpoint.provider !== conv.provider
      || checkpoint.model !== conv.model
      || checkpoint.windowId !== windowId
      || checkpoint.transcriptHistoryCount !== targetHistoryCount
      || !/^[0-9a-f]{24}$/.test(checkpoint.transcriptPrefixHash)) return null;
  const active = conv.activeContext;
  if (!active) return null;
  // Active-context validation proves the immutable prefix through this cursor.
  // Later canonical messages and their checkpoints are append-only, and the
  // target object/generation is checked again after abort immediately before
  // commit. Trust that persisted checkpoint without serializing the whole tail.
  if (targetHistoryCount > active.transcriptHistoryCount) return checkpoint.transcriptPrefixHash;
  const validatedHash = targetHistoryCount === active.transcriptHistoryCount
    ? active.transcriptPrefixHash
    : cachedValidatedHistoryPrefixHashBeforeMessage(active, conv.messages, targetMessage);
  return validatedHash === checkpoint.transcriptPrefixHash ? validatedHash : null;
}

/** Best-effort statusline value when an older user turn has no stored token snapshot. */
function estimateRewoundReplayTokens(
  base: Conversation,
  planned: Conversation,
  spliceAt: number,
): number {
  // When the compact replay cursor is unchanged, the current provider total is
  // already a calibrated estimate of the same replay plus the removed canonical
  // suffix. Subtract only that suffix instead of walking large retained tool and
  // image payloads. Exact provider usage on the replacement turn supersedes this
  // best-effort statusline value.
  if (planned.activeContext && planned.activeContext === base.activeContext
      && base.lastContextTokens != null && Number.isFinite(base.lastContextTokens)) {
    const removedChars = base.messages.slice(spliceAt)
      .filter(isReplayHistoryMessage)
      .reduce((sum, message) => sum + contextMessageChars(message, base.provider), 0);
    return Math.max(0, Math.round(base.lastContextTokens) - Math.ceil(removedChars / 4));
  }
  return estimateCurrentReplayTokens(planned);
}

/** Full replay estimate for legacy/malformed checkpoints and changed compact cursors. */
function estimateCurrentReplayTokens(conv: Conversation): number {
  const history = conv.messages.filter(isReplayHistoryMessage);
  const window = archiveWindow(conv.messages);
  const offset = window?.sparse ? window.prefixHistoryCount : 0;
  const replay = conv.activeContext && isValidActiveContextCached(conv.activeContext, conv.messages)
    ? [
        ...conv.activeContext.messages.map((message) => ({
          role: message.role,
          content: message.content,
          metadata: message.metadata ?? null,
          providerData: message.providerData,
        })),
        ...history.slice(conv.activeContext.transcriptHistoryCount - offset).map((message) => ({
          role: message.role as "user" | "assistant",
          content: message.content,
          metadata: message.metadata ?? null,
          providerData: message.providerData,
        })),
      ]
    : history;
  const chars = replay.reduce((sum, message) => sum + contextMessageChars(message, conv.provider), 0);
  return Math.max(0, Math.ceil(chars / 4));
}

/** Wait for a streaming job to finish (poll until activeJob clears). Returns false on timeout. */
function waitForStreamStop(id: string, timeoutMs = 10_000): Promise<boolean> {
  return new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      if (!streaming.isStreaming(id)) return resolve(true);
      if (Date.now() >= deadline) return resolve(false);
      setTimeout(check, 10);
    };
    check();
  });
}

// ── Startup/load and flush persistence ──────────────────────────────

export interface LoadFromDiskStats {
  loaded: number;
  total: number;
  normalizedEffort: number;
  deduplicatedSortOrders: number;
  durationMs: number;
  indexReused: number;
  indexRebuilt: number;
  indexRemoved: number;
  indexSaved: boolean;
}

/** Load conversation summaries from disk into memory on daemon startup. Full conversations are lazy-loaded on demand. */
/** Fit a summary read from the store to this daemon's providers and folders; returns the repairs made. */
function normalizeStoredSummary(summary: PersistedConversationSummary): number {
  let repairs = 0;
  if (!hasProvider(summary.provider)) {
    summary.provider = DEFAULT_PROVIDER_ID;
    summary.model = DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID];
    repairs++;
  }
  const normalizedEffort = normalizeEffort(summary.provider, summary.model, summary.effort);
  if (normalizedEffort !== summary.effort) {
    summary.effort = normalizedEffort;
    repairs++;
  }
  summary.folderId = summary.folderId && folders.has(summary.folderId) ? summary.folderId : null;
  return repairs;
}

function loadStoredFolders(): void {
  folders.clear();
  folderInstructions.clear();
  for (const folder of persistence.loadFolders()) {
    folders.set(folder.id, { ...folder, parentId: folder.parentId && folder.parentId !== folder.id ? folder.parentId : null });
  }
  for (const [folderId, text] of persistence.loadFolderInstructions()) {
    if (folders.has(folderId)) folderInstructions.set(folderId, text);
  }
}

export interface StoreReloadResult {
  changed: string[];
  removed: string[];
  /** Conversations with work in flight here, left as they are. */
  skipped: string[];
}

/**
 * Take in what another process committed to the store: the backup job on a
 * second machine writes conversations straight to SQLite while this daemon runs.
 * `changed` conversations are read again and `removed` ones dropped; folders are
 * always read again. One with work in flight here keeps its running state.
 */
export function reloadStoreChanges(changedIds: string[], removedIds: string[]): StoreReloadResult {
  const stored = new Map(persistence.loadConversationIndex().summaries.map(summary => [summary.id, summary]));
  loadStoredFolders();
  const result: StoreReloadResult = { changed: [], removed: [], skipped: [] };
  for (const id of removedIds) {
    if (stored.has(id) || !summaries.has(id)) continue;
    if (!canEvictCachedConversation(id)) { result.skipped.push(id); continue; }
    removeConversationState(id, persistence.hasDeletedConversation(id));
    result.removed.push(id);
  }
  for (const id of changedIds) {
    const summary = stored.get(id);
    if (!summary) continue;
    if (!canEvictCachedConversation(id) || (!summaries.has(id) && persistence.hasDeletedConversation(id))) {
      result.skipped.push(id);
      continue;
    }
    evictCachedConversation(id);
    renderSnapshotCache.delete(id);
    normalizeStoredSummary(summary);
    summaries.set(id, summary);
    bumpHistoryRev(id);
    result.changed.push(id);
  }
  // Folders may have gone: nothing else may keep pointing at one.
  for (const summary of summaries.values()) {
    if (!summary.folderId || folders.has(summary.folderId)) continue;
    summary.folderId = null;
    const loaded = conversations.get(summary.id);
    if (loaded) loaded.folderId = null;
  }
  return result;
}

export function loadFromDisk(): LoadFromDiskStats {
  const startedAt = performance.now();
  const index = persistence.loadConversationIndex();
  renderSnapshotCache.clear();
  summaries.clear();
  loadStoredFolders();
  pendingSystemInstructions.clear();
  for (const [convId, text] of persistence.loadPendingConversationInstructions()) pendingSystemInstructions.set(convId, text);
  pendingModelSelections.clear();
  for (const [convId, value] of Object.entries(persistence.loadPendingModelSelectionsJson())) {
    const selection = parsePendingModelSelection(value);
    if (selection) pendingModelSelections.set(convId, selection);
  }

  let normalizedEffortCount = 0;
  for (const summary of index.summaries) {
    normalizedEffortCount += normalizeStoredSummary(summary);
    summaries.set(summary.id, summary);
  }

  const workspaceRepair = reconcileConversationWorkspaces(summaries.keys());
  if (workspaceRepair.movedToTrash.length > 0) {
    log("warn", `conversations: moved ${workspaceRepair.movedToTrash.length} orphaned live workspace(s) to trash after startup reconciliation`);
  }
  for (const failure of workspaceRepair.errors) {
    log("error", `conversations: failed to reconcile workspace ${failure.conversationId}: ${failure.error}`);
  }

  unread.clear();
  unreadCounts.clear();
  let staleUnreadCount = 0;
  for (const id of persistence.loadUnreadConversationIds({ includeDeleted: true })) {
    if (summaries.has(id) && !areConversationNotificationsMuted(id)) unread.add(id);
    else staleUnreadCount++;
  }
  for (const [id, count] of Object.entries(persistence.loadUnreadCounts())) {
    if (unread.has(id) && count !== 1) unreadCounts.set(id, count);
    else staleUnreadCount++;
  }
  if (staleUnreadCount > 0) saveUnreadState();

  log("info", `conversations: loaded ${summaries.size} summaries from disk (index reused=${index.reused}, rebuilt=${index.rebuilt})`);

  // Deduplicate sortOrders — duplicate values cause move operations to
  // be no-ops (swapping identical values).  Walk each folder+pinned section
  // in order and bump any collision by a small offset.
  const sorted = [...summaries.values()].sort(
    (a, b) => ((a.folderId ?? "") === (b.folderId ?? "") ? 0 : (a.folderId ?? "").localeCompare(b.folderId ?? ""))
      || (a.pinned === b.pinned ? 0 : a.pinned ? -1 : 1)
      || a.sortOrder - b.sortOrder,
  );
  let section: string | undefined;
  const seen = new Set<number>();    // the section's sortOrders
  let fixed = 0;
  for (const summary of sorted) {
    if (isHiddenConversation(summary.id)) continue;
    const its = `${summary.folderId ?? ""}:${summary.pinned}`;
    if (its !== section) { section = its; seen.clear(); }
    if (seen.has(summary.sortOrder)) {
      summary.sortOrder += 0.001 * ++fixed;
      if (!conversations.has(summary.id) && storedInSqlite(summary.id)) {
        persistence.repairColdSortOrder(summary.id, summary.sortOrder);
      } else {
        const conv = get(summary.id);
        if (conv) {
          conv.sortOrder = summary.sortOrder;
          markDirty(conv.id);
        }
      }
    }
    seen.add(summary.sortOrder);
  }
  if (fixed > 0 || normalizedEffortCount > 0 || index.saved) {
    log("info", `conversations: repaired index (deduplicated=${fixed}, normalizedEffort=${normalizedEffortCount})`);
    if (dirty.size > 0) flushAll();
    else saveSummaryIndex();
  }
  pruneConversationCache();

  return {
    loaded: index.summaries.length,
    total: summaries.size,
    normalizedEffort: normalizedEffortCount,
    deduplicatedSortOrders: fixed,
    durationMs: performance.now() - startedAt,
    indexReused: index.reused,
    indexRebuilt: index.rebuilt,
    indexRemoved: index.removed,
    indexSaved: index.saved,
  };
}

/** Mark a conversation as needing a save. */
export function markDirty(id: string, mode: "auto" | "messages" = "auto"): void {
  invalidateRender(id);
  contextAttributionDirty.delete(id);
  const conv = conversations.get(id);
  if (conv) {
    countedMessages.delete(conv.messages);
    extraCacheSizes.delete(conv.messages);
  }
  if (mode === "messages") messageContentDirty.add(id);
  dirty.add(id);
}

/** Mark only provider-derived token attribution as dirty. */
export function markContextAttributionDirty(id: string): void {
  invalidateRender(id);
  // A pending full save already writes attribution; never narrow it, or its
  // in-place edits are recorded as saved without being written.
  if (dirty.has(id) && !contextAttributionDirty.has(id)) return;
  dirty.add(id);
  contextAttributionDirty.add(id);
}

/** Flush a dirty conversation to disk. */
export function flush(id: string, options: { summaryIndex?: SummaryIndexFlushMode } = {}): void {
  if (!dirty.has(id)) return;
  const conv = conversations.get(id);
  if (!conv) return;
  const ephemeral = isEphemeralConversation(id);
  if (!ephemeral) {
    job("save chat", () => persistence.save(conv, {
      forceMessages: messageContentDirty.has(id),
      contextAttributionOnly: contextAttributionDirty.has(id),
    }));
  }
  streaming.setStreamingCommittedMessageCount(id, storedMessageCount(conv.messages));
  if (!persistence.isSqliteConversationStore() && !ephemeral) scheduleDisplayIndex(id);
  dirty.delete(id);
  messageContentDirty.delete(id);
  contextAttributionDirty.delete(id);
  setCachedFileSize(id, cachedFileSize(id));
  updateSummaryFromConversation(conv);
  saveSummaryIndex(options.summaryIndex ?? "immediate");
  pruneConversationCache(id);
}

/**
 * Append a structurally complete canonical tail without rediscovering a changed
 * suffix. Ordinary user/provider rounds use this hot path; explicit rewrites
 * continue to use markDirty/flush.
 */
export function appendMessages(
  id: string,
  messages: readonly StoredMessage[],
  options: { updatedAt?: number; summaryIndex?: SummaryIndexFlushMode; preservePendingAssistant?: boolean } = {},
): boolean {
  const conv = get(id);
  if (!conv) return false;
  if (messages.length === 0) return true;

  // Existing-message mutations cannot be folded into a tail append. Commit them
  // through their explicit update path before establishing the append boundary.
  if (messageContentDirty.has(id) || contextAttributionDirty.has(id)) flush(id, options);

  const previousLocalCount = conv.messages.length;
  const expectedStoredMessageCount = storedMessageCount(conv.messages);
  const previousUpdatedAt = conv.updatedAt;
  conv.messages.push(...messages);
  if (conv.provider === "anthropic") recordLoadStarts(conv.messages, previousLocalCount);
  conv.updatedAt = Math.max(previousUpdatedAt, options.updatedAt ?? Date.now());
  invalidateRender(id);
  const ephemeral = isEphemeralConversation(id);
  try {
    if (!ephemeral) job("append to chat", () => persistence.appendMessages(conv, expectedStoredMessageCount));
  } catch (error) {
    conv.messages.length = previousLocalCount;
    conv.updatedAt = previousUpdatedAt;
    throw error;
  }

  // The pending accumulator is now based on this exact canonical boundary.
  // Centralizing the advance here also covers append callers outside the main
  // orchestrator (queued turns, retry markers, tests, and future producers).
  streaming.setStreamingCommittedMessageCount(id, storedMessageCount(conv.messages));
  if (!persistence.isSqliteConversationStore() && !ephemeral) scheduleDisplayIndex(id);
  const streamStartedAt = streaming.getStreamingStartedAt(id);
  if (!options.preservePendingAssistant && streamStartedAt !== undefined && messages.some(
    message => message.role === "assistant" && message.metadata?.startedAt === streamStartedAt,
  )) {
    streaming.markStreamingAssistantCommitted(id);
  }

  // appendMessages upserts current metadata as part of the same transaction, so
  // a preceding bump/goal/sidebar mutation is no longer dirty after this commit.
  dirty.delete(id);
  messageContentDirty.delete(id);
  contextAttributionDirty.delete(id);
  setCachedFileSize(id, cachedFileSize(id));
  updateSummaryAfterAppend(conv, messages);
  saveSummaryIndex(options.summaryIndex ?? "immediate");
  pruneConversationCache(id);
  return true;
}

/** Resolves once everything saved of this conversation so far is stored, and rejects when it was refused. */
export function saved(id: string): Promise<void> { return persistence.saved(id); }

/** Resolves once every write made so far is stored or refused. */
export function allStored(): Promise<void> { return persistence.allStored(); }

/** Whether a save of this conversation is under way: reading its history would wait for it. */
export function saving(id: string): boolean { return persistence.saving(id); }

/** Take messages that could not be stored out again, for a sender who is told so. Returns how many there were. */
export function withdrawUnsaved(id: string, messages: readonly StoredMessage[]): number {
  const conv = conversations.get(id);
  if (!conv) return 0;
  const before = conv.messages.length;
  for (const message of messages) {
    const index = conv.messages.lastIndexOf(message);
    if (index >= 0) conv.messages.splice(index, 1);
  }
  markDirty(id, "messages");
  streaming.setStreamingCommittedMessageCount(id, storedMessageCount(conv.messages));
  updateSummaryFromConversation(conv);
  return before - conv.messages.length;
}

/** Conversations whose last save was refused: only memory has them whole, and it is tried again. */
const refusedSaves = new Map<string, { tries: number; timer: ReturnType<typeof setTimeout> }>();
let saveRefusedListener: ((id: string, reason: string) => void) | null = null;
/** Told once when a conversation starts to fail to save. */
export function setSaveRefusedListener(listener: ((id: string, reason: string) => void) | null): void { saveRefusedListener = listener; }

/** What the store says of each save it was handed. */
export const saveEvents: persistence.SaveEvents = {
  saved(id) {
    if (conversations.has(id)) setCachedFileSize(id, cachedFileSize(id));
    scheduleCachePrune();
    if (dirty.has(id) || !refusedSaves.has(id)) return;
    clearTimeout(refusedSaves.get(id)!.timer);
    refusedSaves.delete(id);
    log("info", `conversations: ${id} is saved again`);
  },
  failed(conv, error) {
    const { id } = conv;
    if (conversations.get(id) !== conv || firstPromptSaves.has(id)) return false;
    // What was sent is compared with its rows again: it may have been edited in place.
    contextAttributionDirty.delete(id);
    messageContentDirty.add(id);
    dirty.add(id);
    const tries = (refusedSaves.get(id)?.tries ?? 0) + 1;
    clearTimeout(refusedSaves.get(id)?.timer);
    const timer = setTimeout(() => {
      if (!dirty.has(id)) return;
      try { flush(id); } catch (retry) { log("error", `conversations: failed to save ${id}: ${retry instanceof Error ? retry.message : String(retry)}`); }
    }, Math.min(60_000, 500 * 2 ** tries));
    timer.unref?.();
    refusedSaves.set(id, { tries, timer });
    if (tries > 1) return true;
    log("error", `conversations: failed to save ${id}, trying again: ${error.message}`);
    saveRefusedListener?.(id, error.message);
    return true;
  },
};

/** Flush all dirty conversations. */
export function flushAll(): void {
  clearSummaryIndexSaveTimer();
  // One failed save (e.g. a stale generation) must not skip the rest, which
  // matters most at shutdown. Failed conversations stay dirty for a retry.
  const failed = new Set<string>();
  for (const id of dirty) {
    const conv = conversations.get(id);
    if (!conv) continue;
    const ephemeral = isEphemeralConversation(id);
    try {
      if (!ephemeral) persistence.save(conv, {
        forceMessages: messageContentDirty.has(id),
        contextAttributionOnly: contextAttributionDirty.has(id),
      });
    } catch (err) {
      failed.add(id);
      log("error", `conversations: failed to save ${id}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    streaming.setStreamingCommittedMessageCount(id, storedMessageCount(conv.messages));
    if (!persistence.isSqliteConversationStore() && !ephemeral) scheduleDisplayIndex(id);
    setCachedFileSize(id, cachedFileSize(id));
    updateSummaryFromConversation(conv);
  }
  for (const set of [dirty, messageContentDirty, contextAttributionDirty]) {
    for (const id of [...set]) if (!failed.has(id)) set.delete(id);
  }
  summaryIndexDirty = false;
  saveSummaryIndexNow();
  pruneConversationCache();
}

/** Explicit test hooks for deterministic cache-pressure coverage. */
export const conversationCacheInternalsForTest = {
  snapshot(): { ids: string[]; entries: number; fileBytes: number } {
    return {
      ids: [...conversationCacheLru.keys()],
      entries: conversations.size,
      fileBytes: conversationCacheTotalFileBytes,
    };
  },
  setLimits(limits: { maxEntries: number; maxFileBytes: number }): void {
    conversationCacheMaxEntries = Math.max(0, Math.floor(limits.maxEntries));
    conversationCacheMaxFileBytes = Math.max(0, Math.floor(limits.maxFileBytes));
    pruneConversationCache();
  },
  resetLimits(): void {
    conversationCacheMaxEntries = DEFAULT_CONVERSATION_CACHE_MAX_ENTRIES;
    conversationCacheMaxFileBytes = DEFAULT_CONVERSATION_CACHE_MAX_FILE_BYTES;
    pruneConversationCache();
  },
  evictClean(): void {
    persistence.settleSaves();
    for (const id of [...conversationCacheLru.keys()]) {
      if (canEvictCachedConversation(id)) evictCachedConversation(id);
    }
  },
};

/** Track chunk count for throttled activity updates. Live blocks remain in streaming state. */
export function onChunk(id: string): boolean {
  return streaming.onChunk(id);
}

// ── Sidebar/listing state ───────────────────────────────────────────

/** Get conversation summaries for the sidebar (from in-memory state). */
export function listSummaries(): ConversationSummary[] {
  return [...summaryRows()];
}

/** Title recovery needs sidebar order, but no live state for the other thousands of chats. */
export function visibleConversationIdsByTitle(matches: (title: string) => boolean): string[] {
  const found: PersistedConversationSummary[] = [];
  for (const summary of summaries.values()) {
    if (matches(summary.title) && !isHiddenConversation(summary.id)) found.push(summary);
  }
  return sortSidebarEntries(found).map(summary => summary.id);
}

/** Keep the listing's tie order for a selection spanning several folders. */
function selectedRows<T extends { id: string; sortOrder: number }>(all: ReadonlyMap<string, T>, ids?: ReadonlySet<string>): T[] {
  if (!ids) return [...all.values()];
  if (ids.size === 1) {
    const row = all.get(ids.values().next().value!);
    return row ? [row] : [];
  }
  const selected: T[] = [];
  if (ids.size * 2 < all.size) {
    const orders = new Set<number>();
    for (const id of ids) {
      const row = all.get(id);
      if (!row) continue;
      selected.push(row);
      if (Number.isFinite(row.sortOrder)) orders.add(row.sortOrder);
    }
    // Distinct keys sort identically regardless of insertion order.
    if (orders.size === selected.length) return selected;
    selected.length = 0;
  }
  for (const row of all.values()) if (ids.has(row.id)) selected.push(row);
  return selected;
}

/** The rows of listSummaries(), each made when it is asked for; a chat deleted by then is left out. */
export function* summaryRows(ids?: ReadonlySet<string>): Generator<ConversationSummary, void> {
  const ownerChat = ownerChatEnabled();
  // Looked up once per listing: walking the folders and subscriptions for each
  // of 10k conversations took most of the time.
  const integrations = externalIntegrationsByConversation();
  const mutedFolders = new Map<string | null, boolean>();
  for (const { id } of sortSidebarEntries(selectedRows(summaries, ids))) {
    const summary = summaries.get(id);
    // Temporary and ephemeral app conversations are never listed.
    if (!summary || isHiddenConversation(id) || firstPromptSaves.has(id)) continue;
    const folderId = (conversations.get(id) ?? summary).folderId ?? null;
    let folderMuted = mutedFolders.get(folderId);
    if (folderMuted === undefined) mutedFolders.set(folderId, folderMuted = areFolderNotificationsMuted(folderId));
    yield liveSummary(summary, ownerChat, folderMuted || isDirectlyMuted(id), integrations.get(id) ?? []);
  }
}

/**
 * Every conversation's summary, hidden app conversations included, for
 * daemon maintenance (goal recovery, pruning) rather than the sidebar.
 */
export function listAllSummaries(): PersistedConversationSummary[] {
  return [...summaries.values()].map(summary => ({ ...summary }));
}

export function listFolders(ids?: ReadonlySet<string>): FolderSummary[] {
  return sortSidebarEntries(selectedRows(folders, ids).map(folder => ({
    ...folder,
    effectiveInstructions: formatFolderInstructionsForDisplay(folder.id) ?? "",
  })));
}

export function listSidebarState(): { conversations: ConversationSummary[]; folders: FolderSummary[] } {
  return { conversations: listSummaries(), folders: listFolders() };
}

/** List conversation IDs that currently have an in-flight stream. */
// Restart preparation polls these while turns settle; check runtime state
// directly instead of building and sorting every sidebar summary (~5ms each).
export function listRunningConversationIds(): string[] {
  return [...summaries.keys()].filter((id) => streaming.isStreaming(id));
}

/** Active model turns that should be replayed after a daemon restart. */
export function listRestartRecoverableConversationIds(): string[] {
  // Ephemeral app conversations are replayed only when a graceful restart hands them over (app-api.ts).
  const ephemeral = ephemeralConversationsSurviveRestart();
  return [...summaries.keys()].filter((id) => streaming.isStreaming(id) && streaming.isRestartRecoverableJob(id) && (ephemeral || !isEphemeralConversation(id)));
}

// ── Conversation sidebar actions ───────────────────────────────────

/** Toggle or set the marked flag on a conversation. */
export function mark(id: string, marked: boolean): boolean {
  if (!conversations.has(id) && persistence.isSqliteConversationStore()) {
    const summary = summaries.get(id);
    if (!summary) return false;
    if (summary.marked === marked) return true;
    recordSidebarUndo({ type: "conversation_marked", convId: id, marked: summary.marked });
    if (!persistence.updateConversationPresentation(id, { marked })) return false;
    summary.marked = marked; saveSummaryIndex();
    return true;
  }
  const conv = get(id);
  if (!conv) return false;
  if (conv.marked === marked) return true;
  recordSidebarUndo({ type: "conversation_marked", convId: id, marked: conv.marked });
  conv.marked = marked;
  markDirty(id);
  flush(id);
  return true;
}

/** Toggle or set the pinned flag on a conversation. */
export function pin(id: string, pinned: boolean): boolean {
  // Memory-only app rows cannot enter sidebar undo or durable pin writes.
  if (isEphemeralConversation(id)) return false;
  const summary = summaries.get(id);
  if (!summary) return false;
  if (summary.pinned === pinned) return true;
  const snapshot = sidebarItemSnapshot({ type: "conversation", id });
  if (snapshot) recordSidebarUndo({ type: "sidebar_items", items: [snapshot] });
  setConversationSidebarState(id, {
    folderId: summary.folderId ?? null,
    pinned,
    sortOrder: pinned
      ? nextPinnedOrderInFolder(summary.folderId ?? null, id)
      : nextUnpinnedOrderInFolder(summary.folderId ?? null, id),
  });
  persistConversationSidebarStates([id]);
  return true;
}

/** Explicitly mute or unmute a conversation. Folder muting still takes precedence. */
export function mute(id: string, muted: boolean): boolean {
  if (!conversations.has(id) && persistence.isSqliteConversationStore()) {
    const summary = summaries.get(id);
    if (!summary) return false;
    if (summary.muted === muted) return true;
    if (!persistence.updateConversationPresentation(id, { muted })) return false;
    summary.muted = muted; saveSummaryIndex();
    if (muted) clearUnread(id);
    return true;
  }
  const conv = get(id);
  if (!conv) return false;
  if (conv.muted === muted) return true;
  conv.muted = muted;
  markDirty(id);
  flush(id);
  if (muted) clearUnread(id);
  return true;
}

/** Move a conversation up or down within its folder section (pinned or unpinned). */
export function move(id: string, direction: "up" | "down"): boolean {
  return moveSidebarItem({ type: "conversation", id }, direction);
}

// ── Folder operations ───────────────────────────────────────────────

export function findTopLevelFolderByName(name: string): FolderSummary | null {
  const target = name.trim().toLocaleLowerCase();
  if (!target) return null;
  const folder = sortSidebarEntries([...folders.values()])
    .find(candidate => (candidate.parentId ?? null) === null && candidate.name.trim().toLocaleLowerCase() === target);
  return folder ? { ...folder } : null;
}

export function ensureTopLevelFolder(name: string, options: { mutedOnCreate?: boolean } = {}): FolderSummary | null {
  return findTopLevelFolderByName(name) ?? createFolder(name, null, [], false, options.mutedOnCreate === true);
}

/** The folder `name` directly inside `parentId`, created when missing (an app's folder under `apps`). */
export function ensureChildFolder(parentId: string, name: string): FolderSummary | null {
  const target = name.trim().toLocaleLowerCase();
  const folder = sortSidebarEntries([...folders.values()])
    .find(candidate => candidate.parentId === parentId && candidate.name.trim().toLocaleLowerCase() === target);
  return folder ? { ...folder } : createFolder(name, parentId, [], false);
}

export function moveConversationToFolder(id: string, folderId: string | null): boolean {
  const summary = summaries.get(id);
  if (!summary) return false;
  const parentId = folderId && folders.has(folderId) ? folderId : null;
  if ((summary.folderId ?? null) === parentId) return true;
  return moveSidebarItems([{ type: "conversation", id }], parentId, undefined, { placement: "bottom" });
}

export function createFolder(
  name: string,
  parentId: string | null = null,
  items: SidebarItemRef[] = [],
  recordUndo = true,
  muted = false,
  after?: SidebarItemRef,
): FolderSummary | null {
  const cleanName = name.trim();
  if (!cleanName) return null;
  const safeParent = parentId && folders.has(parentId) ? parentId : null;
  const now = Date.now();
  const movedItemSnapshots = sidebarItemSnapshots(items);
  const selectedItemsInParent = items.filter(item => getItemParent(item) === safeParent);
  const selectedOrders = selectedItemsInParent
    .map(item => getItemSortOrder(item))
    .filter((order): order is number => typeof order === "number");
  const selectedPinnedStates = selectedItemsInParent
    .map(item => getItemPinned(item))
    .filter((pinned): pinned is boolean => typeof pinned === "boolean");
  const pinned = selectedPinnedStates.length > 0 && selectedPinnedStates.every(Boolean);
  const folder: PersistedFolderSummary = {
    id: `folder-${generateId()}`,
    name: cleanName,
    parentId: safeParent,
    createdAt: now,
    updatedAt: now,
    pinned,
    muted,
    sortOrder: selectedOrders.length > 0
      ? Math.min(...selectedOrders)
      : pinned ? nextPinnedOrderInFolder(safeParent)
      : (after && orderBelow(after, safeParent)) ?? nextUnpinnedOrderInFolder(safeParent),
  };
  folders.set(folder.id, folder);
  saveFolderState();
  if (recordUndo) recordSidebarUndo({ type: "folder_created", folder: { ...folder }, movedItems: movedItemSnapshots });
  if (items.length > 0) moveSidebarItems(items, folder.id, undefined, {}, false);
  return { ...folder };
}

export function renameFolder(folderId: string, name: string): boolean {
  const folder = folders.get(folderId);
  const cleanName = name.trim();
  if (!folder || !cleanName) return false;
  if (folder.name === cleanName) return true;
  recordSidebarUndo({ type: "folder_renamed", folderId, previousName: folder.name, previousUpdatedAt: folder.updatedAt });
  folder.name = cleanName;
  folder.updatedAt = Date.now();
  saveFolderState();
  return true;
}

export function pinFolder(folderId: string, pinned: boolean): boolean {
  const folder = folders.get(folderId);
  if (!folder) return false;
  if (folder.pinned === pinned) return true;
  const snapshot = sidebarItemSnapshot({ type: "folder", id: folderId });
  if (snapshot) recordSidebarUndo({ type: "sidebar_items", items: [snapshot] });
  folder.pinned = pinned;
  folder.sortOrder = pinned
    ? nextPinnedOrderInFolder(folder.parentId ?? null, folder.id)
    : nextUnpinnedOrderInFolder(folder.parentId ?? null, folder.id);
  folder.updatedAt = Date.now();
  saveFolderState();
  return true;
}

/** Explicitly mute or unmute a folder and its complete descendant tree. */
export function muteFolder(folderId: string, muted: boolean): boolean {
  const folder = folders.get(folderId);
  if (!folder) return false;
  if (folder.muted === muted) return true;
  folder.muted = muted;
  folder.updatedAt = Date.now();
  saveFolderState();
  return true;
}

export function pinSidebarItems(pins: { item: SidebarItemRef; pinned: boolean }[]): boolean {
  const mutations: { item: SidebarItemRef; pinned: boolean }[] = [];
  for (const pin of pins) {
    if (pin.item.type === "conversation" && isEphemeralConversation(pin.item.id)) continue;
    const current = getItemPinned(pin.item);
    if (current === undefined || current === pin.pinned) continue;
    mutations.push(pin);
  }
  if (mutations.length === 0) return false;

  const snapshots = sidebarItemSnapshots(mutations.map(pin => pin.item));
  if (snapshots.length > 0) recordSidebarUndo({ type: "sidebar_items", items: snapshots });

  let conversationChanged = false;
  let folderChanged = false;
  const changedConversationIds: string[] = [];
  for (const mutation of mutations) {
    if (mutation.item.type === "conversation") {
      const summary = summaries.get(mutation.item.id);
      if (!summary) continue;
      setConversationSidebarState(mutation.item.id, {
        folderId: summary.folderId ?? null,
        pinned: mutation.pinned,
        sortOrder: mutation.pinned
          ? nextPinnedOrderInFolder(summary.folderId ?? null, summary.id)
          : nextUnpinnedOrderInFolder(summary.folderId ?? null, summary.id),
      });
      changedConversationIds.push(mutation.item.id);
      conversationChanged = true;
    } else {
      const folder = folders.get(mutation.item.id);
      if (!folder) continue;
      folder.pinned = mutation.pinned;
      folder.sortOrder = mutation.pinned
        ? nextPinnedOrderInFolder(folder.parentId ?? null, folder.id)
        : nextUnpinnedOrderInFolder(folder.parentId ?? null, folder.id);
      folder.updatedAt = Date.now();
      folderChanged = true;
    }
  }

  if (folderChanged) saveFolderState();
  if (conversationChanged) persistConversationSidebarStates(changedConversationIds);
  return conversationChanged || folderChanged;
}

export function moveSidebarItemWithUpdates(item: SidebarItemRef, direction: "up" | "down"): SidebarItemOrderUpdate[] | null {
  const parentId = getItemParent(item);
  const pinned = getItemPinned(item);
  if (parentId === undefined || pinned === undefined) return null;

  const siblings = sidebarEntries(parentId);
  const idx = siblings.findIndex(entry => entry.type === item.type && entry.id === item.id);
  if (idx === -1) return null;
  const targetIdx = direction === "up" ? idx - 1 : idx + 1;
  if (targetIdx < 0 || targetIdx >= siblings.length) return null;
  const target = siblings[targetIdx];
  if (target.pinned !== pinned) return null;

  const currentOrder = getItemSortOrder(item);
  if (currentOrder === undefined) return null;
  const targetRef: SidebarItemRef = { type: target.type, id: target.id };
  const targetOrder = target.sortOrder;
  const snapshots = sidebarItemSnapshots([item, targetRef]);
  if (snapshots.length > 0) recordSidebarUndo({ type: "sidebar_items", items: snapshots });
  setItemSortOrder(item, targetOrder);
  setItemSortOrder(targetRef, currentOrder);

  if (targetOrder === currentOrder) {
    setItemSortOrder(item, currentOrder + (direction === "up" ? -0.5 : 0.5));
  }
  const changedItems = [item, targetRef];
  persistConversationSidebarStates(changedItems.filter(candidate => candidate.type === "conversation").map(candidate => candidate.id));
  if (changedItems.some(candidate => candidate.type === "folder")) saveFolderState();
  return changedItems.map(changed => ({ item: changed, sortOrder: getItemSortOrder(changed)! }));
}

export function moveSidebarItem(item: SidebarItemRef, direction: "up" | "down"): boolean {
  return moveSidebarItemWithUpdates(item, direction) !== null;
}

/**
 * The other agents working in a conversation's folder now (folder-agents.ts);
 * null where nothing is said: a catch-all place, an app conversation (its
 * prompts are the app's), or an unknown conversation.
 */
export function currentFolderAgents(
  id: string,
  /** For a conversation not created yet: where it will be. */
  placement?: { folderId: string | null; parentConversationId?: string | null },
  now = Date.now(),
): FolderAgentRef[] | null {
  const self = placement ?? summaries.get(id);
  if (self?.folderId == null || isAppConversation(id)) return null;
  return workingFolderAgents(
    { id, folderId: self.folderId, parentConversationId: self.parentConversationId ?? null, cwd: null },
    folderAgentCandidates(self.folderId),
    findTopLevelFolderByName(SUBAGENTS_FOLDER_NAME)?.id ?? null,
    now,
  );
}

// Lazy so the default subagents folder, like the top level, never scans
// the chat list. Only look up activity and working directories in this folder.
function* folderAgentCandidates(folderId: string): Generator<FolderAgentCandidate> {
  for (const summary of summaries.values()) {
    if (summary.folderId !== folderId || isHiddenConversation(summary.id)) continue;
    yield {
      id: summary.id,
      title: summary.title,
      folderId,
      parentConversationId: summary.parentConversationId ?? null,
      streaming: streaming.isStreaming(summary.id),
      lastActivityAt: summary.updatedAt,
      cwd: appWorkingDirectory(summary.id) ?? null,
    };
  }
}

/** For a sidebar patch, take the same live folder as summaryRows. A parent
 * also changes its descendants' inherited instructions. Leave nested,
 * unknown and broad selections to the full sidebar diff. */
export function leafFolderConversationIds(folderIds: ReadonlySet<string>): string[] | null {
  for (const id of folderIds) if (!folders.has(id)) return null;
  for (const folder of folders.values()) {
    if (folder.parentId && folderIds.has(folder.parentId)) return null;
  }
  const members: string[] = [];
  for (const summary of summaries.values()) {
    const folderId = (conversations.get(summary.id) ?? summary).folderId;
    if (!folderId || !folderIds.has(folderId)) continue;
    members.push(summary.id);
    if (members.length * 2 > summaries.size) return null;
  }
  return members;
}

export function listFolderConversationIds(folderId: string): string[] {
  const folderIds = descendantFolderIdsIncluding(folderId);
  return [...summaries.values()]
    .filter(summary => summary.folderId && folderIds.has(summary.folderId))
    .map(summary => summary.id);
}

export function moveSidebarItems(
  items: SidebarItemRef[],
  parentId: string | null,
  before?: SidebarItemRef,
  options: MoveSidebarItemsOptions = {},
  recordUndo = true,
): boolean {
  const safeParent = parentId && folders.has(parentId) ? parentId : null;
  let moved = false;
  let folderChanged = false;
  const changedConversationIds: string[] = [];
  const movingConversations = new Set<string>(), movingFolders = new Set<string>();
  const movableItems: SidebarItemRef[] = [];
  for (const item of items) {
    const moving = item.type === "conversation" ? movingConversations : movingFolders;
    if (moving.has(item.id)) continue;
    if (item.type === "folder" && (item.id === safeParent || isDescendantFolder(item.id, safeParent))) continue;
    if (item.type === "conversation" && isEphemeralConversation(item.id)) continue;
    if (item.type === "conversation" && !summaries.has(item.id) && !conversations.has(item.id)) continue;
    if (item.type === "folder" && !folders.has(item.id)) continue;
    moving.add(item.id);
    movableItems.push(item);
  }
  if (movableItems.length === 0) return false;
  const undoSnapshots = recordUndo ? sidebarItemSnapshots(movableItems) : [];

  const preservedPinned = options.preservePinned ? getItemPinned(movableItems[0]) : undefined;
  const hasHomogeneousPinnedState = preservedPinned !== undefined && movableItems.every(item => getItemPinned(item) === preservedPinned);
  // Top placement needs only the lowest unpinned order. For an anchor or
  // bottom placement, exclude the moved rows even in their own folder.
  const anchor = before && getItemParent(before) === safeParent ? before : undefined;
  const anchorEntries = anchor || options.placement === "bottom" ? sidebarEntries(safeParent).filter(entry =>
    (!hasHomogeneousPinnedState || entry.pinned === preservedPinned)
    && !(entry.type === "conversation" ? movingConversations : movingFolders).has(entry.id)) : [];
  const beforeIndex = anchor ? anchorEntries.findIndex(entry => entry.type === anchor.type && entry.id === anchor.id) : -1;
  const beforeEntry = anchorEntries[beforeIndex];
  const previousEntry = beforeIndex > 0 ? anchorEntries[beforeIndex - 1] : undefined;

  let startOrder: number;
  let step: number;
  if (beforeEntry) {
    startOrder = previousEntry
      ? previousEntry.sortOrder + ((beforeEntry.sortOrder - previousEntry.sortOrder) / (movableItems.length + 1))
      : beforeEntry.sortOrder - movableItems.length;
    step = previousEntry ? (beforeEntry.sortOrder - previousEntry.sortOrder) / (movableItems.length + 1) : 1;
  } else if (options.placement === "bottom") {
    const maxOrder = anchorEntries.reduce((max, entry) => Math.max(max, entry.sortOrder), -Infinity);
    startOrder = maxOrder === -Infinity ? 0 : maxOrder + 1;
    step = 1;
  } else {
    startOrder = nextUnpinnedOrderInFolder(safeParent) - movableItems.length;
    step = 1;
  }

  let order = startOrder - step;
  if (recordUndo && undoSnapshots.length > 0) recordSidebarUndo({ type: "sidebar_items", items: undoSnapshots });
  for (const item of movableItems) {
    order += step;
    const pinned = options.preservePinned ? getItemPinned(item) ?? false : false;
    if (item.type === "conversation") {
      if (!setConversationSidebarState(item.id, { folderId: safeParent, pinned, sortOrder: order })) continue;
      changedConversationIds.push(item.id);
      moved = true;
    } else {
      const folder = folders.get(item.id);
      if (!folder) continue;
      folder.parentId = safeParent;
      folder.pinned = pinned;
      folder.sortOrder = order;
      folder.updatedAt = Date.now();
      folderChanged = true;
      moved = true;
    }
  }
  if (changedConversationIds.length > 0) persistConversationSidebarStates(changedConversationIds);
  if (folderChanged) saveFolderState();
  return moved;
}

export function deleteFolder(folderId: string, mode: "recursive" | "unwrap" = "recursive", recordUndo = true): boolean {
  const folder = folders.get(folderId);
  if (!folder) return false;

  if (mode === "unwrap") {
    const parentId = folder.parentId ?? null;
    const children: SidebarItemRef[] = sidebarEntries(folderId).map(entry => ({ type: entry.type, id: entry.id }));
    if (recordUndo) {
      try {
        persistence.pushTrashEntry({ type: "folder_unwrap", folder: { ...folder }, children: childSnapshots(folderId), ...folderInstructionSnapshots([folderId]) });
      } catch (err) {
        log("error", `conversations: failed to record undo entry before unwrapping folder ${folderId}: ${err}`);
        return false;
      }
    }

    // Unwrap children into the exact slot occupied by the folder before deleting
    // the folder record. Moving while the folder still exists lets moveSidebarItems
    // use it as a stable insertion anchor; deleting first would dump children at the
    // top of the parent and make the TUI cursor appear to flicker/jump.
    if (children.length > 0) moveSidebarItems(children, parentId, { type: "folder", id: folderId }, {}, false);
    folders.delete(folderId);
    saveFolderState();
    return true;
  }

  const folderIds = descendantFolderIdsIncluding(folderId);
  const folderSnapshots = [...folders.values()]
    .filter(candidate => folderIds.has(candidate.id))
    .map(candidate => ({ ...candidate }));
  const conversationIds = [...summaries.values()]
    .filter(summary => summary.folderId && folderIds.has(summary.folderId))
    .map(summary => summary.id);

  if (conversationIds.some((convId) => streaming.isHistoryUnwindPending(convId) || inFlightUnwinds.has(convId))) {
    log("warn", `conversations: refusing to delete folder ${folderId} while a history unwind is pending`);
    return false;
  }

  for (const convId of conversationIds) materializeConversationOverlaysForTrash(convId);
  const trashFiles = trashWorkspacesAfter(conversationIds);
  if (!persistence.trashFolderRecursive({ type: "folder_recursive", folderId, folders: folderSnapshots, conversationIds, ...folderInstructionSnapshots(folderIds) }, recordUndo, trashFiles)) {
    return false;
  }
  for (const convId of conversationIds) stopConversationWorkspaceUsers(convId);
  trashFiles();
  for (const convId of conversationIds) displayPageStore.removeDisplayProjection(convId);

  let unreadChanged = false;
  for (const convId of conversationIds) {
    unreadChanged = removeConversationState(convId, true) || unreadChanged;
  }
  for (const id of folderIds) folders.delete(id);
  saveFolderState();
  if (unreadChanged) saveUnreadState();
  saveSummaryIndex();
  return true;
}

// ── Conversation summaries ─────────────────────────────────────────

/** Whether a turn is running in this conversation (streaming, or a pending assistant to show). */
export function hasRunningTurn(id: string): boolean {
  return streaming.isStreaming(id) || streaming.hasPendingStreamingAssistant(id);
}

/**
 * Whether a conversation is one of this one's subagents (folded clients show
 * no row for their messages). A subagent has subagents too; its parent's
 * messages are its prompts and stay rows.
 */
export function ownSubagentTest(id: string): ((senderId: string) => boolean) | undefined {
  return (senderId) => parentConversationIdOf(senderId) === id;
}

function parentConversationIdOf(id: string): string | null {
  const loaded = conversations.get(id);
  if (loaded) return loaded.subagentPolicy?.parentConversationId ?? null;
  return summaries.get(id)?.parentConversationId ?? null;
}

/** Whether a conversation has an owner chat's shape (not an app's), read without loading it. */
export function hasOwnerChatShape(id: string): boolean {
  return hasConversation(id) && ownerChatShape(id);
}

/** A stored summary with the live state clients show beside it. */
function liveSummary(
  summary: PersistedConversationSummary,
  ownerChat: boolean,
  notificationsMuted: boolean,
  integrations: ExternalIntegrationSummary[],
): ConversationSummary {
  const { id } = summary;
  const isStreaming = streaming.isStreaming(id);
  const isUnread = !notificationsMuted && unread.has(id);
  const unreadCount = isUnread ? unreadCounts.get(id) : undefined;
  const pendingModel = pendingModelSelections.get(id);
  // One copy, then assignments: this runs for each of 10k rows of a listing.
  // Clients compare rows by their JSON (sidebar-digest.ts), so the order counts.
  const row = { ...summary } as ConversationSummary & Pick<PersistedConversationSummary, "policy">;
  if (row.policy) row.policy = undefined; // stays here; JSON leaves it out
  if (ownerChat && ownerChatShape(id)) row.ownerChat = true;
  row.streaming = isStreaming;
  row.providerWaiting = streaming.getConnectionWaitStartedAt(id) != null;
  if (isStreaming && !streaming.isRestartRecoverableJob(id)) row.restartRecoverable = false;
  row.unread = isUnread;
  // An omitted count is one; an unread inbox notice alone has no Chat badge.
  if (unreadCount !== undefined && unreadCount !== 1) row.unreadCount = unreadCount;
  if (notificationsMuted) row.notificationsMuted = true;
  Object.assign(row, getConversationActivityCounts(id));
  row.tasks = getConversationTasks(id);
  row.integrations = integrations;
  Object.assign(row, scratchpadSummaryFields(id));
  if (pendingModel) row.pendingModel = { ...pendingModel };
  return row;
}

/** Message counts as last taken: a summary is made several times per tool round, of chats with 50,000 messages too. */
const countedMessages = new WeakMap<StoredMessage[], { length: number; last: StoredMessage | undefined; count: number }>();

/** countConversationMessages, counting only what a transcript that grew has gained. */
function loadedMessageCount(messages: StoredMessage[]): number {
  const known = countedMessages.get(messages);
  const grew = known && known.length > 0 && known.length <= messages.length && messages[known.length - 1] === known.last;
  if (grew && known.length === messages.length) return known.count;
  const count = grew ? known.count + countConversationMessages(messages.slice(known.length)) : countConversationMessages(messages);
  countedMessages.set(messages, { length: messages.length, last: messages.at(-1), count });
  return count;
}

/** Get a single conversation's summary. */
export function getSummary(id: string): ConversationSummary | null {
  if (firstPromptSaves.has(id)) return null;
  const loaded = conversations.get(id);
  const summary = loaded ? summarizeConversation(loaded, loadedMessageCount(loaded.messages)) : summaries.get(id);
  if (!summary) return null;
  return liveSummary(summary, ownerChatEnabled(), areConversationNotificationsMuted(id), getConversationExternalIntegrations(id));
}

/** Read durable/indexed metadata without loading or rescanning a full transcript. */
export function getIndexedSummary(id: string): PersistedConversationSummary | null {
  const summary = summaries.get(id);
  if (summary) return { ...summary };
  const loaded = conversations.get(id);
  return loaded ? summarizeConversation(loaded) : null;
}

/** Single-conversation metadata. Sidebar messageCount counts provider rounds,
 * whereas info has always counted displayed entries after those rounds merge. */
export function getConversationInfo(id: string) {
  if (!hasConversation(id) || firstPromptSaves.has(id)) return null;
  let runtime = conversations.get(id);
  // As for display paging, an archived runtime holds only part of the transcript.
  if (runtime && dirty.has(id) && archiveWindow(runtime.messages)) flush(id);
  const stored = dirty.has(id) || isEphemeralConversation(id) ? null
    : storedInSqlite(id) ? persistence.displayMetadata(id) : displayPageStore.displayMetadata(id);
  let messageCount: number;
  let contextTokens: number | null;
  // The common full-array case needs no archive lookup (which can scan the array).
  if (stored && (!runtime || stored.storedMessageCount === runtime.messages.length
      || stored.storedMessageCount === storedMessageCount(runtime.messages))) {
    messageCount = stored.messageCount;
    contextTokens = runtime ? runtime.lastContextTokens : stored.contextTokens;
  } else {
    // Unpersisted edits, ephemeral chats and legacy JSON without a fresh index.
    if (!runtime && !storedInSqlite(id)) runtime = get(id);
    if (!runtime || archiveWindow(runtime.messages)) return null;
    messageCount = countDisplayEntries(runtime.messages);
    contextTokens = runtime.lastContextTokens;
  }

  const summary = runtime ? summarizeConversation(runtime, messageCount) : summaries.get(id);
  if (!summary) return null;
  const { title, model, provider, effort, fastMode, pinned, marked, createdAt, updatedAt } = summary;
  return {
    convId: id, title, model, provider, effort, fastMode, pinned, marked, createdAt, updatedAt,
    contextTokens, messageCount, streaming: streaming.isStreaming(id),
    queuedMessages: messageQueue.listQueuedMessages(id),
  };
}

// ── Display data ───────────────────────────────────────────────────

export type { ConversationDisplayData, DisplayEntry } from "./display";

export interface ConversationRenderSnapshot extends ConversationDisplayData {
  pendingAI?: {
    blocks: Block[];
    metadata: MessageMetadata | null;
    /** Blocks from this active turn already represented by entries. */
    blockOffset: number;
  };
}

export type PendingStreamSnapshot = NonNullable<ConversationRenderSnapshot["pendingAI"]> & {
  /** Canonical message count against which this pending accumulator was built. */
  committedMessageCount: number;
};

/** Optional phase timings for diagnosing slow conversation opens/history loads. */
export interface RenderSnapshotDiagnostics {
  /** Where a stored page was read: "worker", or "here" and why. */
  pageRead?: string;
  conversationCacheHit: boolean;
  snapshotCacheHit: boolean;
  /** Compact page projection hit; false means this request built the index. */
  displayPageHit?: boolean;
  /** Time spent reading compact manifest/chunk files. */
  displayPageReadMs?: number;
  /** Time spent writing a missing/stale compact projection. */
  displayPageWriteMs?: number;
  streaming: boolean;
  loadMs: number;
  buildMs: number;
  totalMs: number;
  fileBytes: number | null;
  messageCount: number;
  entryCount: number;
}

export type StoredDisplayHistoryPage = displayPageStore.StoredDisplayHistoryPage;

/**
 * Read a compact user-turn page without materializing the canonical transcript.
 * A missing/stale projection is rebuilt once from an unvalidated display-only
 * load; active-context integrity remains deferred until provider replay needs it.
 */
export function getStoredDisplayPage(
  id: string,
  turns: number,
  beforeEntryIndex?: number,
  diagnostics?: Partial<RenderSnapshotDiagnostics>,
  windowOptions?: HistoryWindowOptions,
  read?: PageRead,
): StoredDisplayHistoryPage | null {
  // Ephemeral conversations have no stored projection: callers build it from memory.
  if (isEphemeralConversation(id)) return null;
  const runtime = conversations.get(id);
  if (runtime && archiveWindow(runtime.messages) && dirty.has(id)) flush(id);
  if (!summaries.has(id) && !conversations.has(id)) return null;
  const totalStartedAt = diagnostics ? performance.now() : 0;
  const conversationCacheHit = diagnostics ? conversations.has(id) : false;
  if (persistence.isSqliteConversationStore()) {
    if (dirty.has(id)) return null;
    const readStartedAt = diagnostics ? performance.now() : 0;
    const readThere = read?.stored && persistence.conversationReadIsCurrent(id, read.stored.revision)
      ? pageFor(read.stored, pageRequest(turns, beforeEntryIndex, windowOptions)) : undefined;
    if (read) read.used = readThere !== undefined;
    const from = readThere !== undefined ? "worker" : !read ? "here" : read.failed ? "here: reader failed" : "here: changed meanwhile";
    const page = readThere !== undefined ? readThere
      : job(`page read ${from}`, () => persistence.loadDisplayPage(id, turns, beforeEntryIndex, windowOptions));
    const loadedConversation = conversations.get(id);
    // Preserve the existing safety fallback for direct in-memory mutations that
    // have not yet been marked dirty/flushed (notably test and maintenance code).
    if (!page || (loadedConversation && page.storedMessageCount !== storedMessageCount(loadedConversation.messages))) return null;
    const summary = summaries.get(id) ?? summarizeConversation(conversations.get(id)!);
    const pinnedEntries = displayPinnedEntries(id, summary.folderId ?? null, page.pinnedEntries);
    if (diagnostics) {
      diagnostics.conversationCacheHit = conversationCacheHit;
      diagnostics.snapshotCacheHit = false;
      diagnostics.displayPageHit = true;
      diagnostics.pageRead = from;
      diagnostics.displayPageReadMs = performance.now() - readStartedAt;
      diagnostics.displayPageWriteMs = 0;
      diagnostics.streaming = streaming.isStreaming(id);
      diagnostics.loadMs = 0;
      diagnostics.buildMs = 0;
      diagnostics.totalMs = performance.now() - totalStartedAt;
      diagnostics.fileBytes = page.source.baseSize;
      diagnostics.messageCount = summary.messageCount;
      diagnostics.entryCount = page.totalEntries + pinnedEntries.length;
    }
    return { ...page, pinnedEntries };
  }
  let readStartedAt = diagnostics ? performance.now() : 0;
  let page = displayPageStore.loadDisplayPage(id, turns, beforeEntryIndex, windowOptions);
  const loadedConversation = conversations.get(id);
  if (loadedConversation && dirty.has(id)) return null;
  if (page && loadedConversation && page.storedMessageCount !== storedMessageCount(loadedConversation.messages)) {
    // An in-memory mutation can exist briefly before its canonical save. Never
    // publish or serve a projection ahead of the durable source of truth.
    page = null;
  }
  let readMs = diagnostics ? performance.now() - readStartedAt : 0;
  const displayPageHit = page !== null;
  let sourceLoadMs = 0;
  let projectionBuildMs = 0;
  let projectionWriteMs = 0;

  if (!page) {
    const sourceLoadStartedAt = diagnostics ? performance.now() : 0;
    // Re-read the canonical source even when a clean in-memory conversation is
    // present. If callers have an unflushed in-memory mutation that somehow was
    // not marked dirty, preserve the existing full-snapshot behavior rather than
    // binding either version to the other's file signature.
    const source = persistence.loadForDisplayProjection(id);
    sourceLoadMs = diagnostics ? performance.now() - sourceLoadStartedAt : 0;
    if (!source) return null;
    if (loadedConversation && !isDeepStrictEqual({
      provider: loadedConversation.provider,
      model: loadedConversation.model,
      effort: loadedConversation.effort,
      fastMode: loadedConversation.fastMode,
      lastContextTokens: loadedConversation.lastContextTokens,
      activeContext: loadedConversation.activeContext,
      messages: loadedConversation.messages,
    }, {
      provider: source.provider,
      model: source.model,
      effort: source.effort,
      fastMode: source.fastMode,
      lastContextTokens: source.lastContextTokens,
      activeContext: source.activeContext,
      messages: source.messages,
    })) return null;
    const expectedSource = displayPageStore.getConversationSourceSignature(id);
    if (!expectedSource) return null;
    const projectionDiagnostics: Partial<displayPageStore.DisplayProjectionWriteDiagnostics> | undefined = diagnostics ? {} : undefined;
    try {
      if (!displayPageStore.writeDisplayProjection(source, expectedSource, projectionDiagnostics)) return null;
    } catch (err) {
      log("warn", `display pages: failed on-demand index for ${id}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
    projectionBuildMs = projectionDiagnostics?.buildMs ?? 0;
    projectionWriteMs = projectionDiagnostics?.writeMs ?? 0;
    readStartedAt = diagnostics ? performance.now() : 0;
    page = displayPageStore.loadDisplayPage(id, turns, beforeEntryIndex, windowOptions);
    readMs += diagnostics ? performance.now() - readStartedAt : 0;
  }
  if (!page) return null;

  const summary = summaries.get(id) ?? summarizeConversation(conversations.get(id)!);
  const pinnedEntries = displayPinnedEntries(id, summary.folderId ?? null, page.pinnedEntries);
  const result = { ...page, pinnedEntries };
  if (diagnostics) {
    diagnostics.conversationCacheHit = conversationCacheHit;
    diagnostics.snapshotCacheHit = false;
    diagnostics.displayPageHit = displayPageHit;
    diagnostics.displayPageReadMs = readMs;
    diagnostics.displayPageWriteMs = projectionWriteMs;
    diagnostics.streaming = streaming.isStreaming(id);
    diagnostics.loadMs = sourceLoadMs;
    diagnostics.buildMs = projectionBuildMs;
    diagnostics.totalMs = performance.now() - totalStartedAt;
    diagnostics.fileBytes = page.source.baseSize;
    diagnostics.messageCount = summary.messageCount;
    diagnostics.entryCount = page.totalEntries + pinnedEntries.length;
  }
  return result;
}

/** A stored page's pinned entries as shown: folder instructions first, and any instructions saved mid-turn. */
function displayPinnedEntries(
  id: string,
  folderId: string | null,
  pinned: StoredDisplayHistoryPage["pinnedEntries"],
  includeFolderInstructions = true,
): StoredDisplayHistoryPage["pinnedEntries"] {
  const pending = pendingSystemInstructions.get(id);
  if (pending !== undefined) {
    const own = pinned.findIndex(entry => entry.type === "system_instructions");
    const replacement = pending ? [{ type: "system_instructions" as const, text: pending }] : [];
    pinned = own === -1 ? [...replacement, ...pinned] : [...pinned.slice(0, own), ...replacement, ...pinned.slice(own + 1)];
  }
  if (!includeFolderInstructions) return pinned;
  const folderInstructionsText = formatFolderInstructionsForDisplay(folderId);
  return folderInstructionsText ? [{ type: "system_instructions" as const, text: folderInstructionsText }, ...pinned] : pinned;
}

function buildSnapshotDisplayData(
  conv: Conversation,
  messages: StoredMessage[],
  includeToolOutputs: boolean,
  includeFolderInstructions = true,
  unwindFingerprintPrefix?: StoredMessage[],
  includeUnwindFingerprints = true,
): ConversationDisplayData {
  const validActiveContext = conv.activeContext != null
    && isValidActiveContextCached(conv.activeContext, conv.messages);
  const editableUserHistoryStart = validActiveContext
    ? validatedActiveContextCompactionHistoryCount(conv.activeContext!, conv.messages)
    : undefined;
  const hasLostCompactionBoundary = !validActiveContext
    && conv.messages.some((message) => message.metadata?.kind === CONTEXT_COMPACTION_FINISHED_KIND);
  const editableHistoryStart = validActiveContext
    ? editableUserHistoryStart
    : hasLostCompactionBoundary ? null : undefined;
  const data = buildDisplayData(
    conv.id,
    conv.provider,
    conv.model,
    conv.effort,
    conv.fastMode ?? false,
    messages,
    conv.lastContextTokens,
    summarizeTool,
    {
      includeToolOutputs,
      includeUnwindFingerprints,
      unwindFingerprintPrefix,
      sequenceOffset: unwindFingerprintPrefix?.length ?? 0,
      replayHistoryPrefixCount: unwindFingerprintPrefix?.filter(isReplayHistoryMessage).length ?? 0,
      editableUserHistoryStart: editableHistoryStart,
    },
  );
  // Display-only instructions cannot shift the stored positions of tool results.
  data.entries = displayPinnedEntries(conv.id, conv.folderId ?? null, data.entries, includeFolderInstructions);
  return data;
}

/**
 * Snapshot only the non-canonical provider accumulator for late join/open.
 * Completed history is always read from the durable display index. This path
 * intentionally performs no canonical-history scan or display projection.
 */
export function getPendingStreamSnapshot(id: string): PendingStreamSnapshot | null {
  if (!streaming.hasPendingStreamingAssistant(id)) return null;
  const conv = get(id);
  if (!conv) return null;
  const startedAt = streaming.getStreamingStartedAt(id);
  const committedMessageCount = streaming.getStreamingCommittedMessageCount(id) ?? storedMessageCount(conv.messages);
  if (committedMessageCount !== storedMessageCount(conv.messages)) {
    log("warn", `streaming: pending boundary drift for ${id} (pending=${committedMessageCount}, canonical=${storedMessageCount(conv.messages)})`);
  }
  return {
    blocks: [...(streaming.getCurrentStreamingBlocks(id) ?? [])],
    blockOffset: streaming.getStreamingCommittedBlockCount(id),
    metadata: {
      ...createMessageMetadata(
        startedAt ?? Date.now(),
        conv.model,
        { tokens: streaming.getStreamingTokens(id) },
      ),
      streamTurnId: streaming.getStreamTurnId(id),
      workTimerStartedAt: streaming.getStreamingWorkTimerStartedAt(id),
      generationThroughput: streaming.getStreamingGenerationThroughput(id),
    },
    committedMessageCount: storedMessageCount(conv.messages),
  };
}

/** Tool results named after their calls: the history leaves their tool name out. */
function namedToolResults(blocks: Block[]): Block[] {
  const names = new Map<string, string>();
  return blocks.map((block) => {
    if (block.type === "tool_call") names.set(block.toolCallId, block.toolName);
    return block.type === "tool_result" && !block.toolName && names.has(block.toolCallId)
      ? { ...block, toolName: names.get(block.toolCallId)! }
      : block;
  });
}

/** The blocks of a turn's messages after its prompt at `promptIndex`, as the history shows them. */
export function turnBlocksAfter(conv: Conversation, promptIndex: number): Block[] {
  const data = buildDisplayData(conv.id, conv.provider, conv.model, conv.effort, conv.fastMode ?? false,
    conv.messages.slice(promptIndex + 1), null, summarizeTool);
  return namedToolResults(data.entries.flatMap(entry => entry.type === "ai" ? entry.blocks : []));
}

/**
 * The running turn as it has streamed so far, for an app client catching up
 * (turn_catchup): what an earlier job of the turn showed, the current job's
 * completed rounds, and its live round. Every stream event updates this state
 * in the tick it is sent, so it holds exactly the events up to `streamSeq`.
 */
export function getTurnCatchup(id: string): Omit<TurnCatchupEvent, "type"> | null {
  const turn = streaming.getStreamingTurn(id);
  if (!turn || streaming.getActiveJobKind(id) !== "assistant") return null;
  const job = [...streaming.getStreamingCommittedBlocks(id), ...(streaming.getCurrentStreamingBlocks(id) ?? [])];
  return {
    convId: id,
    turnId: turn.turnId,
    streamSeq: streaming.getStreamSeq(id),
    blocks: namedToolResults([...turn.prefix, ...job]),
    streamOffset: turn.prefix.length,
    startedAt: streaming.getStreamingStartedAt(id) ?? Date.now(),
  };
}

/** Whether the store has all of a conversation's display, so that stored-reads.ts can read it whole. */
export function displayIsStored(id: string): boolean {
  if (!storedInSqlite(id) || !summaries.has(id)) return false;
  const runtime = conversations.get(id);
  if (runtime && dirty.has(id) && archiveWindow(runtime.messages)) flush(id);
  return !dirty.has(id);
}

/** What reading a chat's pages ahead gave: them, or why there are none. */
export interface PageRead { stored: StoredPages | null; failed?: boolean; ms: number; /** getStoredDisplayPage gave this page. */ used?: boolean }

/** How often a chat that changes while it is read is read again in the worker. */
const READ_ATTEMPTS = 3;

/**
 * Pages read in a worker, for getStoredDisplayPage to use in the step that
 * follows. Null when the store does not have this chat's display. A chat that
 * keeps changing is read here in the end; its pages are in memory by then.
 */
export async function readPagesAhead(request: PagesRequest, attempts = READ_ATTEMPTS): Promise<PageRead | null> {
  const { id } = request;
  const startedAt = performance.now();
  const took = () => ({ ms: performance.now() - startedAt });
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (!displayIsStored(id)) return null;
    // What is on its way to the disk is part of the page.
    if (saving(id)) await saved(id).catch(() => {});
    const stored = await readPages(request);
    if (!stored) return { stored: null, failed: true, ...took() };
    const read: PageRead = { stored, ...took() };
    if (isCurrentRead(id, read)) return read;
  }
  return { stored: null, ...took() };
}

/** Whether pages read ahead are still what the store has. */
export function isCurrentRead(id: string, { stored }: PageRead): boolean {
  return stored !== null && displayIsStored(id) && !saving(id) && persistence.conversationReadIsCurrent(id, stored.revision);
}

/** What getRenderSnapshot gives, but for the entries that follow `head`; null when `head` is no longer current. */
export function wholeDisplaySnapshot(id: string, head: WholeDisplayHead): ConversationRenderSnapshot | null {
  const runtime = conversations.get(id);
  if (!displayIsStored(id) || !persistence.conversationReadIsCurrent(id, head.readRevision)
      || (runtime && head.storedMessageCount !== storedMessageCount(runtime.messages))) return null;
  const pending = getPendingStreamSnapshot(id);
  return {
    convId: id, provider: head.provider, model: head.model, effort: head.effort, fastMode: head.fastMode,
    entries: displayPinnedEntries(id, summaries.get(id)?.folderId ?? null, head.pinnedEntries),
    contextTokens: head.contextTokens, toolOutputsIncluded: false,
    ...(pending ? { pendingAI: { blocks: pending.blocks, metadata: pending.metadata, blockOffset: pending.blockOffset } } : {}),
  };
}

export function getRenderSnapshot(
  id: string,
  includeToolOutputs = true,
  diagnostics?: Partial<RenderSnapshotDiagnostics>,
): ConversationRenderSnapshot | null {
  const cachedConversation = conversations.get(id);
  if (cachedConversation && archiveWindow(cachedConversation.messages) && dirty.has(id)) flush(id);
  if (storedInSqlite(id) && !dirty.has(id)
      && (!cachedConversation || archiveWindow(cachedConversation.messages))) {
    const page = getStoredDisplayPage(id, Number.MAX_SAFE_INTEGER, undefined, diagnostics);
    if (!page) return null;
    const entries = [...page.pinnedEntries, ...page.entries];
    if (includeToolOutputs) {
      const results: ToolResultBlock[] = [];
      for (const entry of entries) if (entry.type === "ai") {
        for (const block of entry.blocks) if (block.type === "tool_result") results.push(block);
      }
      matchToolOutputs(results, persistence.loadToolOutputs(id) ?? [], (block, body) => { block.output = body.output; });
    }
    const pending = getPendingStreamSnapshot(id);
    return {
      convId: id, provider: page.provider, model: page.model, effort: page.effort,
      fastMode: page.fastMode, entries, contextTokens: page.contextTokens,
      toolOutputsIncluded: includeToolOutputs,
      ...(pending ? { pendingAI: { blocks: pending.blocks, metadata: pending.metadata, blockOffset: pending.blockOffset } } : {}),
    };
  }
  // Avoid clocks, cache probes, and file stats entirely unless a caller opts in.
  const collectingDiagnostics = diagnostics !== undefined;
  const totalStartedAt = collectingDiagnostics ? performance.now() : 0;
  const conversationCacheHit = collectingDiagnostics ? conversations.has(id) : false;
  const loadStartedAt = collectingDiagnostics ? performance.now() : 0;
  const conv = get(id);
  const loadMs = collectingDiagnostics ? performance.now() - loadStartedAt : 0;
  const isStreaming = streaming.isStreaming(id);
  const finishDiagnostics = (snapshot: ConversationRenderSnapshot | null, snapshotCacheHit: boolean, buildStartedAt: number): ConversationRenderSnapshot | null => {
    if (diagnostics) {
      diagnostics.conversationCacheHit = conversationCacheHit;
      diagnostics.snapshotCacheHit = snapshotCacheHit;
      diagnostics.streaming = isStreaming;
      diagnostics.loadMs = loadMs;
      diagnostics.buildMs = buildStartedAt === 0 ? 0 : performance.now() - buildStartedAt;
      diagnostics.totalMs = performance.now() - totalStartedAt;
      try {
        diagnostics.fileBytes = persistence.getConversationFileStat(id).fileSize;
      } catch {
        diagnostics.fileBytes = null;
      }
      diagnostics.messageCount = conv?.messages.length ?? 0;
      diagnostics.entryCount = snapshot?.entries.length ?? 0;
    }
    return snapshot;
  };
  if (!conv) return finishDiagnostics(null, false, 0);
  if (archiveWindow(conv.messages)) throw new Error("Archived conversations require indexed history paging");

  if (!isStreaming) {
    const cached = renderSnapshotCache.get(id)?.get(includeToolOutputs);
    if (cached) return finishDiagnostics(cached, true, 0);
  }

  const buildStartedAt = collectingDiagnostics ? performance.now() : 0;
  const fullPersisted = buildSnapshotDisplayData(conv, conv.messages, includeToolOutputs);
  if (!isStreaming) {
    let variants = renderSnapshotCache.get(id);
    if (!variants) {
      variants = new Map();
      renderSnapshotCache.set(id, variants);
    }
    variants.set(includeToolOutputs, fullPersisted);
    return finishDiagnostics(fullPersisted, false, buildStartedAt);
  }

  const pending = getPendingStreamSnapshot(id);
  if (!pending) return finishDiagnostics(fullPersisted, false, buildStartedAt);

  const snapshot: ConversationRenderSnapshot = {
    ...fullPersisted,
    pendingAI: {
      blocks: pending.blocks,
      blockOffset: pending.blockOffset,
      metadata: pending.metadata,
    },
  };
  return finishDiagnostics(snapshot, false, buildStartedAt);
}

export function getDisplayData(id: string, includeToolOutputs = true): ConversationDisplayData | null {
  if (storedInSqlite(id) && !dirty.has(id)
      && (!conversations.has(id) || archiveWindow(conversations.get(id)!.messages))) {
    return getRenderSnapshot(id, includeToolOutputs);
  }
  const conv = get(id);
  if (!conv) return null;
  if (archiveWindow(conv.messages)) throw new Error("Archived conversations require indexed history paging");
  return buildSnapshotDisplayData(conv, conv.messages, includeToolOutputs);
}

/**
 * What load_display_blocks answers: blocks by reference (absolute history index,
 * as history cursors count), read in a worker like pages. Those past the history
 * are left out. Null when there is no such chat.
 */
export async function loadDisplayBlocks(id: string, request: DisplayBlocksRequest): Promise<{ ranges: Uint8Array; truncated: boolean } | null> {
  for (let attempt = 0; attempt < READ_ATTEMPTS && displayIsStored(id); attempt++) {
    // What is on its way to the disk is part of the answer.
    if (saving(id)) await saved(id).catch(() => {});
    const read = await readBlocks(id, request);
    if (!read) break;
    if (displayIsStored(id) && !saving(id) && persistence.conversationReadIsCurrent(id, read.revision) && countsLoaded(id, read.storedMessageCount)) return read;
  }
  const { ranges, truncated } = displayBlocksHere(id, request) ?? {};
  return ranges === undefined ? null : { ranges: new TextEncoder().encode(ranges), truncated: truncated! };
}

/** Of a chat whose display is not all stored, that keeps changing, or that the worker failed to read. */
function displayBlocksHere(id: string, request: DisplayBlocksRequest): DisplayBlocksAnswer | null {
  if (displayIsStored(id)) {
    const read = job("display blocks read here", () => persistence.readDisplayBlocks(id, request));
    if (read && countsLoaded(id, read.storedMessageCount)) return read;
  }
  const history = getRenderSnapshot(id, false)?.entries.filter(entry => entry.type !== "system_instructions");
  return history ? answerDisplayBlocks(request, (index, from) => {
    const entry = history[index];
    return entry?.type === "ai" && from < entry.blocks.length ? entry.blocks.slice(from, from + 1) : null;
  }) : null;
}

/** Whether a read has every message of the chat in memory, also ones it was given without being marked dirty. */
function countsLoaded(id: string, stored: number | null): boolean {
  const runtime = conversations.get(id);
  return !runtime || stored === storedMessageCount(runtime.messages);
}

export function getToolOutputs(id: string, toolCallIds?: readonly string[]): ToolOutputInfo[] | null {
  if (storedInSqlite(id)) {
    const loaded = conversations.get(id);
    const summary = summaries.get(id);
    if (!loaded || !summary || countConversationMessages(loaded.messages) === summary.messageCount) {
      return persistence.loadToolOutputs(id, toolCallIds);
    }
  }
  const conv = get(id);
  if (!conv) return null;
  return collectToolOutputs(conv.messages, toolCallIds ? new Set(toolCallIds) : undefined);
}

// ── Unread state ─────────────────────────────────────────────────────

/**
 * Mark a conversation unread with newMessages more messages for him (its
 * badge counts them until he reads it). 0 marks it without counting one more:
 * his own "mark unread" on a conversation already unread.
 */
export function markUnread(convId: string, newMessages = 1): void {
  const count = unreadCount(convId);
  setUnreadCount(convId, Math.max(1, count + newMessages));
}

/** Inbox delivery keeps the general unread bit without creating a Chat message. */
function setUnreadCount(convId: string, count: number): void {
  if (!summaries.has(convId) && !conversations.has(convId)) return;
  if (areConversationNotificationsMuted(convId)) return;
  const previousCount = unread.has(convId) ? unreadCounts.get(convId) ?? 1 : null;
  if (previousCount === count) return;
  unread.add(convId);
  unreadCounts.set(convId, count);
  persistence.saveUnreadState(unreadState, { id: convId, count, previousCount });
}

/** Messages for him since he last read the conversation; 0 when it is read. */
export function unreadCount(convId: string): number {
  return isUnread(convId) ? unreadCounts.get(convId) ?? 1 : 0;
}

/**
 * Persist an external event in the transcript without autonomously starting a
 * model turn. It remains model-visible on the next user turn and is rendered as
 * a provenance-tagged system notice rather than user-authored text.
 */
/** Resolves once it is stored; a notification that could not be is taken out again, for its sender to send another time. */
export async function appendExternalInboxNotification(
  convId: string,
  text: string,
  startedAt = Date.now(),
  sourceId?: string,
): Promise<boolean> {
  const conv = await getAsync(convId);
  if (!conv) return false;
  const notice = createModelVisibleSystemNotice(text, conv.model, "external_notification", startedAt, {
    kind: "external_notification",
    ...(sourceId ? { sourceId } : {}),
  });
  if (!appendMessages(convId, [notice], { updatedAt: Math.max(conv.updatedAt, startedAt) })) return false;
  try { await saved(convId); }
  catch (error) {
    withdrawUnsaved(convId, [notice]);
    throw error;
  }
  setUnreadCount(convId, unreadCount(convId));
  return true;
}

export function clearUnread(convId: string): boolean {
  const previousCount = unreadCounts.get(convId) ?? 1;
  unreadCounts.delete(convId);
  const changed = unread.delete(convId);
  if (changed) persistence.saveUnreadState(unreadState, { id: convId, count: null, previousCount });
  return changed;
}

export function isUnread(convId: string): boolean {
  return !areConversationNotificationsMuted(convId) && unread.has(convId);
}
