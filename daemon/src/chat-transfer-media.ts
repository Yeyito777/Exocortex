import { linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { DrawingRef, ImageRef, VideoRef } from "@exocortex/shared/messages";
import { attachmentsDir, findStoredDrawing, findStoredImage, findStoredVideo, imageIdForBytes, isImageId, sniffImage, storedDrawingPath, storedVideoPath } from "./attachments";
import { sniffAudioContainer, sniffVideoContainer } from "./video-attachments";

export type ChatMedia = Record<string, string>;

const DRAWING_TYPE = "text/x-ansi";

type Attachment = { kind: "image"; ref: ImageRef } | { kind: "playable"; ref: VideoRef }
  | { kind: "drawing"; ref: Pick<DrawingRef, "id" | "sizeBytes"> & { mediaType: typeof DRAWING_TYPE } };

function attachments(refs: readonly ImageRef[]) {
  const files = new Map<string, Attachment>();
  function add(file: Attachment) {
    const { ref } = file;
    if (!isImageId(ref?.id)) throw new Error("Invalid attachment ID");
    const previous = files.get(ref.id);
    if (previous && (previous.ref.mediaType !== ref.mediaType || previous.ref.sizeBytes !== ref.sizeBytes ||
      (previous.kind !== file.kind && ref.mediaType !== "image/gif"))) {
      throw new Error(`Conflicting references to attachment ${ref.id}`);
    }
    files.set(ref.id, file);
  }
  for (const ref of refs) {
    add({ kind: "image", ref });
    if (ref.video !== undefined) add({ kind: "playable", ref: ref.video });
    if (ref.drawing !== undefined) add({ kind: "drawing", ref: { id: ref.drawing?.id, sizeBytes: ref.drawing?.sizeBytes, mediaType: DRAWING_TYPE } });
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
  const matches = file.kind === "drawing" || (file.kind === "playable" ? matchesPlayable(bytes, file.ref.mediaType) : sniffImage(bytes)?.mediaType === mediaType);
  if (typeof mediaType !== "string" || !matches) {
    throw new Error(`Invalid media type for attachment ${id}`);
  }
}

function stored(file: Attachment, destination?: string): Buffer | undefined {
  const { id, mediaType } = file.ref;
  const drawing = file.kind === "drawing" && findStoredDrawing(id);
  const source = drawing ? { path: drawing, mediaType } : file.kind === "playable" ? findStoredVideo(id) : file.kind === "image" ? findStoredImage(id) : null;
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
    const path = file.kind === "playable" ? storedVideoPath(id, file.ref.mediaType)
      : file.kind === "drawing" ? storedDrawingPath(id)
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
  for (const { video, drawing } of refs) {
    if (video) video.path = storedVideoPath(video.id, video.mediaType);
    // A file of that name here would be another one: an imported chat shows the copy.
    if (drawing) drawing.path = "";
  }
}
