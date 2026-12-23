/**
 * config.json changes made by the TUI. The view toggles (Ctrl+O, Ctrl+I) are
 * pressed often and must not wait for the disk: they are saved in the
 * background, and on exit. Commands that change a setting write it at once.
 *
 * The file is also edited by hand and by other programs, so what waits is the
 * change itself, never a copy of the config: every write applies it to the
 * file as it is then, and starts over when the file changed under it.
 */
import { chmodSync, closeSync, fstatSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { chmod, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { exocortexConfigPath, readExocortexConfig, updateExocortexConfig, type ExocortexConfig } from "@exocortex/shared/config";

type Change = (config: ExocortexConfig) => void;

/** Changes not known to be on disk, oldest first. Applying one twice does no harm: they set values. */
let waiting: Change[] = [];
let writing = false;
/** Counts flushes: a background write under way when one comes must not land after it. */
let flushes = 0;
let exitHooked = false;

interface Target { path: string; temp: string; mode: number }

/** The real file: a linked config keeps its link, and the file its permissions. */
function target(): Target {
  const path = realpathSync(exocortexConfigPath());
  return { path, temp: join(dirname(path), `.${process.pid}.${basename(path)}.tmp`), mode: statSync(path).mode & 0o777 };
}

/** The file's text with `changes` applied; null when it holds no config to change (being edited, say). */
function withChanges(text: string, changes: readonly Change[]): string | null {
  let config: unknown;
  try { config = JSON.parse(text); } catch { return null; }
  if (typeof config !== "object" || config === null || Array.isArray(config)) return null;
  for (const change of changes) change(config as ExocortexConfig);
  return JSON.stringify(config, null, 2) + "\n";
}

/** config.json as it is now, with the changes still on their way to it. */
export function readConfig(): ExocortexConfig {
  const config = readExocortexConfig();
  for (const change of waiting) change(config);
  return config;
}

export function updateConfigInBackground(change: Change): void {
  if (!exitHooked) process.on("exit", flushConfig);
  exitHooked = true;
  waiting.push(change);
  if (!writing) void write();
}

/** All of an open file, whatever has been written to it since it was opened. */
function readOpen(fd: number): string {
  const bytes = Buffer.alloc(fstatSync(fd).size);
  return bytes.toString("utf8", 0, readSync(fd, bytes, 0, bytes.length, 0));
}

async function write(): Promise<void> {
  writing = true;
  let temp = "";
  let fd: number | null = null;
  try {
    /** An edit that reached the file just as it was replaced, and what replaced it. */
    let missed: { edit: string; replacedBy: string } | null = null;
    while (waiting.length > 0) {
      const before = flushes;
      const changes = [...waiting];
      readExocortexConfig(); // Creates the file on a first run.
      const file = target();
      temp = file.temp;
      if (fd !== null) closeSync(fd);
      fd = openSync(file.path, "r");
      const text = readOpen(fd);
      const next = withChanges(missed?.replacedBy === text ? missed.edit : text, changes);
      if (next === null) break;
      await writeFile(temp, next, { mode: file.mode });
      await chmod(temp, file.mode);
      if (flushes !== before || readFileSync(file.path, "utf8") !== text) continue;
      await rename(temp, file.path);
      if (flushes !== before) continue;
      // The rename can take seconds on a busy disk. Someone who wrote to the
      // file meanwhile wrote to the one it replaced: take their edit over.
      let edit = readOpen(fd);
      if (edit !== text && withChanges(edit, []) === null) {
        await Bun.sleep(50); // Caught between emptying the file and writing it.
        edit = readOpen(fd);
      }
      if (edit !== text && withChanges(edit, []) !== null) {
        missed = { edit, replacedBy: next };
        continue;
      }
      waiting = waiting.filter(change => !changes.includes(change));
    }
  } catch {
    // Still waiting: the next change, or the exit, tries again.
  }
  if (fd !== null) closeSync(fd);
  const tried = waiting.length;
  if (temp) await rm(temp, { force: true }).catch(() => {});
  writing = false;
  // Asked for during the cleanup.
  if (waiting.length > tried) void write();
}

/** Put the waiting changes on disk now. */
export function flushConfig(): void {
  if (waiting.length === 0) return;
  flushes++;
  try {
    const { path, temp, mode } = target();
    // First, so a write under way can no longer put its version in place after this one.
    rmSync(temp, { force: true });
    const next = withChanges(readFileSync(path, "utf8"), waiting);
    if (next === null) return;
    const own = temp.replace(/tmp$/, "exit.tmp");
    writeFileSync(own, next, { mode });
    chmodSync(own, mode);
    renameSync(own, path);
    waiting = [];
  } catch { /* still waiting */ }
}

export function updateConfig(mutate: (config: ExocortexConfig) => ExocortexConfig | void): ExocortexConfig {
  flushConfig();
  return updateExocortexConfig(mutate);
}
