import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { read } from "./read";
import { HEIC_BYTES } from "../../../test/heic-fixture";
import { isValidImagePayload } from "../image-validation";

const VALID_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";

let tmpDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tmpDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  tmpDirs = [];
});

async function tempFile(name: string, bytes: Buffer): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "exocortex-read-test-"));
  tmpDirs.push(dir);
  const filePath = join(dir, name);
  await writeFile(filePath, bytes);
  return filePath;
}

function corruptFirstPngIdatByte(base64: string): Buffer {
  const bytes = Buffer.from(base64, "base64");
  let offset = 8; // PNG signature
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString("ascii");
    if (type === "IDAT") {
      const dataStart = offset + 8;
      bytes[dataStart + Math.min(2, Math.max(0, length - 1))] ^= 0xff;
      return bytes;
    }
    offset += 12 + length;
  }
  throw new Error("fixture PNG has no IDAT chunk");
}

describe("read tool text windows", () => {
  test("counts blank and unterminated lines and retains carriage returns", async () => {
    const file_path = await tempFile("log.txt", Buffer.from("a\n\n中\r\nlast"));
    expect((await read.execute({ file_path, offset: 2, limit: 2 })).output)
      .toBe("2\t\n3\t中\r\n... (1 lines truncated)");
    expect((await read.execute({ file_path, offset: 4 })).output).toBe("4\tlast");
    expect((await read.execute({ file_path, offset: 5 })).output).toBe("");
    expect((await read.execute({ file_path, limit: -1 })).output)
      .toBe(" 1\ta\n 2\t\n 3\t中\r\n... (5 lines truncated)");
    expect((await read.execute({ file_path, offset: 2.5, limit: 1 })).output)
      .toBe("2.5\t\n... (1.5 lines truncated)");
  });

  test("omits split emoji and counts the full formatted window past the cap", async () => {
    const rows = Array<string>(14).fill("x".repeat(1996));
    const last = "y".repeat(1996);
    const long = "z".repeat(1999);
    const file_path = await tempFile("big.txt", Buffer.from(
      [...rows, last + "🚦!", long + "🚦", "end"].join("\n") + "\n",
    ));
    const visible = rows.map((row, i) => String(i + 1).padStart(2) + "\t" + row + "\n").join("");
    expect((await read.execute({ file_path, limit: 16 })).output).toBe(
      visible + "15\t" + last + "\n... output truncated (showed 30000 of 32032 characters)",
    );
    expect((await read.execute({ file_path, offset: 16 })).output).toBe("16\t" + long + "...\n17\tend");
  });
});

describe("read tool image validation", () => {
  test("checks each PNG chunk and the combined image stream", () => {
    // The same 1x1 image split across two IDATs, then a damaged zlib stream
    // with correct PNG chunk checksums.
    const split = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAA0lEQVR42mMMRGo9AAAACElEQVT8/x8AAwMCAAT/1ckAAAAASUVORK5CYII=";
    const damaged = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMAAN2UxdkAAAAASUVORK5CYII=";
    expect(isValidImagePayload("image/png", split)).toBe(true);
    expect(isValidImagePayload("image/png", corruptFirstPngIdatByte(split).toString("base64"))).toBe(false);
    expect(isValidImagePayload("image/png", damaged)).toBe(false);
  });

  for (const ext of ["heic", "HEIC", "heif"]) {
    test(`converts .${ext} photos to a provider-safe JPEG`, async () => {
      const filePath = await tempFile(`photo.${ext}`, HEIC_BYTES);
      const result = await read.execute({ file_path: filePath });
      expect(result.isError).toBe(false);
      expect(result.image?.mediaType).toBe("image/jpeg");
      expect(isValidImagePayload("image/jpeg", result.image!.base64)).toBe(true);
    });
  }

  test("rejects corrupt HEIC instead of treating it as text", async () => {
    const filePath = await tempFile("corrupt.heic", Buffer.from("broken"));
    const result = await read.execute({ file_path: filePath });
    expect(result.isError).toBe(true);
    expect(result.image).toBeUndefined();
    expect(result.output).toContain("not sent to the provider");
  });

  test("returns provider image data for a valid PNG", async () => {
    const filePath = await tempFile("valid.png", Buffer.from(VALID_PNG, "base64"));

    const result = await read.execute({ file_path: filePath });

    expect(result.isError).toBe(false);
    expect(result.image).toEqual({ mediaType: "image/png", base64: VALID_PNG });
    expect(result.output).toContain("Read image:");
  });

  test("does not attach corrupt PNG data even when the file has a PNG header", async () => {
    const filePath = await tempFile("corrupt.png", corruptFirstPngIdatByte(VALID_PNG));

    const result = await read.execute({ file_path: filePath });

    expect(result.isError).toBe(true);
    expect(result.image).toBeUndefined();
    expect(result.output).toContain("not sent to the provider");
  });
});
