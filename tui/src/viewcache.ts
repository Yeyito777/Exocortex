/**
 * Opened conversations kept on disk, so opening one paints at once.
 * See docs/ssh-history-cache.md.
 *
 * Each file holds the canonical opening page of one conversation, its
 * initial backfill and a running turn's live part, as the daemon last sent
 * them, and the history revision they were built at. The daemon pushes
 * revision changes (history_revisions), so the cache knows which copies are
 * current. Copies loaded with `watch` it keeps current itself (history_push:
 * a changed page, live text as it streams, a few times a second at most);
 * other stale ones in the working set (the most recently opened) are
 * refreshed in the background with peeks, which fetch only what changed
 * (cached entry hashes, see history-cache.ts). With those done, copies of the
 * other sidebar rows on screen are fetched, slowly, one at a time. A copy is only ever a first
 * paint: the open still asks the daemon, and its answer replaces whatever
 * differs.
 */

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runtimeDir } from "@exocortex/shared/paths";
import { decodePagePush } from "@exocortex/shared/history-push";
import { compactLiveBlock, describeLiveBlocks } from "@exocortex/shared/live-delta";
import type { AIMessagePayload, Command, Event } from "./protocol";
import { log } from "./log";
import { decodeKeptBlocks, entriesSize, jsonSize, keptSize } from "./shownentries";

export type LoadedEvent = Extract<Event, { type: "conversation_loaded" }>;
export type HistoryPageEvent = Extract<Event, { type: "conversation_history_loaded" }>;
type LoadCommand = Extract<Command, { type: "load_conversation" }>;

export interface CachedView {
  convId: string;
  /** History revision of these pages; null from daemons that predate revisions. */
  rev: string | null;
  /** Pages requested folded (viewport.folded): they elide the folded work. */
  folded: boolean;
  /** The opening page, without its request ids, live turn or queue. */
  loaded: LoadedEvent;
  /** Its initial backfill page, when the daemon sent one. */
  backfill: HistoryPageEvent | null;
  /** The running turn's live part (pendingAI, without tool output) when one was running. */
  live: AIMessagePayload | null;
}

export interface ViewCacheLimits {
  maxEntries: number;
  maxBytes: number;
  maxEntryBytes: number;
}

export const DEFAULT_VIEW_CACHE_LIMITS: ViewCacheLimits = {
  // A few days of the owner's switching held 62 conversations: 64 kept barely
  // more than that, so one not opened since lost its copy. Bytes still bound it.
  maxEntries: 256,
  maxBytes: 64 * 1024 * 1024,
  maxEntryBytes: 8 * 1024 * 1024,
};

const FORMAT = 1;
/** Copies are written to disk at most this often (and on exit): an open or a push never waits for the disk. */
const WRITE_DELAY_MS = 5_000;
/** As in the image cache, leave other TUIs time to publish their files. */
const STALE_TEMP_MS = 60_000;
/** Parsed copies held in memory, by about their JSON size. */
const MEMORY_BYTES = 24 * 1024 * 1024;

interface StoredEntry {
  file: string;
  rev: string | null;
  folded: boolean;
  bytes: number;
  usedAt: number;
  /** Fetched for the sidebar, never opened. */
  prefetchedOnly?: boolean;
}

/** The cache directory for one SSH alias, or the local daemon's (null). */
export function viewCacheDir(alias: string | null): string {
  if (alias === null) return join(runtimeDir(), "local-view-cache");
  return join(runtimeDir(), "ssh-view-cache", encodeURIComponent(alias));
}

function fileName(convId: string, rev: string | null, folded: boolean, prefetchedOnly: boolean): string {
  return `${encodeURIComponent(convId)}@${encodeURIComponent(rev ?? "")}@${folded ? "f" : "u"}${prefetchedOnly ? ".peek" : ""}.json`;
}

function parseFileName(name: string): { convId: string; rev: string | null; folded: boolean; prefetchedOnly: boolean } | null {
  const match = /^([^@]+)@([^@]*)@([fu])(\.peek)?(?:\.exit)?\.json$/.exec(name);
  if (!match) return null;
  try {
    return { convId: decodeURIComponent(match[1]!), rev: match[2] ? decodeURIComponent(match[2]) : null, folded: match[3] === "f", prefetchedOnly: !!match[4] };
  } catch {
    return null;
  }
}

/**
 * One alias's cache: files on disk, the recent ones parsed in memory. The
 * directory is the index: each name carries its conversation, revision and
 * fold, and its mtime the last use, so nothing else needs keeping in step (two
 * TUIs may share it). Bounded by count and bytes, least recently used first
 * out. Views are immutable: the UI shows shownEntries() of them.
 */
export class ViewCacheStore {
  private entries: Map<string, StoredEntry> | null = null;
  /** Parsed views, least recently read first. One not on disk yet stays until it is. */
  private views = new Map<string, CachedView>();
  private viewBytes = 0;
  /** Views not on disk yet. */
  private unwritten = new Map<string, StoredEntry>();
  /** The file each conversation has on disk, which the next successful write replaces. */
  private onDisk = new Map<string, string>();
  /** A rename already in flight must not publish stale content over an exit flush. */
  private staging = new Map<string, string>();
  private removing = new Set<string>();
  private writeTimer: ReturnType<typeof setTimeout> | null = null;
  private writes = new Map<string, Promise<void>>();
  /** Hashes of the texts this store wrote: a file not matching is another TUI's copy, written over this one's. */
  private written = new Map<string, number | bigint>();
  private bytes = 0;

  constructor(
    /** Null keeps the views in memory alone. */
    readonly dir: string | null,
    private readonly limits: ViewCacheLimits = DEFAULT_VIEW_CACHE_LIMITS,
    private readonly writeDelayMs = WRITE_DELAY_MS,
    private readonly memoryBytes = MEMORY_BYTES,
  ) {}

  private scan(): Map<string, StoredEntry> {
    if (this.entries) return this.entries;
    const entries = new Map<string, StoredEntry>();
    const dir = this.dir;
    let names: string[] = [];
    if (dir !== null) try { names = readdirSync(dir); } catch { /* none yet */ }
    for (const name of names) {
      const parsed = parseFileName(name);
      if (!parsed) {
        // A concurrent writer sets mtime to the last open (possibly years
        // ago) before renaming. Use the time it changed the file instead.
        if (name.includes(".json.tmp-")) this.queueWrite(name, async () => {
          const file = this.path(name);
          if (Date.now() - (await stat(file)).ctimeMs > STALE_TEMP_MS) await rm(file, { force: true });
        });
        continue;
      }
      let info;
      try { info = statSync(join(dir!, name)); } catch { continue; }
      if (info.size > this.limits.maxEntryBytes) {
        this.removeObsolete(parsed.convId, name);
        continue;
      }
      const entry = { file: name, rev: parsed.rev, folded: parsed.folded, prefetchedOnly: parsed.prefetchedOnly, bytes: info.size, usedAt: info.mtimeMs };
      const existing = entries.get(parsed.convId);
      if (existing && (existing.usedAt > entry.usedAt
        || (existing.usedAt === entry.usedAt && (!existing.prefetchedOnly || entry.prefetchedOnly)))) {
        this.removeObsolete(parsed.convId, name);
        continue;
      }
      if (existing) this.removeObsolete(parsed.convId, existing.file);
      entries.set(parsed.convId, entry);
      this.onDisk.set(parsed.convId, name);
    }
    this.entries = entries;
    this.bytes = [...entries.values()].reduce((total, entry) => total + entry.bytes, 0);
    this.evict();
    return entries;
  }

  /** Conversation ids, most recently used first. */
  ids(options?: { openedOnly: boolean }): string[] {
    const entries = [...this.scan()];
    const selected = options?.openedOnly ? entries.filter(([, entry]) => !entry.prefetchedOnly) : entries;
    return selected.sort((a, b) => b[1].usedAt - a[1].usedAt).map(([id]) => id);
  }

  has(convId: string): boolean {
    return this.scan().has(convId);
  }

  rev(convId: string): string | null | undefined {
    return this.scan().get(convId)?.rev;
  }

  /** The stored view, read from disk if needed; a damaged file is dropped. Never change what it returns. */
  get(convId: string, folded?: boolean): CachedView | null {
    const entry = this.scan().get(convId);
    // Reject an unusable fold from the filename, before a synchronous read
    // and parse can delay the request or evict another conversation.
    if (!entry || (folded !== undefined && entry.folded !== folded)) return null;
    const held = this.views.get(convId);
    if (held) {
      this.views.delete(convId);
      this.views.set(convId, held);
      return held;
    }
    try {
      const view = this.parse(convId, entry, readFileSync(this.path(entry.file), "utf8"));
      this.hold(view);
      return view;
    } catch {
      this.remove(convId);
      return null;
    }
  }

  /** Read recent views without blocking. Opened conversations get the space
   * first, then any spare slots can still serve sidebar rows. */
  async warm(count: number): Promise<void> {
    const opened: string[] = [], prefetched: string[] = [];
    for (const id of this.ids()) (this.entries!.get(id)?.prefetchedOnly ? prefetched : opened).push(id);
    for (const convId of [...opened, ...prefetched].slice(0, count)) {
      const entry = this.scan().get(convId);
      if (!entry || this.views.has(convId)) continue;
      if (this.viewBytes + entry.bytes > this.memoryBytes) continue;
      try {
        const text = await readFile(this.path(entry.file), "utf8");
        if (this.entries!.get(convId) !== entry || this.views.has(convId)) continue;
        const view = this.parse(convId, entry, text);
        const bytes = viewSize(view);
        // An actual open could have used the space during the read. Warm
        // newest first, adding each older copy at the eviction end.
        if (this.viewBytes + bytes > this.memoryBytes) continue;
        this.views = new Map([[convId, view], ...this.views]);
        this.viewBytes += bytes;
      } catch { /* gone or damaged: its open finds out */ }
    }
  }

  private parse(convId: string, entry: StoredEntry, text: string): CachedView {
    const data = JSON.parse(text) as { format?: number } & Partial<CachedView>;
    if (data.format !== FORMAT || data.convId !== convId || data.loaded?.type !== "conversation_loaded"
        || data.loaded.convId !== convId || !Array.isArray(data.loaded.entries)
        || (data.backfill && (data.backfill.type !== "conversation_history_loaded" || !Array.isArray(data.backfill.entries)))
        || (data.live && !Array.isArray(data.live.blocks))) {
      throw new Error("invalid");
    }
    if (this.written.get(convId) !== Bun.hash(text)) this.written.delete(convId);
    return { convId, rev: entry.rev, folded: entry.folded, loaded: data.loaded, backfill: data.backfill ?? null, live: data.live ?? null };
  }

  /** Whether the copy of `convId` held is the one this store last put, not another TUI's that replaced it. */
  own(convId: string): boolean {
    return this.dir === null || this.unwritten.has(convId) || this.written.has(convId);
  }

  /** Mark a view used now (opened), so it is the last to go. */
  touch(convId: string): void {
    const entry = this.scan().get(convId);
    if (!entry) return;
    // Promote the copy just painted through the usual atomic write. The
    // open's answer normally replaces it before this batch is written.
    // A mismatched fold was not read: let the answer supply that copy.
    if (entry.prefetchedOnly && this.dir !== null) {
      const held = this.views.get(convId);
      if (held) {
        this.put(held);
        return;
      }
    }
    entry.prefetchedOnly = false;
    entry.usedAt = Date.now();
    if (this.dir === null || this.unwritten.has(convId)) return;
    const time = new Date(entry.usedAt);
    this.queueWrite(convId, () => utimes(this.path(entry.file), time, time));
  }

  /**
   * Keep `view`, which nothing may change from now on; false when it is too
   * big to keep. Written to disk a little later. `usedAt` keeps a refresh from
   * making the view look recently opened.
   */
  put(view: CachedView, usedAt = Date.now(), sidebarPrefetch = false): boolean {
    const entries = this.scan();
    const bytes = viewSize(view);
    const previous = entries.get(view.convId);
    if (bytes > this.limits.maxEntryBytes) {
      if (previous) this.remove(view.convId);
      return false;
    }
    if (previous) this.bytes -= previous.bytes;
    const prefetchedOnly = sidebarPrefetch && (!previous || previous.prefetchedOnly === true);
    const entry = {
      file: fileName(view.convId, view.rev, view.folded, prefetchedOnly), rev: view.rev, folded: view.folded, bytes,
      usedAt: Math.max(usedAt, previous?.usedAt ?? 0),
      prefetchedOnly,
    };
    entries.set(view.convId, entry);
    this.bytes += bytes;
    if (this.dir !== null) this.unwritten.set(view.convId, entry);
    this.hold(view);
    if (this.dir !== null && !this.writeTimer) {
      this.writeTimer = setTimeout(() => this.writeUnwritten(), this.writeDelayMs);
      this.writeTimer.unref?.();
    }
    this.evict();
    return entries.get(view.convId) === entry;
  }

  remove(convId: string): void {
    const entry = this.scan().get(convId);
    this.drop(convId);
    this.unwritten.delete(convId);
    this.written.delete(convId);
    if (!entry) return;
    this.entries!.delete(convId);
    this.bytes -= entry.bytes;
    // Remember it until removal finishes. An intervening exit flush may
    // need to replace it with another revision, even one with an older mtime.
    const file = this.onDisk.get(convId);
    if (file) this.removeObsolete(convId, file);
  }

  private removeObsolete(convId: string, file: string): void {
    this.queueWrite(convId, () => this.removeFile(convId, file));
  }

  private async removeFile(convId: string, file: string): Promise<void> {
    if (this.onDisk.get(convId) === file && this.entries?.get(convId)?.file === file) return;
    this.removing.add(file);
    try {
      await rm(this.path(file), { force: true });
      if (this.onDisk.get(convId) === file) this.onDisk.delete(convId);
    } finally {
      this.removing.delete(file);
    }
  }

  /** Everything on disk (tests, and a clean exit). */
  async flush(): Promise<void> {
    await this.writeUnwritten();
    await Promise.all([...this.writes.values()]);
  }

  /** Live frames use the cheap estimate. Once we have the JSON, account
   * for escapes (particularly terminal output) before publishing the file. */
  private serializeForWrite(view: CachedView, entry: StoredEntry): string | null {
    const text = serialize(view);
    const bytes = Buffer.byteLength(text);
    if (bytes > this.limits.maxEntryBytes) {
      this.remove(view.convId);
      return null;
    }
    this.bytes += bytes - entry.bytes;
    entry.bytes = bytes;
    this.evict();
    return this.unwritten.has(view.convId) ? text : null;
  }

  /** On exit: write what is not on disk yet, now. */
  flushSync(): void {
    if (this.writeTimer) clearTimeout(this.writeTimer);
    this.writeTimer = null;
    for (const [convId, entry] of this.unwritten) {
      const replaced = this.onDisk.get(convId);
      try {
        const text = this.serializeForWrite(this.views.get(convId)!, entry);
        if (text === null) continue;
        mkdirSync(this.dir!, { recursive: true });
        // As in BackgroundFile, take away any outstanding rename's source
        // and write through a different temporary file.
        const staged = this.staging.get(convId);
        if (staged) rmSync(staged, { force: true });
        // An eviction already submitted to the I/O thread cannot be
        // canceled. Publish this revision under a name it won't unlink.
        if (this.removing.has(entry.file)) {
          // The eviction may never finish. Do not leave two copies whose
          // last-opened times could favor the old one on the next start.
          rmSync(this.path(entry.file), { force: true });
          entry.file = entry.file.replace(/\.json$/, ".exit.json");
        }
        const tmp = this.path(`${entry.file}.tmp-${process.pid}-exit`);
        writeFileSync(tmp, text);
        renameSync(tmp, this.path(entry.file));
        const time = new Date(entry.usedAt);
        utimesSync(this.path(entry.file), time, time);
        this.onDisk.set(convId, entry.file);
        if (replaced && replaced !== entry.file) rmSync(this.path(replaced), { force: true });
      } catch { /* the next start reads the older copy */ }
      this.unwritten.delete(convId);
    }
    // Measuring a serialized file can evict one written earlier in this
    // loop. Its queued removal may never run as the process exits.
    for (const [id, file] of this.onDisk) {
      if (this.entries?.has(id)) continue;
      try {
        rmSync(this.path(file), { force: true });
        this.onDisk.delete(id);
      } catch { /* the queued removal can still finish */ }
    }
  }

  /** One view per turn of the event loop: serializing a dozen at once would hold up a frame. */
  private async writeUnwritten(): Promise<void> {
    if (this.writeTimer) clearTimeout(this.writeTimer);
    this.writeTimer = null;
    for (const convId of [...this.unwritten.keys()]) {
      const entry = this.unwritten.get(convId);
      const view = this.views.get(convId);
      if (!entry || !view) continue;
      const text = this.serializeForWrite(view, entry);
      if (text !== null) this.queueFileWrite(convId, text, entry);
      await new Promise(resolve => setImmediate(resolve));
    }
  }

  private queueFileWrite(convId: string, json: string, entry: StoredEntry): void {
    this.queueWrite(convId, async () => {
      // A newer push can follow this snapshot in the next batch. A removal
      // or exit flush takes it out of the pending set entirely.
      if (!this.unwritten.has(convId)) return;
      await mkdir(this.dir!, { recursive: true });
      const tmp = this.path(`${entry.file}.tmp-${process.pid}`);
      this.staging.set(convId, tmp);
      try {
        await writeFile(tmp, json);
        const time = new Date(entry.usedAt);
        await utimes(tmp, time, time);
        if (!this.unwritten.has(convId)) {
          await rm(tmp, { force: true });
          return;
        }
        await rename(tmp, this.path(entry.file));
      } finally {
        this.staging.delete(convId);
      }
      if (!this.unwritten.has(convId)) {
        // Removed or flushed while the rename was completing.
        await this.removeFile(convId, entry.file);
        return;
      }
      const replaced = this.onDisk.get(convId);
      this.onDisk.set(convId, entry.file);
      if (this.unwritten.get(convId) === entry) {
        this.unwritten.delete(convId);
        this.written.set(convId, Bun.hash(json));
        this.trimMemory();
      }
      if (replaced && replaced !== entry.file) await this.removeFile(convId, replaced);
    });
  }

  private path(file: string): string {
    return join(this.dir!, file);
  }

  private queueWrite(convId: string, write: () => Promise<unknown>): void {
    const previous = this.writes.get(convId) ?? Promise.resolve();
    const next = previous.then(write).then(() => {}, () => {});
    this.writes.set(convId, next);
    void next.then(() => { if (this.writes.get(convId) === next) this.writes.delete(convId); });
  }

  private hold(view: CachedView): void {
    this.drop(view.convId);
    this.views.set(view.convId, view);
    this.viewBytes += viewSize(view);
    this.trimMemory();
  }

  private drop(convId: string): void {
    const view = this.views.get(convId);
    if (!view) return;
    this.views.delete(convId);
    this.viewBytes -= viewSize(view);
  }

  /** Keep normal LRU order through the older opens. Among the working
   * set, try older sidebar previews before a chat that was opened or
   * the most recent preview. Memory tracks reads, disk tracks opens. */
  private evictionOrder(lru: string[]): string[] {
    if (this.dir === null) return lru; // No local prefetch.
    const recent: string[] = [], olderPeeks: string[] = [];
    let opened = 0, seenPeek = false;
    while (lru.length && opened < WARM_SET) {
      const id = lru.pop()!;
      if (this.entries!.get(id)?.prefetchedOnly) {
        if (seenPeek) { olderPeeks.push(id); continue; }
        seenPeek = true;
      } else opened++;
      recent.push(id);
    }
    return lru.concat(olderPeeks.reverse(), recent.reverse());
  }

  private trimMemory(): void {
    if (this.viewBytes <= this.memoryBytes) return;
    for (const convId of this.evictionOrder([...this.views.keys()])) {
      if (this.viewBytes <= this.memoryBytes) return;
      if (this.dir === null) this.remove(convId);
      else if (!this.unwritten.has(convId)) this.drop(convId);
    }
  }

  private evict(): void {
    const entries = this.entries!;
    if (entries.size <= this.limits.maxEntries && this.bytes <= this.limits.maxBytes) return;
    const lru = [...entries].sort((a, b) => a[1].usedAt - b[1].usedAt).map(([id]) => id);
    for (const id of this.evictionOrder(lru)) {
      this.remove(id);
      if (entries.size <= this.limits.maxEntries && this.bytes <= this.limits.maxBytes) return;
    }
  }
}

function serialize(view: CachedView): string {
  return JSON.stringify({ format: FORMAT, convId: view.convId, loaded: view.loaded, backfill: view.backfill, live: view.live });
}

const viewSizes = new WeakMap<CachedView, number>();

/** About the size of its file. */
function viewSize(view: CachedView): number {
  let size = viewSizes.get(view);
  if (size === undefined) {
    const { entries, ...loaded } = view.loaded;
    size = jsonSize(loaded) + entriesSize(entries) + (view.backfill ? entriesSize(view.backfill.entries) + 400 : 0)
      + (view.live ? jsonSize({ ...view.live, blocks: [] }) + view.live.blocks.reduce((total, block) => total + keptSize(block) + 1, 0) : 0);
    viewSizes.set(view, size);
  }
  return size;
}

/** What the TUI is showing, for picking what to refresh and how to ask for it. */
export interface ViewCacheContext {
  /** The open conversation: it is kept current by its own subscription. */
  openConvId: string | null;
  /** The opening request a real open would send now, so a refreshed copy matches it. */
  request(convId: string): Pick<LoadCommand, "turns" | "viewport"> & { backfillTurns: number };
  /** The sidebar's summary flags; a conversation it does not list is not refreshed. */
  summary(convId: string): { streaming: boolean } | null;
  /** The conversations of the sidebar rows on screen, top first: any of them may be clicked next. */
  onScreen?(): string[];
  /** A copy fetched for the sidebar selection was kept: its open, if already waiting, can paint it. */
  prefetched?(convId: string): void;
}

/** Background refreshes in flight at once. */
const PEEK_CONCURRENCY = 2;
/** Most recently opened conversations kept current. */
const WARM_SET = 12;
/** Most recently opened conversations read into memory at the start, so opening one reads no file. */
const READ_AHEAD = 32;
/** Pause between two copies fetched for sidebar rows on screen: each is a load for the daemon. */
const ON_SCREEN_DELAY_MS = 500;
/** A copy fetched for a row nobody clicked yet counts as last used this long ago: chats opened since outlive it. */
const ON_SCREEN_AGE_MS = 24 * 60 * 60 * 1000;
/** Changes are refreshed this long after the last one, so a burst costs one fetch. */
const REFRESH_DELAY_MS = 1_500;
/** A peek unanswered this long (its answer was dropped) no longer holds its conversation back. */
const PEEK_TIMEOUT_MS = 30_000;
/** How long the sidebar selection rests on a conversation before its copy is fetched: passing over rows fetches nothing. */
const PREFETCH_DWELL_MS = 60;

export interface ViewCacheTiming {
  refreshDelayMs: number;
  prefetchDwellMs: number;
  onScreenDelayMs: number;
}
const REMOTE_TIMING: ViewCacheTiming = { refreshDelayMs: REFRESH_DELAY_MS, prefetchDwellMs: PREFETCH_DWELL_MS, onScreenDelayMs: ON_SCREEN_DELAY_MS };
/** The local daemon has no link to spare: a copy costs it some milliseconds of a worker, so every row on screen has one within a second or two. */
export const LOCAL_TIMING: ViewCacheTiming = { refreshDelayMs: 250, prefetchDwellMs: 20, onScreenDelayMs: 30 };

interface TrackedLoad {
  convId: string;
  folded: boolean;
  peek: boolean;
  backfillReqId: string | null;
  /** The copy its baseCopy or liveBase described: the answer is rebuilt from it. */
  copy: CachedView | null;
  /** An older watched copy this sidebar peek could not use (evicted or a different fold). */
  replacesWatch: number | undefined;
  /** The command, for asking again without a liveBase when its answer cannot be rebuilt. */
  command: LoadCommand;
}

/** A load's answer without what only that request needs; its live part kept apart. */
function viewOf(event: LoadedEvent, folded: boolean): CachedView {
  const { reqId: _reqId, initialBackfillReqId: _backfill, pendingAI, queuedMessages: _queued, entryOrder: _order,
    entryBlocks: _blocks, baseCopy: _base, copySeq: _copy, ...loaded } = event;
  return { convId: event.convId, rev: event.historyRev ?? null, folded, loaded, backfill: null, live: pendingAI ? compactLive(pendingAI) : null };
}

function compactLive(live: AIMessagePayload): AIMessagePayload {
  const { blocksBase: _base, ...rest } = live;
  return { ...rest, blocks: live.blocks.map(compactLiveBlock) };
}

/**
 * The session side of the cache for one route: which revisions are
 * current, which loads to record, the pushes that keep watched copies
 * current, and the background refreshes.
 */
export class ViewCache {
  /** Latest revision this connection has heard of, per conversation. */
  private latest = new Map<string, string>();
  /** Whether the daemon answers get_history_revisions (null: not yet known). */
  private supported: boolean | null = null;
  private revisionsReqId: string | null = null;
  /** The copies that request asked about: only they can be missing from its answer. */
  private revisionsAsked = new Set<string>();
  private loads = new Map<string, TrackedLoad>();
  /** Late replies to loads cancelled by deletion or a peek timeout. */
  private cancelled = new Set<string>();
  /** A load's answer waiting for its backfill page, by the backfill's reqId. */
  private awaitingBackfill = new Map<string, { loadReqId: string; view: CachedView; copySeq: number | undefined }>();
  private peeks = new Map<string, { reqId: string; timer: ReturnType<typeof setTimeout>; onScreen: boolean; folded: boolean }>();
  /** Copies fetched for rows on screen, by the revision then known: one too big to keep is not fetched again and again. */
  private onScreenFetched = new Map<string, string | undefined>();
  /** Copies the daemon keeps current on this connection, by the number of the stored copy. */
  private copySeqs = new Map<string, number>();
  /** Copies whose pushes could not be applied: peeked again. */
  private forced = new Set<string>();
  /** Two failing refreshes would otherwise monopolize both background slots. */
  private failedRefreshes = new Set<string>();
  /** Conversations just left: their copy is from when they were opened until the daemon's next push confirms it. */
  private awaitingPush = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** The conversation the sidebar selection rests on, while its copy is still to fetch. */
  private prefetchWanted: string | null = null;
  private prefetchFolded?: boolean;
  private prefetchTimer: ReturnType<typeof setTimeout> | null = null;
  /** The conversation whose prefetch is in flight (one at a time). */
  private prefetching: string | null = null;
  private nextReqId = 0;
  private context: (() => ViewCacheContext) | null = null;
  private send: ((command: Command) => void) | null = null;
  private releaseHistory?: (reqId: string) => void;
  private readonly timing: ViewCacheTiming;

  constructor(
    readonly store: ViewCacheStore,
    timing: Partial<ViewCacheTiming> = {},
  ) {
    this.timing = { ...REMOTE_TIMING, ...timing };
  }

  setContext(context: (() => ViewCacheContext) | null): void {
    this.context = context;
  }

  /**
   * A new connection: revisions from the last one may be stale. Asks for the
   * cached ones', with none too: the answer says copies can be fetched ahead.
   */
  connected(send: (command: Command) => void, releaseHistory?: (reqId: string) => void): void {
    this.reset();
    this.send = send;
    this.releaseHistory = releaseHistory;
    if (this.store.dir !== null) void this.store.warm(READ_AHEAD);
    const ids = this.store.ids();
    this.revisionsReqId = `view_revs_${++this.nextReqId}_${Date.now()}`;
    this.revisionsAsked = new Set(ids.slice(0, 512));
    send({ type: "get_history_revisions", reqId: this.revisionsReqId, convIds: [...this.revisionsAsked] });
  }

  /** The connection ended: its answers will never come. */
  disconnected(): void {
    this.reset();
    this.loads.clear();
    this.cancelled.clear();
    this.awaitingBackfill.clear();
  }

  /** Forget what the last connection said. Loads sent ahead of this one (an SSH probe's) stay tracked. */
  private reset(): void {
    this.latest.clear();
    this.supported = null;
    this.revisionsReqId = null;
    this.revisionsAsked.clear();
    this.copySeqs.clear();
    this.forced.clear();
    this.failedRefreshes.clear();
    this.awaitingPush.clear();
    for (const peek of this.peeks.values()) {
      clearTimeout(peek.timer);
      this.loads.delete(peek.reqId);
    }
    this.peeks.clear();
    this.onScreenFetched.clear();
    this.prefetching = null;
    this.send = null;
    this.releaseHistory = undefined;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /**
   * The sidebar selection rests on `convId` (the pointer over it, or the
   * keyboard on it). A conversation with no copy to paint is fetched now, so
   * clicking it paints at once instead of a round trip later: a copy-less
   * open shows an empty chat until its answer. One at a time; the newest
   * selection waits for the one in flight.
   */
  selected(convId: string | null, folded?: boolean): void {
    // Ctrl-I can invalidate the selected copy without moving the pointer.
    if (convId === this.prefetchWanted && (!convId || folded === this.prefetchFolded)) return;
    this.prefetchWanted = convId;
    this.prefetchFolded = folded;
    if (this.prefetchTimer) clearTimeout(this.prefetchTimer);
    this.prefetchTimer = null;
    this.schedule();
    if (!convId) return;
    this.prefetchTimer = setTimeout(() => {
      this.prefetchTimer = null;
      this.prefetch();
    }, this.timing.prefetchDwellMs);
    this.prefetchTimer.unref?.();
  }

  private prefetch(): void {
    // Another request may have finished while the pointer is still moving.
    if (this.prefetchTimer) return;
    const convId = this.prefetchWanted;
    const send = this.send;
    const context = this.context?.();
    if (!convId || !send || !context || this.supported !== true || this.prefetching !== null) return;
    if (convId === context.openConvId || this.peeks.has(convId) || !context.summary(convId)) return;
    const request = context.request(convId);
    if (this.view(convId, request.viewport?.folded === true)) return;
    this.prefetching = convId;
    this.fetchUnwatched(convId, request, send);
  }

  /** Not watched: the daemon keeps 16 copies current per connection, and the opened ones need those slots. */
  private fetchUnwatched(convId: string, request: ReturnType<ViewCacheContext["request"]>, send: (command: Command) => void, onScreen = false): void {
    const { watch: _watch, ...command } = this.peekCommand(convId, request);
    this.sendPeek(command, send, onScreen);
  }

  private sendPeek(command: LoadCommand, send: (command: Command) => void, onScreen = false): void {
    const { convId, initialBackfill } = command;
    const reqId = command.reqId!;
    // An idle sidebar may never schedule another refresh. Release the
    // slot even if the daemon sent just the first of the two pages.
    const timer = setTimeout(() => {
      if (command.watch) this.failedRefreshes.add(convId);
      this.cancelLoad(reqId, initialBackfill?.reqId);
      this.peekDone(convId, false);
    }, PEEK_TIMEOUT_MS);
    timer.unref?.();
    this.peeks.set(convId, { reqId, timer, onScreen, folded: command.viewport?.folded === true });
    send(command);
  }

  private peekCommand(convId: string, request: ReturnType<ViewCacheContext["request"]>): LoadCommand {
    return this.prepare({
      type: "load_conversation",
      reqId: `view_peek_${++this.nextReqId}_${Date.now()}`,
      convId,
      peek: true,
      watch: true,
      ...(request.turns !== undefined ? { turns: request.turns } : {}),
      ...(request.viewport ? { viewport: request.viewport } : {}),
      ...(request.backfillTurns > 0 ? { initialBackfill: { reqId: `view_peek_${++this.nextReqId}_${Date.now()}`, turns: request.backfillTurns } } : {}),
    });
  }

  /** The cached view of `convId` for a page folded like `folded`, if any. */
  view(convId: string, folded: boolean): CachedView | null {
    const view = this.store.get(convId, folded);
    // Another TUI's copy (they share the directory): the daemon's numbered record is of this one's, not it.
    if (view && !this.store.own(convId)) this.copySeqs.delete(convId);
    return view;
  }

  /**
   * Whether `view` is what the daemon would send now (as far as this
   * connection knows). A running turn's copy is current while the daemon
   * keeps it so (within one push, a fraction of a second).
   */
  isCurrent(view: CachedView): boolean {
    if (!view.rev || this.latest.get(view.convId) !== view.rev) return false;
    const summary = this.context?.().summary(view.convId);
    if (!summary) return false;
    return summary.streaming
      ? view.live !== null && this.copySeqs.has(view.convId) && !this.awaitingPush.has(view.convId)
      : view.live === null;
  }

  /** The TUI left `convId`: while it was open its events followed it, not its copy. */
  left(convId: string): void {
    if (this.copySeqs.has(convId)) this.awaitingPush.add(convId);
    this.schedule();
  }

  opened(convId: string): void {
    this.store.touch(convId);
  }

  /** Something changed what the working set should hold (left a conversation, a turn ended). */
  poke(): void {
    this.schedule();
  }

  /**
   * Ask for a load the way the cache wants it: kept current (`watch`), and
   * against the copy held: by its number when the daemon keeps it current
   * (its record needs no description), else the live part by content.
   */
  prepare(command: LoadCommand): LoadCommand {
    const view = this.view(command.convId, command.viewport?.folded === true);
    const copySeq = view ? this.copySeqs.get(command.convId) : undefined;
    const { baseCopy: _base, liveBase: _live, ...plain } = command;
    // The SSH transport prepares peeks again. Preserve the choice made by
    // fetchUnwatched so sidebar browsing cannot evict watched opens.
    if (!plain.peek) plain.watch = true;
    if (copySeq !== undefined) return { ...plain, baseCopy: copySeq };
    return {
      ...plain,
      ...(view?.live?.blocks.length ? { liveBase: describeLiveBlocks(view.live.blocks) } : {}),
    };
  }

  /** Record what a load asked for, to keep its answer. */
  sent(command: Command): void {
    if (command.type !== "load_conversation" || !command.reqId) return;
    // Answers that never come (a dropped connection's) must not pile up.
    while (this.loads.size >= 64) this.loads.delete(this.loads.keys().next().value!);
    const copy = command.liveBase || command.baseCopy !== undefined ? this.view(command.convId, command.viewport?.folded === true) : null;
    this.loads.set(command.reqId, {
      convId: command.convId,
      folded: command.viewport?.folded === true,
      peek: command.peek === true,
      backfillReqId: command.initialBackfill?.reqId ?? null,
      copy,
      replacesWatch: command.peek && !command.watch && command.baseCopy === undefined ? this.copySeqs.get(command.convId) : undefined,
      command,
    });
  }

  /**
   * Rebuild a load's pages sent against the copy it named (baseCopy), before
   * anything else reads them. Null when one cannot be: it is asked for again,
   * plainly (the load whole, or its backfill from its cursor), and this answer
   * goes no further.
   */
  decodeCopyAnswer(event: Event, retry?: (command: Command) => void): Event | null {
    if ((event.type !== "conversation_loaded" && event.type !== "conversation_history_loaded") || event.baseCopy === undefined || !event.reqId) return event;
    if (this.cancelled.delete(event.reqId)) return null;
    const loaded = event.type === "conversation_loaded";
    const load = loaded ? this.loads.get(event.reqId) : [...this.loads.values()].find(candidate => candidate.backfillReqId === event.reqId);
    // Its load named no copy: this answers the one before it, dropped and asked for again; the new one's pages follow.
    if (load && load.command.baseCopy === undefined) return null;
    const page = loaded ? load?.copy?.loaded : load?.copy?.backfill;
    try {
      if (!load || !page || load.convId !== event.convId) throw new Error("No copy to rebuild from");
      const { baseCopy: _base, ...decoded } = decodePagePush(event, page.entries);
      return decoded as Event;
    } catch {
      if (load) {
        // Its pending answers are dropped with it; the plain load brings both pages again.
        this.loads.delete([...this.loads].find(([, candidate]) => candidate === load)![0]);
        if (load.backfillReqId) this.awaitingBackfill.delete(load.backfillReqId);
        this.copySeqs.delete(load.convId);
        const { baseCopy: _base, ...command } = load.command;
        if (loaded) {
          if (retry) retry(command);
        } else if (load.peek) {
          // A peek's copy is refreshed again, by a peek that names no copy.
          this.forced.add(load.convId);
          this.peekDone(load.convId);
        } else if (retry && command.initialBackfill && event.type === "conversation_history_loaded") {
          // Its opening page is shown: the backfill is asked for as an ordinary page from its cursor.
          retry({
            type: "load_conversation_history", reqId: event.reqId, convId: event.convId, beforeEntryIndex: event.historyEndIndex,
            ...(event.historyEndBlockIndex ? { beforeBlockIndex: event.historyEndBlockIndex } : {}),
            turns: command.initialBackfill.turns, requestSource: "initial-backfill",
            ...(command.viewport?.folded ? { folded: true } : {}),
          });
        }
      } else {
        log("warn", `tui: dropped ${event.type} ${event.reqId}: built against a copy no tracked load named`);
      }
      return null;
    }
  }

  /**
   * Observe a canonical (already rebuilt) event. True when it was this
   * cache's own (a peek's pages, a push, a revisions answer) and goes no
   * further. A load's live part sent against a liveBase is rebuilt in place;
   * one that cannot be is asked for again with `retry`.
   */
  receive(event: Event, retry?: (command: Command) => void): boolean {
    if ((event.type === "conversation_loaded" || event.type === "conversation_history_loaded" || event.type === "error")
        && event.reqId && this.cancelled.delete(event.reqId)) return true;
    switch (event.type) {
      case "history_revisions": {
        const initial = event.reqId && event.reqId === this.revisionsReqId;
        if (initial) {
          this.revisionsReqId = null;
          // The answer leaves out conversations deleted while this TUI was away;
          // a copy kept since it was asked (the open the TUI started with) was not asked about.
          for (const convId of this.revisionsAsked) if (!(convId in event.revs)) this.store.remove(convId);
          this.revisionsAsked.clear();
        }
        this.supported = true;
        for (const [convId, rev] of Object.entries(event.revs)) {
          if (this.latest.get(convId) !== rev) this.failedRefreshes.delete(convId);
          this.latest.set(convId, rev);
        }
        // The selection can settle before the SSH handshake, or survive
        // reconnect after its peek was dropped. No selection change follows.
        if (initial) this.prefetch();
        this.schedule();
        return true;
      }
      case "history_push":
        this.applyPush(event);
        return true;
      case "error": {
        if (event.reqId && event.reqId === this.revisionsReqId) {
          // An older daemon: no revisions, so no copy is ever known current and nothing is peeked.
          this.revisionsReqId = null;
          this.supported = false;
          return true;
        }
        const load = event.reqId ? this.loads.get(event.reqId) : undefined;
        if (load) {
          this.loads.delete(event.reqId!);
          if (/not found/i.test(event.message) && !this.supersededPeek(load)) this.store.remove(load.convId);
          if (load.peek) {
            if (load.command.watch) this.failedRefreshes.add(load.convId);
            this.peekDone(load.convId);
            return true;
          }
          return false;
        }
        const pending = event.reqId ? this.awaitingBackfill.get(event.reqId) : undefined;
        if (pending) {
          // Its backfill failed: keep the opening page alone.
          this.awaitingBackfill.delete(event.reqId!);
          const owner = this.loads.get(pending.loadReqId);
          this.loads.delete(pending.loadReqId);
          this.keep(pending.view, owner, pending.copySeq);
          if (owner?.peek) this.peekDone(pending.view.convId);
          return owner?.peek === true;
        }
        return false;
      }
      case "conversation_loaded": {
        const load = event.reqId ? this.loads.get(event.reqId) : undefined;
        if (!load || load.convId !== event.convId) return false;
        if (event.pendingAI?.blocksBase) {
          try {
            if (!load.copy?.live) throw new Error("No live base");
            const { blocksBase, ...pending } = event.pendingAI;
            event.pendingAI = { ...pending, blocks: decodeKeptBlocks(load.copy.live.blocks, blocksBase, pending.blocks) };
          } catch {
            // Never shown half-built: asked for again, whole, without the copy's live part that failed it.
            this.loads.delete(event.reqId!);
            const view = this.store.get(load.convId);
            if (view) this.store.put({ ...view, live: null }, 0);
            this.copySeqs.delete(load.convId);
            const { liveBase: _base, baseCopy: _copy, ...command } = load.command;
            if (retry) retry(command);
            else if (load.peek) this.peekDone(load.convId);
            return true;
          }
        }
        if (event.historyRev && !this.supersededPeek(load)) {
          this.supported = true;
          this.latest.set(event.convId, event.historyRev);
        }
        const view = viewOf(event, load.folded);
        if (event.initialBackfillReqId && event.initialBackfillReqId === load.backfillReqId) {
          // Kept once its backfill is here too: the pair is one view.
          this.awaitingBackfill.set(event.initialBackfillReqId, { loadReqId: event.reqId!, view, copySeq: event.copySeq });
        } else {
          this.loads.delete(event.reqId!);
          this.keep(view, load, event.copySeq);
          if (load.peek) this.peekDone(event.convId);
        }
        return load.peek;
      }
      case "conversation_history_loaded": {
        const pending = event.reqId ? this.awaitingBackfill.get(event.reqId) : undefined;
        if (!pending || pending.view.convId !== event.convId) return false;
        this.awaitingBackfill.delete(event.reqId!);
        const load = this.loads.get(pending.loadReqId);
        this.loads.delete(pending.loadReqId);
        const { reqId: _reqId, entryOrder: _order, ...backfill } = event;
        // A page built after a change is not the same snapshot as its opening page.
        if ((event.historyRev ?? null) === pending.view.rev) this.keep({ ...pending.view, backfill }, load, pending.copySeq);
        else this.keep(pending.view, load, undefined);
        if (load?.peek) {
          this.peekDone(event.convId);
          return true;
        }
        return false;
      }
      case "conversation_deleted":
        this.forget(event.convId);
        return false;
      default:
        return false;
    }
  }

  private cancelLoad(id: string, backfillId?: string | null): void {
    this.loads.delete(id);
    this.cancelled.add(id);
    this.releaseHistory?.(id);
    if (backfillId) {
      this.awaitingBackfill.delete(backfillId);
      this.cancelled.add(backfillId);
      this.releaseHistory?.(backfillId);
    }
    // Like loads, bound even when answers never arrive (two ids per load).
    while (this.cancelled.size > 128) this.cancelled.delete(this.cancelled.keys().next().value!);
  }

  private forget(convId: string): void {
    this.store.remove(convId);
    this.latest.delete(convId);
    this.copySeqs.delete(convId);
    this.revisionsAsked.delete(convId);
    this.awaitingPush.delete(convId);
    this.forced.delete(convId);
    this.failedRefreshes.delete(convId);
    this.onScreenFetched.delete(convId);
    // An initial backfill can still be reading when another client deletes the
    // chat. Neither its page nor its error may put the opening page back.
    for (const [id, load] of this.loads) {
      if (load.convId !== convId) continue;
      this.cancelLoad(id, load.backfillReqId);
    }
    for (const [id, pending] of this.awaitingBackfill) {
      if (pending.view.convId !== convId) continue;
      this.cancelLoad(pending.loadReqId, id);
    }
    if (this.prefetchWanted === convId) this.selected(null);
    if (this.peeks.has(convId)) this.peekDone(convId);
  }

  /** Apply a push to the copy it was built against; any other copy is refreshed instead. */
  private applyPush(push: Extract<Event, { type: "history_push" }>): void {
    const { convId } = push;
    if (push.unwatched) {
      this.copySeqs.delete(convId);
      return;
    }
    const view = this.store.get(convId);
    try {
      if (!view || !this.store.own(convId) || push.base === undefined || push.copySeq === undefined || this.copySeqs.get(convId) !== push.base) throw new Error("Not this copy");
      const loaded = push.loaded ? decodePagePush(push.loaded, view.loaded.entries) : null;
      let backfill = view.backfill;
      if (push.backfill === null) backfill = null;
      else if (push.backfill) backfill = push.backfill.entryOrder ? decodePagePush(push.backfill, view.backfill?.entries ?? []) : push.backfill;
      let live = view.live;
      if (push.live === null) live = null;
      else if (push.live) {
        const { blocksBase, ...payload } = push.live;
        live = blocksBase
          ? { ...payload, blocks: decodeKeptBlocks(view.live?.blocks ?? [], blocksBase, payload.blocks) }
          : payload;
      }
      const next: CachedView = {
        ...view,
        rev: push.rev ?? view.rev,
        loaded: loaded ? { ...viewOf(loaded, view.folded).loaded } : view.loaded,
        backfill,
        live,
      };
      if (!this.store.put(next, 0)) throw new Error("Not kept");
      this.copySeqs.set(convId, push.copySeq);
      this.awaitingPush.delete(convId);
      if (push.rev) this.latest.set(convId, push.rev);
    } catch {
      this.copySeqs.delete(convId);
      this.forced.add(convId);
      this.schedule();
    }
  }

  /** A click that beats its prefetch takes precedence, including its revision.
   * An old watch without a usable copy when we asked can be replaced. */
  private supersededPeek(load: TrackedLoad | undefined): boolean {
    if (!load?.peek || load.command.watch) return false;
    const watched = this.copySeqs.get(load.convId);
    return watched !== undefined && watched !== load.replacesWatch;
  }

  private keep(view: CachedView, load: TrackedLoad | undefined, copySeq: number | undefined): void {
    if (this.supersededPeek(load)) return;
    this.failedRefreshes.delete(view.convId);
    const onScreen = load?.peek === true && this.peeks.get(view.convId)?.onScreen === true;
    // A refresh is not a use: it must not keep a conversation nobody opens.
    // A prefetch is about to be one: kept as used, or a full cache would drop it at once.
    const usedAt = !load?.peek || this.prefetching === view.convId ? Date.now() : onScreen ? Date.now() - ON_SCREEN_AGE_MS : 0;
    const kept = this.store.put(view, usedAt, load?.peek === true && !load.command.watch);
    if (kept && copySeq !== undefined) this.copySeqs.set(view.convId, copySeq);
    else this.copySeqs.delete(view.convId);
    if (kept) this.forced.delete(view.convId);
    else if (onScreen || this.prefetching === view.convId) this.onScreenFetched.set(view.convId, view.rev ?? undefined);
  }

  private peekDone(convId: string, notify = true): void {
    const peek = this.peeks.get(convId);
    const onScreen = peek?.onScreen === true;
    if (peek) clearTimeout(peek.timer);
    this.peeks.delete(convId);
    const selectedPeek = this.prefetching === convId;
    if (notify && (onScreen || selectedPeek) && this.store.has(convId)) this.context?.().prefetched?.(convId);
    if (selectedPeek) this.prefetching = null;
    // Drain a different row or fold waiting behind this peek. Retrying the
    // same selection would loop on errors and oversized answers.
    const foldChanged = this.prefetchFolded !== undefined && this.prefetchFolded !== peek?.folded;
    if (this.prefetchWanted === convId ? foldChanged : selectedPeek) this.prefetch();
    this.schedule(onScreen ? Math.min(this.timing.onScreenDelayMs, this.timing.refreshDelayMs) : undefined);
  }

  private schedule(delayMs = this.timing.refreshDelayMs): void {
    if (this.timer || !this.send || this.supported !== true) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.refresh();
    }, delayMs);
    this.timer.unref?.();
  }

  /** Whether a copy needs a peek: stale and not kept current by pushes, or about to need them. */
  private wantsPeek(convId: string, summary: { streaming: boolean }): boolean {
    if (this.forced.has(convId)) return true;
    const latest = this.latest.get(convId);
    const watched = this.copySeqs.has(convId);
    // A running turn the daemon does not keep current yet: a peek starts that.
    if (summary.streaming && !watched) return true;
    return latest !== undefined && latest !== this.store.rev(convId);
  }

  /** Peek the stale views of the working set, a few at a time; with none left, fetch a row on screen. */
  private refresh(): void {
    const send = this.send;
    const context = this.context?.();
    if (!send || !context || this.supported !== true) return;
    // A sidebar prefetch is kept for a quick first paint. Including it in
    // the working set would immediately reload running chats with watch.
    for (const convId of this.store.ids({ openedOnly: true }).slice(0, WARM_SET)) {
      if (this.peeks.size >= PEEK_CONCURRENCY) break;
      if (this.peeks.has(convId) || convId === context.openConvId || this.failedRefreshes.has(convId)) continue;
      const summary = context.summary(convId);
      if (!summary || !this.wantsPeek(convId, summary)) continue;
      this.sendPeek(this.peekCommand(convId, context.request(convId)), send);
    }
    if (this.peeks.size === 0) this.fetchOnScreen(context, send);
  }

  /** One sidebar row on screen whose copy is missing or stale, so whichever is clicked next paints at once. */
  private fetchOnScreen(context: ViewCacheContext, send: (command: Command) => void): void {
    for (const convId of context.onScreen?.() ?? []) {
      const summary = convId === context.openConvId ? null : context.summary(convId);
      if (!summary || this.failedRefreshes.has(convId)) continue;
      const latest = this.latest.get(convId);
      if (this.onScreenFetched.has(convId) && this.onScreenFetched.get(convId) === latest) continue;
      // A running turn's copy is out of date again at once: having one is enough, until the turn ends.
      if (this.store.has(convId) && (summary.streaming || latest === undefined || latest === this.store.rev(convId))) continue;
      this.onScreenFetched.set(convId, latest);
      return this.fetchUnwatched(convId, context.request(convId), send, true);
    }
  }
}
