/**
 * Read tool — read files from the local filesystem.
 *
 * Text files: returns content with cat -n style line numbers.
 * Image files: returns base64-encoded image data for provider vision inputs.
 * Supports offset/limit for partial reads.
 */

import { refuseLiveDatabase } from "../live-database";
import { runCommand, type CommandResult } from "../commands";
import { isAbsolute, resolve } from "node:path";
import type { Tool, ToolExecutionContext, ToolResult, ToolSummary } from "./types";
import { capPrefix, getString, getNumber, MAX_OUTPUT_CHARS, safeSlice, summarizeParams } from "./util";
import { log } from "../log";
import { isValidImagePayload } from "../image-validation";
import { toolTextSource } from "./tool-text";

// ── Constants ──────────────────────────────────────────────────────

const DEFAULT_LINE_LIMIT = 2000;
const MAX_LINE_CHARS = 2000;

// ── Image handling ─────────────────────────────────────────────────

const IMAGE_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp",
  ".bmp", ".tiff", ".tif", ".svg", ".avif", ".ico", ".heic", ".heif",
]);

const SUPPORTED_MEDIA_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

const MAX_BASE64_BYTES = 5 * 1024 * 1024;
/** Many-image API limit: no dimension may exceed 2000px. */
const MAX_DIMENSION_PX = 2000;
const COMPRESSION_QUALITIES = [85, 60, 40];

function getExtension(filePath: string): string {
  const dot = filePath.lastIndexOf(".");
  if (dot === -1) return "";
  return filePath.slice(dot).toLowerCase();
}

function isImageFile(filePath: string): boolean {
  return IMAGE_EXTENSIONS.has(getExtension(filePath));
}

function formatMB(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}


// ── Image compression (via ImageMagick) ────────────────────────────

async function compressImage(
  filePath: string,
  originalBase64Size: number,
): Promise<{ base64: string; mediaType: string; compressedBytes: number } | { error: string }> {
  const { tmpdir } = await import("os");
  const tmpOut = `${tmpdir()}/exocortex-compress-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.jpg`;
  let sawOversizedOutput = false;
  let lastFailure = "";

  try {
    for (const quality of COMPRESSION_QUALITIES) {
      let result: CommandResult;
      try {
        result = await runCommand(["magick", `${filePath}[0]`, "-auto-orient", "-resize", `${MAX_DIMENSION_PX}x${MAX_DIMENSION_PX}>`, "-quality", quality.toString(), tmpOut]);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { error: `Error: ImageMagick is required to validate/convert this image before sending it to the provider: ${msg}` };
      }
      const stderr = result.stderr.toString(), { exitCode } = result;

      if (exitCode !== 0) {
        lastFailure = stderr.trim() || `ImageMagick exited with code ${exitCode}`;
        log("warn", `compressImage: magick exit ${exitCode}: ${lastFailure.slice(0, 200)}`);
        continue;
      }

      const compressedFile = Bun.file(tmpOut);
      if (!await compressedFile.exists()) {
        lastFailure = "ImageMagick did not produce an output file";
        continue;
      }

      const compressedBytes = await compressedFile.arrayBuffer();
      const base64 = Buffer.from(compressedBytes).toString("base64");

      if (!isValidImagePayload("image/jpeg", base64)) {
        lastFailure = "ImageMagick produced a JPEG that failed integrity checks";
        log("warn", `compressImage: ${lastFailure}`);
        continue;
      }

      if (base64.length <= MAX_BASE64_BYTES) {
        return { base64, mediaType: "image/jpeg", compressedBytes: compressedBytes.byteLength };
      }
      sawOversizedOutput = true;
      log("debug", `compressImage: quality ${quality} → ${formatMB(base64.length)} MB base64, still over limit`);
    }

    if (!sawOversizedOutput) {
      return {
        error: `Error: image could not be decoded/converted by ImageMagick, so it was not sent to the provider.${lastFailure ? ` ${lastFailure}` : ""}`,
      };
    }

    return {
      error: `Error: image is ${formatMB(originalBase64Size)} MB (base64) which exceeds the provider image limit of ${formatMB(MAX_BASE64_BYTES)} MB. Tried compressing with ImageMagick but still over the limit.`,
    };
  } finally {
    try { const { unlink } = await import("fs/promises"); await unlink(tmpOut).catch(() => {}); } catch { /* best-effort temp file cleanup */ }
  }
}

// ── Image file reading ─────────────────────────────────────────────

async function validateImageReadable(filePath: string): Promise<{ ok: true } | { ok: false; error: string }> {
  let result: CommandResult;
  try {
    result = await runCommand(["magick", filePath, "null:"]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `ImageMagick is required to validate this image before sending it to the provider: ${msg}` };
  }
  const stderr = result.stderr.toString(), { exitCode } = result;
  if (exitCode === 0) return { ok: true };
  return { ok: false, error: stderr.trim() || `ImageMagick exited with code ${exitCode}` };
}

/** Use ImageMagick `identify` to get image dimensions. Returns null on failure. */
async function getImageDimensions(filePath: string): Promise<{ width: number; height: number } | null> {
  try {
    const { stdout, exitCode } = await runCommand(["magick", "identify", "-format", "%w %h", filePath]);
    if (exitCode !== 0) return null;
    // For animated images, identify may output multiple frames — take the first line
    const firstLine = stdout.toString().trim().split("\n")[0];
    const [w, h] = firstLine.split(" ").map(Number);
    if (Number.isFinite(w) && Number.isFinite(h)) return { width: w, height: h };
    return null;
  } catch {
    return null;
  }
}

export async function readImageFile(filePath: string): Promise<ToolResult> {
  try {
    await refuseLiveDatabase(filePath);
    const file = Bun.file(filePath);
    if (!await file.exists()) return { output: `Error: file not found: ${filePath}`, isError: true };

    const rawBytes = await file.arrayBuffer();
    const sizeBytes = rawBytes.byteLength;
    // ImageMagick reads the file itself when converting it. Use the actual
    // read length (including short reads) to avoid encoding discarded data.
    const base64Size = 4 * Math.ceil(sizeBytes / 3);
    const ext = getExtension(filePath);
    const mediaType = SUPPORTED_MEDIA_TYPES[ext];
    const original = mediaType && base64Size <= MAX_BASE64_BYTES ? rawBytes : null;

    // Check if we need compression: either too large in bytes, unsupported
    // format, or any dimension exceeds the many-image API limit (2000px).
    const dims = await getImageDimensions(filePath);
    const oversized = dims != null && (dims.width > MAX_DIMENSION_PX || dims.height > MAX_DIMENSION_PX);

    const base64 = original && dims && !oversized ? Buffer.from(original).toString("base64") : null;
    if (base64 !== null && isValidImagePayload(mediaType, base64)) {
      const validation = await validateImageReadable(filePath);
      if (!validation.ok) {
        return {
          output: `Error: image ${filePath} could not be decoded safely, so it was not sent to the provider. ${validation.error}`,
          isError: true,
        };
      }
      return {
        output: `Read image: ${filePath} (${formatMB(sizeBytes)} MB${dims ? `, ${dims.width}×${dims.height}` : ""})`,
        isError: false,
        image: { mediaType, base64 },
      };
    }

    // Need validation, compression, resize, or conversion to a provider-safe JPEG.
    const reasons: string[] = [];
    if (!mediaType) reasons.push(`format ${ext || "(none)"} needs conversion`);
    if (base64Size > MAX_BASE64_BYTES) reasons.push(`base64 size ${formatMB(base64Size)} MB exceeds ${formatMB(MAX_BASE64_BYTES)} MB limit`);
    if (!dims) reasons.push("dimensions/readability could not be verified");
    if (oversized) reasons.push(`dimensions ${dims!.width}×${dims!.height} exceed ${MAX_DIMENSION_PX}px limit`);
    if (base64 !== null) reasons.push("payload failed image integrity checks");
    const reason = reasons.join("; ") || "provider-safe validation required";
    log("info", `readImageFile: ${filePath} needs compression (${reason}, format: ${ext})`);
    const result = await compressImage(filePath, base64Size);

    if ("error" in result) {
      return { output: result.error, isError: true };
    }

    const compressionNote = oversized
      ? `, resized from ${dims!.width}×${dims!.height}`
      : `, compressed from ${formatMB(sizeBytes)} MB`;
    return {
      output: `Read image: ${filePath} (${formatMB(result.compressedBytes)} MB${compressionNote})`,
      isError: false,
      image: { mediaType: result.mediaType, base64: result.base64 },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log("error", `readImageFile: ${filePath}: ${msg}`);
    return { output: `Error reading image ${filePath}: ${msg}`, isError: true };
  }
}

// ── Text file reading ──────────────────────────────────────────────

async function readTextFile(
  filePath: string,
  offset: number,
  limit: number,
): Promise<ToolResult> {
  try {
    await refuseLiveDatabase(filePath);
    const file = Bun.file(filePath);
    if (!await file.exists()) return { output: `Error: file not found: ${filePath}`, isError: true };

    const raw = await file.text();
    const startIdx = Math.max(0, offset - 1); // offset is 1-based
    // Count for padding and the footer, recording just the requested start.
    // A final newline ends a line without starting another.
    const first = Math.trunc(startIdx);
    let totalLines = 0;
    let at = raw.length;
    for (let pos = 0; pos < raw.length;) {
      if (totalLines === first) at = pos;
      totalLines++;
      const next = raw.indexOf("\n", pos);
      if (next < 0) break;
      pos = next + 1;
    }
    const endIdx = Math.min(totalLines, startIdx + limit);
    // Preserve Array.slice semantics even for fractional or negative limits.
    const stop = Math.trunc(endIdx);
    const until = stop < 0 ? totalLines + stop : stop;

    // Join the visible prefix separately so short results cannot retain the
    // entire file via substrings. Keep counting for the exact truncation notice.
    const width = String(endIdx).length;
    const parts: string[] = [];
    let chars = 0;
    for (let i = first; i < until; i++) {
      const next = raw.indexOf("\n", at);
      const end = next < 0 ? raw.length : next;
      const number = String(startIdx + (i - first) + 1).padStart(width);
      const line = raw.slice(at, end);
      const text = line.length > MAX_LINE_CHARS ? safeSlice(line, MAX_LINE_CHARS) + "..." : line;
      const newline = i === first ? "" : "\n";
      if (chars <= MAX_OUTPUT_CHARS) parts.push(newline, number, "\t", text);
      chars += newline.length + number.length + 1 + text.length;
      at = end + 1;
    }
    if (endIdx < totalLines) {
      const suffix = `\n... (${totalLines - endIdx} lines truncated)`;
      parts.push(suffix);
      chars += suffix.length;
    }
    return { output: capPrefix(parts.join(""), chars), isError: false };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log("error", `readFile: ${filePath}: ${msg}`);
    return { output: `Error reading ${filePath}: ${msg}`, isError: true };
  }
}

// ── Execution entry point ──────────────────────────────────────────

async function executeRead(input: Record<string, unknown>, context?: ToolExecutionContext): Promise<ToolResult> {
  const requestedPath = getString(input, "file_path");
  if (!requestedPath) return { output: "Error: missing 'file_path' parameter", isError: true };
  const filePath = isAbsolute(requestedPath)
    ? requestedPath
    : resolve(context?.cwd ?? process.cwd(), requestedPath);

  if (isImageFile(filePath)) {
    return readImageFile(filePath);
  }

  const offset = getNumber(input, "offset") ?? 1;
  const limit = getNumber(input, "limit") ?? DEFAULT_LINE_LIMIT;
  return readTextFile(filePath, offset, limit);
}

// ── Summary ────────────────────────────────────────────────────────

function summarize(input: Record<string, unknown>): ToolSummary {
  const filePath = getString(input, "file_path") ?? "";
  return { label: "Read", detail: summarizeParams(filePath, input, ["file_path"]) };
}

// ── Tool definition ────────────────────────────────────────────────

const TEXT = toolTextSource("read");

export const read: Tool = {
  name: "read",
  get description() { return TEXT.description(); },
  parallelSafety: "safe",
  defaultTimeoutMs: 15_000,
  inputSchema: {
    type: "object",
    properties: {
      file_path: { type: "string", description: "Path to the file to read (relative paths resolve from the conversation workspace)" },
      offset: { type: "number", description: "Line number to start reading from (1-based). Defaults to 1." },
      limit: { type: "number", description: "Maximum number of lines to read. Defaults to 2000." },
    },
    required: ["file_path"],
  },
  get systemHint() { return TEXT.hint(); },
  display: {
    label: "Read",
    color: "#82aaff",  // soft blue
  },
  summarize,
  execute: executeRead,
};
