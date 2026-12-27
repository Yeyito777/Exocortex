/**
 * MIME-aware clipboard transport over the terminal.
 *
 * Kitty's OSC 5522 protocol lets a terminal application request arbitrary
 * clipboard MIME data. Because the request travels on stdout and the response
 * arrives on stdin, it works unchanged through an SSH PTY.
 */

import { StringDecoder } from "node:string_decoder";
import type { ImagePasteSink } from "./imagepaste";
import { ClipboardJob } from "./clipboard-job";
import { HEIC_MIME_TYPES } from "./heic";
import { clipboardImagePath } from "./clipboard";
export {
  disable_clipboard_paste_events,
  enable_clipboard_paste_events,
  query_clipboard_paste_events,
} from "./terminal";

const ESC = "\x1b";
const OSC_5522_PREFIX = `${ESC}]5522;`;
const APC_PREFIX = `${ESC}_G`;
const MAX_APC_FRAME_CHARS = 16 * 1024;
const ST = `${ESC}\\`;
const PASTE_START = `${ESC}[200~`;
const PASTE_END = `${ESC}[201~`;
const MAX_OSC_FRAME_CHARS = 16 * 1024;
const MAX_CLIPBOARD_BYTES = 50 * 1024 * 1024;
const MAX_PROTOCOL_CHUNK_BYTES = 4096;
const MAX_MIME_LIST_BYTES = 64 * 1024;
const TRANSFER_TIMEOUT_MS = 10_000;
const FILE_MIME_TYPES = ["text/uri-list", "x-special/gnome-copied-files"];

const IMAGE_MIME_PRIORITY: readonly string[] = [
  ...HEIC_MIME_TYPES,
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
];

interface ClipboardPacket {
  metadata: Record<string, string>;
  payload: string;
}

interface OfferTransfer {
  chunks: Buffer[];
  sizeBytes: number;
  password: string | null;
  location: "clipboard" | "primary";
}

interface DataTransfer {
  requestedMime: string;
  image?: ClipboardJob;
  expectedSize?: number;
  chunks: Buffer[];
  sizeBytes: number;
  opened: boolean;
  offer: OfferTransfer;
  remainingMimes: string[];
}

export interface TerminalClipboardClientOptions {
  write: (sequence: string) => void;
  onImageStart: (mime?: string) => ImagePasteSink | null;
  onText: (text: string) => void;
  onError?: (message: string) => void;
}

function encodeBase64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

function decodeBase64(value: string): Buffer | null {
  return validBase64(value) ? Buffer.from(value, "base64") : null;
}

function validBase64(value: string): boolean {
  return value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value);
}

function parseClipboardPacket(sequence: string): ClipboardPacket | null {
  if (!sequence.startsWith(OSC_5522_PREFIX)) return null;

  let body: string;
  if (sequence.endsWith(ST)) body = sequence.slice(OSC_5522_PREFIX.length, -ST.length);
  else if (sequence.endsWith("\x07")) body = sequence.slice(OSC_5522_PREFIX.length, -1);
  else return null;

  const separator = body.indexOf(";");
  const metadataText = separator === -1 ? body : body.slice(0, separator);
  const payload = separator === -1 ? "" : body.slice(separator + 1);
  const metadata: Record<string, string> = {};

  for (const field of metadataText.split(":")) {
    const equals = field.indexOf("=");
    if (equals <= 0) return null;
    metadata[field.slice(0, equals)] = field.slice(equals + 1);
  }

  return { metadata, payload };
}

function clipboardReadRequest(mime: string, offer: OfferTransfer): string {
  const metadata = ["type=read"];
  if (offer.location === "primary") metadata.push("loc=primary");
  if (offer.password) {
    metadata.push(`pw=${offer.password}`);
    metadata.push(`name=${encodeBase64("Paste event")}`);
  }
  return `${OSC_5522_PREFIX}${metadata.join(":")};${encodeBase64(mime)}${ST}`;
}

function textMimeFromOffer(mimeTypes: readonly string[]): string | null {
  return mimeTypes.find((mime) => mime === "text/plain")
    ?? mimeTypes.find((mime) => mime.toLowerCase().startsWith("text/plain;"))
    ?? null;
}

/**
 * Stateful OSC 5522 client. It accepts complete terminal control sequences;
 * TerminalControlBuffer below is responsible for framing the stdin byte stream.
 */
export class TerminalClipboardClient {
  private offer: OfferTransfer | null = null;
  private transfer: DataTransfer | null = null;
  private timeout: ReturnType<typeof setTimeout> | null = null;
  private supported: boolean | null = null;

  constructor(private readonly options: TerminalClipboardClientOptions) {}

  isSupported(): boolean | null {
    return this.supported;
  }

  handleControlSequence(sequence: string): boolean {
    const mode = /^\x1b\[\?5522;([0-4])\$y$/.exec(sequence);
    if (mode) {
      const value = Number(mode[1]);
      this.supported = value !== 0 && value !== 4;
      return true;
    }

    if (!sequence.startsWith(OSC_5522_PREFIX)) return false;
    // A dropped terminator joins the truncated frame to the next one.
    // Base64 cannot contain ESC. Only a new offer can safely resume here.
    const next = sequence.lastIndexOf(OSC_5522_PREFIX);
    const packet = parseClipboardPacket(sequence.slice(next));
    if (next > 0) {
      this.dispose();
      if (packet?.metadata.status !== "OK" || !packet.metadata.pw) {
        this.fail("Terminal clipboard transfer was interrupted. Please paste again.");
        return true;
      }
    }
    if (!packet) return false;
    if (packet.metadata.type !== "read") return true;
    this.handleReadPacket(packet);
    return true;
  }

  dispose(): void {
    this.clearTimeout();
    this.offer = null;
    this.transfer?.image?.finish(null);
    this.transfer = null;
  }

  private handleReadPacket(packet: ClipboardPacket): void {
    const status = packet.metadata.status;
    if (!status) return;

    // A fresh paste event carries its own one-use password. If the
    // previous reply lost DONE, never commit its partial bytes as the
    // new offer's image or ignore the retry until the ten-second timeout.
    if (status === "OK" && packet.metadata.pw && packet.metadata.pw !== this.transfer?.offer.password) {
      this.dispose();
    }
    if (this.transfer) {
      this.handleDataTransferPacket(packet, status);
      return;
    }

    this.handleOfferPacket(packet, status);
  }

  private handleOfferPacket(packet: ClipboardPacket, status: string): void {
    if (status === "OK") {
      this.offer = {
        chunks: [],
        sizeBytes: 0,
        password: packet.metadata.pw ?? null,
        location: packet.metadata.loc === "primary" ? "primary" : "clipboard",
      };
      this.armTimeout();
      return;
    }

    if (!this.offer) return;
    if (status === "DATA") {
      const mime = decodeBase64(packet.metadata.mime ?? "")?.toString("utf8");
      if (mime !== ".") return;
      const chunk = this.decodeChunk(packet.payload);
      if (!chunk || !this.appendOfferChunk(chunk)) return;
      if (!this.offer.password && packet.metadata.pw) this.offer.password = packet.metadata.pw;
      this.armTimeout();
      return;
    }

    if (status === "DONE") {
      const offer = this.offer;
      this.offer = null;
      this.clearTimeout();
      this.finishOffer(offer);
      return;
    }

    this.fail(`Terminal clipboard offer failed: ${status}`);
  }

  private finishOffer(offer: OfferTransfer): void {
    const mimeTypes = Buffer.concat(offer.chunks)
      .toString("utf8")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    this.startTransfer(offer, mimeTypes);
  }

  private startTransfer(offer: OfferTransfer, mimeTypes: string[]): void {
    const requestedMime = HEIC_MIME_TYPES.find(mime => mimeTypes.includes(mime))
      ?? FILE_MIME_TYPES.find(mime => mimeTypes.includes(mime))
      ?? IMAGE_MIME_PRIORITY.find((mime) => mimeTypes.includes(mime))
      ?? textMimeFromOffer(mimeTypes);
    if (!requestedMime) return;

    const image = requestedMime.startsWith("image/");
    const sink = image ? this.options.onImageStart(requestedMime) : null;
    if (image && !sink) return;
    this.transfer = {
      requestedMime,
      image: sink ? new ClipboardJob(sink) : undefined,
      chunks: [],
      sizeBytes: 0,
      opened: false,
      offer,
      remainingMimes: mimeTypes.filter(mime => mime !== requestedMime),
    };
    this.armTimeout();
    this.options.write(clipboardReadRequest(requestedMime, offer));
  }

  private handleDataTransferPacket(packet: ClipboardPacket, status: string): void {
    const transfer = this.transfer;
    if (!transfer) return;

    if (status === "OK") {
      transfer.opened = true;
      // st can announce the exact encoded size before the first DATA frame.
      const size = Number(packet.metadata.size);
      if (transfer.image && Number.isSafeInteger(size) && size > 0 && size <= MAX_CLIPBOARD_BYTES) {
        transfer.expectedSize = size;
        transfer.image.progress({ sizeBytes: size });
      }
      this.armTimeout();
      return;
    }

    if (status === "DATA") {
      if (!transfer.opened) {
        this.fail("Terminal clipboard sent data before OK");
        return;
      }
      const mime = decodeBase64(packet.metadata.mime ?? "")?.toString("utf8");
      if (mime !== transfer.requestedMime) return;
      if (!this.appendTransferChunk(transfer, packet.payload)) return;
      this.armTimeout();
      return;
    }

    if (status === "DONE") {
      if (!transfer.opened) {
        this.fail("Terminal clipboard transfer ended before OK");
        return;
      }
      this.transfer = null;
      this.clearTimeout();
      if (transfer.image) {
        if (!transfer.sizeBytes || (transfer.expectedSize && transfer.sizeBytes !== transfer.expectedSize)) {
          transfer.image.finish(null, "Incomplete clipboard image. Please paste again.");
          return;
        }
        transfer.image.progress({ sizeBytes: transfer.sizeBytes });
        transfer.image.post({ type: "complete", mime: transfer.requestedMime });
        return;
      }
      const text = Buffer.concat(transfer.chunks).toString("utf8");
      if (FILE_MIME_TYPES.includes(transfer.requestedMime)) {
        try {
          const path = clipboardImagePath(text, !process.env.SSH_CONNECTION && !process.env.SSH_TTY);
          if (!path) this.startTransfer(transfer.offer, transfer.remainingMimes);
          else {
            const sink = this.options.onImageStart();
            if (sink) new ClipboardJob(sink).post({ type: "file", path });
          }
        } catch (err) {
          this.fail(err instanceof Error ? err.message : String(err));
        }
      } else {
        this.options.onText(text);
      }
      return;
    }

    // st fails the read of an image file it cannot decode rather than
    // offering the file's icon; say so instead of a bare status.
    this.fail(transfer.requestedMime.startsWith("image/")
      ? `Could not read the copied image (terminal: ${status}). Paste one image file at a time.`
      : `Terminal clipboard read failed: ${status}`);
  }

  private appendTransferChunk(transfer: DataTransfer, payload: string): boolean {
    // Check the wire limits here, then let the worker decode each padded frame.
    if (!validBase64(payload)) {
      this.fail("Terminal clipboard returned malformed base64");
      return false;
    }
    const length = payload.length / 4 * 3 - (payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0);
    if (length > MAX_PROTOCOL_CHUNK_BYTES) {
      this.fail("Terminal clipboard returned an oversized protocol chunk");
      return false;
    }
    transfer.sizeBytes += length;
    if (transfer.sizeBytes > MAX_CLIPBOARD_BYTES) {
      this.fail("Terminal clipboard image exceeds the 50 MB limit");
      return false;
    }
    if (transfer.image) {
      transfer.image.post({ type: "chunk", payload });
    } else {
      transfer.chunks.push(Buffer.from(payload, "base64"));
    }
    return true;
  }

  private decodeChunk(payload: string): Buffer | null {
    const chunk = decodeBase64(payload);
    if (!chunk) {
      this.fail("Terminal clipboard returned malformed base64");
      return null;
    }
    if (chunk.length > MAX_PROTOCOL_CHUNK_BYTES) {
      this.fail("Terminal clipboard returned an oversized protocol chunk");
      return null;
    }
    return chunk;
  }

  private appendOfferChunk(chunk: Buffer): boolean {
    if (!this.offer) return false;
    if (this.offer.sizeBytes + chunk.length > MAX_MIME_LIST_BYTES) {
      this.fail("Terminal clipboard MIME list is too large");
      return false;
    }
    this.offer.chunks.push(chunk);
    this.offer.sizeBytes += chunk.length;
    return true;
  }

  private armTimeout(): void {
    if (this.timeout) {
      this.timeout.refresh();
      return;
    }
    this.timeout = setTimeout(() => this.fail("Terminal clipboard transfer timed out"), TRANSFER_TIMEOUT_MS);
    this.timeout.unref?.();
  }

  private clearTimeout(): void {
    if (!this.timeout) return;
    clearTimeout(this.timeout);
    this.timeout = null;
  }

  private fail(message: string): void {
    this.dispose();
    this.options.onError?.(message);
  }
}

/**
 * Extract terminal replies from the same stdin stream as key presses. OSC and
 * CSI replies can be split at any byte boundary by SSH, so incomplete control
 * sequences are retained until their terminator arrives.
 */
export class TerminalControlBuffer {
  private buffer = "";
  // A read can end inside a multibyte character (large pastes); decode across reads.
  private readonly decoder = new StringDecoder("utf8");
  // Keep the whole paste under one timeout. Releasing even the last few
  // bytes separately could turn a pasted carriage return into a submit.
  private pasteChunks: string[] | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly onInput: (data: string) => void,
    private readonly onControlSequence: (sequence: string) => void,
  ) {}

  feed(data: Buffer | string): void {
    this.clearTimer();
    this.buffer += typeof data === "string" ? data : this.decoder.write(data);
    this.drain();
  }

  dispose(): void {
    this.clearTimer();
    this.flushPending(false);
  }

  private flushPending(drop: boolean): void {
    const buffered = this.buffer;
    this.buffer = "";
    if (this.pasteChunks) {
      // Close a timed-out paste so subsequent keys start outside it.
      this.finishPaste(buffered + PASTE_END);
    } else if (!drop) {
      this.emitInput(buffered);
    }
  }

  private finishPaste(tail: string): void {
    const chunks = this.pasteChunks!;
    this.pasteChunks = null;
    chunks.push(tail);
    this.emitInput(chunks.join(""));
  }

  private drain(): void {
    while (this.buffer || this.pasteChunks) {
      if (this.pasteChunks) {
        const end = this.buffer.indexOf(PASTE_END);
        if (end !== -1) {
          const length = end + PASTE_END.length;
          const tail = this.buffer.slice(0, length);
          this.buffer = this.buffer.slice(length);
          this.finishPaste(tail);
          continue;
        }
        const safeLength = Math.max(0, this.buffer.length - (PASTE_END.length - 1));
        if (safeLength > 0) {
          this.pasteChunks.push(this.buffer.slice(0, safeLength));
          this.buffer = this.buffer.slice(safeLength);
        }
        this.armTimer(2000, false);
        return;
      }

      const escape = this.buffer.indexOf(ESC);
      if (escape === -1) {
        this.emitInput(this.buffer);
        this.buffer = "";
        return;
      }
      if (escape > 0) {
        this.emitInput(this.buffer.slice(0, escape));
        this.buffer = this.buffer.slice(escape);
      }

      if (this.buffer.length === 1) {
        this.armTimer(30, false);
        return;
      }

      if (this.buffer.startsWith(`${ESC}]`)) {
        const stIndex = this.buffer.indexOf(ST, 2);
        const bellIndex = this.buffer.indexOf("\x07", 2);
        let end = -1;
        if (stIndex !== -1 && bellIndex !== -1) end = Math.min(stIndex + ST.length, bellIndex + 1);
        else if (stIndex !== -1) end = stIndex + ST.length;
        else if (bellIndex !== -1) end = bellIndex + 1;

        if (end === -1) {
          if (this.buffer.startsWith(OSC_5522_PREFIX) && this.buffer.length > MAX_OSC_FRAME_CHARS) {
            this.buffer = "";
            return;
          }
          this.armTimer(this.buffer.startsWith(OSC_5522_PREFIX) ? 5000 : 100, this.buffer.startsWith(OSC_5522_PREFIX));
          return;
        }

        const sequence = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end);
        if (sequence.startsWith(OSC_5522_PREFIX)) this.onControlSequence(sequence);
        continue;
      }

      // Kitty graphics replies (ESC _ G ... ESC \) never carry key input.
      if (APC_PREFIX.startsWith(this.buffer)) {
        this.armTimer(100, false);
        return;
      }
      if (this.buffer.startsWith(APC_PREFIX)) {
        const stIndex = this.buffer.indexOf(ST, APC_PREFIX.length);
        if (stIndex === -1) {
          if (this.buffer.length > MAX_APC_FRAME_CHARS) {
            this.buffer = "";
            return;
          }
          this.armTimer(1000, true);
          return;
        }
        const end = stIndex + ST.length;
        const sequence = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end);
        this.onControlSequence(sequence);
        continue;
      }

      if (this.buffer.startsWith(`${ESC}[`)) {
        let final = 2;
        while (final < this.buffer.length) {
          const code = this.buffer.charCodeAt(final);
          if (code >= 0x40 && code <= 0x7e) break;
          final++;
        }
        if (final >= this.buffer.length) {
          this.armTimer(100, false);
          return;
        }

        const sequence = this.buffer.slice(0, final + 1);
        this.buffer = this.buffer.slice(final + 1);
        // Clipboard mode reports, DA1 (ESC [ ? … c), and cell size (ESC [ 6 ; h ; w t).
        if (/^\x1b\[\?(?:5522|2032|2033);[0-4]\$y$/.test(sequence) || /^\x1b\[\?[\d;]*c$/.test(sequence) || /^\x1b\[6;\d+;\d+t$/.test(sequence)) {
          this.onControlSequence(sequence);
        } else if (sequence === PASTE_START) {
          this.pasteChunks = [sequence];
        } else if (/^\x1b\[<6[45];\d+;\d+M$/.test(sequence) && this.buffer.startsWith(sequence)) {
          // Keep identical wheel presses from this read together so the TUI
          // can paint their combined movement. Never wait for the next one.
          let end = sequence.length;
          while (this.buffer.startsWith(sequence, end)) end += sequence.length;
          const rest = this.buffer.slice(0, end);
          this.buffer = this.buffer.slice(end);
          this.emitInput(sequence + rest);
        } else {
          this.emitInput(sequence);
        }
        continue;
      }

      this.emitInput(ESC);
      this.buffer = this.buffer.slice(1);
    }
  }

  private emitInput(data: string): void {
    if (data) this.onInput(data);
  }

  private armTimer(milliseconds: number, drop: boolean): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flushPending(drop);
    }, milliseconds);
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
  }
}
