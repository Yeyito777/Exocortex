import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ImageRef, VideoRef } from "@exocortex/shared/messages";
import { configDir } from "@exocortex/shared/paths";
import { attachmentsDir, imageIdForBytes, putImageBytes, storedDrawingPath, storedVideoPath } from "./attachments";
import { packChatMedia, restoreChatMedia } from "./chat-transfer-media";

// The daemon test preload provides an isolated config. Only touch our fixture files.
const outside = join(configDir(), "not-an-attachment");
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const poster: ImageRef = { id: imageIdForBytes(png), mediaType: "image/png", sizeBytes: png.length, width: 1, height: 1, name: outside };
const imagePath = join(attachmentsDir(), `${poster.id}.png`);
const mp4 = Buffer.from("\0\0\0\x18ftypisom\0\0\0\0");
const wav = Buffer.from("RIFF\0\0\0\0WAVE");
const media = { [poster.id]: png.toString("base64"), [imageIdForBytes(mp4)]: mp4.toString("base64") };
const paths = new Set([imagePath, outside]);

function playable(bytes = mp4, mediaType: VideoRef["mediaType"] = "video/mp4") {
  const id = imageIdForBytes(bytes);
  const video: VideoRef = { id, mediaType, sizeBytes: bytes.length, width: 1, height: 1, hasAudio: true, path: outside };
  paths.add(storedVideoPath(id, mediaType));
  return { ...poster, video };
}

afterEach(() => {
  for (const path of paths) rmSync(path, { force: true });
});

test("posters, audio and video round-trip once per digest, ignoring filenames and rebinding every path", () => {
  const refs = [poster, playable(), playable(), playable(wav, "audio/wav")];
  putImageBytes(png, poster.mediaType);
  const videoPath = storedVideoPath(imageIdForBytes(mp4), "video/mp4");
  const audioPath = storedVideoPath(imageIdForBytes(wav), "audio/wav");
  writeFileSync(videoPath, mp4);
  writeFileSync(audioPath, wav);
  const packed = packChatMedia(refs);
  expect(packed).toEqual({ ...media, [imageIdForBytes(wav)]: wav.toString("base64") });
  for (const path of [imagePath, videoPath, audioPath]) rmSync(path);
  restoreChatMedia(refs, packed);
  expect(refs.map(ref => ref.video?.path)).toEqual([undefined, videoPath, videoPath, audioPath]);
  expect(existsSync(outside)).toBe(false);
  expect(packChatMedia(refs)).toEqual(packed);
  const inode = statSync(videoPath).ino;
  restoreChatMedia(refs, packed);
  expect(statSync(videoPath).ino).toBe(inode);
});

test("a drawing's copy travels with its picture and no longer follows a file", () => {
  const ansi = Buffer.from("\x1b[31mred");
  const path = storedDrawingPath(imageIdForBytes(ansi));
  paths.add(path);
  const ref: ImageRef = { ...poster, drawing: { id: imageIdForBytes(ansi), sizeBytes: ansi.length, width: 3, height: 1, path: outside, attachedAt: 1 } };
  putImageBytes(png, poster.mediaType);
  writeFileSync(path, ansi);
  const packed = packChatMedia([ref]);
  expect(packed).toEqual({ [poster.id]: media[poster.id], [ref.drawing!.id]: ansi.toString("base64") });
  rmSync(path);
  restoreChatMedia([ref], packed);
  expect(readFileSync(path)).toEqual(ansi);
  expect(ref.drawing!.path).toBe("");
});

test("export reports missing or corrupt stored media and never reads the original path", () => {
  const ref = playable();
  expect(() => packChatMedia([ref])).toThrow(`Missing attachment ${poster.id}`);
  putImageBytes(png, poster.mediaType);
  writeFileSync(outside, mp4);
  expect(() => packChatMedia([ref])).toThrow(`Missing attachment ${ref.video.id}`);
  writeFileSync(storedVideoPath(ref.video.id, ref.video.mediaType), Buffer.alloc(mp4.length));
  expect(() => packChatMedia([ref])).toThrow(`Corrupt attachment ${ref.video.id}`);
});

test("invalid packages fail before writing even the first valid poster", () => {
  const ref = playable();
  const id = ref.video.id;
  expect(() => restoreChatMedia([ref], { [poster.id]: media[poster.id] })).toThrow(`Missing attachment ${id}`);
  expect(() => restoreChatMedia([ref], { ...media, [id]: Buffer.alloc(mp4.length).toString("base64") })).toThrow(/Corrupt/);
  expect(() => restoreChatMedia([ref], { ...media, [id]: media[id] + "!" })).toThrow(/base64/);
  expect(() => restoreChatMedia([ref], { ...media, "../bad": "" })).toThrow(/Unexpected/);
  expect(() => restoreChatMedia([ref, playable(mp4, "audio/mp4")], media)).toThrow(/Conflicting/);
  expect(() => restoreChatMedia([{ ...poster, id: "../bad" }], media)).toThrow(/Invalid attachment ID/);
  expect(() => restoreChatMedia([{ ...poster, mediaType: "image/jpeg" }], { [poster.id]: media[poster.id] })).toThrow(/media type/);
  for (const type of ["audio/wav", "../../bad", "constructor"]) {
    ref.video.mediaType = type as VideoRef["mediaType"];
    expect(() => restoreChatMedia([ref], media)).toThrow(/media type/);
  }
  expect(existsSync(imagePath)).toBe(false);
  expect(ref.video.path).toBe(outside);
});

test("a corrupt or symlinked destination is not replaced and aborts other writes", () => {
  const ref = playable();
  const path = storedVideoPath(ref.video.id, ref.video.mediaType);
  mkdirSync(attachmentsDir(), { recursive: true });
  writeFileSync(path, "old");
  expect(() => restoreChatMedia([ref], media)).toThrow(/Corrupt stored/);
  expect(readFileSync(path, "utf8")).toBe("old");
  rmSync(path);
  symlinkSync(outside, path);
  expect(() => restoreChatMedia([ref], media)).toThrow(/Unsafe attachment/);
  expect(existsSync(outside)).toBe(false);
  expect(existsSync(imagePath)).toBe(false);
});
