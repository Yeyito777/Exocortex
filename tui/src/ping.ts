import { existsSync, statSync } from "fs";
import { execFileSync } from "child_process";
import { homedir } from "os";
import { resolve } from "path";
import { readExocortexConfig, updateExocortexConfig, type ExocortexConfig, type PingMode } from "@exocortex/shared/config";
import { log } from "./log";
import type { StreamingStopReason } from "./protocol";

type SpawnedProcess = { exited?: Promise<number>; unref?: () => void; kill?: () => void };
type SpawnFn = (command: string[], options?: { detached?: boolean }) => SpawnedProcess;
type BellFn = () => void;
type ActiveWindowReader = () => string | null;

const DEFAULT_SPAWN: SpawnFn = (command, options) => Bun.spawn(command, {
  stdin: "ignore",
  stdout: "ignore",
  stderr: "ignore",
  detached: options?.detached,
});

export function streamFinishedSoundCommand(path: string, platform: NodeJS.Platform = process.platform): string[] {
  // macOS has no aplay; afplay ships with the OS and decodes the common formats itself.
  if (platform === "darwin") return ["afplay", path];
  return [
    "bash",
    "-lc",
    [
      "ffmpeg -v error -nostdin -i \"$1\"",
      "-f s16le -acodec pcm_s16le -ac 2 -ar 44100 -",
      "|",
      "aplay -q -t raw -f S16_LE -c 2 -r 44100 -",
    ].join(" "),
    "exocortex-ping-sound",
    path,
  ];
}

export type StreamFinishedPingMode = PingMode;

export interface StreamFinishedPingConfig {
  mode: StreamFinishedPingMode | null;
  sound: string | null;
}

function stripMatchingQuotes(value: string): string {
  if (value.length < 2) return value;
  const first = value[0];
  const last = value[value.length - 1];
  if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
    return value.slice(1, -1);
  }
  return value;
}

function isPingMode(value: unknown): value is StreamFinishedPingMode {
  return value === "sound" || value === "notif" || value === "both";
}

function normalizeConfig(config: ExocortexConfig): StreamFinishedPingConfig {
  const ping = config.ping;
  if (ping && typeof ping === "object" && !Array.isArray(ping)) {
    const rawMode: unknown = ping.mode;
    const mode = rawMode === "notification" ? "notif" : (isPingMode(rawMode) ? rawMode : null);
    const sound = typeof ping.sound === "string" && ping.sound.trim() !== "" ? ping.sound : null;
    return { mode, sound };
  }

  // Compatibility for configs written by the short-lived /sound command.
  const legacySound = config.sound;
  if (typeof legacySound === "string" && legacySound.trim() !== "") {
    return { mode: "sound", sound: legacySound };
  }

  return { mode: null, sound: null };
}

export function normalizeSoundPath(input: string): string {
  const trimmed = stripMatchingQuotes(input.trim());
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return resolve(homedir(), trimmed.slice(2));
  return resolve(trimmed);
}

export function isUsableSoundFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

export function loadStreamFinishedPing(): StreamFinishedPingConfig {
  return normalizeConfig(readExocortexConfig());
}

export function saveStreamFinishedPing(mode: StreamFinishedPingMode, sound?: string | null): void {
  updateExocortexConfig((config) => {
    const current = normalizeConfig(config);
    config.ping = {
      mode,
      sound: sound !== undefined ? sound : current.sound,
    };
    delete config.sound;
  });
}

export function clearStreamFinishedPing(): void {
  updateExocortexConfig((config) => {
    config.ping = { mode: null, sound: null };
    delete config.sound;
  });
}

export async function playSoundFile(path: string, spawn: SpawnFn = DEFAULT_SPAWN): Promise<void> {
  if (!isUsableSoundFile(path)) {
    log("warn", `tui: configured stream-finished ping sound is not a file: ${path}`);
    return;
  }

  const command = streamFinishedSoundCommand(path);
  let child: SpawnedProcess;
  try {
    // The sound pipeline is isolated into a new session/process group so it
    // cannot inherit or perturb the TUI terminal/session. We still observe its
    // exit promise so a failed player cannot become an unhandled rejection, but
    // playback is not allowed to keep the UI process alive.
    child = spawn(command, { detached: true });
    child.unref?.();
  } catch (err) {
    log("warn", `tui: failed to spawn stream-finished ping sound pipeline: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }

  child.exited?.then((exitCode) => {
    if (exitCode !== 0) {
      log("warn", `tui: stream-finished ping sound pipeline exited with code ${exitCode}`);
    }
  }).catch((err) => {
    log("warn", `tui: stream-finished ping sound pipeline wait failed: ${err instanceof Error ? err.message : String(err)}`);
  });
}

let pendingBell = false;
let bellTimer: Timer | null = null;

function defaultBell(): void {
  process.stdout.write("\x07");
}

export function sendStreamFinishedNotification(bell: BellFn = defaultBell): void {
  if (pendingBell) return;
  pendingBell = true;
  bellTimer = setTimeout(() => {
    pendingBell = false;
    bellTimer = null;
    bell();
  }, 25);
}

export function cancelPendingStreamFinishedNotification(): void {
  if (bellTimer) clearTimeout(bellTimer);
  bellTimer = null;
  pendingBell = false;
}

function parseWindowId(value: string | null | undefined): bigint | null {
  if (!value) return null;
  const trimmed = value.trim();
  const match = trimmed.match(/0x[0-9a-f]+|\d+/i);
  if (!match) return null;
  try {
    return BigInt(match[0]);
  } catch {
    return null;
  }
}

export function readActiveWindowId(): string | null {
  if (!process.env.DISPLAY) return null;
  try {
    return execFileSync("xprop", ["-root", "_NET_ACTIVE_WINDOW"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 250,
    });
  } catch {
    return null;
  }
}

export interface StreamFinishedPingContext {
  completedConvId?: string | null;
  activeConvId?: string | null;
  isCompletedConvStreaming?: boolean;
  /** Daemon-owned policy from the completed conversation summary. */
  notificationsMuted?: boolean;
  windowId?: string | null;
  activeWindowReader?: ActiveWindowReader;
}

export function isTerminalWindowFocused(
  windowId = process.env.WINDOWID,
  activeWindowReader: ActiveWindowReader = readActiveWindowId,
): boolean {
  const ownWindowId = parseWindowId(windowId);
  if (ownWindowId === null) return false;
  const activeWindowId = parseWindowId(activeWindowReader());
  return activeWindowId !== null && activeWindowId === ownWindowId;
}

export function shouldSuppressStreamFinishedPing(context: StreamFinishedPingContext): boolean {
  if (context.isCompletedConvStreaming || context.notificationsMuted) return true;

  return !!context.completedConvId
    && !!context.activeConvId
    && context.completedConvId === context.activeConvId
    && isTerminalWindowFocused(context.windowId ?? undefined, context.activeWindowReader ?? readActiveWindowId);
}

export interface StreamCompletionUpdate {
  updatedConvId: string;
  wasStreaming: boolean;
  isStreaming: boolean;
  /** Durable work still represented by a queued/suspended/controller state. */
  hasPendingWork?: boolean;
  streamStopReason?: StreamingStopReason;
  /** The daemon's mark that the settled chain is one the owner is waiting on. */
  ownerTurnFinished?: boolean;
}

/**
 * Ping only when a conversation is done and waiting for its owner: the
 * daemon-owned turn chain settled (queued turns and goal continuations keep it
 * streaming), the daemon marks the chain as one the owner started or joined
 * (never one made only of notifications, wakes or subagent reports, nor an
 * interrupted one), and nothing queued is about to start it again.
 */
/**
 * Whether a conversation's pings follow the chat view's rule (only his reply
 * and sent messages): it has a chat (ConversationSummary.ownerChat) and this
 * TUI reads conversations as a chat (not Ctrl+O, Ctrl+I or Ctrl+Shift+I).
 */
export function chatPingsFor(
  summary: { ownerChat?: true },
  view: { showAllMessages: boolean; showTurnWork: boolean; showToolOutput: boolean },
): boolean {
  return summary.ownerChat === true && !view.showAllMessages && !view.showTurnWork && !view.showToolOutput;
}

/** Conversations whose current turn chain already pinged his reply. */
const chainsWithReplyPing = new Set<string>();

/**
 * Chat view: whether this update ends a turn chain he was waiting on that
 * never answered him (it failed, or the agent sent him nothing): it pings like
 * a reply would have. Feed it every conversation_updated; a chain that pinged
 * his reply, a message sent to him or a reaction doesn't ping again.
 */
export function chatUnansweredPingDue(update: { summary: { id: string }; ownerReply?: true; ownerMessage?: true; ownerTurnFinished?: true }): boolean {
  if (update.ownerReply || update.ownerMessage) {
    chainsWithReplyPing.add(update.summary.id);
    return false;
  }
  if (!update.ownerTurnFinished) return false;
  return !chainsWithReplyPing.delete(update.summary.id);
}

export function shouldPingForStreamCompletion(update: StreamCompletionUpdate): boolean {
  return update.ownerTurnFinished === true
    && update.streamStopReason === undefined
    && update.wasStreaming
    && !update.isStreaming
    && !update.hasPendingWork;
}

export function runStreamFinishedPing(context: StreamFinishedPingContext = {}): void {
  if (shouldSuppressStreamFinishedPing(context)) return;

  let ping: StreamFinishedPingConfig;
  try {
    ping = loadStreamFinishedPing();
  } catch (err) {
    log("warn", `tui: failed to load stream-finished ping config: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  if (!ping.mode) return;

  if (ping.mode === "notif" || ping.mode === "both") {
    try {
      sendStreamFinishedNotification();
    } catch (err) {
      log("warn", `tui: stream-finished ping notif failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if ((ping.mode === "sound" || ping.mode === "both") && ping.sound) {
    void playSoundFile(ping.sound).catch((err) => {
      log("warn", `tui: stream-finished ping sound failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }
}
