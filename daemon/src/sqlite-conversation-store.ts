import { Database, type SQLQueryBindings } from "bun:sqlite";
import { voiceHistoryEntry } from "./voice-clips";
import { ChatReadAhead } from "./chat-read-ahead";
import { applyGoalStatus, normalizeConversationGoal } from "@exocortex/shared/goals";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { conversationsDir, trashDir, isWindows } from "@exocortex/shared/paths";
import type {
  ApiContentBlock,
  Block,
  Conversation,
  ConversationBtw,
  PersistedConversationSummary,
  PersistedFolderSummary,
  StoredMessage,
  MetadataSearch,
} from "./messages";
import {
  activeContextCompactionHistoryCount,
  type ConversationLoadStart,
  CONTEXT_COMPACTION_FINISHED_KIND,
  countConversationMessages,
  isLegacyAgentMessage,
  isModelVisibleSystemNotice,
  isRealUserMessage,
  isReplayHistoryMessage,
  isToolResultMessage,
  isValidActiveContextCached,
  isValidActiveContextEnvelope,
  rememberValidatedActiveContext,
  summarizeConversation,
  summaryPolicyFields,
  taskReply, type TaskReply,
  validatedActiveContextCompactionHistoryCount,
} from "./messages";
import type { ToolOutputInfo, UnwindConversationCommand } from "./protocol";
import { buildDisplayData, toolOutputRef, type ToolSummarizerFn } from "./display";
import type { DisplayEntry } from "./display";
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
import { answerDisplayBlocks, type BlocksFrom, type DisplayBlocksAnswer, type DisplayBlocksRequest } from "./display-blocks";
import type { FirstPage, PageAnswer, PageRequest, PagesRequest } from "./page-reads";
import type { StoredDisplayHistoryPage } from "./display-page-store";
import { pageWindowLimits, selectHistoryWindow, type HistoryWindow, type HistoryWindowCandidate, type HistoryWindowOptions } from "./history-pagination";
import * as legacy from "./json-persistence";
import { log } from "./log";
import type { ConversationRepository } from "./conversation-repository";
import {
  ArrivedMessages, LoadedChats, OUR_LAST_WRITE, contextIsValidated, messageSnapshot, optionalJson, projectedEditableHistoryStart,
  type ChatBase, type ChatContextWrite, type ChatFields, type ChatWrite, type ChatWriteResult, type PreparedChatWrite,
} from "./chat-writes";
import { clonedConversationValue, type ConversationCloneTarget } from "./conversation-clone";
import { COPYING_KEY, copyMadeApart, pieces, storePiece, wholeCopy, type ChatCopy, type CopySlice } from "./conversation-copy";
import { pagedUserFingerprint, pagedUserFingerprintFromHash, pagedUserFingerprintMatches, storedMessageFingerprint as messageFingerprint } from "./message-fingerprint";
import { adoptArchiveWindow, archiveWindow, assertCanonicalMessage, freezeArchiveCheckpoint, isArchivedMessage, messageSequenceOffset, storedMessageCount } from "./conversation-window";
import { MAX_TITLE_CONTEXT_CHARS, setArchivedTitleContext, titleUserText } from "./conversation-title-context";
import type { ConversationInstructionsRead, ConversationLoadResult } from "./conversation-load-protocol";
import { canonicalArchiveContent } from "./canonical-archive-content";
import { buildParts, PART_BYTES, storedAIEntry, storedAIHead, unpackBlocks, withoutImageBytes, type DisplayPart } from "./display-parts";
import { parseUnreadCounts, type UnreadChange, type UnreadState } from "./unread-counts";
import { copyStoredImages } from "./attachments";
import { sqliteConversationStorePath } from "./live-database";
import { SHORT_LOAD_MIN_ROWS, SHORT_LOAD_ROWS, loadStartAt, matchesLoadStart, storedLoadStart, type LeftLoadStart } from "./load-start";
import { imageIdForBytes } from "@exocortex/shared/image-sniff";
import { checkpointTailHasher, updateCheckpointTailHash, integritySha, ConversationIntegrityError, type CheckpointHashAnchor, type ReplayHash } from "./checkpoint-tail-integrity";

export { sqliteConversationStorePath } from "./live-database";

/**
 * Loaded when a display is first built. The registry brings in every tool and
 * provider, 200 modules against this store's 34, and most workers that open the
 * store never build a display: starting one took ten times as long for it.
 */
const summarizeTool: ToolSummarizerFn = (...args) => (require("./tools/registry") as typeof import("./tools/registry")).summarizeTool(...args);

const SCHEMA_VERSION = 16;
const PENDING_CONVERSATION_INSTRUCTIONS_KEY = "pending_conversation_instructions";
const PENDING_MODEL_SELECTIONS_KEY = "pending_model_selections";
const UNREAD_COUNTS_KEY = "unread_counts";
/** Followed by a conversation id: where a load of it may begin (load-start.ts). */
const LOAD_START_KEY = "load_start:";
/** What is copied in one write: about 40 ms on a busy machine. */
const SMALL_COPY_ROWS = 400, SMALL_COPY_BYTES = 2_000_000;
const DISCARD_MS = 10;
/** SqliteConversationStore.deletedIds */
const DELETED_IDS = `SELECT id FROM conversations WHERE deleted_at IS NOT NULL
  AND id NOT IN (SELECT substr(key, ${COPYING_KEY.length + 1}) FROM store_metadata WHERE key GLOB '${COPYING_KEY}*')`;
const INTEGRITY_TABLES = ["message_integrity", "checkpoint_integrity", "display_integrity"];
const RUNTIME_REVISION_TRIGGERS: Record<string, string> = {};
for (const [table, id] of [
  ["conversations", "id"], ["messages", "conversation_id"], ["message_blobs", "conversation_id"],
  ["message_blob_aliases", "conversation_id"], ["active_contexts", "conversation_id"], ["unwind_receipts", "conversation_id"],
  ...INTEGRITY_TABLES.map(table => [table, "conversation_id"]),
]) for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
  const name = `runtime_revision_${table}_${operation.toLowerCase()}`;
  const refs = operation === "INSERT" ? ["NEW"] : operation === "DELETE" ? ["OLD"] : ["OLD", "NEW"];
  // Queue-cleanup acknowledgements do not change the receipt transferred into
  // a loaded window. Do not invalidate a freshly unwound snapshot on its own ack.
  const when = table === "unwind_receipts" && operation === "UPDATE"
    ? ` WHEN OLD.conversation_id IS NOT NEW.conversation_id OR OLD.operation_id IS NOT NEW.operation_id
      OR OLD.user_message_index IS NOT NEW.user_message_index OR OLD.history_total_entries IS NOT NEW.history_total_entries`
    : "";
  RUNTIME_REVISION_TRIGGERS[name] = `CREATE TRIGGER ${name} AFTER ${operation} ON ${table}${when} BEGIN
    ${refs.map(ref => `INSERT INTO conversation_runtime_revisions(id, revision) VALUES (${ref}.${id}, 1)
      ON CONFLICT(id) DO UPDATE SET revision=revision+1;`).join("\n")}
  END`;
}
RUNTIME_REVISION_TRIGGERS.runtime_revision_blob_dependents = `CREATE TRIGGER runtime_revision_blob_dependents
  AFTER UPDATE ON message_blobs BEGIN
    INSERT INTO conversation_runtime_revisions(id, revision)
    SELECT DISTINCT conversation_id, 1 FROM message_blob_aliases
    WHERE owner_conversation_id=OLD.conversation_id AND owner_message_sequence=OLD.message_sequence
      AND owner_kind=OLD.kind AND owner_ordinal=OLD.ordinal
    ON CONFLICT(id) DO UPDATE SET revision=revision+1;
  END`;
const RECENT_HISTORY_IMAGE_PAYLOAD_ENTRIES = 8;
type RuntimeWindowRead = {
  result: ConversationLoadResult;
  baseHash: ReplayHash;
  /** The hash state after the last message, for hashing only what is added later. */
  tailHash: ReplayHash;
  prefixHashes: Array<[number, string]>;
};

export interface SqliteConversationStoreOptions {
  path?: string;
  autoImportLegacy?: boolean;
  readonly?: boolean;
  /** A store of its own for rows that go elsewhere; `path` is not used. */
  inMemory?: boolean;
  /** Have the system read a chat's rows ahead of a load, or a page's (chat-read-ahead.ts). */
  readAhead?: boolean | Int32Array;
  /** The writer only asks ahead for the archive scanned to seal a checkpoint. */
  checkpointReadAhead?: Int32Array;
  /** All slots on this reader's worker are in use. */
  laneFull?: () => boolean;
  /** The loader sends runtime reads to another thread for adoption. */
  transferRuntimeReads?: boolean;
  /** Test-only schema checkpoint builder. Production always migrates to the latest version. */
  targetSchemaVersion?: number;
  /** Test-only crash/fault boundary hook; throwing rolls back the active transaction. */
  faultInjection?: (point: string) => void;
}

export interface IntegrityReport {
  ok: boolean;
  quickCheck: string[];
  foreignKeyErrors: Array<Record<string, unknown>>;
}

export interface LegacyImportReport {
  status: "not-needed" | "complete" | "incomplete";
  discovered: number;
  imported: number;
  reused: number;
  skipped: Array<{ id: string; error: string }>;
  startedAt: number;
  completedAt: number;
}

export interface ExportManifest {
  version: 1;
  exportedAt: number;
  conversations: Array<{ id: string; sha256: string; bytes: number; deleted?: boolean }>;
  files: Record<string, string>;
}

export interface StoreDiagnostics {
  databasePath: string;
  schemaVersion: number;
  databaseBytes: number;
  walBytes: number;
  pageSize: number;
  pageCount: number;
  freePages: number;
  liveConversations: number;
  deletedConversations: number;
  messages: number;
  canonicalContentBytes: number;
  messageBlobs: number;
  messageBlobBytes: number;
  displayEntries: number;
  toolOutputReferences: number;
  queuedMessages: number;
  undoEntries: number;
  redoEntries: number;
  importStatus: string | null;
}

interface ConversationRow {
  id: string;
  provider: Conversation["provider"];
  model: string;
  effort: Conversation["effort"];
  fast_mode: number;
  ultrafast_mode: number;
  created_at: number;
  updated_at: number;
  last_context_tokens: number | null;
  marked: number;
  pinned: number;
  muted: number;
  sort_order: number;
  folder_id: string | null;
  title: string;
  goal_json: string | null;
  subagent_max_depth: number | null;
  subagent_policy_json: string | null;
  tool_policy_json: string | null;
  storage_generation: number;
  message_count: number;
  stored_message_count: number;
  display_entry_count: number;
  content_bytes: number;
  deleted_at: number | null;
}

/** Bytes available for an optional recent read when the full tail cannot be warmed. */
interface RecentPrefetchBudget { remaining: number }

interface MessageRow {
  sequence: number;
  role: StoredMessage["role"];
  content_json: string;
  metadata_json: string | null;
  provider_data_json: string | null;
  context_tokens_json: string | null;
  context_checkpoint_json: string | null;
  has_provider_data: number;
  has_context_tokens: number;
  has_context_checkpoint: number;
  content_hash?: string;
  message_hash?: string;
  is_real_user?: number;
  is_replay_history?: number;
  envelope_hash?: string | null;
}

interface MessageBlobRow {
  message_sequence: number;
  ordinal: number;
  kind: "tool_result" | "image";
  payload_json: string;
  content_hash?: string;
}

interface BlobPayload { blockIndex: number; value: unknown }

interface ProjectionRow {
  pinned: number;
  entry_index: number;
  user_index: number | null;
  type: string;
  payload_json: string;
  payload_hash: string | null;
}

/** Of the entries stored whole before schema v16, those with a larger row are split. */
const SPLIT_ROW_BYTES = 48 * 1024;

/** What a whole display says before its entries (readWholeDisplay). */
export type WholeDisplayHead = Omit<StoredDisplayHistoryPage, "entries"> & { readRevision: string | null };

type ToolOutputRow = { tool_call_id: string; message_sequence: number; ordinal: number };
type ToolOutputGroup = { sequence?: number; parts: ApiContentBlock[] };

/** What splitStoredEntry makes of an entry stored whole. */
export interface SplitEntry {
  /** The row it was made from. */
  payloadHash: string;
  payload: string;
  parts: DisplayPart[];
}

const DISPLAY_ROWS = `
  SELECT d.*, i.payload_hash
  FROM display_entries d LEFT JOIN display_integrity i
  ON i.conversation_id=d.conversation_id AND i.pinned=d.pinned AND i.entry_index=d.entry_index`;

/** `revision`: runtimeCacheToken. */
export interface StoredDisplayBlocks extends DisplayBlocksAnswer { revision: string | null; storedMessageCount: number }

interface DisplayReadOptions {
  /** Read hidden blocks elided (HistoryWindowCandidate.wholeBlock reads one whole). */
  folded?: boolean;
  /**
   * Read only blocks a window of this many bytes ending at `endBlock` can
   * hold. The blocks before them are holes in the entry's array.
   */
  tail?: { bytes: number; endBlock: number };
}

/** Estimate the next batch from the part just read. Skip small ranges
 * and reassess after at most 32 parts, in either reading direction. */
function displayBatchSize(remainingBytes: number, partBytes: number, partsLeft: number): number {
  const count = Math.min(32, Math.ceil(remainingBytes / partBytes), Math.ceil(partsLeft));
  return count >= 4 ? count : 0;
}

interface CheckpointReceipt {
  payload_json: string;
  sequence_floor: number;
  history_floor: number;
  payload_hash: string;
  receipt_hash: string;
  title_context_json: string;
  archived_bytes: number;
  prefix_summary_json?: string | null;
}

/** What a connection's last write to a conversation left behind. */
interface WrittenChat {
  generation: number;
  /** Its runtimeCacheToken; absent when the writer did not track one. */
  revision?: string;
  /** False: someone else had changed the conversation since our write before. */
  ours: boolean;
  /** Earlier revisions of the same content (transactKeepingClonesCurrent). */
  same?: Set<string>;
}

function parseOptional<T>(value: string | null): T | null {
  return value == null ? null : JSON.parse(value) as T;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function assertSafeId(id: string): void {
  if (!id || id === "." || id.length > 240 || /[\/\\]|\.\.|\0/.test(id)) {
    throw new Error(`Invalid conversation ID: ${id}`);
  }
}

/** Verified reads supply their freshly decoded stub and payloads in row order.
 * Fill the stub only after all the block mappings have passed validation. */
function storedMessageFromRow(
  row: MessageRow, blobs: MessageBlobRow[] = [], content = JSON.parse(row.content_json), decoded?: BlobPayload[],
): StoredMessage {
  if (Array.isArray(content)) {
    for (let index = 0; index < blobs.length; index++) {
      const blob = blobs[index];
      const payload: BlobPayload = decoded?.[index] ?? JSON.parse(blob.payload_json);
      const block = content[payload.blockIndex];
      if (!block || typeof block !== "object") continue;
      if (blob.kind === "tool_result" && block.type === "tool_result") block.content = payload.value;
      if (blob.kind === "image" && block.type === "image" && block.source) block.source.data = payload.value;
    }
  }
  const message: StoredMessage = {
    role: row.role,
    content,
    metadata: parseOptional(row.metadata_json),
  };
  const providerData = parseOptional<NonNullable<StoredMessage["providerData"]>>(row.provider_data_json);
  if (row.has_provider_data === 1) (message as unknown as Record<string, unknown>).providerData = providerData;
  if (row.has_context_tokens === 1) message.contextTokens = parseOptional(row.context_tokens_json);
  const checkpoint = parseOptional<NonNullable<StoredMessage["contextCheckpoint"]>>(row.context_checkpoint_json);
  if (row.has_context_checkpoint === 1) (message as unknown as Record<string, unknown>).contextCheckpoint = checkpoint;
  return message;
}

function conversationOf(row: ConversationRow, messages: StoredMessage[], active?: Conversation["activeContext"]): Conversation {
  return {
    id: row.id, provider: row.provider, model: row.model, effort: row.effort,
    fastMode: row.ultrafast_mode === 1 ? "ultrafast" : row.fast_mode === 1,
    messages, ...(active ? { activeContext: active } : {}),
    createdAt: row.created_at, updatedAt: row.updated_at, lastContextTokens: row.last_context_tokens,
    marked: row.marked === 1, pinned: row.pinned === 1, muted: row.muted === 1,
    sortOrder: row.sort_order, folderId: row.folder_id, title: row.title,
    goal: normalizeConversationGoal(parseOptional(row.goal_json)),
    subagentMaxDepth: row.subagent_max_depth,
    subagentPolicy: parseOptional(row.subagent_policy_json),
    toolPolicy: parseOptional(row.tool_policy_json),
  };
}

function parseLeftLoadStart(json: string | null): LeftLoadStart | null {
  try {
    const left = JSON.parse(json ?? "null") as Partial<LeftLoadStart> | null;
    return left && typeof left.prompt === "string" && Number.isSafeInteger(left.start?.sequence) ? left as LeftLoadStart : null;
  } catch { return null; }
}

/** Prefix-only projection plus exact canonical hashing bytes, never large bodies. */
function archiveRow(row: MessageRow, blobs: MessageBlobRow[], keepTitle: boolean, anchored = false, normalize = false) {
  const raw = normalize ? null : canonicalArchiveContent(row.content_json, row.content_hash, blobs, anchored);
  if (!raw) {
    // Preserve the existing canonical semantics on legacy/noncanonical input.
    const message = storedMessageFromRow(row, blobs);
    return { message, parts: [JSON.stringify(message.content)], providerJson: JSON.stringify(message.providerData ?? null) };
  }
  const metadata = parseOptional<StoredMessage["metadata"]>(row.metadata_json);
  const hasResult = blobs.some(blob => blob.kind === "tool_result")
    || (row.role === "user" && row.content_json.startsWith("[")
      && (raw.stub ?? JSON.parse(row.content_json)).some((block: { type: string }) => block.type === "tool_result"));
  const message: StoredMessage = {
    role: row.role, metadata,
    content: row.role === "system_instructions" || (keepTitle && row.role === "user" && !hasResult && metadata?.system !== true)
      ? (raw.stub ?? JSON.parse(row.content_json))
      : hasResult ? [{ type: "tool_result", tool_use_id: "", content: "" }] : "",
  };
  if (row.has_context_checkpoint) (message as unknown as Record<string, unknown>).contextCheckpoint = parseOptional(row.context_checkpoint_json);
  // Provider metadata is normally small. Normalize it exactly as before rather
  // than assuming arbitrary DB JSON uses the writer's canonical formatting.
  const providerJson = anchored ? (row.has_provider_data ? row.provider_data_json ?? "null" : "null")
    : JSON.stringify(row.has_provider_data ? parseOptional(row.provider_data_json) : null);
  return { message, parts: raw.parts, providerJson };
}

function updateCanonicalArchiveHash(hash: ReturnType<typeof createHash>, row: MessageRow, parts: string[], providerJson: string) {
  // One native hash call per row, rather than hundreds of thousands of tiny
  // UTF-8 conversions. Joining raw slices never decodes/re-escapes blob values.
  hash.update(`{"role":${JSON.stringify(row.role)},"content":${parts.join("")},"providerData":${providerJson}}\n`);
}

function normalizeFolder(folder: PersistedFolderSummary): PersistedFolderSummary {
  return {
    id: folder.id,
    name: folder.name || "Folder",
    parentId: folder.parentId ?? null,
    createdAt: folder.createdAt,
    updatedAt: folder.updatedAt,
    pinned: folder.pinned === true,
    muted: folder.muted === true,
    sortOrder: folder.sortOrder,
  };
}

function compactOldImages(entry: any, index: number, total: number): any {
  if (entry?.type !== "user" || !entry.images?.length || index >= total - RECENT_HISTORY_IMAGE_PAYLOAD_ENTRIES) {
    return entry;
  }
  return {
    ...entry,
    images: entry.images.map((image: any) => ({ ...image, base64: "" })),
  };
}

// A posted queue rewrite can be refused before the writer runs its
// acknowledgement. Keep each receipt until its exact rows are gone.
const REMAINING_UNWOUND_QUEUE_IDS = `
  SELECT q.id FROM json_each(unwind_receipts.superseded_queue_ids_json) old
  JOIN queued_messages q ON q.id=old.value
`;
const CLEAR_UNWIND_QUEUE_IDS = `
  UPDATE unwind_receipts SET superseded_queue_ids_json='[]'
  WHERE superseded_queue_ids_json <> '[]' AND NOT EXISTS (${REMAINING_UNWOUND_QUEUE_IDS})
`;

function sqlPlaceholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(",");
}

/**
 * True when opening `path` for writing would neither migrate the schema nor run
 * the legacy import, so startup can skip the schema worker.
 * Any doubt, including a missing file, answers false.
 */
export function sqliteConversationStoreIsCurrent(path: string, importLegacy: boolean): boolean {
  if (!existsSync(path)) return false;
  let db: Database | null = null;
  try {
    db = new Database(path, { readonly: true });
    const version = db.query<{ version: number | null }, []>("SELECT MAX(version) AS version FROM schema_migrations").get()?.version;
    if (version !== SCHEMA_VERSION) return false;
    return !importLegacy || db.query<{ value: string }, [string]>(
      "SELECT value FROM store_metadata WHERE key=?",
    ).get("legacy_import_complete")?.value === "1";
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch { /* best effort */ }
  }
}

/** What the sidebar sets of a conversation without the rest of it. */
export type ChatColumns = Partial<Record<"title" | "marked" | "muted" | "folder_id" | "pinned" | "sort_order", string | number | boolean | null>>;

export class SqliteConversationStore implements ConversationRepository {
  readonly path: string;
  readonly db: Database;
  protected readonly loaded = new LoadedChats();
  // Memory only. Prototype methods are wrapped as database reads by the writer.
  readonly releaseLoadedConversation = (conv: Conversation): void => this.loaded.release(conv);
  /** Per conversation, what this connection's last write left (staleReason). */
  private readonly written = new Map<string, WrittenChat>();
  /** While writes share a transaction: what `written` said before it. */
  private writtenBefore: Map<string, WrittenChat | undefined> | null = null;
  private closed = false;
  private readonly readOnly: boolean;
  private readonly transferRuntimeReads: boolean;
  private readonly faultInjection?: (point: string) => void;
  private verifiedRuntimeSchema: number | null = null;
  private readonly openFileIdentity: string;

  private readonly ahead?: ChatReadAhead;
  private readonly checkpointAhead?: ChatReadAhead;

  constructor(options: SqliteConversationStoreOptions = {}) {
    this.path = options.inMemory ? ":memory:" : resolve(options.path ?? sqliteConversationStorePath());
    this.readOnly = options.readonly ?? false;
    this.transferRuntimeReads = options.transferRuntimeReads ?? false;
    this.faultInjection = options.faultInjection;
    if (!this.readOnly && !options.inMemory) mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    this.db = new Database(this.path, { create: !options.readonly, readonly: options.readonly ?? false });
    try {
      const identity = options.inMemory ? { dev: 0, ino: 0 } : statSync(this.path);
      this.openFileIdentity = `${identity.dev}:${identity.ino}`;
      if (!this.readOnly && !options.inMemory) {
        try { chmodSync(this.path, 0o600); } catch { /* best effort, especially on Windows */ }
      }
      this.configure();
      if (options.readAhead) this.ahead = new ChatReadAhead(
        this.db, this.path, options.readAhead === true ? undefined : options.readAhead, options.laneFull,
      );
      if (options.checkpointReadAhead) this.checkpointAhead = new ChatReadAhead(this.db, this.path, options.checkpointReadAhead);
      if (!this.readOnly) this.migrate(options.targetSchemaVersion ?? SCHEMA_VERSION);
      else if (this.db.query<{ version: number }, []>("SELECT MAX(version) AS version FROM schema_migrations").get()?.version !== SCHEMA_VERSION) {
        throw new Error("Archive loader requires the current SQLite schema");
      }
      if (options.autoImportLegacy) this.importLegacyIfNeeded();
    } catch (err) {
      // A constructor that throws must not leave the database locked. This is
      // observable immediately on Windows and matters to restore/repair flows.
      try { this.db.close(); } catch { /* preserve the initialization error */ }
      this.closed = true;
      if (isWindows) Bun.gc(true);
      throw err;
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("SQLite conversation store is closed");
  }

  /** Cached Bun cursors survive early exits. Own every streamed statement. */
  private *iterateRows<Row, Params extends SQLQueryBindings[] = []>(
    sql: string, ...bindings: Params
  ): Generator<Row> {
    const statement = this.db.prepare<Row, SQLQueryBindings[]>(sql);
    try {
      yield* statement.iterate(...bindings);
    } finally {
      // Covers exhaustion, break, validation exceptions and transaction aborts.
      statement.finalize();
    }
  }

  private configure(): void {
    this.db.exec("PRAGMA foreign_keys=ON");
    this.db.exec("PRAGMA busy_timeout=5000");
    if (!this.readOnly) {
      this.db.exec("PRAGMA journal_mode=WAL");
      this.db.exec("PRAGMA synchronous=NORMAL");
      // Cut the log when it starts over. Its old pages have mostly left the page
      // cache, and writing part of one reads it back from a busy disk first.
      this.db.exec("PRAGMA journal_size_limit=0");
      this.setBackgroundCheckpoints(false);
    }
    const foreignKeys = this.db.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get()?.foreign_keys;
    if (foreignKeys !== 1) throw new Error("SQLite foreign key enforcement could not be enabled");
  }

  private migrate(targetVersion: number): void {
    if (!Number.isSafeInteger(targetVersion) || targetVersion < 1 || targetVersion > SCHEMA_VERSION) {
      throw new Error(`Invalid target conversation schema version: ${targetVersion}`);
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      ) STRICT;
    `);
    const current = this.db.query<{ version: number }, []>("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations").get()!.version;
    if (current > SCHEMA_VERSION) {
      throw new Error(`Unsupported future conversation database schema ${current}; this binary supports ${SCHEMA_VERSION}`);
    }
    if (current < 1) {
      this.db.transaction(() => {
        this.db.exec(`
          CREATE TABLE store_metadata (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            updated_at INTEGER NOT NULL
          ) STRICT;

          CREATE TABLE folders (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            parent_id TEXT REFERENCES folders(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            pinned INTEGER NOT NULL CHECK (pinned IN (0,1)),
            sort_order REAL NOT NULL
          ) STRICT;

          CREATE TABLE folder_instructions (
            folder_id TEXT PRIMARY KEY REFERENCES folders(id) ON DELETE CASCADE,
            text TEXT NOT NULL
          ) STRICT;

          CREATE TABLE conversations (
            id TEXT PRIMARY KEY,
            provider TEXT NOT NULL,
            model TEXT NOT NULL,
            effort TEXT NOT NULL,
            fast_mode INTEGER NOT NULL CHECK (fast_mode IN (0,1)),
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            last_context_tokens INTEGER,
            marked INTEGER NOT NULL CHECK (marked IN (0,1)),
            pinned INTEGER NOT NULL CHECK (pinned IN (0,1)),
            sort_order REAL NOT NULL,
            -- Folder IDs are deliberately not foreign-keyed: soft-deleted
            -- conversations retain membership while their folder tree is in the
            -- undo stack and temporarily absent from the live folders table.
            folder_id TEXT,
            title TEXT NOT NULL,
            goal_json TEXT,
            subagent_max_depth INTEGER,
            subagent_policy_json TEXT,
            storage_generation INTEGER NOT NULL CHECK (storage_generation > 0),
            message_count INTEGER NOT NULL DEFAULT 0,
            stored_message_count INTEGER NOT NULL DEFAULT 0,
            display_entry_count INTEGER NOT NULL DEFAULT 0,
            deleted_at INTEGER
          ) STRICT;

          CREATE TABLE active_contexts (
            conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
            kind TEXT NOT NULL,
            provider TEXT NOT NULL,
            model TEXT NOT NULL,
            transcript_history_count INTEGER NOT NULL,
            transcript_prefix_hash TEXT NOT NULL,
            compaction_history_count INTEGER,
            compaction_prefix_hash TEXT,
            window_id TEXT NOT NULL,
            window_number INTEGER NOT NULL,
            compacted_at INTEGER NOT NULL,
            payload_json TEXT NOT NULL
          ) STRICT;

          CREATE TABLE messages (
            conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
            sequence INTEGER NOT NULL CHECK (sequence >= 0),
            role TEXT NOT NULL,
            content_json TEXT NOT NULL,
            metadata_json TEXT,
            provider_data_json TEXT,
            context_tokens_json TEXT,
            context_checkpoint_json TEXT,
            is_real_user INTEGER NOT NULL CHECK (is_real_user IN (0,1)),
            is_replay_history INTEGER NOT NULL CHECK (is_replay_history IN (0,1)),
            content_bytes INTEGER NOT NULL,
            content_hash TEXT NOT NULL,
            message_hash TEXT NOT NULL,
            PRIMARY KEY (conversation_id, sequence)
          ) WITHOUT ROWID, STRICT;

          CREATE TABLE tool_outputs (
            conversation_id TEXT NOT NULL,
            message_sequence INTEGER NOT NULL,
            ordinal INTEGER NOT NULL,
            tool_call_id TEXT NOT NULL,
            output TEXT NOT NULL,
            is_error INTEGER NOT NULL CHECK (is_error IN (0,1)),
            PRIMARY KEY (conversation_id, message_sequence, ordinal),
            FOREIGN KEY (conversation_id, message_sequence)
              REFERENCES messages(conversation_id, sequence) ON DELETE CASCADE
          ) WITHOUT ROWID, STRICT;

          CREATE TABLE display_entries (
            conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
            pinned INTEGER NOT NULL CHECK (pinned IN (0,1)),
            entry_index INTEGER NOT NULL CHECK (entry_index >= 0),
            user_index INTEGER,
            type TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            PRIMARY KEY (conversation_id, pinned, entry_index)
          ) WITHOUT ROWID, STRICT;

          CREATE TABLE unread_conversations (
            conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
            marked_at INTEGER NOT NULL
          ) STRICT;

          CREATE TABLE queued_messages (
            id TEXT PRIMARY KEY,
            conversation_id TEXT NOT NULL,
            position INTEGER NOT NULL,
            timing TEXT NOT NULL,
            source TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            payload_json TEXT NOT NULL
          ) STRICT;

          CREATE TABLE sidebar_history (
            stack TEXT NOT NULL CHECK (stack IN ('undo','redo')),
            position INTEGER NOT NULL,
            entry_json TEXT NOT NULL,
            PRIMARY KEY (stack, position)
          ) WITHOUT ROWID, STRICT;

          CREATE TABLE unwind_receipts (
            conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
            operation_id TEXT NOT NULL,
            user_message_index INTEGER NOT NULL,
            history_total_entries INTEGER NOT NULL,
            superseded_queue_ids_json TEXT NOT NULL
          ) STRICT;

          CREATE TABLE btw_sessions (
            -- BTW can be restored before conversation summaries finish loading.
            conversation_id TEXT PRIMARY KEY,
            payload_json TEXT NOT NULL
          ) STRICT;

          CREATE TABLE btw_receipts (
            conversation_id TEXT NOT NULL,
            session_id TEXT NOT NULL,
            PRIMARY KEY (conversation_id, session_id)
          ) WITHOUT ROWID, STRICT;

          CREATE TABLE import_sources (
            conversation_id TEXT PRIMARY KEY,
            source_size INTEGER NOT NULL,
            source_mtime_ms REAL NOT NULL,
            source_generation INTEGER NOT NULL,
            source_sha256 TEXT NOT NULL,
            imported_at INTEGER NOT NULL
          ) STRICT;

          CREATE INDEX conversations_live_sidebar_idx
            ON conversations(deleted_at, folder_id, pinned DESC, sort_order, id);
          CREATE INDEX conversations_live_updated_idx
            ON conversations(deleted_at, updated_at DESC, id);
          CREATE INDEX conversations_goal_idx
            ON conversations(deleted_at, goal_json) WHERE goal_json IS NOT NULL;
          CREATE INDEX messages_page_idx
            ON messages(conversation_id, is_real_user, sequence);
          CREATE INDEX display_user_page_idx
            ON display_entries(conversation_id, pinned, user_index, entry_index);
          CREATE INDEX queue_position_idx ON queued_messages(position, id);
          CREATE INDEX queue_target_idx ON queued_messages(conversation_id, position);
          CREATE INDEX history_stack_idx ON sidebar_history(stack, position DESC);
        `);
        this.db.query("INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)").run(1, "normalized conversation store", Date.now());
      })();
    }
    if (current < 2 && targetVersion >= 2) {
      this.db.transaction(() => {
        this.db.exec(`
          ALTER TABLE messages ADD COLUMN has_provider_data INTEGER NOT NULL DEFAULT 0 CHECK (has_provider_data IN (0,1));
          ALTER TABLE messages ADD COLUMN has_context_tokens INTEGER NOT NULL DEFAULT 0 CHECK (has_context_tokens IN (0,1));
          ALTER TABLE messages ADD COLUMN has_context_checkpoint INTEGER NOT NULL DEFAULT 0 CHECK (has_context_checkpoint IN (0,1));
          UPDATE messages SET has_provider_data=1 WHERE provider_data_json IS NOT NULL;
          UPDATE messages SET has_context_tokens=1 WHERE context_tokens_json IS NOT NULL;
          UPDATE messages SET has_context_checkpoint=1 WHERE context_checkpoint_json IS NOT NULL;
        `);
        this.db.query("INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)").run(2, "preserve optional message field presence", Date.now());
      })();
    }
    if (current < 3 && targetVersion >= 3) {
      this.db.transaction(() => {
        this.db.exec(`
          ALTER TABLE conversations ADD COLUMN content_bytes INTEGER NOT NULL DEFAULT 0;
          UPDATE conversations SET content_bytes=(
            SELECT COALESCE(SUM(content_bytes), 0) FROM messages
            WHERE messages.conversation_id=conversations.id
          );
        `);
        this.db.query("INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)").run(3, "constant-time conversation byte totals", Date.now());
      })();
    }
    if (current < 4 && targetVersion >= 4) {
      this.db.transaction(() => {
        this.db.exec(`
          CREATE VIRTUAL TABLE conversation_title_fts USING fts5(
            conversation_id UNINDEXED,
            title,
            tokenize='unicode61'
          );
          INSERT INTO conversation_title_fts(conversation_id, title)
            SELECT id, title FROM conversations;
          CREATE TRIGGER conversation_title_fts_insert AFTER INSERT ON conversations BEGIN
            INSERT INTO conversation_title_fts(conversation_id, title) VALUES (new.id, new.title);
          END;
          CREATE TRIGGER conversation_title_fts_update AFTER UPDATE OF title ON conversations BEGIN
            DELETE FROM conversation_title_fts WHERE conversation_id=old.id;
            INSERT INTO conversation_title_fts(conversation_id, title) VALUES (new.id, new.title);
          END;
          CREATE TRIGGER conversation_title_fts_delete AFTER DELETE ON conversations BEGIN
            DELETE FROM conversation_title_fts WHERE conversation_id=old.id;
          END;
        `);
        this.db.query("INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)").run(4, "indexed title search", Date.now());
      })();
    }
    if (current < 5 && targetVersion >= 5) {
      this.db.transaction(() => {
        // Canonical content already owns tool-result bytes. Keep only the direct
        // lookup identity here so large outputs are not duplicated in storage.
        this.db.query("UPDATE tool_outputs SET output='' WHERE output<>''").run();
        this.db.query("INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)").run(5, "deduplicate tool output payloads", Date.now());
      })();
    }
    if (current < 6 && targetVersion >= 6) {
      this.db.transaction(() => {
        this.db.exec(`
          CREATE TABLE message_blobs (
            conversation_id TEXT NOT NULL,
            message_sequence INTEGER NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('tool_result','image')),
            ordinal INTEGER NOT NULL,
            payload_json TEXT NOT NULL,
            payload_bytes INTEGER NOT NULL,
            content_hash TEXT NOT NULL,
            PRIMARY KEY (conversation_id, message_sequence, kind, ordinal),
            FOREIGN KEY (conversation_id, message_sequence)
              REFERENCES messages(conversation_id, sequence) ON DELETE CASCADE
          ) WITHOUT ROWID, STRICT;
          CREATE INDEX message_blobs_lookup_idx
            ON message_blobs(conversation_id, kind, message_sequence, ordinal);
        `);
        this.db.query("INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)").run(6, "separate large message payloads", Date.now());
      })();
    }
    if (current < 7 && targetVersion >= 7) {
      this.db.transaction(() => {
        this.db.exec("ALTER TABLE conversations ADD COLUMN tool_policy_json TEXT;");
        this.db.query("INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)").run(7, "per-conversation tool policy", Date.now());
      })();
    }
    if (current < 8 && targetVersion >= 8) {
      this.db.transaction(() => {
        this.db.exec(`
          ALTER TABLE conversations ADD COLUMN muted INTEGER NOT NULL DEFAULT 0 CHECK (muted IN (0,1));
          ALTER TABLE folders ADD COLUMN muted INTEGER NOT NULL DEFAULT 0 CHECK (muted IN (0,1));
        `);
        this.db.query("INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)").run(8, "conversation and folder muting", Date.now());
      })();
    }
    if (current < 9 && targetVersion >= 9) {
      this.db.transaction(() => {
        this.db.exec(`
          -- Clone aliases keep large immutable payloads copy-on-write. Existing
          -- payload rows remain owners, so this migration performs no data copy.
          CREATE TABLE message_blob_aliases (
            conversation_id TEXT NOT NULL,
            message_sequence INTEGER NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('tool_result','image')),
            ordinal INTEGER NOT NULL,
            owner_conversation_id TEXT NOT NULL,
            owner_message_sequence INTEGER NOT NULL,
            owner_kind TEXT NOT NULL CHECK (owner_kind IN ('tool_result','image')),
            owner_ordinal INTEGER NOT NULL,
            payload_bytes INTEGER NOT NULL,
            content_hash TEXT NOT NULL,
            PRIMARY KEY (conversation_id, message_sequence, kind, ordinal),
            FOREIGN KEY (conversation_id, message_sequence)
              REFERENCES messages(conversation_id, sequence) ON DELETE CASCADE
          ) WITHOUT ROWID, STRICT;
          CREATE INDEX message_blob_aliases_lookup_idx
            ON message_blob_aliases(conversation_id, kind, message_sequence, ordinal);
          CREATE INDEX message_blob_aliases_owner_idx
            ON message_blob_aliases(
              owner_conversation_id, owner_message_sequence, owner_kind, owner_ordinal
            );

          -- Transaction-local scratch state for the rehome trigger below. The
          -- trigger removes every row it inserts, and rollback covers both.
          CREATE TABLE message_blob_rehomes (
            owner_conversation_id TEXT NOT NULL,
            owner_message_sequence INTEGER NOT NULL,
            owner_kind TEXT NOT NULL,
            owner_ordinal INTEGER NOT NULL,
            replacement_conversation_id TEXT NOT NULL,
            replacement_message_sequence INTEGER NOT NULL,
            replacement_kind TEXT NOT NULL,
            replacement_ordinal INTEGER NOT NULL,
            PRIMARY KEY (
              owner_conversation_id, owner_message_sequence, owner_kind, owner_ordinal
            )
          ) WITHOUT ROWID, STRICT;

          CREATE VIEW resolved_message_blobs AS
            SELECT conversation_id, message_sequence, kind, ordinal,
                   payload_json, payload_bytes, content_hash
            FROM message_blobs
            UNION ALL
            SELECT a.conversation_id, a.message_sequence, a.kind, a.ordinal,
                   owner.payload_json, a.payload_bytes, a.content_hash
            FROM message_blob_aliases a
            JOIN message_blobs owner
              ON owner.conversation_id=a.owner_conversation_id
             AND owner.message_sequence=a.owner_message_sequence
             AND owner.kind=a.owner_kind
             AND owner.ordinal=a.owner_ordinal;

          -- If an owner is later rewritten or hard-deleted, transfer its bytes
          -- once to one dependent row and redirect the remaining aliases there.
          CREATE TRIGGER message_blob_owner_rehome_before_delete
          BEFORE DELETE ON message_blobs
          WHEN EXISTS (
            SELECT 1 FROM message_blob_aliases
            WHERE owner_conversation_id=old.conversation_id
              AND owner_message_sequence=old.message_sequence
              AND owner_kind=old.kind
              AND owner_ordinal=old.ordinal
          )
          BEGIN
            INSERT INTO message_blob_rehomes
            SELECT old.conversation_id, old.message_sequence, old.kind, old.ordinal,
                   conversation_id, message_sequence, kind, ordinal
            FROM message_blob_aliases
            WHERE owner_conversation_id=old.conversation_id
              AND owner_message_sequence=old.message_sequence
              AND owner_kind=old.kind
              AND owner_ordinal=old.ordinal
            ORDER BY conversation_id, message_sequence, kind, ordinal
            LIMIT 1;

            INSERT INTO message_blobs(
              conversation_id, message_sequence, kind, ordinal,
              payload_json, payload_bytes, content_hash
            )
            SELECT replacement_conversation_id, replacement_message_sequence,
                   replacement_kind, replacement_ordinal,
                   old.payload_json, old.payload_bytes, old.content_hash
            FROM message_blob_rehomes
            WHERE owner_conversation_id=old.conversation_id
              AND owner_message_sequence=old.message_sequence
              AND owner_kind=old.kind
              AND owner_ordinal=old.ordinal;

            UPDATE message_blob_aliases
            SET owner_conversation_id=(
                  SELECT replacement_conversation_id FROM message_blob_rehomes
                  WHERE owner_conversation_id=old.conversation_id
                    AND owner_message_sequence=old.message_sequence
                    AND owner_kind=old.kind AND owner_ordinal=old.ordinal
                ),
                owner_message_sequence=(
                  SELECT replacement_message_sequence FROM message_blob_rehomes
                  WHERE owner_conversation_id=old.conversation_id
                    AND owner_message_sequence=old.message_sequence
                    AND owner_kind=old.kind AND owner_ordinal=old.ordinal
                ),
                owner_kind=(
                  SELECT replacement_kind FROM message_blob_rehomes
                  WHERE owner_conversation_id=old.conversation_id
                    AND owner_message_sequence=old.message_sequence
                    AND owner_kind=old.kind AND owner_ordinal=old.ordinal
                ),
                owner_ordinal=(
                  SELECT replacement_ordinal FROM message_blob_rehomes
                  WHERE owner_conversation_id=old.conversation_id
                    AND owner_message_sequence=old.message_sequence
                    AND owner_kind=old.kind AND owner_ordinal=old.ordinal
                )
            WHERE owner_conversation_id=old.conversation_id
              AND owner_message_sequence=old.message_sequence
              AND owner_kind=old.kind
              AND owner_ordinal=old.ordinal;

            DELETE FROM message_blob_aliases
            WHERE (conversation_id, message_sequence, kind, ordinal)=(
              SELECT replacement_conversation_id, replacement_message_sequence,
                     replacement_kind, replacement_ordinal
              FROM message_blob_rehomes
              WHERE owner_conversation_id=old.conversation_id
                AND owner_message_sequence=old.message_sequence
                AND owner_kind=old.kind AND owner_ordinal=old.ordinal
            );

            DELETE FROM message_blob_rehomes
            WHERE owner_conversation_id=old.conversation_id
              AND owner_message_sequence=old.message_sequence
              AND owner_kind=old.kind
              AND owner_ordinal=old.ordinal;
          END;
        `);
        this.db.query("INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)").run(9, "copy-on-write cloned message blobs", Date.now());
      })();
    }
    if (current < 10 && targetVersion >= 10) {
      this.db.transaction(() => {
        // Keep the old boolean column intact for existing conversations.
        this.db.exec("ALTER TABLE conversations ADD COLUMN ultrafast_mode INTEGER NOT NULL DEFAULT 0 CHECK (ultrafast_mode IN (0,1));");
        this.db.query("INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)").run(10, "ultrafast service tier", Date.now());
      })();
    }
    if (current < 11 && targetVersion >= 11) {
      this.db.transaction(() => {
        this.db.exec("CREATE TABLE conversation_runtime_revisions (id TEXT PRIMARY KEY, revision INTEGER NOT NULL) WITHOUT ROWID, STRICT;");
        for (const [name, sql] of Object.entries(RUNTIME_REVISION_TRIGGERS)) {
          if (!INTEGRITY_TABLES.some(table => name.startsWith(`runtime_revision_${table}_`))) this.db.exec(sql);
        }
        this.db.query("INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)")
          .run(11, "transactional runtime cache revisions", Date.now());
      })();
    }
    if (current < 12 && targetVersion >= 12) {
      this.db.transaction(() => {
        this.db.exec(`
          CREATE TABLE message_integrity (
            conversation_id TEXT NOT NULL, sequence INTEGER NOT NULL, envelope_hash TEXT NOT NULL,
            PRIMARY KEY(conversation_id, sequence),
            FOREIGN KEY(conversation_id, sequence) REFERENCES messages(conversation_id, sequence) ON DELETE CASCADE
          ) WITHOUT ROWID, STRICT;
          CREATE TABLE checkpoint_integrity (
            conversation_id TEXT PRIMARY KEY REFERENCES active_contexts(conversation_id) ON DELETE CASCADE,
            sequence_floor INTEGER NOT NULL, history_floor INTEGER NOT NULL,
            payload_hash TEXT NOT NULL, receipt_hash TEXT NOT NULL,
            title_context_json TEXT NOT NULL, archived_bytes INTEGER NOT NULL
          ) STRICT;
          CREATE TABLE display_integrity (
            conversation_id TEXT NOT NULL, pinned INTEGER NOT NULL, entry_index INTEGER NOT NULL, payload_hash TEXT NOT NULL,
            PRIMARY KEY(conversation_id, pinned, entry_index),
            FOREIGN KEY(conversation_id,pinned,entry_index) REFERENCES display_entries(conversation_id,pinned,entry_index) ON DELETE CASCADE
          ) WITHOUT ROWID, STRICT;
        `);
        for (const [name, sql] of Object.entries(RUNTIME_REVISION_TRIGGERS)) {
          if (INTEGRITY_TABLES.some(table => name.startsWith(`runtime_revision_${table}_`))) this.db.exec(sql);
        }
        // Enroll existing SMALL envelopes and compact projections once. No old
        // tool/image blob is read or revalidated. Production runs migrations on
        // a startup worker; normal resume never enters this enrollment path.
        this.initializeIntegrityBaselines();
        this.db.query("INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)")
          .run(12, "checkpoint-tail and requested-chunk integrity", Date.now());
      })();
    }
    if (current < 13 && targetVersion >= 13) {
      this.db.transaction(() => {
        // Verify old receipts BEFORE extending them. Never bless an invalid or
        // absent v12 receipt during upgrade; it must still fail admission.
        // Keep only IDs, not every conversation's potentially multi-MB payload.
        // ALTER is transactional; legacy digest interpretation is restricted to
        // this upgrade and happens before any receipt is extended.
        this.db.exec("ALTER TABLE checkpoint_integrity ADD COLUMN prefix_summary_json TEXT;");
        for (const { conversation_id: id } of this.db.query<{ conversation_id: string }, []>(
          "SELECT conversation_id FROM checkpoint_integrity",
        ).all()) {
          let receipt: CheckpointReceipt | null;
          try { receipt = this.verifiedCheckpoint(id, true); }
          catch (error) { if (error instanceof ConversationIntegrityError) continue; throw error; }
          if (!receipt) continue;
          this.writeCheckpointReceipt(id, receipt.payload_json, receipt.sequence_floor, receipt.history_floor,
            receipt.title_context_json, receipt.archived_bytes);
        }
        this.db.query("INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)")
          .run(13, "sealed sparse archive prefix descriptors", Date.now());
      })();
    }
    if (current < 14 && targetVersion >= 14) {
      this.db.transaction(() => {
        // Only the current selection changes; canonical history and sealed
        // compaction checkpoints retain their original model provenance.
        this.db.exec("UPDATE conversations SET model='gpt-6-sol-daybreak' WHERE provider='openai' AND model='gpt-daybreak-blue-latest';");
        this.db.query("INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)")
          .run(14, "Sol Daybreak model alias", Date.now());
      })();
    }
    if (current < 15 && targetVersion >= 15) {
      this.db.transaction(() => {
        // Replay-history ordinals (display rebuild on every append, checkpoint
        // floors, loads) otherwise scan every row's inline/overflow content:
        // ~70ms per provider round in a 30k-message conversation.
        this.db.exec("CREATE INDEX IF NOT EXISTS messages_replay_idx ON messages(conversation_id, sequence) WHERE is_replay_history=1;");
        // Every conversation-row upsert assigns title, so the FTS trigger
        // re-indexed an unchanged title (scanning the UNINDEXED id column) on
        // each append: 1.7ms of a ~0.05ms row update with 5k conversations.
        this.db.exec(`
          DROP TRIGGER IF EXISTS conversation_title_fts_update;
          CREATE TRIGGER conversation_title_fts_update AFTER UPDATE OF title ON conversations
          WHEN old.title IS NOT new.title BEGIN
            DELETE FROM conversation_title_fts WHERE conversation_id=old.id;
            INSERT INTO conversation_title_fts(conversation_id, title) VALUES (new.id, new.title);
          END;
        `);
        this.db.query("INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)")
          .run(15, "replay history index; skip unchanged title reindex", Date.now());
      })();
    }
    if (current < 16 && targetVersion >= 16) {
      this.db.transaction(() => {
        // Long entries in parts, each also folded (display-parts.ts). With row
        // ids: finding a row of a table without them reads whole every row the
        // search passes, which is also why they belong to the entry's small
        // display_integrity row and not to the entry's own. Entries already stored are split in the background:
        // display_splits_pending lists the conversations still to do.
        this.db.exec(`
          CREATE TABLE display_parts (
            conversation_id TEXT NOT NULL, pinned INTEGER NOT NULL, entry_index INTEGER NOT NULL, part INTEGER NOT NULL,
            first_block INTEGER NOT NULL,
            fold_hash TEXT NOT NULL, full_hash TEXT NOT NULL,
            fold_json TEXT NOT NULL, full_json TEXT NOT NULL,
            PRIMARY KEY(conversation_id, pinned, entry_index, part),
            FOREIGN KEY(conversation_id, pinned, entry_index)
              REFERENCES display_integrity(conversation_id, pinned, entry_index) ON DELETE CASCADE
          ) STRICT;
          CREATE TABLE display_splits_pending (
            conversation_id TEXT PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE
          ) WITHOUT ROWID, STRICT;
          INSERT INTO display_splits_pending SELECT id FROM conversations WHERE display_entry_count>0;
        `);
        this.db.query("INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)")
          .run(16, "long display entries in parts, with folded copies", Date.now());
      })();
    }
  }

  private envelopeHash(row: MessageRow): string {
    return integritySha(JSON.stringify([
      row.sequence, row.role, row.content_hash, row.metadata_json, row.provider_data_json,
      row.context_checkpoint_json, row.has_provider_data, row.has_context_checkpoint,
      row.is_real_user, row.is_replay_history,
    ]));
  }

  /** Only for schema enrollment or a NEW owned snapshot, never repair a load. */
  initializeIntegrityBaselines(): void {
    if (this.readOnly) throw new Error("Cannot enroll integrity on a readonly database");
    for (const row of this.iterateRows<MessageRow & { conversation_id: string }, []>(`
      SELECT conversation_id,sequence,role,content_hash,metadata_json,provider_data_json,context_checkpoint_json,
             has_provider_data,has_context_checkpoint,is_real_user,is_replay_history
      FROM messages
    `)) {
      this.db.query("INSERT OR IGNORE INTO message_integrity VALUES (?, ?, ?)").run(row.conversation_id, row.sequence, this.envelopeHash(row));
    }
    for (const row of this.iterateRows<{ conversation_id: string }, []>("SELECT conversation_id FROM active_contexts")) {
      if (!this.db.query("SELECT 1 FROM checkpoint_integrity WHERE conversation_id=?").get(row.conversation_id)) {
        this.sealCheckpoint(row.conversation_id);
      }
    }
    for (const row of this.iterateRows<{ conversation_id: string; pinned: number; entry_index: number; user_index: number | null; type: string; payload_json: string }, []>("SELECT * FROM display_entries")) {
      this.db.query("INSERT OR IGNORE INTO display_integrity VALUES (?, ?, ?, ?)").run(row.conversation_id, row.pinned, row.entry_index, this.displayHash(row));
    }
  }

  private displayHash(row: { pinned: number; entry_index: number; user_index: number | null; type: string; payload_json: string }) {
    const payload = row.payload_json;
    const chunkSize = 16 * 1024;
    if (typeof payload !== "string" || payload.length <= chunkSize) {
      return integritySha(JSON.stringify([row.pinned, row.entry_index, row.user_index, row.type, payload]));
    }
    // Hash the same JSON array without allocating a second escaped copy of a
    // multi-megabyte tool input. JSON string escaping is local to each code
    // point, so never split a surrogate pair between chunks.
    const hash = new Bun.SHA256();
    hash.update(JSON.stringify([row.pinned, row.entry_index, row.user_index, row.type]).slice(0, -1) + ',"');
    for (let start = 0; start < payload.length;) {
      let end = start + chunkSize;
      const last = payload.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end--;
      hash.update(JSON.stringify(payload.slice(start, end)).slice(1, -1));
      start = end;
    }
    return hash.update('"]').digest("hex");
  }

  private verifiedDisplay(row: ProjectionRow) {
    try {
      if (!row.payload_hash || this.displayHash(row) !== row.payload_hash) throw new Error("projection checksum");
      const value = JSON.parse(row.payload_json);
      if (!value || value.type !== row.type) throw new Error("projection type");
      if (value.type === "ai") unpackBlocks(value.blocks);
      return value;
    } catch (error) {
      throw new ConversationIntegrityError(`Archive display chunk failed at entry ${row.entry_index}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private partHash(entryIndex: number, part: number, firstBlock: number, json: string): string {
    return integritySha(`${entryIndex}:${part}:${firstBlock}:${json}`);
  }

  private verifiedPart<T>(entryIndex: number, row: { part: number; first_block: number; json: string; hash: string | null }): T {
    if (row.hash !== this.partHash(entryIndex, row.part, row.first_block, row.json)) {
      throw new ConversationIntegrityError(`Archive display chunk failed at entry ${entryIndex}: part checksum`);
    }
    return JSON.parse(row.json) as T;
  }

  /** A user entry with its images' bytes, which only message_blobs holds. An image that cannot be read stays empty. */
  private withStoredImages(id: string, entry: DisplayEntry, userIndex: number | null): DisplayEntry {
    if (entry.type !== "user" || userIndex === null || !entry.images?.some(image => !image.base64)) return entry;
    const sequence = this.db.query<{ sequence: number }, [string, number]>(`
      SELECT sequence FROM messages WHERE conversation_id=? AND is_real_user=1 ORDER BY sequence LIMIT 1 OFFSET ?
    `).get(id, userIndex)?.sequence;
    if (sequence === undefined) return entry;
    const blobs = this.db.query<MessageBlobRow, [string, number]>(`
      SELECT message_sequence, ordinal, kind, payload_json, content_hash FROM resolved_message_blobs
      WHERE conversation_id=? AND message_sequence=? AND kind='image' ORDER BY ordinal
    `).all(id, sequence);
    if (blobs.length !== entry.images.length) return entry;
    return { ...entry, images: entry.images.map((image, index) => {
      const blob = blobs[index]!;
      if (image.base64 || integritySha(blob.payload_json) !== blob.content_hash) return image;
      return { ...image, base64: String((JSON.parse(blob.payload_json) as { value: unknown }).value) };
    }) };
  }

  private displayPartLocator(id: string, pinned: number) {
    // Only part is indexed. Searching by first_block alone scans every
    // later part, a separate disk read apiece in a cold turn. Each part
    // contains at least one block, so block n cannot be past part n.
    const header = this.db.query<{ part: number; first_block: number }, [string, number, number, number]>(`
      SELECT part, first_block FROM display_parts WHERE conversation_id=? AND pinned=? AND entry_index=? AND part<=?
      ORDER BY part DESC LIMIT 1
    `);
    return (entry: number, block: number): number => {
      if (block === 0) return 0;
      let low = 0, high = block, at = high, found = -1, probes = 0;
      while (low <= high) {
        const row = header.get(id, pinned, entry, at);
        if (!row || row.first_block <= block) {
          if (row) found = row.part;
          low = at + 1;
        } else high = row.part - 1;
        // Try the newest four parts first (an open screen), then bisect.
        at = ++probes < 4 ? high : Math.floor((low + high) / 2);
      }
      return found;
    };
  }

  /** Read one display entry, only as much of a long one as `options` ask for. */
  private readDisplay(id: string, row: ProjectionRow, options: DisplayReadOptions = {}): Omit<HistoryWindowCandidate, "index"> {
    const head = this.verifiedDisplay(row) as DisplayEntry & { parts?: number };
    if (head.type !== "ai" || head.parts === undefined) return { entry: head, ...(head.type === "ai" ? {} : { bytes: Buffer.byteLength(row.payload_json) }) };
    const { parts: blockCount, ...entry } = head;
    const column = options.folded ? "fold" : "full";
    const broken = (what: string) => new ConversationIntegrityError(`Archive display chunk failed at entry ${row.entry_index}: ${what}`);
    const blocks: Block[] = new Array(blockCount);
    const { tail } = options;
    const endBlock = Math.min(tail?.endBlock ?? blockCount, blockCount);
    type PartRow = { part: number; first_block: number; json: string; hash: string };
    // A full part has its own checksum. A valid but stale copy must not
    // extend past the boundaries verified on the folded walk.
    const foldedParts = options.folded ? new Array<{ part: number; first: number; length: number }>() : undefined;
    let next: number | null = null;
    let bytes = 0;
    let full = false;
    // Start at the cursor's own part, then walk back only as far as the
    // window needs. Looking for the cursor by first_block scans later rows.
    const last = endBlock < blockCount
      ? this.displayPartLocator(id, row.pinned)(row.entry_index, endBlock - 1)
      : Number.MAX_SAFE_INTEGER;
    const sql = `
      SELECT part, first_block, ${column}_json AS json, ${column}_hash AS hash FROM display_parts
      WHERE conversation_id=? AND pinned=? AND entry_index=? AND part<=?
      ORDER BY part DESC
    `;
    const bound = [id, row.pinned, row.entry_index, last] as const;
    if (!tail && blockCount > 0) this.ahead?.displayParts(id, row.pinned, row.entry_index, !!options.folded);
    if (blockCount > 0) for (const part of tail ? this.iterateRows<PartRow, [string, number, number, number]>(sql, ...bound)
      : this.db.query<PartRow, [string, number, number, number]>(sql).all(...bound)) {
      const read = this.verifiedPart<Block[]>(row.entry_index, part);
      if (!Array.isArray(read)) throw broken("expected a block array");
      if (foldedParts) foldedParts.push({ part: part.part, first: part.first_block, length: read.length });
      else unpackBlocks(read);
      const end = part.first_block + read.length;
      if (next !== null ? end !== next : part.first_block >= endBlock || end < endBlock || end > blockCount) {
        throw broken("parts are not contiguous");
      }
      for (let index = 0; index < read.length; index++) blocks[part.first_block + index] = read[index]!;
      next = part.first_block;
      // One part past the budget: a window is cut at a round start, told by the block before it.
      if (full) break;
      if (tail) bytes += Buffer.byteLength(end > endBlock ? JSON.stringify(read.slice(0, endBlock - part.first_block)) : part.json);
      full = tail !== undefined && bytes > tail.bytes;
    }
    if (blockCount > 0 && !full && next !== 0) throw broken("parts are missing");
    // elideFoldedWork asks newest first, the same order as the folded
    // walk. Reuse the verified boundaries to seek each full part once.
    let first = 0, whole: Block[] = [], cursor = 0, hintedUntil = 0, previousBytes = 0;
    return {
      entry: { ...entry, blocks },
      ...(full && next !== 0 ? { partialTail: true } : {}),
      ...(foldedParts ? { wholeBlock: (block: number, remainingBytes: number) => {
        if (block >= first && block < first + whole.length) return whole[block - first]!;
        const previous = cursor;
        while (cursor < foldedParts.length && foldedParts[cursor]!.first > block) cursor++;
        const header = foldedParts[cursor];
        if (!header) throw broken("parts are missing");
        // A jump to a prompt may reveal many adjacent rounds. Start asking
        // for earlier parts only once the reader has crossed a boundary.
        if (this.ahead && previousBytes && cursor === previous + 1 && cursor >= hintedUntil) {
          const batch = displayBatchSize(remainingBytes, previousBytes, header.part + 1);
          if (batch) {
            this.ahead.displayParts(id, row.pinned, row.entry_index, false, { from: header.part + 1 - batch, count: batch });
            hintedUntil = cursor + batch;
          }
        }
        const part = this.db.query<PartRow, [string, number, number, number]>(`
          SELECT part, first_block, full_json AS json, full_hash AS hash FROM display_parts
          WHERE conversation_id=? AND pinned=? AND entry_index=? AND part=?
        `).get(id, row.pinned, row.entry_index, header.part);
        if (!part) throw broken("parts are missing");
        const read = this.verifiedPart<Block[]>(row.entry_index, part);
        const offset = block - part.first_block;
        if (!Array.isArray(read) || part.first_block !== header.first || read.length !== header.length || offset < 0 || offset >= read.length) {
          throw broken("full part does not match folded boundaries");
        }
        previousBytes = Buffer.byteLength(part.json);
        whole = unpackBlocks(read);
        first = part.first_block;
        return whole[offset]!;
      } } : {}),
    };
  }

  private verifiedCheckpoint(id: string, legacyV12Upgrade = false): CheckpointReceipt | null {
    const checkpoint = this.db.query<CheckpointReceipt, [string]>(`
      SELECT a.payload_json,i.*
      FROM active_contexts a LEFT JOIN checkpoint_integrity i ON i.conversation_id=a.conversation_id WHERE a.conversation_id=?
    `).get(id);
    if (!checkpoint) return null;
    if (!checkpoint.payload_hash || integritySha(checkpoint.payload_json) !== checkpoint.payload_hash
        || integritySha(JSON.stringify([id,checkpoint.sequence_floor,checkpoint.history_floor,checkpoint.payload_hash,checkpoint.title_context_json,checkpoint.archived_bytes,
          ...(!legacyV12Upgrade && Object.hasOwn(checkpoint, "prefix_summary_json") ? [checkpoint.prefix_summary_json] : [])])) !== checkpoint.receipt_hash) {
      throw new ConversationIntegrityError("Checkpoint integrity receipt is missing or changed");
    }
    return checkpoint;
  }

  private prefixSummary(id: string, floor: number): { json: string; bytes?: number } {
    let userCount = 0, messageCount = 0;
    let bytes: number | undefined = 0;
    const instructions: number[] = [];
    // Only at checkpoint creation / one-time upgrade, never at runtime load.
    for (const row of this.iterateRows<{
      sequence: number; role: StoredMessage["role"]; metadata_json: string | null; is_real_user: number; content_bytes: number;
    }, [string, number]>(`
      SELECT sequence,role,metadata_json,is_real_user,content_bytes FROM messages
      WHERE conversation_id=? AND sequence<? ORDER BY sequence
    `, id, floor)) {
      // Ordinary byte counts are exact here. Leave anomalous totals and
      // integer overflow to SQLite, as on stores without a prefix summary.
      if (bytes !== undefined) {
        bytes += row.content_bytes;
        if (row.content_bytes < 0 || !Number.isSafeInteger(bytes)) bytes = undefined;
      }
      userCount += row.is_real_user;
      if (row.role === "system_instructions") instructions.push(row.sequence);
      let metadata: StoredMessage["metadata"] = null;
      try { metadata = parseOptional(row.metadata_json); } catch { /* archived bytes are checked on request */ }
      messageCount += countConversationMessages([{ role: row.role, content: "", metadata }]);
    }
    return { json: JSON.stringify({ userCount, messageCount, instructions }), bytes };
  }

  private writeCheckpointReceipt(id: string, payload: string, floor: number, historyFloor: number, titleJson: string, archivedBytes?: number): void {
    const payloadHash = integritySha(payload);
    const sparseSchema = this.db.query<{ name: string }, []>("PRAGMA table_info(checkpoint_integrity)").all()
      .some(column => column.name === "prefix_summary_json");
    const prefix = sparseSchema ? this.prefixSummary(id, floor) : undefined;
    const summaryJson = prefix?.json;
    const bytes = archivedBytes ?? prefix?.bytes ?? this.db.query<{ n: number }, [string, number]>(
      "SELECT COALESCE(SUM(content_bytes),0) AS n FROM messages WHERE conversation_id=? AND sequence<?",
    ).get(id, floor)!.n;
    const receiptHash = integritySha(JSON.stringify([id, floor, historyFloor, payloadHash, titleJson, bytes,
      ...(sparseSchema ? [summaryJson] : [])]));
    if (sparseSchema) this.db.query("INSERT OR REPLACE INTO checkpoint_integrity VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, floor, historyFloor, payloadHash, receiptHash, titleJson, bytes, summaryJson!);
    else this.db.query("INSERT OR REPLACE INTO checkpoint_integrity VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, floor, historyFloor, payloadHash, receiptHash, titleJson, bytes);
  }

  private sealCheckpoint(id: string): void {
    const row = this.db.query<{ payload_json: string }, [string]>("SELECT payload_json FROM active_contexts WHERE conversation_id=?").get(id);
    if (!row) return;
    let active: NonNullable<Conversation["activeContext"]>;
    try { active = JSON.parse(row.payload_json); } catch { return; } // retain bad checkpoint, but no usable receipt
    try {
      if (Number.isSafeInteger(active?.transcriptHistoryCount)) {
        this.checkpointAhead?.countBefore(id, active.transcriptHistoryCount, "replay", 8 * 1024 * 1024);
      }
    } catch { /* A failed hint must not prevent a write. */ }
    const total = this.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM messages WHERE conversation_id=? AND is_replay_history=1").get(id)!.n;
    if (!isValidActiveContextEnvelope(active, total)) return;
    const legacyDivider = active.compactionHistoryCount === undefined
      ? this.db.query<{ sequence: number }, [string, number]>(`
          SELECT sequence FROM messages WHERE conversation_id=? AND role='system'
          AND json_valid(metadata_json)
          AND json_extract(metadata_json,'$.kind')='context_compaction_finished'
          AND json_extract(metadata_json,'$.startedAt')=? ORDER BY sequence DESC LIMIT 1
        `).get(id, active.compactedAt)
      : null;
    const historyFloor = active.compactionHistoryCount ?? (legacyDivider
      ? this.db.query<{ n: number }, [string, number]>(`
          SELECT COUNT(*) AS n FROM messages WHERE conversation_id=? AND is_replay_history=1 AND sequence<?
        `).get(id, legacyDivider.sequence)!.n
      : active.transcriptHistoryCount);
    const floor = historyFloor === 0 ? 0 : (this.db.query<{ sequence: number }, [string, number]>(`
      SELECT sequence FROM messages WHERE conversation_id=? AND is_replay_history=1 ORDER BY sequence LIMIT 1 OFFSET ?
    `).get(id, historyFloor - 1)?.sequence ?? -2) + 1;
    if (floor < 0) return;
    try { this.checkpointAhead?.checkpoint(id, floor); } catch { /* SQLite reads it directly. */ }
    const title: string[] = [];
    let remaining = MAX_TITLE_CONTEXT_CHARS;
    for (const user of this.iterateRows<{ content_json: string }, [string, number]>(`
      SELECT content_json FROM messages WHERE conversation_id=? AND is_real_user=1 AND sequence<? ORDER BY sequence
    `, id, floor)) {
      if (remaining <= 0) break;
      try {
        const text = titleUserText(JSON.parse(user.content_json));
        if (text) { title.push(text.slice(0, remaining)); remaining -= text.length; }
      } catch { /* archival title is optional; bad source is refused on access */ }
    }
    const titleJson = JSON.stringify(title);
    this.writeCheckpointReceipt(id, row.payload_json, floor, historyFloor, titleJson);
  }

  private verifyMessage(row: MessageRow, blobs: MessageBlobRow[]): StoredMessage {
    try {
      if (!row.envelope_hash || this.envelopeHash(row) !== row.envelope_hash) throw new Error("message envelope checksum");
      for (const blob of blobs) {
        if (!blob.content_hash || integritySha(blob.payload_json) !== blob.content_hash) throw new Error("blob checksum");
      }
      const stub = JSON.parse(row.content_json);
      let decoded: BlobPayload[] | undefined;
      if (Array.isArray(stub)) {
        const required = stub.filter(block => block.type === "image" || block.type === "tool_result").length;
        if (blobs.length !== required) throw new Error("missing or duplicate message blobs");
        if (blobs.length) {
          const ordinals = new Map<number, number>();
          const byKind = { image: 0, tool_result: 0 };
          stub.forEach((block, index) => {
            if (block.type === "image" || block.type === "tool_result") {
              const kind = block.type as keyof typeof byKind;
              ordinals.set(index, byKind[kind]++);
            }
          });
          const occupied = new Set<number>();
          decoded = blobs.map(blob => {
            const payload: BlobPayload = JSON.parse(blob.payload_json);
            const block = stub[payload.blockIndex];
            if (!Number.isSafeInteger(payload.blockIndex) || !block || block.type !== blob.kind
                || blob.ordinal !== ordinals.get(payload.blockIndex)
                || occupied.has(payload.blockIndex)) throw new Error("blob block mapping");
            occupied.add(payload.blockIndex);
            return payload;
          });
        }
      } else if (blobs.length) throw new Error("unexpected message blobs");
      const message = storedMessageFromRow(row, blobs, stub, decoded);
      if (!row.content_hash || integritySha(JSON.stringify(message.content)) !== row.content_hash) throw new Error("content checksum");
      if (Number(isRealUserMessage(message)) !== row.is_real_user
          || Number(isReplayHistoryMessage(message)) !== row.is_replay_history) throw new Error("message index flags");
      return message;
    } catch (error) {
      throw new ConversationIntegrityError(`Archive integrity failed at message ${row.sequence}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private sealMessageEnvelope(id: string, sequence: number): void {
    const row = this.db.query<MessageRow,[string,number]>(`
      SELECT sequence,role,content_hash,metadata_json,provider_data_json,context_checkpoint_json,
             has_provider_data,has_context_checkpoint,is_real_user,is_replay_history
      FROM messages WHERE conversation_id=? AND sequence=?
    `).get(id,sequence)!;
    this.db.query("INSERT OR REPLACE INTO message_integrity VALUES (?,?,?)").run(id,sequence,this.envelopeHash(row));
  }

  close(): void {
    if (this.closed) return;
    if (!this.readOnly) try { this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch { /* best effort */ }
    this.db.close();
    this.closed = true;
    // sqlite3_close_v2 defers the underlying close while prepared transaction
    // helpers are awaiting collection. Windows keeps the file locked until then.
    if (isWindows) Bun.gc(true);
  }

  checkpoint(mode: "PASSIVE" | "FULL" | "RESTART" | "TRUNCATE" = "PASSIVE"): void {
    this.assertOpen();
    this.db.exec(`PRAGMA wal_checkpoint(${mode})`);
  }

  /**
   * How much log (4 KB frames) a commit here may leave before it checkpoints
   * itself, waiting for the disk. While the worker does it (wal-checkpointer.ts)
   * only a 256 MB log, one the worker cannot keep down, comes back to this thread.
   */
  setBackgroundCheckpoints(active: boolean): void {
    if (!this.closed && !this.readOnly) this.db.exec(`PRAGMA wal_autocheckpoint=${active ? 65_536 : 1000}`);
  }

  /** Between writes, for a connection that must do its own (checkpointsBesideWriters). */
  checkpointLongLog(bytes = 4_000_000): void {
    // Its first write after a whole checkpoint cuts the log.
    if ((statSync(`${this.path}-wal`, { throwIfNoEntry: false })?.size ?? 0) >= bytes) this.checkpoint("PASSIVE");
  }

  /** Pages of the log that are not in the database file yet; null where only a checkpoint could tell (SQLite before 3.51). */
  uncheckpointedPages(): number | null {
    if (!/^3\.(5[1-9]|[6-9]\d)\./.test(this.sqliteVersion())) return null;
    const { log, checkpointed } = this.db.query<{ log: number; checkpointed: number }, []>("PRAGMA wal_checkpoint(NOOP)").get()!;
    return log - checkpointed;
  }

  sqliteVersion(): string {
    return this.db.query<{ version: string }, []>("SELECT sqlite_version() AS version").get()!.version;
  }

  integrityCheck(): IntegrityReport {
    this.assertOpen();
    const quickCheck = this.db.query<Record<string, string>, []>("PRAGMA quick_check").all().flatMap((row) => Object.values(row));
    const foreignKeyErrors = this.db.query<Record<string, unknown>, []>("PRAGMA foreign_key_check").all();
    const schemaVersion = this.db.query<{ version: number }, []>(
      "SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations",
    ).get()!.version;
    if (schemaVersion >= 9) {
      const danglingAliases = this.db.query<{ count: number }, []>(`
        SELECT COUNT(*) AS count
        FROM message_blob_aliases alias
        LEFT JOIN message_blobs owner
          ON owner.conversation_id=alias.owner_conversation_id
         AND owner.message_sequence=alias.owner_message_sequence
         AND owner.kind=alias.owner_kind
         AND owner.ordinal=alias.owner_ordinal
        WHERE owner.conversation_id IS NULL
      `).get()!.count;
      const pendingRehomes = this.db.query<{ count: number }, []>(
        "SELECT COUNT(*) AS count FROM message_blob_rehomes",
      ).get()!.count;
      if (danglingAliases > 0) foreignKeyErrors.push({ table: "message_blob_aliases", danglingOwners: danglingAliases });
      if (pendingRehomes > 0) foreignKeyErrors.push({ table: "message_blob_rehomes", pendingRows: pendingRehomes });
    }
    return { ok: quickCheck.length === 1 && quickCheck[0] === "ok" && foreignKeyErrors.length === 0, quickCheck, foreignKeyErrors };
  }

  diagnostics(): StoreDiagnostics {
    this.assertOpen();
    const scalar = (sql: string): number => {
      const row = this.db.query<Record<string, number>, []>(sql).get();
      return Number(row ? Object.values(row)[0] : 0);
    };
    return {
      databasePath: this.path,
      schemaVersion: scalar("SELECT COALESCE(MAX(version), 0) FROM schema_migrations"),
      databaseBytes: existsSync(this.path) ? statSync(this.path).size : 0,
      walBytes: existsSync(`${this.path}-wal`) ? statSync(`${this.path}-wal`).size : 0,
      pageSize: scalar("PRAGMA page_size"),
      pageCount: scalar("PRAGMA page_count"),
      freePages: scalar("PRAGMA freelist_count"),
      liveConversations: scalar("SELECT COUNT(*) FROM conversations WHERE deleted_at IS NULL"),
      deletedConversations: this.deletedIds().length,
      messages: scalar("SELECT COUNT(*) FROM messages"),
      canonicalContentBytes: scalar("SELECT COALESCE(SUM(content_bytes), 0) FROM conversations"),
      messageBlobs: scalar("SELECT COUNT(*) FROM resolved_message_blobs"),
      messageBlobBytes: scalar("SELECT COALESCE(SUM(payload_bytes), 0) FROM resolved_message_blobs"),
      displayEntries: scalar("SELECT COUNT(*) FROM display_entries"),
      toolOutputReferences: scalar("SELECT COUNT(*) FROM tool_outputs"),
      queuedMessages: scalar("SELECT COUNT(*) FROM queued_messages"),
      undoEntries: scalar("SELECT COUNT(*) FROM sidebar_history WHERE stack='undo'"),
      redoEntries: scalar("SELECT COUNT(*) FROM sidebar_history WHERE stack='redo'"),
      importStatus: this.metadata("legacy_import_complete") === "1"
        ? "complete"
        : (this.metadata("legacy_import_report") ? "incomplete" : "not-run"),
    };
  }

  backup(destination: string): string {
    this.assertOpen();
    const dest = resolve(destination);
    if (dest === this.path) throw new Error("Backup destination must differ from the active database");
    if (existsSync(dest)) throw new Error(`Backup destination already exists: ${dest}`);
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
    const tmp = `${dest}.${randomUUID()}.tmp`;
    try {
      this.checkpoint("FULL");
      this.db.query("VACUUM INTO ?").run(tmp);
      const check = new Database(tmp, { readonly: true });
      try {
        const result = check.query<Record<string, string>, []>("PRAGMA quick_check").all().flatMap((row) => Object.values(row));
        if (result.length !== 1 || result[0] !== "ok") throw new Error(`Backup integrity check failed: ${result.join(", ")}`);
      } finally {
        check.close();
      }
      renameSync(tmp, dest);
      try { chmodSync(dest, 0o600); } catch { /* best effort */ }
      return dest;
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  restoreToNewFile(source: string, destination: string): string {
    const src = resolve(source);
    const dest = resolve(destination);
    if (dest === this.path) throw new Error("Restore refuses to overwrite the active database");
    if (existsSync(dest)) throw new Error(`Restore destination already exists: ${dest}`);
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
    const tmp = `${dest}.${randomUUID()}.tmp`;
    const sourceDb = new Database(src, { readonly: true });
    try {
      const result = sourceDb.query<Record<string, string>, []>("PRAGMA quick_check").all().flatMap((row) => Object.values(row));
      if (result.length !== 1 || result[0] !== "ok") throw new Error(`Restore source integrity check failed: ${result.join(", ")}`);
      // A WAL snapshot can have commits outside the main file that quick_check saw.
      const mode = sourceDb.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get();
      if (mode?.journal_mode === "wal") sourceDb.query("VACUUM INTO ?").run(tmp);
      else copyFileSync(src, tmp);
      renameSync(tmp, dest);
      try { chmodSync(dest, 0o600); } catch { /* best effort */ }
      return dest;
    } finally {
      sourceDb.close();
      rmSync(tmp, { force: true });
    }
  }

  private metadata(key: string): string | null {
    return this.db.query<{ value: string }, [string]>("SELECT value FROM store_metadata WHERE key=?").get(key)?.value ?? null;
  }

  private setMetadata(key: string, value: string): void {
    this.db.query(`
      INSERT INTO store_metadata(key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
    `).run(key, value, Date.now());
  }

  private row(id: string, includeDeleted = false): ConversationRow | null {
    assertSafeId(id);
    return this.db.query<ConversationRow, [string]>(`
      SELECT * FROM conversations WHERE id=? ${includeDeleted ? "" : "AND deleted_at IS NULL"}
    `).get(id) ?? null;
  }

  /** Avoid materializing the policy JSON (including inherited instructions)
   * for checks which only need a conversation's counters. */
  private counters(id: string, includeDeleted = false) {
    assertSafeId(id);
    return this.db.query<Pick<ConversationRow, "storage_generation" | "stored_message_count" | "deleted_at">, [string]>(`
      SELECT storage_generation, stored_message_count, deleted_at
      FROM conversations WHERE id=? ${includeDeleted ? "" : "AND deleted_at IS NULL"}
    `).get(id);
  }

  has(id: string): boolean {
    return this.counters(id) != null;
  }

  hasDeleted(id: string): boolean {
    return this.counters(id, true)?.deleted_at != null;
  }

  /** What hasDeleted is true for, without copies under way: they are nobody's yet. */
  deletedIds(): string[] {
    return this.db.query<{ id: string }, []>(DELETED_IDS).all().map(row => row.id);
  }

  private summaryFromRow(row: ConversationRow): PersistedConversationSummary {
    return {
      id: row.id,
      provider: row.provider,
      model: row.model,
      effort: row.effort,
      fastMode: row.ultrafast_mode === 1 ? "ultrafast" : row.fast_mode === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      messageCount: row.message_count,
      title: row.title,
      goal: normalizeConversationGoal(parseOptional(row.goal_json)),
      marked: row.marked === 1,
      pinned: row.pinned === 1,
      muted: row.muted === 1,
      sortOrder: row.sort_order,
      folderId: row.folder_id,
      ...summaryPolicyFields(row.subagent_max_depth, parseOptional(row.subagent_policy_json)),
    };
  }

  listSummaries(): PersistedConversationSummary[] {
    // Array-valued rows avoid allocating 20+ keyed properties per conversation,
    // and selecting only summary columns keeps startup proportional to compact
    // metadata rather than the complete canonical row shape.
    // NOT INDEXED: nearly every row is live, and through an index they would be
    // read in no order, beside the index itself (what startup reads ahead is the table).
    const rows = this.db.query(`
      SELECT id, provider, model, effort, CASE WHEN ultrafast_mode=1 THEN 2 ELSE fast_mode END, created_at, updated_at,
             message_count, title, goal_json, marked, pinned, muted, sort_order, folder_id,
             subagent_max_depth, json_remove(subagent_policy_json, '$.parentSystemInstructions')
      FROM conversations NOT INDEXED
      WHERE deleted_at IS NULL
      ORDER BY pinned DESC, sort_order, id
    `).values() as Array<[string, Conversation["provider"], string, Conversation["effort"], number, number, number, number, string, string | null, number, number, number, number, string | null, number | null, string | null]>;
    return rows.map(([
      id, provider, model, effort, fastMode, createdAt, updatedAt,
      messageCount, title, goalJson, marked, pinned, muted, sortOrder, folderId, subagentMaxDepth, subagentPolicy,
    ]) => ({
      id,
      provider,
      model,
      effort,
      fastMode: fastMode === 2 ? "ultrafast" as const : fastMode === 1,
      createdAt,
      updatedAt,
      messageCount,
      title,
      goal: normalizeConversationGoal(parseOptional(goalJson)),
      marked: marked === 1,
      pinned: pinned === 1,
      muted: muted === 1,
      sortOrder,
      folderId,
      ...summaryPolicyFields(subagentMaxDepth, parseOptional(subagentPolicy)),
    }));
  }

  getSummary(id: string): PersistedConversationSummary | null {
    const row = this.row(id);
    return row ? this.summaryFromRow(row) : null;
  }

  getConversationFileStat(id: string): { fileSize: number; fileMtimeMs: number } {
    const row = this.db.query<{ content_bytes: number; updated_at: number }, [string]>(`
      SELECT content_bytes, updated_at FROM conversations WHERE id=? AND deleted_at IS NULL
    `).get(id);
    if (!row) throw new Error(`Conversation not found: ${id}`);
    return { fileSize: row.content_bytes, fileMtimeMs: row.updated_at };
  }

  indexEntryFromConversation(conv: Conversation): ConversationIndexEntry {
    const stat = this.getConversationFileStat(conv.id);
    const generation = this.loaded.get(conv)?.generation ?? this.counters(conv.id, true)?.storage_generation ?? 1;
    return { ...summarizeConversation(conv), ...stat, storageGeneration: generation };
  }

  indexEntryFromSummary(summary: PersistedConversationSummary): ConversationIndexEntry {
    const stat = this.getConversationFileStat(summary.id);
    const generation = this.counters(summary.id, true)?.storage_generation ?? 1;
    return { ...summary, ...stat, storageGeneration: generation };
  }

  loadConversationIndex(): LoadConversationIndexResult {
    const summaries = this.listSummaries();
    return { summaries, reused: summaries.length, rebuilt: 0, removed: 0, saved: false };
  }

  load(id: string, includeDeleted = false): Conversation | null {
    const row = this.row(id, includeDeleted);
    if (!row) return null;
    try {
      const activeRow = this.db.query<{ payload_json: string }, [string]>("SELECT payload_json FROM active_contexts WHERE conversation_id=?").get(id);
      const persistedActive = activeRow ? JSON.parse(activeRow.payload_json) as NonNullable<Conversation["activeContext"]> : null;
      // Explicit full reads validate requested canonical history too, and
      // retain checkpoint-relative fingerprints instead of recomputing the
      // obsolete legacy stream SHA after a new compaction.
      const total = this.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM messages WHERE conversation_id=? AND is_replay_history=1").get(id)!.n;
      if (persistedActive && isValidActiveContextEnvelope(persistedActive, total)) {
        const reader = this.readRuntimeWindow(id, randomUUID(), true, includeDeleted);
        let step = reader.next();
        while (!step.done) step = reader.next();
        const result = step.value?.result;
        if (!result || !this.adoptLoadedConversation(result, includeDeleted)) return null;
        return result.conversation;
      }
      const messages = [...this.verifiedMessages(id, Array.from({ length: row.stored_message_count }, (_, index) => index)).values()];
      // Retain invalid checkpoints so replay can fail closed and quarantine
      // them. Dropping one here silently turned the archive into model input,
      // and a subsequent save could delete the only surviving checkpoint.
      const invalidActiveContext = persistedActive != null && !isValidActiveContextCached(persistedActive, messages);
      if (invalidActiveContext) log("warn", `sqlite: retained invalid active context for ${id}; provider replay will be refused`);
      const conv = conversationOf(row, messages, persistedActive);
      if (invalidActiveContext) conv.lastContextTokens = null;
      const receipt = this.unwindReceipt(id);
      this.loaded.set(conv, { messageOffset: 0, generation: row.storage_generation, messages: messages.map(messageSnapshot), activeContextRef: conv.activeContext, lastUnwindReceipt: receipt });
      return conv;
    } catch (error) {
      log("error", `sqlite: failed to load ${id}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /**
   * Checkpoint/tail cold read, normally run on a worker; also used by bounded
   * copying. A read transaction binds metadata, checkpoint and tail bytes to
   * one SQLite snapshot. Superseded archive bodies are verified only on explicit
   * full reads or requested chunk access.
   */
  loadRuntimeWindow(id: string, handle: string, full = false): RuntimeWindowRead | null {
    const reader = this.readRuntimeWindow(id, handle, full);
    let step = reader.next();
    while (!step.done) step = reader.next();
    return step.value;
  }

  /** SQL triggers cover canonical rows, blobs, aliases and checkpoint/metadata
   * edits, even out-of-band SQL without storage_generation updates. The cookie
   * is freshness ONLY; a worker still verifies actual bytes before caching. */
  runtimeCacheToken(id: string): string | null {
    const identity = statSync(this.path);
    if (`${identity.dev}:${identity.ino}` !== this.openFileIdentity) throw new Error("Archive database was replaced; reopen its connections");
    const version = this.db.query<{ schema_version: number }, []>("PRAGMA schema_version").get()!.schema_version;
    if (this.verifiedRuntimeSchema !== version) {
      const installed = new Map(this.db.query<{ name: string; sql: string }, []>(
        "SELECT name, sql FROM sqlite_master WHERE type='trigger' AND name LIKE 'runtime_revision_%'",
      ).all().map(row => [row.name, row.sql.trim()]));
      for (const [name, sql] of Object.entries(RUNTIME_REVISION_TRIGGERS)) {
        if (installed.get(name) !== sql.trim()) throw new Error(`Runtime integrity revision trigger is missing or changed: ${name}`);
      }
      this.verifiedRuntimeSchema = version;
    }
    assertSafeId(id);
    const row = this.db.query<{ storage_generation: number; stored_message_count: number; revision: number | null }, [string]>(`
      SELECT c.storage_generation, c.stored_message_count, r.revision
      FROM conversations c LEFT JOIN conversation_runtime_revisions r ON r.id=c.id
      WHERE c.id=? AND c.deleted_at IS NULL
    `).get(id);
    return row ? `${this.openFileIdentity}:${version}:${row.revision ?? 0}:${row.storage_generation}:${row.stored_message_count}` : null;
  }

  /** Cheap rejection only. SQLite can measure the checkpoint without
   * reading its overflow pages. The counters prove neither freshness nor integrity. */
  runtimeArchiveFitsCache(id: string, limit: number, archivedBytes?: number): boolean {
    return this.db.query(`
      SELECT 1 FROM conversations c JOIN checkpoint_integrity i ON i.conversation_id=c.id
      JOIN active_contexts a ON a.conversation_id=c.id
      WHERE c.id=? AND c.deleted_at IS NULL AND i.sequence_floor>0
        AND c.content_bytes-COALESCE(?,i.archived_bytes) BETWEEN 0 AND (? - octet_length(a.payload_json))
    `).get(id, archivedBytes ?? null, limit) != null;
  }

  /** Speculation must never fall back to a whole tail that exceeds the cache budget. */
  *prefetchRuntimeWindow(id: string, handle: string, limit: number): Generator<void, RuntimeWindowRead | null> {
    if (this.runtimeArchiveFitsCache(id, limit)) return yield* this.readRuntimeWindow(id, handle, false, false, true);
    const recent = yield* this.readRecentWindow(id, handle, limit);
    return typeof recent === "string" ? null : recent;
  }

  /** Asks for the role first, so that it need not read a chat's long rows to their end. */
  private assertNoMissingCheckpoint(id: string): void {
    if (this.db.query(`SELECT 1 FROM messages WHERE conversation_id=? AND role='system'
        AND json_valid(metadata_json) AND json_extract(metadata_json,'$.kind')='context_compaction_finished' LIMIT 1`).get(id)) {
      throw new ConversationIntegrityError("Compaction checkpoint is missing");
    }
  }

  private checkpointDescriptor(checkpoint: CheckpointReceipt, row: ConversationRow) {
    const active = JSON.parse(checkpoint.payload_json);
    const floor = checkpoint.sequence_floor;
    if (!Number.isSafeInteger(floor) || floor < 0 || floor > row.stored_message_count
        || !Number.isSafeInteger(checkpoint.history_floor) || checkpoint.history_floor < 0) {
      throw new ConversationIntegrityError("Checkpoint range is invalid");
    }
    const anchor: CheckpointHashAnchor = { historyCount: active.transcriptHistoryCount, hash: active.transcriptPrefixHash };
    const summary = JSON.parse(checkpoint.prefix_summary_json ?? "null") as {
      userCount: number; messageCount: number; instructions: number[];
    } | null;
    if (!summary || !Number.isSafeInteger(summary.userCount) || summary.userCount < 0 || summary.userCount > floor
        || !Number.isSafeInteger(summary.messageCount) || summary.messageCount < 0 || summary.messageCount > floor
        || !Array.isArray(summary.instructions) || summary.instructions.some((n, i) =>
          !Number.isSafeInteger(n) || n < 0 || n >= floor || (i > 0 && n <= summary.instructions[i - 1]))
        || checkpoint.history_floor > anchor.historyCount) {
      throw new ConversationIntegrityError("Checkpoint prefix descriptor is invalid");
    }
    return { active, floor, anchor, summary };
  }

  /** Read the editor's first instruction from a single verified snapshot.
   * The sealed prefix descriptor addresses archived instructions directly.
   * Search only the remaining tail when the prefix contains none. */
  loadSystemInstructions(id: string): ConversationInstructionsRead | null {
    return this.db.transaction(() => {
      const row = this.row(id);
      if (!row) return null;
      const readRevision = this.runtimeCacheToken(id)!;
      const checkpoint = this.verifiedCheckpoint(id);
      let floor = 0;
      let sequence: number | undefined;
      if (checkpoint) {
        const descriptor = this.checkpointDescriptor(checkpoint, row);
        floor = descriptor.floor;
        const tail = this.db.query<{ n: number }, [string, number]>(`
          SELECT COUNT(*) AS n FROM messages WHERE conversation_id=? AND sequence>=? AND is_replay_history=1
        `).get(id, floor)!.n;
        if (!isValidActiveContextEnvelope(descriptor.active, checkpoint.history_floor + tail)) {
          throw new ConversationIntegrityError("Checkpoint envelope is invalid");
        }
        sequence = descriptor.summary.instructions[0];
      } else {
        this.assertNoMissingCheckpoint(id);
      }
      sequence ??= this.db.query<{ sequence: number }, [string, number]>(`
        SELECT sequence FROM messages WHERE conversation_id=? AND sequence>=? AND role='system_instructions'
        ORDER BY sequence LIMIT 1
      `).get(id, floor)?.sequence;
      let content: StoredMessage["content"] = "";
      if (sequence !== undefined) {
        const message = this.verifiedMessages(id, [sequence]).get(sequence);
        if (sequence >= row.stored_message_count || message?.role !== "system_instructions") {
          throw new ConversationIntegrityError("Stored instruction index changed");
        }
        content = message.content;
      }
      // A deleted or reclassified first instruction must not silently clear
      // the editor or promote a later one. The display index can veto an
      // inconsistent search result, but never supplies the canonical text.
      if (sequence === undefined || sequence > floor) {
        const pinned = this.db.query<ProjectionRow, [string]>(`
          SELECT d.*,i.payload_hash FROM display_entries d LEFT JOIN display_integrity i
          ON i.conversation_id=d.conversation_id AND i.pinned=d.pinned AND i.entry_index=d.entry_index
          WHERE d.conversation_id=? AND d.pinned=1 ORDER BY d.entry_index LIMIT 1
        `).get(id);
        const expected = typeof content === "string" ? content : JSON.stringify(content);
        if (pinned && (sequence === undefined || this.verifiedDisplay(pinned).text !== expected)) {
          throw new ConversationIntegrityError("First stored instruction is missing or changed");
        }
      }
      return { text: typeof content === "string" ? content : "", readRevision };
    })();
  }

  /** Cooperative worker read; the snapshot remains pinned across batch yields. */
  *readRuntimeWindow(id: string, handle: string, full = false, includeDeleted = false, short = false): Generator<void, RuntimeWindowRead | null> {
    if (short && !full && !includeDeleted) {
      const recent = yield* this.readRecentWindow(id, handle);
      if (typeof recent !== "string") return recent;
      const whole = yield* this.readRuntimeWindow(id, handle);
      if (whole) whole.result.loadDiagnostics = { ...whole.result.loadDiagnostics!, why: recent };
      return whole;
    }
    if (!this.db.query("SELECT 1 FROM active_contexts WHERE conversation_id=?").get(id)) {
      return yield* this.readFullRuntimeWindow(id, handle, full);
    }
    this.db.exec("BEGIN");
    try {
      const row = this.row(id, includeDeleted);
      if (!row) return null;
      const checkpoint = this.verifiedCheckpoint(id)!;
      const { active, floor, anchor, summary } = this.checkpointDescriptor(checkpoint, row);
      const hash = checkpointTailHasher(anchor);
      const hashes = new Map<number, string>([[anchor.historyCount, anchor.hash]]);
      if (active.compactionHistoryCount !== undefined) hashes.set(active.compactionHistoryCount, active.compactionPrefixHash);
      const messages: StoredMessage[] = [];
      let count = full ? 0 : checkpoint.history_floor;
      let instructionRows = 0;
      const instructions: StoredMessage[] = [];
      if (full) {
        for (let start = 0; start < floor; start += 128) {
          const end = Math.min(start + 128, floor);
          this.ahead?.messages(id, start, end, row.stored_message_count);
          for (const message of this.verifiedMessages(id, Array.from({ length: end - start }, (_, i) => start + i)).values()) {
            messages.push(message);
            count += Number(isReplayHistoryMessage(message));
          }
          yield;
        }
        if (count !== checkpoint.history_floor) throw new ConversationIntegrityError("Checkpoint/index boundary changed");
      } else if (summary.instructions.length) {
        for (const message of this.verifiedMessages(id, summary.instructions).values()) {
          if (message.role !== "system_instructions") throw new ConversationIntegrityError("Checkpoint instruction index changed");
          instructions.push(message);
        }
        instructionRows = instructions.length;
        yield;
      }
      const baseHash = hash.copy();
      let tailRows = 0;
      for (let start = floor; start < row.stored_message_count; start += 128) {
        const end = Math.min(start + 128, row.stored_message_count);
        this.ahead?.messages(id, start, end, row.stored_message_count);
        const verified = this.verifiedMessages(id, Array.from({ length: end - start }, (_, index) => start + index));
        for (const message of verified.values()) {
          if (isReplayHistoryMessage(message)) {
            if (count >= anchor.historyCount) updateCheckpointTailHash(hash, message);
            count++;
          }
          // Legacy checkpoints carried rewindable replay after compaction.
          // Their saved user cursor is checksum-verified with the bounded row.
          if (count <= anchor.historyCount && message.contextCheckpoint) {
            hashes.set(message.contextCheckpoint.transcriptHistoryCount, message.contextCheckpoint.transcriptPrefixHash);
          }
          if (count > anchor.historyCount) hashes.set(count, hash.copy().digest("hex").slice(0, 24));
          messages.push(message); tailRows++;
        }
        yield;
      }
      if (!isValidActiveContextEnvelope(active, count)) throw new ConversationIntegrityError("Checkpoint envelope is invalid");
      hashes.set(anchor.historyCount, anchor.hash);
      const window = {
        handle, conversationId: id, path: this.path, prefixSequence: full ? 0 : floor,
        prefixHistoryCount: full ? 0 : checkpoint.history_floor,
        prefixHash: anchor.hash, archivedBytes: full ? 0 : checkpoint.archived_bytes, hashAnchor: anchor,
        ...(full ? {} : { sparse: { userCount: summary.userCount, messageCount: summary.messageCount, instructions } }),
      };
      // The result crosses a structured-clone boundary. Bind/freeze identities
      // once, at foreground adoption, rather than doing the same O(header count)
      // work here on identities that will immediately be discarded.
      return {
        result: {
          conversation: conversationOf(row, messages, active),
          generation:row.storage_generation,validatedActiveContext:true,hashes:[...hashes],window,
          archivedTitleContext:JSON.parse(checkpoint.title_context_json),readRevision:this.runtimeCacheToken(id) ?? undefined,
          loadDiagnostics:{cacheHit:false,archiveRowsRead:full?messages.length:tailRows+instructionRows,archivedBodiesRead:full?floor:instructionRows,archivedHeadersRead:0,loaded:"whole"},...(full?{}:this.leaveLoadStart(row,floor,messages)),
          receipt: this.unwindReceipt(id),
        },
        baseHash, tailHash: hash, prefixHashes:[...hashes].filter(([n])=>n<=anchor.historyCount),
      };
    } finally { this.db.exec("ROLLBACK"); }
  }

  /**
   * Seeking in a WITHOUT ROWID table can read a whole image just to find
   * that it belongs to a different sequence. For long reads, use the narrow
   * indexes to rule out empty batches within this one SQLite snapshot.
   * Include every alias. If the list is incomplete, check every batch.
   */
  private sparseBlobSequences(id: string): ReadonlySet<number> | undefined {
    const limit = 64;
    const rows = this.db.query<{ message_sequence: number }, [string, string, number]>(`
      SELECT message_sequence FROM message_blobs WHERE conversation_id=?
      UNION ALL SELECT message_sequence FROM message_blob_aliases WHERE conversation_id=?
      LIMIT ?
    `).all(id, id, limit + 1);
    if (rows.length > limit || rows.some(row => !Number.isSafeInteger(row.message_sequence))) return;
    return new Set(rows.map(row => row.message_sequence));
  }

  /** The messages at these sequences, given in ascending order. */
  private verifiedMessages(id: string, sequences: readonly number[], blobSequences?: ReadonlySet<number>): Map<number, StoredMessage> {
    const result = new Map<number,StoredMessage>();
    for (let offset=0;offset<sequences.length;offset+=128) {
      const batch=sequences.slice(offset,offset+128);
      // Consecutive ones as a range: SQLite looks up each member of a list from the top of the tree.
      const range=batch.at(-1)!-batch[0]===batch.length-1;
      const within=range?"BETWEEN ? AND ?":`IN (${sqlPlaceholders(batch.length)})`;
      const values=(range?[batch[0],batch.at(-1)!]:batch).map(String);
      const rows=this.db.query<MessageRow,string[]>(`
        SELECT m.*,i.envelope_hash FROM messages m LEFT JOIN message_integrity i
        ON i.conversation_id=m.conversation_id AND i.sequence=m.sequence
        WHERE m.conversation_id=? AND m.sequence ${within} ORDER BY m.sequence
      `).all(id,...values);
      if (rows.length!==batch.length) throw new ConversationIntegrityError("Requested archive chunk is missing rows");
      const blobs = blobSequences && !rows.some(row => blobSequences.has(row.sequence)) ? [] : this.db.query<MessageBlobRow,string[]>(`
        SELECT * FROM resolved_message_blobs WHERE conversation_id=? AND message_sequence ${within}
        ORDER BY message_sequence,kind,ordinal
      `).all(id,...values);
      const grouped = Map.groupBy(blobs, blob => blob.message_sequence);
      for(const item of rows)result.set(item.sequence,this.verifyMessage(item,grouped.get(item.sequence)??[]));
    }
    return result;
  }

  /** Charge earlier rows too, before reading their bodies into the worker. */
  private fitsRecentPrefetch(id: string, sequences: readonly number[], budget?: RecentPrefetchBudget): boolean {
    if (!budget || !sequences.length) return true;
    const size = this.db.query<{ content_bytes: number }, [string, number]>(
      "SELECT content_bytes FROM messages WHERE conversation_id=? AND sequence=?",
    );
    for (const sequence of sequences) {
      const row = size.get(id, sequence);
      if (!row || row.content_bytes < 0 || row.content_bytes > budget.remaining) return false;
      budget.remaining -= row.content_bytes;
    }
    return true;
  }

  /** The newest prompt a short load could begin at: enough rows after it, and all rows from `floor` on are in use. */
  private promptToBeginAt(row: ConversationRow, floor: number): number | null {
    return this.db.query<{ sequence: number }, [string, number, number]>(`
      SELECT sequence FROM messages WHERE conversation_id=? AND is_real_user=1 AND sequence>? AND sequence<=?
      ORDER BY sequence DESC LIMIT 1
    `).get(row.id, floor, row.stored_message_count - SHORT_LOAD_ROWS)?.sequence ?? null;
  }

  private messageChecksum(id: string, sequence: number): string | null {
    return this.db.query<{ envelope_hash: string }, [string, number]>(
      "SELECT envelope_hash FROM message_integrity WHERE conversation_id=? AND sequence=?",
    ).get(id, sequence)?.envelope_hash ?? null;
  }

  /** Whether the count and hash stored with a prompt are of the rows now before it. */
  private countsRowsBefore({ contextCheckpoint }: StoredMessage, id: string, sequence: number): boolean {
    if (!contextCheckpoint || !/^[0-9a-f]{24}$/.test(contextCheckpoint.transcriptPrefixHash ?? "")) return false;
    this.ahead?.countBefore(id, sequence, "replay");
    return contextCheckpoint.transcriptHistoryCount === this.db.query<{ n: number }, [string, number]>(
      "SELECT COUNT(*) AS n FROM messages WHERE conversation_id=? AND is_replay_history=1 AND sequence<?",
    ).get(id, sequence)!.n;
  }

  /**
   * Where a load of this chat may begin instead of at `floor`: at a recent
   * prompt whose record of the older rows it needs still holds (load-start.ts),
   * with those rows. Otherwise why not.
   */
  private loadStart(row: ConversationRow, floor: number, budget?: RecentPrefetchBudget): { prompt: StoredMessage; start: ConversationLoadStart; older: Map<number, StoredMessage> } | string {
    if (row.provider !== "anthropic") return "other provider";
    if (row.stored_message_count - floor < SHORT_LOAD_MIN_ROWS) return "small chat";
    const newest = this.promptToBeginAt(row, floor);
    if (newest === null) return "no prompt to begin at";
    if (budget) {
      // Bound the size check itself when one turn spans the whole archive.
      if (row.stored_message_count - newest > SHORT_LOAD_MIN_ROWS) return "oversize recent part";
      const { bytes } = this.db.query<{ bytes: number }, [string, number]>(
        "SELECT SUM(content_bytes) AS bytes FROM messages WHERE conversation_id=? AND sequence>=?",
      ).get(row.id, newest)!;
      if (bytes < 0 || bytes > budget.remaining) return "oversize recent part";
      budget.remaining -= bytes;
    }
    const check = (sequence: number, prompt: StoredMessage, left?: LeftLoadStart) => {
      const checkpoint = prompt.contextCheckpoint, found = left?.start ?? checkpoint?.loadStart;
      if (!found || !checkpoint) return "no field yet";
      const start = storedLoadStart(found, sequence);
      if (!start || !isRealUserMessage(prompt) || (left && left.prompt !== this.messageChecksum(row.id, sequence))
          || !this.countsRowsBefore(prompt, row.id, sequence)) return "rows moved";
      const needed = [...start.instructions, ...start.notices].sort((a, b) => a - b);
      if (!this.fitsRecentPrefetch(row.id, needed, budget)) return "oversize earlier rows";
      const older = this.verifiedMessages(row.id, needed);
      return matchesLoadStart(start, older) ? { prompt, start, older } : "older rows changed";
    };
    try {
      const prompt = this.verifiedMessages(row.id, [newest]).get(newest)!;
      const recorded = check(newest, prompt);
      if (typeof recorded !== "string") return recorded;
      const left = parseLeftLoadStart(this.metadata(LOAD_START_KEY + row.id));
      if (!left || left.start.sequence <= floor || left.start.sequence > newest) return recorded;
      const sequence = left.start.sequence;
      // A legacy record can name the same prompt. Earlier starts were not sized.
      if (budget && sequence !== newest) return recorded;
      const fromLeft = check(sequence, sequence === newest ? prompt : this.verifiedMessages(row.id, [sequence]).get(sequence)!, left);
      return typeof fromLeft === "string" ? recorded : fromLeft;
    } catch (error) {
      if (error instanceof ConversationIntegrityError) return "older rows unreadable";
      throw error;
    }
  }

  /** After a load read every row from `floor` on: where the next may begin, unless prompts already say so. */
  private leaveLoadStart(row: ConversationRow, floor: number, messages: readonly StoredMessage[]): { leftLoadStart?: LeftLoadStart } {
    if (typeof this.loadStart(row, floor) !== "string") return {};
    const sequence = row.provider === "anthropic" && row.stored_message_count - floor >= SHORT_LOAD_MIN_ROWS ? this.promptToBeginAt(row, floor) : null;
    const prompt = sequence === null || !this.countsRowsBefore(messages[sequence - floor]!, row.id, sequence) ? null : this.messageChecksum(row.id, sequence);
    return sequence === null || !prompt ? {} : { leftLoadStart: { start: loadStartAt(messages, sequence - floor, floor), prompt } };
  }

  saveLoadStart(id: string, left: LeftLoadStart): void {
    this.db.transaction(() => { if (this.row(id)) this.setMetadata(LOAD_START_KEY + id, JSON.stringify(left)); })();
  }

  /**
   * The recent part of a long Claude chat: from a prompt on, with the few older
   * rows a turn looks for (load-start.ts). Its hashes go on from the one stored
   * with that prompt. Answers why when all rows in use have to be read.
   */
  private *readRecentWindow(id: string, handle: string, limit?: number): Generator<void, RuntimeWindowRead | null | string> {
    this.db.exec("BEGIN");
    try {
      const row = this.row(id);
      if (!row) return null;
      // The fallback reader verifies the checkpoint. Do not read, hash and
      // parse its entire payload here when no recent session can be used.
      if (row.provider !== "anthropic") return "other provider";
      if (row.stored_message_count < SHORT_LOAD_MIN_ROWS) return "small chat";
      let budget: RecentPrefetchBudget | undefined;
      if (limit !== undefined) {
        const meta = this.db.query<{ bytes: number }, [string]>(`
          SELECT octet_length(a.payload_json) AS bytes FROM active_contexts a
          JOIN checkpoint_integrity i ON i.conversation_id=a.conversation_id
          WHERE a.conversation_id=? AND i.sequence_floor>0
        `).get(id);
        if (!meta || meta.bytes > limit) return null;
        budget = { remaining: limit - meta.bytes };
      }
      const checkpoint = this.verifiedCheckpoint(id);
      const covered = checkpoint ? this.checkpointDescriptor(checkpoint, row) : null;
      const floor = covered?.floor ?? 0;
      const found = this.loadStart(row, floor, budget);
      if (typeof found === "string") return found;
      const begin = found.start.sequence;
      const { transcriptHistoryCount: historyCount, transcriptPrefixHash } = found.prompt.contextCheckpoint!;
      if (covered && covered.anchor.historyCount > historyCount) return "checkpoint of an older kind";
      yield;
      const anchor: CheckpointHashAnchor = { historyCount, hash: transcriptPrefixHash };
      const blobSequences = this.sparseBlobSequences(id);
      const hash = checkpointTailHasher(anchor), baseHash = hash.copy();
      const hashes = new Map<number, string>([[anchor.historyCount, anchor.hash]]);
      if (covered) {
        hashes.set(covered.anchor.historyCount, covered.anchor.hash);
        if (covered.active.compactionHistoryCount !== undefined) hashes.set(covered.active.compactionHistoryCount, covered.active.compactionPrefixHash);
      }
      const prefixHashes = [...hashes];
      const messages: StoredMessage[] = [];
      let count = historyCount;
      const append = (message: StoredMessage) => {
        if (isReplayHistoryMessage(message)) { updateCheckpointTailHash(hash, message); count++; }
        hashes.set(count, hash.copy().digest("hex").slice(0, 24));
        messages.push(message);
      };
      // loadStart already verified the first prompt, including any image
      // payloads, in this same transaction. Keep the batch boundaries.
      append(found.prompt);
      for (let start = begin; start < row.stored_message_count; start += 128) {
        const from = start === begin ? begin + 1 : start, end = Math.min(start + 128, row.stored_message_count);
        this.ahead?.messages(id, from, end, row.stored_message_count);
        const batch = this.verifiedMessages(id, Array.from({ length: end - from }, (_, index) => from + index), blobSequences);
        for (const message of batch.values()) append(message);
        yield;
      }
      if (!messages.some(message => message.providerData?.anthropic)) return "no session in the recent part";
      const divider = (message: StoredMessage) => message.metadata?.kind === "context_compaction_finished";
      if (!covered && (messages.some(divider) || [...found.older.values()].some(divider))) return "checkpoint missing";
      if (covered && !isValidActiveContextEnvelope(covered.active, count)) throw new ConversationIntegrityError("Checkpoint envelope is invalid");
      // A checkpoint says itself which rows before it still apply.
      const covers = new Set(covered?.summary.instructions), instructions = found.start.instructions.filter((sequence: number) => sequence >= floor);
      if (!this.fitsRecentPrefetch(id, [...covers], budget)) return null;
      const older = this.verifiedMessages(id, [...covers], blobSequences);
      for (const sequence of instructions) older.set(sequence, found.older.get(sequence)!);
      const notices = new Map([...found.older].filter(([sequence]) => sequence >= floor && found.start.notices.includes(sequence)));
      const prefix = this.beforeRecentWindow(id, floor, begin, checkpoint, blobSequences, budget);
      if (!prefix) return null;
      const { archivedTitleContext, userCount, archivedBytes } = prefix;
      const window = {
        handle, conversationId: id, path: this.path, prefixSequence: begin, prefixHistoryCount: historyCount,
        prefixHash: anchor.hash, archivedBytes, hashAnchor: anchor,
        sparse: {
          userCount, messageCount: row.message_count - countConversationMessages(messages), instructions: [...older.values()],
          recent: { instructions, notices, hasCheckpoint: covered !== null },
        },
      };
      return {
        result: {
          conversation: conversationOf(row, messages, covered?.active),
          generation: row.storage_generation, validatedActiveContext: covered !== null, hashes: [...hashes], window, archivedTitleContext,
          readRevision: this.runtimeCacheToken(id) ?? undefined,
          loadDiagnostics: { cacheHit: false, archiveRowsRead: messages.length + older.size + notices.size, loaded: "short" },
          receipt: this.unwindReceipt(id),
        },
        baseHash, tailHash: hash, prefixHashes,
      };
    } finally { this.db.exec("ROLLBACK"); }
  }

  /** What a recent window needs to know of the rows before it, besides its record. */
  private beforeRecentWindow(id: string, floor: number, begin: number, checkpoint: CheckpointReceipt | null,
      blobSequences?: ReadonlySet<number>, budget?: RecentPrefetchBudget) {
    this.ahead?.countBefore(id, begin, "user");
    const archivedTitleContext: string[] = checkpoint ? JSON.parse(checkpoint.title_context_json) : [];
    let remaining = MAX_TITLE_CONTEXT_CHARS - archivedTitleContext.reduce((sum, text) => sum + text.length, 0);
    for (let from = floor; remaining > 0;) {
      const next = this.db.query<{ sequence: number }, [string, number, number]>(
        "SELECT sequence FROM messages WHERE conversation_id=? AND is_real_user=1 AND sequence>=? AND sequence<? ORDER BY sequence LIMIT 8",
      ).all(id, from, begin).map(row => row.sequence);
      if (!next.length) break;
      if (!this.fitsRecentPrefetch(id, next, budget)) return null;
      for (const message of this.verifiedMessages(id, next, blobSequences).values()) {
        const text = remaining > 0 ? titleUserText(message.content) : "";
        if (text) { archivedTitleContext.push(text.slice(0, remaining)); remaining -= text.length; }
      }
      from = next.at(-1)! + 1;
    }
    const userCount = this.db.query<{ n: number }, [string, number]>(
      "SELECT COUNT(*) AS n FROM messages WHERE conversation_id=? AND is_real_user=1 AND sequence<?",
    ).get(id, begin)!.n;
    const { bytes } = this.db.query<{ bytes: number }, [string, string, number]>(`
      SELECT (SELECT content_bytes FROM conversations WHERE id=?)
        - (SELECT COALESCE(SUM(content_bytes),0) FROM messages WHERE conversation_id=? AND sequence>=?) AS bytes
    `).get(id, id, begin)!;
    return { archivedTitleContext, userCount, archivedBytes: Math.max(0, bytes) };
  }

  private unwindReceipt(id: string): PersistedUnwindReceipt | null {
    const receipt = this.db.query<{ operation_id: string; user_message_index: number; history_total_entries: number }, [string]>(
      "SELECT operation_id, user_message_index, history_total_entries FROM unwind_receipts WHERE conversation_id=?",
    ).get(id);
    return receipt ? {
      operationId: receipt.operation_id, userMessageIndex: receipt.user_message_index, historyTotalEntries: receipt.history_total_entries,
    } : null;
  }

  private *readFullRuntimeWindow(id: string, handle: string, full = false, normalize = false): Generator<void, RuntimeWindowRead | null> {
    this.db.exec("BEGIN");
    let snapshotOpen = true;
    try {
      const row = this.row(id);
      if (!row) return null;
      const activeRow = this.db.query<{ payload_json: string }, [string]>(
        "SELECT payload_json FROM active_contexts WHERE conversation_id=?",
      ).get(id);
      const active = activeRow ? JSON.parse(activeRow.payload_json) as Conversation["activeContext"] : null;
      let prefixSequence = 0;
      if (full) {
        // Explicit rewrites need real canonical rows, but still parse and hash
        // them here and carry a zero-header worker proof to the foreground.
      } else if (active) {
        const legacyDivider = active.compactionHistoryCount === undefined
          ? this.db.query<{ sequence: number }, [string, number]>(`
              SELECT sequence FROM messages WHERE conversation_id=? AND role='system'
              AND json_extract(metadata_json, '$.kind')='context_compaction_finished'
              AND json_extract(metadata_json, '$.startedAt')=? LIMIT 1
            `).get(id, active.compactedAt) : null;
        const cursor = active.compactionHistoryCount ?? (legacyDivider
          ? this.db.query<{ count: number }, [string, number]>(`
              SELECT COUNT(*) AS count FROM messages
              WHERE conversation_id=? AND is_replay_history=1 AND sequence<?
            `).get(id, legacyDivider.sequence)!.count : 0);
        if (Number.isSafeInteger(cursor) && cursor > 0) {
          const boundary = this.db.query<{ sequence: number }, [string, number]>(`
            SELECT sequence FROM messages WHERE conversation_id=? AND is_replay_history=1
            ORDER BY sequence LIMIT 1 OFFSET ?
          `).get(id, cursor - 1)?.sequence ?? row.stored_message_count;
          // A compaction divider flushes the display's open AI group, even in a
          // single enormous user turn. Prefer that bounded indexing boundary.
          const divider = this.db.query<{ sequence: number }, [string, number, number]>(`
            SELECT sequence FROM messages WHERE conversation_id=? AND role='system'
            AND json_extract(metadata_json, '$.kind')='context_compaction_finished'
            AND json_extract(metadata_json, '$.startedAt')=? AND sequence>?
            ORDER BY sequence DESC LIMIT 1
          `).get(id, active.compactedAt, boundary);
          prefixSequence = divider?.sequence ?? this.db.query<{ sequence: number }, [string, number]>(`
            SELECT sequence FROM messages WHERE conversation_id=? AND is_real_user=1 AND sequence<=?
            ORDER BY sequence DESC LIMIT 1
          `).get(id, boundary)?.sequence ?? 0;
        }
      }
      const messages: StoredMessage[] = [];
      const archivedTitleContext: string[] = [];
      let titleRemaining = MAX_TITLE_CONTEXT_CHARS;
      const hashes = new Map<number, string>();
      const hash = createHash("sha256");
      let historyCount = 0, prefixHistoryCount = 0;
      let baseHash = hash.copy();
      // The end of one message is also the start of the next. UI-only
      // entries advance neither the replay count nor the hasher.
      const rememberBoundary = () => {
        if (!hashes.has(historyCount)) hashes.set(historyCount, hash.copy().digest("hex").slice(0, 24));
      };
      rememberBoundary();
      for (let start = 0; start < row.stored_message_count; start += 128) {
        const end = Math.min(row.stored_message_count, start + 128);
        this.ahead?.messages(id, start, end, row.stored_message_count);
        const rows = this.db.query<MessageRow, [string, number, number]>(`
          SELECT m.*, i.envelope_hash FROM messages m LEFT JOIN message_integrity i
          ON i.conversation_id=m.conversation_id AND i.sequence=m.sequence
          WHERE m.conversation_id=? AND m.sequence>=? AND m.sequence<? ORDER BY m.sequence
        `).all(id, start, end);
        const blobs = this.db.query<MessageBlobRow, [string, number, number]>(`
          SELECT message_sequence, ordinal, kind, payload_json,content_hash FROM resolved_message_blobs
          WHERE conversation_id=? AND message_sequence>=? AND message_sequence<?
          ORDER BY message_sequence, kind, ordinal
        `).all(id, start, end);
        if (rows.length !== end-start || rows.some((row, offset) => row.sequence !== start + offset)) {
          throw new Error(`Non-contiguous archive for ${id}`);
        }
        const grouped = Map.groupBy(blobs, blob => blob.message_sequence);
        for (const messageRow of rows) {
          const sequence = messageRow.sequence;
          const messageBlobs = grouped.get(sequence) ?? [];
          const archived = sequence < prefixSequence
            ? archiveRow(messageRow, messageBlobs, titleRemaining > 0,
                !normalize && isReplayHistoryMessage({ role: messageRow.role, content: "", metadata: parseOptional(messageRow.metadata_json) })
                  && Number.isSafeInteger(active?.transcriptHistoryCount) && historyCount < active!.transcriptHistoryCount,
                normalize) : null;
          const message = archived?.message ?? this.verifyMessage(messageRow, messageBlobs);
          if (!full && !active && message.metadata?.kind === CONTEXT_COMPACTION_FINISHED_KIND) {
            throw new ConversationIntegrityError("Compaction checkpoint is missing");
          }
          if (sequence === prefixSequence) {
            baseHash = hash.copy();
            prefixHistoryCount = historyCount;
          }
          if (isRealUserMessage(message) || sequence >= prefixSequence) rememberBoundary();
          if (isReplayHistoryMessage(message)) {
            if (archived) updateCanonicalArchiveHash(hash, messageRow, archived.parts, archived.providerJson);
            else updateCheckpointTailHash(hash, message);
            historyCount++;
          }
          if (sequence >= prefixSequence
              || historyCount === active?.transcriptHistoryCount
              || historyCount === active?.compactionHistoryCount) {
            rememberBoundary();
          }
          if (sequence < prefixSequence) {
            if (titleRemaining > 0 && isRealUserMessage(message)) {
              const text = titleUserText(message.content);
              if (text) { archivedTitleContext.push(text.slice(0, titleRemaining)); titleRemaining -= text.length; }
            }
            const header: StoredMessage = {
              role: message.role,
              content: message.role === "system_instructions" ? message.content
                : isToolResultMessage(message)
                  ? [{ type: "tool_result", tool_use_id: "", content: "" }] : "",
              metadata: message.metadata,
              ...(message.contextCheckpoint ? { contextCheckpoint: message.contextCheckpoint } : {}),
            };
            messages.push(header);
          } else messages.push(message);
        }
        yield;
      }
      if (prefixSequence === row.stored_message_count) {
        baseHash = hash.copy();
        prefixHistoryCount = historyCount;
      }
      rememberBoundary();
      const window = {
        handle, conversationId: id, path: this.path, prefixSequence, prefixHistoryCount,
        prefixHash: baseHash.copy().digest("hex").slice(0, 24),
        archivedBytes: this.db.query<{ bytes: number }, [string, number]>(`
          SELECT COALESCE(SUM(content_bytes), 0) AS bytes FROM messages WHERE conversation_id=? AND sequence<?
        `).get(id, prefixSequence)!.bytes,
      };
      const boundaries = [...hashes];
      // Validating a checkpoint needs a bound proof here. Otherwise the
      // load worker can send the hashes directly: adoption binds them to
      // the foreground objects, which are all copies.
      if (active || !this.transferRuntimeReads) adoptArchiveWindow(messages, window, boundaries);
      const valid = active == null || isValidActiveContextCached(active, messages);
      if (active && !valid && !normalize && !full) {
        // Raw fragments are trusted only after the checkpoint hashes validate.
        // Preserve legacy canonical JSON semantics (whitespace/number formatting,
        // etc.) and fail-closed corruption behavior via the original slow path.
        this.db.exec("ROLLBACK"); snapshotOpen = false;
        return yield* this.readFullRuntimeWindow(id, handle, full, true);
      }
      const conversation = { ...conversationOf(row, messages, active), ...(valid ? {} : { lastContextTokens: null }) };
      return {
        result: {
          conversation, generation: row.storage_generation, hashes: boundaries, archivedTitleContext,
          validatedActiveContext: active != null && valid,
          readRevision: this.runtimeCacheToken(id)!,
          window,
          loadDiagnostics: { cacheHit: false, archiveRowsRead: messages.length, loaded: "whole" },
          ...(prefixSequence === 0 ? this.leaveLoadStart(row, 0, messages) : {}),
          receipt: this.unwindReceipt(id),
        },
        baseHash,
        tailHash: hash,
        prefixHashes: boundaries.filter(([count]) => count <= prefixHistoryCount),
      };
    } finally {
      if (snapshotOpen) this.db.exec("ROLLBACK"); // release on success, failure or cancellation
    }
  }

  /** Install worker-owned read state only if its durable generation still exists. */
  adoptLoadedConversation(result: ConversationLoadResult, includeDeleted = false): boolean {
    const conv = result.conversation;
    const row = this.counters(conv.id, includeDeleted);
    if (!row || row.storage_generation !== result.generation
        || row.stored_message_count !== (result.window?.sparse ? result.window.prefixSequence : 0) + conv.messages.length
        || (result.readRevision && result.readRevision !== this.runtimeCacheToken(conv.id))) return false;
    const arrived = result.arrived ?? new ArrivedMessages().add(conv.messages);
    const hashes = result.window ? adoptArchiveWindow(conv.messages, result.window, result.hashes) : new Map(result.hashes);
    if (result.validatedActiveContext && conv.activeContext) {
      freezeArchiveCheckpoint(conv.activeContext);
      const userHashes = new WeakMap<StoredMessage, string>();
      const before = result.window?.sparse ? result.window.prefixHistoryCount : 0;
      for (const [prompt, replayedBefore] of arrived.prompts) {
        const hash = hashes.get(before + replayedBefore);
        if (hash) userHashes.set(prompt, hash);
      }
      // Transfer the worker's successful structural/integrity result, bound to
      // the exact adopted references. Do not repeat archive validation in IPC.
      rememberValidatedActiveContext(conv.activeContext, conv.messages, userHashes);
    }
    if (result.archivedTitleContext) setArchivedTitleContext(conv, result.archivedTitleContext);
    this.loaded.set(conv, {
      messageOffset: messageSequenceOffset(conv.messages),
      generation: result.generation, messages: arrived.snapshots,
      activeContextRef: conv.activeContext, lastUnwindReceipt: result.receipt, readRevision: result.readRevision,
    });
    return true;
  }

  /** Restore a lost worker hash state from canonical bytes, never from row headers. */
  loadPrefixHash(id: string, sequenceCount: number) {
    return this.db.transaction(() => {
      const row = this.row(id);
      if (!row || sequenceCount > row.stored_message_count) throw new Error("Archived prefix no longer exists");
      const hash = createHash("sha256");
      let historyCount = 0;
      for (let start = 0; start < sequenceCount; start += 128) {
        const end = Math.min(start + 128, sequenceCount);
        const rows = this.db.query<MessageRow, [string, number, number]>(`
          SELECT * FROM messages WHERE conversation_id=? AND sequence>=? AND sequence<? ORDER BY sequence
        `).all(id, start, end);
        const blobs = this.db.query<MessageBlobRow, [string, number, number]>(`
          SELECT * FROM resolved_message_blobs
          WHERE conversation_id=? AND message_sequence>=? AND message_sequence<? ORDER BY message_sequence, kind, ordinal
        `).all(id, start, end);
        if (rows.length !== end - start || rows.some((row, offset) => row.sequence !== start + offset)) throw new Error("Archived prefix is non-contiguous");
        const grouped = Map.groupBy(blobs, blob => blob.message_sequence);
        for (const row of rows) {
          const archived = archiveRow(row, grouped.get(row.sequence) ?? [], false);
          if (!isReplayHistoryMessage(archived.message)) continue;
          updateCanonicalArchiveHash(hash, row, archived.parts, archived.providerJson);
          historyCount++;
        }
      }
      return { hash, historyCount };
    })();
  }

  /** Sequence is delivery order. A client's clock or the time a prompt
   * waited offline says nothing about the order of the preceding prompts.
   * Check likely receipts at the tail, then read older prompts forwards.
   * Chat replies search backwards throughout, stopping at the first match. */
  private findPrompt(
    id: string, match: string, params: SQLQueryBindings[], order: "first" | "last" | "any" | "descending" = "any",
    hints?: (sequences: number[]) => boolean,
  ): number | null {
    let before = Number.MAX_SAFE_INTEGER;
    const reverse = order === "descending";
    if (order !== "first" && !reverse) {
      const recent = 16;
      let count = 0;
      for (const row of this.iterateRows<{ sequence: number; found: number | null }, SQLQueryBindings[]>(`
        SELECT sequence, ${match} AS found FROM messages m INDEXED BY messages_page_idx
        WHERE conversation_id=? AND is_real_user=1 ORDER BY sequence DESC LIMIT ?
      `, ...params, id, recent)) {
        if (row.found) return row.sequence;
        before = row.sequence;
        count++;
      }
      if (count < recent || !before) return null;
    }
    const source = "FROM messages m INDEXED BY messages_page_idx WHERE conversation_id=? AND is_real_user=1"
      + (reverse ? "" : " AND sequence<?");
    const range = reverse ? [id] : [id, before], direction = reverse ? "DESC" : "ASC";
    let advance = this.ahead?.promptScan(id, before, reverse, hints);
    if (advance) {
      const start = performance.now();
      let seen = 0, last = null;
      for (const row of this.iterateRows<{ sequence: number; found: number | null }, SQLQueryBindings[]>(`
        SELECT sequence, CASE WHEN ${match} THEN 1 END AS found ${source} ORDER BY sequence ${direction}
      `, ...params, ...range)) {
        if (row.found) {
          if (order !== "last") return row.sequence;
          last = row.sequence;
        }
        // Keep a warm scan entirely in SQLite. On cold scans give early
        // matches 48 prompts before fetching a whole batch of leaves.
        if (++seen === 8 && performance.now() - start < 1) { advance = undefined; break; }
        if (seen >= 48) advance(row.sequence);
      }
      if (advance) return last;
    }
    if (order === "last") {
      return this.db.query<{ sequence: number | null }, SQLQueryBindings[]>(`
        SELECT max(CASE WHEN ${match} THEN sequence END) AS sequence ${source}
      `).get(...params, id, before)?.sequence ?? null;
    }
    return this.db.query<{ sequence: number }, SQLQueryBindings[]>(`
      SELECT sequence ${source} AND (${match}) ORDER BY sequence ${direction} LIMIT 1
    `).get(...range, ...params)?.sequence ?? null;
  }

  /** Whether a prompt has this metadata. With `role`, check messages of that role instead. */
  hasMessageMetadata(id: string, fields: Record<string, string | number | boolean>, { role }: MetadataSearch = {}): boolean {
    const entries = Object.entries(fields);
    if (!entries.length || entries.some(([field]) => !/^[a-zA-Z_][\w]*(\.[a-zA-Z_][\w]*)*$/.test(field))) {
      throw new Error("Invalid message metadata predicate");
    }
    const match = entries.map(() => "json_extract(metadata_json, ?) = ?").join(" AND ");
    const params = entries.flatMap(([field, value]) => [`$.${field}`, typeof value === "boolean" ? Number(value) : value]);
    return role
      ? this.db.query(`SELECT 1 FROM messages WHERE conversation_id=? AND role=? AND ${match} LIMIT 1`).get(id, role, ...params) != null
      : this.findPrompt(id, match, params) !== null;
  }

  updateIndexedGoalStatus(id: string, status: import("./messages").ConversationGoalStatus, reason?: string) {
    const row = this.row(id);
    const goal = row ? normalizeConversationGoal(parseOptional(row.goal_json)) : null;
    if (!goal) return null;
    applyGoalStatus(goal, status, reason);
    this.db.query("UPDATE conversations SET goal_json=?, storage_generation=storage_generation+1 WHERE id=? AND deleted_at IS NULL")
      .run(JSON.stringify(goal), id);
    return goal;
  }

  /** Presentation changes cannot require canonical archive hydration. */
  updateConversationPresentation(id: string, fields: { title?: string; marked?: boolean; muted?: boolean }): boolean {
    const entries = Object.entries(fields);
    if (!entries.length || entries.some(([key]) => !["title", "marked", "muted"].includes(key))) throw new Error("Invalid presentation patch");
    const loaded = this.loaded.byId(id);
    if (!this.updateChatColumns(id, fields, this.loaded.base(loaded))) return false;
    if (loaded) {
      Object.assign(loaded, fields);
      this.loaded.wroteColumns(loaded);
    }
    return true;
  }

  /** The generation of a conversation's stored row. */
  storedGeneration(id: string): number | null { return this.counters(id, true)?.storage_generation ?? null; }

  /** An older base still permits a targeted patch, but not a later save over someone else's changes. */
  updateChatColumns(id: string, fields: ChatColumns, base: ChatBase | null): boolean {
    return this.applyChatColumns(id, fields, base) !== null;
  }

  /** Only a patch on a current base can attest to the new revision. */
  applyChatColumns(id: string, fields: ChatColumns, base: ChatBase | null): ChatBase | null {
    const entries = Object.entries(fields);
    let written: WrittenChat | undefined;
    const generation = this.db.transaction(() => {
      const row = this.row(id);
      if (!row) return null;
      // A base ahead of storage depends on a refused save. Advancing the row
      // here would make the retry stale; it already includes these columns.
      if (base?.generation != null && base.generation > row.storage_generation) {
        throw new Error(`Stale conversation generation for ${id}: loaded=${base.generation}, current=${row.storage_generation}`);
      }
      const current = base !== null && this.staleReason(row, base) === null;
      this.db.query(`UPDATE conversations SET ${entries.map(([key]) => `${key}=?`).join(",")}, storage_generation=storage_generation+1 WHERE id=? AND deleted_at IS NULL`)
        .run(...entries.map(([, value]) => typeof value === "boolean" ? Number(value) : value!), id);
      const generation = row.storage_generation + 1;
      if (base) written = { generation, revision: base.revision ? this.runtimeCacheToken(id)! : undefined, ours: current };
      return generation;
    }).immediate();
    if (generation === null) return null;
    this.remember(id, written);
    return { generation, revision: written?.ours ? written.revision : undefined };
  }

  /** Check a reviewed prompt left behind by compaction. The sealed envelope
   * already binds its metadata and content hash, including any pasted images.
   * Only a legacy v1 fingerprint needs the actual body. */
  archivedPromptMatches(id: string, before: number, expected: NonNullable<UnwindConversationCommand["expectedLastUser"]>): boolean {
    const row = this.db.query<MessageRow, [string, number]>(`
      SELECT m.sequence,m.role,m.content_hash,m.metadata_json,m.provider_data_json,m.context_checkpoint_json,
             m.has_provider_data,m.has_context_checkpoint,m.is_real_user,m.is_replay_history,i.envelope_hash
      FROM messages m LEFT JOIN message_integrity i ON i.conversation_id=m.conversation_id AND i.sequence=m.sequence
      WHERE m.conversation_id=? AND m.is_real_user=1 AND m.sequence<? ORDER BY m.sequence DESC LIMIT 1
    `).get(id, before);
    if (!row?.content_hash || this.envelopeHash(row) !== row.envelope_hash) return false;
    const metadata = parseOptional<StoredMessage["metadata"]>(row.metadata_json);
    const { startedAt, messageId, fingerprint } = expected;
    if (startedAt !== undefined && startedAt !== metadata?.startedAt) return false;
    if (messageId !== undefined && messageId !== metadata?.messageId) return false;
    if (fingerprint === undefined || fingerprint === pagedUserFingerprintFromHash(row.content_hash)) return true;
    return typeof fingerprint === "string" && fingerprint.startsWith("page-v1:") && pagedUserFingerprintMatches(fingerprint, id, expected.index,
      this.verifiedMessages(id, [row.sequence]).get(row.sequence)!);
  }

  /** Search back from the archived boundary, stopping at the first exact call or result. */
  latestArchivedToolBlock(id: string, before: number, toolId: string, name: string): "tool_use" | "tool_result" | undefined {
    return this.db.query<{ kind: "tool_use" | "tool_result" }, [string, number, string, string, string, string]>(`
      SELECT CASE m.role WHEN 'assistant' THEN 'tool_use' ELSE 'tool_result' END AS kind
      FROM messages AS m
      WHERE m.conversation_id=? AND m.sequence<? AND (
        (m.role='user' AND EXISTS (
          SELECT 1 FROM tool_outputs AS o WHERE o.conversation_id=m.conversation_id
            AND o.message_sequence=m.sequence AND o.tool_call_id=?
        )) OR (m.role='assistant' AND instr(m.content_json, ?)>0 AND EXISTS (
          SELECT 1 FROM json_each(CASE WHEN json_type(m.content_json)='array' THEN m.content_json ELSE '[]' END) AS b
          WHERE json_extract(b.value, '$.type')='tool_use' AND json_extract(b.value, '$.id')=?
            AND json_extract(b.value, '$.name')=?
        ))
      )
      ORDER BY m.sequence DESC LIMIT 1
    `).get(id, before, toolId, JSON.stringify(toolId), toolId, name)?.kind;
  }

  hasToolBlock(id: string, type: "tool_use" | "tool_result", toolId: string, name?: string): boolean {
    if (type === "tool_result") return this.db.query(
      "SELECT 1 FROM tool_outputs WHERE conversation_id=? AND tool_call_id=? LIMIT 1",
    ).get(id, toolId) != null;
    // Usually among the newest messages. Older ones are read forwards, which a cold disk does ten times faster.
    const recent = Math.max(0, (this.row(id)?.stored_message_count ?? 0) - 512);
    return [">=? ORDER BY m.sequence DESC", "<? ORDER BY m.sequence"].some(range => this.db.query(`
      SELECT 1 FROM messages m, json_each(CASE WHEN json_type(m.content_json)='array' THEN m.content_json ELSE '[]' END) b
      WHERE m.conversation_id=? AND m.role='assistant' AND instr(m.content_json, ?)>0
      AND json_extract(b.value, '$.type')='tool_use' AND json_extract(b.value, '$.id')=?
      AND (? IS NULL OR json_extract(b.value, '$.name')=?) AND m.sequence${range} LIMIT 1
    `).get(id, JSON.stringify(toolId), toolId, name ?? null, name ?? null, recent) != null);
  }

  hasUserTask(id: string, startedAt: number, task: string): boolean {
    return this.findPrompt(id, `json_extract(metadata_json, '$.startedAt')=?
      AND (json_extract(content_json, '$')=? OR EXISTS (
        SELECT 1 FROM json_each(CASE WHEN json_type(m.content_json)='array' THEN m.content_json ELSE '[]' END) b
        WHERE json_extract(b.value, '$.type')='text' AND json_extract(b.value, '$.text')=?
      ))`, [startedAt, task, task]) !== null;
  }

  completedTaskText(id: string, startedAt: number, notificationId?: string): string[] | null {
    return this.completedTaskReply(id, startedAt, notificationId)?.text ?? null;
  }

  completedTaskReply(id: string, startedAt: number, notificationId?: string): TaskReply | null {
    const match = "json_extract(metadata_json, '$.startedAt')=?";
    const prompt = this.findPrompt(id, match, [startedAt], "last");
    if (prompt === null) return null;
    type Answer = { sequence: number; content_json: string; metadata_json: string };
    let row = this.db.query<Answer, [string, number, number, string | null]>(`
      SELECT sequence, content_json, metadata_json FROM messages WHERE conversation_id=? AND sequence>? AND role='assistant'
      AND (json_extract(metadata_json, '$.startedAt')=? OR json_extract(metadata_json, '$.subagentTaskResult')=?)
      AND json_extract(metadata_json, '$.endedAt') IS NOT NULL
      ORDER BY sequence DESC LIMIT 1
    `).get(id, prompt, startedAt, notificationId ?? null);
    if (notificationId !== undefined && (!row || JSON.parse(row.metadata_json)?.subagentTaskResult !== notificationId)) {
      // The newest same-time prompt could belong to the owner. Only allow
      // an exact task marker to reach back across that prompt.
      const earliest = this.findPrompt(id, match, [startedAt], "first");
      if (earliest !== null && (row || earliest !== prompt)) {
        row = this.db.query<Answer, [string, number, string]>(`
          SELECT sequence, content_json, metadata_json FROM messages WHERE conversation_id=? AND sequence>? AND role='assistant'
          AND json_extract(metadata_json, '$.subagentTaskResult')=? AND json_extract(metadata_json, '$.endedAt') IS NOT NULL
          ORDER BY sequence DESC LIMIT 1
        `).get(id, earliest, notificationId) ?? row;
      }
    }
    if (!row) return null;
    const next = this.db.query<{ sequence: number }, [string, number]>(`
      SELECT sequence FROM messages WHERE conversation_id=? AND sequence>? AND is_real_user=1 ORDER BY sequence LIMIT 1
    `).get(id, row.sequence);
    if (this.db.query(`
      SELECT 1 FROM messages WHERE conversation_id=? AND sequence>? AND sequence<? AND role='system'
      AND json_type(content_json)='text' AND substr(json_extract(content_json, '$'), 1, 1)='✗' LIMIT 1
    `).get(id, row.sequence, next?.sequence ?? Number.MAX_SAFE_INTEGER)) return null;
    return taskReply(JSON.parse(row.content_json), JSON.parse(row.metadata_json), next !== null, notificationId);
  }

  /** ownerChatPrompt assigns a chat id only to direct owner prompts. */
  hasOwnerChatPrompt(id: string): boolean {
    return this.findPrompt(id, "json_extract(metadata_json,'$.messageId') <> '' AND json_extract(metadata_json,'$.automation') IS NULL", []) !== null;
  }

  /** The prompt or sent message with this chat id among all stored: two kinds of rows that are few (findChatTarget). */
  findChatMessage(id: string, chatId: string): StoredMessage | null {
    let hints = this.ahead?.messageHints(id);
    const prompt = this.findPrompt(id, "json_extract(metadata_json,'$.messageId')=?", [chatId], "descending", hints);
    const total = this.counters(id)?.stored_message_count ?? 0;
    // Sent messages occupy gaps in the replay index. Keep those gaps
    // instead of allocating the entire history as both an array and a set.
    try { this.ahead?.countBefore(id, total, "replay"); }
    catch { /* A stale file hint must not prevent the SQLite read. */ }
    const shown: number[] = [];
    let next = 0;
    for (const { sequence } of this.iterateRows<{ sequence: number }, [string]>(
      "SELECT sequence FROM messages WHERE conversation_id=? AND is_replay_history=1 ORDER BY sequence", id,
    )) {
      while (next < sequence && next < total) shown.push(next++);
      next = sequence + 1;
    }
    while (next < total) shown.push(next++);
    let sent = -1;
    // Check a small batch before speculating. The earlier prompt
    // scan may already have brought these messages into memory.
    const clock = performance.now();
    for (let start = 0; start < shown.length;) {
      const batch = shown.slice(start, start + (!start && hints && shown.length > 32 ? 16 : 128));
      if (start === 16 && performance.now() - clock < 1) hints = undefined;
      if (start && hints && !hints(batch)) hints = undefined;
      start += batch.length;
      for (const { sequence } of this.db.query<{ sequence: number }, string[]>(`
        SELECT sequence FROM messages WHERE conversation_id=? AND sequence IN (${sqlPlaceholders(batch.length)})
        AND role='system' AND json_extract(metadata_json,'$.sent.id')=?
      `).all(id, ...batch.map(String), chatId)) sent = Math.max(sent, sequence);
    }
    const sequence = Math.max(sent, prompt ?? -1);
    return sequence < 0 ? null : this.verifiedMessages(id, [sequence]).get(sequence)!;
  }

  /** The base64 of a chat's pasted image, newest first; null when it has none with this id. */
  findImage(id: string, imageId: string): string | null {
    if (!this.row(id)) return null;
    // By name: SQLite would take the primary key and read past every tool result of the chat.
    const images = this.db.query<{ sequence: number; ordinal: number }, [string, string]>(`
      SELECT message_sequence AS sequence, ordinal FROM message_blobs INDEXED BY message_blobs_lookup_idx WHERE conversation_id=? AND kind='image'
      UNION ALL
      SELECT message_sequence, ordinal FROM message_blob_aliases INDEXED BY message_blob_aliases_lookup_idx WHERE conversation_id=? AND kind='image'
      ORDER BY 1 DESC, 2
    `).all(id, id);
    for (const { sequence, ordinal } of images) {
      const blob = this.db.query<{ payload_json: string; content_hash: string }, [string, number, number]>(`
        SELECT payload_json, content_hash FROM resolved_message_blobs WHERE conversation_id=? AND message_sequence=? AND kind='image' AND ordinal=?
      `).get(id, sequence, ordinal);
      if (!blob || integritySha(blob.payload_json) !== blob.content_hash) continue;
      const { value } = JSON.parse(blob.payload_json) as { value: unknown };
      if (typeof value === "string" && imageIdForBytes(Buffer.from(value, "base64")) === imageId) return value;
    }
    return null;
  }

  loadAllConversations(): Conversation[] {
    return this.listSummaries().map((summary) => this.load(summary.id)).filter((conv): conv is Conversation => conv !== null);
  }

  /**
   * Compacted copies contain only a verified checkpoint and its actual tail;
   * neither loading nor writing them visits superseded archive rows. Ordinary
   * conversations still use SQL/copy-on-write blobs for their complete history.
   * Clone state and sidebar undo share one transaction.
   */
  cloneConversation(sourceId: string, target: ConversationCloneTarget): PersistedConversationSummary | null {
    assertSafeId(sourceId);
    assertSafeId(target.id);
    const source = this.row(sourceId);
    if (!source) return null;
    if (this.row(target.id, true)) throw new Error(`Conversation already exists: ${target.id}`);

    const sourceRevision = this.runtimeCacheToken(sourceId);
    const compacted = this.compactedCopy(sourceId, target);
    this.withoutParentChecks(() => this.db.transaction(() => {
      if ((compacted?.readRevision ?? sourceRevision) !== this.runtimeCacheToken(sourceId)) {
        throw new Error("Clone source changed; retry copying");
      }
      if (this.row(target.id, true)) throw new Error(`Conversation already exists: ${target.id}`);
      if (compacted) this.storeCompactedCopy(compacted.copy);
      else {
        const copy = this.wholeCopy(sourceId, target);
        for (const piece of pieces(copy)) storePiece(this.db, target.id, piece);
        this.completeCopy(target.id, copy.unsplit);
      }
      this.faultInjection?.("clone.before-commit");
    })());
    return this.getSummary(target.id);
  }

  /** As cloneConversation, unless other writes would have to wait too long for it: "large" (copy-in-slices.ts). */
  cloneSmallConversation(sourceId: string, target: ConversationCloneTarget): PersistedConversationSummary | null | "large" {
    const size = this.db.query<{ rows: number; bytes: number }, [string]>(`
      SELECT c.stored_message_count-COALESCE(i.sequence_floor,0) AS rows,
             c.content_bytes-COALESCE(i.archived_bytes,0)+COALESCE(octet_length(a.payload_json),0) AS bytes
      FROM conversations c LEFT JOIN active_contexts a ON a.conversation_id=c.id LEFT JOIN checkpoint_integrity i ON i.conversation_id=c.id
      WHERE c.id=? AND c.deleted_at IS NULL
    `).get(sourceId);
    return size && (size.rows > SMALL_COPY_ROWS || size.bytes > SMALL_COPY_BYTES) ? "large" : this.cloneConversation(sourceId, target);
  }

  /** The copy of a compacted conversation, which starts at its last compaction; null for one that was never compacted. */
  private compactedCopy(sourceId: string, target: ConversationCloneTarget): { copy: Conversation; readRevision: string | undefined; sourceCount: number } | null {
    if (!this.db.query("SELECT 1 FROM active_contexts WHERE conversation_id=?").get(sourceId)) {
      this.assertNoMissingCheckpoint(sourceId);
      return null;
    }
    const compacted = this.loadRuntimeWindow(sourceId, `clone:${target.id}`)?.result;
    if (!compacted) throw new ConversationIntegrityError("Clone source checkpoint is missing");
    if (compacted.window) adoptArchiveWindow(compacted.conversation.messages, compacted.window, compacted.hashes);
    const copy = clonedConversationValue(compacted.conversation, target);
    if (copy.activeContext) {
      // Runtime SQLite fingerprints extend a checkpoint-relative chain. Rebase
      // recent edit checkpoints onto that chain too; the legacy backend uses
      // stream hashes instead. Counts at/before a legacy replay cursor keep
      // their canonical prefix hashes for rewinding within active.messages.
      const active = copy.activeContext;
      const hash = checkpointTailHasher({ historyCount: active.transcriptHistoryCount, hash: active.transcriptPrefixHash });
      let count = 0;
      for (const message of copy.messages) {
        if (message.contextCheckpoint && count >= active.transcriptHistoryCount) {
          message.contextCheckpoint.transcriptPrefixHash = hash.copy().digest("hex").slice(0, 24);
        }
        if (isReplayHistoryMessage(message) && count++ >= active.transcriptHistoryCount) updateCheckpointTailHash(hash, message);
      }
    }
    return {
      copy, readRevision: compacted.readRevision,
      sourceCount: (compacted.window?.sparse ? compacted.window.prefixSequence : 0) + compacted.conversation.messages.length,
    };
  }

  private storeCompactedCopy(copy: Conversation): void {
    this.upsertConversationRow(copy, 1, summarizeConversation(copy).messageCount, copy.messages.length);
    this.faultInjection?.("clone.after-conversation");
    let bytes = 0;
    for (let sequence = 0; sequence < copy.messages.length; sequence++) {
      bytes += this.insertMessage(copy.id, sequence, copy.messages[sequence]!);
    }
    this.faultInjection?.("clone.after-messages");
    this.rebuildDisplay(copy, 0, { editableStart: projectedEditableHistoryStart(copy), storedCount: copy.messages.length });
    this.db.query("UPDATE conversations SET content_bytes=? WHERE id=?").run(bytes, copy.id);
    this.saveActiveContext(copy.id, { value: copy.activeContext, validated: contextIsValidated(copy) });
    this.completeCopy(copy.id, false);
    this.faultInjection?.("clone.after-display");
  }

  private wholeCopy(sourceId: string, target: ConversationCloneTarget): ChatCopy {
    // Prompts get new identities, so check them before they are signed again.
    for (const entry of this.iterateRows<ProjectionRow, [string]>(
      `${DISPLAY_ROWS} WHERE d.conversation_id=? AND d.type='user'`, sourceId,
    )) this.readDisplay(sourceId, entry, { folded: true });
    return wholeCopy(this.db, sourceId, target, row => this.displayHash(row));
  }

  /** The copy and its undo record are there together. */
  private completeCopy(id: string, unsplit: boolean): void {
    if (unsplit) this.db.query("INSERT INTO display_splits_pending VALUES (?)").run(id);
    this.appendStackEntry("undo", { type: "conversation_removed", id });
    this.db.query("DELETE FROM sidebar_history WHERE stack='redo'").run();
  }

  /** All rows of a copy, for storing it elsewhere in slices (a worker, on a read-only connection); null when the source is gone. */
  readCopy(sourceId: string, target: ConversationCloneTarget): ChatCopy | null {
    if (!this.row(sourceId)) return null;
    const compacted = this.compactedCopy(sourceId, target);
    if (!compacted) return this.db.transaction(() => this.row(sourceId) ? this.wholeCopy(sourceId, target) : null)();
    const apart = new SqliteConversationStore({ inMemory: true });
    try {
      apart.db.transaction(() => apart.storeCompactedCopy(compacted.copy))();
      return copyMadeApart(apart.db, target.id, { db: this.db, id: sourceId, offset: compacted.sourceCount - compacted.copy.messages.length });
    } finally { apart.close(); }
  }

  /** The first piece is the conversation's own row. */
  storeCopyPiece(id: string, piece: CopySlice): void {
    this.withoutParentChecks(() => this.db.transaction(() => {
      if (piece.table === "conversations") this.setMetadata(COPYING_KEY + id, "1");
      // Nothing else would notice that its rows belong to no conversation.
      else if (this.metadata(COPYING_KEY + id) === null || !this.hasDeleted(id)) throw new Error("This copy was given up");
      storePiece(this.db, id, piece);
      if (piece.table === "conversations") this.db.query("UPDATE conversations SET deleted_at=? WHERE id=?").run(Date.now(), id);
    }).immediate());
  }

  /**
   * For the rows of a copy, which were stored with their parents where they
   * come from. Each check would look a message up by its key, and that reads
   * the long rows next to it whole. No effect in a transaction.
   */
  private withoutParentChecks(body: () => void): void {
    this.db.exec("PRAGMA foreign_keys=OFF");
    try { body(); } finally { this.db.exec("PRAGMA foreign_keys=ON"); }
  }

  /** With this it is a conversation like any other. */
  finishCopy(id: string, unsplit: boolean): PersistedConversationSummary {
    this.db.transaction(() => {
      if (this.db.query("DELETE FROM store_metadata WHERE key=?").run(COPYING_KEY + id).changes !== 1 || !this.hasDeleted(id)) throw new Error("This copy was given up");
      this.db.query("UPDATE conversations SET deleted_at=NULL WHERE id=?").run(id);
      this.completeCopy(id, unsplit);
    }).immediate();
    return this.getSummary(id)!;
  }

  /** Copies that were not finished: under way, or left by a daemon that stopped. */
  unfinishedCopies(): string[] {
    return this.db.query<{ key: string }, []>(`SELECT key FROM store_metadata WHERE key GLOB '${COPYING_KEY}*'`).all().map(row => row.key.slice(COPYING_KEY.length));
  }

  /** Remove some of an unfinished copy; whether there is more. */
  discardCopy(id: string): boolean {
    if (this.metadata(COPYING_KEY + id) === null) return false;
    let more = true;
    this.transactKeepingClonesCurrent([id], () => {
      const until = performance.now() + DISCARD_MS;
      const last = (table: string, key: string) => this.db.query(`DELETE FROM ${table} WHERE conversation_id=?1 AND ${key} IN
        (SELECT ${key} FROM ${table} WHERE conversation_id=?1 ORDER BY ${key} DESC LIMIT 20)`).run(id).changes;
      while (performance.now() < until) if (!last("display_entries", "entry_index") && !last("messages", "sequence")) { more = false; break; }
      if (more) return;
      this.db.query("DELETE FROM conversations WHERE id=?").run(id);
      this.db.query("DELETE FROM conversation_runtime_revisions WHERE id=?").run(id);
      this.db.query("DELETE FROM store_metadata WHERE key=?").run(COPYING_KEY + id);
    });
    return more;
  }

  private insertMessage(id: string, sequence: number, message: StoredMessage): number {
    assertCanonicalMessage(message);
    const fullContentJson = JSON.stringify(message.content);
    const contentBytes = Buffer.byteLength(fullContentJson);
    const blobs: Array<{ kind: "tool_result" | "image"; ordinal: number; payload: string }> = [];
    const tools: Array<{ ordinal: number; toolCallId: string; isError: boolean }> = [];
    let storedContent: StoredMessage["content"] = message.content;
    if (Array.isArray(message.content)) {
      let toolOrdinal = 0;
      let imageOrdinal = 0;
      storedContent = message.content.map((part, blockIndex) => {
        if (part.type === "tool_result") {
          const ordinal = toolOrdinal++;
          blobs.push({ kind: "tool_result", ordinal, payload: JSON.stringify({ blockIndex, value: part.content }) });
          tools.push({ ordinal, toolCallId: part.tool_use_id, isError: part.is_error === true });
          return { ...part, content: "" };
        }
        if (part.type === "image") {
          const ordinal = imageOrdinal++;
          blobs.push({ kind: "image", ordinal, payload: JSON.stringify({ blockIndex, value: part.source.data }) });
          return { ...part, source: { ...part.source, data: "" } };
        }
        return part;
      });
    }
    const contentJson = JSON.stringify(storedContent);
    const metadataJson = optionalJson(message.metadata);
    const providerDataJson = optionalJson(message.providerData);
    const contextTokensJson = optionalJson(message.contextTokens);
    const checkpointJson = optionalJson(message.contextCheckpoint);
    this.db.query(`
      INSERT INTO messages(
        conversation_id, sequence, role, content_json, metadata_json,
        provider_data_json, context_tokens_json, context_checkpoint_json,
        is_real_user, is_replay_history, content_bytes, content_hash, message_hash,
        has_provider_data, has_context_tokens, has_context_checkpoint
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      sequence,
      message.role,
      contentJson,
      metadataJson,
      providerDataJson,
      contextTokensJson,
      checkpointJson,
      isRealUserMessage(message) ? 1 : 0,
      isReplayHistoryMessage(message) ? 1 : 0,
      contentBytes,
      sha256(fullContentJson),
      messageFingerprint(message),
      Object.hasOwn(message, "providerData") ? 1 : 0,
      Object.hasOwn(message, "contextTokens") ? 1 : 0,
      Object.hasOwn(message, "contextCheckpoint") ? 1 : 0,
    );
    this.sealMessageEnvelope(id, sequence);
    for (const tool of tools) {
      this.db.query(`
        INSERT INTO tool_outputs(conversation_id, message_sequence, ordinal, tool_call_id, output, is_error)
        VALUES (?, ?, ?, ?, '', ?)
      `).run(id, sequence, tool.ordinal, tool.toolCallId, tool.isError ? 1 : 0);
    }
    for (const blob of blobs) {
      this.db.query(`
        INSERT INTO message_blobs(
          conversation_id, message_sequence, kind, ordinal, payload_json, payload_bytes, content_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(id, sequence, blob.kind, blob.ordinal, blob.payload, Buffer.byteLength(blob.payload), sha256(blob.payload));
    }
    return contentBytes;
  }

  private upsertConversationRow(conv: ChatFields, generation: number, messageCount: number, storedCount: number): void {
    this.db.query(`
      INSERT INTO conversations(
        id, provider, model, effort, fast_mode, created_at, updated_at,
        last_context_tokens, marked, pinned, muted, sort_order, folder_id, title,
        goal_json, subagent_max_depth, subagent_policy_json, tool_policy_json, storage_generation,
        message_count, stored_message_count, display_entry_count, deleted_at, ultrafast_mode
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)
      ON CONFLICT(id) DO UPDATE SET
        provider=excluded.provider, model=excluded.model, effort=excluded.effort,
        fast_mode=excluded.fast_mode, ultrafast_mode=excluded.ultrafast_mode, created_at=excluded.created_at,
        updated_at=excluded.updated_at, last_context_tokens=excluded.last_context_tokens,
        marked=excluded.marked, pinned=excluded.pinned, muted=excluded.muted, sort_order=excluded.sort_order,
        folder_id=excluded.folder_id, title=excluded.title, goal_json=excluded.goal_json,
        subagent_max_depth=excluded.subagent_max_depth,
        subagent_policy_json=excluded.subagent_policy_json,
        tool_policy_json=excluded.tool_policy_json,
        storage_generation=excluded.storage_generation, message_count=excluded.message_count,
        stored_message_count=excluded.stored_message_count, deleted_at=NULL
    `).run(
      conv.id,
      conv.provider,
      conv.model,
      conv.effort,
      conv.fastMode ? 1 : 0,
      conv.createdAt,
      conv.updatedAt,
      conv.lastContextTokens,
      conv.marked ? 1 : 0,
      conv.pinned ? 1 : 0,
      conv.muted ? 1 : 0,
      conv.sortOrder,
      conv.folderId ?? null,
      conv.title,
      optionalJson(conv.goal),
      conv.subagentMaxDepth ?? null,
      optionalJson(conv.subagentPolicy),
      optionalJson(conv.toolPolicy),
      generation,
      messageCount,
      storedCount,
      conv.fastMode === "ultrafast" ? 1 : 0,
    );
  }

  private saveActiveContext(id: string, { value: active, validated }: ChatContextWrite): void {
    this.db.query("DELETE FROM active_contexts WHERE conversation_id=?").run(id);
    if (!active) return;
    this.db.query(`
      INSERT INTO active_contexts(
        conversation_id, kind, provider, model, transcript_history_count,
        transcript_prefix_hash, compaction_history_count, compaction_prefix_hash,
        window_id, window_number, compacted_at, payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      active.kind,
      active.provider,
      active.model,
      active.transcriptHistoryCount,
      active.transcriptPrefixHash,
      active.compactionHistoryCount ?? null,
      active.compactionPrefixHash ?? null,
      active.windowId,
      active.windowNumber,
      active.compactedAt,
      JSON.stringify(active),
    );
    // Enrollment trusts the legacy baseline, but ordinary writes must only
    // mint a usable receipt for a checkpoint validated by its derivation/proof.
    if (validated) this.sealCheckpoint(id);
  }

  /** The display boundary (rebuildDisplay) a stored message is, if any; null when there is no such message. */
  private displayBoundary(id: string, sequence: number): string | null {
    return this.db.query<{ boundary: string }, [string, number]>(`
      SELECT CASE WHEN is_real_user=1 THEN 'user'
        WHEN role='system' AND json_extract(metadata_json, '$.kind')='context_compaction_finished'
          THEN 'divider ' || COALESCE(json_extract(metadata_json, '$.startedAt'), '')
        ELSE '' END AS boundary
      FROM messages WHERE conversation_id=? AND sequence=?
    `).get(id, sequence)?.boundary ?? null;
  }

  private rebuildDisplay(
    conv: ChatFields,
    changedAt: number,
    options: { editableStart: number | null | undefined; storedCount: number; movedBoundary?: boolean },
  ): void {
    // Rebuild only from the last affected real user turn. Resolve that boundary
    // and its absolute counters from indexed normalized rows rather than scanning
    // the complete in-memory prefix on every append.
    // `movedBoundary`: the message now at changedAt came from further down, so
    // its entry sits behind those of removed messages: start before it.
    const lastStart = options.movedBoundary ? changedAt - 1 : changedAt;
    let startSequence = this.db.query<{ sequence: number }, [string, number]>(`
      SELECT sequence FROM messages
      WHERE conversation_id=? AND is_real_user=1 AND sequence<=?
      ORDER BY sequence DESC LIMIT 1
    `).get(conv.id, Math.min(lastStart, Math.max(0, options.storedCount - 1)))?.sequence ?? 0;
    // Compaction dividers are independently rendered boundaries. Rebuilding an
    // entire user group can otherwise rematerialize hundreds of MB after each
    // append in a long-running single user turn.
    const divider = this.db.query<{ sequence: number; entry_index: number }, [string, number, number]>(`
      SELECT m.sequence, d.entry_index FROM messages m JOIN display_entries d
      ON d.conversation_id=m.conversation_id AND d.pinned=0 AND d.type='system'
      AND json_extract(d.payload_json, '$.metadata.kind')='context_compaction_finished'
      AND json_extract(d.payload_json, '$.metadata.startedAt')=json_extract(m.metadata_json, '$.startedAt')
      WHERE m.conversation_id=? AND m.sequence>? AND m.sequence<=? AND m.role='system'
      AND json_extract(m.metadata_json, '$.kind')='context_compaction_finished'
      ORDER BY m.sequence DESC LIMIT 1
    `).get(conv.id, startSequence, lastStart);
    if (divider) startSequence = divider.sequence;
    const userOffset = this.db.query<{ count: number }, [string, number]>(`
      SELECT COUNT(*) AS count FROM messages
      WHERE conversation_id=? AND is_real_user=1 AND sequence<?
    `).get(conv.id, startSequence)!.count;
    const replayOffset = this.db.query<{ count: number }, [string, number]>(`
      SELECT COUNT(*) AS count FROM messages
      WHERE conversation_id=? AND is_replay_history=1 AND sequence<?
    `).get(conv.id, startSequence)!.count;
    let entryStart = 0;
    if (startSequence > 0) {
      const found = this.db.query<{ entry_index: number }, [string, number]>(`
        SELECT entry_index FROM display_entries
        WHERE conversation_id=? AND pinned=0 AND user_index=? LIMIT 1
      `).get(conv.id, userOffset);
      entryStart = (divider ? divider.entry_index : found?.entry_index) ?? this.db.query<{ count: number }, [string]>(
        "SELECT COUNT(*) AS count FROM display_entries WHERE conversation_id=? AND pinned=0",
      ).get(conv.id)!.count;
      this.db.query("DELETE FROM display_entries WHERE conversation_id=? AND pinned=0 AND entry_index>=?").run(conv.id, entryStart);
    } else {
      this.db.query("DELETE FROM display_entries WHERE conversation_id=?").run(conv.id);
    }

    const suffix = [...this.verifiedMessages(conv.id, Array.from({ length: options.storedCount - startSequence }, (_, index) => startSequence + index)).values()];
    const data = buildDisplayData(
      conv.id,
      conv.provider,
      conv.model,
      conv.effort,
      conv.fastMode,
      suffix,
      conv.lastContextTokens,
      summarizeTool,
      {
        includeToolOutputs: false,
        includeUnwindFingerprints: false,
        sequenceOffset: startSequence,
        replayHistoryPrefixCount: replayOffset,
        editableUserHistoryStart: options.editableStart,
      },
    );
    const realUsers = suffix.filter(isRealUserMessage);
    let localUser = 0;
    let historyIndex = entryStart;
    let pinnedIndex = startSequence === 0 ? 0 : this.db.query<{ count: number }, [string]>(
      "SELECT COUNT(*) AS count FROM display_entries WHERE conversation_id=? AND pinned=1",
    ).get(conv.id)!.count;
    for (const rawEntry of data.entries) {
      let entry: any = rawEntry;
      let userIndex: number | null = null;
      if (entry.type === "user") {
        userIndex = userOffset + localUser;
        const source = realUsers[localUser++];
        if (!source) throw new Error(`Display/user mismatch while indexing ${conv.id}`);
        entry = { ...entry, unwindFingerprint: pagedUserFingerprint(conv.id, userIndex, source) };
      }
      const pinned = entry.type === "system_instructions" ? 1 : 0;
      this.insertDisplayEntry(conv.id, pinned, pinned ? pinnedIndex++ : historyIndex++, userIndex, entry);
    }
    if (localUser !== realUsers.length) throw new Error(`Display/user mismatch while indexing ${conv.id}: ${localUser}/${realUsers.length}`);
    const displayCount = this.db.query<{ count: number }, [string]>(
      "SELECT COUNT(*) AS count FROM display_entries WHERE conversation_id=? AND pinned=0",
    ).get(conv.id)!.count;
    this.db.query("UPDATE conversations SET display_entry_count=? WHERE id=?").run(displayCount, conv.id);
  }

  private insertDisplayEntry(id: string, pinned: number, index: number, userIndex: number | null, entry: DisplayEntry): void {
    const { payload, parts } = this.storedEntry(entry, index);
    this.writeDisplayRow(id, pinned, index, userIndex, entry.type, payload);
    this.insertDisplayParts(id, index, 0, parts);
  }

  private storedEntry(entry: DisplayEntry, index: number): { payload: string; parts: DisplayPart[] } {
    return entry.type === "ai" ? storedAIEntry(entry, index) : { payload: JSON.stringify(withoutImageBytes(entry)), parts: [] };
  }

  private writeDisplayRow(id: string, pinned: number, index: number, userIndex: number | null, type: string, payload: string): void {
    this.db.query(`
      INSERT INTO display_entries(conversation_id, pinned, entry_index, user_index, type, payload_json)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(conversation_id, pinned, entry_index) DO UPDATE SET payload_json=excluded.payload_json
    `).run(id, pinned, index, userIndex, type, payload);
    // Not REPLACE, which deletes the old row and with it the entry's parts.
    this.db.query(`
      INSERT INTO display_integrity VALUES (?,?,?,?)
      ON CONFLICT(conversation_id, pinned, entry_index) DO UPDATE SET payload_hash=excluded.payload_hash
    `).run(
      id, pinned, index, this.displayHash({ pinned, entry_index: index, user_index: userIndex, type, payload_json: payload }),
    );
  }

  private insertDisplayParts(id: string, entryIndex: number, firstPart: number, parts: readonly DisplayPart[]): void {
    parts.forEach((part, offset) => {
      const number = firstPart + offset;
      this.db.query("INSERT INTO display_parts VALUES (?,0,?,?,?,?,?,?,?)").run(
        id, entryIndex, number, part.firstBlock,
        this.partHash(entryIndex, number, part.firstBlock, part.fold),
        this.partHash(entryIndex, number, part.firstBlock, part.full),
        part.fold, part.full,
      );
    });
  }

  /**
   * Add the messages from `sequence` on to the display without rebuilding the
   * turn they continue: a round of a long turn costs that round. False when
   * the turn has to be rebuilt (rebuildDisplay): what they add may change an
   * entry before the open one.
   */
  private appendDisplay(conv: ChatFields, sequence: number, appended: StoredMessage[], editableStart: number | null | undefined): boolean {
    const previousRow = this.db.query<MessageRow, [string, number]>("SELECT * FROM messages WHERE conversation_id=? AND sequence=?").get(conv.id, sequence - 1);
    if (!previousRow || appended.some(message => message.role === "system_instructions"
        || message.metadata?.kind === CONTEXT_COMPACTION_FINISHED_KIND)) return false;
    const previous = storedMessageFromRow(previousRow);
    const results = previous.role === "user" && isToolResultMessage(previous) && !isModelVisibleSystemNotice(previous);
    const continues = previous.role === "assistant" || results;
    // Nothing in the display tells what this one left open.
    if (previous.role === "system" && isLegacyAgentMessage(previous.metadata)) return false;
    const total = this.db.query<{ display_entry_count: number }, [string]>("SELECT display_entry_count FROM conversations WHERE id=?").get(conv.id)!.display_entry_count;
    const openRow = continues ? this.db.query<ProjectionRow, [string, number]>(`${DISPLAY_ROWS} WHERE d.conversation_id=? AND d.pinned=0 AND d.entry_index=?`).get(conv.id, total - 1) : null;
    if (continues && openRow?.type !== "ai") return false;
    const open = openRow ? this.openDisplayEntry(conv.id, openRow) : null;
    // Only prompts have an index and an editability flag. That flag
    // depends on the replay position only after a compaction boundary.
    const users = appended.filter(isRealUserMessage);
    const replay = users.length && editableStart != null && editableStart > 0
      ? this.db.query<{ n: number }, [string, number]>(
          "SELECT COUNT(*) AS n FROM messages WHERE conversation_id=? AND is_replay_history=1 AND sequence<?",
        ).get(conv.id, sequence)!.n
      : 0;
    const { entries } = buildDisplayData(conv.id, conv.provider, conv.model, conv.effort, conv.fastMode, appended, conv.lastContextTokens, summarizeTool, {
      includeToolOutputs: false,
      includeUnwindFingerprints: false,
      sequenceOffset: sequence,
      replayHistoryPrefixCount: replay,
      editableUserHistoryStart: editableStart,
      ...(open ? { openTurn: { metadata: open.metadata, canMergeNextAssistant: results } } : {}),
    });
    let index = total;
    if (open) {
      const continued = entries.shift();
      if (continued?.type !== "ai") throw new Error(`Display continuation mismatch while indexing ${conv.id}`);
      if (continued.blocks.length || !isDeepStrictEqual(continued.metadata, open.metadata)) open.append(continued);
    }
    let userIndex = users.length
      ? this.db.query<{ n: number }, [string, number]>(
          "SELECT COUNT(*) AS n FROM messages WHERE conversation_id=? AND is_real_user=1 AND sequence<?",
        ).get(conv.id, sequence)!.n
      : 0;
    for (const entry of entries) {
      if (entry.type !== "user") { this.insertDisplayEntry(conv.id, 0, index++, null, entry); continue; }
      const source = users.shift();
      if (!source) throw new Error(`Display/user mismatch while indexing ${conv.id}`);
      this.insertDisplayEntry(conv.id, 0, index++, userIndex, { ...entry, unwindFingerprint: pagedUserFingerprint(conv.id, userIndex, source) });
      userIndex++;
    }
    if (users.length) throw new Error(`Display/user mismatch while indexing ${conv.id}: ${users.length} left`);
    this.db.query("UPDATE conversations SET display_entry_count=? WHERE id=?").run(index, conv.id);
    return true;
  }

  /** Conversations that may hold long entries stored whole before schema v16, newest first (display-splitting.ts). */
  unsplitConversations(): string[] {
    return this.db.query<{ id: string }, []>(`
      SELECT p.conversation_id AS id FROM display_splits_pending p JOIN conversations c ON c.id=p.conversation_id
      ORDER BY c.deleted_at IS NOT NULL, c.updated_at DESC
    `).all().map(row => row.id);
  }

  unsplitEntries(id: string): number[] {
    return this.db.query<{ entry_index: number }, [string]>(`
      SELECT entry_index FROM display_entries
      WHERE conversation_id=? AND pinned=0 AND type IN ('ai','user') AND octet_length(payload_json)>${SPLIT_ROW_BYTES}
      ORDER BY entry_index DESC
    `).all(id).map(row => row.entry_index);
  }

  /** An entry as it would be stored now, or null when that is how it is. Reads only: storeSplitEntry stores it. */
  splitStoredEntry(id: string, index: number): SplitEntry | null {
    const row = this.db.query<ProjectionRow, [string, number]>(`${DISPLAY_ROWS} WHERE d.conversation_id=? AND d.pinned=0 AND d.entry_index=?`).get(id, index);
    if (!row) return null;
    const entry = this.verifiedDisplay(row) as DisplayEntry & { parts?: number };
    if (entry.parts !== undefined) return null;
    const { payload, parts } = this.storedEntry(entry, index);
    if (payload === row.payload_json) return null;
    // The whole row goes, so what replaces it has to read back the same.
    const stored = this.withStoredImages(id, JSON.parse(payload), row.user_index);
    const reread = stored.type === "ai" && parts.length
      ? { ...entry, blocks: parts.flatMap(part => unpackBlocks(JSON.parse(part.full) as Block[])) }
      : stored.type === "ai" ? { ...stored, blocks: unpackBlocks(stored.blocks) } : stored;
    if (!isDeepStrictEqual(reread, entry)) throw new ConversationIntegrityError(`Display entry ${index} of ${id} would not read back the same`);
    return { payloadHash: row.payload_hash!, payload, parts };
  }

  /**
   * Store some of a split entry: `parts` from `firstPart` on, in as many calls
   * as it takes, and with the last ones the row that names them. Until then
   * the entry is read from the whole row. False when the entry changed since
   * it was split.
   */
  storeSplitEntry(id: string, index: number, split: { payloadHash: string; firstPart: number; parts: DisplayPart[]; payload?: string }): boolean {
    return this.db.transaction(() => {
      const current = this.db.query<{ payload_hash: string }, [string, number]>(
        "SELECT payload_hash FROM display_integrity WHERE conversation_id=? AND pinned=0 AND entry_index=?",
      ).get(id, index);
      if (current?.payload_hash !== split.payloadHash) return false;
      // Left by a pass that was stopped halfway.
      if (split.firstPart === 0) this.db.query("DELETE FROM display_parts WHERE conversation_id=? AND pinned=0 AND entry_index=?").run(id, index);
      this.insertDisplayParts(id, index, split.firstPart, split.parts);
      if (split.payload !== undefined) {
        // What the entry says stays the same, so the conversation's readers stay current.
        const revision = this.db.query<{ revision: number }, [string]>("SELECT revision FROM conversation_runtime_revisions WHERE id=?").get(id)?.revision;
        const row = this.db.query<{ user_index: number | null; type: string }, [string, number]>(
          "SELECT user_index, type FROM display_entries WHERE conversation_id=? AND pinned=0 AND entry_index=?",
        ).get(id, index)!;
        this.writeDisplayRow(id, 0, index, row.user_index, row.type, split.payload);
        if (revision !== undefined) this.db.query("UPDATE conversation_runtime_revisions SET revision=? WHERE id=?").run(revision, id);
      }
      return true;
    }).immediate();
  }

  finishSplitting(ids: readonly string[]): void {
    this.db.query("DELETE FROM display_splits_pending WHERE conversation_id IN (SELECT value FROM json_each(?))").run(JSON.stringify(ids));
  }

  /**
   * Back to schema v15, for an older daemon (docs/sqlite-conversation-store/schema.md):
   * every display entry whole in its row again, pasted images included.
   * Stopped halfway, the store is still a v16 one. Returns the rows rewritten.
   */
  downgradeDisplayToV15(): number {
    let rewritten = 0;
    for (const { id } of this.db.query<{ id: string }, []>("SELECT id FROM conversations WHERE display_entry_count>0").all()) {
      this.db.transaction(() => {
        const indexes = this.db.query<{ entry_index: number }, [string]>("SELECT entry_index FROM display_entries WHERE conversation_id=? AND pinned=0 AND type IN ('ai','user')").all(id);
        for (const { entry_index: index } of indexes) {
          const row = this.db.query<ProjectionRow, [string, number]>(`${DISPLAY_ROWS} WHERE d.conversation_id=? AND d.pinned=0 AND d.entry_index=?`).get(id, index)!;
          const payload = JSON.stringify(this.withStoredImages(id, this.readDisplay(id, row).entry, row.user_index));
          if (payload === row.payload_json) continue;
          this.writeDisplayRow(id, 0, index, row.user_index, row.type, payload);
          rewritten++;
        }
        this.db.query("DELETE FROM display_parts WHERE conversation_id=?").run(id);
      })();
    }
    this.db.transaction(() => {
      this.db.exec("DROP TABLE display_parts; DROP TABLE display_splits_pending; DELETE FROM schema_migrations WHERE version=16");
    })();
    return rewritten;
  }

  /** The assistant entry a turn is still adding to: `append` writes blocks and metadata onto its end. */
  private openDisplayEntry(id: string, row: ProjectionRow) {
    type AIEntry = Extract<DisplayEntry, { type: "ai" }>;
    const head = this.verifiedDisplay(row) as AIEntry & { parts?: number };
    const inline = head.parts === undefined ? head : null;
    return {
      metadata: head.metadata,
      append: (continued: AIEntry) => {
        const index = row.entry_index;
        if (inline) {
          const { payload, parts } = storedAIEntry({ ...continued, blocks: [...inline.blocks, ...continued.blocks] }, index);
          this.writeDisplayRow(id, 0, index, null, "ai", payload);
          this.db.query("DELETE FROM display_parts WHERE conversation_id=? AND pinned=0 AND entry_index=?").run(id, index);
          this.insertDisplayParts(id, index, 0, parts);
          return;
        }
        if (continued.blocks.length) {
          const last = this.db.query<{ part: number; first_block: number; json: string; hash: string }, [string, number]>(`
            SELECT part, first_block, full_json AS json, full_hash AS hash FROM display_parts
            WHERE conversation_id=? AND pinned=0 AND entry_index=? ORDER BY part DESC LIMIT 1
          `).get(id, index)!;
          const blocks = [...unpackBlocks(this.verifiedPart<Block[]>(index, last)), ...continued.blocks];
          if (last.first_block + blocks.length !== head.parts! + continued.blocks.length) throw new ConversationIntegrityError(`Archive display chunk failed at entry ${index}: parts are missing`);
          this.db.query("DELETE FROM display_parts WHERE conversation_id=? AND pinned=0 AND entry_index=? AND part=?").run(id, index, last.part);
          this.insertDisplayParts(id, index, last.part, buildParts(blocks, index, last.first_block));
        }
        this.writeDisplayRow(id, 0, index, null, "ai", storedAIHead(continued, head.parts! + continued.blocks.length));
      },
    };
  }

  /**
   * Run a transaction that deletes messages of `ownerIds`. Tool outputs and
   * images their clones share then move to the clones (the rehome trigger),
   * which raises those clones' revisions though their content is the same. A
   * clone read before that is still current, or its next write is refused.
   */
  private transactKeepingClonesCurrent(ownerIds: readonly string[], body: () => void): void {
    let kept: Array<{ id: string; before: string; after: string }> = [];
    this.db.transaction(() => {
      const clones = new Map<string, string>();
      for (const ownerId of ownerIds) {
        for (const { id } of this.db.query<{ id: string }, [string]>(
          "SELECT DISTINCT conversation_id AS id FROM message_blob_aliases WHERE owner_conversation_id=?",
        ).all(ownerId)) {
          const before = ownerIds.includes(id) ? null : this.runtimeCacheToken(id);
          if (before) clones.set(id, before);
        }
      }
      body();
      kept = [...clones].map(([id, before]) => ({ id, before, after: this.runtimeCacheToken(id)! }));
    }).immediate();
    for (const { id, before, after } of kept) {
      const written = this.written.get(id);
      const known = written?.revision === before ? written : { generation: this.row(id, true)!.storage_generation, ours: false };
      this.remember(id, { ...known, revision: after, same: new Set([...known.same ?? [], before]) });
    }
  }

  private remember(id: string, written: WrittenChat | undefined): void {
    if (this.writtenBefore && !this.writtenBefore.has(id)) this.writtenBefore.set(id, this.written.get(id));
    if (written) this.written.set(id, written); else this.written.delete(id);
  }

  /** Run several writes in one commit. One that throws undoes only itself. */
  together(writes: ReadonlyArray<() => unknown>): Array<{ value?: unknown; error?: unknown }> {
    const each = (write: () => unknown) => {
      try { return { value: this.db.transaction(write).immediate() }; } catch (error) { return { error }; }
    };
    const before = this.writtenBefore = new Map();
    try {
      return this.db.transaction(() => writes.map(write => {
        const outcome = each(write);
        // A full disk undoes the shared transaction, not just this write.
        if (!this.db.inTransaction) throw outcome.error;
        return outcome;
      })).immediate();
    } catch (error) {
      this.writtenBefore = null;
      for (const [id, written] of before) this.remember(id, written);
      // Not even begun: the caller may try again. Else none is stored, and each says for itself why.
      if ((error as { code?: string }).code?.startsWith("SQLITE_BUSY")) throw error;
      return writes.map(each);
    } finally { this.writtenBefore = null; }
  }

  /** Why a write made on `base` must not be stored over `row`, or null. */
  private staleReason(row: ConversationRow, base: ChatBase): string | null {
    const written = this.written.get(row.id);
    if (base.revision) {
      const current = this.runtimeCacheToken(row.id);
      const same = base.revision === OUR_LAST_WRITE ? written?.ours === true && written.revision === current
        : base.revision === current || (written?.revision === current && written.same?.has(base.revision) === true);
      if (!same) return `Stale conversation revision for ${row.id}`;
    }
    const generation = base.generation ?? (written?.ours ? written.generation : null);
    return row.storage_generation === generation ? null
      : `Stale conversation generation for ${row.id}: loaded=${generation}, current=${row.storage_generation}`;
  }

  /** Store what chat-writes.ts prepared, in one transaction, or refuse it when the conversation is not as its base says. */
  applyChatWrite(write: ChatWrite): ChatWriteResult {
    const { fields, base, storedCount } = write;
    const id = fields.id;
    assertSafeId(id);
    let result!: ChatWriteResult;
    let revision: string | undefined;
    const body = () => {
      const existing = this.row(id, write.kind === "save");
      if (!existing && write.kind !== "save") throw new Error(`Conversation not found: ${id}`);
      const stale = existing && base ? this.staleReason(existing, base) : null;
      if (stale) throw new Error(stale);
      const generation = (write.kind === "save" ? write.generation : undefined) ?? (existing?.storage_generation ?? 0) + 1;
      let contentBytes = existing?.content_bytes ?? 0;
      if (write.kind === "save") contentBytes += this.applySave(write, existing, generation);
      else if (write.kind === "append") contentBytes += this.applyAppend(write, existing!, generation);
      else if (write.kind === "unwind") contentBytes -= this.applyUnwind(write, existing!, generation);
      else {
        this.writeTokens(id, write.tokens);
        this.upsertConversationRow(fields, generation, write.messageCount, storedCount);
        if (write.context) this.saveActiveContext(id, write.context);
      }
      if (contentBytes !== existing?.content_bytes) this.db.query("UPDATE conversations SET content_bytes=? WHERE id=?").run(contentBytes, id);
      this.faultInjection?.(`${write.kind}.before-commit`);
      if (base?.revision) revision = this.runtimeCacheToken(id)!;
      result = { generation, revision, contentBytes };
    };
    if (write.kind === "save" || write.kind === "unwind") this.transactKeepingClonesCurrent([id], body);
    else this.db.transaction(body).immediate();
    this.remember(id, { generation: result.generation, revision, ours: true });
    return result;
  }

  private writeTokens(id: string, tokens: Extract<ChatWrite, { kind: "tokens" }>["tokens"]): void {
    for (const { sequence, json, has } of tokens) {
      this.db.query("UPDATE messages SET context_tokens_json=?, has_context_tokens=? WHERE conversation_id=? AND sequence=?")
        .run(json, has ? 1 : 0, id, sequence);
    }
  }

  private storedBytesFrom(id: string, sequence: number): number {
    return this.db.query<{ bytes: number }, [string, number]>(
      "SELECT COALESCE(SUM(content_bytes), 0) AS bytes FROM messages WHERE conversation_id=? AND sequence>=?",
    ).get(id, sequence)!.bytes;
  }

  /** The first of these messages, edited in place, that is not what its row says. */
  private firstChangedMessage(id: string, from: number, messages: readonly StoredMessage[]): number | null {
    const rows = this.db.query<{ sequence: number; message_hash: string }, [string, number]>(
      "SELECT sequence, message_hash FROM messages WHERE conversation_id=? AND sequence>=? ORDER BY sequence",
    ).all(id, from);
    const common = Math.min(rows.length, messages.length);
    for (let i = 0; i < common; i++) {
      if (rows[i]!.sequence !== i + from || rows[i]!.message_hash !== messageFingerprint(messages[i]!)) return i + from;
    }
    return rows.length === messages.length ? null : common + from;
  }

  /** Returns by how much the stored content grew. */
  private applySave(write: Extract<ChatWrite, { kind: "save" }>, existing: ConversationRow | null, generation: number): number {
    const { fields: { id }, from, messages, storedCount } = write;
    const changedAt = from !== null && write.compare ? this.firstChangedMessage(id, from, messages) : from;
    this.upsertConversationRow(write.fields, generation, write.messageCount, storedCount);
    this.faultInjection?.("save.after-conversation");
    let grown = 0;
    if (changedAt !== null) {
      if (existing && changedAt < existing.stored_message_count) grown -= this.storedBytesFrom(id, changedAt);
      const replaced = this.displayBoundary(id, changedAt);
      this.db.query("DELETE FROM messages WHERE conversation_id=? AND sequence>=?").run(id, changedAt);
      for (let sequence = changedAt; sequence < storedCount; sequence++) {
        grown += this.insertMessage(id, sequence, messages[sequence - from!]!);
      }
      this.faultInjection?.("save.after-messages");
      this.rebuildDisplay(write.fields, changedAt, {
        editableStart: write.editableStart, storedCount,
        movedBoundary: replaced !== null && replaced !== this.displayBoundary(id, changedAt),
      });
      this.faultInjection?.("save.after-display");
    }
    if (write.context) this.saveActiveContext(id, write.context);
    else if (changedAt !== null) {
      const checkpoint = this.db.query<{ sequence_floor: number }, [string]>(
        "SELECT sequence_floor FROM checkpoint_integrity WHERE conversation_id=?",
      ).get(id);
      // Explicit full rewrites (e.g. inserting system instructions) can move
      // the absolute sequence boundary without changing replay cursors.
      if (checkpoint && changedAt < checkpoint.sequence_floor) {
        if (write.contextValidated) this.sealCheckpoint(id);
        else this.db.query("DELETE FROM checkpoint_integrity WHERE conversation_id=?").run(id);
      }
    }
    return grown;
  }

  /** Returns by how much the stored content grew. */
  private applyAppend(write: Extract<ChatWrite, { kind: "append" }>, existing: ConversationRow, generation: number): number {
    const { fields, at, messages } = write;
    if (existing.stored_message_count !== at) {
      throw new Error(`Stale conversation append boundary for ${fields.id}: expected=${at}, durable=${existing.stored_message_count}`);
    }
    this.upsertConversationRow(fields, generation, existing.message_count + write.messageCount, write.storedCount);
    this.faultInjection?.("append.after-conversation");
    let grown = 0;
    messages.forEach((message, index) => { grown += this.insertMessage(fields.id, at + index, message); });
    this.faultInjection?.("append.after-messages");
    // A compaction changes which earlier prompts can be edited.
    if (messages.length > 0 && (write.contextChanged || !this.appendDisplay(fields, at, messages, write.editableStart))) {
      this.rebuildDisplay(fields, at, { editableStart: write.editableStart, storedCount: write.storedCount });
    }
    if (write.context) this.saveActiveContext(fields.id, write.context);
    return grown;
  }

  /** Returns how much stored content is gone. */
  private applyUnwind(write: Extract<ChatWrite, { kind: "unwind" }>, existing: ConversationRow, generation: number): number {
    const { fields, storedCount, receipt, supersededQueueIds } = write;
    if (storedCount > existing.stored_message_count) {
      throw new Error(`Invalid unwind boundary for ${fields.id}: ${storedCount}/${existing.stored_message_count}`);
    }
    const removed = this.storedBytesFrom(fields.id, storedCount);
    if (!Number.isSafeInteger(removed) || removed < 0 || removed > existing.content_bytes) {
      throw new Error(`Invalid removed content byte count for ${fields.id}: ${removed}/${existing.content_bytes}`);
    }
    // The domain-calculated count excludes non-visible/system/tool-receipt
    // messages. Preserve exactly the same unwind summary semantics as JSON.
    this.upsertConversationRow(fields, generation, write.messageCount, storedCount);
    this.faultInjection?.("unwind.after-conversation");
    // Messages are gap-free and every dependent payload table cascades from
    // this key. Preserve the immutable prefix and delete only the doomed tail.
    this.db.query("DELETE FROM messages WHERE conversation_id=? AND sequence>=?").run(fields.id, storedCount);
    this.writeTokens(fields.id, write.tokens);
    this.faultInjection?.("unwind.after-messages");
    this.rebuildDisplay(fields, storedCount, { editableStart: write.editableStart, storedCount });
    if (write.context) this.saveActiveContext(fields.id, write.context);
    this.db.query(`
      INSERT INTO unwind_receipts(conversation_id, operation_id, user_message_index, history_total_entries, superseded_queue_ids_json)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET
        operation_id=excluded.operation_id,
        user_message_index=excluded.user_message_index,
        history_total_entries=excluded.history_total_entries,
        -- A previous recovery may have hidden old rows without managing
        -- to delete them. The newer cut must still protect those exact IDs.
        superseded_queue_ids_json=(
          SELECT json_group_array(id) FROM (
            SELECT value AS id FROM json_each(excluded.superseded_queue_ids_json)
            UNION ${REMAINING_UNWOUND_QUEUE_IDS}
          )
        )
    `).run(fields.id, receipt.operationId, receipt.userMessageIndex, receipt.historyTotalEntries, JSON.stringify(supersededQueueIds));
    if (supersededQueueIds.length > 0) {
      this.db.query(`DELETE FROM queued_messages WHERE id IN (${sqlPlaceholders(supersededQueueIds.length)})`).run(...supersededQueueIds);
    }
    return removed;
  }

  protected storeChat(conv: Conversation, prepared: PreparedChatWrite): void {
    this.loaded.wrote(conv, prepared, this.applyChatWrite(prepared.write).generation);
  }

  save(conv: Conversation, options: { forceMessages?: boolean; generation?: number } = {}): void {
    this.storeChat(conv, this.loaded.save(conv, options));
  }

  appendMessages(conv: Conversation, expectedStoredMessageCount: number): void {
    this.storeChat(conv, this.loaded.append(conv, expectedStoredMessageCount));
  }

  saveContextAttribution(conv: Conversation): void {
    this.storeChat(conv, this.loaded.tokens(conv));
  }

  saveUnwind(base: Conversation, result: Conversation, _targetHistoryCount: number, options: SaveUnwindOptions): void {
    this.storeChat(base, this.loaded.unwind(base, result, options));
  }

  getLastUnwindReceipt(conv: Conversation): PersistedUnwindReceipt | null {
    const receipt = this.loaded.get(conv)?.lastUnwindReceipt;
    return receipt ? { ...receipt } : this.unwindReceipt(conv.id);
  }

  /** Avoid selecting the potentially large active context or any display payload. */
  displayMetadata(id: string) {
    return this.db.query<{ messageCount: number; contextTokens: number | null; storedMessageCount: number }, [string]>(`
      SELECT display_entry_count AS messageCount, last_context_tokens AS contextTokens,
             stored_message_count AS storedMessageCount
      FROM conversations WHERE id=? AND deleted_at IS NULL
    `).get(id);
  }

  displayEntryCountBeforeUser(id: string, userMessageIndex: number): number | null {
    const row = this.db.query<{ entry_index: number }, [string, number]>(`
      SELECT entry_index FROM display_entries
      WHERE conversation_id=? AND pinned=0 AND user_index=?
      LIMIT 1
    `).get(id, userMessageIndex);
    return row?.entry_index ?? null;
  }

  loadUnwindQueueTombstones(): Set<string> {
    const rows = this.db.query<{ superseded_queue_ids_json: string }, []>("SELECT superseded_queue_ids_json FROM unwind_receipts").all();
    return new Set(rows.flatMap((row) => JSON.parse(row.superseded_queue_ids_json) as string[]));
  }

  acknowledgeRecoveredUnwindQueueCleanup(): void {
    this.db.query(CLEAR_UNWIND_QUEUE_IDS).run();
  }

  acknowledgeUnwindQueueCleanup(id: string, operationId: string): void {
    this.db.query(`${CLEAR_UNWIND_QUEUE_IDS} AND conversation_id=? AND operation_id=?`).run(id, operationId);
  }

  removeConversationUnwindReceipt(id: string): void {
    // Undo can restore the chat before the queued cleanup has succeeded.
    this.db.query(`DELETE FROM unwind_receipts WHERE conversation_id=? AND NOT EXISTS (${REMAINING_UNWOUND_QUEUE_IDS})`).run(id);
  }

  hasConversationUnwindReceipt(id: string): boolean {
    return this.db.query<{ ok: number }, [string]>("SELECT 1 AS ok FROM unwind_receipts WHERE conversation_id=?").get(id) != null;
  }

  saveConversationSidebarState(state: ConversationSidebarState): void {
    const loaded = this.loaded.byId(state.id);
    if (!this.updateChatColumns(state.id, { folder_id: state.folderId, pinned: state.pinned, sort_order: state.sortOrder }, this.loaded.base(loaded))) {
      throw new Error(`Conversation not found: ${state.id}`);
    }
    if (loaded) this.loaded.wroteColumns(loaded);
  }

  hasConversationSidebarState(_id: string): boolean {
    // SQLite applies targeted sidebar updates directly in the canonical row;
    // there is never a pending overlay to materialize before another mutation.
    return false;
  }

  loadFolders(): PersistedFolderSummary[] {
    return this.db.query<{
      id: string; name: string; parent_id: string | null; created_at: number; updated_at: number; pinned: number; muted: number; sort_order: number;
    }, []>("SELECT * FROM folders ORDER BY pinned DESC, sort_order, id").all().map((row) => ({
      id: row.id,
      name: row.name,
      parentId: row.parent_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      pinned: row.pinned === 1,
      muted: row.muted === 1,
      sortOrder: row.sort_order,
    }));
  }

  saveFolders(folders: PersistedFolderSummary[]): void {
    const normalized = folders.map(normalizeFolder);
    this.db.transaction(() => {
      const ids = new Set(normalized.map((folder) => folder.id));
      for (const folder of normalized) {
        this.db.query(`
          INSERT INTO folders(id, name, parent_id, created_at, updated_at, pinned, muted, sort_order)
          VALUES (?, ?, NULL, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET name=excluded.name, created_at=excluded.created_at,
            updated_at=excluded.updated_at, pinned=excluded.pinned, muted=excluded.muted, sort_order=excluded.sort_order
        `).run(folder.id, folder.name, folder.createdAt, folder.updatedAt, folder.pinned ? 1 : 0, folder.muted ? 1 : 0, folder.sortOrder);
      }
      for (const folder of normalized) {
        this.db.query("UPDATE folders SET parent_id=? WHERE id=?").run(folder.parentId && ids.has(folder.parentId) ? folder.parentId : null, folder.id);
      }
      const existing = this.db.query<{ id: string }, []>("SELECT id FROM folders").all();
      for (const row of existing) if (!ids.has(row.id)) this.db.query("DELETE FROM folders WHERE id=?").run(row.id);
    })();
  }

  loadFolderInstructions(): Map<string, string> {
    return new Map(this.db.query<{ folder_id: string; text: string }, []>("SELECT folder_id, text FROM folder_instructions").all().map((row) => [row.folder_id, row.text]));
  }

  saveFolderInstructions(instructions: Map<string, string>): void {
    this.db.transaction(() => {
      this.db.query("DELETE FROM folder_instructions").run();
      for (const [folderId, text] of instructions) {
        if (text.length > 0 && this.db.query("SELECT 1 FROM folders WHERE id=?").get(folderId)) {
          this.db.query("INSERT INTO folder_instructions(folder_id, text) VALUES (?, ?)").run(folderId, text);
        }
      }
    })();
  }

  /** Conversation instructions saved mid-turn, waiting for the conversation to go idle. */
  loadPendingConversationInstructions(): Map<string, string> {
    const value = this.metadata(PENDING_CONVERSATION_INSTRUCTIONS_KEY);
    if (!value) return new Map();
    try {
      const parsed = JSON.parse(value) as Record<string, unknown>;
      return new Map(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
    } catch {
      return new Map();
    }
  }

  savePendingConversationInstructions(instructions: Map<string, string>): void {
    if (instructions.size === 0) this.db.query("DELETE FROM store_metadata WHERE key=?").run(PENDING_CONVERSATION_INSTRUCTIONS_KEY);
    else this.setMetadata(PENDING_CONVERSATION_INSTRUCTIONS_KEY, JSON.stringify(Object.fromEntries(instructions)));
  }

  /** Model switches asked for mid-turn, waiting for their turns to end (raw JSON object by conversation id). */
  loadPendingModelSelectionsJson(): Record<string, unknown> {
    const value = this.metadata(PENDING_MODEL_SELECTIONS_KEY);
    if (!value) return {};
    try {
      const parsed = JSON.parse(value) as unknown;
      return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
    } catch {
      return {};
    }
  }

  savePendingModelSelectionsJson(selections: Record<string, unknown>): void {
    if (Object.keys(selections).length === 0) this.db.query("DELETE FROM store_metadata WHERE key=?").run(PENDING_MODEL_SELECTIONS_KEY);
    else this.setMetadata(PENDING_MODEL_SELECTIONS_KEY, JSON.stringify(selections));
  }

  /** Chat message counts that differ from the unread default of one. */
  loadUnreadCounts(): Record<string, number> {
    return parseUnreadCounts(this.metadata(UNREAD_COUNTS_KEY));
  }

  saveUnreadCounts(counts: Record<string, number>): void {
    if (Object.keys(counts).length === 0) this.db.query("DELETE FROM store_metadata WHERE key=?").run(UNREAD_COUNTS_KEY);
    else this.setMetadata(UNREAD_COUNTS_KEY, JSON.stringify(counts));
  }

  /** Startup already has the live index in memory. Joining it again can
   * scan every chat on disk even when there isn't a single unread row. */
  loadUnreadConversationIds({ includeDeleted = false }: { includeDeleted?: boolean } = {}): string[] {
    return this.db.query<{ conversation_id: string }, []>(`
      SELECT u.conversation_id FROM unread_conversations u
      ${includeDeleted ? "" : "JOIN conversations c ON c.id=u.conversation_id WHERE c.deleted_at IS NULL"}
      ORDER BY u.marked_at, u.conversation_id
    `).all().map((row) => row.conversation_id);
  }

  /** Change the unread mark and its optional badge together. A count change
   * keeps the original position, a newly marked chat follows all the rest. */
  applyUnreadState(state: UnreadState | UnreadChange): void {
    this.db.transaction(() => {
      if ("ids" in state) {
        this.saveUnreadConversationIds(state.ids);
        this.saveUnreadCounts(state.counts);
        return;
      }
      const { id, count } = state;
      if (count === null) this.db.query("DELETE FROM unread_conversations WHERE conversation_id=?").run(id);
      else {
        if (!this.has(id)) return;
        this.db.query(`
          INSERT INTO unread_conversations(conversation_id, marked_at)
          SELECT ?, MAX(?, COALESCE((SELECT MAX(marked_at) + 1 FROM unread_conversations), 0))
          WHERE NOT EXISTS (SELECT 1 FROM unread_conversations WHERE conversation_id=?)
        `).run(id, Date.now(), id);
      }
      // A plain dot toggles only the mark. Don't parse every badge for it.
      if ((state.previousCount ?? 1) === (count ?? 1)) return;
      const counts = this.loadUnreadCounts();
      if (count === null || count === 1) {
        if (!Object.hasOwn(counts, id)) return;
        delete counts[id];
      } else counts[id] = count;
      this.saveUnreadCounts(counts);
    }).immediate();
  }

  saveUnreadConversationIds(ids: Iterable<string>): void {
    const unique = [...new Set(ids)];
    this.db.transaction(() => {
      this.db.query("DELETE FROM unread_conversations").run();
      let markedAt = Date.now();
      for (const id of unique) if (this.has(id)) this.db.query("INSERT INTO unread_conversations(conversation_id, marked_at) VALUES (?, ?)").run(id, markedAt++);
    })();
  }

  loadQueuedMessages(): PersistedQueuedMessage[] {
    return this.db.query<{ payload_json: string }, []>("SELECT payload_json FROM queued_messages ORDER BY position, id").all().map((row) => JSON.parse(row.payload_json));
  }

  saveQueuedMessages(messages: PersistedQueuedMessage[]): void {
    this.db.transaction(() => {
      // Each save is a complete snapshot, including after a refusal or
      // unwind. Compare against storage inside this transaction. Appending
      // or taking the last item back need not rewrite earlier attachments.
      let prefix = 0;
      if (messages.length) {
        const positions = this.db.query<{ id: string; position: number }, []>("SELECT id, position FROM queued_messages ORDER BY position, id").all();
        // A gap or duplicate position calls for a full rebuild. Compare the
        // payload in SQLite so old image bytes don't come back into JS.
        if (positions.every((row, index) => row.position === index)) {
          const matches = this.db.query(`
            SELECT 1 FROM queued_messages WHERE id=? AND conversation_id=? AND timing=? AND source=? AND created_at=? AND payload_json=?
          `);
          for (const row of positions) {
            const next = messages[prefix];
            if (!next || row.id !== next.id || !matches.get(next.id, next.convId, next.timing, next.source, next.createdAt, JSON.stringify(next))) break;
            prefix++;
          }
        }
      }
      if (prefix) this.db.query("DELETE FROM queued_messages WHERE position>=?").run(prefix);
      else this.db.query("DELETE FROM queued_messages").run();
      for (let position = prefix; position < messages.length; position++) {
        const message = messages[position]!;
        this.db.query(`
          INSERT INTO queued_messages(id, conversation_id, position, timing, source, created_at, payload_json)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(message.id, message.convId, position, message.timing, message.source, message.createdAt, JSON.stringify(message));
      }
    }).immediate();
  }

  loadConversationBtwState(): ConversationBtwPersistenceState {
    const btws = new Map<string, ConversationBtw>();
    for (const row of this.db.query<{ conversation_id: string; payload_json: string }, []>("SELECT conversation_id, payload_json FROM btw_sessions").all()) {
      btws.set(row.conversation_id, JSON.parse(row.payload_json));
    }
    const seenSessionIds = new Map<string, Set<string>>();
    for (const row of this.db.query<{ conversation_id: string; session_id: string }, []>("SELECT conversation_id, session_id FROM btw_receipts").all()) {
      const ids = seenSessionIds.get(row.conversation_id) ?? new Set<string>();
      ids.add(row.session_id);
      seenSessionIds.set(row.conversation_id, ids);
    }
    return { btws, seenSessionIds };
  }

  /** One session and its new receipts share a commit. A refusal or
   * replayed close can add a receipt without changing an existing panel. */
  applyBtwChange(convId: string, panel: ConversationBtw | null | undefined, receipts: readonly string[]): void {
    this.db.transaction(() => {
      if (panel === null) {
        this.db.query("DELETE FROM btw_sessions WHERE conversation_id=?").run(convId);
      } else if (panel !== undefined) {
        this.db.query(`
          INSERT INTO btw_sessions(conversation_id, payload_json) VALUES (?, ?)
          ON CONFLICT(conversation_id) DO UPDATE SET payload_json=excluded.payload_json
        `).run(convId, JSON.stringify(panel));
      }
      for (const id of receipts) {
        this.db.query("INSERT OR IGNORE INTO btw_receipts(conversation_id, session_id) VALUES (?, ?)").run(convId, id);
      }
    })();
  }

  saveConversationBtwState(state: ConversationBtwPersistenceState): void {
    this.db.transaction(() => {
      this.db.query("DELETE FROM btw_sessions").run();
      this.db.query("DELETE FROM btw_receipts").run();
      for (const [id, btw] of state.btws) this.db.query("INSERT INTO btw_sessions(conversation_id, payload_json) VALUES (?, ?)").run(id, JSON.stringify(btw));
      for (const [id, receipts] of state.seenSessionIds) for (const receipt of receipts) this.db.query("INSERT INTO btw_receipts(conversation_id, session_id) VALUES (?, ?)").run(id, receipt);
    })();
  }

  private readStack(stack: "undo" | "redo"): TrashStackEntry[] {
    return this.db.query<{ entry_json: string }, [string]>("SELECT entry_json FROM sidebar_history WHERE stack=? ORDER BY position").all(stack).map((row) => JSON.parse(row.entry_json));
  }

  private writeStack(stack: "undo" | "redo", entries: TrashStackEntry[]): void {
    this.db.query("DELETE FROM sidebar_history WHERE stack=?").run(stack);
    entries.forEach((entry, position) => this.db.query("INSERT INTO sidebar_history(stack, position, entry_json) VALUES (?, ?, ?)").run(stack, position, JSON.stringify(entry)));
  }

  /** Append without deserializing and rewriting the complete stack. */
  private appendStackEntry(stack: "undo" | "redo", entry: TrashStackEntry): void {
    this.db.query(`
      INSERT INTO sidebar_history(stack, position, entry_json)
      SELECT ?, COALESCE(MAX(position) + 1, 0), ?
      FROM sidebar_history WHERE stack=?
    `).run(stack, JSON.stringify(entry), stack);
  }

  /** Pop only the last durable row; positions do not need global renumbering. */
  private popStackEntry(stack: "undo" | "redo"): TrashStackEntry | null {
    const row = this.db.query<{ position: number; entry_json: string }, [string]>(`
      SELECT position, entry_json FROM sidebar_history
      WHERE stack=? ORDER BY position DESC LIMIT 1
    `).get(stack);
    if (!row) return null;
    const entry = JSON.parse(row.entry_json) as TrashStackEntry;
    this.db.query("DELETE FROM sidebar_history WHERE stack=? AND position=?").run(stack, row.position);
    return entry;
  }

  pushTrashEntry(entry: TrashStackEntry): void {
    this.db.transaction(() => {
      this.appendStackEntry("undo", entry);
      this.db.query("DELETE FROM sidebar_history WHERE stack='redo'").run();
    })();
  }

  pushUndoEntry(entry: TrashStackEntry): void {
    this.db.transaction(() => { this.appendStackEntry("undo", entry); })();
  }

  pushRedoEntry(entry: TrashStackEntry): void {
    this.db.transaction(() => { this.appendStackEntry("redo", entry); })();
  }

  popUndoEntry(): TrashStackEntry | null {
    return this.db.transaction(() => this.popStackEntry("undo"))();
  }

  popRedoEntry(): TrashStackEntry | null {
    return this.db.transaction(() => this.popStackEntry("redo"))();
  }

  trashConversations(ids: string[], recordUndo = true): string[] {
    const unique = [...new Set(ids)].filter((id) => this.has(id));
    if (unique.length === 0) return [];
    this.db.transaction(() => {
      const now = Date.now();
      for (const id of unique) {
        this.db.query("UPDATE conversations SET deleted_at=?, storage_generation=storage_generation+1 WHERE id=? AND deleted_at IS NULL").run(now, id);
        this.db.query("DELETE FROM btw_sessions WHERE conversation_id=?").run(id);
        this.db.query("DELETE FROM btw_receipts WHERE conversation_id=?").run(id);
        this.db.query("DELETE FROM unread_conversations WHERE conversation_id=?").run(id);
      }
      this.faultInjection?.("delete.after-conversations");
      if (recordUndo) {
        this.appendStackEntry("undo", unique.length === 1 ? { type: "conversation", id: unique[0] } : { type: "conversations", ids: unique });
        this.db.query("DELETE FROM sidebar_history WHERE stack='redo'").run();
      }
      this.faultInjection?.("delete.before-commit");
    })();
    return unique;
  }

  /**
   * Delete conversations for good (app conversations, docs/app-api.md): no
   * trash, no undo entry. Rows referencing them cascade; payloads cloned from
   * them are rehomed by the blob-owner trigger.
   */
  purgeConversations(ids: string[]): string[] {
    const purged: string[] = [];
    this.transactKeepingClonesCurrent(ids, () => {
      for (const id of new Set(ids)) {
        const deleted = this.db.query("DELETE FROM conversations WHERE id=?").run(id).changes > 0;
        for (const table of ["queued_messages", "btw_sessions", "btw_receipts", "import_sources"]) {
          this.db.query(`DELETE FROM ${table} WHERE conversation_id=?`).run(id);
        }
        this.db.query("DELETE FROM conversation_runtime_revisions WHERE id=?").run(id);
        this.db.query("DELETE FROM store_metadata WHERE key=?").run(LOAD_START_KEY + id);
        this.remember(id, undefined);
        if (deleted) purged.push(id);
      }
    });
    return purged;
  }

  trashFolderRecursive(entry: Extract<TrashStackEntry, { type: "folder_recursive" }>, recordUndo = true): boolean {
    const existing = entry.conversationIds.filter((id) => this.has(id));
    if (!existing.length && entry.conversationIds.length) return false;
    this.db.transaction(() => {
      const now = Date.now();
      for (const id of existing) {
        this.db.query("UPDATE conversations SET deleted_at=?, storage_generation=storage_generation+1 WHERE id=?").run(now, id);
        this.db.query("DELETE FROM btw_sessions WHERE conversation_id=?").run(id);
        this.db.query("DELETE FROM btw_receipts WHERE conversation_id=?").run(id);
        this.db.query("DELETE FROM unread_conversations WHERE conversation_id=?").run(id);
      }
      if (recordUndo) {
        this.appendStackEntry("undo", entry);
        this.db.query("DELETE FROM sidebar_history WHERE stack='redo'").run();
      }
    })();
    return true;
  }

  restoreConversationsFromTrash(ids: string[]): Conversation[] {
    const restored: Conversation[] = [];
    this.restoreConversationSummariesFromTrash(ids);
    for (const id of ids) {
      const conv = this.load(id);
      if (conv) restored.push(conv);
    }
    return restored;
  }

  /** Sidebar undo does not need to deserialize any restored canonical bodies. */
  restoreConversationSummariesFromTrash(ids: string[]): PersistedConversationSummary[] {
    const restored: PersistedConversationSummary[] = [];
    this.db.transaction(() => {
      for (const id of ids) {
        const row = this.row(id, true);
        if (!row || row.deleted_at === null) continue;
        this.db.query("UPDATE conversations SET deleted_at=NULL, storage_generation=storage_generation+1 WHERE id=?").run(id);
        const summary = this.getSummary(id);
        if (summary) restored.push(summary);
      }
    })();
    return restored;
  }

  loadToolOutputs(id: string, toolCallIds?: readonly string[]): ToolOutputInfo[] | null {
    return this.db.transaction(() => this.loadVerifiedToolOutputs(id, toolCallIds))();
  }

  /** loadToolOutputs of every call for stored-reads.ts: true, then the outputs, a few messages' at a time. */
  *readAllToolOutputs(id: string): Generator<true | ToolOutputInfo, void> {
    this.db.exec("BEGIN");
    try {
      if (!this.has(id)) return;
      yield true;
      const rows = this.toolOutputRows(id);
      const group: ToolOutputGroup = { parts: [] };
      // Ask for four batches at once. Build only 32 results at a time.
      for (let start = 0; start < rows.length; start += 32) {
        if (start % 128 === 0) this.ahead?.toolResults(id, rows.slice(start, start + 128));
        const outputs = this.verifiedToolOutputs(id, rows.slice(start, start + 32), group);
        // Keep a verified message only while its results span two batches
        // of this same ordered read and SQLite snapshot.
        if (rows[start + 32]?.message_sequence !== group.sequence) {
          group.sequence = undefined;
          group.parts = [];
        }
        yield* outputs;
      }
    } finally { this.db.exec("ROLLBACK"); }
  }

  private loadVerifiedToolOutputs(id: string, toolCallIds?: readonly string[]): ToolOutputInfo[] | null {
    if (!this.has(id)) return null;
    const requestedIds = toolCallIds ? [...new Set(toolCallIds)] : null;
    if (requestedIds?.length === 0) return [];

    // Stay below conservative SQLite variable limits while still avoiding any
    // payload parsing for the thousands of off-screen results in a long chat.
    const started = this.ahead && requestedIds && requestedIds.length < 16 ? performance.now() : 0;
    const rows: ToolOutputRow[] = [];
    if (requestedIds) {
      for (let offset = 0; offset < requestedIds.length; offset += 400) {
        rows.push(...this.toolOutputRows(id, requestedIds.slice(offset, offset + 400)));
      }
    } else {
      rows.push(...this.toolOutputRows(id));
    }
    this.ahead?.toolResults(id, rows, started > 0 && performance.now() - started >= 0.25);
    return this.verifiedToolOutputs(id, rows);
  }

  private toolOutputRows(id: string, ids?: readonly string[]): ToolOutputRow[] {
    const idFilter = ids ? ` AND t.tool_call_id IN (${sqlPlaceholders(ids.length)})` : "";
    // Do not join the resolved_message_blobs UNION view here. SQLite
    // materializes that compound view before applying this conversation's
    // predicates, which turns an unwarmed Ctrl+I into a scan of every blob in
    // the database. Point-join the local row/alias and its owner instead.
    return this.db.query<ToolOutputRow, string[]>(`
      SELECT t.tool_call_id,t.message_sequence,t.ordinal
      FROM tool_outputs t
      WHERE t.conversation_id=?${idFilter} ORDER BY t.message_sequence, t.ordinal
    `).all(id, ...(ids ?? []));
  }

  private verifiedToolOutputs(id: string, rows: readonly ToolOutputRow[], group: ToolOutputGroup = { parts: [] }): ToolOutputInfo[] {
    const sequences = new Set(rows.map(row => row.message_sequence));
    if (group.sequence !== undefined) sequences.delete(group.sequence);
    const verified = this.verifiedMessages(id, [...sequences].sort((a, b) => a - b));
    return rows.map((row) => {
      if (row.message_sequence !== group.sequence) {
        const message = verified.get(row.message_sequence)!;
        group.sequence = row.message_sequence;
        group.parts = Array.isArray(message.content) ? message.content.filter(part => part.type === "tool_result") : [];
      }
      const part = group.parts[row.ordinal];
      if(!part || part.type!=="tool_result" || part.tool_use_id!==row.tool_call_id)throw new ConversationIntegrityError("Tool-output index does not match its verified message");
      const raw=part.content;
      const output = typeof raw === "string"
        ? raw
        : Array.isArray(raw)
          ? raw.filter((item: any) => item?.type === "text").map((item: any) => item.text ?? "").join("\n")
          : String(raw ?? "");
      return { toolCallId: row.tool_call_id, outputRef: toolOutputRef(row.message_sequence, row.ordinal), output };
    });
  }

  loadDisplayPage(
    id: string,
    turns: number,
    beforeEntryIndex?: number,
    windowOptions: HistoryWindowOptions = {},
  ): StoredDisplayHistoryPage | null {
    return this.db.transaction(() => this.loadVerifiedDisplayPage(id, turns, beforeEntryIndex, windowOptions))();
  }

  /** The pages page-reads.ts asks for, of one snapshot: the first and the chat's revision to `found`, then the older one. */
  readPages({ id, first, older }: PagesRequest, found: (page: FirstPage) => void): PageAnswer | null {
    return this.db.transaction((): PageAnswer | null => {
      const read = (request: PageRequest): PageAnswer => ({ request, page: this.loadVerifiedDisplayPage(id, request.turns, request.beforeEntryIndex,
        { ...request.options, ...(request.asksForSubagents ? { isOwnSubagent: this.ownSubagentTest(id) } : {}) }) });
      const answer = read(first), newest = answer.page;
      const olderFollows = older !== undefined && newest?.hasOlder === true;
      found({ ...answer, revision: this.runtimeCacheToken(id), olderFollows });
      return olderFollows
        ? read({ ...older, beforeEntryIndex: newest.startIndex, options: { ...older.options, beforeBlockIndex: newest.startBlockIndex } }) : null;
    })();
  }

  private ownSubagentTest(id: string): (sender: string) => boolean {
    const known = new Map<string, boolean>();
    return sender => {
      let own = known.get(sender);
      if (own === undefined) {
        const parent = this.db.query<{ parent: string | null }, [string]>(
          "SELECT json_extract(subagent_policy_json, '$.parentConversationId') AS parent FROM conversations WHERE id=? AND deleted_at IS NULL",
        ).get(sender)?.parent;
        known.set(sender, own = parent === id);
      }
      return own;
    };
  }

  /**
   * A whole display for stored-reads.ts: what a page says about the
   * conversation, then the entries as loadDisplayPage gives them, in one
   * snapshot that lasts until the last one is read or the generator returned.
   */
  *readWholeDisplay(id: string): Generator<WholeDisplayHead | DisplayEntry, void> {
    this.db.exec("BEGIN");
    try {
      const page = this.loadVerifiedDisplayPage(id, 1, 0, {});
      if (!page) return;
      const { entries: _none, ...head } = page;
      yield { ...head, readRevision: this.runtimeCacheToken(id) };
      let expected = 0;
      this.ahead?.entryForward(id, expected, page.totalEntries);
      for (const row of this.iterateRows<ProjectionRow, [string]>(`${DISPLAY_ROWS} WHERE d.conversation_id=? AND d.pinned=0 ORDER BY d.entry_index`, id)) {
        if (row.entry_index !== expected++) throw new ConversationIntegrityError("Requested display chunk is non-contiguous");
        yield voiceHistoryEntry(this.withPageImages(id, this.readDisplay(id, row).entry, row, page.totalEntries));
        this.ahead?.entryForward(id, expected, page.totalEntries);
      }
      if (expected !== page.totalEntries) throw new ConversationIntegrityError("Requested display chunk is non-contiguous");
    } finally { this.db.exec("ROLLBACK"); }
  }

  /** Only images close to the newest edge are sent; clients fetch older ones by id. */
  private withPageImages(id: string, entry: DisplayEntry, row: ProjectionRow, total: number): DisplayEntry {
    return row.entry_index < total - RECENT_HISTORY_IMAGE_PAYLOAD_ENTRIES
      ? compactOldImages(entry, row.entry_index, total) : this.withStoredImages(id, entry, row.user_index);
  }

  /** Old projections have no result positions. A page has fewer occurrences
   * of a reused call ID than the output request returns. Align only the
   * complete turns we can identify by prompt number, without reading bodies. */
  private locateLegacyResults(id: string, entries: DisplayEntry[], firstUser: number, users: number): void {
    const start = entries.findIndex(entry => entry.type === "user");
    if (start < 0 || !entries.some(entry => entry.type === "ai"
        && entry.blocks.some(block => block.type === "tool_result" && block.outputRef === undefined))) return;
    const blocks: Extract<Block, { type: "tool_result" }>[] = [];
    for (let i = start; i < entries.length; i++) {
      const entry = entries[i]!;
      if (entry.type === "ai") for (const block of entry.blocks) if (block.type === "tool_result") blocks.push(block);
    }
    if (!blocks.length) return;
    const bounds = this.db.query<{ sequence: number }, [string, number, number]>(`
      SELECT sequence FROM messages WHERE conversation_id=? AND is_real_user=1 ORDER BY sequence LIMIT ? OFFSET ?
    `).all(id, users + 1, firstUser);
    if (bounds.length < users) return;
    const rows = this.db.query<ToolOutputRow, [string, number, number, number]>(`
      SELECT tool_call_id,message_sequence,ordinal FROM tool_outputs
      WHERE conversation_id=? AND message_sequence>? AND message_sequence<?
      ORDER BY message_sequence,ordinal LIMIT ?
    `).all(id, bounds[0]!.sequence, bounds[users]?.sequence ?? Number.MAX_SAFE_INTEGER, blocks.length + 1);
    // The cursor can end mid-turn. Never shift an output over an omitted result.
    if (rows.length !== blocks.length || rows.some((row, i) => row.tool_call_id !== blocks[i]!.toolCallId
        || (blocks[i]!.outputRef !== undefined && blocks[i]!.outputRef !== toolOutputRef(row.message_sequence, row.ordinal)))) return;
    rows.forEach((row, i) => { blocks[i]!.outputRef = toolOutputRef(row.message_sequence, row.ordinal); });
  }

  private loadVerifiedDisplayPage(
    id: string,
    turns: number,
    beforeEntryIndex: number | undefined,
    windowOptions: HistoryWindowOptions,
  ): StoredDisplayHistoryPage | null {
    assertSafeId(id);
    type DisplayHead = Pick<ConversationRow, "provider" | "model" | "effort" | "fast_mode" | "ultrafast_mode"
      | "updated_at" | "last_context_tokens" | "display_entry_count" | "stored_message_count">;
    const row = this.db.query<DisplayHead, [string]>(`
      SELECT provider, model, effort, fast_mode, ultrafast_mode, updated_at, last_context_tokens,
             display_entry_count, stored_message_count
      FROM conversations WHERE id=? AND deleted_at IS NULL
    `).get(id);
    if (!row) return null;
    const total = row.display_entry_count;
    const endIndex = Math.max(0, Math.min(beforeEntryIndex === undefined ? total : Math.floor(beforeEntryIndex), total));
    const endBlockIndex = endIndex < total ? Math.max(0, Math.floor(windowOptions.beforeBlockIndex ?? 0)) : 0;
    // User ordinals are contiguous and only user entries have one. Seek backward
    // through the covering user index instead of counting type='user' in the
    // payload-bearing table. That count reads the entire transcript on every
    // open/backfill, including overflow pages for large historical entries.
    const lastUser = this.db.query<{ user_index: number }, [string, number]>(`
      SELECT user_index FROM display_entries
      WHERE conversation_id=? AND pinned=0 AND user_index>=0 AND entry_index<?
      ORDER BY user_index DESC LIMIT 1
    `).get(id, endIndex);
    const usersBeforeEnd = (lastUser?.user_index ?? -1) + 1;
    const limits = pageWindowLimits(windowOptions, usersBeforeEnd);
    const safeTurns = limits.prompts ?? Math.max(1, Math.floor(Number.isFinite(turns) ? turns : 1));
    const startUserIndex = Math.max(0, usersBeforeEnd - safeTurns);
    // The covering index counts automated prompts, too. In chat, let the lazy
    // reader stop at the visible turn, row or byte limit instead.
    const startIndex = !limits.rowTarget?.chat && usersBeforeEnd > 0
      ? this.db.query<{ entry_index: number }, [string, number]>(`
          SELECT entry_index FROM display_entries WHERE conversation_id=? AND pinned=0 AND user_index=? LIMIT 1
        `).get(id, startUserIndex)?.entry_index ?? 0
      : 0;
    const pinnedEntries = this.db.query<ProjectionRow, [string]>(`${DISPLAY_ROWS}
      WHERE d.conversation_id=? AND d.pinned=1 ORDER BY d.entry_index
    `).all(id).map((entry) => this.readDisplay(id, entry).entry);
    const withImages = (entry: DisplayEntry, row: ProjectionRow): DisplayEntry => this.withPageImages(id, entry, row, total);
    let window: HistoryWindow;
    if (!limits.rowTarget && limits.byteBudget === undefined && endBlockIndex === 0) {
      const selected = this.db.query<ProjectionRow, [string, number, number]>(`${DISPLAY_ROWS}
        WHERE d.conversation_id=? AND d.pinned=0 AND d.entry_index>=? AND d.entry_index<? ORDER BY d.entry_index
      `).all(id, startIndex, endIndex);
      if(selected.length!==endIndex-startIndex || selected.some((entry,index)=>entry.entry_index!==startIndex+index))throw new ConversationIntegrityError("Requested display chunk is non-contiguous");
      const entries=selected.map(entry=>withImages(this.readDisplay(id, entry).entry, entry));
      window = { entries, startIndex, startBlockIndex: 0, userEntries: usersBeforeEnd - startUserIndex };
    } else {
      // Read newest-first and stop at the budget: one long agent turn can hold
      // megabytes of rounds that the client never scrolls to.
      const lastIndex = endBlockIndex > 0 ? endIndex : endIndex - 1;
      const folded = limits.elideFoldedWork === true || limits.chatRanges === true;
      const store = this;
      const candidates = function* (): Generator<HistoryWindowCandidate> {
        let expected = lastIndex;
        store.ahead?.entriesBack(id, lastIndex);
        for (const row of store.iterateRows<ProjectionRow, [string, number, number]>(`${DISPLAY_ROWS}
          WHERE d.conversation_id=? AND d.pinned=0 AND d.entry_index>=? AND d.entry_index<=? ORDER BY d.entry_index DESC
        `, id, startIndex, lastIndex)) {
          if (row.entry_index !== expected--) throw new ConversationIntegrityError("Requested display chunk is non-contiguous");
          store.ahead?.entry(row.entry_index);
          const read = store.readDisplay(id, row, {
            folded,
            // A folded viewport looks through a whole entry for its reply.
            ...(!folded && limits.byteBudget !== undefined && !limits.rowTarget?.folded ? { tail: {
              bytes: limits.byteBudget, endBlock: endBlockIndex > 0 && row.entry_index === endIndex ? endBlockIndex : Number.POSITIVE_INFINITY,
            } } : {}),
          });
          const index = row.entry_index;
          if (read.entry.type !== "user" || !read.entry.images?.length) yield { index, ...read };
          else if (limits.optionalImagePayloads && index >= total - RECENT_HISTORY_IMAGE_PAYLOAD_ENTRIES && read.entry.images.some(image => !image.base64)) {
            yield { index, entry: withoutImageBytes(read.entry), withImages: () => store.withStoredImages(id, read.entry, row.user_index) };
          } else yield { index, entry: withImages(read.entry, row) };
        }
        if (expected >= startIndex) throw new ConversationIntegrityError("Requested display chunk is non-contiguous");
      };
      window = selectHistoryWindow(candidates(), turns, endIndex, endBlockIndex, limits);
    }
    const { entries } = window;
    if (!limits.chatRanges && window.userEntries) this.locateLegacyResults(id, entries, usersBeforeEnd - window.userEntries, window.userEntries);
    return {
      convId: id,
      provider: row.provider,
      model: row.model,
      effort: row.effort,
      fastMode: row.ultrafast_mode === 1 ? "ultrafast" : row.fast_mode === 1,
      contextTokens: row.last_context_tokens,
      toolOutputsIncluded: false,
      pinnedEntries,
      entries,
      startIndex: window.startIndex,
      startBlockIndex: window.startBlockIndex,
      startUserIndex: usersBeforeEnd - window.userEntries,
      endIndex,
      endBlockIndex,
      totalEntries: total,
      hasOlder: window.startIndex > 0 || window.startBlockIndex > 0,
      source: {
        baseSize: this.getConversationFileStat(id).fileSize,
        baseMtimeMs: row.updated_at,
        baseCtimeMs: row.updated_at,
        unwindSize: null,
        unwindMtimeMs: null,
        unwindHash: null,
      },
      storedMessageCount: row.stored_message_count,
    };
  }

  /** What load_display_blocks asks for (display-blocks.ts), of one snapshot; null when there is no such chat. */
  readDisplayBlocks(id: string, request: DisplayBlocksRequest): StoredDisplayBlocks | null {
    return this.db.transaction(() => {
      const row = this.counters(id);
      if (!row) return null;
      return { ...answerDisplayBlocks(request, this.displayBlocks(id, request)), storedMessageCount: row.stored_message_count, revision: this.runtimeCacheToken(id) };
    })();
  }

  /** The blocks of a chat's display, a stored part at a time. The last one stays in hand: ranges may be a block each. */
  private displayBlocks(id: string, request: DisplayBlocksRequest): BlocksFrom {
    const { folded } = request;
    // Forward selections already benefit from the system's sequential reads.
    let checkForColdRead = this.ahead && request.ranges.length >= 16 && request.maxBytes >= 32 * 1024
      && request.ranges.some((range, i, ranges) => i > 0 && range.entry < ranges[i - 1]!.entry);
    const entries = this.db.query<ProjectionRow, [string, number]>(`${DISPLAY_ROWS} WHERE d.conversation_id=? AND d.pinned=0 AND d.entry_index=?`);
    const column = folded ? "fold" : "full";
    type PartRow = { part: number; first_block: number; json: string; hash: string };
    const select = `SELECT part, first_block, ${column}_json AS json, ${column}_hash AS hash FROM display_parts WHERE conversation_id=? AND pinned=0 AND entry_index=?`;
    const byPart = this.db.query<PartRow, [string, number, number]>(`${select} AND part=?`);
    const locate = this.displayPartLocator(id, 0);
    let index = -1, count = 0, whole: Block[] | null = null;
    let part = -1, first = 0, read: Block[] = [], partBytes = 0, hintedUntil = 0;
    return (entry, from, until, remainingBytes) => {
      if (entry !== index) {
        // A warm SQLite pager can answer even with a cold file. Wait for
        // a slow lookup before asking for the rest of the requested rows.
        const started = checkForColdRead ? performance.now() : 0;
        const row = entries.get(id, entry);
        if (checkForColdRead && performance.now() - started >= 0.25) {
          checkForColdRead = false;
          try { this.ahead?.displayBlocks(id, request); } catch { /* Only a hint. */ }
        }
        const head = row && this.verifiedDisplay(row) as DisplayEntry & { parts?: number };
        index = entry; part = -1; read = []; hintedUntil = 0;
        whole = head?.type === "ai" && head.parts === undefined ? head.blocks : null;
        count = head?.type === "ai" ? head.parts ?? head.blocks.length : 0;
      }
      if (from >= count) return null;
      if (whole) return whole.slice(from, from + 1);
      const end = first + read.length;
      if (part < 0 || from < first || from >= end) {
        const next = part >= 0 && from === end;
        const number = next ? part + 1 : locate(entry, from);
        if (this.ahead && next && number >= hintedUntil) {
          // Only after consuming a part. Estimate from its size how many
          // more fit both the requested range and this answer's budget.
          const batch = displayBatchSize(remainingBytes, partBytes, (Math.min(until, count) - from) / read.length);
          if (batch) {
            this.ahead.displayParts(id, 0, entry, folded, { from: number, count: batch });
            hintedUntil = number + batch;
          }
        }
        const found = number < 0 ? null : byPart.get(id, entry, number);
        const broken = (what: string) => new ConversationIntegrityError(`Archive display chunk failed at entry ${entry}: ${what}`);
        if (!found) throw broken("parts are missing");
        read = this.verifiedPart<Block[]>(entry, found);
        partBytes = Buffer.byteLength(found.json);
        if (!folded) unpackBlocks(read);
        ({ part, first_block: first } = found);
        if ((next && first !== end) || from < first || from >= first + read.length || first + read.length > count) throw broken("parts are not contiguous");
      }
      return read.slice(from - first);
    };
  }

  searchTitles(query: string, limit = 50): PersistedConversationSummary[] {
    const terms = query.trim().split(/\s+/).filter(Boolean);
    if (terms.length === 0) return [];
    const ftsQuery = terms.map((term) => `"${term.replaceAll('"', '""')}"*`).join(" AND ");
    return this.db.query<ConversationRow, [string, number]>(`
      SELECT c.* FROM conversation_title_fts f
      JOIN conversations c ON c.id=f.conversation_id
      WHERE conversation_title_fts MATCH ? AND c.deleted_at IS NULL
      ORDER BY c.updated_at DESC LIMIT ?
    `).all(ftsQuery, Math.max(1, Math.floor(limit))).map((row) => this.summaryFromRow(row));
  }

  exportConversation(id: string, includeDeleted = false): Record<string, unknown> | null {
    const conv = this.load(id, includeDeleted);
    if (!conv) return null;
    const generation = this.row(id, includeDeleted)!.storage_generation;
    return {
      version: 20,
      id: conv.id,
      provider: conv.provider,
      model: conv.model,
      effort: conv.effort,
      fastMode: conv.fastMode,
      messages: conv.messages,
      activeContext: conv.activeContext ?? null,
      createdAt: conv.createdAt,
      updatedAt: conv.updatedAt,
      lastContextTokens: conv.lastContextTokens,
      marked: conv.marked,
      pinned: conv.pinned,
      muted: conv.muted === true,
      sortOrder: conv.sortOrder,
      folderId: conv.folderId ?? null,
      title: conv.title,
      goal: conv.goal ?? null,
      subagentMaxDepth: conv.subagentMaxDepth ?? null,
      subagentPolicy: conv.subagentPolicy ?? null,
      toolPolicy: conv.toolPolicy ?? null,
      storageGeneration: generation,
      lastUnwindReceipt: this.getLastUnwindReceipt(conv),
    };
  }

  exportAll(destination: string): ExportManifest {
    const dest = resolve(destination);
    if (existsSync(dest) && readdirSync(dest).length > 0) throw new Error(`Export destination must be absent or empty: ${dest}`);
    mkdirSync(dest, { recursive: true, mode: 0o700 });
    const convDir = join(dest, "conversations");
    mkdirSync(convDir, { recursive: true, mode: 0o700 });
    const deletedDir = join(dest, "trash");
    mkdirSync(deletedDir, { recursive: true, mode: 0o700 });
    const manifest: ExportManifest = { version: 1, exportedAt: Date.now(), conversations: [], files: {} };
    const imageIds = new Set<string>();
    const collectImages = (value: Record<string, unknown>) => {
      for (const message of value.messages as StoredMessage[]) {
        if (!Array.isArray(message.content)) continue;
        for (const block of message.content) {
          if (block.type !== "tool_result") continue;
          for (const image of block.attachments ?? []) {
            imageIds.add(image.id);
            if (image.video) imageIds.add(image.video.id);
            if (image.drawing) imageIds.add(image.drawing.id);
          }
        }
      }
    };
    for (const summary of this.listSummaries()) {
      const value = this.exportConversation(summary.id)!;
      collectImages(value);
      const body = JSON.stringify(value, null, 2);
      writeFileSync(join(convDir, `${summary.id}.json`), body, { mode: 0o600 });
      manifest.conversations.push({ id: summary.id, sha256: sha256(body), bytes: Buffer.byteLength(body) });
    }
    const deletedIds = this.deletedIds().sort();
    for (const id of deletedIds) {
      const value = this.exportConversation(id, true)!;
      collectImages(value);
      const body = JSON.stringify(value, null, 2);
      writeFileSync(join(deletedDir, `${id}.json`), body, { mode: 0o600 });
      manifest.conversations.push({ id, sha256: sha256(body), bytes: Buffer.byteLength(body), deleted: true });
    }
    const auxiliary: Record<string, unknown> = {
      "folders.json": { version: 1, folders: this.loadFolders() },
      "folder-instructions.json": { version: 1, instructions: Object.fromEntries(this.loadFolderInstructions()) },
      "unread.json": { version: 1, conversationIds: this.loadUnreadConversationIds() },
      "message-queue.json": { version: 1, messages: this.loadQueuedMessages() },
      "btw.json": {
        version: 2,
        conversations: Object.fromEntries(this.loadConversationBtwState().btws),
        seenSessionIds: Object.fromEntries([...this.loadConversationBtwState().seenSessionIds].map(([id, ids]) => [id, [...ids]])),
      },
      "trash/trash.json": this.readStack("undo"),
      "trash/redo.json": this.readStack("redo"),
    };
    for (const [name, value] of Object.entries(auxiliary)) {
      const body = JSON.stringify(value, null, 2);
      writeFileSync(join(dest, name), body, { mode: 0o600 });
      manifest.files[name] = sha256(body);
    }
    // Attached images live outside the database, content-addressed by sha256.
    for (const name of copyStoredImages(imageIds, join(dest, "attachments"))) {
      manifest.files[`attachments/${name}`] = sha256(readFileSync(join(dest, "attachments", name)));
    }
    writeFileSync(join(dest, "manifest.json"), JSON.stringify(manifest, null, 2), { mode: 0o600 });
    return manifest;
  }

  importLegacyIfNeeded(): LegacyImportReport {
    const startedAt = Date.now();
    if (this.metadata("legacy_import_complete") === "1") {
      return { status: "not-needed", discovered: 0, imported: 0, reused: 0, skipped: [], startedAt, completedAt: Date.now() };
    }
    const liveDir = conversationsDir();
    const liveSources = (existsSync(liveDir) ? readdirSync(liveDir) : [])
      .filter((name) => name.endsWith(".json"))
      .map((filename) => ({
        id: filename.slice(0, -5),
        path: join(liveDir, filename),
        deleted: false,
      }));
    const deletedSources = legacy.listTrashedConversationIds().map((id) => ({
      id,
      path: join(trashDir(), `${id}.json`),
      deleted: true,
    }));
    const sources = [...liveSources, ...deletedSources]
      .sort((a, b) => a.id.localeCompare(b.id) || Number(a.deleted) - Number(b.deleted));
    const sourceCounts = new Map<string, number>();
    for (const source of sources) sourceCounts.set(source.id, (sourceCounts.get(source.id) ?? 0) + 1);
    const duplicateIds = new Set([...sourceCounts].filter(([, count]) => count > 1).map(([id]) => id));

    let imported = 0;
    let reused = 0;
    const skipped: Array<{ id: string; error: string }> = [...duplicateIds].map((id) => ({
      id,
      error: "conversation exists in both live and trash legacy directories",
    }));
    let lastProgressAt = startedAt;
    log("info", `sqlite import: starting ${sources.length} legacy conversation(s) (${liveSources.length} live, ${deletedSources.length} deleted)`);
    try {
      this.saveFolders(legacy.loadFolders());
      this.saveFolderInstructions(legacy.loadFolderInstructions());
    } catch (error) {
      return { status: "incomplete", discovered: sources.length, imported, reused, skipped: [...skipped, { id: "<folders>", error: String(error) }], startedAt, completedAt: Date.now() };
    }

    for (let index = 0; index < sources.length; index++) {
      const sourceInfo = sources[index];
      const { id, path, deleted } = sourceInfo;
      if (duplicateIds.has(id)) continue;
      try {
        const statBefore = statSync(path);
        const source = readFileSync(path);
        const hash = sha256(source);
        const prior = this.db.query<{ source_sha256: string }, [string]>("SELECT source_sha256 FROM import_sources WHERE conversation_id=?").get(id);
        const priorRow = this.row(id, true);
        if (prior?.source_sha256 === hash && priorRow && (priorRow.deleted_at !== null) === deleted) {
          reused++;
        } else {
          const conv = deleted ? legacy.loadTrashedConversation(id) : legacy.load(id);
          if (!conv) throw new Error("legacy loader rejected the conversation");
          const entry = legacy.indexEntryFromConversation(conv);
          const receipt = legacy.getLastUnwindReceipt(conv);
          const statAfter = statSync(path);
          if (statBefore.size !== statAfter.size || statBefore.mtimeMs !== statAfter.mtimeMs) throw new Error("source changed during stable read");
          this.db.transaction(() => {
            this.save(conv, { forceMessages: true, generation: Math.max(1, entry.storageGeneration) });
            this.db.query("DELETE FROM unwind_receipts WHERE conversation_id=?").run(id);
            if (receipt) {
              this.db.query(`
                INSERT INTO unwind_receipts(
                  conversation_id, operation_id, user_message_index,
                  history_total_entries, superseded_queue_ids_json
                ) VALUES (?, ?, ?, ?, '[]')
              `).run(id, receipt.operationId, receipt.userMessageIndex, receipt.historyTotalEntries);
            }
            if (deleted) {
              this.db.query("UPDATE conversations SET deleted_at=? WHERE id=?").run(startedAt, id);
              this.db.query("DELETE FROM unread_conversations WHERE conversation_id=?").run(id);
              this.db.query("DELETE FROM btw_sessions WHERE conversation_id=?").run(id);
              this.db.query("DELETE FROM btw_receipts WHERE conversation_id=?").run(id);
            }
            this.db.query(`
              INSERT INTO import_sources(conversation_id, source_size, source_mtime_ms, source_generation, source_sha256, imported_at)
              VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT(conversation_id) DO UPDATE SET source_size=excluded.source_size,
                source_mtime_ms=excluded.source_mtime_ms, source_generation=excluded.source_generation,
                source_sha256=excluded.source_sha256, imported_at=excluded.imported_at
            `).run(id, statBefore.size, statBefore.mtimeMs, entry.storageGeneration, hash, Date.now());
          })();
          imported++;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        skipped.push({ id, error: message });
        log("error", `sqlite import: skipped ${id}: ${message}`);
      }
      const now = Date.now();
      if (index + 1 === sources.length || (index + 1) % 100 === 0 || now - lastProgressAt >= 2_000) {
        log("info", `sqlite import: ${index + 1}/${sources.length} source(s), ${imported} imported, ${reused} reused, ${skipped.length} skipped`);
        lastProgressAt = now;
      }
    }

    if (skipped.length === 0) {
      try {
        this.db.transaction(() => {
          this.saveUnreadConversationIds(legacy.loadUnreadConversationIds());
          this.saveQueuedMessages(legacy.loadQueuedMessages());
          this.saveConversationBtwState(legacy.loadConversationBtwState());
          this.writeStack("undo", legacy.loadTrashStackSnapshot());
          this.writeStack("redo", legacy.loadRedoStackSnapshot());
        })();
      } catch (error) {
        skipped.push({ id: "<auxiliary>", error: error instanceof Error ? error.message : String(error) });
      }
    }
    const status = skipped.length === 0 ? "complete" : "incomplete";
    if (status === "complete") {
      this.setMetadata("legacy_import_complete", "1");
      this.setMetadata("canonical_backend", "sqlite");
    }
    const report = { status, discovered: sources.length, imported, reused, skipped, startedAt, completedAt: Date.now() } satisfies LegacyImportReport;
    this.setMetadata("legacy_import_report", JSON.stringify(report));
    log(status === "complete" ? "info" : "error", `sqlite import: ${status} in ${report.completedAt - startedAt} ms (${imported} imported, ${reused} reused, ${skipped.length} skipped)`);
    return report;
  }

  explain(sql: string): Array<Record<string, unknown>> {
    if (!/^\s*select\b/i.test(sql)) throw new Error("EXPLAIN helper accepts SELECT statements only");
    return this.db.query<Record<string, unknown>, []>(`EXPLAIN QUERY PLAN ${sql}`).all();
  }
}
