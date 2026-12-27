/**
 * A small file kept up to date without the main thread touching the disk.
 *
 * Under heavy writes by other processes ext4 holds even a rename or an unlink
 * for hundreds of milliseconds (measured up to 2.3 s), so the TUI may not do
 * them on the thread that draws. Each save is a temp file and a rename on
 * Bun's I/O threads: the file always holds one whole version. The newest
 * contents win; saves asked for during a write are written once, after it.
 */
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

export class BackgroundFile {
  /** Asked for and not on disk yet: contents, null for no file, undefined when nothing is due. */
  unsaved: string | null | undefined;
  private writing = false;
  /** Counts flushSync calls: a write under way when one comes must not land after it. */
  private flushes = 0;
  private readonly temp: string;
  private retiring?: string;
  private waiting?: (() => void)[];

  constructor(readonly path: string, private readonly mode = 0o600) {
    this.temp = join(dirname(path), `.${process.pid}.${basename(path)}.tmp`);
  }

  /** Save `contents`; null removes the file. */
  save(contents: string | null): void {
    this.unsaved = contents;
    if (!this.writing) void this.write();
  }

  /** Run only once the newest save (or a replacement) has actually landed. */
  whenSaved(fn: () => void): void {
    if (this.unsaved === undefined) fn();
    else (this.waiting ??= []).push(fn);
  }

  private saved(): void {
    this.unsaved = undefined;
    const waiting = this.waiting;
    this.waiting = undefined;
    if (waiting) for (const fn of waiting) fn();
  }

  private async write(): Promise<void> {
    this.writing = true;
    while (this.unsaved !== undefined) {
      const contents = this.unsaved;
      const flushes = this.flushes;
      const flushed = () => this.flushes !== flushes;
      try {
        if (contents === null) await this.remove();
        else {
          await mkdir(dirname(this.path), { recursive: true });
          await writeFile(this.temp, contents, { mode: this.mode });
          if (flushed()) throw new Error("the flush wrote something newer");
          await rename(this.temp, this.path);
        }
        if (!flushed() && this.unsaved === contents) this.saved();
      } catch {
        await rm(this.temp, { force: true }).catch(() => {});
        // After a real failure the next save, or the exit, tries again.
        if (!flushed() && this.unsaved === contents) break;
      }
    }
    this.writing = false;
  }

  // A posted unlink(path) could land after flushSync replaced the file.
  // Rename first, so a flush can block that rename at its unique destination.
  private async remove(): Promise<void> {
    const target = this.retiring = `${this.temp}.${crypto.randomUUID()}.discard`;
    try {
      await rename(this.path, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    } finally {
      this.retiring = undefined;
      await rm(target, { force: true }).catch(() => rmdir(target).catch(() => {}));
    }
  }

  /** On exit: put what is still due on disk now. */
  flushSync(): void {
    const contents = this.unsaved;
    if (contents === undefined) return;
    this.flushes++;
    try {
      // First, so a write still under way can no longer put its older version in place.
      rmSync(this.temp, { force: true });
      if (contents === null) {
        rmSync(this.path, { force: true });
        this.saved();
        return;
      }
      mkdirSync(dirname(this.path), { recursive: true });
      if (this.retiring) {
        // A file cannot be renamed over a directory. EEXIST means the old
        // rename already landed or a previous flush already blocked it.
        try { mkdirSync(this.retiring); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      }
      const temp = this.temp.replace(/tmp$/, "exit.tmp");
      writeFileSync(temp, contents, { mode: this.mode });
      renameSync(temp, this.path);
      this.saved();
    } catch { /* keeping a file must never get in the way of the exit */ }
  }
}
