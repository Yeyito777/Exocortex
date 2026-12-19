import { linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { ImageRef, VideoRef } from "@exocortex/shared/messages";
import { attachmentsDir, findStoredImage, findStoredVideo, imageIdForBytes, isImageId, sniffImage, storedVideoPath } from "./attachments";
import { sniffAudioContainer, sniffVideoContainer } from "./video-attachments";

export type ChatMedia = Record<string, string>;

type Attachment = { playable: false; ref: ImageRef } | { playable: true; ref: VideoRef };

function attachments(refs: readonly ImageRef[]) {
  const files = new Map<string, Attachment>();
  function add(file: Attachment) {
    const { ref } = file;
    if (!isImageId(ref?.id)) throw new Error("Invalid attachment ID");
    const previous = files.get(ref.id);
    if (previous && (previous.ref.mediaType !== ref.mediaType || previous.ref.sizeBytes !== ref.sizeBytes ||
      (previous.playable !== file.playable && ref.mediaType !== "image/gif"))) {
      throw new Error(`Conflicting references to attachment ${ref.id}`);
    }
    files.set(ref.id, file);
  }
  for (const ref of refs) {
    add({ playable: false, ref });
    if (ref.video !== undefined) add({ playable: true, ref: ref.video });
  }
  const dir = files.size && lstatSync(attachmentsDir(), { throwIfNoEntry: false });
  if (dir && !dir.isDirectory()) throw new Error("Unsafe attachment directory");
  return files;
}

function matchesPlayable(bytes: Buffer, type: VideoRef["mediaType"]): boolean {
  const container = sniffVideoContainer(bytes) ?? sniffAudioContainer(bytes);
  if (container === type) return true;
  // storePlayable classifies audio-only streams after probing the container.
  if (type === "audio/mp4") return container === "video/mp4" || container === "video/quicktime";
  if (type === "audio/webm") return container === "video/webm";
  if (type === "audio/x-matroska") return container === "video/x-matroska";
  return type === "audio/aac" && bytes.toString("latin1", 0, 3) === "ID3";
}

function validate(file: Attachment, bytes: Buffer) {
  const { id, sizeBytes, mediaType } = file.ref;
  if (bytes.length !== sizeBytes || imageIdForBytes(bytes) !== id) throw new Error(`Corrupt attachment ${id}`);
  const matches = file.playable ? matchesPlayable(bytes, file.ref.mediaType) : sniffImage(bytes)?.mediaType === mediaType;
  if (typeof mediaType !== "string" || !matches) {
    throw new Error(`Invalid media type for attachment ${id}`);
  }
}

function stored(file: Attachment, destination?: string): Buffer | undefined {
  const { id, mediaType } = file.ref;
  const source = file.playable ? findStoredVideo(id) : findStoredImage(id);
  if (source && source.mediaType !== mediaType) throw new Error(`Wrong stored media type for attachment ${id}`);
  // On restore check even a dangling symlink, which the store's lookup skips.
  const path = source?.path ?? destination;
  if (!path) return;
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile()) throw new Error(`Unsafe attachment ${path}`);
  return readFileSync(path);
}

export function packChatMedia(refs: readonly ImageRef[]): ChatMedia {
  const media: ChatMedia = {};
  for (const [id, file] of attachments(refs)) {
    const bytes = stored(file);
    if (!bytes) throw new Error(`Missing attachment ${id}`);
    validate(file, bytes);
    media[id] = bytes.toString("base64");
  }
  return media;
}

export function restoreChatMedia(refs: readonly ImageRef[], media: ChatMedia): void {
  const files = attachments(refs);
  if (!media || typeof media !== "object" || Array.isArray(media)) throw new Error("Invalid chat media");
  for (const id of Object.keys(media)) if (!files.has(id)) throw new Error(`Unexpected attachment ${id}`);
  const pending = new Map<string, Buffer>();
  for (const [id, file] of files) {
    if (!Object.hasOwn(media, id)) throw new Error(`Missing attachment ${id}`);
    const data = media[id];
    if (typeof data !== "string") throw new Error(`Invalid attachment data for ${id}`);
    const bytes = Buffer.from(data, "base64");
    if (bytes.toString("base64") !== data) throw new Error(`Invalid base64 for attachment ${id}`);
    validate(file, bytes);
    const path = file.playable ? storedVideoPath(id, file.ref.mediaType)
      : join(attachmentsDir(), `${id}.${file.ref.mediaType === "image/jpeg" ? "jpg" : file.ref.mediaType.slice(6)}`);
    const existing = stored(file, path);
    if (!existing) pending.set(path, bytes);
    else if (!existing.equals(bytes)) throw new Error(`Corrupt stored attachment ${id}`);
  }

  // Publish complete files only, without replacing a concurrent writer's file.
  if (pending.size) {
    mkdirSync(attachmentsDir(), { recursive: true, mode: 0o700 });
    const stage = mkdtempSync(join(attachmentsDir(), ".import-"));
    try {
      for (const [path, bytes] of pending) writeFileSync(join(stage, basename(path)), bytes, { mode: 0o600, flag: "wx" });
      for (const path of pending.keys()) linkSync(join(stage, basename(path)), path);
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }
  for (const { video } of refs) if (video) video.path = storedVideoPath(video.id, video.mediaType);
}
