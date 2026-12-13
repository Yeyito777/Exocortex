/**
 * The unsent prompt, kept on disk so a TUI restart or crash never loses it.
 *
 * The TUI has one prompt buffer that follows the user across conversations;
 * this keeps that buffer (text, multi-line included, and cursor) in
 * config/runtime/prompt-drafts/<pid>.json, one file per running TUI so TUIs on
 * one machine never overwrite each other's. A change is written at most
 * PROMPT_DRAFT_WRITE_DELAY_MS after it (tmp file + rename), and on exit; an
 * emptied prompt (sent or cleared) removes the file at once.
 *
 * On start a TUI restores its own draft after an exec. Otherwise it claims
 * the newest draft whose TUI is gone, renaming it to its own file.
 * Pasted images waiting in the prompt are not kept.
 */

import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const PROMPT_DRAFT_WRITE_DELAY_MS = 300;
const FORMAT = 1;
/** A prompt bigger than this is not kept (it would be a paste of a file, not typing). */
const MAX_DRAFT_BYTES = 4 * 1024 * 1024;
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

function parseDraft(raw: string): PromptDraft | null {
  try {
    const data = JSON.parse(raw) as { format?: unknown; text?: unknown; cursor?: unknown };
    if (data.format !== FORMAT || typeof data.text !== "string" || data.text.length === 0) return null;
    const cursor = typeof data.cursor === "number" && Number.isInteger(data.cursor)
      ? Math.max(0, Math.min(data.cursor, data.text.length))
      : data.text.length;
    return { text: data.text, cursor };
  } catch {
    return null;
  }
}

export class PromptDraftStore {
  private readonly pid: number;
  private readonly isAlive: (pid: number) => boolean;
  private readonly writeDelayMs: number;
  private readonly now: () => number;
  private readonly ownPath: string;
  /** What the file holds now ("" = no file). */
  private saved = "";
  private savedCursor = 0;
  private text = "";
  private cursor = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly dir: string, options: PromptDraftStoreOptions = {}) {
    this.pid = options.pid ?? process.pid;
    this.isAlive = options.isAlive ?? processAlive;
    this.writeDelayMs = options.writeDelayMs ?? PROMPT_DRAFT_WRITE_DELAY_MS;
    this.now = options.now ?? Date.now;
    this.ownPath = join(dir, `${this.pid}.json`);
  }

  /**
   * Take this process's draft after an exec, otherwise the newest orphan.
   * It becomes this TUI's draft file, so a crash before the next edit
   * still keeps it.
   */
  claim(): PromptDraft | null {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return null;
    }
    const orphans: { path: string; mtimeMs: number }[] = [];
    for (const name of names) {
      const path = join(this.dir, name);
      const match = /^(\d+)\.json$/.exec(name);
      if (!match) {
        // A temp file a crash left behind.
        if (name.endsWith(".tmp") && !this.tempOwnerAlive(name)) rmSync(path, { force: true });
        continue;
      }
      const pid = Number(match[1]);
      if (pid !== this.pid && this.isAlive(pid)) continue;
      try {
        orphans.push({ path, mtimeMs: statSync(path).mtimeMs });
      } catch { /* gone meanwhile */ }
    }
    // Renaming a newer orphan over our own draft would destroy the latter.
    // Give our file priority before applying the count limit, too.
    orphans.sort((a, b) =>
      Number(b.path === this.ownPath) - Number(a.path === this.ownPath) || b.mtimeMs - a.mtimeMs,
    );
    const cutoff = this.now() - MAX_DRAFT_AGE_MS;
    const kept = orphans.filter((orphan, index) => {
      if (index < MAX_DRAFT_FILES && orphan.mtimeMs >= cutoff) return true;
      rmSync(orphan.path, { force: true });
      return false;
    });
    for (const orphan of kept) {
      let draft: PromptDraft | null = null;
      try {
        draft = parseDraft(readFileSync(orphan.path, "utf8"));
      } catch { /* gone meanwhile */ }
      if (!draft) {
        rmSync(orphan.path, { force: true });
        continue;
      }
      try {
        if (orphan.path !== this.ownPath) renameSync(orphan.path, this.ownPath);
      } catch {
        // Another TUI starting at the same moment took it.
        continue;
      }
      this.saved = this.text = draft.text;
      this.savedCursor = this.cursor = draft.cursor;
      return draft;
    }
    return null;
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
      this.flushSync();
      return;
    }
    if (!this.timer) this.timer = setTimeout(() => {
      this.timer = null;
      this.flushSync();
    }, this.writeDelayMs);
  }

  /** Write (or remove) the draft now. Used on exit. */
  flushSync(): void {
    this.cancelTimer();
    const text = this.text;
    const cursor = this.cursor;
    if (text === this.saved && (text === "" || cursor === this.savedCursor)) return;
    try {
      if (text === "" || Buffer.byteLength(text) > MAX_DRAFT_BYTES) {
        rmSync(this.ownPath, { force: true });
        this.saved = "";
        this.savedCursor = 0;
        return;
      }
      this.writeAtomic(JSON.stringify({ format: FORMAT, text, cursor, savedAt: this.now() }));
      this.saved = text;
      this.savedCursor = cursor;
    } catch {
      // Keeping a draft must never disturb the prompt; the next change retries.
    }
  }

  dispose(): void {
    this.cancelTimer();
  }

  private cancelTimer(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  private tempOwnerAlive(name: string): boolean {
    const pid = Number(/^\.(\d+)\./.exec(name)?.[1]);
    return Number.isInteger(pid) && pid > 0 && (pid === this.pid || this.isAlive(pid));
  }

  private writeAtomic(contents: string): void {
    mkdirSync(this.dir, { recursive: true });
    const tempPath = join(this.dir, `.${this.pid}.json.tmp`);
    let fd: number | null = null;
    try {
      fd = openSync(tempPath, "w", 0o600);
      writeFileSync(fd, contents, "utf8");
      fsyncSync(fd);
      closeSync(fd);
      fd = null;
      renameSync(tempPath, this.ownPath);
    } catch (error) {
      if (fd !== null) try { closeSync(fd); } catch { /* best effort */ }
      rmSync(tempPath, { force: true });
      throw error;
    }
  }
}
