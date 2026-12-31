import type { FastMode } from "@exocortex/shared/messages";
/**
 * Message and block model for exocortexd.
 *
 * Re-exports the shared domain types and adds daemon-specific
 * types: API-level content blocks, API messages (for conversation
 * storage / replay), and the Conversation type.
 */

// ── Shared domain types (single source of truth) ────────────────────

export * from "@exocortex/shared/messages";

// ── API-level types (for stored conversations / API replay) ─────────

import { voiceIds, CONTEXT_COMPACTION_FINISHED_KIND, DEFAULT_EFFORT, LEGACY_CALL_STATUS_KIND, createMessageMetadata, type ProviderId, type ModelId, type EffortLevel, type MessageMetadata, type ConversationSummary, type FolderSummary, type ImageAttachment, type ImageRef, type ConversationGoal, type ToolCallPresentation, type UserMessageAutomation } from "@exocortex/shared/messages";
import type { AssistantProviderData } from "./providers/provider-data";
import { createHash } from "crypto";
import { updateCheckpointTailHash } from "./checkpoint-tail-integrity";
import { archiveWindow, findLatestNotice, provenArchiveHashes, provenReplayEdge, assertCanonicalMessage, replayHistoryCount, type ArchiveWindow } from "./conversation-window";

export interface ContextTokenBreakdown {
  userText: number;
  userImage: number;
  assistantText: number;
  toolUse: number;
  toolResultText: number;
  toolResultImage: number;
  thinking: number;
  providerReasoning: number;
  systemHint: number;
}

export interface MessageContextTokenAttribution {
  version: 1;
  provider: ProviderId;
  model: ModelId;
  /** Signature of the message content/provider replay state this attribution describes. */
  signature: string;
  /** Provider-reported total context tokens calibrated onto this message. */
  totalTokens: number;
  /** Provider-reported context tokens calibrated onto replay-relevant message categories. */
  breakdown: ContextTokenBreakdown;
  /** How this attribution was produced. */
  source: "provider_calibrated" | "estimated";
  updatedAt: number;
}

export type ApiContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } }
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown>; presentation?: ToolCallPresentation }
  | {
    type: "tool_result";
    tool_use_id: string;
    content: string | unknown[];
    is_error?: boolean;
    /** Daemon-only: images this call showed the user (attach tool). Provider request builders ignore it. */
    attachments?: ImageRef[];
  };

export interface ApiMessage {
  role: "user" | "assistant";
  content: string | ApiContentBlock[];
  /**
   * Optional persistence/display metadata. Provider request builders ignore it;
   * the daemon uses it for model-visible checkpoint/system notices.
   */
  metadata?: Readonly<MessageMetadata> | null;
  providerData?: AssistantProviderData;
  contextTokens?: Readonly<MessageContextTokenAttribution> | null;
  /** Daemon-only rewind metadata; provider request builders intentionally ignore it. */
  contextCheckpoint?: StoredUserContextCheckpoint;
}

/** A particular follow-up within a delegated task. */
export interface SubagentQuestion { id: string; number: number }

/** A message with optional metadata for persistence. */
export interface StoredMessage {
  // `metadata` and `contextTokens` are replaced, never edited: a save finds what changed by reference (chat-writes.ts).
  role: "user" | "assistant" | "system" | "system_instructions";
  content: string | ApiContentBlock[];
  metadata: Readonly<MessageMetadata & {
    /** A child turn's final answer carries its notification ID. Intermediate rounds carry false.
     * Legacy rows have neither. A replay can finish with a different startedAt than the task. */
    subagentTaskResult?: string | false;
    /** Journal identity of the completed child turn, even on a manual replay with no new prompt. */
    subagentTaskTurnId?: string;
    /** The last follow-up question admitted for this exact child notification. */
    subagentTaskQuestion?: number;
    /** A question reopens a prior obligation even if the child has not answered yet. */
    subagentPromptQuestion?: SubagentQuestion;
  }> | null;
  providerData?: AssistantProviderData;
  contextTokens?: Readonly<MessageContextTokenAttribution> | null;
  /** Context/replay state immediately before this real user message was added. */
  contextCheckpoint?: StoredUserContextCheckpoint;
}

/**
 * A small durable reference to a rewindable provider context. The opaque replay
 * itself remains single-copy in Conversation.activeContext; user messages only
 * record the cursor and token status needed to restore it safely.
 */
export interface StoredUserContextCheckpoint {
  version: 1;
  provider: ProviderId;
  model: ModelId;
  /** Active compact window at this point, or null for an uncompacted transcript. */
  windowId: string | null;
  /** Number/hash of replay-history messages before the user message. */
  transcriptHistoryCount: number;
  transcriptPrefixHash: string;
  /** Context shown in the statusline after returning to this point. */
  contextTokens: number | null;
  /** Claude chats: the older rows a load beginning at this message needs (load-start.ts). */
  loadStart?: ConversationLoadStart;
}

/** Sequences of stored rows. They hold only while `sequence` is still the prompt's own. */
export interface ConversationLoadStart {
  sequence: number;
  /** The system instructions before the prompt. */
  instructions: number[];
  /** The last notice of each kind before it, and the last compaction. */
  notices: number[];
}

/**
 * A compact provider replay kept separately from the immutable, user-visible
 * transcript. History appended after transcriptHistoryCount is replayed as a
 * canonical tail. The checkpoint stays immutable until a later compaction
 * replaces it, which makes that tail safely rewindable.
 */
export interface ActiveContext {
  version: 1;
  /** Checkpoint-relative fingerprints; prior audit bytes are verified on access. */
  historyHashMode?: "checkpoint_tail_v1";
  kind: "openai_native" | "plaintext";
  /** Provider/model that created the checkpoint (plaintext remains portable). */
  provider: ProviderId;
  model: ModelId;
  /** Native OpenAI blobs are scoped to the account that created them. */
  accountScope?: string;
  messages: ApiMessage[];
  /** Number of model-history messages represented by messages. */
  transcriptHistoryCount: number;
  /** Replay cursor fingerprint. Superseded archive content is checked on access. */
  transcriptPrefixHash: string;
  /**
   * Fixed transcript boundary represented by the latest compaction item itself.
   * Legacy checkpoints advanced transcriptHistoryCount after each turn while
   * this cursor stayed fixed. New checkpoints keep both at this boundary.
   * Optional only for persisted checkpoints created before this field existed.
   */
  compactionHistoryCount?: number;
  compactionPrefixHash?: string;
  /** Logical provider window installed by the latest compaction. */
  windowId: string;
  windowNumber: number;
  compactedAt: number;
  compactionCount: number;
}

// ── Conversation state ──────────────────────────────────────────────

/** Hard safety ceilings for recursively spawned native exo subagents. */
export const MAX_EXO_SUBAGENT_DEPTH = 8;
export const MAX_ACTIVE_EXO_SUBAGENTS_PER_PARENT = 32;
export const MAX_ACTIVE_EXO_SUBAGENTS_GLOBAL = 64;

export interface SubagentPolicy {
  /** Conversation that created this worker. Null is reserved for external/debug clients. */
  parentConversationId: string | null;
  /** Inert legacy storage field; no longer controls capabilities. */
  allowEdits: boolean;
  /** Snapshot of the parent's effective folder/conversation instructions at creation. */
  parentSystemInstructions: string;
  /** Nesting depth: 1 for a top-level conversation's child, 2 for its grandchild. Absent on older records means 1. */
  depth?: number;
  /** Spawned with detach:true, so its follow-up turns are not relayed to the parent. */
  detached?: boolean;
  /** Its initial prompt, whitespace collapsed and clipped: what its entry in the parent's Tasks panel shows. */
  taskLabel?: string;
  /** Moved under another parent with exo reparent: its next turn is told who the parent is now. */
  reparented?: boolean;
}

export interface Conversation {
  id: string;
  provider: ProviderId;
  model: ModelId;
  effort: EffortLevel;
  fastMode: FastMode;
  /** Materialized rows only for a sparse SQLite runtime window. Durable sequence/
   * count APIs live in conversation-window.ts; rewrites require getFullAsync. */
  messages: StoredMessage[];
  /** Compact model replay; never used to render or count the visible chat. */
  activeContext?: ActiveContext | null;
  createdAt: number;
  updatedAt: number;
  lastContextTokens: number | null;
  marked: boolean;
  pinned: boolean;
  /** Whether this conversation is explicitly muted. */
  muted?: boolean;
  sortOrder: number;
  /** Folder containing this conversation. Null means the sidebar root. */
  folderId?: string | null;
  /** Conversation title. The daemon owns automatic title generation. */
  title: string;
  /** Optional persistent objective that can auto-continue while active. */
  goal?: ConversationGoal | null;
  /**
   * Remaining native exo nesting budget for autonomous continuations of this
   * conversation. Null/omitted means a root/user-started turn.
   */
  subagentMaxDepth?: number | null;
  /** Worker identity and inherited parent constraints, not tool restrictions. */
  subagentPolicy?: SubagentPolicy | null;
  /** Opaque historical payload for lossless storage/export, never interpreted as capabilities. */
  toolPolicy?: unknown;
}

/**
 * True if a message contains any tool_result blocks.
 *
 * Used to distinguish "real" user messages from the tool_result
 * containers the API requires between tool_use and the next
 * assistant turn.  Uses `some()` (not `every()`) so that
 * tool_result messages with extra content — such as context
 * pressure hints injected by the agent loop — are still
 * recognised as tool-result messages.  This matches the logic
 * in display.ts, which folds any message with tool_results
 * into the AI entry.  Without this consistency, unwindTo's
 * user-message index drifts from the TUI's index and the
 * splice can land between a tool_use and its tool_result,
 * bricking the conversation.
 */
export function isToolResultMessage(msg: StoredMessage): boolean {
  if (typeof msg.content === "string") return false;
  return msg.content.length > 0 && msg.content.some(b => b.type === "tool_result");
}

/**
 * A model-visible system notice is stored with role="user" so providers see it
 * in conversation history, but is tagged metadata.system=true so app UX treats
 * it like a daemon/system notice rather than a user-authored prompt.
 */
export function isModelVisibleSystemNotice(msg: Pick<StoredMessage, "role" | "metadata">): boolean {
  return msg.role === "user" && msg.metadata?.system === true;
}

/** Create a model-visible system notice with standard metadata. */
export function createModelVisibleSystemNotice(
  text: string,
  model: ModelId,
  kind: string,
  startedAt = Date.now(),
  automation?: UserMessageAutomation,
): StoredMessage & { role: "user"; content: string; metadata: MessageMetadata } {
  return {
    role: "user",
    content: text,
    metadata: {
      ...createMessageMetadata(startedAt, model, { endedAt: startedAt }),
      system: true,
      kind,
      ...(automation ? { automation: { ...automation } } : {}),
    },
  };
}

/**
 * The machine the latest notice of `kind` (client_host, remote_host) said a
 * call may leave unnamed, or null. A compaction since then does not matter:
 * the model was told, and the machine is checked to still be the only one.
 */
export function announcedHost(messages: readonly StoredMessage[], kind: string): string | null {
  return findLatestNotice(messages, message => isModelVisibleSystemNotice(message) && message.metadata?.kind === kind)
    ?.metadata?.defaultHost ?? null;
}

/** True for actual user/assistant API history turns, excluding UI-only daemon entries. */
export function isHistoryMessage(msg: StoredMessage): msg is StoredMessage & { role: "user" | "assistant" } {
  return msg.role !== "system" && msg.role !== "system_instructions";
}

/** Provider replay history, excluding obsolete model-directed compaction hints. */
export function isReplayHistoryMessage(msg: StoredMessage): msg is StoredMessage & { role: "user" | "assistant" } {
  return isHistoryMessage(msg) && msg.metadata?.kind !== "context_warning";
}

export function historyPrefixHash(messages: StoredMessage[], historyCount: number): string {
  const proof = provenArchiveHashes(messages, [historyCount]);
  if (proof) return proof.get(historyCount)!;
  const hash = createHash("sha256");
  let seen = 0;
  for (const message of messages) {
    if (seen >= historyCount) break;
    if (!isReplayHistoryMessage(message)) continue;
    updateHistoryPrefixHash(hash, message);
    seen += 1;
  }
  return hash.digest("hex").slice(0, 24);
}

function updateHistoryPrefixHash(hash: ReturnType<typeof createHash>, message: StoredMessage): void {
  assertCanonicalMessage(message);
  updateCheckpointTailHash(hash, message);
}

interface ReplayHistoryPrefixSnapshot {
  message: StoredMessage;
  role: StoredMessage["role"];
  content: StoredMessage["content"];
  providerData: StoredMessage["providerData"];
  isReplayHistory: boolean;
}

interface ReplayHistoryPrefixCache {
  /** SHA-256 state immediately after the snapshotted transcript prefix. */
  hash: ReturnType<typeof createHash>;
  historyCount: number;
  /** Every canonical row, including rows excluded from provider replay. */
  transcriptPrefix: ReplayHistoryPrefixSnapshot[];
}

// A conversation transcript is append-only during an ordinary turn. Preserve
// the SHA-256 state at its canonical edge so accepting the next user message
// hashes only the newly appended user/assistant tail, not every historical tool
// result and image again. The key and snapshots are weak/reference based, just
// like the active-context validation cache below, so evicted conversations and
// replaced/mutated transcript prefixes cannot reuse stale state.
const replayHistoryPrefixCache = new WeakMap<StoredMessage[], ReplayHistoryPrefixCache>();

function replayHistoryPrefixSnapshot(message: StoredMessage): ReplayHistoryPrefixSnapshot {
  return {
    message,
    role: message.role,
    content: message.content,
    providerData: message.providerData,
    isReplayHistory: isReplayHistoryMessage(message),
  };
}

function replayHistoryPrefixCacheMatches(
  messages: StoredMessage[],
  cached: ReplayHistoryPrefixCache,
): boolean {
  if (messages.length < cached.transcriptPrefix.length) return false;
  for (let index = 0; index < cached.transcriptPrefix.length; index++) {
    const message = messages[index];
    const saved = cached.transcriptPrefix[index];
    if (message !== saved.message || message.role !== saved.role
        || message.content !== saved.content || message.providerData !== saved.providerData
        || isReplayHistoryMessage(message) !== saved.isReplayHistory) return false;
  }
  return true;
}

function rememberReplayHistoryPrefix(
  messages: StoredMessage[],
  processedMessageCount: number,
  historyCount: number,
  hash: ReturnType<typeof createHash>,
): void {
  const cached = replayHistoryPrefixCache.get(messages);
  if (cached && replayHistoryPrefixCacheMatches(messages, cached)
      && cached.transcriptPrefix.length >= processedMessageCount) return;
  replayHistoryPrefixCache.set(messages, {
    hash: hash.copy(),
    historyCount,
    transcriptPrefix: messages.slice(0, processedMessageCount).map(replayHistoryPrefixSnapshot),
  });
}

/** Number and legacy-compatible hash at the current append-only replay edge. */
export function currentReplayHistoryPrefix(messages: StoredMessage[]): {
  historyCount: number;
  hash: string;
} {
  if (archiveWindow(messages)) {
    const edge = provenReplayEdge(messages);
    if (edge) return edge;
    const totalHistoryCount = replayHistoryCount(messages);
    const proof = provenArchiveHashes(messages, [totalHistoryCount])!;
    return { historyCount: totalHistoryCount, hash: proof.get(totalHistoryCount)! };
  }
  const cached = replayHistoryPrefixCache.get(messages);
  const canExtend = cached !== undefined && replayHistoryPrefixCacheMatches(messages, cached);
  const hash = canExtend ? cached.hash.copy() : createHash("sha256");
  let historyCount = canExtend ? cached.historyCount : 0;
  const start = canExtend ? cached.transcriptPrefix.length : 0;
  const transcriptPrefix = canExtend ? cached.transcriptPrefix.slice() : [];

  for (let index = start; index < messages.length; index++) {
    const message = messages[index];
    transcriptPrefix.push(replayHistoryPrefixSnapshot(message));
    if (!isReplayHistoryMessage(message)) continue;
    updateHistoryPrefixHash(hash, message);
    historyCount += 1;
  }
  replayHistoryPrefixCache.set(messages, { hash, historyCount, transcriptPrefix });
  return { historyCount, hash: hash.copy().digest("hex").slice(0, 24) };
}

/**
 * Identify every real user-message boundary by hashing canonical replay history
 * through that message. This also covers migrated messages with no metadata and
 * detects index reuse after preceding history changes.
 */
export function userMessageUnwindFingerprints(
  messages: StoredMessage[],
  prefixMessages: StoredMessage[] = [],
): Map<StoredMessage, string> {
  const fingerprints = new Map<StoredMessage, string>();
  const hash = createHash("sha256");
  for (const message of prefixMessages) {
    assertCanonicalMessage(message);
    if (!isReplayHistoryMessage(message)) continue;
    updateCheckpointTailHash(hash, message);
  }
  for (const message of messages) {
    assertCanonicalMessage(message);
    if (!isReplayHistoryMessage(message)) continue;
    updateCheckpointTailHash(hash, message);
    if (isRealUserMessage(message)) {
      fingerprints.set(message, hash.copy().digest("hex").slice(0, 24));
    }
  }
  return fingerprints;
}

/**
 * Hash several replay-history prefixes in one transcript pass.
 *
 * Active contexts normally keep transcriptHistoryCount and
 * compactionHistoryCount at the same immutable boundary. Older contexts can
 * have two different cursors. Validating them independently used to stringify
 * every (potentially very large) retained tool result and image once per cursor.
 */
function historyPrefixHashes(messages: StoredMessage[], historyCounts: number[]): Map<number, string> {
  const proof = provenArchiveHashes(messages, historyCounts);
  if (proof) return proof;
  const targets = [...new Set(historyCounts)].sort((a, b) => a - b);
  const hashes = new Map<number, string>();
  if (targets.length === 0) return hashes;

  const hash = createHash("sha256");
  let seen = 0;
  let targetIndex = 0;
  let processedMessageCount = 0;
  const finishTargetsAtCurrentCount = () => {
    while (targets[targetIndex] === seen) {
      hashes.set(seen, hash.copy().digest("hex").slice(0, 24));
      targetIndex += 1;
    }
  };
  finishTargetsAtCurrentCount();

  for (let index = 0; index < messages.length; index++) {
    if (targetIndex >= targets.length) break;
    const message = messages[index];
    processedMessageCount = index + 1;
    if (!isReplayHistoryMessage(message)) continue;
    updateHistoryPrefixHash(hash, message);
    seen += 1;
    finishTargetsAtCurrentCount();
  }
  // A cold SQLite load already paid to validate this immutable prefix. Retain
  // its resumable SHA state so the immediately-following send can extend it
  // through only the post-compaction tail.
  rememberReplayHistoryPrefix(messages, processedMessageCount, seen, hash);
  return hashes;
}

// A successfully validated active context represents an immutable transcript
// prefix. Canonical history may only append after that prefix; rewind/compaction
// installs a new ActiveContext object. Cache that expensive integrity check by
// active-context + transcript identity so opening a chat, immediately preloading
// its next TUI page, and then starting a model turn do not repeatedly hash tens
// of megabytes of retained audit history. Disk loads use new object identities,
// so persisted corruption is still checked once on every daemon load.
interface ActiveContextValidationFingerprint {
  window: ArchiveWindow | null;
  activeMessages: Array<{
    message: ApiMessage;
    role: ApiMessage["role"];
    content: ApiMessage["content"];
    metadata: ApiMessage["metadata"];
    providerData: ApiMessage["providerData"];
  }>;
  activeMessagesArray: ApiMessage[];
  compactionHistoryCount: number | undefined;
  compactionPrefixHash: string | undefined;
  transcriptHistoryCount: number;
  transcriptPrefixHash: string;
  userPrefixHashes: WeakMap<StoredMessage, string>;
  transcriptPrefix: Array<{
    message: StoredMessage;
    role: StoredMessage["role"];
    content: StoredMessage["content"];
    providerData: StoredMessage["providerData"];
  }>;
}

const validatedActiveContexts = new WeakMap<ActiveContext, WeakMap<StoredMessage[], ActiveContextValidationFingerprint>>();

function activeContextValidationFingerprint(
  active: ActiveContext,
  transcript: StoredMessage[],
  userPrefixHashes: WeakMap<StoredMessage, string> = new WeakMap(),
): ActiveContextValidationFingerprint {
  const transcriptPrefix: ActiveContextValidationFingerprint["transcriptPrefix"] = [];
  const window = archiveWindow(transcript);
  const offset = window?.sparse ? window.prefixHistoryCount : 0;
  for (const message of transcript) {
    if (!isReplayHistoryMessage(message)) continue;
    if (transcriptPrefix.length + offset >= active.transcriptHistoryCount) break;
    transcriptPrefix.push({
      message,
      role: message.role,
      content: message.content,
      providerData: message.providerData,
    });
  }
  return {
    window,
    activeMessages: active.messages.map((message) => ({
      message,
      role: message.role,
      content: message.content,
      metadata: message.metadata,
      providerData: message.providerData,
    })),
    activeMessagesArray: active.messages,
    compactionHistoryCount: active.compactionHistoryCount,
    compactionPrefixHash: active.compactionPrefixHash,
    transcriptHistoryCount: active.transcriptHistoryCount,
    transcriptPrefixHash: active.transcriptPrefixHash,
    userPrefixHashes,
    transcriptPrefix,
  };
}

function activeContextValidationFingerprintMatches(
  active: ActiveContext,
  transcript: StoredMessage[],
  fingerprint: ActiveContextValidationFingerprint,
): boolean {
  if (archiveWindow(transcript) !== fingerprint.window) return false;
  if (active.messages !== fingerprint.activeMessagesArray
      || active.compactionHistoryCount !== fingerprint.compactionHistoryCount
      || active.compactionPrefixHash !== fingerprint.compactionPrefixHash
      || active.transcriptHistoryCount !== fingerprint.transcriptHistoryCount
      || active.transcriptPrefixHash !== fingerprint.transcriptPrefixHash
      || active.messages.length !== fingerprint.activeMessages.length) return false;
  for (let index = 0; index < active.messages.length; index++) {
    const message = active.messages[index];
    const saved = fingerprint.activeMessages[index];
    if (message !== saved.message || message.role !== saved.role
        || message.content !== saved.content || message.metadata !== saved.metadata
        || message.providerData !== saved.providerData) return false;
  }

  let prefixIndex = 0;
  for (const message of transcript) {
    if (!isReplayHistoryMessage(message)) continue;
    if (prefixIndex >= fingerprint.transcriptPrefix.length) break;
    const saved = fingerprint.transcriptPrefix[prefixIndex++];
    if (message !== saved.message || message.role !== saved.role
        || message.content !== saved.content || message.providerData !== saved.providerData) return false;
  }
  return prefixIndex === fingerprint.transcriptPrefix.length;
}

/** Cache a context whose relationship to this exact transcript was established by a trusted derivation. */
export function rememberValidatedActiveContext(
  active: ActiveContext,
  transcript: StoredMessage[],
  userPrefixHashes: WeakMap<StoredMessage, string> = new WeakMap(),
): void {
  let byTranscript = validatedActiveContexts.get(active);
  if (!byTranscript) {
    byTranscript = new WeakMap();
    validatedActiveContexts.set(active, byTranscript);
  }
  byTranscript.set(transcript, activeContextValidationFingerprint(active, transcript, userPrefixHashes));
}

/**
 * Validate an immutable active context, reusing a successful check for the same
 * in-memory transcript. Invalid state is deliberately not cached.
 */
export function isValidActiveContextCached(
  active: ActiveContext,
  transcript: StoredMessage[],
): boolean {
  const cached = validatedActiveContexts.get(active)?.get(transcript);
  if (cached && activeContextValidationFingerprintMatches(active, transcript, cached)) return true;
  const validation = validateActiveContext(active, transcript);
  if (!validation) return false;
  rememberValidatedActiveContext(active, transcript, validation.userPrefixHashes);
  return true;
}

/**
 * Return a user boundary hash captured during the active context's full
 * integrity validation. A cache miss deliberately does not hash here: callers
 * can use their existing defensive slow path instead.
 */
export function cachedValidatedHistoryPrefixHashBeforeMessage(
  active: ActiveContext,
  transcript: StoredMessage[],
  message: StoredMessage,
): string | null {
  const cached = validatedActiveContexts.get(active)?.get(transcript);
  if (!cached || !activeContextValidationFingerprintMatches(active, transcript, cached)) return null;
  return cached.userPrefixHashes.get(message) ?? null;
}

/** Validate an active context and return its fixed compaction boundary. */
export function validatedActiveContextCompactionHistoryCount(
  active: ActiveContext,
  transcript: StoredMessage[],
): number | null {
  if (!isValidActiveContextCached(active, transcript)) return null;
  // The cached validation above has already checked both persisted prefix
  // hashes. Rehashing the compaction prefix here makes a recent-message rewind
  // serialize tens of megabytes a second time for no additional safety.
  return active.compactionHistoryCount !== undefined
    ? active.compactionHistoryCount
    : activeContextCompactionHistoryCount(active, transcript);
}

/**
 * Resolve the immutable transcript cursor represented by the latest compaction.
 * Legacy checkpoints derive it from the persisted compaction divider.
 */
export function activeContextCompactionHistoryCount(
  active: ActiveContext,
  transcript: StoredMessage[],
): number | null {
  if (active.compactionHistoryCount !== undefined || active.compactionPrefixHash !== undefined) {
    if (!Number.isSafeInteger(active.compactionHistoryCount)
        || active.compactionHistoryCount! < 0
        || active.compactionHistoryCount! > active.transcriptHistoryCount
        || typeof active.compactionPrefixHash !== "string"
        || !/^[0-9a-f]{24}$/.test(active.compactionPrefixHash)
        || historyPrefixHash(transcript, active.compactionHistoryCount!) !== active.compactionPrefixHash) {
      return null;
    }
    return active.compactionHistoryCount!;
  }

  const window = archiveWindow(transcript);
  let historyCount = window?.sparse ? window.prefixHistoryCount : 0;
  for (const message of transcript) {
    if (message.role === "system"
        && message.metadata?.kind === CONTEXT_COMPACTION_FINISHED_KIND
        && message.metadata.startedAt === active.compactedAt) {
      const tailCount = active.transcriptHistoryCount - historyCount;
      return tailCount >= 0 && tailCount <= active.messages.length ? historyCount : null;
    }
    if (isReplayHistoryMessage(message)) historyCount += 1;
  }
  return null;
}

function validOpenAICompactionItem(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as { id?: unknown; encryptedContent?: unknown };
  return (item.id === undefined || (typeof item.id === "string" && item.id.length > 0))
    && typeof item.encryptedContent === "string"
    && item.encryptedContent.length > 0;
}

function validToolResultContentPart(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const part = value as Record<string, unknown>;
  if (part.type === "text") return typeof part.text === "string";
  if (part.type !== "image" || !part.source || typeof part.source !== "object" || Array.isArray(part.source)) {
    return false;
  }
  const source = part.source as Record<string, unknown>;
  return source.type === "base64"
    && typeof source.media_type === "string"
    && typeof source.data === "string";
}

function validApiContentBlock(value: unknown, role: ApiMessage["role"]): value is ApiContentBlock {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const block = value as Record<string, unknown>;
  switch (block.type) {
    case "text":
      return typeof block.text === "string";
    case "image": {
      if (role !== "user" || !block.source || typeof block.source !== "object" || Array.isArray(block.source)) return false;
      const source = block.source as Record<string, unknown>;
      return source.type === "base64"
        && typeof source.media_type === "string"
        && typeof source.data === "string";
    }
    case "thinking":
      return role === "assistant"
        && typeof block.thinking === "string"
        && typeof block.signature === "string";
    case "tool_use":
      return role === "assistant"
        && typeof block.id === "string"
        && block.id.length > 0
        && typeof block.name === "string"
        && block.name.length > 0
        && !!block.input
        && typeof block.input === "object"
        && !Array.isArray(block.input);
    case "tool_result":
      return role === "user"
        && typeof block.tool_use_id === "string"
        && block.tool_use_id.length > 0
        && (typeof block.content === "string"
          || (Array.isArray(block.content) && block.content.every(validToolResultContentPart)))
        && (block.is_error === undefined || typeof block.is_error === "boolean");
    default:
      return false;
  }
}

/** Claude Code resume point (see providers/anthropic/prompt.ts). */
function validAnthropicProviderData(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const data = value as Record<string, unknown>;
  return typeof data.sessionId === "string" && typeof data.resumeAt === "string" && typeof data.cwd === "string";
}

function validAssistantProviderData(value: unknown): boolean {
  // SQLite preserves explicit nulls imported from the legacy JSON transcript.
  // Treat that legacy representation exactly like an absent optional field so
  // an otherwise valid native checkpoint is not discarded after compaction.
  if (value == null) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { openai, anthropic } = value as Record<string, unknown>;
  if (openai === undefined && anthropic === undefined) return false;
  if (anthropic !== undefined && !validAnthropicProviderData(anthropic)) return false;
  if (openai === undefined) return true;
  if (!openai || typeof openai !== "object" || Array.isArray(openai)) return false;
  const data = openai as Record<string, unknown>;
  if (data.replayScope !== undefined) {
    if (!data.replayScope || typeof data.replayScope !== "object" || Array.isArray(data.replayScope)) return false;
    const scope = data.replayScope as Record<string, unknown>;
    if (typeof scope.model !== "string" || scope.model.length === 0) return false;
    if (scope.accountScope !== undefined && typeof scope.accountScope !== "string") return false;
  }
  if (data.responseId !== undefined && typeof data.responseId !== "string") return false;
  if (data.compactionItems !== undefined
      && (!Array.isArray(data.compactionItems) || !data.compactionItems.every(validOpenAICompactionItem))) return false;
  if (data.reasoningItems !== undefined) {
    if (!Array.isArray(data.reasoningItems)) return false;
    for (const raw of data.reasoningItems) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
      const item = raw as Record<string, unknown>;
      if (typeof item.id !== "string" || item.id.length === 0) return false;
      if (item.encryptedContent !== null && typeof item.encryptedContent !== "string") return false;
      if (!Array.isArray(item.summaries) || !item.summaries.every((entry) => typeof entry === "string")) return false;
      if (item.rawContent !== undefined
          && (!Array.isArray(item.rawContent) || !item.rawContent.every((entry) => typeof entry === "string"))) return false;
    }
  }
  return true;
}

function validActiveReplayMessages(value: unknown[]): value is ApiMessage[] {
  const outstandingToolUses = new Set<string>();
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const message = raw as Partial<ApiMessage>;
    if (message.role !== "user" && message.role !== "assistant") return false;
    if (typeof message.content !== "string") {
      if (!Array.isArray(message.content)
          || !message.content.every((block) => validApiContentBlock(block, message.role!))) return false;

      // Responses replay requires a tool-result container immediately after the
      // assistant tool calls it resolves. Do not accept a derived checkpoint
      // that merely resolves orphaned calls at some later point in history.
      if (outstandingToolUses.size > 0) {
        if (message.role !== "user" || message.content.length === 0
            || message.content.some((block) => block.type !== "tool_result")) return false;
      }
      for (const block of message.content) {
        if (block.type === "tool_use") {
          if (outstandingToolUses.has(block.id)) return false;
          outstandingToolUses.add(block.id);
        } else if (block.type === "tool_result") {
          if (!outstandingToolUses.delete(block.tool_use_id)) return false;
        }
      }
      if (message.role === "user" && outstandingToolUses.size > 0) return false;
    } else if (outstandingToolUses.size > 0) {
      return false;
    }
    if (!validAssistantProviderData(message.providerData)) return false;
  }
  return outstandingToolUses.size === 0;
}

function countValidNativeCompactionItems(messages: ApiMessage[]): number | null {
  let count = 0;
  for (const message of messages) {
    const openai = message.providerData?.openai;
    const items = openai?.compactionItems;
    if (items === undefined) continue;
    if (message.role !== "assistant" || !Array.isArray(items) || !items.every(validOpenAICompactionItem)) {
      return null;
    }
    count += items.length;
  }
  return count;
}

/** Derived replay is disposable: reject malformed/stale state and use transcript. */
function validateActiveContext(
  active: unknown,
  transcript: StoredMessage[],
): { active: ActiveContext; userPrefixHashes: WeakMap<StoredMessage, string> } | null {
  if (!isValidActiveContextEnvelope(active, replayHistoryCount(transcript))) return null;
  const value = active as ActiveContext;
  const hasCompactionCount = value.compactionHistoryCount !== undefined;
  const editableHistoryStart = value.compactionHistoryCount ?? archiveWindow(transcript)?.prefixHistoryCount ?? 0;
  const userHistoryCounts = new Map<StoredMessage, number>();
  const window = archiveWindow(transcript);
  let replayCount = window?.sparse ? window.prefixHistoryCount : 0;
  for (const message of transcript) {
    if (!isReplayHistoryMessage(message)) continue;
    if (replayCount >= value.transcriptHistoryCount) break;
    // Boundaries before an opaque compaction cannot be rewound and no longer
    // need a historical-prefix integrity proof during checkpoint admission.
    if (isRealUserMessage(message)
        && replayCount >= editableHistoryStart) {
      userHistoryCounts.set(message, replayCount);
    }
    replayCount += 1;
  }
  const prefixHashes = historyPrefixHashes(transcript, [
    value.transcriptHistoryCount,
    ...(hasCompactionCount ? [value.compactionHistoryCount!] : []),
    ...userHistoryCounts.values(),
  ]);
  if (prefixHashes.get(value.transcriptHistoryCount) !== value.transcriptPrefixHash) return null;
  if (hasCompactionCount && prefixHashes.get(value.compactionHistoryCount!) !== value.compactionPrefixHash) return null;
  const userPrefixHashes = new WeakMap<StoredMessage, string>();
  for (const [message, count] of userHistoryCounts) {
    const hash = prefixHashes.get(count);
    if (hash) userPrefixHashes.set(message, hash);
  }
  return { active: value, userPrefixHashes };
}

/** Validate the checkpoint itself, without reading its superseded audit prefix. */
export function isValidActiveContextEnvelope(active: unknown, historyCount: number): active is ActiveContext {
  if (!active || typeof active !== "object") return false;
  const value = active as Partial<ActiveContext>;
  if (value.version !== 1) return false;
  if (value.kind !== "openai_native" && value.kind !== "plaintext") return false;
  if (value.historyHashMode !== undefined && value.historyHashMode !== "checkpoint_tail_v1") return false;
  if (typeof value.provider !== "string" || value.provider.length === 0
      || typeof value.model !== "string" || value.model.length === 0) return false;
  if (value.accountScope !== undefined
      && (typeof value.accountScope !== "string" || value.accountScope.length === 0)) return false;
  if (value.kind === "openai_native" && value.provider !== "openai") return false;
  if (!Array.isArray(value.messages) || !validActiveReplayMessages(value.messages)) return false;
  if (value.kind === "openai_native" && countValidNativeCompactionItems(value.messages as ApiMessage[]) !== 1) return false;
  if (value.kind === "plaintext") {
    const checkpointCount = (value.messages as ApiMessage[]).filter((message) =>
      message.role === "user"
      && message.metadata?.system === true
      && message.metadata?.kind === "context_checkpoint"
      && typeof message.content === "string"
      && message.content.length > 0
    ).length;
    if (checkpointCount !== 1) return false;
  }
  if (!Number.isSafeInteger(value.transcriptHistoryCount) || value.transcriptHistoryCount! < 0) return false;
  if (value.transcriptHistoryCount! > historyCount) return false;
  if (typeof value.transcriptPrefixHash !== "string" || !/^[0-9a-f]{24}$/.test(value.transcriptPrefixHash)) return false;
  const hasCompactionCount = value.compactionHistoryCount !== undefined;
  const hasCompactionHash = value.compactionPrefixHash !== undefined;
  if (hasCompactionCount !== hasCompactionHash) return false;
  if (hasCompactionCount) {
    if (!Number.isSafeInteger(value.compactionHistoryCount)
        || value.compactionHistoryCount! < 0
        || value.compactionHistoryCount! > value.transcriptHistoryCount!
        || typeof value.compactionPrefixHash !== "string"
        || !/^[0-9a-f]{24}$/.test(value.compactionPrefixHash)) return false;
    // Every replay message after the fixed compaction boundary is a suffix of
    // active.messages. Without this invariant a rewind could cut into the opaque
    // checkpoint itself.
    if (value.transcriptHistoryCount! - value.compactionHistoryCount! > value.messages.length) return false;
  }
  if (typeof value.windowId !== "string" || value.windowId.length === 0) return false;
  if (!Number.isSafeInteger(value.windowNumber) || value.windowNumber! < 1) return false;
  if (!Number.isSafeInteger(value.compactedAt) || value.compactedAt! < 0
      || !Number.isSafeInteger(value.compactionCount) || value.compactionCount! < 1) return false;
  return true;
}

export function isValidActiveContext(active: unknown, transcript: StoredMessage[]): active is ActiveContext {
  return validateActiveContext(active, transcript) !== null;
}

/**
 * Rewind an active compact replay to a canonical transcript prefix. Only the
 * one-to-one post-compaction tail is removed; the opaque checkpoint is retained.
 */
export function rewindActiveContextToHistoryCount(
  active: ActiveContext,
  transcript: StoredMessage[],
  targetHistoryCount: number,
): ActiveContext | null {
  if (!Number.isSafeInteger(targetHistoryCount) || targetHistoryCount < 0) return null;
  const transcriptHistoryCount = replayHistoryCount(transcript);
  if (targetHistoryCount > transcriptHistoryCount) return null;
  const compactionHistoryCount = activeContextCompactionHistoryCount(active, transcript);
  if (compactionHistoryCount == null || targetHistoryCount < compactionHistoryCount) return null;

  const rewound = structuredClone(active);
  const removeCount = rewound.transcriptHistoryCount - targetHistoryCount;
  if (removeCount > 0) {
    if (removeCount > rewound.messages.length) return null;
    rewound.messages.splice(rewound.messages.length - removeCount, removeCount);
    rewound.transcriptHistoryCount = targetHistoryCount;
    rewound.transcriptPrefixHash = historyPrefixHash(transcript, targetHistoryCount);
  }
  return isValidActiveContext(rewound, transcript) ? rewound : null;
}

/**
 * Rewind an active context after its immutable transcript prefix and target user
 * checkpoint have already been validated by the caller.
 *
 * The ordinary defensive helper above remains available for untrusted callers.
 * This variant avoids hashing the same retained tool/image payloads repeatedly
 * during the serialized edit-message transaction.
 */
export function rewindValidatedActiveContextToHistoryCount(
  active: ActiveContext,
  targetHistoryCount: number,
  compactionHistoryCount: number,
  targetPrefixHash: string,
): ActiveContext | null {
  if (!Number.isSafeInteger(targetHistoryCount) || targetHistoryCount < 0
      || !Number.isSafeInteger(compactionHistoryCount) || compactionHistoryCount < 0
      || compactionHistoryCount > active.transcriptHistoryCount
      || targetHistoryCount < compactionHistoryCount
      || !/^[0-9a-f]{24}$/.test(targetPrefixHash)) return null;
  // The checkpoint may lag canonical history (for example while queued user
  // turns are being injected). Cutting an unrepresented suffix does not change
  // the active replay cursor.
  if (targetHistoryCount >= active.transcriptHistoryCount) return active;
  const removeCount = active.transcriptHistoryCount - targetHistoryCount;
  if (removeCount > active.messages.length) return null;
  return {
    ...active,
    messages: removeCount > 0
      ? active.messages.slice(0, active.messages.length - removeCount)
      : active.messages,
    transcriptHistoryCount: targetHistoryCount,
    transcriptPrefixHash: targetPrefixHash,
  };
}

/** True for user-authored prompts, excluding tool_result containers and model-visible system notices. */
export function isRealUserMessage(msg: StoredMessage): boolean {
  return msg.role === "user" && !isToolResultMessage(msg) && !isModelVisibleSystemNotice(msg);
}

/** A replay can carry a new start time. Only fall back to the old clock
 * match if the transcript has no answer marked for this notification. */
export function taskReplyIndex(messages: readonly StoredMessage[], startedAt: number, notificationId?: string): number {
  let fallback = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const { role, metadata } = messages[i];
    if (role !== "assistant" || metadata?.endedAt == null) continue;
    if (notificationId !== undefined && metadata.subagentTaskResult === notificationId) return i;
    if (fallback === -1 && metadata.startedAt === startedAt) {
      if (notificationId === undefined) return i;
      fallback = i;
    }
  }
  return fallback;
}

export interface TaskReply {
  text: string[];
  newerPrompt: boolean;
  turnId?: string;
  questionNumber?: number;
}

/** Only an interruption of this answer can make it incomplete. A later
 * prompt may itself have stopped before the daemon restarted. */
export function taskReplyFromHistory(messages: readonly StoredMessage[], index: number, notificationId?: string): TaskReply | null {
  const answer = messages[index];
  for (let i = index + 1; i < messages.length; i++) {
    const next = messages[i];
    if (isRealUserMessage(next)) return taskReply(answer.content, answer.metadata, true, notificationId);
    if (next.role === "system" && typeof next.content === "string" && next.content.startsWith("✗")) return null;
  }
  return taskReply(answer.content, answer.metadata, false, notificationId);
}

export function taskReply(content: StoredMessage["content"], metadata: StoredMessage["metadata"], newerPrompt: boolean, notificationId?: string): TaskReply | null {
  // Old daemons stamped endedAt even on a tool call awaiting its next round.
  const result = metadata?.subagentTaskResult;
  if (result === undefined) {
    if (Array.isArray(content) && content.some(block => block.type === "tool_use")) return null;
  } else if (result === false || (notificationId !== undefined && result !== notificationId)) return null;
  const text = typeof content === "string" ? (content ? [content] : [])
    : content.flatMap(block => block.type === "text" ? [block.text] : []);
  const question = metadata?.subagentTaskQuestion;
  return {
    text, newerPrompt, turnId: metadata?.subagentTaskTurnId,
    // A timestamp match on a legacy assistant cannot establish a new question.
    ...(notificationId && result === notificationId && question && Number.isSafeInteger(question) && question > 0
      ? { questionNumber: question } : {}),
  };
}

export interface MetadataSearch {
  /** Optional time hint. Prompts can arrive out of clock order. */
  since?: number;
  /** Look among this role's messages instead of the prompts. */
  role?: "assistant";
}

export function messageHasMetadata(message: StoredMessage, fields: Record<string, string | number | boolean>, role?: MetadataSearch["role"]): boolean {
  if (role ? message.role !== role : !isRealUserMessage(message)) return false;
  return Object.entries(fields).every(([path, value]) => {
    let current: unknown = message.metadata;
    for (const key of path.split(".")) current = (current as Record<string, unknown> | null)?.[key];
    return current === value;
  });
}

/** Build API-ready user content — structured array when images are present, plain string otherwise. */
export function buildUserContent(text: string, images?: ImageAttachment[]): string | ApiContentBlock[] {
  if (!images?.length) return text;
  return [
    ...images.map((img): ApiContentBlock => ({
      type: "image",
      source: { type: "base64", media_type: img.mediaType, data: img.base64 },
    })),
    ...(text ? [{ type: "text" as const, text }] : []),
  ];
}

/** Build a stored user message from text + optional images. */
export function createStoredUserMessage(
  text: string,
  model: ModelId,
  startedAt: number,
  images?: ImageAttachment[],
  options: {
    subagentNotificationId?: string;
    directSendId?: string;
    queueEntryId?: string;
    /** When its queue entry was made (QueuedMessageInfo.createdAt): when he sent it, if it waited. */
    queuedAt?: number;
    automation?: UserMessageAutomation;
    contextCheckpoint?: StoredUserContextCheckpoint;
    /** The chat id its text ends with (ownerChatPrompt). */
    messageId?: string;
    /** What it replies to (its text starts with the reply line). */
    replyTo?: import("@exocortex/shared/messages").MessageQuote;
  } = {},
): StoredMessage {
  const metadata = createMessageMetadata(startedAt, model, { endedAt: startedAt });
  if (!options.automation && voiceIds(text).length) metadata.audio = true;
  if (options.messageId) metadata.messageId = options.messageId;
  if (options.replyTo) metadata.replyTo = { ...options.replyTo };
  if (options.subagentNotificationId) metadata.subagentNotificationId = options.subagentNotificationId;
  if (options.directSendId) metadata.directSendId = options.directSendId;
  if (options.queueEntryId) metadata.queueEntryId = options.queueEntryId;
  if (options.queuedAt !== undefined) metadata.queuedAt = options.queuedAt;
  if (options.automation) metadata.automation = { ...options.automation };
  return {
    role: "user",
    content: buildUserContent(text, images),
    metadata,
    ...(options.contextCheckpoint ? { contextCheckpoint: options.contextCheckpoint } : {}),
  };
}

/** Capture the provider replay cursor immediately before adding a user message. */
export function createStoredUserContextCheckpoint(
  conv: Conversation,
  transcript: StoredMessage[] = conv.messages,
  contextTokens: number | null = conv.lastContextTokens,
): StoredUserContextCheckpoint {
  const active = conv.activeContext && isValidActiveContextCached(conv.activeContext, transcript)
    ? conv.activeContext
    : null;
  const replayPrefix = currentReplayHistoryPrefix(transcript);
  return {
    version: 1,
    provider: conv.provider,
    model: conv.model,
    windowId: active?.windowId ?? null,
    transcriptHistoryCount: replayPrefix.historyCount,
    transcriptPrefixHash: replayPrefix.hash,
    contextTokens: contextTokens ?? (replayPrefix.historyCount === 0 ? 0 : null),
  };
}

/** Build turn index → messages index mapping for model-visible user/assistant history. */
export function buildHistoryTurnMap(messages: StoredMessage[]): number[] {
  const map: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (isHistoryMessage(messages[i])) map.push(i);
  }
  return map;
}

/** Count user-visible turns for summaries/UI, excluding non-turn status entries. */
export function countConversationMessages(messages: readonly StoredMessage[]): number {
  const archived = archiveWindow(messages as StoredMessage[])?.sparse?.messageCount ?? 0;
  return messages.reduce((count, msg) =>
    msg.role !== "system_instructions"
    && !isModelVisibleSystemNotice(msg)
    && msg.metadata?.kind !== CONTEXT_COMPACTION_FINISHED_KIND
    && msg.metadata?.kind !== LEGACY_CALL_STATUS_KIND
      ? count + 1 : count, archived);
}

export type PersistedConversationSummary = Omit<
  ConversationSummary,
  "streaming" | "restartRecoverable" | "unread" | "notificationsMuted" | "subagentCount" | "backgroundTaskCount" | "tasks" | "integrations" | "ownerChat"
> & {
  /** The daemon's own, for conversations.getPolicyMetadata: clients do not get it. Absent when there is neither. */
  policy?: {
    subagentMaxDepth: number | null;
    /** Without its instructions, which can be long. */
    subagentPolicy: Omit<SubagentPolicy, "parentSystemInstructions"> | null;
  };
};
export type PersistedFolderSummary = Omit<FolderSummary, "effectiveInstructions">;

/** A subagent's summary names its parent; a top-level conversation's leaves the field out. */
export function summaryPolicyFields(subagentMaxDepth: number | null | undefined, stored: Partial<SubagentPolicy> | null | undefined): Pick<PersistedConversationSummary, "parentConversationId" | "policy"> {
  if (!stored && subagentMaxDepth == null) return {};
  const { parentSystemInstructions: _long, ...subagentPolicy } = (stored ?? {}) as SubagentPolicy;
  const parent = subagentPolicy.parentConversationId;
  return {
    ...(typeof parent === "string" && parent ? { parentConversationId: parent } : {}),
    policy: { subagentMaxDepth: subagentMaxDepth ?? null, subagentPolicy: stored ? subagentPolicy : null },
  };
}

export function summarizeConversation(
  conv: Conversation,
  messageCount = countConversationMessages(conv.messages),
): PersistedConversationSummary {
  return {
    id: conv.id,
    provider: conv.provider,
    model: conv.model,
    effort: conv.effort ?? DEFAULT_EFFORT,
    fastMode: conv.fastMode ?? false,
    createdAt: conv.createdAt,
    updatedAt: conv.updatedAt,
    messageCount,
    title: conv.title,
    goal: conv.goal ?? null,
    marked: conv.marked,
    pinned: conv.pinned,
    muted: conv.muted === true,
    sortOrder: conv.sortOrder,
    folderId: conv.folderId ?? null,
    ...summaryPolicyFields(conv.subagentMaxDepth, conv.subagentPolicy),
  };
}

export function createConversation(
  id: string,
  provider: ProviderId,
  model: ModelId,
  sortOrder?: number,
  title?: string,
  effort?: EffortLevel,
  fastMode: FastMode = false,
  folderId: string | null = null,
): Conversation {
  const now = Date.now();
  return {
    id,
    provider,
    model,
    effort: effort ?? DEFAULT_EFFORT,
    fastMode,
    messages: [],
    createdAt: now,
    updatedAt: now,
    lastContextTokens: null,
    marked: false,
    pinned: false,
    muted: false,
    sortOrder: sortOrder ?? -now,
    folderId,
    title: title ?? "",
  };
}
