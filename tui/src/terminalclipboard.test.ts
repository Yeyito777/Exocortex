import { describe, expect, test } from "bun:test";
import { HEIC_BYTES } from "../../test/heic-fixture";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import type { ImageAttachment } from "./messages";
import type { TerminalClipboardClientOptions } from "./terminalclipboard";
import { parseInput } from "./input";

import {
  TerminalClipboardClient,
  TerminalControlBuffer,
  disable_clipboard_paste_events,
  enable_clipboard_paste_events,
  query_clipboard_paste_events,
} from "./terminalclipboard";

const ST = "\x1b\\";

function b64(value: string | Buffer): string {
  return Buffer.from(value).toString("base64");
}

function packet(metadata: string, payload?: string): string {
  return `\x1b]5522;${metadata}${payload === undefined ? "" : `;${payload}`}${ST}`;
}

function pasteOffer(mimeTypes: string, password = b64("one-time")): string[] {
  return [
    packet(`type=read:status=OK:pw=${password}`),
    packet(`type=read:status=DATA:mime=${b64(".")}:pw=${password}`, b64(mimeTypes)),
    packet(`type=read:status=DONE:pw=${password}`),
  ];
}

function testClient(options: Omit<TerminalClipboardClientOptions, "onImageStart"> & {
  onImage(image: ImageAttachment): void;
}) {
  const jobs: Promise<void>[] = [];
  const client = new TerminalClipboardClient({
    ...options,
    onImageStart() {
      const { promise, resolve } = Promise.withResolvers<void>();
      jobs.push(promise);
      return {
        progress() {},
        finish(image, error) {
          if (image) options.onImage(image);
          if (error) options.onError?.(error);
          resolve();
        },
      };
    },
  });
  return Object.assign(client, { settled: () => Promise.all(jobs) });
}

describe("OSC 5522 clipboard client", () => {
  test("prefers a local HEIC file URI over its PNG icon", async () => {
    const images: Array<{ mediaType: string }> = [];
    const writes: string[] = [];
    const errors: string[] = [];
    const client = testClient({
      write: sequence => writes.push(sequence), onImage: image => images.push(image),
      onText() {}, onError: message => errors.push(message),
    });
    const dir = mkdtempSync(join(tmpdir(), "clipboard-"));
    const file = join(dir, "photo.heic");
    writeFileSync(file, HEIC_BYTES);
    try {
      for (const sequence of pasteOffer("image/png text/uri-list")) client.handleControlSequence(sequence);
      expect(writes[0]).toContain(`;${b64("text/uri-list")}${ST}`);
      client.handleControlSequence(packet("type=read:status=OK"));
      client.handleControlSequence(packet(`type=read:status=DATA:mime=${b64("text/uri-list")}`, b64(pathToFileURL(file).href)));
      client.handleControlSequence(packet("type=read:status=DONE"));
      await client.settled();
      if (process.env.SSH_CONNECTION || process.env.SSH_TTY) {
        expect(images).toEqual([]);
        expect(errors[0]).toContain("over SSH");
      } else {
        expect(errors).toEqual([]);
        expect(images[0]?.mediaType).toBe("image/jpeg");
      }
    } finally {
      client.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("falls back to the offered PNG for non-image file URIs", () => {
    const writes: string[] = [];
    const client = testClient({ write: sequence => writes.push(sequence), onImage() {}, onText() {} });
    for (const sequence of pasteOffer("image/png text/uri-list")) client.handleControlSequence(sequence);
    client.handleControlSequence(packet("type=read:status=OK"));
    client.handleControlSequence(packet(`type=read:status=DATA:mime=${b64("text/uri-list")}`, b64("file:///tmp/notes.txt")));
    client.handleControlSequence(packet("type=read:status=DONE"));
    expect(writes).toHaveLength(2);
    expect(writes[1]).toContain(`;${b64("image/png")}${ST}`);
    client.dispose();
  });

  test("a PNG file URI attaches the file, not the offered icon", async () => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=", "base64");
    const images: Array<{ base64: string }> = [];
    const errors: string[] = [];
    const writes: string[] = [];
    const client = testClient({
      write: sequence => writes.push(sequence), onImage: image => images.push(image),
      onText() {}, onError: message => errors.push(message),
    });
    const dir = mkdtempSync(join(tmpdir(), "clipboard-"));
    const file = join(dir, "IMG_1198.PNG");
    writeFileSync(file, png);
    try {
      for (const sequence of pasteOffer("image/png text/uri-list")) client.handleControlSequence(sequence);
      client.handleControlSequence(packet("type=read:status=OK"));
      client.handleControlSequence(packet(`type=read:status=DATA:mime=${b64("text/uri-list")}`, b64(pathToFileURL(file).href)));
      client.handleControlSequence(packet("type=read:status=DONE"));
      await client.settled();
      expect(writes).toHaveLength(1);
      if (process.env.SSH_CONNECTION || process.env.SSH_TTY) {
        expect(errors[0]).toContain("over SSH");
      } else {
        expect(errors).toEqual([]);
        expect(images[0]?.base64).toBe(png.toString("base64"));
      }
    } finally {
      client.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an image the terminal cannot read is reported plainly", () => {
    const errors: string[] = [];
    const client = testClient({
      write() {}, onImage() { throw new Error("no image expected"); }, onText() {}, onError: message => errors.push(message),
    });
    for (const sequence of pasteOffer("image/jpeg text/plain")) client.handleControlSequence(sequence);
    client.handleControlSequence(packet("type=read:status=ENOSYS"));
    expect(errors).toEqual(["Could not read the copied image (terminal: ENOSYS). Paste one image file at a time."]);
    client.dispose();
  });

  for (const mime of ["image/heic", "image/heif", "image/heic-sequence", "image/heif-sequence"]) {
    test(`prefers ${mime} over PNG preview and converts it before attaching`, async () => {
      const images: Array<{ mediaType: string }> = [];
      const errors: string[] = [];
      const writes: string[] = [];
      const client = testClient({
        write: sequence => writes.push(sequence), onImage: image => images.push(image),
        onText() {}, onError: message => errors.push(message),
      });
      for (const sequence of pasteOffer(`image/png ${mime}`)) client.handleControlSequence(sequence);
      expect(writes[0]).toContain(`;${b64(mime)}${ST}`);
      client.handleControlSequence(packet("type=read:status=OK"));
      client.handleControlSequence(packet(`type=read:status=DATA:mime=${b64(mime)}`, b64(HEIC_BYTES)));
      client.handleControlSequence(packet("type=read:status=DONE"));
      await client.settled();
      expect(errors).toEqual([]);
      expect(images).toHaveLength(1);
      expect(images[0].mediaType).toBe("image/jpeg");
      client.dispose();
    });
  }

  test("reports invalid HEIC without attaching its bytes", async () => {
    const images: unknown[] = [];
    const errors: string[] = [];
    const client = testClient({
      write() {}, onImage: image => images.push(image), onText() {},
      onError: message => errors.push(message),
    });
    for (const sequence of pasteOffer("image/heic")) client.handleControlSequence(sequence);
    client.handleControlSequence(packet("type=read:status=OK"));
    client.handleControlSequence(packet(`type=read:status=DATA:mime=${b64("image/heic")}`, b64("broken")));
    client.handleControlSequence(packet("type=read:status=DONE"));
    await client.settled();
    expect(images).toEqual([]);
    expect(errors[0]).toContain("libheif");
    client.dispose();
  });

  test("exports capability lifecycle sequences", () => {
    expect(query_clipboard_paste_events).toBe("\x1b[?5522$p");
    expect(enable_clipboard_paste_events).toBe("\x1b[?5522h");
    expect(disable_clipboard_paste_events).toBe("\x1b[?5522l");
  });

  test("detects supported and unsupported paste-event mode", () => {
    const client = testClient({ write() {}, onImage() {}, onText() {} });
    expect(client.isSupported()).toBeNull();
    expect(client.handleControlSequence("\x1b[?5522;2$y")).toBe(true);
    expect(client.isSupported()).toBe(true);
    client.handleControlSequence("\x1b[?5522;4$y");
    expect(client.isSupported()).toBe(false);
    client.dispose();
  });

  test("selects the preferred image MIME type and reassembles padded chunks", async () => {
    const writes: string[] = [];
    const images: Array<{ mediaType: string; base64: string; sizeBytes: number }> = [];
    const errors: string[] = [];
    const client = testClient({
      write: (sequence) => writes.push(sequence),
      onImage: (image) => images.push(image),
      onText() {},
      onError: (message) => errors.push(message),
    });

    for (const sequence of pasteOffer("text/plain image/jpeg image/png\n")) {
      expect(client.handleControlSequence(sequence)).toBe(true);
    }

    expect(writes).toHaveLength(1);
    expect(writes[0]).toContain("type=read:pw=b25lLXRpbWU=:name=UGFzdGUgZXZlbnQ=");
    expect(writes[0]).toContain(`;${b64("image/png")}${ST}`);

    client.handleControlSequence(packet("type=read:status=OK"));
    client.handleControlSequence(packet(`type=read:status=DATA:mime=${b64("image/png")}`, b64(Buffer.from([1]))));
    client.handleControlSequence(packet(`type=read:status=DATA:mime=${b64("image/png")}`, b64(Buffer.from([2, 3]))));
    client.handleControlSequence(packet("type=read:status=DONE"));
    await client.settled();

    expect(errors).toEqual([]);
    expect(images).toEqual([{
      mediaType: "image/png",
      base64: Buffer.from([1, 2, 3]).toString("base64"),
      sizeBytes: 3,
    }]);
    client.dispose();
  });

  test("requests text when no supported image exists", () => {
    const writes: string[] = [];
    const pasted: string[] = [];
    const client = testClient({
      write: (sequence) => writes.push(sequence),
      onImage() {},
      onText: (text) => pasted.push(text),
    });

    for (const sequence of pasteOffer("text/html text/plain;charset=utf-8")) {
      client.handleControlSequence(sequence);
    }
    expect(writes[0]).toContain(`;${b64("text/plain;charset=utf-8")}${ST}`);

    client.handleControlSequence(packet("type=read:status=OK"));
    client.handleControlSequence(packet(`type=read:status=DATA:mime=${b64("text/plain;charset=utf-8")}`, b64("hello\nworld")));
    client.handleControlSequence(packet("type=read:status=DONE"));
    expect(pasted).toEqual(["hello\nworld"]);
    client.dispose();
  });

  test("preserves the primary clipboard location in the read request", () => {
    const writes: string[] = [];
    const password = b64("primary-token");
    const client = testClient({ write: (sequence) => writes.push(sequence), onImage() {}, onText() {} });
    client.handleControlSequence(packet(`type=read:status=OK:loc=primary:pw=${password}`));
    client.handleControlSequence(packet(`type=read:status=DATA:mime=${b64(".")}:pw=${password}`, b64("image/webp")));
    client.handleControlSequence(packet(`type=read:status=DONE:loc=primary:pw=${password}`));
    expect(writes[0]).toContain("type=read:loc=primary:");
    client.dispose();
  });

  test("rejects malformed base64 without producing an attachment", () => {
    const errors: string[] = [];
    let imageCount = 0;
    const client = testClient({
      write() {},
      onImage: () => imageCount++,
      onText() {},
      onError: (message) => errors.push(message),
    });
    for (const sequence of pasteOffer("image/png")) client.handleControlSequence(sequence);
    client.handleControlSequence(packet("type=read:status=OK"));
    client.handleControlSequence(packet(`type=read:status=DATA:mime=${b64("image/png")}`, "not-base64"));
    client.handleControlSequence(packet("type=read:status=DONE"));
    expect(imageCount).toBe(0);
    expect(errors).toEqual(["Terminal clipboard returned malformed base64"]);
    client.dispose();
  });
});

describe("terminal control stream framing", () => {
  test("a new paste recovers from a large image transfer cut off mid-packet or before DONE", async () => {
    for (const partial of [false, true]) {
      const keys: string[] = [];
      const images: string[] = [];
      const errors: string[] = [];
      const client = testClient({
        write() {}, onImage: image => images.push(image.base64), onText() {},
        onError: error => errors.push(error),
      });
      const input = new TerminalControlBuffer(data => keys.push(data), seq => client.handleControlSequence(seq));
      const start = packet("type=read:status=OK");
      const data = (bytes: Buffer) => packet(`type=read:status=DATA:mime=${b64("image/png")}`, b64(bytes));
      const chunk = data(Buffer.alloc(4096, 0x80));
      input.feed(pasteOffer("image/png").join("") + start);
      for (let i = 0; i < 256; i++) input.feed(chunk);
      if (partial) input.feed(chunk.slice(0, 1000));
      const next = Buffer.from("next image");
      const retry = pasteOffer("image/png", b64("new-token")).join("") + start
        + data(next) + packet("type=read:status=DONE") + "typing";
      for (const char of retry) input.feed(char);
      await client.settled();
      input.dispose();
      client.dispose();
      expect(keys.join("")).toBe("typing");
      expect(images).toEqual([b64(next)]);
      expect(errors).toEqual([]);
    }
  });

  test("a missing image packet terminator never attaches a partial image", () => {
    const errors: string[] = [];
    const images: unknown[] = [];
    const client = testClient({
      write() {}, onImage: image => images.push(image), onText() {}, onError: error => errors.push(error),
    });
    const input = new TerminalControlBuffer(() => {}, seq => client.handleControlSequence(seq));
    const data = packet(`type=read:status=DATA:mime=${b64("image/png")}`, b64("bytes"));
    input.feed(pasteOffer("image/png").join("") + packet("type=read:status=OK") + data);
    input.feed(data.slice(0, -ST.length) + packet("type=read:status=DONE"));
    expect(images).toEqual([]);
    expect(errors[0]).toContain("interrupted");
    input.dispose();
    client.dispose();
  });

  test("extracts an OSC response fragmented at every byte boundary", () => {
    const input: string[] = [];
    const controls: string[] = [];
    const buffer = new TerminalControlBuffer((data) => input.push(data), (sequence) => controls.push(sequence));
    const sequence = packet(`type=read:status=DATA:mime=${b64("image/png")}`, b64("png"));
    for (const byte of Buffer.from(sequence)) buffer.feed(Buffer.from([byte]));
    expect(input).toEqual([]);
    expect(controls).toEqual([sequence]);
    buffer.dispose();
  });

  test("delivers repeated wheel ticks together without waiting for another read", () => {
    const input: string[] = [];
    const buffer = new TerminalControlBuffer(data => input.push(data), () => {});
    const up = "\x1b[<64;120;20M";
    const down = "\x1b[<65;120;20M";
    const click = "\x1b[<0;120;20M";
    buffer.feed(up.repeat(8) + down + down.slice(0, -1));
    expect(input).toEqual([up.repeat(8), down]);
    buffer.feed("M" + down + click + "j");
    expect(input).toEqual([up.repeat(8), down, down.repeat(2), click, "j"]);
    expect(input.flatMap(parseInput)).toEqual(parseInput(up.repeat(8) + down.repeat(3) + click + "j"));
    buffer.dispose();
  });

  test("keeps multibyte characters split across stdin reads intact", () => {
    const pasted = "\x1b[200~canción 日本語 🎤abcd\rnext\x1b[201~";
    const bytes = Buffer.from(pasted);
    for (let split = 1; split < bytes.length; split++) {
      const input: string[] = [];
      const buffer = new TerminalControlBuffer((data) => input.push(data), () => {});
      buffer.feed(bytes.subarray(0, split));
      buffer.feed(bytes.subarray(split));
      expect(input).toEqual([pasted]);
      expect(input.flatMap(parseInput)).toEqual([{ type: "paste", text: "canción 日本語 🎤abcd\rnext" }]);
      buffer.dispose();
    }
  });

  test("flushing an interrupted paste keeps its final carriage return inside the paste", () => {
    const input: string[] = [];
    const buffer = new TerminalControlBuffer(data => input.push(data), () => {});
    buffer.feed("\x1b[200~");
    buffer.feed("unfinished\rnext");
    expect(input).toEqual([]);
    buffer.dispose();
    expect(input).toEqual(["\x1b[200~unfinished\rnext\x1b[201~"]);
    expect(input.flatMap(parseInput)).toEqual([{ type: "paste", text: "unfinished\rnext" }]);
  });

  test("consecutive pastes and a real Enter keep their boundaries", () => {
    const input: string[] = [];
    const buffer = new TerminalControlBuffer(data => input.push(data), () => {});
    buffer.feed("\x1b[200~one\x1b[201~\x1b[200~two");
    buffer.feed("\rthree\x1b[201~\r");
    expect(input.flatMap(parseInput)).toEqual([
      { type: "paste", text: "one" },
      { type: "paste", text: "two\rthree" },
      { type: "enter" },
    ]);
    buffer.dispose();
  });

  test("separates adjacent keyboard, CSI capability, and OSC data", () => {
    const input: string[] = [];
    const controls: string[] = [];
    const buffer = new TerminalControlBuffer((data) => input.push(data), (sequence) => controls.push(sequence));
    const osc = packet("type=read:status=OK");
    buffer.feed(`a\x1b[?5522;1$yb${osc}c`);
    expect(input.join("")).toBe("abc");
    expect(controls).toEqual(["\x1b[?5522;1$y", osc]);
    buffer.dispose();
  });

  test("does not interpret control-looking text inside bracketed paste", () => {
    const input: string[] = [];
    const controls: string[] = [];
    const buffer = new TerminalControlBuffer((data) => input.push(data), (sequence) => controls.push(sequence));
    const pasted = `\x1b[200~literal ${packet("type=read:status=OK")} text\x1b[201~`;
    for (let offset = 0; offset < pasted.length; offset += 3) buffer.feed(pasted.slice(offset, offset + 3));
    expect(input.join("")).toBe(pasted);
    expect(controls).toEqual([]);
    buffer.dispose();
  });
});
