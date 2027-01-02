import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseDrawing } from "@exocortex/shared/drawing";
import { DRAWING_MAX_BYTES } from "@exocortex/shared/scratchpad";
import { findStoredDrawing, findStoredImage, sniffImage } from "./attachments";
import { drawingPicture } from "./drawing-attachments";
import { attach } from "./tools/attach";

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "drawing-attach-")); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("attach keeps a copy and a picture of an .ansi file, and where the file is", async () => {
  const text = "\x1b[31m▀▀▀\x1b[0m <&>\n日本\n";
  const path = join(dir, "plan.ansi");
  writeFileSync(path, text);
  const before = Date.now();
  const result = await attach.execute({ paths: ["plan.ansi"] }, { cwd: dir } as never);
  expect(result.isError).toBe(false);
  const [ref] = result.attachments!;
  expect(ref).toMatchObject({ mediaType: "image/png", name: "plan.ansi", drawing: { width: 7, height: 2, sizeBytes: Buffer.byteLength(text), path } });
  expect(ref.drawing!.attachedAt).toBeGreaterThanOrEqual(before);
  expect(readFileSync(findStoredDrawing(ref.drawing!.id)!, "utf8")).toBe(text);
  const picture = findStoredImage(ref.id)!.path;
  expect(sniffImage(readFileSync(picture))).toMatchObject({ width: ref.width, height: ref.height });
  expect(result.output).toContain("Attached 1 drawing; the user sees it after your message:\n- plan.ansi (drawing: 7×2 cells, 1 KB)");
  expect(result.output).toContain(picture);
});

test("a blank or too big drawing is refused", async () => {
  writeFileSync(join(dir, "blank.ansi"), " \n\n");
  writeFileSync(join(dir, "codes.ansi"), "\x1b[2J\x1b[31m");
  writeFileSync(join(dir, "big.ansi"), "x".repeat(DRAWING_MAX_BYTES + 1));
  const { output, isError } = await attach.execute({ paths: ["blank.ansi", "codes.ansi", "big.ansi"] }, { cwd: dir } as never);
  expect(isError).toBe(true);
  expect(output).toBe("Nothing was attached.\n- blank.ansi: file is empty\n- codes.ansi: nothing is drawn in it\n- big.ansi: drawing is 257 KB; the limit is 256 KB");
});

test("without ImageMagick the picture still has the colors and blocks", async () => {
  const path = process.env.PATH;
  process.env.PATH = "/nonexistent";
  try {
    const picture = await drawingPicture(parseDrawing("\x1b[38;5;196;44m▀\x1b[0m a"));
    expect(sniffImage(picture)).toMatchObject({ mediaType: "image/png", width: 24, height: 16 });
  } finally {
    process.env.PATH = path;
  }
});
