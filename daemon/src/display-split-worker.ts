/**
 * Splits entries for display-splitting.ts, newest conversations first.
 * It only reads the database: whoever writes the daemon's database stores each piece
 * and answers before the next is sent.
 */
import type { DisplaySplitEvent, DisplaySplitRequest } from "./display-splitting";
import { SqliteConversationStore, type SplitEntry } from "./sqlite-conversation-store";

/** What one insert may hold other writes up with, unless a single part is larger. */
const PIECE_CHARS = 256 * 1024;

const size = (part: SplitEntry["parts"][number]) => part.fold.length + part.full.length;
let answered: (stored: boolean) => void = () => {};
const post = (event: DisplaySplitEvent) => globalThis.postMessage(event);
const ask = (event: DisplaySplitEvent) => new Promise<boolean>(resolve => { answered = resolve; post(event); });

async function send(id: string, index: number, { payloadHash, parts, payload }: SplitEntry): Promise<boolean> {
  let firstPart = 0;
  do {
    let end = firstPart, chars = 0;
    while (end < parts.length && (end === firstPart || chars + size(parts[end]!) <= PIECE_CHARS)) {
      chars += size(parts[end]!);
      end++;
    }
    const split = { payloadHash, firstPart, parts: parts.slice(firstPart, end), ...(end === parts.length ? { payload } : {}) };
    if (!await ask({ type: "store", id, index, split })) return false;
    firstPart = end;
    await Bun.sleep(10);
  } while (firstPart < parts.length);
  return true;
}

async function run(path: string): Promise<void> {
  const started = performance.now();
  let entries = 0, failed = 0;
  const store = new SqliteConversationStore({ path, readonly: true });
  // Again until none is left: a conversation cloned meanwhile brings its own.
  for (let ids = store.unsplitConversations(); ids.length; ids = store.unsplitConversations()) {
    let finished: string[] = [];
    for (const [nth, id] of ids.entries()) {
      for (const index of store.unsplitEntries(id)) {
        const at = performance.now();
        let split: SplitEntry | null = null;
        // An unreadable entry stays as it is: reading it reports it.
        try { split = store.splitStoredEntry(id, index); } catch { failed++; }
        // A quarter of one CPU at most.
        await Bun.sleep(Math.max(10, 3 * (performance.now() - at)));
        if (split && await send(id, index, split)) entries++;
      }
      finished.push(id);
      if (finished.length < 100 && nth < ids.length - 1) continue;
      await ask({ type: "finished", ids: finished });
      finished = [];
      await Bun.sleep(10);
    }
  }
  store.close();
  post({ type: "done", entries, failed, ms: performance.now() - started });
}

globalThis.onmessage = (event: MessageEvent<DisplaySplitRequest>) => {
  if (event.data.type === "answer") answered(event.data.stored);
  else run(event.data.path).catch(error => post({ type: "failed", error: error instanceof Error ? error.message : String(error) }));
};
