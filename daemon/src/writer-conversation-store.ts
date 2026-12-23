/**
 * The daemon's conversation store: reads on this thread, on a connection that
 * cannot write; writes in conversation-writer-worker.ts.
 *
 * Saves of a conversation are posted and this returns at once, with `loaded`
 * already saying what they will leave. Every other write blocks until it is
 * stored. So does any read of something that still has a write under way, so a
 * read always sees the writes made before it.
 */
import type { Conversation } from "./messages";
import type { ChatWriteResult, LoadedConversationState, PreparedChatWrite } from "./chat-writes";
import { OUR_LAST_WRITE, savedRow } from "./chat-writes";
import type { ConversationWriter } from "./conversation-writer";
import { job } from "./freeze-monitor";
import { log } from "./log";
import type { SaveEvents } from "./persistence";
import { SqliteConversationStore } from "./sqlite-conversation-store";

const LOG_BLOCKED_MS = 50;

interface SaveUnderWay {
  conv: Conversation;
  /** What was stored before it. */
  before: LoadedConversationState | undefined;
  messageCount: number;
  round: number;
}

/** Writes that block until they have answered. */
const CALLS = [
  "updateIndexedGoalStatus", "updateChatColumns", "cloneConversation", "purgeConversations",
  "trashConversations", "trashFolderRecursive", "restoreConversationSummariesFromTrash",
  "pushTrashEntry", "pushUndoEntry", "pushRedoEntry", "popUndoEntry", "popRedoEntry",
  "acknowledgeRecoveredUnwindQueueCleanup", "acknowledgeUnwindQueueCleanup", "removeConversationUnwindReceipt",
  "saveFolders", "saveFolderInstructions", "savePendingConversationInstructions", "savePendingModelSelectionsJson",
  "saveUnreadCounts", "saveUnreadConversationIds", "saveQueuedMessages", "saveConversationBtwState",
  "importLegacyIfNeeded", "backup",
] as const satisfies ReadonlyArray<keyof SqliteConversationStore>;

/** Reads of the one conversation their first argument names; every other method reads anything. */
const READS_ONE = new Set<string>([
  "has", "hasDeleted", "getSummary", "load", "loadRuntimeWindow", "runtimeCacheToken", "storedGeneration", "loadSystemInstructions",
  "loadPrefixHash", "hasMessageMetadata", "policyMetadata", "hasToolBlock", "hasUserTask", "completedTaskText",
  "displayMetadata", "displayEntryCountBeforeUser", "hasConversationUnwindReceipt", "loadToolOutputs",
  "loadDisplayPage", "loadDisplayEntries", "exportConversation",
] satisfies ReadonlyArray<keyof SqliteConversationStore>);

/** Built on the writes and reads above, or on memory. */
const NEITHER = new Set<string>([
  "constructor", "close", "save", "appendMessages", "saveContextAttribution", "saveUnwind", "storeChat", "configure", "assertOpen",
  "updateConversationPresentation", "saveConversationSidebarState", "hasConversationSidebarState", "restoreConversationsFromTrash",
  "sqliteVersion", "storeSplitEntry", "finishSplitting", "readPages", "ownSubagentTest",
]);

export class WriterConversationStore extends SqliteConversationStore {
  private readonly saves = new Map<number, SaveUnderWay>();
  private readonly promises = new Map<string, Promise<void>>();
  /** Raised when a save is refused: those made after it, on what it would have left, no longer count. */
  private readonly rounds = new WeakMap<Conversation, number>();
  private readonly bytes = new Map<string, number>();
  private reading = 0;

  constructor(readonly writer: ConversationWriter, private readonly events: SaveEvents) {
    super({ path: writer.path, readonly: true });
    writer.onLost = unanswered => this.recover(unanswered);
  }

  /** Whether a save of this conversation is still under way. */
  saving(id: string): boolean { return this.writer.busy(id); }

  /** Resolves once the last save of this conversation is stored; rejects when it was refused. */
  saved(id: string): Promise<void> { return this.promises.get(id) ?? Promise.resolve(); }

  protected override storeChat(conv: Conversation, prepared: PreparedChatWrite): void {
    const before = this.loaded.get(conv);
    const { write } = prepared;
    // Turns save at their end whatever changed.
    if (write.kind === "save" && write.from === null && !write.context && before && before.row === savedRow(write)) return;
    const round = this.rounds.get(conv) ?? 0;
    let refused: Error | undefined;
    let settle!: { resolve(): void; reject(error: Error): void };
    const promise = new Promise<void>((resolve, reject) => { settle = { resolve, reject }; });
    promise.catch(() => {}); // told through events.failed even when nobody waits
    const n = this.writer.send("applyChatWrite", [write], conv.id, {
      resolve: value => {
        this.saves.delete(n);
        const result = value as ChatWriteResult | undefined;
        if (result) this.bytes.set(conv.id, result.contentBytes);
        const state = this.loaded.get(conv);
        if (this.promises.get(conv.id) === promise) {
          this.promises.delete(conv.id);
          if (state && result) state.generation ??= result.generation;
        }
        settle.resolve();
        this.events.saved(conv.id);
      },
      reject: error => {
        this.saves.delete(n);
        settle.reject(error);
        refused = error;
        if ((this.rounds.get(conv) ?? 0) !== round) return;
        this.rounds.set(conv, round + 1);
        this.loaded.restore(conv, before, messageCount);
        if (write.kind !== "unwind") this.events.failed(conv, error);
      },
    });
    const messageCount = before?.messages.length ?? 0;
    this.saves.set(n, { conv, before, messageCount, round });
    this.promises.set(conv.id, promise);
    this.loaded.wrote(conv, prepared, before?.generation == null ? null : before.generation + 1);
    // An unwind is not in memory yet, and its caller goes on from a stored one.
    if (write.kind !== "unwind") return;
    this.blocked("save: unwind", () => this.writer.settle(conv.id));
    if (refused) throw refused;
  }

  /**
   * The writer is gone. Each save raises the generation by one, so the stored
   * one tells how many of a conversation's saves were still committed.
   */
  private recover(unanswered: number[]): Set<number> {
    const stored = new Set<number>();
    const chains = new Map<Conversation, number[]>();
    for (const n of unanswered) {
      const save = this.saves.get(n);
      if (save) chains.set(save.conv, [...chains.get(save.conv) ?? [], n]);
    }
    for (const [conv, saves] of chains) {
      const states = saves.map(n => this.saves.get(n)!);
      const from = states[0]!.before?.generation;
      const now = super.storedGeneration(conv.id);
      const count = from == null || now === null ? 0 : Math.max(0, Math.min(now - from, saves.length));
      for (const n of saves.slice(0, count)) stored.add(n);
      const last = states[count];
      const state = last ? last.before : this.loaded.get(conv);
      // What the writer knew of its own writes is gone with it.
      if (state?.readRevision === OUR_LAST_WRITE) state.readRevision = super.runtimeCacheToken(conv.id) ?? undefined;
    }
    return stored;
  }

  override getConversationFileStat(id: string): { fileSize: number; fileMtimeMs: number } {
    // After every save, and then again when it is stored: not worth waiting for.
    const known = this.bytes.get(id);
    return known !== undefined || this.saving(id) ? { fileSize: known ?? 0, fileMtimeMs: Date.now() } : super.getConversationFileStat(id);
  }

  private blocked<T>(what: string, body: () => T): T {
    const started = performance.now();
    try { return job(what, body); }
    finally {
      const ms = performance.now() - started;
      if (ms >= LOG_BLOCKED_MS) log("info", `sqlite: waited ${Math.round(ms)} ms: ${what}`);
    }
  }

  /** Run a write there and go on; nothing else is told of it. */
  readonly later = <T>(method: string, args: unknown[]): Promise<T> =>
    new Promise<T>((resolve, reject) => { this.writer.send(method, args, null, { resolve: value => resolve(value as T), reject }); });

  override setBackgroundCheckpoints(active: boolean): void {
    void this.later("setBackgroundCheckpoints", [active]).catch(() => {});
  }

  /** Run a write there and wait for it. */
  call(method: string, args: unknown[]): unknown {
    if (/^(trash|restore|purge)/.test(method)) this.bytes.clear();
    return this.blocked(`save: ${method}`, () => this.writer.call(method, args));
  }

  /** Run a read once the writes it could miss are stored. */
  read<T>(method: string, first: unknown, body: () => T): T {
    const chat = READS_ONE.has(method) ? first as string
      : method === "getLastUnwindReceipt" ? (first as Conversation).id
        : method === "adoptLoadedConversation" ? (first as { conversation: Conversation }).conversation.id : undefined;
    if (this.reading === 0 && this.writer.busy(chat)) this.blocked(`wait for save: ${method}`, () => this.writer.settle(chat));
    this.reading++;
    try { return job(`store ${method}`, body); } finally { this.reading--; }
  }
}

type Method = (this: WriterConversationStore, ...args: unknown[]) => unknown;
const own = WriterConversationStore.prototype as unknown as Record<string, Method>;
for (const name of CALLS) {
  own[name] = function (...args) { return this.call(name, args); };
}
for (const [name, { value }] of Object.entries(Object.getOwnPropertyDescriptors(SqliteConversationStore.prototype))) {
  if (typeof value !== "function" || NEITHER.has(name) || Object.hasOwn(own, name)) continue;
  own[name] = function (...args) { return this.writer ? this.read(name, args[0], () => (value as Method).apply(this, args)) : (value as Method).apply(this, args); };
}
