/** Reads pages of chats for page-reads.ts. */
import type { PageWorkerRequest, PageWorkerResponse } from "./page-reads";
import { SqliteConversationStore } from "./sqlite-conversation-store";

let path: string;
let store: SqliteConversationStore | undefined;

const post = (response: PageWorkerResponse) => globalThis.postMessage(response);

globalThis.onmessage = ({ data }: MessageEvent<PageWorkerRequest>) => {
  if (data.type === "start") {
    ({ path } = data);
    try { store = new SqliteConversationStore({ path, readonly: true, readAhead: true }); } catch { /* the first read tries again, and tells */ }
    post({ ready: true });
    return;
  }
  try {
    store ??= new SqliteConversationStore({ path, readonly: true, readAhead: true });
    const older = store.readPages(data.request, first => post({ read: data.read, first }));
    if (older) post({ read: data.read, older });
  } catch (error) {
    // The database may have been replaced: open it anew next time.
    try { store?.close(); } catch { /* it is given up either way */ }
    store = undefined;
    post({ read: data.read, error: error instanceof Error ? error.message : String(error) });
  }
};
