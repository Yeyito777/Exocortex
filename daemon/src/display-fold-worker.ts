/**
 * Makes the folded copies for display-folding.ts, newest conversations first.
 * It only reads the database: the daemon's own connection stores each piece
 * and answers before the next is sent.
 */
import type { DisplayFoldEvent, DisplayFoldRequest } from "./display-folding";
import { SqliteConversationStore, type FoldedCopy } from "./sqlite-conversation-store";

/** What one insert may hold the daemon's main thread with, unless a single part is larger. */
const PIECE_CHARS = 256 * 1024;

let answered: (stored: boolean) => void = () => {};
const post = (event: DisplayFoldEvent) => globalThis.postMessage(event);
const ask = (event: DisplayFoldEvent) => new Promise<boolean>(resolve => { answered = resolve; post(event); });

async function send(id: string, index: number, { payloadHash, parts, head }: FoldedCopy): Promise<boolean> {
  let firstPart = 0;
  do {
    let end = firstPart, chars = 0;
    while (end < parts.length && (end === firstPart || chars + parts[end]!.fold.length + (parts[end]!.full?.length ?? 0) <= PIECE_CHARS)) {
      chars += parts[end]!.fold.length + (parts[end]!.full?.length ?? 0);
      end++;
    }
    const copy = { payloadHash, firstPart, parts: parts.slice(firstPart, end), ...(end === parts.length ? { head } : {}) };
    if (!await ask({ type: "store", id, index, copy })) return false;
    firstPart = end;
    await Bun.sleep(10);
  } while (firstPart < parts.length);
  return true;
}

async function run(path: string): Promise<void> {
  const started = performance.now();
  let entries = 0, failed = 0;
  const store = new SqliteConversationStore({ path, readonly: true });
  for (let id = store.nextUnfolded(); id; id = store.nextUnfolded()) {
    for (const index of store.unfoldedEntries(id)) {
      const at = performance.now();
      let copy: FoldedCopy | null = null;
      // An unreadable entry stays as it is: reading it reports it.
      try { copy = store.foldStoredEntry(id, index); } catch { failed++; }
      // A quarter of one CPU at most.
      await Bun.sleep(Math.max(10, 3 * (performance.now() - at)));
      if (copy && await send(id, index, copy)) entries++;
    }
    await ask({ type: "finished", id });
    await Bun.sleep(2);
  }
  store.close();
  post({ type: "done", entries, failed, ms: performance.now() - started });
}

globalThis.onmessage = (event: MessageEvent<DisplayFoldRequest>) => {
  if (event.data.type === "answer") answered(event.data.stored);
  else run(event.data.path).catch(error => post({ type: "failed", error: error instanceof Error ? error.message : String(error) }));
};
