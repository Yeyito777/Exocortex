import { afterAll, beforeAll, describe, expect, test, setDefaultTimeout } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_ATTACH_INPUT_BYTES,
  MAX_STORED_DIMENSION,
  attachmentsDir,
  attachmentsInternalsForTest,
  cachedImagePreview,
  copyStoredImages,
  findStoredImage,
  imageIdForBytes,
  renderImagePreview,
  sniffImage,
  storeImageFile,
  validatePreviewRequest,
} from "./attachments";

// Encoding screenshot-sized images takes seconds of CPU on a busy machine.
setDefaultTimeout(30_000);

let dir: string;

function magick(args: string[]): void {
  // One thread: on a busy machine its dozen wait for each other, and timed out the hook.
  const proc = Bun.spawnSync(["magick", ...args], { stderr: "pipe", timeout: 10_000, env: { ...process.env, MAGICK_THREAD_LIMIT: "1" } });
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "exo-attachments-"));
  magick(["-size", "64x32", "gradient:red-blue", join(dir, "chart.png")]);
  magick(["-size", "40x20", "xc:green", join(dir, "photo.jpg")]);
  magick(["-size", "30x10", "xc:yellow", join(dir, "anim.gif")]);
  magick(["-size", "24x12", "xc:purple", join(dir, "art.webp")]);
  magick(["-size", "5000x100", "xc:white", join(dir, "wide.png")]);
  // Many colours, like a downscaled screenshot. (plasma:fractal took 0.6 s of
  // CPU, most of this hook, and timed it out under load.)
  magick(["-size", "600x300", "gradient:red-blue", "-swirl", "90", join(dir, "busy.png")]);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("sniffImage", () => {
  test("identifies each supported format and its size from headers", () => {
    expect(sniffImage(readFileSync(join(dir, "chart.png")))).toEqual({ mediaType: "image/png", width: 64, height: 32 });
    expect(sniffImage(readFileSync(join(dir, "photo.jpg")))).toEqual({ mediaType: "image/jpeg", width: 40, height: 20 });
    expect(sniffImage(readFileSync(join(dir, "anim.gif")))).toEqual({ mediaType: "image/gif", width: 30, height: 10 });
    expect(sniffImage(readFileSync(join(dir, "art.webp")))).toEqual({ mediaType: "image/webp", width: 24, height: 12 });
  });

  test("rejects non-images and truncated headers", () => {
    expect(sniffImage(Buffer.from("hello world, not an image"))).toBeNull();
    expect(sniffImage(readFileSync(join(dir, "chart.png")).subarray(0, 12))).toBeNull();
    expect(sniffImage(Buffer.alloc(0))).toBeNull();
  });
});

describe("storeImageFile", () => {
  test("copies into content-addressed storage and describes the image", async () => {
    const ref = await storeImageFile(join(dir, "chart.png"));
    const bytes = readFileSync(join(dir, "chart.png"));
    expect(ref).toEqual({
      id: imageIdForBytes(bytes),
      mediaType: "image/png",
      width: 64,
      height: 32,
      sizeBytes: bytes.length,
      name: "chart.png",
    });
    const stored = findStoredImage(ref.id)!;
    expect(stored.path).toBe(join(attachmentsDir(), `${ref.id}.png`));
    expect(readFileSync(stored.path).equals(bytes)).toBe(true);
    expect(statSync(stored.path).mode & 0o777).toBe(0o600);
  });

  test("is idempotent and survives the source file changing", async () => {
    const path = join(dir, "mutable.png");
    writeFileSync(path, readFileSync(join(dir, "chart.png")));
    const first = await storeImageFile(path);
    const second = await storeImageFile(path);
    expect(second.id).toBe(first.id);
    writeFileSync(path, "overwritten");
    expect(readFileSync(findStoredImage(first.id)!.path).length).toBe(first.sizeBytes);
  });

  test("downscales images beyond the stored dimension bound", async () => {
    const ref = await storeImageFile(join(dir, "wide.png"));
    expect(ref.mediaType).toBe("image/png");
    expect(ref.width).toBe(MAX_STORED_DIMENSION);
    expect(ref.height).toBeLessThanOrEqual(100);
    expect(sniffImage(readFileSync(findStoredImage(ref.id)!.path))?.width).toBe(MAX_STORED_DIMENSION);
  });

  test("rejects files that are not images, empty, directories, or too large", async () => {
    const text = join(dir, "notes.png");
    writeFileSync(text, "definitely text");
    await expect(storeImageFile(text)).rejects.toThrow("not a PNG, JPEG, GIF, or WebP image");

    const empty = join(dir, "empty.png");
    writeFileSync(empty, "");
    await expect(storeImageFile(empty)).rejects.toThrow("file is empty");

    const folder = join(dir, "folder.png");
    mkdirSync(folder);
    await expect(storeImageFile(folder)).rejects.toThrow("not a regular file");

    const huge = join(dir, "huge.png");
    writeFileSync(huge, readFileSync(join(dir, "chart.png")));
    truncateSync(huge, MAX_ATTACH_INPUT_BYTES + 1);
    await expect(storeImageFile(huge)).rejects.toThrow("the limit is 32 MB");

    await expect(storeImageFile(join(dir, "missing.png"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("rejects a file whose header looks valid but whose data is corrupt", async () => {
    const corrupt = join(dir, "corrupt.png");
    const bytes = readFileSync(join(dir, "chart.png"));
    writeFileSync(corrupt, Buffer.concat([bytes.subarray(0, 40), Buffer.alloc(40, 0x55)]));
    await expect(storeImageFile(corrupt)).rejects.toThrow();
  });
});

describe("previews", () => {
  test("validates request bounds", () => {
    expect(validatePreviewRequest({ format: "png", width: 100, height: 100 })).toBeNull();
    expect(validatePreviewRequest({ format: "png", width: 0, height: 100 })).toContain("positive");
    expect(validatePreviewRequest({ format: "png", width: 5000, height: 100 })).toContain("at most 4096");
    expect(validatePreviewRequest({ format: "rgba", width: 1000, height: 1000 })).toContain("512×512");
    expect(validatePreviewRequest({ format: "bmp" as "png", width: 1, height: 1 })).toContain("format");
  });

  test("png previews fit the box without upscaling; rgba previews are exact", async () => {
    attachmentsInternalsForTest.clearPreviewCache();
    const ref = await storeImageFile(join(dir, "chart.png"));
    const stored = findStoredImage(ref.id)!;
    const source = { bytes: readFileSync(stored.path), mediaType: stored.mediaType };

    const small = await renderImagePreview(ref.id, source, { format: "png", width: 32, height: 32 });
    expect(small.format).toBe("png");
    expect([small.width, small.height]).toEqual([32, 16]);
    expect(sniffImage(small.data)).toEqual({ mediaType: "image/png", width: 32, height: 16 });

    const large = await renderImagePreview(ref.id, source, { format: "png", width: 1000, height: 1000 });
    expect([large.width, large.height]).toEqual([64, 32]);
    expect(large.data.equals(source.bytes)).toBe(true);

    const pixels = await renderImagePreview(ref.id, source, { format: "rgba", width: 8, height: 6 });
    expect([pixels.width, pixels.height, pixels.data.length]).toEqual([8, 6, 8 * 6 * 4]);
    // Leftmost column of the red→blue gradient is red-dominant and opaque.
    expect(pixels.data[0]).toBeGreaterThan(pixels.data[2]);
    expect(pixels.data[3]).toBe(255);
  });

  test("thumbnails are quantized to a palette; the viewer's preview keeps exact colours", async () => {
    attachmentsInternalsForTest.clearPreviewCache();
    const ref = await storeImageFile(join(dir, "busy.png"));
    const stored = findStoredImage(ref.id)!;
    const source = { bytes: readFileSync(stored.path), mediaType: stored.mediaType };
    const full = await renderImagePreview(ref.id, source, { format: "png", width: 300, height: 300 });
    const thumbnail = await renderImagePreview(ref.id, source, { format: "png", width: 300, height: 300, purpose: "thumbnail" });
    expect([thumbnail.width, thumbnail.height]).toEqual([300, 150]);
    expect(sniffImage(thumbnail.data)).toEqual({ mediaType: "image/png", width: 300, height: 150 });
    // IHDR colour type: 3 is indexed, 2/6 truecolour.
    expect(thumbnail.data[25]).toBe(3);
    expect(full.data[25]).not.toBe(3);
    expect(thumbnail.data.length).toBeLessThan(full.data.length / 2);
    expect(validatePreviewRequest({ format: "png", width: 10, height: 10, purpose: "poster" as "thumbnail" })).toContain("purpose");
    // Partial transparency survives quantization.
    magick(["-size", "64x32", "gradient:rgba(255,0,0,1)-rgba(0,0,255,0)", join(dir, "fade.png")]);
    const fade = await storeImageFile(join(dir, "fade.png"));
    const fadeStored = findStoredImage(fade.id)!;
    const fadeThumb = await renderImagePreview(fade.id, { bytes: readFileSync(fadeStored.path), mediaType: fadeStored.mediaType }, { format: "png", width: 32, height: 32, purpose: "thumbnail" });
    const rgba = Bun.spawnSync(["magick", "png:-", "-depth", "8", "rgba:-"], { stdin: fadeThumb.data, timeout: 10_000 }).stdout;
    const alphas = new Set(Array.from({ length: rgba.length / 4 }, (_, i) => rgba[i * 4 + 3]));
    expect(alphas.size).toBeGreaterThan(4);
  });

  test("a grey image's thumbnail stays opaque and keeps its pixels", async () => {
    // A diagram drawn in greys (Nov 18: a supply/subsidy chart) showed as an
    // empty box: `-type PaletteAlpha` made ImageMagick write greyscale images
    // almost fully transparent. Seeds 1 and 3 hit it; so does 16-bit grey.
    attachmentsInternalsForTest.clearPreviewCache();
    magick(["-seed", "1", "-size", "400x300", "plasma:white-black", "-colorspace", "gray", "-colorspace", "sRGB", "PNG24:" + join(dir, "grey1.png")]);
    magick(["-seed", "3", "-size", "400x300", "plasma:white-black", "-colorspace", "gray", "-colorspace", "sRGB", "PNG24:" + join(dir, "grey3.png")]);
    magick(["-size", "400x300", "gradient:gray20-gray90", "-depth", "16", "PNG48:" + join(dir, "grey16.png")]);
    const pixels = (png: Buffer, size: string) => Bun.spawnSync(["magick", "png:-", "-resize", `${size}!`, "-depth", "8", "rgba:-"], { stdin: png, timeout: 10_000 }).stdout;
    for (const name of ["grey1.png", "grey3.png", "grey16.png"]) {
      const ref = await storeImageFile(join(dir, name));
      const stored = findStoredImage(ref.id)!;
      const bytes = readFileSync(stored.path);
      const thumbnail = await renderImagePreview(ref.id, { bytes, mediaType: stored.mediaType }, { format: "png", width: 200, height: 200, purpose: "thumbnail" });
      const size = `${thumbnail.width}x${thumbnail.height}`;
      const got = pixels(thumbnail.data, size);
      const want = pixels(bytes, size);
      expect(got.length).toBe(want.length);
      let alphaMin = 255;
      let worst = 0;
      for (let i = 0; i < got.length; i += 4) {
        alphaMin = Math.min(alphaMin, got[i + 3]);
        worst = Math.max(worst, Math.abs(got[i] - want[i]));
      }
      expect({ name, alphaMin }).toEqual({ name, alphaMin: 255 });
      expect(worst).toBeLessThan(40);
    }
  });

  test("a rendered preview survives a restart on disk and is served without the image", async () => {
    attachmentsInternalsForTest.clearPreviewCache();
    const ref = await storeImageFile(join(dir, "busy.png"));
    const stored = findStoredImage(ref.id)!;
    const request = { format: "png" as const, width: 120, height: 120, purpose: "thumbnail" as const };
    expect(cachedImagePreview(ref.id, request)).toBeNull();
    const rendered = await renderImagePreview(ref.id, { bytes: readFileSync(stored.path), mediaType: stored.mediaType }, request);
    await attachmentsInternalsForTest.forgetPreviewMemory();
    const cached = cachedImagePreview(ref.id, request);
    expect(cached).toMatchObject({ format: "png", width: rendered.width, height: rendered.height });
    expect(cached!.data.equals(rendered.data)).toBe(true);
    // Another size is another preview.
    expect(cachedImagePreview(ref.id, { ...request, width: 121 })).toBeNull();
    // Nothing is decoded again: unreadable source bytes still get the cached preview.
    await attachmentsInternalsForTest.forgetPreviewMemory();
    const again = await renderImagePreview(ref.id, { bytes: Buffer.alloc(0), mediaType: "image/png" }, request);
    expect(again.data.equals(rendered.data)).toBe(true);
    const rgba = await renderImagePreview(ref.id, { bytes: readFileSync(stored.path), mediaType: stored.mediaType }, { format: "rgba", width: 8, height: 4 });
    await attachmentsInternalsForTest.forgetPreviewMemory();
    expect(cachedImagePreview(ref.id, { format: "rgba", width: 8, height: 4 })!.data.equals(rgba.data)).toBe(true);
  });

  test("a PNG that nearly fits the box goes as it is, not shrunk a few pixels", async () => {
    attachmentsInternalsForTest.clearPreviewCache();
    const ref = await storeImageFile(join(dir, "chart.png"));
    const stored = findStoredImage(ref.id)!;
    const source = { bytes: readFileSync(stored.path), mediaType: stored.mediaType };
    // 64x32 into 62x30 (a 1920 px screenshot in a 1918 px viewer).
    const near = await renderImagePreview(ref.id, source, { format: "png", width: 62, height: 30 });
    expect(near.data.equals(source.bytes)).toBe(true);
    // Thumbnails are still quantized; a real shrink still shrinks.
    expect((await renderImagePreview(ref.id, source, { format: "png", width: 62, height: 30, purpose: "thumbnail" })).width).toBe(60);
    expect((await renderImagePreview(ref.id, source, { format: "png", width: 40, height: 40 })).width).toBe(40);
  });

  test("a client that converts JPEG itself gets JPEG sources as JPEG", async () => {
    attachmentsInternalsForTest.clearPreviewCache();
    const ref = await storeImageFile(join(dir, "photo.jpg"));
    const stored = findStoredImage(ref.id)!;
    const source = { bytes: readFileSync(stored.path), mediaType: stored.mediaType };
    const original = await renderImagePreview(ref.id, source, { format: "png", width: 38, height: 19, jpeg: true });
    expect(original.format).toBe("jpeg");
    expect(original.data.equals(source.bytes)).toBe(true);
    const resized = await renderImagePreview(ref.id, source, { format: "png", width: 20, height: 20, jpeg: true });
    expect(resized.format).toBe("jpeg");
    expect(sniffImage(resized.data)).toEqual({ mediaType: "image/jpeg", width: 20, height: 10 });
    // Kept apart from the PNG of the same box, also on disk after a restart.
    expect((await renderImagePreview(ref.id, source, { format: "png", width: 20, height: 20 })).format).toBe("png");
    await attachmentsInternalsForTest.forgetPreviewMemory();
    expect(cachedImagePreview(ref.id, { format: "png", width: 20, height: 20, jpeg: true })?.format).toBe("jpeg");
    expect(cachedImagePreview(ref.id, { format: "png", width: 20, height: 20 })?.format).toBe("png");
    // Thumbnails and PNG sources ignore it.
    expect((await renderImagePreview(ref.id, source, { format: "png", width: 20, height: 20, purpose: "thumbnail", jpeg: true })).format).toBe("png");
    const png = await storeImageFile(join(dir, "chart.png"));
    const pngStored = findStoredImage(png.id)!;
    expect((await renderImagePreview(png.id, { bytes: readFileSync(pngStored.path), mediaType: pngStored.mediaType }, { format: "png", width: 20, height: 20, jpeg: true })).format).toBe("png");
  });

  test("converts JPEG and WebP sources to PNG", async () => {
    for (const name of ["photo.jpg", "art.webp", "anim.gif"]) {
      const ref = await storeImageFile(join(dir, name));
      const stored = findStoredImage(ref.id)!;
      const preview = await renderImagePreview(ref.id, { bytes: readFileSync(stored.path), mediaType: stored.mediaType }, { format: "png", width: 100, height: 100 });
      expect(sniffImage(preview.data)?.mediaType).toBe("image/png");
    }
  });
});

test("copyStoredImages exports referenced files and skips unknown ids", async () => {
  const ref = await storeImageFile(join(dir, "photo.jpg"));
  const out = join(dir, "export");
  expect(copyStoredImages([ref.id, ref.id, "0".repeat(64), "not-an-id"], out)).toEqual([`${ref.id}.jpg`]);
  expect(existsSync(join(out, `${ref.id}.jpg`))).toBe(true);
});
