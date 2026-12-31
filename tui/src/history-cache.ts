import type { Command, DisplayEntry, Event } from "./protocol";
import { log } from "./log";
import { entriesSize, keptSize } from "./shownentries";
import { historyEntryHash, MAX_CACHED_HISTORY_ENTRIES, type HistoryResponse } from "@exocortex/shared/history-delta";

type HistoryRequest = Extract<Command, { type: "load_conversation" | "load_conversation_history" }>;
type OlderPage = Extract<HistoryResponse, { type: "conversation_history_loaded" }>;
export interface AnchorFill { userIndex: number; folded: boolean; chat: boolean }
interface Page {
  /** How the older page was asked for, when it can be replayed locally. */
  fill?: { header: Omit<OlderPage, "entries">; folded: boolean; chat: boolean };
  /** The page's entries, immutable: the UI shows shownEntries() of them. */
  all: DisplayEntry[];
  /** Those worth naming by hash, once a request has asked for them. */
  base?: { entries: DisplayEntry[]; hashes: string[] };
  bytes: number;
}
interface Pending {
  command: HistoryRequest;
  key: string;
  base?: Page;
  /** A load's initialBackfill page, pending under its own reqId until the load answers. */
  backfillReqId?: string;
  /** This entry is that pushed page: its retry asks for it from the cursor it reports. */
  pushed?: boolean;
}

function requestKey(command: HistoryRequest): string {
  return JSON.stringify([command.type, command.convId, command.turns,
    command.type === "load_conversation_history" ? command.beforeEntryIndex : null,
    command.type === "load_conversation_history" ? command.beforeBlockIndex ?? 0 : null]);
}

/** An entry's hash, null for one too small to be worth 64 characters in a request. */
const hashes = new WeakMap<DisplayEntry, string | null>();
function entryHash(entry: DisplayEntry): string | null {
  let hash = hashes.get(entry);
  if (hash === undefined) {
    const serialized = JSON.stringify(entry);
    hashes.set(entry, hash = serialized.length > 256 ? historyEntryHash(serialized) : null);
  }
  return hash;
}

/** What a request can name of `page`: hashed only now, as most pages are never asked against. */
function baseOf(page: Page): { entries: DisplayEntry[]; hashes: string[] } {
  if (!page.base) {
    // A page reaching a saved prompt can hold thousands of entries. Spend
    // the protocol's hash budget on the largest ones, once per distinct body.
    // The daemon matches by content and sends the rest in their original order.
    const candidates = page.all.length > MAX_CACHED_HISTORY_ENTRIES
      ? [...page.all].sort((a, b) => keptSize(b) - keptSize(a)) : page.all;
    const byHash = new Map<string, DisplayEntry>();
    for (const entry of candidates) {
      const hash = entryHash(entry);
      if (hash === null) continue;
      byHash.set(hash, entry);
      if (byHash.size === MAX_CACHED_HISTORY_ENTRIES) break;
    }
    page.base = { entries: [...byHash.values()], hashes: [...byHash.keys()] };
  }
  return page.base;
}

function initialBackfillKey(convId: string, turns: number): string {
  return JSON.stringify(["initial_backfill", convId, turns]);
}

/** Immutable delta bases and revision-checked opening fills.
 * LRU storage and request-pinned bases each have a separate memory budget. */
export class HistoryCache {
  private pages = new Map<string, Page>();
  private pending = new Map<string, Pending>();
  private bytes = 0;
  private pinnedBytes = 0;

  constructor(private readonly budget = 8 * 1024 * 1024, private readonly maxPages = 64) {}

  clear(): void {
    this.pages.clear();
    this.bytes = 0;
    this.resetPending();
  }

  resetPending(): void {
    this.pending.clear();
    this.pinnedBytes = 0;
  }

  /**
   * Bases for an open from pages kept elsewhere (the on-disk view cache, see
   * viewcache.ts), which pushes and peeks keep newer than the last answer
   * here: a TUI that just started, or reopening a conversation that changed
   * since, still gets a small delta. Hashes match by content, so a stale
   * page costs bytes only.
   */
  seed(command: Extract<HistoryRequest, { type: "load_conversation" }>, loaded: HistoryResponse, backfill: HistoryResponse | null): void {
    this.remember(requestKey(command), loaded);
    if (backfill && command.initialBackfill) this.remember(initialBackfillKey(command.convId, command.initialBackfill.turns), backfill);
  }

  prepare<T extends HistoryRequest>(command: T): T {
    if (!command.reqId || this.pending.has(command.reqId) || this.pending.size >= 64) return command;
    const key = requestKey(command);
    const base = this.pin(key);
    const backfill = command.type === "load_conversation" ? command.initialBackfill : undefined;
    let prepared: T = base ? { ...command, cachedEntryHashes: baseOf(base).hashes } : command;
    if (backfill && !this.pending.has(backfill.reqId) && this.pending.size < 63) {
      // Its cursor is unknown until the load answers, so the cached base is
      // this conversation's last opening backfill; hashes match by content.
      const backfillKey = initialBackfillKey(command.convId, backfill.turns);
      const backfillBase = this.pin(backfillKey);
      this.pending.set(backfill.reqId, {
        command: {
          type: "load_conversation_history", reqId: backfill.reqId, convId: command.convId, beforeEntryIndex: 0, turns: backfill.turns, requestSource: "initial-backfill",
          ...(command.type === "load_conversation" && command.viewport?.folded ? { folded: true } : {}),
        },
        key: backfillKey,
        base: backfillBase,
        pushed: true,
      });
      prepared = { ...prepared, initialBackfill: backfillBase ? { ...backfill, cachedEntryHashes: baseOf(backfillBase).hashes } : backfill };
    }
    this.pending.set(command.reqId, { command, key, base, ...(backfill ? { backfillReqId: backfill.reqId } : {}) });
    return prepared;
  }

  /** Track a retry without a base: its answer is taken whole, and one that is not settles quietly (no third ask). */
  plain(command: HistoryRequest): void {
    if (!command.reqId) return;
    this.release(command.reqId);
    this.pending.set(command.reqId, { command, key: requestKey(command) });
  }

  /** The cached page under `key`, pinned for an outstanding request, if the pin budget allows. */
  private pin(key: string): Page | undefined {
    const base = this.pages.get(key);
    if (!base || this.pinnedBytes + base.bytes > this.budget || !baseOf(base).hashes.length) return undefined;
    this.pages.delete(key);
    this.pages.set(key, base);
    this.pinnedBytes += base.bytes;
    return base;
  }

  /** Release the delta base when a view is cancelled without an answer. */
  release(reqId: string): void {
    const pending = this.pending.get(reqId);
    if (!pending) return;
    this.pending.delete(reqId);
    this.pinnedBytes -= pending.base?.bytes ?? 0;
  }

  /** Returns a full event, or retries a rejected delta with the original request.
   * The request id is preserved so history cursors and opening diagnostics work. */
  receive(event: Event, retry: (command: HistoryRequest) => void): Event | null {
    if (event.type !== "conversation_loaded" && event.type !== "conversation_history_loaded" && event.type !== "error") return event;
    const pending = event.reqId ? this.pending.get(event.reqId) : undefined;
    if (!pending) {
      // A delta cannot be safely interpreted without its exact request base.
      return event.type !== "error" && event.entryOrder ? null : event;
    }
    if (event.type !== "error" && (event.convId !== pending.command.convId
        || (event.type === "conversation_loaded") !== (pending.command.type === "load_conversation"))) return null;
    this.pending.delete(event.reqId!);
    this.pinnedBytes -= pending.base?.bytes ?? 0;
    // A daemon that does not follow this load with its backfill (no older
    // history, or it predates initialBackfill) never answers that reqId.
    if (pending.backfillReqId && (event.type !== "conversation_loaded" || event.initialBackfillReqId !== pending.backfillReqId)) {
      this.release(pending.backfillReqId);
    }
    if (event.type === "error") return event;

    let full: HistoryResponse = event;
    if (event.entryOrder) {
      try {
        if (!pending.base || !Array.isArray(event.entryOrder)) throw new Error("Missing cache base");
        const entries = event.entryOrder.map(index => {
          if (!Number.isSafeInteger(index)) throw new Error("Invalid cache index");
          if (index >= 0) {
            if (!event.entries[index]) throw new Error("Missing fresh entry");
            return event.entries[index];
          }
          const entry = baseOf(pending.base!).entries[-index - 1];
          if (entry === undefined) throw new Error("Missing cached entry");
          return entry;
        });
        const { entryOrder: _, ...rest } = event;
        full = { ...rest, entries };
      } catch {
        if (pending.base) {
          this.pending.set(event.reqId!, { ...pending, base: undefined });
          // A pushed backfill is asked for again as an ordinary page from its own cursor.
          retry(pending.pushed && event.type === "conversation_history_loaded" && pending.command.type === "load_conversation_history"
            ? {
              ...pending.command,
              beforeEntryIndex: event.historyEndIndex,
              ...(event.historyEndBlockIndex ? { beforeBlockIndex: event.historyEndBlockIndex } : {}),
            }
            : pending.command);
        } else {
          log("warn", `tui: ${event.type} ${event.reqId} for ${event.convId} could not be rebuilt after a plain retry; settled without it`);
          return { type: "error", reqId: event.reqId, convId: event.convId, message: "Invalid conversation history delta", quiet: true };
        }
        return null;
      }
    }
    this.remember(pending.key, full, !pending.pushed && pending.command.type === "load_conversation_history"
      ? pending.command : undefined);
    return full;
  }

  /** Replay only a contiguous prefix of the pages that filled this exact
   * opening. Bound the synchronous work even after a long run of quiet turns. */
  openingFill(open: HistoryResponse, anchor?: AnchorFill): OlderPage[] {
    if (!open.historyRev || !open.hasOlderHistory || (open.type === "conversation_loaded" && open.initialBackfillReqId)) return [];
    if (anchor && (open.historyStartUserIndex ?? 0) <= anchor.userIndex) return [];
    let index = open.historyStartIndex ?? 0;
    let block = open.historyStartBlockIndex ?? 0;
    let remaining = (anchor ? 4 : 2) * 1024 * 1024;
    const pages: OlderPage[] = [];
    const recent = [...this.pages.values()].reverse();
    while (index || block) {
      const page = recent.find(({ fill }) => fill && fill.header.convId === open.convId
        && (anchor ? fill.folded === anchor.folded && fill.chat === anchor.chat
          : fill.folded && fill.header.requestSource === "initial-backfill")
        && fill.header.historyRev === open.historyRev && fill.header.historyTotalEntries === open.historyTotalEntries
        && fill.header.historyEndIndex === index && (fill.header.historyEndBlockIndex ?? 0) === block);
      if (!page?.fill || page.bytes > remaining) break;
      const { header } = page.fill;
      const next = header.historyStartBlockIndex ?? 0;
      if (header.historyStartIndex > index || (header.historyStartIndex === index && next >= block)) break;
      remaining -= page.bytes;
      pages.push({ ...header, requestSource: "initial-backfill", reqId: `fill_${open.reqId}_${pages.length}`, entries: page.all });
      if (!header.hasOlderHistory || (anchor && header.historyStartUserIndex <= anchor.userIndex)) break;
      index = header.historyStartIndex;
      block = next;
    }
    return pages;
  }

  private remember(key: string, event: HistoryResponse, request?: Extract<HistoryRequest, { type: "load_conversation_history" }>): void {
    const old = this.pages.get(key);
    if (old) { this.pages.delete(key); this.bytes -= old.bytes; }
    const replay = request && event.type === "conversation_history_loaded" && event.historyRev && event.entries.length > 0;
    if (!replay && !event.entries.some(entry => keptSize(entry) > 256)) return;
    const bytes = entriesSize(event.entries) + event.entries.length * 128;
    if (bytes > this.budget) return;
    const page: Page = { all: event.entries, bytes };
    if (replay && event.type === "conversation_history_loaded") {
      const { entries: _entries, ...header } = event;
      page.fill = { header, folded: request.folded === true, chat: request.viewport?.chat === true };
    }
    while (this.pages.size && (this.bytes + bytes > this.budget || this.pages.size >= this.maxPages)) {
      const oldest = this.pages.keys().next().value!;
      this.bytes -= this.pages.get(oldest)!.bytes;
      this.pages.delete(oldest);
    }
    this.pages.set(key, page);
    this.bytes += bytes;
  }
}
