/**
 * The unsent prompt, kept on disk so a TUI restart or crash never loses it.
 *
 * The TUI has one prompt buffer that follows the user across conversations;
 * this keeps that buffer (text, multi-line included, and cursor) in
 * config/runtime/prompt-drafts/<pid>.json, one file per running TUI so TUIs on
 * one machine never overwrite each other's. A change starts to be written at
 * most PROMPT_DRAFT_WRITE_DELAY_MS after it, and on exit; an emptied prompt
 * (sent or cleared) starts removing the file at once. Off the main thread
 * (backgroundfile.ts) and without an fsync: a TUI crash loses at most the last
 * moment's typing, a power cut the last few seconds'. The fsync froze typing
 * for as long as the disk was busy (2.3 s seen Dec 23 2026).
 *
 * On start a TUI restores its own draft after an exec. Otherwise it claims
 * the newest draft whose TUI is gone, renaming it to its own file.
 * Pasted images waiting in the prompt are not kept.
 */

import { readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { BackgroundFile } from "./backgroundfile";

export const PROMPT_DRAFT_WRITE_DELAY_MS = 300;
const FORMAT = 1;
/** A prompt bigger than this is not kept (it would be a paste of a file, not typing). */
export const MAX_DRAFT_BYTES = 4 * 1024 * 1024;
/** Orphaned drafts kept at most; the oldest go first. */
const MAX_DRAFT_FILES = 16;
/** Orphaned drafts older than this are dropped. */
const MAX_DRAFT_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export interface PromptDraft {
  text: string;
  cursor: number;
}

export interface PromptDraftStoreOptions {
  pid?: number;
  /** Whether a TUI with this pid is still running. */
  isAlive?: (pid: number) => boolean;
  writeDelayMs?: number;
  now?: () => number;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists, owned by someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function parseDraft(raw: string): PromptDraft | null | undefined {
  try {
    const data = JSON.parse(raw) as { format?: unknown; text?: unknown; cursor?: unknown };
    if (typeof data.format === "number" && data.format > FORMAT) return undefined;
    if (data.format !== FORMAT || typeof data.text !== "string" || data.text.length === 0) return null;
    const cursor = typeof data.cursor === "number" && Number.isInteger(data.cursor)
      ? Math.max(0, Math.min(data.cursor, data.text.length))
      : data.text.length;
    return { text: data.text, cursor };
  } catch {
    return null;
  }
}

/** One privately owned file per running TUI. A separate directory per kind
 * of draft lets a prompt and a previous daemon’s messages survive together. */
export class DraftFile {
  private readonly pid: number;
  private readonly isAlive: (pid: number) => boolean;
  readonly now: () => number;
  file: BackgroundFile;
  /** A different daemon may still have an unclaimed draft on this machine. */
  otherOrphans = false;
  constructor(private readonly dir: string, options: PromptDraftStoreOptions = {}) {
    this.pid = options.pid ?? process.pid;
    this.isAlive = options.isAlive ?? processAlive;
    this.now = options.now ?? Date.now;
    this.file = new BackgroundFile(join(dir, `${this.pid}.json`));
  }

  // Leave an unreadable or newer-format file in place, even after an exec
  // with the same PID. The alternate slot still belongs to this process.
  private leaveInPlace(path: string): void {
    if (path === this.file.path) {
      this.file = new BackgroundFile(join(this.dir, `${this.pid}.${crypto.randomUUID()}.json`));
    }
  }

  /**
   * Take this process's draft after an exec, otherwise the newest matching orphan.
   * It becomes this TUI's draft file, so a crash before the next edit
   * still keeps it.
   */
  claim<T>(parse: (raw: string) => T | null | undefined, inUse?: ReadonlyMap<string, DraftFile>): T | null {
    // A TUI can already own another daemon’s unconfirmed messages. Its
    // slot may still be waiting for its first asynchronous write.
    if (inUse?.has(this.file.path)) this.leaveInPlace(this.file.path);
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.leaveInPlace(this.file.path);
      return null;
    }
    const orphans: { path: string; own: boolean; mtimeMs: number }[] = [];
    for (const name of names) {
      const path = join(this.dir, name);
      const match = /^(\d+)(?:\.[a-f0-9-]{36})?\.json$/.exec(name);
      if (!match) {
        // A temp file a crash left behind.
        if ((name.endsWith(".tmp") || /^\.\d+\.\d+(?:\.[a-f0-9-]{36})?\.json\.tmp\.[a-f0-9-]+\.discard$/.test(name))
          && !this.tempOwnerAlive(name)) {
          // An interrupted removal can leave the retired file or an empty exit guard.
          try { rmSync(path, { force: true }); }
          catch { try { rmdirSync(path); } catch { /* another TUI or unavailable */ } }
        }
        continue;
      }
      if (inUse?.has(path)) continue;
      const pid = Number(match[1]);
      if (pid !== this.pid && this.isAlive(pid)) continue;
      try {
        orphans.push({ path, own: pid === this.pid, mtimeMs: statSync(path).mtimeMs });
      } catch { this.leaveInPlace(path); }
    }
    // Renaming a newer orphan over our own draft would destroy the latter.
    // Give our file priority before applying the count limit, too.
    orphans.sort((a, b) =>
      Number(b.own) - Number(a.own) || b.mtimeMs - a.mtimeMs,
    );
    const cutoff = this.now() - MAX_DRAFT_AGE_MS;
    const kept = orphans.filter((orphan, index) => {
      if (index < MAX_DRAFT_FILES && orphan.mtimeMs >= cutoff) return true;
      this.removeOrphan(orphan.path);
      return false;
    });
    this.otherOrphans = kept.length > 1;
    for (const orphan of kept) {
      // Only a successful read of a known, damaged format permits removal.
      let draft: T | null | undefined;
      try {
        draft = parse(readFileSync(orphan.path, "utf8"));
      } catch { /* unreadable or gone meanwhile */ }
      if (draft === undefined) {
        this.otherOrphans = true;
        this.leaveInPlace(orphan.path);
        continue;
      }
      if (draft === null) {
        this.removeOrphan(orphan.path);
        continue;
      }
      try {
        if (orphan.own) this.file = new BackgroundFile(orphan.path);
        else renameSync(orphan.path, this.file.path);
      } catch {
        // Another TUI starting at the same moment took it.
        continue;
      }
      return draft;
    }
    return null;
  }

  private removeOrphan(path: string): void {
    try { rmSync(path, { force: true }); }
    catch { this.leaveInPlace(path); }
  }

  private tempOwnerAlive(name: string): boolean {
    const pid = Number(/^\.(\d+)\./.exec(name)?.[1]);
    return Number.isInteger(pid) && pid > 0 && (pid === this.pid || this.isAlive(pid));
  }
}

export class PromptDraftStore {
  private readonly disk: DraftFile;
  private readonly writeDelayMs: number;
  /** The prompt as last handed to the file ("" = no file). */
  private saved = "";
  private savedCursor = 0;
  private text = "";
  private cursor = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(dir: string, options: PromptDraftStoreOptions = {}) {
    this.disk = new DraftFile(dir, options);
    this.writeDelayMs = options.writeDelayMs ?? PROMPT_DRAFT_WRITE_DELAY_MS;
  }

  claim(): PromptDraft | null {
    const draft = this.disk.claim(parseDraft);
    if (draft) {
      this.saved = this.text = draft.text;
      this.savedCursor = this.cursor = draft.cursor;
    }
    return draft;
  }

  /** Note the prompt as it is now; cheap when nothing changed (called every frame). */
  observe(text: string, cursor: number): void {
    this.text = text;
    this.cursor = cursor;
    if (text === this.saved && (text === "" || cursor === this.savedCursor)) {
      this.cancelTimer();
      return;
    }
    // Sent or cleared: forget it at once, so a crash cannot bring it back.
    if (text === "") {
      this.save();
      return;
    }
    if (!this.timer) this.timer = setTimeout(() => this.save(), this.writeDelayMs);
  }

  private save(): void {
    this.cancelTimer();
    const { text, cursor } = this;
    if (text === this.saved && (text === "" || cursor === this.savedCursor)) return;
    this.saved = text;
    this.savedCursor = cursor;
    this.disk.file.save(text === "" || Buffer.byteLength(text) > MAX_DRAFT_BYTES
      ? null
      : JSON.stringify({ format: FORMAT, text, cursor, savedAt: this.disk.now() }));
  }

  /** Have the draft on disk (or gone) now. Used on exit. */
  flushSync(): void {
    this.save();
    this.disk.file.flushSync();
  }

  dispose(): void {
    this.cancelTimer();
  }

  private cancelTimer(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
  }
}
