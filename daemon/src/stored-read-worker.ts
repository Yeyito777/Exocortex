/** Reads whole chats and all their tool output for stored-reads.ts, as JSON in pieces, each when asked for. */
import type { StoredReadRequest, StoredReadResponse } from "./stored-reads";
import { SqliteConversationStore } from "./sqlite-conversation-store";

const PIECE_CHARS = 512 * 1024;
const encoder = new TextEncoder();
/** Each read holds a snapshot open on a connection of its own, so a slow client holds up no other. */
const reads = new Map<number, { store: SqliteConversationStore; items: Generator<unknown, void> }>();

function close(id: number): void {
  const read = reads.get(id);
  if (!read) return;
  reads.delete(id);
  try { read.items.return(); } finally { read.store.close(); }
}

/** The next items as JSON, comma-separated; null after the last. */
function piece(read: { items: Generator<unknown, void> }): Uint8Array | null {
  let text = "", any = false;
  while (text.length < PIECE_CHARS) {
    const item = read.items.next();
    if (item.done) break;
    text += (any ? "," : "") + JSON.stringify(item.value);
    any = true;
  }
  return any ? encoder.encode(text) : null;
}

globalThis.onmessage = ({ data }: MessageEvent<StoredReadRequest>) => {
  const { read: id } = data;
  const post = (response: StoredReadResponse, transfer: ArrayBuffer[] = []) => globalThis.postMessage(response, { transfer });
  try {
    if (data.type === "close") { close(id); return; }
    if (data.type === "open") {
      const store = new SqliteConversationStore({
        path: data.path, readonly: true, readAhead: data.file !== undefined && { file: data.file },
      });
      const items = data.what === "display" ? store.readWholeDisplay(data.id) : store.readAllToolOutputs(data.id);
      reads.set(id, { store, items });
      const head = items.next();
      if (head.done) close(id);
      post({ read: id, type: "head", head: head.done ? null : head.value });
      return;
    }
    const read = reads.get(id);
    if (!read) return;
    const bytes = piece(read);
    if (!bytes) close(id);
    post({ read: id, type: "piece", bytes }, bytes ? [bytes.buffer as ArrayBuffer] : []);
  } catch (error) {
    close(id);
    post({ read: id, type: "error", error: error instanceof Error ? error.message : String(error) });
  }
};
