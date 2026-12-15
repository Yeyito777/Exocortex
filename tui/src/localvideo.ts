/**
 * Over /ssh, attached videos play from a copy on this machine when there is
 * one (docs/video-attachments.md, "Over /ssh").
 *
 * Fetch visible attachments one at a time over the existing SSH master.
 * For dense clips, play a fast-start copy as it arrives (video-preview.ts).
 * Small originals use SFTP with a SHA-256 check. Both run this machine's
 * st-play and emit the same events as streamed playback from the daemon.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import { runtimeDir } from "@exocortex/shared/paths";
import { validateSshAlias } from "@exocortex/shared/ssh-transport";
import { controlCommand, parseStatusLine, pipeCommand, takeCompleteApcs } from "@exocortex/shared/video";
import type { VideoRef } from "@exocortex/shared/messages";
import type { Command, Event } from "./protocol";
import { downloadPreview, needsPreview, PreviewBuffer } from "./video-preview";
import { sshControlPath } from "./ssh-mux";

/** Limit on original files. Playback copies have their own smaller cap. */
export const PREFETCH_MAX_BYTES = 32 * 1024 * 1024;
/** A play waits for a download this small that is under way instead of streaming it too. */
export const WAIT_MAX_BYTES = 8 * 1024 * 1024;
const CACHE_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const FAILED_RETRY_MS = 10 * 60 * 1000;
const STOP_GRACE_MS = 1_500;
const PLAYER_RECHECK_MS = 60_000;

interface Download {
  ref: VideoRef;
  preview: PreviewBuffer | null;
  controller: AbortController;
  done: Promise<void>;
}

const previewName = (ref: VideoRef) => `${ref.id}.preview.mp4`;

type PlayCommand = Extract<Command, { type: "video_play" }>;

export interface LocalVideoDependencies {
  /** Events as the daemon would send them (handleVideoEvent). */
  deliver(event: Event): void;
  /** The daemon's playback, for everything not played here. */
  sendDaemon(command: Command): void;
  /** The /ssh alias, or null when the daemon is on this machine. */
  alias(): string | null;
  /** The video a play is for (its size, path and id). */
  refFor(videoId: string): VideoRef | null;
  cacheDir?: string;
  /** st-play on this machine, or null (default: found on PATH, with --pipe). */
  player?: () => string | null;
  download?: (alias: string, ref: VideoRef, destination: string, signal: AbortSignal) => Promise<void>;
  preview?: typeof downloadPreview;
}

interface LocalPlayback {
  playbackId: string;
  proc: ChildProcess;
  stopping: boolean;
  transferError?: string;
  stderrTail: string[];
  lastStatus: string;
  /** st-play ignores controls until its capability probe has finished. */
  pending: string[] | null;
  killTimer: ReturnType<typeof setTimeout> | null;
}

const EXTENSIONS = new Set([".mp4", ".mov", ".webm", ".mkv", ".gif", ".m4v",
  ".mp3", ".m4a", ".wav", ".flac", ".ogg", ".aac", ".weba", ".mka", ".aiff"]);

function cacheName(ref: VideoRef): string {
  const ext = extname(ref.path).toLowerCase();
  return `${ref.id}${EXTENSIONS.has(ext) ? ext : ".video"}`;
}

/** scp (SFTP) of one stored file through the /ssh link's master when it has one. */
export function videoDownloadArgs(alias: string, path: string, destination: string, controlPath: string | null): string[] {
  if (validateSshAlias(alias) || !path.startsWith("/") || /[\u0000-\u001f\u007f-\u009f]/u.test(path)) throw new Error("invalid remote video");
  // scp's SFTP source supports globs; quote those metacharacters for an exact file.
  const literal = path.replace(/[\\*?[\]]/g, "\\$&");
  return [
    "-s", "-q", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
    "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
    // Joining the TUI's own master skips a handshake; without one, a fresh connection.
    ...(controlPath ? ["-o", "ControlMaster=no", "-o", `ControlPath=${controlPath.replaceAll("%", "%%")}`] : ["-o", "ControlPath=none"]),
    "--", `${alias}:${literal}`, destination,
  ];
}

function scpDownload(alias: string, ref: VideoRef, destination: string, signal: AbortSignal): Promise<void> {
  const controlPath = sshControlPath(alias);
  const args = videoDownloadArgs(alias, ref.path, destination, controlPath && existsSync(controlPath) ? controlPath : null);
  return new Promise((resolve, reject) => {
    const child = spawn("scp", args, { stdio: ["ignore", "ignore", "pipe"], shell: false, signal });
    let stderr = "";
    child.stderr?.on("data", chunk => { stderr = (stderr + chunk.toString()).slice(-2048); });
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolve() : reject(new Error(`scp exited ${code}: ${stderr.trim()}`)));
  });
}

function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(path).on("data", chunk => hash.update(chunk)).on("error", reject).on("end", () => resolve(hash.digest("hex")));
  });
}

let playerChecked: { path: string | null; at: number } | null = null;

/** This machine's st-play, if it has --pipe. */
export function findLocalStPlay(): string | null {
  if (playerChecked && (playerChecked.path || Date.now() - playerChecked.at < PLAYER_RECHECK_MS)) return playerChecked.path;
  const extra = ["/usr/local/bin", "/opt/homebrew/bin", join(homedir(), ".local", "bin")].join(":");
  const candidate = process.env.EXOCORTEX_ST_PLAY || Bun.which("st-play") || Bun.which("st-play", { PATH: extra });
  let path: string | null = null;
  if (candidate) {
    const help = spawnSync(candidate, ["--help"], { encoding: "utf8", timeout: 5_000 });
    if (`${help.stdout ?? ""}`.includes("--pipe")) path = candidate;
  }
  playerChecked = { path, at: Date.now() };
  return path;
}

export class LocalVideo {
  private readonly dir: string;
  private readonly playbacks = new Map<string, LocalPlayback>();
  /** Plays waiting for their download to finish. */
  private readonly waiting = new Map<string, Command[]>();
  /** Streams from the daemon now playing: downloads wait for them. */
  private readonly streaming = new Set<string>();
  private readonly queue: VideoRef[] = [];
  private readonly failed = new Map<string, number>();
  /** Videos prefetch() has looked at (it runs every frame): when. */
  private readonly considered = new Map<string, number>();
  private downloading: Download | null = null;

  constructor(private readonly deps: LocalVideoDependencies) {
    this.dir = deps.cacheDir ?? join(runtimeDir(), "video-cache");
  }

  private player(): string | null {
    return this.deps.player ? this.deps.player() : findLocalStPlay();
  }

  /** Over /ssh with an st-play here: the only case this module does anything. */
  private active(): string | null {
    const alias = this.deps.alias();
    return alias && this.player() ? alias : null;
  }

  cachedPath(ref: VideoRef): string | null {
    if (!/^[0-9a-f]{64}$/.test(ref.id)) return null;
    // Even a fully cached original can swamp the local PTY after APC
    // framing. Use the same playback copy on a cache hit as on a miss.
    const preview = needsPreview(ref);
    const path = join(this.dir, preview ? previewName(ref) : cacheName(ref));
    try {
      const size = statSync(path).size;
      return (preview ? size > 0 : size === ref.sizeBytes) ? path : null;
    } catch {
      return null;
    }
  }

  /**
   * A command for a playback. Returns true when it was handled here (a
   * local playback, or one waiting for its download); false sends it to the
   * daemon.
   */
  handle(command: Command): boolean {
    switch (command.type) {
      case "video_play": return this.play(command);
      case "video_input": {
        const playback = this.playbacks.get(command.playbackId);
        if (!playback) {
          // A stream from the daemon that played to the end no longer needs the link.
          if (typeof command.data === "string" && / state=ended\b/.test(command.data)) this.streamEnded(command.playbackId);
          return false;
        }
        if (typeof command.data === "string" && command.data) this.write(playback, command.data);
        return true;
      }
      case "video_control": {
        const playback = this.playbacks.get(command.playbackId);
        if (playback) {
          const text = controlCommand(command);
          if (text && !playback.stopping) {
            if (playback.pending) playback.pending.push(pipeCommand(text));
            else this.write(playback, pipeCommand(text));
          }
          return true;
        }
        const pending = this.waiting.get(command.playbackId);
        if (pending) {
          pending.push(command);
          return true;
        }
        return false;
      }
      case "video_stop": {
        if (this.waiting.delete(command.playbackId)) return true;
        const playback = this.playbacks.get(command.playbackId);
        if (!playback) {
          this.streamEnded(command.playbackId);
          return false;
        }
        this.stopPlayback(playback);
        return true;
      }
      default:
        return false;
    }
  }

  /** A daemon event about a playback (a stream from there ending frees the link for downloads). */
  observe(event: Event): void {
    if (event.type === "video_ended") this.streamEnded(event.playbackId);
  }

  /** Prefetch visible videos once, subject to the cache and retry limits. */
  prefetch(refs: readonly VideoRef[]): void {
    const now = Date.now();
    const fresh = refs.filter(ref => {
      const at = this.considered.get(ref.id);
      return at === undefined || now - at > FAILED_RETRY_MS;
    });
    if (fresh.length === 0 || !this.active()) return;
    for (const ref of fresh) {
      this.considered.set(ref.id, now);
      this.enqueue(ref);
    }
    this.pump();
  }

  /** Stop every playback here and forget pending work (the daemon connection went away). */
  stopAll(): void {
    this.waiting.clear();
    this.cancelDownload();
    this.streaming.clear();
    this.queue.length = 0;
    this.considered.clear();
    for (const playback of this.playbacks.values()) {
      playback.stopping = true;
      try { playback.proc.kill("SIGTERM"); } catch { /* gone */ }
    }
  }

  private play(command: PlayCommand): boolean {
    const alias = this.active();
    const ref = alias ? this.deps.refFor(command.videoId) : null;
    if (!alias || !ref || ref.id !== command.videoId) return false;
    const path = this.cachedPath(ref);
    if (path) return this.startLocal(command, path);
    // A play takes priority over speculative transfers. Don't run the
    // daemon stream and a competing download down the same uplink.
    if (this.downloading?.ref.id !== ref.id && needsPreview(ref)) {
      this.cancelDownload();
      this.enqueue(ref, true);
      if (this.queue[0]?.id === ref.id) this.pump();
    }
    const job = this.downloading;
    if (job?.ref.id === ref.id && (job.preview || ref.sizeBytes <= WAIT_MAX_BYTES)) {
      this.waiting.set(command.playbackId, []);
      void this.playWhenReady(command, job);
      return true;
    }
    this.cancelDownload();
    this.streaming.add(command.playbackId);
    this.enqueue(ref);
    return false;
  }

  private async playWhenReady(command: PlayCommand, job: Download): Promise<void> {
    const id = command.playbackId;
    let source: Awaited<ReturnType<PreviewBuffer["serve"]>> | undefined;
    if (job.preview && await job.preview.ready && this.waiting.has(id) && !job.preview.complete) {
      try { source = await job.preview.serve(); } catch { /* wait for the file */ }
    }
    if (!source) await job.done;
    const controls = this.waiting.get(id);
    if (!controls) {
      source?.close();
      return;
    }
    this.waiting.delete(id);
    const path = source?.url ?? this.cachedPath(job.ref);
    if (!path || !this.startLocal(command, path, source?.close)) {
      source?.close();
      this.stream(command);
    } else if (source && job.preview) {
      // A truncated HTTP response can make ffmpeg reconnect indefinitely.
      // Release the player and let the next play use the daemon fallback.
      const playback = this.playbacks.get(id)!;
      void job.done.then(() => {
        if (!job.preview?.complete && !playback.stopping && this.playbacks.get(id) === playback) {
          this.stopPlayback(playback, "video transfer interrupted");
        }
      });
    }
    this.pump();
    for (const control of controls) if (!this.handle(control)) this.deps.sendDaemon(control);
  }

  private cancelDownload(): void {
    const job = this.downloading;
    if (!job) return;
    this.downloading = null;
    job.controller.abort();
    this.considered.delete(job.ref.id);
  }

  private stream(command: PlayCommand): void {
    this.streaming.add(command.playbackId);
    this.deps.sendDaemon(command);
  }

  private streamEnded(playbackId: string): void {
    if (this.streaming.delete(playbackId)) this.pump();
  }

  private enqueue(ref: VideoRef, priority = false): void {
    if (ref.sizeBytes <= 0 || (ref.sizeBytes > PREFETCH_MAX_BYTES && !needsPreview(ref)) || !/^[0-9a-f]{64}$/.test(ref.id)) return;
    if (this.cachedPath(ref) || this.downloading?.ref.id === ref.id) return;
    const index = this.queue.findIndex(item => item.id === ref.id);
    if (index >= 0) {
      if (!priority) return;
      this.queue.splice(index, 1);
    }
    const failedAt = this.failed.get(ref.id);
    if (failedAt !== undefined && Date.now() - failedAt < FAILED_RETRY_MS) return;
    if (priority) this.queue.unshift(ref);
    else this.queue.push(ref);
  }

  private pump(): void {
    if (this.downloading || this.streaming.size > 0 || this.waiting.size > 0) return;
    const alias = this.active();
    const ref = this.queue.shift();
    if (!alias || !ref) return;
    const preview = needsPreview(ref) ? new PreviewBuffer() : null;
    const controller = new AbortController();
    const done = this.fetch(alias, ref, preview, controller.signal).catch(() => {
      preview?.fail();
      if (!controller.signal.aborted) this.failed.set(ref.id, Date.now());
    }).finally(() => {
      if (this.downloading?.controller !== controller) return;
      this.downloading = null;
      this.pump();
    });
    this.downloading = { ref, done, controller, preview };
  }

  private async fetch(alias: string, ref: VideoRef, preview: PreviewBuffer | null, signal: AbortSignal): Promise<void> {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const final = join(this.dir, preview ? previewName(ref) : cacheName(ref));
    const partial = `${final}.part-${crypto.randomUUID()}`;
    try {
      if (preview) {
        const data = await (this.deps.preview ?? downloadPreview)(alias, ref, preview, signal);
        writeFileSync(partial, data);
      } else {
        await (this.deps.download ?? scpDownload)(alias, ref, partial, signal);
        if (statSync(partial).size !== ref.sizeBytes || await sha256File(partial) !== ref.id) throw new Error("downloaded video does not match");
      }
      signal.throwIfAborted();
      renameSync(partial, final);
    } finally {
      rmSync(partial, { force: true });
    }
    this.evict(final);
  }

  /** Oldest-played first, down to the cap (the newest download stays). */
  private evict(keep: string): void {
    let files: { path: string; size: number; time: number }[];
    try {
      files = readdirSync(this.dir).map(name => {
        const path = join(this.dir, name);
        const info = statSync(path);
        return { path, size: info.size, time: info.mtimeMs };
      });
    } catch {
      return;
    }
    let total = files.reduce((sum, file) => sum + file.size, 0);
    for (const file of files.sort((a, b) => a.time - b.time)) {
      if (total <= CACHE_MAX_BYTES) break;
      if (file.path === keep) continue;
      rmSync(file.path, { force: true });
      total -= file.size;
    }
  }

  private startLocal(command: PlayCommand, path: string, close?: () => void): boolean {
    const player = this.player();
    if (!player) return false;
    const args = [
      "--pipe", "--id", String(command.kittyId), "--size", `${command.width}x${command.height}`, "--link", "local", "--copy",
      ...(command.startMs ? ["--start", (command.startMs / 1000).toFixed(3)] : []),
      ...(command.volume !== undefined ? ["--volume", command.volume.toFixed(3)] : []),
      path,
    ];
    let proc: ChildProcess;
    try {
      proc = spawn(player, args, { stdio: ["pipe", "pipe", "pipe"], shell: false });
    } catch {
      return false;
    }
    const preview = !!close || path.endsWith(".preview.mp4");
    if (!close) {
      try { const now = new Date(); utimesSync(path, now, now); } catch { /* evicted meanwhile: it is open */ }
    }
    const playback: LocalPlayback = { playbackId: command.playbackId, proc, stopping: false, stderrTail: [], lastStatus: "", pending: [], killTimer: null };
    this.playbacks.set(command.playbackId, playback);
    let pending = "";
    proc.stdout!.setEncoding("latin1");
    proc.stdout!.on("data", (chunk: string) => {
      pending += chunk;
      const { complete, rest } = takeCompleteApcs(pending);
      pending = rest;
      if (!complete || playback.stopping) return;
      this.deps.deliver({ type: "video_output", playbackId: playback.playbackId, data: complete });
      if (playback.pending && complete.includes(",k=o")) {
        for (const data of playback.pending) this.write(playback, data);
        playback.pending = null;
      }
    });
    let lines = "";
    proc.stderr!.setEncoding("utf8");
    proc.stderr!.on("data", (chunk: string) => {
      lines += chunk;
      let newline: number;
      while ((newline = lines.indexOf("\n")) !== -1) {
        const line = lines.slice(0, newline).trim();
        lines = lines.slice(newline + 1);
        if (!line) continue;
        const status = parseStatusLine(line, playback.playbackId);
        if (!status) {
          playback.stderrTail = [...playback.stderrTail, line.replace(/^st-play: /, "")].slice(-3);
          continue;
        }
        const signature = JSON.stringify({ ...status, rateKbps: 0, rttMs: 0 });
        if (signature === playback.lastStatus || playback.stopping) continue;
        playback.lastStatus = signature;
        this.deps.deliver(preview ? { ...status, copy: false } : status);
      }
      if (lines.length > 4096) lines = lines.slice(-4096);
    });
    proc.stdin!.on("error", () => { /* exiting: its exit says why */ });
    let ended = false;
    const end = (code: number | null, error?: Error) => {
      if (ended) return;
      ended = true;
      close?.();
      if (playback.killTimer) clearTimeout(playback.killTimer);
      this.playbacks.delete(playback.playbackId);
      const failed = !!playback.transferError || (!playback.stopping && (error !== undefined || code !== 0));
      const message = failed ? playback.transferError ?? error?.message ?? playback.stderrTail.at(-1) ?? `st-play exited with code ${code}` : undefined;
      this.deps.deliver({ type: "video_ended", playbackId: playback.playbackId, reason: failed ? "error" : "stopped", ...(message ? { message } : {}) });
    };
    proc.once("error", error => end(null, error));
    proc.once("close", code => end(code));
    return true;
  }

  private write(playback: LocalPlayback, data: string): void {
    try {
      playback.proc.stdin?.write(data, "latin1");
    } catch {
      // Exiting: its exit reports why.
    }
  }

  private stopPlayback(playback: LocalPlayback, transferError?: string): void {
    if (playback.stopping) return;
    playback.transferError = transferError;
    playback.stopping = true;
    this.write(playback, pipeCommand("quit"));
    try { playback.proc.stdin?.end(); } catch { /* already closed */ }
    playback.killTimer = setTimeout(() => {
      try { playback.proc.kill("SIGKILL"); } catch { /* gone */ }
    }, STOP_GRACE_MS);
    playback.killTimer.unref?.();
  }
}

export const localVideoInternalsForTest = {
  resetPlayer(): void { playerChecked = null; },
};
