/** Reads one large conversation and hands over the rows of its copy, piece by piece (copy-in-slices.ts). */
import { pieces, type CopySlice } from "./conversation-copy";
import type { CopyEvent, CopyRequest } from "./copy-in-slices";
import { SqliteConversationStore } from "./sqlite-conversation-store";

const post = (event: CopyEvent) => globalThis.postMessage(event);
let rest: Iterator<CopySlice>, unsplit = false;

globalThis.onmessage = ({ data }: MessageEvent<CopyRequest>) => {
  try {
    if (data.type === "start") {
      const store = new SqliteConversationStore({
        path: data.path, readonly: true, readAhead: data.file !== undefined && { file: data.file },
      });
      // All of it at once: a reader that stays keeps the log from starting over.
      const copy = store.readCopy(data.sourceId, data.target);
      store.close();
      if (!copy) { post({ type: "gone" }); return; }
      ({ unsplit } = copy);
      rest = pieces(copy);
    }
    const { value, done } = rest.next();
    post(done ? { type: "end", unsplit } : { type: "piece", piece: value });
  } catch (error) {
    post({ type: "failed", error: error instanceof Error ? error.message : String(error) });
  }
};
