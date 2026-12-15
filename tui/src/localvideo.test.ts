import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VideoRef } from "@exocortex/shared/messages";
import type { Command, Event } from "./protocol";
import { LocalVideo, videoDownloadArgs, type LocalVideoDependencies } from "./localvideo";

const ESC = "\x1b";
const apc = (body: string) => `${ESC}_${body}${ESC}\\`;

/** The pipe protocol's shape: query, open on the reply, a status; echoes commands; records its args. */
const FAKE = String.raw`
const args = process.argv.slice(2);
require("node:fs").writeFileSync(require("node:path").join(__dirname, "args.json"), JSON.stringify(args));
const id = args[args.indexOf("--id") + 1];
const out = (s) => process.stdout.write(s);
const apc = (body) => "\x1b_" + body + "\x1b\\";
out(apc("Ga=v,i=" + id + ",k=c"));
let input = "";
process.stdin.on("data", chunk => {
  input += chunk.toString("latin1");
  for (;;) {
    const start = input.indexOf("\x1b_");
    const end = input.indexOf("\x1b\\", start + 2);
    if (start === -1 || end === -1) break;
    const body = input.slice(start + 2, end);
    input = input.slice(end + 2);
    if (body.startsWith("G")) {
      out(apc("Ga=v,i=" + id + ",k=o,q=1;" + btoa("video=h264 width=4 height=2")));
      process.stderr.write("status kbps=900 size=4x2 copy=1 rate=0 rtt=0.001\n");
    } else if (body.startsWith("!")) {
      out(apc("Ga=v,i=" + id + ",k=q;" + btoa("cmd=" + body.slice(1))));
      if (body === "!quit") process.exit(0);
    }
  }
});
process.stdin.on("end", () => process.exit(129));
`;

let dir: string;
let player: string;
let source: string;
let ref: VideoRef;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "exo-localvideo-"));
  writeFileSync(join(dir, "fake.js"), FAKE);
  player = join(dir, "st-play");
  writeFileSync(player, `#!/bin/sh\nexec "${process.execPath}" "${join(dir, "fake.js")}" "$@"\n`);
  chmodSync(player, 0o755);
  const bytes = Buffer.from("pretend this is an mp4");
  source = join(dir, "remote.mp4");
  writeFileSync(source, bytes);
  ref = {
    id: createHash("sha256").update(bytes).digest("hex"), mediaType: "video/mp4", sizeBytes: bytes.length,
    width: 4, height: 2, hasAudio: false, path: "/data/attachments/x.mp4",
  };
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

let live: LocalVideo[] = [];
afterEach(() => {
  for (const item of live) item.stopAll();
  live = [];
});

function harness(options: { alias?: string | null; video?: VideoRef; preview?: LocalVideoDependencies["preview"]; download?: LocalVideoDependencies["download"]; cache?: string } = {}) {
  const events: Event[] = [];
  const daemon: Command[] = [];
  const downloads: string[] = [];
  const cacheDir = options.cache ?? mkdtempSync(join(dir, "cache-"));
  const local = new LocalVideo({
    deliver: event => events.push(event),
    sendDaemon: command => daemon.push(command),
    alias: () => options.alias === undefined ? "whale" : options.alias,
    refFor: videoId => videoId === ref.id ? options.video ?? ref : null,
    preview: options.preview,
    cacheDir,
    player: () => player,
    download: options.download ?? (async (_alias, video, destination) => {
      downloads.push(video.id);
      copyFileSync(source, destination);
    }),
  });
  live.push(local);
  const waitFor = async (what: () => boolean, label: string) => {
    for (let i = 0; i < 300 && !what(); i++) await Bun.sleep(10);
    if (!what()) throw new Error(`timed out waiting for ${label}: ${JSON.stringify(events)}`);
  };
  const output = (playbackId: string) => events
    .filter(event => event.type === "video_output" && event.playbackId === playbackId)
    .map(event => (event as { data: string }).data).join("");
  return { local, events, daemon, downloads, cacheDir, waitFor, output };
}

const play = (playbackId: string): Extract<Command, { type: "video_play" }> => ({
  type: "video_play", playbackId, videoId: ref.id, kittyId: 77, width: 400, height: 200, link: "remote",
});

describe("LocalVideo", () => {
  test("streams an uncached video from the daemon, copies it once the stream is over, then plays the copy here", async () => {
    const { local, events, daemon, downloads, cacheDir, waitFor, output } = harness();
    expect(local.handle(play("s1"))).toBe(false);
    // No download while the stream from the daemon has the link.
    await Bun.sleep(30);
    expect(downloads).toEqual([]);
    expect(local.handle({ type: "video_stop", playbackId: "s1" })).toBe(false);
    await waitFor(() => local.cachedPath(ref) !== null, "the copy");
    expect(downloads).toEqual([ref.id]);
    expect(existsSync(join(cacheDir, `${ref.id}.mp4`))).toBe(true);

    expect(local.handle(play("l1"))).toBe(true);
    await waitFor(() => output("l1").includes("k=c"), "the capability query");
    expect(JSON.parse(readFileSync(join(dir, "args.json"), "utf8"))).toEqual([
      "--pipe", "--id", "77", "--size", "400x200", "--link", "local", "--copy", join(cacheDir, `${ref.id}.mp4`),
    ]);
    expect(local.handle({ type: "video_input", playbackId: "l1", data: apc("Gi=77;OK video=h264") })).toBe(true);
    await waitFor(() => output("l1").includes("k=o"), "the open");
    await waitFor(() => events.some(event => event.type === "video_status"), "a status");
    expect(events.find(event => event.type === "video_status")).toMatchObject({ playbackId: "l1", copy: true, width: 4 });
    expect(local.handle({ type: "video_control", playbackId: "l1", action: "seek", value: 2 })).toBe(true);
    await waitFor(() => output("l1").includes(btoa("cmd=seek 2.000")), "the seek");
    expect(local.handle({ type: "video_stop", playbackId: "l1" })).toBe(true);
    await waitFor(() => events.some(event => event.type === "video_ended"), "the end");
    expect(events.find(event => event.type === "video_ended")).toEqual({ type: "video_ended", playbackId: "l1", reason: "stopped" });
    // The daemon only ever saw nothing: the stream's commands were sent by the caller.
    expect(daemon).toEqual([]);
  });

  test("a stream that played to the end frees the link for the copy", async () => {
    const { local, downloads, waitFor } = harness();
    expect(local.handle(play("s2"))).toBe(false);
    expect(local.handle({ type: "video_input", playbackId: "s2", data: apc("Gi=77;OK seq=4 state=playing pos=1") })).toBe(false);
    await Bun.sleep(20);
    expect(downloads).toEqual([]);
    local.handle({ type: "video_input", playbackId: "s2", data: apc("Gi=77;OK seq=5 state=ended pos=9") });
    await waitFor(() => downloads.length === 1, "the download");
  });

  test("shown videos are copied ahead; a play waits for a small one under way", async () => {
    let release = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { local, daemon, waitFor, output } = harness({
      download: async (_alias, _video, destination) => {
        await gate;
        copyFileSync(source, destination);
      },
    });
    local.prefetch([ref]);
    expect(local.handle(play("w1"))).toBe(true);
    await Bun.sleep(20);
    expect(output("w1")).toBe("");
    release();
    await waitFor(() => output("w1").includes("k=c"), "the local start");
    expect(daemon).toEqual([]);
  });

  test("a copy that doesn't match its id is thrown away and the play streams", async () => {
    let release = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { local, daemon, cacheDir, waitFor } = harness({
      download: async (_alias, _video, destination) => {
        await gate;
        writeFileSync(destination, "pretend this is an mp5");
      },
    });
    local.prefetch([ref]);
    expect(local.handle(play("m1"))).toBe(true);
    release();
    await waitFor(() => daemon.length === 1, "the fallback stream");
    expect(daemon[0]).toMatchObject({ type: "video_play", playbackId: "m1" });
    expect(local.cachedPath(ref)).toBeNull();
    expect(require("node:fs").readdirSync(cacheDir)).toEqual([]);
  });

  test("does nothing with the daemon on this machine", () => {
    const { local, downloads } = harness({ alias: null });
    local.prefetch([ref]);
    expect(local.handle(play("n1"))).toBe(false);
    expect(downloads).toEqual([]);
  });

  test("a dense clip plays while downloading, keeps early seeks and reuses the complete preview", async () => {
    const video = { ...ref, sizeBytes: 40592874, durationMs: 7333 };
    const gate = Promise.withResolvers<void>();
    let fetches = 0;
    const { local, daemon, output, waitFor, cacheDir, events } = harness({
      video,
      preview: async (_alias, item, buffer) => {
        fetches++;
        buffer.append(Buffer.from("64\n" + "x".repeat(32)));
        buffer.checkLead(item.durationMs!);
        await gate.promise;
        buffer.append(Buffer.from("y".repeat(32)));
        return buffer.finish();
      },
    });
    const original = join(cacheDir, `${video.id}.mp4`);
    writeFileSync(original, "");
    truncateSync(original, video.sizeBytes);
    local.prefetch([video]);
    expect(local.handle(play("dense"))).toBe(true);
    local.handle({ type: "video_control", playbackId: "dense", action: "seek", value: 3 });
    await waitFor(() => output("dense").includes("k=c"), "the local query");
    const url = JSON.parse(readFileSync(join(dir, "args.json"), "utf8")).at(-1);
    expect(url).toStartWith("http://127.0.0.1:");
    const range = await fetch(url, { headers: { Range: "bytes=24-39" } });
    expect(range.status).toBe(206);
    expect(range.headers.get("content-range")).toBe("bytes 24-39/64");
    expect(local.cachedPath(video)).toBeNull();
    local.handle({ type: "video_input", playbackId: "dense", data: apc("Gi=77;OK video=h264") });
    await waitFor(() => output("dense").includes(btoa("cmd=seek 3.000")), "the pending seek");
    gate.resolve();
    expect(await range.text()).toBe("xxxxxxxx" + "yyyyyyyy");
    await waitFor(() => local.cachedPath(video) !== null, "the preview");
    expect(events.find(event => event.type === "video_status")).toMatchObject({ copy: false });
    local.handle({ type: "video_stop", playbackId: "dense" });
    await waitFor(() => events.some(event => event.type === "video_ended"), "the end");
    expect(local.handle(play("again"))).toBe(true);
    await waitFor(() => output("again").includes("k=c"), "the cached replay");
    expect(JSON.parse(readFileSync(join(dir, "args.json"), "utf8")).at(-1)).toBe(join(cacheDir, `${ref.id}.preview.mp4`));
    expect(fetches).toBe(1);
    expect(daemon).toEqual([]);
  });

  test("a failed preview falls back once, without losing controls", async () => {
    const video = { ...ref, sizeBytes: 40592874, durationMs: 7333 };
    const { local, daemon, waitFor } = harness({
      video, preview: async () => { throw new Error("encoder unavailable"); },
    });
    expect(local.handle(play("failed"))).toBe(true);
    local.handle({ type: "video_control", playbackId: "failed", action: "toggle" });
    await waitFor(() => daemon.length === 2, "the stream and toggle");
    expect(daemon.map(c => c.type)).toEqual(["video_play", "video_control"]);
    expect(local.cachedPath(video)).toBeNull();
  });

  test("closing during startup cancels play and disconnect aborts the transfer", async () => {
    const video = { ...ref, sizeBytes: 40592874, durationMs: 7333 };
    const aborted = Promise.withResolvers<void>();
    const { local, daemon, events } = harness({
      video, preview: async (_alias, _ref, _buffer, signal) => {
        signal.addEventListener("abort", () => aborted.resolve());
        await aborted.promise;
        throw new Error("aborted");
      },
    });
    expect(local.handle(play("cancel"))).toBe(true);
    expect(local.handle({ type: "video_stop", playbackId: "cancel" })).toBe(true);
    local.stopAll();
    await aborted.promise;
    expect(daemon).toEqual([]);
    expect(events).toEqual([]);
  });

  test("large videos without a known duration are not prefetched", () => {
    const { local, downloads } = harness();
    local.prefetch([{ ...ref, id: "e".repeat(64), sizeBytes: 64 * 1024 * 1024 }]);
    expect(downloads).toEqual([]);
  });
});

test("downloads go through the /ssh master over SFTP, with the path quoted for globs", () => {
  expect(videoDownloadArgs("whale", "/data/a[1].mp4", "/tmp/x", "/run/ssh/whale.sock")).toEqual([
    "-s", "-q", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
    "-o", "ControlMaster=no", "-o", "ControlPath=/run/ssh/whale.sock", "--", "whale:/data/a\\[1\\].mp4", "/tmp/x",
  ]);
  expect(videoDownloadArgs("whale", "/data/a.mp4", "/tmp/x", null)).toContain("ControlPath=none");
  expect(() => videoDownloadArgs("-oProxyCommand=x", "/data/a.mp4", "/tmp/x", null)).toThrow();
  expect(() => videoDownloadArgs("whale", "relative.mp4", "/tmp/x", null)).toThrow();
});
