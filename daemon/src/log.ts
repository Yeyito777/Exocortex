/**
 * File logger for exocortexd.
 *
 * Writes to ~/.config/exocortex/runtime/exocortex.log with automatic rotation at 5 MB.
 * Keeps up to 3 rotated files (.log.1, .log.2, .log.3) for ~20 MB total history.
 * Written through disk-queue.ts, so logging never waits for the disk; what a
 * process exit catches unwritten is appended then.
 */

import { rename, stat } from "node:fs/promises";
import { join } from "path";
import { runtimeDir } from "@exocortex/shared/paths";
import { appendFileSoon } from "./disk-queue";

const LOG_DIR = runtimeDir();
const LOG_FILE = join(LOG_DIR, "exocortex.log");
const MAX_LOG_BYTES = 5 * 1024 * 1024;
const MAX_LOG_FILES = 3;

type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_RANK: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
const envLevel = (process.env.EXOCORTEX_LOG_LEVEL ?? "info").toLowerCase();
const minLevel = LEVEL_RANK[envLevel as LogLevel] ?? LEVEL_RANK.info;

const PID = process.pid;
/** Rotate the log file if it exceeds the size limit: .2→.3 (dropping the oldest), .1→.2, .log→.1. */
async function rotateIfNeeded(): Promise<void> {
  const size = await stat(LOG_FILE).then(file => file.size, () => 0);
  if (size < MAX_LOG_BYTES) return;
  for (let i = MAX_LOG_FILES - 1; i >= 1; i--) await rename(`${LOG_FILE}.${i}`, `${LOG_FILE}.${i + 1}`).catch(() => {});
  await rename(LOG_FILE, `${LOG_FILE}.1`).catch(() => {});
}

// ── Public API ────────────────────────────────────────────────────

export function log(level: LogLevel, msg: string): void {
  if (LEVEL_RANK[level] < minLevel) return;
  const ts = new Date().toISOString();
  appendFileSoon(LOG_FILE, `[${ts}] [${PID}] [${level.toUpperCase()}] ${msg}\n`, { beforeAppend: rotateIfNeeded });
}
