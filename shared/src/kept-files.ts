/**
 * Small files a daemon reads many times a turn (its config, instructions, tool
 * texts), kept in memory once it asks for that: a read then never waits for the
 * disk. A change drops the kept text, so the next read is from the file again.
 * Changes are told by watching the directory; a look at the file every few
 * seconds of use covers anything a watch cannot see (a symlink's target).
 *
 * Without keepFilesInMemory() (TUI, command line, tests) every read is a read.
 */

import { readFileSync, statSync, watch, type FSWatcher } from "fs";
import { stat } from "fs/promises";
import { basename, dirname } from "path";

const LOOK_AGAIN_MS = 5_000;

interface Kept { text: string | null; stamp: string; lookedAt: number }

const kept = new Map<string, Kept>();
const watchers = new Map<string, FSWatcher>();
let enabled = false;

const stampOf = (file: { ino: number; size: number; mtimeMs: number } | undefined) => file ? `${file.ino}:${file.size}:${file.mtimeMs}` : "missing";
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

export function keepFilesInMemory(): void {
  enabled = true;
}

export function stopKeepingFiles(): void {
  enabled = false;
  for (const watcher of watchers.values()) watcher.close();
  watchers.clear();
  kept.clear();
}

/** Drop a file's kept text: after writing it, or to read what another process just wrote. */
export function forgetKeptFile(path: string): void {
  kept.delete(path);
}

function forgetDirectory(dir: string): void {
  watchers.get(dir)?.close();
  watchers.delete(dir);
  for (const path of kept.keys()) if (dirname(path) === dir) kept.delete(path);
}

function watching(dir: string): boolean {
  if (watchers.has(dir)) return true;
  try {
    const watcher = watch(dir, { persistent: false }, (_kind, filename) => {
      const name = filename?.toString();
      for (const path of kept.keys()) if (dirname(path) === dir && (!name || basename(path) === name)) kept.delete(path);
    });
    watcher.on("error", () => forgetDirectory(dir));
    watchers.set(dir, watcher);
    return true;
  } catch {
    return false;
  }
}

async function lookAgain(path: string, file: Kept): Promise<void> {
  const stamp = await stat(path).then(stampOf, error => isMissing(error) ? "missing" : "unreadable");
  if (kept.get(path) === file && stamp !== file.stamp) kept.delete(path);
}

/** A file's text, null when there is none. Throws when it cannot be read. */
export function readKeptFile(path: string): string | null {
  const file = kept.get(path);
  if (file) {
    const now = Date.now();
    if (now - file.lookedAt > LOOK_AGAIN_MS) {
      file.lookedAt = now;
      void lookAgain(path, file);
    }
    return file.text;
  }
  // Watched, and its stamp taken, before it is read: a change meanwhile is noticed.
  const keep = enabled && watching(dirname(path));
  const stamp = keep ? stampOf(statSync(path, { throwIfNoEntry: false })) : "";
  let text: string | null;
  try { text = readFileSync(path, "utf8"); }
  catch (error) {
    if (!isMissing(error)) throw error;
    text = null;
  }
  if (keep) kept.set(path, { text, stamp, lookedAt: Date.now() });
  return text;
}
