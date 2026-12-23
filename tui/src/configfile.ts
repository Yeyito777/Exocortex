/**
 * config.json changes made by the TUI. The view toggles (Ctrl+O, Ctrl+I) are
 * pressed often and must not wait for the disk: they are saved in the
 * background, and on exit. Commands that change a setting write it at once.
 */
import { realpathSync, statSync } from "node:fs";
import { exocortexConfigPath, readExocortexConfig, updateExocortexConfig, type ExocortexConfig } from "@exocortex/shared/config";
import { BackgroundFile } from "./backgroundfile";

let file: BackgroundFile | null = null;

/** config.json with the changes still on their way to disk. */
export function readConfig(): ExocortexConfig {
  const unsaved = file?.unsaved;
  return unsaved ? JSON.parse(unsaved) as ExocortexConfig : readExocortexConfig();
}

export function updateConfigInBackground(mutate: (config: ExocortexConfig) => void): void {
  const config = readConfig();
  mutate(config);
  // A linked config keeps its link, and the file its permissions.
  let path = exocortexConfigPath();
  let mode = 0o600;
  try { path = realpathSync(path); mode = statSync(path).mode & 0o777; } catch { /* first write */ }
  if (file?.path !== path) {
    file?.flushSync();
    if (!file) process.on("exit", flushConfig);
    file = new BackgroundFile(path, mode);
  }
  file.save(JSON.stringify(config, null, 2) + "\n");
}

/** Put a background change on disk now. */
export function flushConfig(): void {
  file?.flushSync();
}

export function updateConfig(mutate: (config: ExocortexConfig) => ExocortexConfig | void): ExocortexConfig {
  flushConfig();
  return updateExocortexConfig(mutate);
}
