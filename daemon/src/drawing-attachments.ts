/**
 * Attached .ansi drawings (docs/inline-images.md): a copy of the file and a
 * picture of it go into the attachment store. A client that draws character
 * cells shows the drawing itself, following the file (drawing-files.ts); the
 * picture is for everything else (the phone app, a push to the owner).
 */

import { existsSync } from "fs";
import { mkdir, readFile, rename, writeFile } from "fs/promises";
import { randomUUID } from "crypto";
import { basename } from "path";
import { deflateSync } from "zlib";
import { parseDrawing, type Drawing, type DrawingCell } from "@exocortex/shared/drawing";
import { DRAWING_MAX_BYTES } from "@exocortex/shared/scratchpad";
import { attachmentsDir, imageIdForBytes, runMagick, sniffImage, storedDrawingPath, storeImageBytes } from "./attachments";
import { log } from "./log";
import type { ImageRef } from "./messages";

export function isDrawingPath(path: string): boolean {
  return /\.ansi$/i.test(path);
}

// ── Picture ─────────────────────────────────────────────────────────

const CELL_WIDTH = 8;
const CELL_HEIGHT = 16;
/** Cells are drawn this much larger while the picture stays within PICTURE_MAX. */
const PICTURE_SCALE = 2;
const PICTURE_MAX = 4096;

type Rgb = [number, number, number];
const BACKGROUND: Rgb = [0, 5, 15];
const FOREGROUND: Rgb = [255, 255, 255];
const PALETTE: Rgb[] = [
  [0, 0, 0], [205, 49, 49], [13, 188, 121], [229, 229, 16], [36, 114, 200], [188, 63, 188], [17, 168, 205], [229, 229, 229],
  [102, 102, 102], [241, 76, 76], [35, 209, 139], [245, 245, 67], [59, 142, 234], [214, 112, 214], [41, 184, 219], [255, 255, 255],
];

/** The color SGR parameters name ("38;2;…", "48;5;…", "31", "100"), or `fallback` for the default. */
function rgb(sgr: string, fallback: Rgb): Rgb {
  if (!sgr) return fallback;
  const [code, kind, ...rest] = sgr.split(";").map(Number);
  if (kind === 2) return [rest[0], rest[1], rest[2]];
  if (kind === 5) {
    const index = rest[0];
    if (index < 16) return PALETTE[index];
    if (index >= 232) return Array(3).fill(8 + (index - 232) * 10) as Rgb;
    const level = (value: number) => value === 0 ? 0 : 55 + value * 40;
    return [level(Math.floor((index - 16) / 36)), level(Math.floor((index - 16) / 6) % 6), level((index - 16) % 6)];
  }
  return PALETTE[code >= 90 ? code % 10 + 8 : code % 10] ?? fallback;
}

const mix = (over: Rgb, under: Rgb, alpha: number) => over.map((value, i) => Math.round(value * alpha + under[i] * (1 - alpha))) as Rgb;

/** Which quarters ▖▗▘▙▚▛▜▝▞▟ fill: 1 top left, 2 top right, 4 bottom left, 8 bottom right. */
const QUARTERS = [4, 8, 1, 13, 9, 7, 11, 2, 6, 14];

/** The parts of a cell a block element (U+2580–259F) fills, as [left, top, right, bottom] in pixels; null for any other text. */
function blockParts(text: string): { parts: Array<[number, number, number, number]>; alpha: number } | null {
  const code = text.charCodeAt(0);
  if (text.length !== 1 || code < 0x2580 || code > 0x259f) return null;
  const [w, h] = [CELL_WIDTH, CELL_HEIGHT];
  const solid = (...parts: Array<[number, number, number, number]>) => ({ parts, alpha: 1 });
  if (code === 0x2580) return solid([0, 0, w, h / 2]);
  if (code <= 0x2588) return solid([0, h - (code - 0x2580) * h / 8, w, h]);
  if (code <= 0x258f) return solid([0, 0, (0x2590 - code) * w / 8, h]);
  if (code === 0x2590) return solid([w / 2, 0, w, h]);
  if (code <= 0x2593) return { parts: [[0, 0, w, h]], alpha: (code - 0x2590) / 4 };
  if (code === 0x2594) return solid([0, 0, w, h / 8]);
  if (code === 0x2595) return solid([w * 7 / 8, 0, w, h]);
  const quarters = QUARTERS[code - 0x2596];
  return solid(...[0, 1, 2, 3].filter(i => quarters & 1 << i).map((i): [number, number, number, number] => {
    const [left, top] = [i % 2 * w / 2, i >> 1 ? h / 2 : 0];
    return [left, top, left + w / 2, top + h / 2];
  }));
}

interface PictureParts {
  width: number;
  height: number;
  rects: Array<{ x: number; y: number; width: number; height: number; color: Rgb }>;
  glyphs: Array<{ x: number; y: number; cells: number; text: string; color: Rgb; attrs: string[] }>;
}

function pictureParts(drawing: Drawing): PictureParts {
  const columns = Math.max(1, Math.min(drawing.width, Math.floor(PICTURE_MAX / CELL_WIDTH)));
  const lines = Math.max(1, Math.min(drawing.height, Math.floor(PICTURE_MAX / CELL_HEIGHT)));
  const out: PictureParts = { width: columns * CELL_WIDTH, height: lines * CELL_HEIGHT, rects: [], glyphs: [] };
  for (let row = 0; row < lines; row++) {
    const y = row * CELL_HEIGHT;
    /** The last rectangle of each vertical band, which the next cell of the same color makes longer. */
    const open = new Map<string, PictureParts["rects"][number]>();
    const rect = (left: number, top: number, right: number, bottom: number, color: Rgb) => {
      const band = `${top}:${bottom}:${color}`;
      const last = open.get(band);
      if (last && last.x + last.width === left) {
        last.width = right - last.x;
        return;
      }
      const added = { x: left, y: y + top, width: right - left, height: bottom - top, color };
      out.rects.push(added);
      open.set(band, added);
    };
    const cells = drawing.rows[row] ?? [];
    for (let col = 0; col < columns; col++) {
      const cell: DrawingCell | undefined = cells[col];
      if (!cell || cell.width === 0) continue;
      const attrs = cell.style.attrs ? cell.style.attrs.split(";") : [];
      let fg = rgb(cell.style.fg, FOREGROUND);
      let bg = rgb(cell.style.bg, BACKGROUND);
      if (attrs.includes("7")) [fg, bg] = [bg, fg];
      if (attrs.includes("2")) fg = mix(fg, bg, 0.5);
      const x = col * CELL_WIDTH;
      if (String(bg) !== String(BACKGROUND)) rect(x, 0, x + cell.width * CELL_WIDTH, CELL_HEIGHT, bg);
      if (attrs.includes("8")) continue;
      const block = blockParts(cell.text);
      if (block) for (const [left, top, right, bottom] of block.parts) rect(x + left, top, x + right, bottom, mix(fg, bg, block.alpha));
      else if (cell.text.trim() || attrs.includes("4") || attrs.includes("9")) out.glyphs.push({ x, y, cells: cell.width, text: cell.text, color: fg, attrs });
    }
  }
  return out;
}

const XML: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };

function pictureSvg({ width, height, rects, glyphs }: PictureParts): string {
  const scale = Math.max(width, height) * PICTURE_SCALE <= PICTURE_MAX ? PICTURE_SCALE : 1;
  const out = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width * scale}" height="${height * scale}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="${width}" height="${height}" fill="rgb(${BACKGROUND})"/><g shape-rendering="crispEdges">`,
    ...rects.map(({ x, y, width, height, color }) => `<rect x="${x}" y="${y}" width="${width}" height="${height}" fill="rgb(${color})"/>`),
    // The advance of common monospace fonts is 0.6 em.
    `</g><g font-family="monospace" font-size="${CELL_WIDTH / 0.602}" xml:space="preserve">`,
    ...glyphs.map(({ x, y, text, color, attrs }) => {
      const decoration = [attrs.includes("4") ? "underline" : "", attrs.includes("9") ? "line-through" : ""].filter(Boolean).join(" ");
      return `<text x="${x}" y="${y + 12.5}" fill="rgb(${color})"${attrs.includes("1") ? ' font-weight="bold"' : ""}${attrs.includes("3") ? ' font-style="italic"' : ""}${decoration ? ` text-decoration="${decoration}"` : ""}>${text.replace(/[&<>"]/g, char => XML[char])}</text>`;
    }),
    "</g></svg>",
  ];
  return out.join("");
}

function pngChunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(Bun.hash.crc32(body), body.length + 4);
  return out;
}

/** Without ImageMagick: the colors and blocks, with a bar for each character. */
function plainPicture({ width, height, rects, glyphs }: PictureParts): Buffer {
  const stride = width * 3 + 1;
  const pixels = Buffer.alloc(stride * height);
  const fill = (x: number, y: number, w: number, h: number, color: Rgb) => {
    const line = Buffer.alloc(w * 3);
    for (let i = 0; i < w; i++) line.set(color, i * 3);
    for (let row = y; row < y + h; row++) line.copy(pixels, row * stride + 1 + x * 3);
  };
  fill(0, 0, width, height, BACKGROUND);
  for (const { x, y, width, height, color } of rects) fill(x, y, width, height, color);
  for (const { x, y, cells, color } of glyphs) fill(x + 1, y + 6, cells * CELL_WIDTH - 2, 5, color);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header), pngChunk("IDAT", deflateSync(pixels)), pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** A PNG of the drawing. */
export async function drawingPicture(drawing: Drawing): Promise<Buffer> {
  const parts = pictureParts(drawing);
  try {
    const png = await runMagick(["svg:-", "-strip", "png:-"], Buffer.from(pictureSvg(parts)));
    if (sniffImage(png)) return png;
  } catch (error) {
    log("debug", `drawing picture without text: ${error instanceof Error ? error.message : String(error)}`);
  }
  return plainPicture(parts);
}

// ── Store ───────────────────────────────────────────────────────────

/** Keep a copy of the drawing at `path` and a picture of it. */
export async function storeDrawing(path: string): Promise<ImageRef> {
  const bytes = await readFile(path);
  const content = bytes.toString("utf8");
  if (!content.trim()) throw new Error("file is empty");
  if (bytes.length > DRAWING_MAX_BYTES) {
    throw new Error(`drawing is ${Math.ceil(bytes.length / 1024)} KB; the limit is ${DRAWING_MAX_BYTES / 1024} KB`);
  }
  const drawing = parseDrawing(content);
  if (!drawing.width || !drawing.height) throw new Error("nothing is drawn in it");
  const picture = await drawingPicture(drawing);
  const sniffed = sniffImage(picture)!;
  const id = imageIdForBytes(bytes);
  const stored = storedDrawingPath(id);
  if (!existsSync(stored)) {
    await mkdir(attachmentsDir(), { recursive: true, mode: 0o700 });
    const temp = `${stored}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temp, bytes, { mode: 0o600 });
    await rename(temp, stored);
  }
  return {
    id: await storeImageBytes(picture, sniffed.mediaType),
    mediaType: sniffed.mediaType,
    width: sniffed.width,
    height: sniffed.height,
    sizeBytes: picture.length,
    name: basename(path).slice(0, 200),
    drawing: { id, sizeBytes: bytes.length, width: drawing.width, height: drawing.height, path, attachedAt: Date.now() },
  };
}
