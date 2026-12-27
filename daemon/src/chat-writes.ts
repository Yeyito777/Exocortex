/**
 * The half of a conversation save that needs the conversation in memory: what
 * changed since it was last stored, as one plain value (ChatWrite) that can be
 * handed to another thread. SqliteConversationStore.applyChatWrite is the other
 * half: it checks that value against the database and stores it.
 */
import {
  activeContextCompactionHistoryCount,
  countConversationMessages,
  isRealUserMessage,
  isReplayHistoryMessage,
  isValidActiveContextCached,
  summarizeConversation,
  validatedActiveContextCompactionHistoryCount,
  type Conversation,
  type StoredMessage,
} from "./messages";
import type { PersistedUnwindReceipt, SaveUnwindOptions } from "./json-persistence";
import { archiveWindow, freezeReplayContent, isArchivedMessage, messageSequenceOffset, storedMessageCount } from "./conversation-window";

/** Everything of a conversation but its messages and compact replay. */
export type ChatFields = Omit<Conversation, "messages" | "activeContext">;

/** The base of a conversation whose last write was ours: whatever revision that one left. */
export const OUR_LAST_WRITE = "written";

/**
 * The stored state a write is made on; the database refuses it on any other.
 * `generation` null: that of our last write, not reported back yet.
 * `revision`: SqliteConversationStore.runtimeCacheToken as it was read,
 * OUR_LAST_WRITE, or absent when the conversation was read without one.
 */
export interface ChatBase { generation: number | null; revision?: string }

export interface ChatContextWrite {
  value: Conversation["activeContext"];
  /** Checked against the transcript: only then may it be sealed. */
  validated: boolean;
}

interface TokenWrite { sequence: number; json: string | null; has: boolean }

export type ChatWrite = {
  fields: ChatFields;
  /** Null: not loaded from the store, so nothing to check. */
  base: ChatBase | null;
  messageCount: number;
  storedCount: number;
  /** Only when it may differ from the stored one. */
  context?: ChatContextWrite;
  /** For the display: from which replay message on a prompt can be edited (buildDisplayData). */
  editableStart: number | null | undefined;
} & (
  | {
    kind: "save";
    /** The messages from this sequence on are replaced; null: none. */
    from: number | null;
    messages: StoredMessage[];
    /** Edited in place: the first one that differs from its stored row is only known there. */
    compare: boolean;
    /** Whether the stored context's checkpoint, if this save moves it, may be sealed again. */
    contextValidated: boolean;
    /** The import keeps the generation of the file. */
    generation?: number;
  }
  | { kind: "append"; at: number; messages: StoredMessage[]; contextChanged: boolean }
  | { kind: "tokens"; tokens: TokenWrite[] }
  | { kind: "unwind"; tokens: TokenWrite[]; receipt: PersistedUnwindReceipt; supersededQueueIds: string[] }
);

export interface ChatWriteResult { generation: number; revision?: string; contentBytes: number }

/** A write, and what the conversation's stored state is once it has happened. */
export interface PreparedChatWrite {
  write: ChatWrite;
  after(): Omit<LoadedConversationState, "generation" | "readRevision" | "row">;
}

// Keep presence separate from value: an own property can be undefined.
// A loaded chat holds one snapshot per message, often tens of thousands.
const PROVIDER_DATA = 1, CONTEXT_TOKENS = 2, CONTEXT_CHECKPOINT = 4;

export interface LoadedMessageSnapshot {
  ref: StoredMessage;
  role: StoredMessage["role"];
  contentRef: unknown;
  metadataRef: StoredMessage["metadata"];
  providerDataRef: unknown;
  contextTokensRef: StoredMessage["contextTokens"];
  checkpointJson: string | null;
  present: number;
}

export interface LoadedConversationState {
  messageOffset: number;
  generation: number | null;
  messages: LoadedMessageSnapshot[];
  activeContextRef: Conversation["activeContext"];
  lastUnwindReceipt: PersistedUnwindReceipt | null;
  readRevision?: string;
  /** savedRow of the last write; absent when something else set its columns since. */
  row?: string;
}

/** What a write leaves in the conversation's own row. */
export const savedRow = (write: ChatWrite): string => JSON.stringify([write.fields, write.messageCount, write.storedCount]);

export function optionalJson(value: unknown): string | null {
  return value === undefined || value === null ? null : JSON.stringify(value);
}

export function messageSnapshot(message: StoredMessage): LoadedMessageSnapshot {
  return {
    ref: message,
    role: message.role,
    contentRef: message.content,
    metadataRef: message.metadata,
    providerDataRef: message.providerData,
    contextTokensRef: message.contextTokens,
    checkpointJson: optionalJson(message.contextCheckpoint),
    present: (Object.hasOwn(message, "providerData") ? PROVIDER_DATA : 0)
      | (Object.hasOwn(message, "contextTokens") ? CONTEXT_TOKENS : 0)
      | (Object.hasOwn(message, "contextCheckpoint") ? CONTEXT_CHECKPOINT : 0),
  };
}

/**
 * What adopting a loaded conversation needs of each message. A chat can have
 * 50,000: they are added as they arrive, not all at once at the end.
 */
export class ArrivedMessages {
  readonly messages: StoredMessage[] = [];
  readonly snapshots: LoadedMessageSnapshot[] = [];
  /** Each prompt, with how many of these messages before it are replayed to a model. */
  readonly prompts: Array<[prompt: StoredMessage, replayedBefore: number]> = [];
  private replayed = 0;

  add(messages: StoredMessage[]): this {
    freezeReplayContent(messages);
    for (const message of messages) {
      this.messages.push(message);
      this.snapshots.push(messageSnapshot(message));
      if (isRealUserMessage(message)) this.prompts.push([message, this.replayed]);
      if (isReplayHistoryMessage(message)) this.replayed++;
    }
    return this;
  }
}

/** Neither is ever edited, and a chat has thousands of them: only another object is looked into. */
const differs = (stored: object | null | undefined, now: object | null | undefined): boolean =>
  stored !== now && optionalJson(stored) !== optionalJson(now);

function messageChangedExceptContextAttribution(snapshot: LoadedMessageSnapshot, message: StoredMessage): boolean {
  if (snapshot.ref !== message || snapshot.role !== message.role) return true;
  if (snapshot.contentRef !== message.content) return true;
  if (snapshot.providerDataRef !== message.providerData || !!(snapshot.present & PROVIDER_DATA) !== Object.hasOwn(message, "providerData")) return true;
  if (differs(snapshot.metadataRef, message.metadata)) return true;
  return !!(snapshot.present & CONTEXT_CHECKPOINT) !== Object.hasOwn(message, "contextCheckpoint")
    || snapshot.checkpointJson !== optionalJson(message.contextCheckpoint);
}

function messageContextAttributionChanged(snapshot: LoadedMessageSnapshot, message: StoredMessage): boolean {
  return !!(snapshot.present & CONTEXT_TOKENS) !== Object.hasOwn(message, "contextTokens")
    || differs(snapshot.contextTokensRef, message.contextTokens);
}

function messageShallowChanged(snapshot: LoadedMessageSnapshot, message: StoredMessage): boolean {
  return messageChangedExceptContextAttribution(snapshot, message)
    || messageContextAttributionChanged(snapshot, message);
}

const tokenWrite = (message: StoredMessage, sequence: number): TokenWrite =>
  ({ sequence, json: optionalJson(message.contextTokens), has: Object.hasOwn(message, "contextTokens") });

export function contextIsValidated(conv: Conversation): boolean {
  try { return !!conv.activeContext && isValidActiveContextCached(conv.activeContext, conv.messages); }
  catch { return false; } // retain invalid payload, never bless stale proofs
}

export function projectedEditableHistoryStart(conv: Conversation): number | null | undefined {
  const active = conv.activeContext;
  if (active) {
    // The store validates an active context when it materializes the canonical
    // conversation. Reuse that cached proof here instead of re-stringifying and
    // hashing the complete compacted prefix inside every user-message append.
    // A cache miss still takes the defensive validation path.
    const count = validatedActiveContextCompactionHistoryCount(active, conv.messages);
    return count == null ? null : count;
  }
  return conv.messages.some((message) => message.metadata?.kind === "context_compaction_finished")
    ? null
    : undefined;
}

/** The domain has already validated this active context before committing an unwind. */
function validatedUnwindEditableHistoryStart(conv: Conversation): number | null | undefined {
  const active = conv.activeContext;
  if (active) {
    // Modern contexts persist this immutable boundary. Legacy contexts still
    // require the cheap divider scan in activeContextCompactionHistoryCount().
    return active.compactionHistoryCount ?? activeContextCompactionHistoryCount(active, conv.messages);
  }
  return conv.messages.some((message) => message.metadata?.kind === "context_compaction_finished")
    ? null
    : undefined;
}

function chatFields(conv: Conversation): ChatFields {
  const { messages: _messages, activeContext: _activeContext, ...fields } = conv;
  return fields;
}

const contextWrite = (conv: Conversation): ChatContextWrite => ({ value: conv.activeContext, validated: contextIsValidated(conv) });

/** What the store holds of each conversation object in memory, as of its last load or write. */
export class LoadedChats {
  private readonly states = new WeakMap<Conversation, LoadedConversationState>();
  private readonly ids = new Map<string, WeakRef<Conversation>>();

  get(conv: Conversation): LoadedConversationState | undefined { return this.states.get(conv); }
  byId(id: string): Conversation | undefined { return this.ids.get(id)?.deref(); }

  /** Stop directing sidebar writes to an evicted object even if a caller still holds it.
   * Keep its weakly held state so a later save through that reference is still checked. */
  release(conv: Conversation): void {
    if (this.byId(conv.id) === conv) this.ids.delete(conv.id);
  }

  set(conv: Conversation, state: LoadedConversationState): void {
    this.states.set(conv, state);
    this.ids.set(conv.id, new WeakRef(conv));
  }

  /** Back to a state from `get`, when what was sent since is not stored. */
  restore(conv: Conversation, state: LoadedConversationState | undefined, messageCount: number): void {
    if (!state) { this.states.delete(conv); return; }
    state.messages.length = messageCount; // later appends went onto the same array
    this.set(conv, state);
  }

  base(conv: Conversation | undefined): ChatBase | null {
    const state = conv && this.states.get(conv);
    return state ? { generation: state.generation, revision: state.readRevision } : null;
  }

  /** `prepared` is stored, as `generation`. */
  wrote(conv: Conversation, prepared: PreparedChatWrite, generation: number | null): void {
    this.set(conv, {
      ...prepared.after(), generation, ...(prepared.write.kind === "append" ? {} : { row: savedRow(prepared.write) }),
      ...(this.states.get(conv)?.readRevision ? { readRevision: OUR_LAST_WRITE } : {}),
    });
  }

  /** Some columns of the row are stored, by updateChatColumns. */
  wroteColumns(conv: Conversation): void {
    const state = this.states.get(conv);
    if (!state) return;
    delete state.row;
    if (state.generation !== null) state.generation++;
    if (state.readRevision) state.readRevision = OUR_LAST_WRITE;
  }

  /** The state a write is checked against, after the checks memory can answer. */
  private current(conv: Conversation): LoadedConversationState | undefined {
    const window = archiveWindow(conv.messages); // validate the immutable prefix before ANY write
    const state = this.states.get(conv);
    if (state && state.messageOffset !== messageSequenceOffset(conv.messages)) throw new Error("Sparse archive descriptor was changed");
    // A recent part of a chat without a checkpoint has none to protect.
    if (window?.sparse && (window.sparse.recent?.hasCheckpoint !== false || conv.activeContext) && !contextIsValidated(conv)) {
      throw new Error("Cannot discard or change the checkpoint of an unmaterialized archive");
    }
    return state;
  }

  save(conv: Conversation, options: { forceMessages?: boolean; generation?: number } = {}): PreparedChatWrite {
    const state = this.current(conv);
    const offset = messageSequenceOffset(conv.messages);
    const compare = options.forceMessages === true && state !== undefined;
    let from: number | null = state ? null : 0;
    if (state) {
      const common = Math.min(state.messages.length, conv.messages.length);
      for (let i = 0; i < common; i++) {
        const message = conv.messages[i]!, snapshot = state.messages[i]!;
        if (compare && isArchivedMessage(message)) {
          if (snapshot.ref !== message) throw new Error("Archived row header changed");
        } else if (compare || messageShallowChanged(snapshot, message)) { from = i + offset; break; }
      }
      if (from === null && state.messages.length !== conv.messages.length) from = common + offset;
    }
    if (from !== null && from < offset) throw new Error("Cannot rewrite an unmaterialized archive");
    const local = from === null ? conv.messages.length : from - offset;
    const contextChanged = !state || state.activeContextRef !== conv.activeContext;
    return {
      write: {
        kind: "save", fields: chatFields(conv), base: this.base(conv),
        from, messages: conv.messages.slice(local), compare,
        messageCount: summarizeConversation(conv).messageCount, storedCount: storedMessageCount(conv.messages),
        ...(contextChanged ? { context: contextWrite(conv) } : {}),
        contextValidated: from !== null && contextIsValidated(conv),
        editableStart: from === null ? undefined : projectedEditableHistoryStart(conv),
        ...(options.generation === undefined ? {} : { generation: options.generation }),
      },
      after: () => ({
        messageOffset: offset,
        messages: [...(state?.messages.slice(0, local) ?? []), ...conv.messages.slice(local).map(messageSnapshot)],
        activeContextRef: conv.activeContext,
        lastUnwindReceipt: state?.lastUnwindReceipt ?? null,
      }),
    };
  }

  /** The messages from `at` on are new; everything before them is stored. */
  append(conv: Conversation, at: number): PreparedChatWrite {
    const state = this.current(conv);
    const offset = messageSequenceOffset(conv.messages), storedCount = storedMessageCount(conv.messages);
    if (!Number.isSafeInteger(at) || at < 0 || storedCount < at || at < offset) {
      throw new Error(`Invalid conversation append boundary for ${conv.id}: ${at}/${conv.messages.length}`);
    }
    if (state && state.messages.length + offset !== at) {
      throw new Error(`Stale conversation append boundary for ${conv.id}: expected=${at}, loaded=${state.messages.length}`);
    }
    const appended = conv.messages.slice(at - offset);
    const contextChanged = state?.activeContextRef !== conv.activeContext;
    return {
      write: {
        kind: "append", fields: chatFields(conv), base: this.base(conv),
        at, messages: appended, messageCount: countConversationMessages(appended), storedCount,
        contextChanged, ...(!state || contextChanged ? { context: contextWrite(conv) } : {}),
        editableStart: appended.length ? projectedEditableHistoryStart(conv) : undefined,
      },
      after: () => {
        const messages = state ? state.messages : conv.messages.slice(0, at - offset).map(messageSnapshot);
        messages.push(...appended.map(messageSnapshot));
        return { messageOffset: offset, messages, activeContextRef: conv.activeContext, lastUnwindReceipt: state?.lastUnwindReceipt ?? null };
      },
    };
  }

  /** Only context-token attribution and the row's own columns changed. */
  tokens(conv: Conversation): PreparedChatWrite {
    const state = this.current(conv);
    if (!state) return this.save(conv);
    const tokens = conv.messages.flatMap((message, index) => {
      const snapshot = state.messages[index];
      return isArchivedMessage(message) || (snapshot && !messageContextAttributionChanged(snapshot, message))
        ? [] : [tokenWrite(message, index + state.messageOffset)];
    });
    return {
      write: {
        kind: "tokens", fields: chatFields(conv), base: this.base(conv), tokens,
        messageCount: summarizeConversation(conv).messageCount, storedCount: storedMessageCount(conv.messages),
        ...(state.activeContextRef !== conv.activeContext ? { context: contextWrite(conv) } : {}),
        editableStart: undefined,
      },
      after: () => ({
        messageOffset: state.messageOffset, messages: conv.messages.map(messageSnapshot),
        activeContextRef: conv.activeContext, lastUnwindReceipt: state.lastUnwindReceipt,
      }),
    };
  }

  /** `result` is `base` without its last messages. */
  unwind(base: Conversation, result: Conversation, options: SaveUnwindOptions): PreparedChatWrite {
    if (base.id !== result.id) throw new Error("Unwind result conversation ID mismatch");
    const state = this.states.get(base);
    if (!state) throw new Error(`Cannot persist unwind for unloaded conversation ${base.id}`);
    const offset = messageSequenceOffset(base.messages), storedCount = storedMessageCount(result.messages);
    if (offset !== state.messageOffset || messageSequenceOffset(result.messages) !== offset
        || storedCount > storedMessageCount(base.messages)) {
      throw new Error(`Invalid unwind boundary for ${base.id}: ${storedCount}/${storedMessageCount(base.messages)}`);
    }
    // A targeted unwind may only remove a suffix. Prefix replacement belongs to
    // the ordinary generation-checked save path and must not be smuggled into this
    // optimized delete-only transaction.
    const changed: number[] = [];
    for (let index = 0; index < result.messages.length; index++) {
      const snapshot = state.messages[index], message = result.messages[index]!;
      if (message !== base.messages[index] || !snapshot || messageChangedExceptContextAttribution(snapshot, message)) {
        throw new Error(`Unwind changed retained message ${index} for ${base.id}`);
      }
      if (messageContextAttributionChanged(snapshot, message)) changed.push(index);
    }
    const receipt: PersistedUnwindReceipt = {
      operationId: options.operationId,
      userMessageIndex: options.userMessageIndex,
      historyTotalEntries: options.historyTotalEntries,
    };
    return {
      write: {
        kind: "unwind", fields: chatFields(result), base: this.base(base),
        tokens: changed.map(index => tokenWrite(result.messages[index]!, index + offset)),
        receipt, supersededQueueIds: options.supersededQueueIds,
        messageCount: options.messageCount, storedCount,
        // An unwind beyond a lagging compact replay cursor leaves that immutable
        // checkpoint byte-for-byte unchanged; avoid rewriting its potentially large
        // payload. A rewind inside represented tail history installs a new object.
        ...(result.activeContext !== base.activeContext ? { context: contextWrite(result) } : {}),
        editableStart: validatedUnwindEditableHistoryStart(result),
      },
      after: () => {
        const messages = state.messages.slice(0, result.messages.length);
        for (const index of changed) messages[index] = messageSnapshot(result.messages[index]!);
        return { messageOffset: offset, messages, activeContextRef: result.activeContext, lastUnwindReceipt: receipt };
      },
    };
  }
}
