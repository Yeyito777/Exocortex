/**
 * Transport-only copy of a remote daemon's sidebar for `sidebar-digest-sync`.
 *
 * Over /ssh the full conversation list (MBs of JSON for thousands of
 * conversations) used to be resent on every reconnect. This cache keeps the
 * last list as serialized rows, follows sidebar events to stay close to the
 * daemon's copy, and sends a digest of it with the reconnect probe. The daemon
 * answers with only the rows of buckets whose hash differs; the cache rebuilds
 * the full list before any UI handler sees it. Buckets are reused only when
 * their exact content hash matches, so drift in this copy costs bytes, never
 * correctness. Rows are kept per SSH alias across route switches (a digest
 * is only offered to the alias they came from) so returning to a host is
 * incremental too. They are also saved (after a whole list came, when the
 * connection ends and on exit), so a fresh start gets only the changes as well.
 * Saved rows are never shown before the daemon's answer confirms them.
 */

import { readFileSync } from "node:fs";
import { computeSidebarDigest, sidebarBucket, type SidebarDigest } from "@exocortex/shared/sidebar-digest";
import { BackgroundFile } from "./backgroundfile";
import type { Event } from "./protocol";

interface Snapshot {
  alias: string;
  rows: Map<string, string>;
  foldersJson: string;
  digest: SidebarDigest;
  /** Rows parsed while the answer is on its way (prepare), for the list rebuilt from them. */
  parsed: Map<string, Row>;
}

type Row = Extract<Event, { type: "conversations_list" }>["conversations"][number];

const FORMAT = 1;
/** Rows parsed per turn of the event loop: about a millisecond's worth. */
const PARSE_ROWS = 100;
/** A whole list is saved this long after it came: startup has better things to do. */
const SAVE_DELAY_MS = 5_000;

function splitLine(text: string): [string, string] {
  const end = text.indexOf("\n");
  return [text.slice(0, end), text.slice(end + 1)];
}

export class SidebarCache {
  private rows = new Map<string, string>();
  private foldersJson: string | null = null;
  /** Shared by the disconnect save and the following probe until a row changes. */
  private digest: SidebarDigest | null = null;
  /** SSH alias the rows came from; a digest is never sent to another endpoint. */
  private alias: string | null = null;
  /** The exact base a sent digest describes, until its answer arrives. */
  private pinned: Snapshot | null = null;
  /** Changed since it was last saved. */
  private unsaved = false;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private files = new Map<string, BackgroundFile>();

  /** Where each host's rows are saved; without it they are kept in memory alone. */
  constructor(private readonly path: ((alias: string) => string) | null = null) {}

  clear(): void {
    this.rows = new Map();
    this.foldersJson = null;
    this.digest = null;
    this.alias = null;
    this.pinned = null;
    this.unsaved = false;
  }

  /** Whether this process has had `alias`'s whole list: its sidebar already shows it. */
  holds(alias: string): boolean {
    return this.alias === alias && this.foldersJson !== null && this.rows.size > 0;
  }

  /** Digest to send ahead of a probe to `alias`, or null when nothing can be reused. */
  beginSync(alias: string): SidebarDigest | null {
    this.pinned = null;
    if (!this.holds(alias)) return this.beginSavedSync(alias);
    const digest = this.currentDigest();
    this.prepare({ alias, rows: new Map(this.rows), foldersJson: this.foldersJson!, digest, parsed: new Map() });
    return digest;
  }

  private currentDigest(): SidebarDigest {
    return this.digest ??= computeSidebarDigest(this.rows, this.foldersJson!);
  }

  /**
   * Pin `base` for the answer to its digest, and parse its rows in the time
   * the answer takes: thousands at once would freeze the first keystrokes.
   */
  private prepare(base: Snapshot): void {
    this.pinned = base;
    const rows = base.rows.entries();
    const next = () => {
      if (this.pinned !== base) return;
      for (let i = 0; i < PARSE_ROWS; i++) {
        const row = rows.next();
        if (row.done) return;
        base.parsed.set(row.value[0], JSON.parse(row.value[1]) as Row);
      }
      setImmediate(next);
    };
    setImmediate(next);
  }

  private beginSavedSync(alias: string): SidebarDigest | null {
    if (!this.path) return null;
    try {
      // A fast route switch can return to this host while its last save is
      // still on the I/O thread. The file on disk is then missing or older.
      const pending = this.files.get(alias)?.unsaved;
      const text = pending === undefined ? readFileSync(this.path(alias), "utf8") : pending;
      if (!text) return null;
      const [head, body] = splitLine(text);
      const { format, hash, digest } = JSON.parse(head) as { format: number; hash: string; digest: SidebarDigest };
      // The digest stands for these exact rows: a damaged file must not pass for the daemon's list.
      if (format !== FORMAT || hash !== String(Bun.hash(body))) return null;
      const [foldersJson, lines] = splitLine(body);
      // Build the map directly, without retaining a second list of all the
      // row strings and pairs on the synchronous path to the SSH probe.
      const rows = new Map<string, string>();
      for (let start = 0; start < lines.length;) {
        const tab = lines.indexOf("\t", start);
        if (tab < 0) return null;
        const end = lines.indexOf("\n", tab + 1);
        rows.set(lines.slice(start, tab), lines.slice(tab + 1, end < 0 ? lines.length : end));
        if (end < 0) break;
        start = end + 1;
      }
      this.prepare({ alias, foldersJson, digest, parsed: new Map(), rows });
      return digest;
    } catch { return null; } // none yet
  }

  /** Save the rows for the next start. Off the main thread but for ~30 ms of hashing. */
  save(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (!this.path || !this.unsaved || this.alias === null || !this.holds(this.alias)) return;
    this.unsaved = false;
    const lines = new Array<string>(this.rows.size + 1);
    lines[0] = this.foldersJson!;
    let index = 1;
    for (const [id, json] of this.rows) lines[index++] = `${id}\t${json}`;
    const body = lines.join("\n");
    const head = JSON.stringify({ format: FORMAT, hash: String(Bun.hash(body)), digest: this.currentDigest() });
    let file = this.files.get(this.alias);
    if (!file) this.files.set(this.alias, file = new BackgroundFile(this.path(this.alias)));
    file.save(`${head}\n${body}`);
  }

  /** On exit. */
  flushSync(): void {
    this.save();
    for (const file of this.files.values()) file.flushSync();
  }

  /**
   * Observe an event from the remote route `alias`. Returns the event to
   * deliver (a digest answer rebuilt into a full list), or null when a digest
   * answer cannot be rebuilt and the caller must request a full list.
   */
  receive(event: Event, alias: string): Event | null {
    if (this.alias !== alias) {
      const pinned = this.pinned?.alias === alias ? this.pinned : null;
      this.save();
      this.clear();
      this.alias = alias;
      this.pinned = pinned;
    }
    switch (event.type) {
      case "conversations_list": {
        const base = this.pinned;
        this.pinned = null;
        if (!event.sidebarBuckets) {
          this.replace(event.conversations, event.folders ?? []);
          if (this.path && !this.saveTimer) {
            this.saveTimer = setTimeout(() => this.save(), SAVE_DELAY_MS);
            this.saveTimer.unref?.();
          }
          break;
        }
        if (!base) return null;
        const { sidebarBuckets: buckets, ...rest } = event;
        if (!buckets.length && !event.conversations.length && !event.folders) {
          // Nothing changed. Keep the confirmed base, including its hash.
          this.rows = base.rows;
          this.foldersJson = base.foldersJson;
          this.digest = base.digest;
          const conversations = base.parsed.size === base.rows.size
            ? [...base.parsed.values()]
            : Array.from(base.rows, ([id, json]) => base.parsed.get(id) ?? JSON.parse(json) as Row);
          return { ...rest, conversations, folders: JSON.parse(base.foldersJson) };
        }
        const changed = new Set(event.sidebarBuckets);
        const rows = new Map<string, string>();
        const conversations: Row[] = [];
        for (const [id, json] of base.rows) {
          if (changed.size > 0 && changed.has(sidebarBucket(id))) continue;
          rows.set(id, json);
          conversations.push(base.parsed.get(id) ?? JSON.parse(json) as Row);
        }
        for (const conversation of event.conversations) {
          rows.set(conversation.id, JSON.stringify(conversation));
          conversations.push(conversation);
        }
        this.rows = rows;
        this.foldersJson = event.folders ? JSON.stringify(event.folders) : base.foldersJson;
        this.unsaved = true;
        this.digest = null;
        return {
          ...rest,
          conversations,
          folders: JSON.parse(this.foldersJson),
        };
      }
      case "conversation_moved":
        this.replace(event.conversations, event.folders ?? this.parsedFolders());
        break;
      case "conversation_updated":
      case "conversation_restored":
      case "conversation_unwound":
        this.rows.set(event.summary.id, JSON.stringify(event.summary));
        break;
      case "conversation_deleted":
        this.rows.delete(event.convId);
        break;
      case "conversation_marked":
        this.patchRow(event.convId, { marked: event.marked });
        break;
      case "conversation_pinned":
        this.patchRow(event.convId, { pinned: event.pinned });
        break;
      case "sidebar_items_reordered": {
        const folderOrders = new Map<string, number>();
        for (const update of event.updates) {
          if (update.item.type === "conversation") this.patchRow(update.item.id, { sortOrder: update.sortOrder });
          else folderOrders.set(update.item.id, update.sortOrder);
        }
        if (folderOrders.size > 0) this.patchFolders(folders => folders.map(folder =>
          folderOrders.has(folder.id) ? { ...folder, sortOrder: folderOrders.get(folder.id) } : folder));
        break;
      }
      case "sidebar_state_patched": {
        for (const conversation of event.conversations ?? []) this.rows.set(conversation.id, JSON.stringify(conversation));
        for (const id of event.removedConversationIds ?? []) this.rows.delete(id);
        if (event.folders?.length || event.removedFolderIds?.length) {
          const removed = new Set(event.removedFolderIds ?? []);
          const upserts = new Map((event.folders ?? []).map(folder => [folder.id, folder]));
          this.patchFolders(folders => {
            // Folder order contributes to the digest. Replace in place,
            // then append new IDs without searching the list per update.
            const next = [];
            for (const folder of folders) {
              if (!removed.has(folder.id)) next.push(upserts.get(folder.id) ?? folder);
              upserts.delete(folder.id);
            }
            for (const folder of upserts.values()) next.push(folder);
            return next;
          });
        }
        break;
      }
      default:
        return event;
    }
    this.unsaved = true;
    this.digest = null;
    return event;
  }

  private replace(conversations: Array<{ id: string }>, folders: unknown[]): void {
    this.rows = new Map(conversations.map(conversation => [conversation.id, JSON.stringify(conversation)]));
    this.foldersJson = JSON.stringify(folders);
  }

  private patchRow(id: string, patch: Record<string, unknown>): void {
    const json = this.rows.get(id);
    if (json !== undefined) this.rows.set(id, JSON.stringify({ ...JSON.parse(json), ...patch }));
  }

  private parsedFolders(): Array<{ id: string; [key: string]: unknown }> {
    return this.foldersJson === null ? [] : JSON.parse(this.foldersJson);
  }

  private patchFolders(update: (folders: Array<{ id: string; [key: string]: unknown }>) => unknown[]): void {
    if (this.foldersJson !== null) this.foldersJson = JSON.stringify(update(this.parsedFolders()));
  }
}
