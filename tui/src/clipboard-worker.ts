import { readClipboardImage, readImageFile } from "./clipboard";
import type { ClipboardReply, ClipboardRequest } from "./clipboard-job";
import { convertHeic, HEIC_MIME_TYPES } from "./heic";
import type { ImageProgress } from "./imagepaste";
import type { ImageMediaType } from "./messages";

declare const self: Worker;
const reply = (data: ClipboardReply) => self.postMessage(data);
const progress = (info: ImageProgress) => reply({ type: "progress", info });
const chunks: Buffer[] = [];

self.onmessage = ({ data }: MessageEvent<ClipboardRequest>) => {
  try {
    switch (data.type) {
      case "system": {
        let error: string | undefined;
        const image = readClipboardImage(message => { error = message; }, progress);
        reply({ type: "result", image, error });
        break;
      }
      case "file":
        reply({ type: "result", image: readImageFile(data.path, progress) });
        break;
      case "chunk":
        // Each OSC packet has its own base64 padding.
        chunks.push(Buffer.from(data.payload, "base64"));
        break;
      case "complete": {
        const bytes = Buffer.concat(chunks);
        const image = HEIC_MIME_TYPES.some(mime => mime === data.mime) ? convertHeic(bytes) : {
          mediaType: data.mime as ImageMediaType, base64: bytes.toString("base64"), sizeBytes: bytes.length,
        };
        reply({ type: "result", image });
        break;
      }
    }
  } catch (err) {
    reply({ type: "result", image: null, error: err instanceof Error ? err.message : String(err) });
  }
};
