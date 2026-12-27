/** Reads pages of chats, and hidden blocks of them, for page-reads.ts. */
import type { PageWorkerRequest, PageWorkerResponse } from "./page-reads";
import { SqliteConversationStore } from "./sqlite-conversation-store";

let path: string;
let readAhead: Int32Array;
let store: SqliteConversationStore | undefined;
const openStore = () => new SqliteConversationStore({ path, readonly: true, readAhead });

const post = (response: PageWorkerResponse, transfer: ArrayBuffer[] = []) => globalThis.postMessage(response, { transfer });
const encoder = new TextEncoder();

globalThis.onmessage = ({ data }: MessageEvent<PageWorkerRequest>) => {
  if (data.type === "start") {
    ({ path, readAhead } = data);
    try { store = openStore(); } catch { /* the first read tries again, and tells */ }
    post({ ready: true });
    return;
  }
  try {
    store ??= openStore();
    if (data.type === "blocks") {
      const { ranges, truncated, revision, storedMessageCount } = store.readDisplayBlocks(data.id, data.request)
        ?? { ranges: "", truncated: false, revision: null, storedMessageCount: null };
      const bytes = encoder.encode(ranges);
      post({ read: data.read, blocks: { ranges: bytes, truncated, revision, storedMessageCount } }, [bytes.buffer as ArrayBuffer]);
      return;
    }
    const older = store.readPages(data.request, first => post({ read: data.read, first }));
    if (older) post({ read: data.read, older });
  } catch (error) {
    // The database may have been replaced: open it anew next time.
    try { store?.close(); } catch { /* it is given up either way */ }
    store = undefined;
    post({ read: data.read, error: error instanceof Error ? error.message : String(error) });
  }
};
