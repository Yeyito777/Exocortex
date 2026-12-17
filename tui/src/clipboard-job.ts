import { existsSync } from "node:fs";
import type { ImageAttachment } from "./messages";
import type { ImagePasteSink, ImageProgress } from "./imagepaste";

export type ClipboardRequest =
  | { type: "system" }
  | { type: "file"; path: string }
  | { type: "chunk"; payload: string }
  | { type: "complete"; mime: string };
export type ClipboardReply =
  | { type: "progress"; info: ImageProgress }
  | { type: "result"; image: ImageAttachment | null; error?: string };

/** One worker owns the bytes of one paste, including any blocking platform tools. */
export class ClipboardJob {
  private worker?: Worker;
  private finished = false;

  constructor(private readonly sink: ImagePasteSink) {}

  progress(info: ImageProgress): void {
    if (!this.finished) this.sink.progress(info);
  }

  post(request: ClipboardRequest): void {
    if (this.finished) return;
    try {
      if (!this.worker) {
        const source = new URL("./clipboard-worker.ts", import.meta.url);
        const entry = existsSync(source) ? source : new URL("./clipboard-worker.js", import.meta.url);
        const worker = this.worker = new Worker(entry.href, { type: "module" });
        worker.onmessage = ({ data }: MessageEvent<ClipboardReply>) => {
          if (this.finished) return;
          if (data.type === "progress") this.sink.progress(data.info);
          else this.finish(data.image, data.error);
        };
        worker.onerror = event => this.finish(null, event.message || "Clipboard worker failed");
      }
      this.worker.postMessage(request);
    } catch (err) {
      this.finish(null, String(err));
    }
  }

  finish(image: ImageAttachment | null, error?: string): void {
    if (this.finished) return;
    this.finished = true;
    this.worker?.terminate();
    this.sink.finish(image, error);
  }
}
