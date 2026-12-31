/**
 * Conversation persistence facade.
 *
 * Production uses the normalized per-instance SQLite store. The versioned JSON
 * adapter remains available for explicit rollback, importer coverage, and
 * like-for-like performance baselines.
 */

import { taskReplyIndex, messageHasMetadata, taskReplyFromHistory, type TaskReply, summarizeConversation, type Conversation, type ConversationSummary, type MetadataSearch, type PersistedConversationSummary, type PersistedFolderSummary, type StoredMessage } from "./messages";
import type { LeftLoadStart } from "./load-start";
import { log } from "./log";
import type { ToolOutputInfo } from "./protocol";
import type { StoredDisplayHistoryPage } from "./display-page-store";
import type { HistoryWindowOptions } from "./history-pagination";
import type { DisplayBlocksRequest } from "./display-blocks";
import type { DisplayEntry } from "./display";
import type { UnreadChange, UnreadState } from "./unread-counts";
import { clonedConversationValue, type ConversationCloneTarget } from "./conversation-clone";
import type { ConversationLoadResult } from "./conversation-load-protocol";
import { jobMethods } from "./freeze-monitor";
import * as jsonPersistence from "./json-persistence";
import { existsSync } from "node:fs";
import { WalCheckpointer, checkpointsBesideWriters } from "./wal-checkpointer";
import { writeStateAfter } from "./disk-queue";
import { splitStoredDisplay } from "./display-splitting";
import { copyInSlices, discardUnfinishedCopies, type CopyWrite } from "./copy-in-slices";
import { ConversationWriter } from "./conversation-writer";
import type { WriterConversationStore } from "./writer-conversation-store";
import { readTableAhead } from "./commands";
import { SqliteConversationStore, sqliteConversationStoreIsCurrent, sqliteConversationStorePath, type IntegrityReport, type LegacyImportReport, type StoredDisplayBlocks } from "./sqlite-conversation-store";

export type {
  ConversationBtwPersistenceState,
  ConversationIndexEntry,
  ConversationSidebarState,
  LoadConversationIndexResult,
  PersistedQueuedMessage,
  PersistedUnwindReceipt,
  SaveUnwindOptions,
  TrashSidebarItemSnapshot,
  TrashFolderInstructions,
  TrashStackEntry,
} from "./json-persistence";
export { SqliteConversationStore, sqliteConversationStorePath } from "./sqlite-conversation-store";
export type { IntegrityReport, LegacyImportReport, ExportManifest, SqliteConversationStoreOptions } from "./sqlite-conversation-store";

import type {
  ConversationBtwPersistenceState,
  ConversationIndexEntry,
  ConversationSidebarState,
  LoadConversationIndexResult,
  PersistedQueuedMessage,
  PersistedUnwindReceipt,
  SaveUnwindOptions,
  TrashStackEntry,
} from "./json-persistence";

export type ConversationPersistenceBackend = "json" | "sqlite";

function configuredBackend(): ConversationPersistenceBackend {
  const configured = process.env.EXOCORTEX_CONVERSATION_STORE?.trim().toLowerCase();
  if (configured === "json" || configured === "sqlite") return configured;
  // Existing migration/sidecar tests deliberately exercise the compatibility
  // adapter. SQLite has its own backend contract and integration suites.
  return process.env.EXOCORTEX_TEST === "1" ? "json" : "sqlite";
}

const backend = configuredBackend();
let sqlite: SqliteConversationStore | null = null;

/** Run schema enrollment before accepting commands; do not scan archives in startup IPC. */
export async function prepareConversationStoreSchema(path = sqliteConversationStorePath(), importLegacy = true): Promise<void> {
  if (backend !== "sqlite") return;
  if (sqliteConversationStoreIsCurrent(path, importLegacy)) return;
  const source = new URL("./conversation-schema-worker.ts", import.meta.url);
  const worker = new Worker((existsSync(source) ? source : new URL("./conversation-schema-worker.js", import.meta.url)).href, { type: "module" });
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Conversation schema migration timed out")), 300_000);
      worker.onmessage = (event: MessageEvent<{ ok?: boolean; error?: string }>) => {
        clearTimeout(timeout);
        if (event.data.ok) resolve();
        else reject(new Error(event.data.error ?? "Schema worker returned an invalid response"));
      };
      worker.onerror = event => { clearTimeout(timeout); reject(new Error(event.message)); };
      worker.postMessage({ path, importLegacy });
    });
  } finally { worker.terminate(); }
}

/** Have the chat list's table in memory by the time loadConversationIndex() reads it. */
export async function readChatListAhead(): Promise<void> {
  if (backend === "sqlite") await readTableAhead(sqliteConversationStorePath(), "conversations", "subagent_policy_json");
}

/** Given by conversations.ts, which owns what a refused save leaves in memory. */
export interface SaveEvents {
  /** Stored. */
  saved(id: string): void;
  /** Not stored: memory alone has what changed since the last save that was. Returns whether it is still there, to be saved again. */
  failed(conv: Conversation, error: Error): boolean;
}
/** `sqlite`, when a worker makes its writes. */
let written: WriterConversationStore | null = null;

/**
 * The daemon only, before anything opens the store: make its writes in a
 * worker (conversation-writer.ts). Without it they are made on this thread.
 */
export async function startConversationWriter(events: SaveEvents, options: { createWorker?: () => Worker; restartMs?: number } = {}): Promise<void> {
  if (backend !== "sqlite") return;
  if (sqlite) throw new Error("The conversation store is already open");
  const writer = new ConversationWriter({ path: sqliteConversationStorePath(), ...options });
  // Not at the top: this module is part of what the class it extends imports.
  const [{ WriterConversationStore }] = await Promise.all([import("./writer-conversation-store"), writer.ready()]);
  sqlite = written = new WriterConversationStore(writer, events);
  writeStateAfter(writer);
  checkLegacyImport(sqlite);
}

/** Resolves once what this conversation last saved is stored, and rejects when it was refused. */
export function saved(id: string, options?: { newChat?: boolean }): Promise<void> {
  return written?.saved(id, options) ?? Promise.resolve();
}

/** Whether a save of this conversation is under way, so that reading it would wait. */
export function saving(id: string): boolean {
  return written?.saving(id) ?? false;
}

/** Tests: block until everything saved so far is stored. */
export function settleSaves(): void { written?.writer.settle(); }

function store(): SqliteConversationStore {
  if (backend !== "sqlite") throw new Error("SQLite conversation store is not selected");
  if (!sqlite) checkLegacyImport(sqlite = jobMethods("store", new SqliteConversationStore()));
  return sqlite;
}

function checkLegacyImport(sqlite: SqliteConversationStore): void {
  const report = sqlite.importLegacyIfNeeded();
  if (report.status === "incomplete") {
    const detail = report.skipped.slice(0, 5).map((item) => `${item.id}: ${item.error}`).join("; ");
    throw new Error(`SQLite legacy import incomplete (${report.skipped.length} error(s)): ${detail}`);
  }
}

export function conversationPersistenceBackend(): ConversationPersistenceBackend {
  return backend;
}

export function isSqliteConversationStore(): boolean {
  return backend === "sqlite";
}

export function adoptLoadedConversation(result: ConversationLoadResult): boolean {
  return store().adoptLoadedConversation(result);
}

export function releaseLoadedConversation(conv: Conversation): void {
  sqlite?.releaseLoadedConversation(conv);
}

export function conversationReadIsCurrent(id: string, revision: string | null): boolean {
  return store().runtimeCacheToken(id) === revision;
}

export function hasMessageMetadata(id: string, fields: Record<string, string | number | boolean>, search: MetadataSearch = {}): boolean {
  if (backend === "sqlite") return store().hasMessageMetadata(id, fields, search);
  return jsonPersistence.load(id)?.messages.some(message => messageHasMetadata(message, fields, search.role)) ?? false;
}


export function updateIndexedGoalStatus(id: string, status: import("./messages").ConversationGoalStatus, reason?: string) {
  return store().updateIndexedGoalStatus(id, status, reason);
}

export function updateConversationPresentation(id: string, fields: { title?: string; marked?: boolean; muted?: boolean }): boolean {
  return store().updateConversationPresentation(id, fields);
}

export function archivedPromptMatches(...args: Parameters<SqliteConversationStore["archivedPromptMatches"]>): boolean {
  return store().archivedPromptMatches(...args);
}

/** Only SQLite can leave an archived prefix out of the loaded transcript. */
export function latestArchivedToolBlock(id: string, before: number, toolId: string, name: string) {
  return store().latestArchivedToolBlock(id, before, toolId, name);
}

export function hasToolBlock(id: string, type: "tool_use" | "tool_result", toolId: string, name?: string): boolean {
  if (backend === "sqlite") return store().hasToolBlock(id, type, toolId, name);
  return jsonPersistence.load(id)?.messages.some(message => Array.isArray(message.content)
    && message.content.some(block => type === "tool_use"
      ? block.type === type && block.id === toolId && (!name || block.name === name)
      : block.type === type && block.tool_use_id === toolId)) ?? false;
}

export function hasUserTask(id: string, startedAt: number, task: string): boolean {
  if (backend === "sqlite") return store().hasUserTask(id, startedAt, task);
  return jsonPersistence.load(id)?.messages.some(message => message.role === "user"
    && message.metadata?.system !== true && message.metadata?.startedAt === startedAt
    && (typeof message.content === "string" ? message.content === task
      : message.content.some(block => block.type === "text" && block.text === task))) ?? false;
}

export function completedTaskText(id: string, startedAt: number, notificationId?: string): string[] | null {
  return completedTaskReply(id, startedAt, notificationId)?.text ?? null;
}

export function completedTaskReply(id: string, startedAt: number, notificationId?: string): TaskReply | null {
  if (backend === "sqlite") return store().completedTaskReply(id, startedAt, notificationId);
  const messages = jsonPersistence.load(id)?.messages;
  const index = messages ? taskReplyIndex(messages, startedAt, notificationId) : -1;
  return messages && index >= 0 ? taskReplyFromHistory(messages, index, notificationId) : null;
}

/** Whether an ID is still reserved by a recoverable soft-deleted conversation. */
export function hasDeletedConversation(id: string): boolean {
  return backend === "sqlite" ? store().hasDeleted(id) : jsonPersistence.hasDeletedConversation(id);
}

let checkpointer: WalCheckpointer | null = null;

/** The daemon only: move checkpoints, which wait for the disk, off this thread. */
export function startBackgroundCheckpoints(): void {
  if (backend !== "sqlite" || checkpointer) return;
  const target = store();
  if (!checkpointsBesideWriters(target.sqliteVersion())) return;
  checkpointer = new WalCheckpointer({ path: target.path, onActive: active => target.setBackgroundCheckpoints(active) });
}

/** Store everything handed over so far, then close the database. `saveChats` saves the conversations that are not stored yet. */
export async function stopConversationPersistence(saveChats: () => void = () => {}): Promise<void> {
  stopDisplaySplitting?.();
  stopDisplaySplitting = null;
  const writer = written?.writer;
  await written?.finish(saveChats);
  await checkpointer?.stop();
  checkpointer = null;
  closeConversationPersistence();
  // Last, as closing the last connection cleans up the log.
  await writer?.stop();
  writeStateAfter(null);
}

let stopDisplaySplitting: (() => void) | null = null;

/** The daemon only, when unsplitConversations has any: finish the display of conversations stored before schema v16; nothing waits for it. */
export function startDisplaySplitting(): void {
  if (backend !== "sqlite" || stopDisplaySplitting) return;
  stopDisplaySplitting = splitStoredDisplay(store(), undefined, written?.later);
}

export function closeConversationPersistence(): void {
  stopDisplaySplitting?.();
  stopDisplaySplitting = null;
  sqlite?.close();
  sqlite = written = null;
}

export function getConversationFileStat(id: string): { fileSize: number; fileMtimeMs: number } {
  return backend === "sqlite" ? store().getConversationFileStat(id) : jsonPersistence.getConversationFileStat(id);
}

export function indexEntryFromConversation(conv: Conversation): ConversationIndexEntry {
  return backend === "sqlite" ? store().indexEntryFromConversation(conv) : jsonPersistence.indexEntryFromConversation(conv);
}

export function indexEntryFromSummary(summary: PersistedConversationSummary): ConversationIndexEntry {
  return backend === "sqlite" ? store().indexEntryFromSummary(summary) : jsonPersistence.indexEntryFromSummary(summary);
}

export function saveConversationIndex(entries: ConversationIndexEntry[]): void {
  if (backend === "json") jsonPersistence.saveConversationIndex(entries);
}

export function loadConversationIndex(): LoadConversationIndexResult {
  return backend === "sqlite" ? store().loadConversationIndex() : jsonPersistence.loadConversationIndex();
}

export function loadFolders(): PersistedFolderSummary[] {
  return backend === "sqlite" ? store().loadFolders() : jsonPersistence.loadFolders();
}

export function saveFolders(folders: PersistedFolderSummary[]): void {
  if (backend === "sqlite") store().saveFolders(folders);
  else jsonPersistence.saveFolders(folders);
}

export function loadFolderInstructions(): Map<string, string> {
  return backend === "sqlite" ? store().loadFolderInstructions() : jsonPersistence.loadFolderInstructions();
}

export function saveFolderInstructions(instructions: Map<string, string>): void {
  if (backend === "sqlite") store().saveFolderInstructions(instructions);
  else jsonPersistence.saveFolderInstructions(instructions);
}

export function loadPendingConversationInstructions(): Map<string, string> {
  return backend === "sqlite" ? store().loadPendingConversationInstructions() : jsonPersistence.loadPendingConversationInstructions();
}

export function loadPendingModelSelectionsJson(): Record<string, unknown> {
  return backend === "sqlite" ? store().loadPendingModelSelectionsJson() : jsonPersistence.loadPendingModelSelectionsJson();
}

export function savePendingModelSelectionsJson(selections: Record<string, unknown>): void {
  if (backend === "sqlite") store().savePendingModelSelectionsJson(selections);
  else jsonPersistence.savePendingModelSelectionsJson(selections);
}

export function savePendingConversationInstructions(instructions: Map<string, string>): void {
  if (backend === "sqlite") store().savePendingConversationInstructions(instructions);
  else jsonPersistence.savePendingConversationInstructions(instructions);
}

export function loadUnreadCounts(): Record<string, number> {
  return backend === "sqlite" ? store().loadUnreadCounts() : jsonPersistence.loadUnreadCounts();
}

export function saveUnreadCounts(counts: Record<string, number>): void {
  if (backend === "sqlite") store().saveUnreadCounts(counts);
  else jsonPersistence.saveUnreadCounts(counts);
}

export function loadUnreadConversationIds(options?: { includeDeleted?: boolean }): string[] {
  return backend === "sqlite" ? store().loadUnreadConversationIds(options) : jsonPersistence.loadUnreadConversationIds();
}

export function saveUnreadConversationIds(ids: Iterable<string>): void {
  if (backend === "sqlite") store().saveUnreadConversationIds(ids);
  else jsonPersistence.saveUnreadConversationIds(ids);
}

/** A single mark or clear needs the full snapshot only for JSON or after a failed write. */
export function saveUnreadState(snapshot: () => UnreadState, change?: UnreadChange): void {
  if (written) return written.postUnreadState(snapshot, change);
  if (backend === "sqlite") return store().applyUnreadState(change ?? snapshot());
  const { ids, counts } = snapshot();
  jsonPersistence.saveUnreadConversationIds(ids);
  jsonPersistence.saveUnreadCounts(counts);
}

export function loadConversationBtwState(): ConversationBtwPersistenceState {
  return backend === "sqlite" ? store().loadConversationBtwState() : jsonPersistence.loadConversationBtwState();
}

/** A panel mutation is a proposal, unlike an already accepted progress
 * snapshot. The writer must report its outcome and never retry it on its own. */
export function btwWriter() {
  return written?.applyBtwChange.bind(written);
}

export function saveConversationBtwState(state: ConversationBtwPersistenceState): void {
  if (backend === "sqlite") store().saveConversationBtwState(state);
  else jsonPersistence.saveConversationBtwState(state);
}

export function loadQueuedMessages(): PersistedQueuedMessage[] {
  return backend === "sqlite" ? store().loadQueuedMessages() : jsonPersistence.loadQueuedMessages();
}

/** Resolves once they are stored. Without a writer that is at once, and a refusal throws. */
export function saveQueuedMessages(messages: PersistedQueuedMessage[]): Promise<void> | undefined {
  // The writer's store posts it.
  if (backend === "sqlite") return store().saveQueuedMessages(messages) as void | Promise<void> || undefined;
  jsonPersistence.saveQueuedMessages(messages);
  return undefined;
}

export function pushTrashEntry(entry: TrashStackEntry): void {
  if (backend === "sqlite") store().pushTrashEntry(entry);
  else jsonPersistence.pushTrashEntry(entry);
}

export function pushUndoEntry(entry: TrashStackEntry): void {
  if (backend === "sqlite") store().pushUndoEntry(entry);
  else jsonPersistence.pushUndoEntry(entry);
}

export function pushRedoEntry(entry: TrashStackEntry): void {
  if (backend === "sqlite") store().pushRedoEntry(entry);
  else jsonPersistence.pushRedoEntry(entry);
}

export function popUndoEntry(): TrashStackEntry | null {
  return backend === "sqlite" ? store().popUndoEntry() : jsonPersistence.popUndoEntry();
}

export function popRedoEntry(): TrashStackEntry | null {
  return backend === "sqlite" ? store().popRedoEntry() : jsonPersistence.popRedoEntry();
}

export function getLastUnwindReceipt(conv: Conversation): PersistedUnwindReceipt | null {
  return backend === "sqlite" ? store().getLastUnwindReceipt(conv) : jsonPersistence.getLastUnwindReceipt(conv);
}

export function saveConversationSidebarState(state: ConversationSidebarState): void {
  if (backend === "sqlite") store().saveConversationSidebarState(state);
  else jsonPersistence.saveConversationSidebarState(state);
}

/** The startup index can have a normalized folder. Repair only the duplicate order. */
export function repairColdSortOrder(id: string, sortOrder: number): void {
  if (!store().updateChatColumns(id, { sort_order: sortOrder }, null)) {
    throw new Error(`Conversation not found: ${id}`);
  }
}

export function hasConversationSidebarState(id: string): boolean {
  return backend === "sqlite" ? store().hasConversationSidebarState(id) : jsonPersistence.hasConversationSidebarState(id);
}

export function saveUnwind(base: Conversation, result: Conversation, targetHistoryCount: number, options: SaveUnwindOptions): void {
  if (backend === "sqlite") store().saveUnwind(base, result, targetHistoryCount, options);
  else jsonPersistence.saveUnwind(base, result, targetHistoryCount, options);
}

export function displayMetadata(id: string) {
  return backend === "sqlite" ? store().displayMetadata(id) : null;
}

export function displayEntryCountBeforeUser(id: string, userMessageIndex: number): number | null {
  return backend === "sqlite" ? store().displayEntryCountBeforeUser(id, userMessageIndex) : null;
}

export function loadUnwindQueueTombstones(): Set<string> {
  return backend === "sqlite" ? store().loadUnwindQueueTombstones() : jsonPersistence.loadUnwindQueueTombstones();
}

export function acknowledgeRecoveredUnwindQueueCleanup(): void {
  if (backend === "sqlite") store().acknowledgeRecoveredUnwindQueueCleanup();
  else jsonPersistence.acknowledgeRecoveredUnwindQueueCleanup();
}

export function removeConversationUnwindReceipt(id: string): void {
  if (backend === "sqlite") store().removeConversationUnwindReceipt(id);
  else jsonPersistence.removeConversationUnwindReceipt(id);
}

export function hasConversationUnwindReceipt(id: string): boolean {
  return backend === "sqlite" ? store().hasConversationUnwindReceipt(id) : jsonPersistence.hasConversationUnwindReceipt(id);
}

export function acknowledgeUnwindQueueCleanup(id: string, operationId: string): void {
  if (backend === "sqlite") store().acknowledgeUnwindQueueCleanup(id, operationId);
  else jsonPersistence.acknowledgeUnwindQueueCleanup(id, operationId);
}

export interface SaveConversationOptions {
  forceMessages?: boolean;
  contextAttributionOnly?: boolean;
}

export function save(conv: Conversation, options: SaveConversationOptions = {}): void {
  if (backend === "sqlite") {
    if (options.contextAttributionOnly) store().saveContextAttribution(conv);
    else store().save(conv, { forceMessages: options.forceMessages });
  } else {
    jsonPersistence.save(conv);
  }
}

/** Commit only the canonical tail beginning at an exact durable boundary. */
export function appendMessages(conv: Conversation, expectedStoredMessageCount: number): void {
  if (backend === "sqlite") {
    store().appendMessages(conv, expectedStoredMessageCount);
    return;
  }
  const durableCount = jsonPersistence.load(conv.id)?.messages.length ?? 0;
  if (durableCount !== expectedStoredMessageCount
      || conv.messages.length < expectedStoredMessageCount) {
    throw new Error(
      `Stale conversation append boundary for ${conv.id}: expected=${expectedStoredMessageCount}, durable=${durableCount}, current=${conv.messages.length}`,
    );
  }
  jsonPersistence.save(conv);
}

/**
 * Returns the conversations deleted: with a writer all of them, which may not
 * be stored yet. `stored` runs once they are.
 */
export function trashConversations(ids: string[], recordUndo: boolean, stored: () => void): string[] {
  if (written) {
    written.remove("trashConversations", [ids, recordUndo], ids, stored);
    return ids;
  }
  const moved = backend === "sqlite" ? store().trashConversations(ids, recordUndo) : jsonPersistence.trashConversations(ids, recordUndo);
  if (moved.length > 0) stored();
  return moved;
}

/** Keep where a later load of a conversation may begin (load-start.ts). Losing it costs one whole load. */
export function saveLoadStart(id: string, left: LeftLoadStart): void {
  if (written) void written.later("saveLoadStart", [id, left]).catch(error => log("warn", `persistence: load start of ${id} not kept: ${error instanceof Error ? error.message : error}`));
  else if (backend === "sqlite") store().saveLoadStart(id, left);
}

/** Only SQLite loads a part of a conversation, so only there can a message be stored and not in memory. */
export function hasOwnerChatPrompt(id: string): boolean {
  return backend === "sqlite" && store().hasOwnerChatPrompt(id);
}

export function findChatMessage(id: string, chatId: string): StoredMessage | null {
  return backend === "sqlite" ? store().findChatMessage(id, chatId) : null;
}

/** Delete a conversation for good (app conversations): no trash, no undo entry. `allStored` tells when it is stored. */
export function purgeConversation(id: string): void {
  if (written) written.remove("purgeConversations", [[id]], [id]);
  else if (backend === "sqlite") store().purgeConversations([id]);
  else jsonPersistence.purgeConversations([id]);
}

/** Resolves once every write made so far is stored or refused. */
export function allStored(): Promise<void> { return written?.writer.settled() ?? Promise.resolve(); }

/** As trashConversations, for a folder and all in it. */
export function trashFolderRecursive(entry: Extract<TrashStackEntry, { type: "folder_recursive" }>, recordUndo: boolean, stored: () => void): boolean {
  if (written) {
    written.remove("trashFolderRecursive", [entry, recordUndo], entry.conversationIds, stored);
    return true;
  }
  const moved = backend === "sqlite" ? store().trashFolderRecursive(entry, recordUndo) : jsonPersistence.trashFolderRecursive(entry, recordUndo);
  if (moved) stored();
  return moved;
}

export function restoreConversationsFromTrash(ids: string[]): Conversation[] {
  return backend === "sqlite" ? store().restoreConversationsFromTrash(ids) : jsonPersistence.restoreConversationsFromTrash(ids);
}

export function restoreConversationSummariesFromTrash(ids: string[]): PersistedConversationSummary[] {
  return backend === "sqlite" ? store().restoreConversationSummariesFromTrash(ids)
    : jsonPersistence.restoreConversationsFromTrash(ids).map(conv => summarizeConversation(conv));
}

export function load(id: string): Conversation | null {
  return backend === "sqlite" ? store().load(id) : jsonPersistence.load(id);
}

/** Not in one transaction with what else waits: that would be answered later for it. */
const storeAlone: CopyWrite = async (method, args) => {
  if (!written) throw new Error("Not copied: the daemon is stopping");
  return written.later(method, args, true);
};

/** The daemon only: what copies left that did not get to their end. */
export async function discardLeftOverCopies(ids: readonly string[]): Promise<void> {
  if (written) await discardUnfinishedCopies(ids, storeAlone);
}

/** Clone canonical state plus undo while allowing normalized stores to copy rows in-place. */
export async function cloneConversation(
  sourceId: string,
  target: ConversationCloneTarget,
): Promise<PersistedConversationSummary | null> {
  if (written) {
    const copied = await written.later<PersistedConversationSummary | null | "large">("cloneSmallConversation", [sourceId, target], true);
    return copied === "large" ? copyInSlices(written.path, sourceId, target, storeAlone) : copied;
  }
  if (backend === "sqlite") return store().cloneConversation(sourceId, target);
  const source = jsonPersistence.load(sourceId);
  if (!source) return null;
  const cloned = clonedConversationValue(source, target);
  jsonPersistence.save(cloned);
  jsonPersistence.pushTrashEntry({ type: "conversation_removed", id: cloned.id });
  return summarizeConversation(cloned);
}

export function loadForDisplayProjection(id: string): Conversation | null {
  return backend === "sqlite" ? store().load(id) : jsonPersistence.loadForDisplayProjection(id);
}

export function loadAllConversations(): Conversation[] {
  return backend === "sqlite" ? store().loadAllConversations() : jsonPersistence.loadAllConversations();
}

export function loadAll(): ConversationSummary[] {
  if (backend === "json") return jsonPersistence.loadAll();
  return store().listSummaries().map((summary) => ({ ...summary, streaming: false, restartRecoverable: false, unread: false, subagentCount: 0, backgroundTaskCount: 0, tasks: [], integrations: [] }));
}

export function loadDisplayPage(
  id: string,
  turns: number,
  beforeEntryIndex?: number,
  windowOptions?: HistoryWindowOptions,
): StoredDisplayHistoryPage | null {
  return backend === "sqlite" ? store().loadDisplayPage(id, turns, beforeEntryIndex, windowOptions) : null;
}

export function readDisplayBlocks(id: string, request: DisplayBlocksRequest): StoredDisplayBlocks | null {
  return backend === "sqlite" ? store().readDisplayBlocks(id, request) : null;
}

export function loadToolOutputs(id: string, toolCallIds?: readonly string[]): ToolOutputInfo[] | null {
  return backend === "sqlite" ? store().loadToolOutputs(id, toolCallIds) : null;
}

export function searchConversationTitles(query: string, limit = 50): PersistedConversationSummary[] {
  if (backend === "sqlite") return store().searchTitles(query, limit);
  const lowered = query.toLowerCase();
  return jsonPersistence.loadConversationIndex().summaries.filter((summary) => summary.title.toLowerCase().includes(lowered)).slice(0, limit);
}

export function checkConversationStoreIntegrity(): IntegrityReport | null {
  return backend === "sqlite" ? store().integrityCheck() : null;
}

export function backupConversationStore(destination: string): string {
  if (backend !== "sqlite") throw new Error("Online backup is available only for SQLite conversation storage");
  return store().backup(destination);
}

export function exportConversation(id: string): Record<string, unknown> | null {
  if (backend !== "sqlite") {
    const conv = jsonPersistence.load(id);
    return conv ? JSON.parse(JSON.stringify(conv)) : null;
  }
  return store().exportConversation(id);
}

export function exportConversationStore(destination: string): import("./sqlite-conversation-store").ExportManifest {
  if (backend !== "sqlite") throw new Error("Normalized full export currently requires SQLite conversation storage");
  return store().exportAll(destination);
}

export function importLegacyConversationStore(): LegacyImportReport {
  if (backend !== "sqlite") throw new Error("Legacy import requires SQLite conversation storage");
  return store().importLegacyIfNeeded();
}
