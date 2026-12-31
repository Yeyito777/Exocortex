/**
 * The daemon's conversation store: reads on this thread, on a connection that
 * cannot write; writes in conversation-writer-worker.ts.
 *
 * Saves of a conversation are posted and this returns at once, with `loaded`
 * already saying what they will leave. So are the writes nobody waits to read
 * back (STATES, STEPS, `remove`): one that is refused is sent again, by itself
 * or before the next write that blocks. A clone is awaited (`later`). Every
 * other write blocks until it is stored. So does any read of something that
 * still has a write under way, so a read always sees the writes made before it.
 */
import type { Conversation } from "./messages";
import type { UnreadChange, UnreadState } from "./unread-counts";
import type { ChatBase, ChatWriteResult, LoadedConversationState, PreparedChatWrite } from "./chat-writes";
import { OUR_LAST_WRITE, savedRow } from "./chat-writes";
import { type ConversationWriter, WriterLost } from "./conversation-writer";
import { job } from "./freeze-monitor";
import { log } from "./log";
import type { ConversationLoadResult } from "./conversation-load-protocol";
import type { PersistedConversationSummary } from "./messages";
import type { LoadConversationIndexResult, SaveEvents } from "./persistence";
import { SqliteConversationStore, type ChatColumns } from "./sqlite-conversation-store";

const LOG_BLOCKED_MS = 50;

interface SaveLink {
  promise: Promise<void>;
  nextBase?: LoadedConversationState;
  newChat?: boolean;
}

interface SaveUnderWay {
  conv: Conversation;
  /** What was stored before it. */
  before: LoadedConversationState | undefined;
  link: SaveLink;
}

/** Posted, each time the whole of something memory holds: a newer one takes the place of one that was refused. */
const STATES = [
  "saveFolders", "saveFolderInstructions", "savePendingConversationInstructions", "savePendingModelSelectionsJson",
  "saveUnreadCounts", "saveUnreadConversationIds", "saveQueuedMessages", "saveConversationBtwState",
] as const satisfies ReadonlyArray<keyof SqliteConversationStore>;

/** Posted, each a step of its own. */
const STEPS = ["pushTrashEntry", "pushUndoEntry", "pushRedoEntry"] as const satisfies ReadonlyArray<keyof SqliteConversationStore>;

/** Writes that block until they have answered. The daemon deletes and clones without that: see `remove` and `later`. So does restoreConversationSummariesFromTrash. */
const CALLS = [
  "updateIndexedGoalStatus", "cloneConversation", "purgeConversations",
  "trashConversations", "trashFolderRecursive", "popUndoEntry", "popRedoEntry",
  "acknowledgeRecoveredUnwindQueueCleanup", "acknowledgeUnwindQueueCleanup", "removeConversationUnwindReceipt",
  "importLegacyIfNeeded", "backup",
] as const satisfies ReadonlyArray<keyof SqliteConversationStore>;

/** Reads of the one conversation their first argument names; every other method reads anything. */
const READS_ONE = new Set<string>([
  "has", "hasDeleted", "getSummary", "load", "loadRuntimeWindow", "runtimeCacheToken", "storedGeneration", "loadSystemInstructions",
  "loadPrefixHash", "archivedPromptMatches", "hasMessageMetadata", "hasToolBlock", "hasUserTask", "completedTaskText", "completedTaskReply", "hasOwnerChatPrompt", "findChatMessage",
  "displayMetadata", "displayEntryCountBeforeUser", "hasConversationUnwindReceipt", "loadToolOutputs",
  "loadDisplayPage", "readDisplayBlocks", "exportConversation",
] satisfies ReadonlyArray<keyof SqliteConversationStore>);

/** Reads that need not wait: what may be under way of it is in memory, where conversations.ts looks first, or was waited for. */
const NEVER_BEHIND = new Set<string>(["hasMessageMetadata", "hasConversationUnwindReceipt"] satisfies ReadonlyArray<keyof SqliteConversationStore>);

/** Built on the writes and reads above, or on memory. */
const NEITHER = new Set<string>([
  "constructor", "close", "save", "appendMessages", "saveContextAttribution", "saveUnwind", "storeChat", "configure", "assertOpen",
  "cloneSmallConversation", "storeCopyPiece", "finishCopy", "discardCopy", "updateConversationPresentation", "saveConversationSidebarState", "hasConversationSidebarState", "restoreConversationsFromTrash",
  "sqliteVersion", "storeSplitEntry", "finishSplitting", "applyChatColumns", "applyUnreadState", "remove", "readPages", "ownSubagentTest", "displayBlocks",
]);

/** A posted write that is not stored yet. */
interface Posted {
  /** Two with the same one: only the newer has to be stored. */
  key: string | null;
  refused: boolean;
  again(): void;
}
const RETRY_MS = 500, RETRY_MAX_MS = 60_000, FINISH_TRIES = 3;

export class WriterConversationStore extends SqliteConversationStore {
  private readonly saves = new Map<number, SaveUnderWay>();
  private readonly promises = new Map<string, SaveLink>();
  /** Raised when a save is refused: those made after it, on what it would have left, no longer count. */
  private readonly rounds = new WeakMap<Conversation, number>();
  private readonly bytes = new Map<string, number>();
  private reading = 0;
  /** In the order they were made. */
  private posted: Posted[] = [];
  private retry: ReturnType<typeof setTimeout> | undefined;
  private refusals = 0;
  /** What was last set of conversations that are not loaded, by updateChatColumns, while one of those writes is refused or under way. */
  private readonly columns = new Map<string, { fields: ChatColumns; writes: number }>();
  /** The conversations in the trash, also those whose way there is not stored yet; null until the list of all is read. */
  private trashed: Set<string> | null = null;
  /** Those a delete that is not stored yet names: trashed, or gone for good. */
  private readonly leaving = new Set<string>();
  /** Whether a save of a conversation was refused since `finish` last looked. */
  private refusedChat = false;

  constructor(readonly writer: ConversationWriter, private readonly events: SaveEvents) {
    super({ path: writer.path, readonly: true });
    writer.onLost = unanswered => this.recover(unanswered);
  }

  /** Whether a save of this conversation is still under way. */
  saving(id: string): boolean { return this.writer.busy(id); }

  /** Resolves once the last write to this conversation is stored; rejects when that was a save and it was refused. */
  saved(id: string, options?: { newChat?: boolean }): Promise<void> {
    const link = this.promises.get(id);
    if (link && options?.newChat) link.newChat = true;
    return link?.promise ?? (this.saving(id) ? this.writer.settled() : Promise.resolve());
  }

  protected override storeChat(conv: Conversation, prepared: PreparedChatWrite): void {
    const before = this.loaded.get(conv);
    const { write } = prepared;
    // Turns save at their end whatever changed.
    if (write.kind === "save" && write.from === null && !write.context && before && before.row === savedRow(write)) return;
    let refused: Error | undefined;
    this.sendChat(conv, before, "applyChatWrite", [write], value => {
      const result = value as ChatWriteResult;
      this.bytes.set(conv.id, result.contentBytes);
      return result;
    }, error => {
      refused = error;
      if (write.kind === "unwind") return;
      this.events.failed(conv, error);
    });
    this.loaded.wrote(conv, prepared, before?.generation == null ? null : before.generation + 1);
    // An unwind is not in memory yet, and its caller goes on from a stored one.
    if (write.kind !== "unwind") return;
    this.blocked("save: unwind", () => this.writer.settle(conv.id));
    if (refused) throw refused;
  }

  /**
   * Post one link of a conversation's chain of saves, made on `before`. Each
   * raises the generation by one; `stored` tells which one it left. When it is
   * refused, memory's idea of what is stored goes back to `before`.
   */
  private sendChat(conv: Conversation, before: LoadedConversationState | undefined, method: string, args: unknown[],
    stored: (value: unknown) => ChatBase | null, failed: (error: Error) => void): void {
    const round = this.rounds.get(conv) ?? 0, messageCount = before?.messages.length ?? 0;
    let settle!: { resolve(): void; reject(error: Error): void };
    const promise = new Promise<void>((resolve, reject) => { settle = { resolve, reject }; });
    promise.catch(() => {}); // told through events.failed even when nobody waits
    const link: SaveLink = { promise };
    const n = this.writer.send(method, args, conv.id, {
      resolve: value => {
        this.saves.delete(n);
        // Undefined: found stored after the writer was lost.
        const result = value === undefined ? null : stored(value);
        // Keep the actual revision even for idle chats. A replacement writer
        // knows nothing about OUR_LAST_WRITE. If another save is already in
        // flight, its rollback state is where this commit belongs.
        const last = this.promises.get(conv.id) === link;
        if (last) this.promises.delete(conv.id);
        const state = last ? this.loaded.get(conv) : link.nextBase;
        if (state && result) {
          state.generation ??= result.generation;
          if (result.revision) state.readRevision = result.revision;
        }
        settle.resolve();
        this.events.saved(conv.id);
      },
      reject: error => {
        this.saves.delete(n);
        this.refusedChat = true;
        settle.reject(error);
        if ((this.rounds.get(conv) ?? 0) === round) {
          this.rounds.set(conv, round + 1);
          this.loaded.restore(conv, before, messageCount);
          failed(error);
        }
      },
    });
    this.saves.set(n, { conv, before, link });
    const previous = this.promises.get(conv.id);
    if (previous) previous.nextBase = before;
    this.promises.set(conv.id, link);
  }

  /** The caller has the same in memory, or puts it there. */
  override updateChatColumns(id: string, fields: ChatColumns, base: ChatBase | null): boolean {
    const conv = base && !this.columns.has(id) ? this.loaded.byId(id) : undefined;
    if (conv) {
      // A copy: the caller goes on to change this state (LoadedChats.wroteColumns).
      this.sendChat(conv, { ...this.loaded.get(conv)! }, "applyChatColumns", [id, fields, base],
        value => value as ChatBase | null, error => { if (!this.events.failed(conv, error)) this.postColumns(id, fields); });
      return true;
    }
    this.postColumns(id, fields);
    return true;
  }

  /** For a conversation that is not loaded. Made again, it stores what was set last, which may be newer. */
  private postColumns(id: string, fields: ChatColumns): void {
    // All of them share one object, so that each one stored counts.
    const columns = this.columns.get(id) ?? { fields: {}, writes: 0 };
    this.columns.set(id, columns);
    Object.assign(columns.fields, fields);
    columns.writes++;
    const pending = () => this.columns.get(id) === columns; // not loaded since: takeColumns
    const send = () => {
      if (!pending()) return;
      const newest = Object.fromEntries(Object.keys(fields).map(key => [key, columns.fields[key as keyof ChatColumns]]));
      void this.post(null, "applyChatColumns", [id, newest, null], id, send, () => {
        if (pending() && --columns.writes === 0) this.columns.delete(id);
      });
    };
    send();
  }

  /** A conversation just read from the database: what could not be stored of it goes in, and is saved with it from now on. */
  private takeColumns(conv: Conversation): void {
    const columns = this.columns.get(conv.id);
    if (!columns) return;
    this.columns.delete(conv.id);
    const { folder_id, sort_order, ...same } = columns.fields;
    Object.assign(conv, same, folder_id === undefined ? {} : { folderId: folder_id }, sort_order === undefined ? {} : { sortOrder: sort_order });
    this.save(conv);
  }

  override adoptLoadedConversation(result: ConversationLoadResult, includeDeleted?: boolean): boolean {
    const adopted = this.read("adoptLoadedConversation", result, () => super.adoptLoadedConversation(result, includeDeleted));
    if (adopted && this.reading === 0) this.takeColumns(result.conversation);
    return adopted;
  }

  override load(id: string, includeDeleted?: boolean): Conversation | null {
    const conv = this.read("load", id, () => super.load(id, includeDeleted));
    if (conv && this.reading === 0) this.takeColumns(conv);
    return conv;
  }

  /** With it, what is in the trash: a new chat's id is looked up there, and that must not wait for the disk. */
  override loadConversationIndex(): LoadConversationIndexResult {
    const [index, trashed] = this.read("loadConversationIndex", undefined, () => [super.loadConversationIndex(), super.deletedIds()] as const);
    // A delete that was refused is made again.
    this.trashed = new Set([...trashed, ...[...this.leaving].filter(id => this.trashed?.has(id))]);
    return index;
  }

  override hasDeleted(id: string): boolean {
    if (!this.trashed) return this.read("hasDeleted", id, () => super.hasDeleted(id));
    if (this.trashed.has(id)) return true;
    if (!this.leaving.has(id)) return false;
    // Being deleted for good: free once that is stored. A chat created before would go with it.
    this.blocked("wait for save: hasDeleted", () => this.writer.settle(id));
    return this.leaving.has(id);
  }

  override restoreConversationSummariesFromTrash(ids: string[]): PersistedConversationSummary[] {
    const restored = this.call("restoreConversationSummariesFromTrash", [ids]) as PersistedConversationSummary[];
    for (const { id } of restored) this.trashed?.delete(id);
    return restored;
  }

  /**
   * Post a write whose result nobody reads. It resolves once this one is
   * stored. One that is refused rejects, and is made again by `again`; that may
   * repeat a step of the undo history that was stored when the writer was lost.
   */
  private post(key: string | null, method: string, args: unknown[], chat: string | readonly string[] | null = null,
    again: () => void = () => { void this.post(key, method, args, chat); }, stored: () => void = () => {}): Promise<void> {
    const write: Posted = { key, again, refused: false };
    if (key) this.posted = this.posted.filter(older => older.key !== key || !older.refused);
    this.posted.push(write);
    const drop = () => { this.posted = this.posted.filter(other => other !== write); };
    const promise = new Promise<void>((resolve, reject) => {
      this.writer.send(method, args, chat, {
        resolve: () => {
          drop();
          if (!this.posted.some(other => other.refused)) { this.refusals = 0; clearTimeout(this.retry); this.retry = undefined; }
          stored();
          resolve();
        },
        reject: error => {
          if (key && this.posted.findLast(other => other.key === key) !== write) drop();
          else {
            write.refused = true;
            if (this.refusals === 0) log("error", `sqlite: ${method} was refused, trying again: ${error.message}`);
            this.retry ??= setTimeout(() => { this.retry = undefined; this.resend(); }, Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** this.refusals++));
            this.retry.unref?.();
          }
          reject(error);
        },
      });
    });
    promise.catch(() => {}); // logged above
    return promise;
  }

  /**
   * Delete conversations. The caller has none of them in memory from now on.
   * `stored` runs once they are, before any later write has an answer.
   */
  remove(method: "trashConversations" | "trashFolderRecursive" | "purgeConversations", args: unknown[], ids: readonly string[], stored?: () => void): void {
    this.resend(); // a refused rename of one of them goes first
    for (const id of ids) {
      this.bytes.delete(id);
      this.leaving.add(id);
      if (method !== "purgeConversations") this.trashed?.add(id);
    }
    void this.post(null, method, args, ids, () => this.remove(method, args, ids, stored), () => {
      for (const id of ids) {
        this.leaving.delete(id);
        if (method === "purgeConversations") this.trashed?.delete(id);
      }
      stored?.();
    });
  }

  private unreadGeneration = 0;

  /** A refused mark must never overwrite a later clear or folder mute. Retry
   * with current memory once for all failures since the last full snapshot. */
  postUnreadState(snapshot: () => UnreadState, change?: UnreadChange): void {
    const generation = change ? this.unreadGeneration : ++this.unreadGeneration;
    void this.post(null, "applyUnreadState", [change ?? snapshot()], null, () => {
      if (this.unreadGeneration === generation) this.postUnreadState(snapshot);
    });
  }

  /** Make the refused ones again. */
  private resend(): void {
    const refused = this.posted.filter(write => write.refused);
    if (!refused.length) return;
    this.posted = this.posted.filter(write => !write.refused);
    for (const { again } of refused) again();
  }

  /** Before the daemon stops: everything posted is stored, also what was refused if it can be now. `saveChats` saves the conversations that are not. */
  async finish(saveChats: () => void): Promise<void> {
    for (let tries = 0; ; tries++) {
      await this.writer.settled();
      const refused = this.posted.filter(write => write.refused).length;
      if (!refused && !this.refusedChat) break;
      if (tries === FINISH_TRIES) {
        log("error", `sqlite: stopping with ${refused} write(s)${this.refusedChat ? " and conversations" : ""} not saved`);
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 100 * 2 ** tries));
      this.refusedChat = false;
      saveChats();
      this.resend();
    }
    clearTimeout(this.retry);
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
      // A reserved new id has no earlier generation. An untracked save
      // without such a reservation may be replacing an existing row.
      const first = states[0]!;
      const from = !first.before && first.link.newChat ? 0 : first.before?.generation;
      const now = super.storedGeneration(conv.id);
      const count = from == null || now === null ? 0 : Math.max(0, Math.min(now - from, saves.length));
      for (const n of saves.slice(0, count)) stored.add(n);
      const last = states[count];
      const state = last ? last.before : this.loaded.get(conv);
      if (state && count) state.generation ??= now;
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

  /** A lost answer alone does not mean a question can be sent again.
   * The manager serializes proposals per panel, so compare both halves of
   * the transaction before any later command can replace it. */
  override async applyBtwChange(...args: Parameters<SqliteConversationStore["applyBtwChange"]>): Promise<void> {
    try {
      await this.later<void>("applyBtwChange", args);
    } catch (error) {
      if (!(error instanceof WriterLost)) throw error;
      const [id, panel, receipts] = args;
      if (panel !== undefined) {
        const row = this.db.query<{ payload_json: string }, [string]>(
          "SELECT payload_json FROM btw_sessions WHERE conversation_id=?",
        ).get(id);
        if (row?.payload_json !== (panel === null ? undefined : JSON.stringify(panel))) throw error;
      }
      for (const receipt of receipts) {
        if (!this.db.query("SELECT 1 FROM btw_receipts WHERE conversation_id=? AND session_id=?").get(id, receipt)) throw error;
      }
    }
  }

  /** Run a write there and go on; nothing else is told of it. */
  readonly later = <T>(method: string, args: unknown[], alone = false): Promise<T> =>
    new Promise<T>((resolve, reject) => { this.writer.send(method, args, null, { resolve: value => resolve(value as T), reject }, alone); });

  override setBackgroundCheckpoints(active: boolean): void {
    void this.later("setBackgroundCheckpoints", [active]).catch(() => {});
  }

  /** Run a write there and wait for it. */
  call(method: string, args: unknown[]): unknown {
    if (/^(trash|restore|purge)/.test(method)) this.bytes.clear();
    if (/^(trash|purge)/.test(method)) this.trashed = null; // not through `remove`: nothing here knows them
    this.resend(); // it goes behind everything made before it
    return this.blocked(`save: ${method}`, () => this.writer.call(method, args));
  }

  /** Run a read once the writes it could miss are stored. */
  read<T>(method: string, first: unknown, body: () => T): T {
    const chat = READS_ONE.has(method) ? first as string
      : method === "getLastUnwindReceipt" ? (first as Conversation).id
        : method === "adoptLoadedConversation" ? (first as { conversation: Conversation }).conversation.id : undefined;
    if (this.reading === 0 && !NEVER_BEHIND.has(method) && this.writer.busy(chat)) this.blocked(`wait for save: ${method}`, () => this.writer.settle(chat));
    this.reading++;
    try { return job(`store ${method}`, body); } finally { this.reading--; }
  }
}

type Method = (this: WriterConversationStore, ...args: unknown[]) => unknown;
const own = WriterConversationStore.prototype as unknown as Record<string, Method>;
for (const name of CALLS) {
  own[name] = function (...args) { return this.call(name, args); };
}
for (const name of [...STATES, ...STEPS]) {
  const key = (STATES as readonly string[]).includes(name) ? name : null;
  own[name] = function (...args) { return this["post"](key, name, args); };
}
for (const [name, { value }] of Object.entries(Object.getOwnPropertyDescriptors(SqliteConversationStore.prototype))) {
  if (typeof value !== "function" || NEITHER.has(name) || Object.hasOwn(own, name)) continue;
  own[name] = function (...args) { return this.writer ? this.read(name, args[0], () => (value as Method).apply(this, args)) : (value as Method).apply(this, args); };
}
