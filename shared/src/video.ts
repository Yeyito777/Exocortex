/**
 * Video attachment helpers the daemon and clients share: how a duration and
 * a video's description read, and the commands of in-terminal playback
 * (docs/video-attachments.md).
 */

import type { VideoRef } from "./messages";
import type { VideoControlCommand, VideoStatusEvent } from "./protocol";

/** `0:07`, `12:34`, `1:02:03`; under a second, `0.4 s`. */
export function formatVideoDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "--:--";
  if (ms < 1000) return `${(ms / 1000).toFixed(1)} s`;
  const total = Math.floor(ms / 1000);
  const seconds = total % 60;
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3600);
  const ss = String(seconds).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${ss}` : `${minutes}:${ss}`;
}

const CODEC_NAMES: Record<string, string> = {
  h264: "H.264", hevc: "HEVC", vp8: "VP8", vp9: "VP9", av1: "AV1", gif: "GIF", mpeg4: "MPEG-4", prores: "ProRes",
};

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** `0:12, 1920×1080, 30 fps, H.264 with sound, 3.4 MB`: what a model or a caption says about a video. */
export function describeVideo(video: VideoRef): string {
  if (video.mediaType.startsWith("audio/")) {
    return [video.durationMs !== undefined ? formatVideoDuration(video.durationMs) : "unknown length",
      video.codec?.toUpperCase(), formatBytes(video.sizeBytes)].filter(Boolean).join(", ");
  }
  const fps = video.fps && video.fps > 0 ? `${Math.round(video.fps * 100) / 100} fps` : null;
  const codec = video.codec ? CODEC_NAMES[video.codec] ?? video.codec : null;
  const sound = video.hasAudio ? "with sound" : "no sound";
  return [
    video.durationMs !== undefined ? formatVideoDuration(video.durationMs) : "unknown length",
    `${video.width}×${video.height}`,
    fps,
    codec ? `${codec} ${sound}` : sound,
    formatBytes(video.sizeBytes),
  ].filter(Boolean).join(", ");
}

/** A playback's link to the terminal: st-play's flow control starts from it. */
export type VideoPlaybackLink = "local" | "remote";

/** What a client may ask of a playing video (video_control). */
export type VideoControlAction = "pause" | "resume" | "toggle" | "seek" | "skip" | "size" | "volume" | "mute";

// ── st-play --pipe (st's docs/video.md): the daemon and an /ssh TUI's local cache both run it ──

const ESC = "\x1b";
const APC_START = `${ESC}_`;
const ST = `${ESC}\\`;

/**
 * Split st-play's output into whole APCs and the unfinished rest. A chunked
 * transfer (`m=1` until the last chunk) counts as one: nothing may come
 * between its chunks in the terminal. Bytes outside an APC (there should be
 * none) are dropped rather than passed to someone's terminal.
 */
export function takeCompleteApcs(buffer: string): { complete: string; rest: string } {
  let complete = "";
  let group = "";
  let groupStart = -1;
  let restStart = -1;
  let position = 0;
  for (;;) {
    const start = buffer.indexOf(APC_START, position);
    if (start === -1) break;
    const end = buffer.indexOf(ST, start + 2);
    if (end === -1) {
      restStart = start;
      break;
    }
    const apc = buffer.slice(start, end + 2);
    const body = apc.slice(2, -2);
    const separator = body.indexOf(";");
    const controls = (separator === -1 ? body : body.slice(0, separator)).replace(/^G/, "");
    if (groupStart === -1) groupStart = start;
    group += apc;
    position = end + 2;
    if (!controls.split(",").includes("m=1")) {
      complete += group;
      group = "";
      groupStart = -1;
    }
  }
  // An unfinished chunked transfer is sent again whole once it ends.
  if (groupStart !== -1) restStart = groupStart;
  // A trailing ESC may begin the next APC.
  else if (restStart === -1) restStart = buffer.endsWith(ESC) ? buffer.length - 1 : buffer.length;
  return { complete, rest: buffer.slice(restStart) };
}

/** The status line st-play --pipe prints once a second, as a video_status event. */
export function parseStatusLine(line: string, playbackId: string): VideoStatusEvent | null {
  const match = /^status kbps=(\d+) size=(\d+)x(\d+) copy=([01]) rate=(\d+) rtt=([\d.]+)$/.exec(line.trim());
  if (!match) return null;
  return {
    type: "video_status",
    playbackId,
    kbps: Number(match[1]),
    width: Number(match[2]),
    height: Number(match[3]),
    copy: match[4] === "1",
    rateKbps: Number(match[5]),
    rttMs: Math.round(Number(match[6]) * 1000),
  };
}

/** The pipe command a video_control asks for, or null when it is malformed. */
export function controlCommand(command: Pick<VideoControlCommand, "action" | "value" | "width" | "height">): string | null {
  const value = command.value;
  const finite = typeof value === "number" && Number.isFinite(value);
  switch (command.action) {
    case "pause":
    case "resume":
    case "toggle":
      return command.action;
    case "seek":
      return finite && value >= 0 ? `seek ${value.toFixed(3)}` : null;
    case "skip":
      return finite && Math.abs(value) <= 86_400 ? `skip ${value.toFixed(3)}` : null;
    case "volume":
      return finite && value >= 0 && value <= 1 ? `volume ${value.toFixed(3)}` : null;
    case "mute":
      return value === 0 || value === 1 ? `mute ${value}` : null;
    case "size": {
      const { width, height } = command;
      return validVideoSize(width) && validVideoSize(height) ? `size ${width}x${height}` : null;
    }
    default:
      return null;
  }
}

export function validVideoSize(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 16_384;
}

/** A command for st-play --pipe on its stdin. */
export function pipeCommand(text: string): string {
  return `${APC_START}!${text}${ST}`;
}

