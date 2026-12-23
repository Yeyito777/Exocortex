/**
 * File logger for the TUI.
 *
 * The terminal UI owns stdout/stderr for rendering, so diagnostics go to a
 * runtime log file instead of the terminal. Kept separate from the daemon log so
 * client-side stream repair/delivery issues can be correlated with daemon events.
 */

import { appendFileSync, existsSync, mkdirSync } from "fs";
import { appendFile, rename, stat } from "fs/promises";
import { join } from "path";
import { runtimeDir } from "@exocortex/shared/paths";

const LOG_DIR = runtimeDir();
const LOG_FILE = join(LOG_DIR, "exocortex-tui.log");
export const TUI_LOG_PATH = LOG_FILE;
const MAX_LOG_BYTES = 5 * 1024 * 1024;
const MAX_LOG_FILES = 3;

type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_RANK: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };
const envLevel = (process.env.EXOCORTEX_TUI_LOG_LEVEL ?? process.env.EXOCORTEX_LOG_LEVEL ?? "info").toLowerCase();
const minLevel = LEVEL_RANK[envLevel as LogLevel] ?? LEVEL_RANK.info;

const PID = process.pid;
let dirEnsured = false;
const buffer: string[] = [];
let flushing = false;

function ensureDir(): void {
  if (dirEnsured) return;
  if (!existsSync(LOG_DIR)) mkdirSync(LOG_DIR, { recursive: true });
  dirEnsured = true;
}

async function rotateIfNeeded(): Promise<void> {
  try {
    if ((await stat(LOG_FILE)).size < MAX_LOG_BYTES) return;
    for (let i = MAX_LOG_FILES - 1; i >= 1; i--) {
      await rename(`${LOG_FILE}.${i}`, `${LOG_FILE}.${i + 1}`).catch(() => {});
    }
    await rename(LOG_FILE, `${LOG_FILE}.1`);
  } catch {
    // File does not exist yet.
  }
}

/** Off the main thread, one write at a time so lines keep their order. */
async function flush(): Promise<void> {
  while (buffer.length > 0) {
    const content = buffer.join("");
    buffer.length = 0;
    await rotateIfNeeded();
    await appendFile(LOG_FILE, content).catch(() => { /* a log line may be lost */ });
  }
  flushing = false;
}

function flushSync(): void {
  if (buffer.length > 0) appendFileSync(LOG_FILE, buffer.join(""));
  buffer.length = 0;
}

process.on("exit", flushSync);

export function log(level: LogLevel, msg: string): void {
  if (LEVEL_RANK[level] < minLevel) return;
  ensureDir();
  const ts = new Date().toISOString();
  buffer.push(`[${ts}] [${PID}] [${level.toUpperCase()}] ${msg}\n`);
  if (!flushing) {
    flushing = true;
    queueMicrotask(() => void flush());
  }
}
