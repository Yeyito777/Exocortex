/**
 * Adds folded copies to the long display entries stored before schema v16
 * (display-parts.ts), newest conversations first, then exits. Interrupted, it
 * goes on where it was at the next start: display_folds_pending is what is left.
 */
import { SqliteConversationStore } from "./sqlite-conversation-store";

export type DisplayFoldEvent = { type: "done"; entries: number; failed: number; ms: number } | { type: "failed"; error: string };

const post = (event: DisplayFoldEvent) => globalThis.postMessage(event);

globalThis.onmessage = async (event: MessageEvent<{ path: string }>) => {
  const started = performance.now();
  let entries = 0, failed = 0;
  try {
    const store = new SqliteConversationStore({ path: event.data.path });
    store.db.exec("PRAGMA wal_autocheckpoint=0"); // checkpoints are wal-checkpoint-worker.ts's
    for (let id = store.nextUnfolded(); id; id = store.nextUnfolded()) {
      for (const index of store.unfoldedEntries(id)) {
        const at = performance.now();
        // An unreadable entry stays as it is: reading it reports it.
        try { store.foldStoredEntry(id, index); entries++; } catch { failed++; }
        // A quarter of one CPU at most, and never the write lock back to back.
        await Bun.sleep(Math.max(10, 3 * (performance.now() - at)));
      }
      store.finishFolding(id);
      await Bun.sleep(2);
    }
    store.close();
    post({ type: "done", entries, failed, ms: performance.now() - started });
  } catch (error) {
    post({ type: "failed", error: error instanceof Error ? error.message : String(error) });
  }
};
