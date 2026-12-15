import { expect, test } from "bun:test";
import { needsPreview, previewScript, PreviewBuffer } from "./video-preview";
import type { VideoRef } from "@exocortex/shared/messages";

const id = "e".repeat(64);
const clip: VideoRef = {
  id, path: `/data/attachments/${id}.mp4`, sizeBytes: 40592874, durationMs: 7333,
  width: 1440, height: 928, hasAudio: false, mediaType: "video/mp4",
};

test("only short, high bitrate video warrants a preview", () => {
  expect(needsPreview(clip)).toBe(true);
  expect(needsPreview({ ...clip, sizeBytes: 2_000_000 })).toBe(false);
  expect(needsPreview({ ...clip, durationMs: 31_000 })).toBe(false);
  expect(needsPreview({ ...clip, mediaType: "audio/wav" })).toBe(false);
});

test("the preview encoder only accepts a matching attachment path", () => {
  expect(() => previewScript({ ...clip, path: "/data/a.mp4" })).toThrow();
  expect(() => previewScript({ ...clip, id: "f".repeat(64) })).toThrow();
  expect(() => previewScript({ ...clip, path: clip.path + ";id" })).toThrow();
  expect(previewScript({ ...clip, path: "/one's files" + clip.path })).toContain("one'\\''s files");
});

test("reject truncated, oversized and overlong previews before caching", () => {
  const buffer = new PreviewBuffer();
  buffer.append(Buffer.from("6"));
  buffer.append(Buffer.from("4\nx"));
  expect(() => buffer.finish()).toThrow();
  expect(() => buffer.append(Buffer.alloc(64))).toThrow();
  expect(() => new PreviewBuffer().append(Buffer.from("100000000\n"))).toThrow();
});
