/**
 * config.json changes made by the TUI. The view toggles (Ctrl+O, Ctrl+I) are
 * pressed often and must not wait for the disk: they are saved in the
 * background, and on exit. Commands that change a setting write it at once.
 *
 * The file is also edited by hand and by other programs, so what waits is the
 * change itself, never a copy of the config: every write applies it to the
 * file as it is then, and starts over when the file changed under it.
 */
import { chmodSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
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

/** Whether a background write or its temporary-file cleanup is still in flight. */
export function isWritingConfig(): boolean {
  return writing;
}

export function updateConfigInBackground(change: Change): void {
  if (!exitHooked) process.on("exit", flushConfig);
  exitHooked = true;
  waiting.push(change);
  if (!writing) void write();
}

async function write(): Promise<void> {
  writing = true;
  let temp = "";
  try {
    while (waiting.length > 0) {
      const before = flushes;
      const changes = [...waiting];
      readExocortexConfig(); // Creates the file on a first run.
      const file = target();
      temp = file.temp;
      const text = readFileSync(file.path, "utf8");
      const next = withChanges(text, changes);
      if (next === null) break;
      await writeFile(temp, next, { mode: file.mode });
      await chmod(temp, file.mode);
      if (flushes !== before || readFileSync(file.path, "utf8") !== text) continue;
      await rename(temp, file.path);
      if (flushes === before) waiting = waiting.filter(change => !changes.includes(change));
    }
  } catch {
    // Still waiting: the next change, or the exit, tries again.
  }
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
