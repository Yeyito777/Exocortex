/**
 * Plays stored videos in a client's terminal (docs/video-attachments.md).
 *
 * Each playback is one `st-play --pipe` on this host: it transcodes the file
 * to H.264 + AAC, adapts the bitrate and resolution to the measured link and
 * keeps the bytes in flight small (st's docs/video.md). Its stdout goes to
 * the client as `video_output` (whole APCs only, so the client can write each
 * event between its own frames); the client relays its terminal's replies
 * back (`video_input`), which are the acknowledgements st-play's flow control
 * runs on, so it measures every link between here and the terminal: the
 * daemon socket, an SSH proxy, the client's PTY.
 */

import { job } from "./freeze-monitor";
import type { Subprocess } from "bun";
import type { ConnectedClient } from "./server";
import type { Event, VideoControlCommand, VideoPlayCommand } from "./protocol";
import { controlCommand, parseStatusLine, pipeCommand, takeCompleteApcs, validVideoSize as validSize } from "@exocortex/shared/video";
import { findStoredVideo, isImageId } from "./attachments";
import { statSync } from "node:fs";
import { log } from "./log";

/** st allows four open videos per terminal; one client rarely needs more than one. */
export const MAX_PLAYBACKS_PER_CLIENT = 2;
const MAX_PLAYBACKS = 8;
const MAX_INPUT_CHARS = 256 * 1024;
const STOP_GRACE_MS = 1_500;
const PLAYBACK_ID = /^[A-Za-z0-9_-]{1,64}$/;

export { controlCommand, parseStatusLine, takeCompleteApcs } from "@exocortex/shared/video";

let stPlayChecked: { key: string; linkRate: boolean } | null = null;

/**
 * The st-play this host plays with: $EXOCORTEX_ST_PLAY or the one on PATH,
 * as long as it has --pipe (st after Oct 29 2026). Only a usable one is
 * remembered (by path and mtime), so installing st-play needs no daemon
 * restart. `linkRate`: it takes --link-rate (st after Dec 7 2026).
 */
export function stPlayPath(): { path: string | null; reason: string; linkRate?: boolean } {
  const path = process.env.EXOCORTEX_ST_PLAY || Bun.which("st-play") || Bun.which("st-play", { PATH: "/usr/local/bin:/opt/homebrew/bin" });
  if (!path) return { path: null, reason: "video playback needs st-play (from st) on the daemon's host" };
  let key = path;
  try { key = `${path}:${statSync(path).mtimeMs}`; } catch { /* checked below */ }
  if (stPlayChecked?.key === key) return { path, reason: "", linkRate: stPlayChecked.linkRate };
  const help = job("start and wait for st-play", () => Bun.spawnSync([path, "--help"], { stdout: "pipe", stderr: "pipe", timeout: 5_000 }));
  const text = help.stdout.toString();
  if (!text.includes("--pipe")) return { path: null, reason: `${path} is too old to play in Exocortex (no --pipe): update st` };
  stPlayChecked = { key, linkRate: text.includes("--link-rate") };
  return { path, reason: "", linkRate: stPlayChecked.linkRate };
}

/**
 * The link rate the last remote playback measured (wire kbps), so the next
 * one starts near it instead of st-play's cautious guess: a short clip is
 * sent whole before the link is measured, at whatever quality the guess
 * affords. Remote clients are almost always the same machine; a wrong
 * guess only costs the first seconds (st-play's window never trusts it
 * beyond what actually gets through).
 */
const LINK_RATE_TTL_MS = 6 * 60 * 60 * 1000;
let remoteLinkRate: { kbps: number; at: number } | null = null;

export function rememberLinkRate(kbps: number, at = Date.now()): void {
  if (Number.isFinite(kbps) && kbps >= 200) remoteLinkRate = { kbps: Math.min(kbps, 100_000), at };
}

/** The --link-rate to start a remote playback with, if one was measured lately. */
export function linkRateHint(at = Date.now()): number | null {
  if (!remoteLinkRate || at - remoteLinkRate.at > LINK_RATE_TTL_MS) return null;
  return Math.round(remoteLinkRate.kbps * 0.8);
}

export const videoPlaybackInternalsForTest = {
  resetStPlay(): void { stPlayChecked = null; },
  resetLinkRate(): void { remoteLinkRate = null; },
};

interface Playback {
  key: string;
  playbackId: string;
  client: ConnectedClient;
  proc: Subprocess<"pipe", "pipe", "pipe">;
  stopping: boolean;
  stderrTail: string[];
  lastStatus: string;
  remote: boolean;
  killTimer: ReturnType<typeof setTimeout> | null;
}

export interface VideoPlaybackHost {
  sendTo(client: ConnectedClient, event: Event): void;
  onClientClosed?: (listener: (client: ConnectedClient) => void) => () => void;
}

export class VideoPlayback {
  private readonly playbacks = new Map<string, Playback>();
  private readonly stopClose: () => void;

  constructor(private readonly host: VideoPlaybackHost) {
    this.stopClose = host.onClientClosed?.(client => this.stopClient(client)) ?? (() => {});
  }

  private key(client: ConnectedClient, playbackId: string): string {
    return `${client.id}:${playbackId}`;
  }

  private ended(client: ConnectedClient, playbackId: string, reason: "stopped" | "error", message?: string): void {
    this.host.sendTo(client, { type: "video_ended", playbackId, reason, ...(message ? { message } : {}) });
  }

  play(client: ConnectedClient, command: VideoPlayCommand): void {
    const { playbackId } = command;
    if (typeof playbackId !== "string" || !PLAYBACK_ID.test(playbackId)) {
      this.host.sendTo(client, { type: "error", message: "video_play: invalid playbackId" });
      return;
    }
    const fail = (message: string) => this.ended(client, playbackId, "error", message);
    if (this.playbacks.has(this.key(client, playbackId))) return fail("that playback is already running");
    if (!isImageId(command.videoId)) return fail("invalid video id");
    if (!Number.isSafeInteger(command.kittyId) || command.kittyId < 1 || command.kittyId > 0xffffffff) return fail("invalid kittyId");
    if (!validSize(command.width) || !validSize(command.height)) return fail("invalid size");
    if (command.link !== "local" && command.link !== "remote") return fail("invalid link");
    if (command.startMs !== undefined && !(Number.isFinite(command.startMs) && command.startMs >= 0)) return fail("invalid start");
    if (command.volume !== undefined && !(Number.isFinite(command.volume) && command.volume >= 0 && command.volume <= 1)) return fail("invalid volume");
    const mine = [...this.playbacks.values()].filter(playback => playback.client === client).length;
    if (mine >= MAX_PLAYBACKS_PER_CLIENT || this.playbacks.size >= MAX_PLAYBACKS) return fail("too many videos are playing");
    const stored = findStoredVideo(command.videoId);
    if (!stored) return fail("video not found on the daemon's host");
    const player = stPlayPath();
    if (!player.path) return fail(player.reason);

    const args = [
      player.path, "--pipe", "--id", String(command.kittyId),
      "--size", `${command.width}x${command.height}`, "--link", command.link, "--copy",
      // A remote stream needs enough lead to ride out a brief uplink dip.
      ...(command.link === "remote" && !stored.mediaType.startsWith("audio/") ? ["--prebuffer", "1200"] : []),
      ...(command.link === "remote" && player.linkRate && linkRateHint() ? ["--link-rate", String(linkRateHint())] : []),
      ...(command.startMs ? ["--start", (command.startMs / 1000).toFixed(3)] : []),
      ...(command.volume !== undefined ? ["--volume", command.volume.toFixed(3)] : []),
      stored.path,
    ];
    let proc: Subprocess<"pipe", "pipe", "pipe">;
    try {
      proc = job("start st-play", () => Bun.spawn(args, { stdin: "pipe", stdout: "pipe", stderr: "pipe" }));
    } catch (error) {
      return fail(`could not start st-play: ${error instanceof Error ? error.message : String(error)}`);
    }
    const playback: Playback = {
      key: this.key(client, playbackId), playbackId, client, proc,
      stopping: false, stderrTail: [], lastStatus: "", remote: command.link === "remote", killTimer: null,
    };
    this.playbacks.set(playback.key, playback);
    log("info", `video: ${client.id} playing ${command.videoId.slice(0, 12)} as ${playbackId} (${command.width}x${command.height}, ${command.link}, pid ${proc.pid})`);
    void this.pumpOutput(playback);
    void this.pumpStatus(playback);
    void proc.exited.then(code => this.exited(playback, code));
  }

  input(client: ConnectedClient, playbackId: string, data: unknown): void {
    const playback = this.playbacks.get(this.key(client, playbackId));
    if (!playback || playback.stopping || typeof data !== "string" || data.length === 0 || data.length > MAX_INPUT_CHARS) return;
    this.write(playback, data);
  }

  control(client: ConnectedClient, command: VideoControlCommand): void {
    const playback = this.playbacks.get(this.key(client, command.playbackId));
    if (!playback || playback.stopping) return;
    const text = controlCommand(command);
    if (!text) {
      this.host.sendTo(client, { type: "error", message: `video_control: invalid ${String(command.action)}` });
      return;
    }
    this.write(playback, pipeCommand(text));
  }

  stop(client: ConnectedClient, playbackId: string): void {
    const playback = this.playbacks.get(this.key(client, playbackId));
    if (playback) this.stopPlayback(playback, false);
  }

  /** Every playback of a client that went away. */
  stopClient(client: ConnectedClient): void {
    for (const playback of [...this.playbacks.values()]) {
      if (playback.client === client) this.stopPlayback(playback, true);
    }
  }

  /** Stop everything (daemon shutdown). */
  dispose(): void {
    this.stopClose();
    for (const playback of [...this.playbacks.values()]) this.stopPlayback(playback, true);
  }

  activeCount(): number {
    return this.playbacks.size;
  }

  private write(playback: Playback, data: string): void {
    try {
      playback.proc.stdin.write(data);
      void playback.proc.stdin.flush();
    } catch {
      // Exiting: its exit reports why.
    }
  }

  private stopPlayback(playback: Playback, now: boolean): void {
    if (playback.stopping && !now) return;
    playback.stopping = true;
    if (now) {
      playback.proc.kill("SIGTERM");
    } else {
      this.write(playback, pipeCommand("quit"));
      try { void playback.proc.stdin.end(); } catch { /* already closed */ }
    }
    playback.killTimer ??= setTimeout(() => {
      try { playback.proc.kill("SIGKILL"); } catch { /* gone */ }
    }, STOP_GRACE_MS);
    playback.killTimer.unref?.();
  }

  private async pumpOutput(playback: Playback): Promise<void> {
    const decoder = new TextDecoder();
    let pending = "";
    try {
      for await (const chunk of playback.proc.stdout) {
        pending += decoder.decode(chunk, { stream: true });
        const { complete, rest } = takeCompleteApcs(pending);
        pending = rest;
        if (complete && !playback.stopping) {
          this.host.sendTo(playback.client, { type: "video_output", playbackId: playback.playbackId, data: complete });
        }
      }
    } catch {
      // The process went away; exited() reports it.
    }
  }

  private async pumpStatus(playback: Playback): Promise<void> {
    const decoder = new TextDecoder();
    let pending = "";
    try {
      for await (const chunk of playback.proc.stderr) {
        pending += decoder.decode(chunk, { stream: true });
        let newline: number;
        while ((newline = pending.indexOf("\n")) !== -1) {
          const line = pending.slice(0, newline).trim();
          pending = pending.slice(newline + 1);
          if (!line) continue;
          const status = parseStatusLine(line, playback.playbackId);
          if (!status) {
            playback.stderrTail = [...playback.stderrTail, line.replace(/^st-play: /, "")].slice(-3);
            continue;
          }
          if (playback.remote && status.type === "video_status" && status.rttMs > 0) rememberLinkRate(status.rateKbps);
          const signature = JSON.stringify({ ...status, rateKbps: 0, rttMs: 0 });
          if (signature === playback.lastStatus || playback.stopping) continue;
          playback.lastStatus = signature;
          this.host.sendTo(playback.client, status);
        }
        if (pending.length > 4096) pending = pending.slice(-4096);
      }
    } catch {
      // As above.
    }
  }

  private exited(playback: Playback, code: number): void {
    if (playback.killTimer) clearTimeout(playback.killTimer);
    this.playbacks.delete(playback.key);
    const failed = !playback.stopping && code !== 0;
    const message = failed ? playback.stderrTail.at(-1) ?? `st-play exited with code ${code}` : undefined;
    if (failed) log("warn", `video: ${playback.playbackId} failed: ${message}`);
    this.ended(playback.client, playback.playbackId, failed ? "error" : "stopped", message);
  }
}
