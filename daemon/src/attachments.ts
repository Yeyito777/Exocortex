/**
 * Daemon-managed image storage for images shown in conversation history.
 *
 * Model-attached images (the attach tool) are copied into a content-addressed
 * store under the instance data directory, so history never depends on the
 * live filesystem: `<dataDir>/attachments/<sha256>.<ext>`. Large inputs are
 * downscaled once on the way in, which bounds storage and preview work.
 *
 * Clients never receive the stored bytes directly. They ask for a preview
 * (`get_image`): a PNG bounded to the pixels they will draw, or raw RGBA at
 * an exact size for character-cell fallbacks. Previews are produced by
 * ImageMagick and kept in a small in-memory LRU backed by a bounded disk
 * cache (`attachments/previews/`), so a daemon restart does not redo them.
 */

import { runCommand } from "./commands";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { mkdir, readdir, readFile, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { dataDir } from "@exocortex/shared/paths";
import { job } from "./freeze-monitor";
import type { ImageMediaType, ImageRef, VideoRef } from "./messages";
import { imageIdForBytes, sniffImage } from "@exocortex/shared/image-sniff";

export { imageIdForBytes, sniffImage, type SniffedImage } from "@exocortex/shared/image-sniff";

/** Largest file the attach tool reads. */
export const MAX_ATTACH_INPUT_BYTES = 32 * 1024 * 1024;
/** Stored images are downscaled to fit this box... */
export const MAX_STORED_DIMENSION = 4096;
/** ...and re-encoded when larger than this. */
export const MAX_STORED_BYTES = 8 * 1024 * 1024;
/** Upper bound for any preview a client may request. */
export const MAX_PREVIEW_DIMENSION = 4096;
/** rgba previews are for character cells: a few hundred pixels at most. */
export const MAX_RGBA_PREVIEW_PIXELS = 512 * 512;
const PREVIEW_CACHE_BYTES = 64 * 1024 * 1024;
const PREVIEW_DISK_CACHE_BYTES = 256 * 1024 * 1024;
const PREVIEW_DISK_PRUNE_EVERY = 64;
const MAGICK_TIMEOUT_MS = 30_000;

const IMAGE_ID_PATTERN = /^[0-9a-f]{64}$/;

const EXTENSIONS: Record<ImageMediaType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

export function attachmentsDir(): string {
  return join(dataDir(), "attachments");
}

export function isImageId(value: unknown): value is string {
  return typeof value === "string" && IMAGE_ID_PATTERN.test(value);
}

// ── ImageMagick ────────────────────────────────────────────────────

let activeMagick = 0;
const magickWaiters: Array<() => void> = [];
const MAX_CONCURRENT_MAGICK = 2;

async function withMagickSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeMagick >= MAX_CONCURRENT_MAGICK) await new Promise<void>(resolve => magickWaiters.push(resolve));
  activeMagick++;
  try {
    return await fn();
  } finally {
    activeMagick--;
    magickWaiters.shift()?.();
  }
}

/** Run `magick <args>` with `input` on stdin; resolves with stdout. */
export function runMagick(args: string[], input: Uint8Array): Promise<Buffer> {
  return withMagickSlot(async () => {
    // One thread: more save no time on images this size, and wait for each other on a busy machine.
    const env = { ...process.env, MAGICK_THREAD_LIMIT: "1" };
    const result = await runCommand(["magick", ...args], { env, stdin: input, timeoutMs: MAGICK_TIMEOUT_MS, killSignal: "SIGKILL" }).catch(error => {
      throw new Error(`ImageMagick is required to process images: ${error instanceof Error ? error.message : String(error)}`);
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString().trim().split("\n")[0] || `ImageMagick exited with code ${result.exitCode}`);
    return result.stdout;
  });
}

/** Input spec for magick reading the first frame of `mediaType` from stdin. */
function magickInput(mediaType: ImageMediaType): string {
  return `${EXTENSIONS[mediaType] === "jpg" ? "jpeg" : EXTENSIONS[mediaType]}:-[0]`;
}

// ── Store ──────────────────────────────────────────────────────────

export interface StoredImage {
  path: string;
  mediaType: ImageMediaType;
}

function storedPath(id: string, mediaType: ImageMediaType): string {
  return join(attachmentsDir(), `${id}.${EXTENSIONS[mediaType]}`);
}

const PLAYABLE_EXTENSIONS: Record<VideoRef["mediaType"], string> = {
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/wav": "wav",
  "audio/flac": "flac",
  "audio/ogg": "ogg",
  "audio/aac": "aac",
  "audio/webm": "weba",
  "audio/x-matroska": "mka",
  "audio/aiff": "aiff",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "video/x-matroska": "mkv",
  "image/gif": "gif",
};

/** Where a stored video or audio file lives (video-attachments.ts puts it there). */
export function storedVideoPath(id: string, mediaType: VideoRef["mediaType"]): string {
  return join(attachmentsDir(), `${id}.${PLAYABLE_EXTENSIONS[mediaType]}`);
}

/** Locate a stored video or audio file by id. */
export function findStoredVideo(id: string): { path: string; mediaType: VideoRef["mediaType"] } | null {
  if (!isImageId(id)) return null;
  for (const mediaType of Object.keys(PLAYABLE_EXTENSIONS) as VideoRef["mediaType"][]) {
    const path = storedVideoPath(id, mediaType);
    if (existsSync(path)) return { path, mediaType };
  }
  return null;
}

/** Where the copy of an attached .ansi drawing lives (drawing-attachments.ts puts it there). */
export function storedDrawingPath(id: string): string {
  return join(attachmentsDir(), `${id}.ansi`);
}

export function findStoredDrawing(id: string): string | null {
  const path = isImageId(id) ? storedDrawingPath(id) : null;
  return path && existsSync(path) ? path : null;
}

/** Locate a stored image by id. */
export function findStoredImage(id: string): StoredImage | null {
  if (!isImageId(id)) return null;
  for (const mediaType of Object.keys(EXTENSIONS) as ImageMediaType[]) {
    const path = storedPath(id, mediaType);
    if (existsSync(path)) return { path, mediaType };
  }
  return null;
}

/** Write bytes into the content-addressed store (idempotent). */
export async function storeImageBytes(bytes: Buffer, mediaType: ImageMediaType): Promise<string> {
  const id = imageIdForBytes(bytes);
  const path = storedPath(id, mediaType);
  if (existsSync(path)) return id;
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await mkdir(attachmentsDir(), { recursive: true, mode: 0o700 });
  await writeFile(temp, bytes, { mode: 0o600 });
  await rename(temp, path);
  return id;
}

/** storeImageBytes for code that cannot wait: the main thread does, for the disk. */
export function putImageBytes(bytes: Buffer, mediaType: ImageMediaType): string {
  const id = imageIdForBytes(bytes);
  const path = storedPath(id, mediaType);
  if (!existsSync(path)) {
    mkdirSync(attachmentsDir(), { recursive: true, mode: 0o700 });
    const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
    job("store image", () => {
      writeFileSync(temp, bytes, { mode: 0o600 });
      renameSync(temp, path);
    });
  }
  return id;
}

/**
 * Copy one local image file into the store and describe it. Images above the
 * stored size bounds are downscaled (PNG stays PNG, others become JPEG).
 */
export async function storeImageFile(path: string, name = basename(path)): Promise<ImageRef> {
  const file = await stat(path);
  if (!file.isFile()) throw new Error("not a regular file");
  if (file.size === 0) throw new Error("file is empty");
  if (file.size > MAX_ATTACH_INPUT_BYTES) {
    throw new Error(`file is ${(file.size / 1024 / 1024).toFixed(1)} MB; the limit is ${MAX_ATTACH_INPUT_BYTES / 1024 / 1024} MB`);
  }
  let bytes: Buffer = await readFile(path);
  let sniffed = sniffImage(bytes);
  if (!sniffed) throw new Error("not a PNG, JPEG, GIF, or WebP image");

  const oversized = sniffed.width > MAX_STORED_DIMENSION || sniffed.height > MAX_STORED_DIMENSION;
  if (oversized || bytes.length > MAX_STORED_BYTES) {
    const output = sniffed.mediaType === "image/png" ? "png" : "jpeg";
    const resized = await runMagick([
      magickInput(sniffed.mediaType), "-auto-orient",
      "-resize", `${MAX_STORED_DIMENSION}x${MAX_STORED_DIMENSION}>`,
      ...(output === "jpeg" ? ["-quality", "88"] : []),
      "-strip", `${output}:-`,
    ], bytes);
    const resniffed = sniffImage(resized);
    if (!resniffed) throw new Error("image could not be converted");
    if (resized.length > MAX_STORED_BYTES && output === "png") {
      const jpeg = await runMagick(["png:-", "-background", "white", "-flatten", "-quality", "88", "jpeg:-"], resized);
      const jpegSniffed = sniffImage(jpeg);
      if (!jpegSniffed) throw new Error("image could not be converted");
      bytes = jpeg;
      sniffed = jpegSniffed;
    } else {
      bytes = resized;
      sniffed = resniffed;
    }
  } else {
    // Decode once so a truncated or hostile file is rejected at attach time
    // rather than surfacing later as a broken preview.
    await runMagick([magickInput(sniffed.mediaType), "-format", "%w", "info:-"], bytes);
  }

  const id = await storeImageBytes(bytes, sniffed.mediaType);
  return {
    id,
    mediaType: sniffed.mediaType,
    width: sniffed.width,
    height: sniffed.height,
    sizeBytes: bytes.length,
    ...(name ? { name: name.slice(0, 200) } : {}),
  };
}

/** Where the stored image of a picture is, whatever it is a picture of. */
export function storedImagePath(ref: ImageRef): string {
  return storedPath(ref.id, ref.mediaType);
}

/** Copy stored attachments referenced by an export into `destination`. */
export function copyStoredImages(ids: Iterable<string>, destination: string): string[] {
  const copied: string[] = [];
  for (const id of new Set(ids)) {
    const stored = findStoredImage(id)?.path ?? findStoredVideo(id)?.path ?? findStoredDrawing(id);
    if (!stored) continue;
    mkdirSync(destination, { recursive: true, mode: 0o700 });
    const target = join(destination, basename(stored));
    copyFileSync(stored, target);
    copied.push(basename(stored));
  }
  return copied;
}

// ── Previews ───────────────────────────────────────────────────────

export interface ImagePreviewRequest {
  format: "png" | "rgba";
  width: number;
  height: number;
  /**
   * A history thumbnail: quantized to 256 colours, which keeps screenshots
   * looking the same at a quarter of the bytes. The full-size viewer asks
   * without it and gets exact colours.
   */
  purpose?: "thumbnail";
  /**
   * The client turns a JPEG into PNG itself: a JPEG source's full-size
   * preview stays JPEG (the original when it nearly fits), a fifth of a PNG's
   * bytes on a slow link.
   */
  jpeg?: boolean;
}

export interface ImagePreview {
  format: "png" | "rgba" | "jpeg";
  width: number;
  height: number;
  data: Buffer;
}

const previewCache = new Map<string, ImagePreview>();
let previewCacheBytes = 0;
let previewDiskWrites = 0;
/** One at a time. */
let previewWrites: Promise<void> = Promise.resolve();

function previewKey(id: string, request: ImagePreviewRequest): string {
  // "-thumb2": thumbnails cached before were transparent for grey images (PaletteAlpha).
  return `${id}-${request.format}-${request.width}x${request.height}${request.purpose === "thumbnail" ? "-thumb2" : wantsJpeg(request) ? "-jpeg" : ""}`;
}

function wantsJpeg(request: ImagePreviewRequest): boolean {
  return request.format === "png" && request.purpose !== "thumbnail" && request.jpeg === true;
}

/**
 * A source this close to the box goes as it is: the terminal scales it the
 * last few pixels. Shrinking a 1920 px screenshot to a 1918 px box only blurs
 * its text and re-encodes it bigger.
 */
const NEAR_FIT = 1.25;

function nearlyFits(source: { width: number; height: number }, request: ImagePreviewRequest): boolean {
  return source.width <= request.width * NEAR_FIT && source.height <= request.height * NEAR_FIT;
}

/**
 * Previews are deterministic in (image, request), so they are also kept on
 * disk: a restarted daemon serves them without running ImageMagick again.
 */
function previewDiskDir(): string {
  return join(attachmentsDir(), "previews");
}

function previewDiskPath(key: string): string {
  return join(previewDiskDir(), key);
}

function rememberPreview(key: string, preview: ImagePreview): void {
  const previous = previewCache.get(key);
  if (previous) previewCacheBytes -= previous.data.length;
  previewCache.delete(key);
  previewCache.set(key, preview);
  previewCacheBytes += preview.data.length;
  for (const [oldKey, old] of previewCache) {
    if (previewCacheBytes <= PREVIEW_CACHE_BYTES) break;
    previewCache.delete(oldKey);
    previewCacheBytes -= old.data.length;
  }
}

function readPreviewFromDisk(key: string, request: ImagePreviewRequest): ImagePreview | null {
  const path = previewDiskPath(key);
  let data: Buffer;
  try {
    data = job("read image preview", () => readFileSync(path));
    const now = new Date();
    void utimes(path, now, now).catch(() => {});
  } catch {
    return null;
  }
  if (request.format === "rgba") {
    return data.length === request.width * request.height * 4
      ? { format: "rgba", width: request.width, height: request.height, data }
      : null;
  }
  const sniffed = sniffImage(data);
  if (sniffed?.mediaType === "image/jpeg" && wantsJpeg(request)) return { format: "jpeg", width: sniffed.width, height: sniffed.height, data };
  return sniffed?.mediaType === "image/png" ? { format: "png", width: sniffed.width, height: sniffed.height, data } : null;
}

async function writePreviewToDisk(key: string, preview: ImagePreview): Promise<void> {
  try {
    await mkdir(previewDiskDir(), { recursive: true, mode: 0o700 });
    const path = previewDiskPath(key);
    const nth = ++previewDiskWrites;
    const temp = `${path}.${process.pid}.${nth}.tmp`;
    await writeFile(temp, preview.data, { mode: 0o600 });
    await rename(temp, path);
    if (nth % PREVIEW_DISK_PRUNE_EVERY === 1) await prunePreviewDisk();
  } catch {
    // The disk copy only saves work after a restart.
  }
}

/** Drop the least recently used disk previews beyond the budget. */
async function prunePreviewDisk(): Promise<void> {
  const dir = previewDiskDir();
  const files: Array<{ path: string; size: number; mtime: number }> = [];
  for (const name of await readdir(dir)) {
    const file = await stat(join(dir, name)).catch(() => null);
    if (file?.isFile()) files.push({ path: join(dir, name), size: file.size, mtime: file.mtimeMs });
  }
  let total = files.reduce((sum, file) => sum + file.size, 0);
  if (total <= PREVIEW_DISK_CACHE_BYTES) return;
  files.sort((a, b) => a.mtime - b.mtime);
  for (const file of files) {
    if (total <= PREVIEW_DISK_CACHE_BYTES * 0.75) break;
    try {
      await unlink(file.path);
      total -= file.size;
    } catch {
      // Gone already.
    }
  }
}

/** A preview already rendered (in memory or on disk), without touching the image itself. */
export function cachedImagePreview(id: string, request: ImagePreviewRequest): ImagePreview | null {
  const key = previewKey(id, request);
  const cached = previewCache.get(key);
  if (cached) {
    previewCache.delete(key);
    previewCache.set(key, cached);
    return cached;
  }
  const disk = readPreviewFromDisk(key, request);
  if (disk) rememberPreview(key, disk);
  return disk;
}

export function validatePreviewRequest(request: ImagePreviewRequest): string | null {
  if (request.format !== "png" && request.format !== "rgba") return "format must be png or rgba";
  const { width, height } = request;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) return "width and height must be positive integers";
  if (width > MAX_PREVIEW_DIMENSION || height > MAX_PREVIEW_DIMENSION) return `width and height must be at most ${MAX_PREVIEW_DIMENSION}`;
  if (request.format === "rgba" && width * height > MAX_RGBA_PREVIEW_PIXELS) return "rgba previews are limited to 512×512 pixels";
  if (request.purpose !== undefined && request.purpose !== "thumbnail") return "purpose must be thumbnail";
  if (request.jpeg !== undefined && typeof request.jpeg !== "boolean") return "jpeg must be a boolean";
  return null;
}

/**
 * Render a preview of `source`. PNG previews fit within the requested box and
 * are never upscaled; RGBA previews are exactly the requested size.
 */
export async function renderImagePreview(
  id: string,
  source: { bytes: Buffer; mediaType: ImageMediaType },
  request: ImagePreviewRequest,
): Promise<ImagePreview> {
  const key = previewKey(id, request);
  const cached = cachedImagePreview(id, request);
  if (cached) return cached;

  const sniffed = sniffImage(source.bytes);
  let preview: ImagePreview;
  if (wantsJpeg(request) && source.mediaType === "image/jpeg" && sniffed) {
    if (nearlyFits(sniffed, request)) {
      preview = { format: "jpeg", width: sniffed.width, height: sniffed.height, data: source.bytes };
    } else {
      const data = await runMagick([
        magickInput(source.mediaType), "-auto-orient",
        "-resize", `${request.width}x${request.height}>`,
        // Full colour resolution: chroma subsampling smears coloured text.
        "-quality", "95", "-sampling-factor", "4:4:4", "-strip", "jpeg:-",
      ], source.bytes);
      const out = sniffImage(data);
      if (!out || out.mediaType !== "image/jpeg") throw new Error("preview conversion produced no JPEG");
      preview = { format: "jpeg", width: out.width, height: out.height, data };
    }
  } else if (request.format === "png") {
    const fits = sniffed && sniffed.width <= request.width && sniffed.height <= request.height;
    const thumbnail = request.purpose === "thumbnail";
    if (sniffed && nearlyFits(sniffed, request) && source.mediaType === "image/png" && !thumbnail) {
      preview = { format: "png", width: sniffed.width, height: sniffed.height, data: source.bytes };
    } else {
      const data = await runMagick([
        magickInput(source.mediaType), "-auto-orient",
        "-resize", `${request.width}x${request.height}>`,
        // 256 colours at 8 bits make the encoder pick an indexed PNG (partial alpha kept).
        // Never `-type PaletteAlpha`: it writes greyscale images almost fully transparent.
        ...(thumbnail ? ["-colors", "256", "-depth", "8"] : []),
        "-strip", "png:-",
      ], source.bytes);
      const out = sniffImage(data);
      if (!out) throw new Error("preview conversion produced no PNG");
      preview = { format: "png", width: out.width, height: out.height, data };
      // A small PNG can already be smaller than its quantized copy.
      if (fits && source.mediaType === "image/png" && source.bytes.length <= data.length) {
        preview = { format: "png", width: sniffed.width, height: sniffed.height, data: source.bytes };
      }
    }
  } else {
    const data = await runMagick([
      magickInput(source.mediaType), "-auto-orient",
      "-resize", `${request.width}x${request.height}!`,
      // Character cells are a heavy downscale; sharpen so thin lines (charts,
      // text) survive instead of averaging into the background.
      "-unsharp", "0x1+2+0",
      "-depth", "8", "rgba:-",
    ], source.bytes);
    if (data.length !== request.width * request.height * 4) throw new Error("preview conversion produced the wrong pixel count");
    preview = { format: "rgba", width: request.width, height: request.height, data };
  }
  rememberPreview(key, preview);
  previewWrites = previewWrites.then(() => writePreviewToDisk(key, preview));
  return preview;
}

export const attachmentsInternalsForTest = {
  clearPreviewCache(): void {
    previewCache.clear();
    previewCacheBytes = 0;
    rmSync(previewDiskDir(), { recursive: true, force: true });
  },
  /** As after a daemon restart: the disk copies remain. */
  async forgetPreviewMemory(): Promise<void> {
    await previewWrites;
    previewCache.clear();
    previewCacheBytes = 0;
  },
};
