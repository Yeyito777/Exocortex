/** Readonly checkpoint/tail and requested-chunk verification, with cooperative I/O. */
import { randomUUID } from "node:crypto";
import { SqliteConversationStore } from "./sqlite-conversation-store";
import { isReplayHistoryMessage, type StoredMessage } from "./messages";
import type { ArchiveHashCursor, ConversationLoadRequest, ConversationLoadResponse, ConversationLoadResult } from "./conversation-load-protocol";
import { checkpointTailHasher, type ReplayHash } from "./checkpoint-tail-integrity";

const stores = new Map<string, SqliteConversationStore>();
const restoreStores = new Map<string, SqliteConversationStore>();
/** `ends`: states after a tail that was hashed before, newest last, so an append hashes only what it adds. */
type Prefix = { hash: ReplayHash; historyCount: number; hashes: Array<[number, string]>; ends: TailEnd[] };
type TailEnd = ArchiveHashCursor & { state: ReplayHash };
/** A turn hashes the transcript and a copy with the queued message on it: the last few ends cover both. */
const MAX_TAIL_ENDS = 4;
const digest = (hash: ReplayHash) => hash.copy().digest("hex").slice(0, 24);
const prefixes = new Map<string, Prefix>();
type Read = NonNullable<ReturnType<SqliteConversationStore["loadRuntimeWindow"]>>;
const cache = new Map<string, { read: Read; token: string; bytes: number }>();
let cacheBytes = 0;
const CACHE_BYTES = 64 * 1024 * 1024;
const CACHE_ENTRIES = 8;
const MAX_ENTRY_BYTES = CACHE_BYTES / 2;
const ENTRY_OVERHEAD = 4096;
// Content alone can rule out admission. Still charge the actual serialized
// result below, including provider state, metadata, and hash proofs.
const MAX_CONTENT_BYTES = (MAX_ENTRY_BYTES - ENTRY_OVERHEAD) / 2;
const jobs: Array<Extract<ConversationLoadRequest, { type: "load" | "prefetch" | "tools" }>> = [];
let working = false;

function storeFor(path: string, restoring = false) {
  const map = restoring ? restoreStores : stores;
  let store = map.get(path);
  if (!store) { store = new SqliteConversationStore({ path, readonly: true }); map.set(path, store); }
  return store;
}
function removeCached(key: string) {
  const entry = cache.get(key);
  if (entry) cacheBytes -= entry.bytes;
  cache.delete(key);
}
function cached(key: string, token: string | null): Read | null {
  const entry = cache.get(key);
  if (!entry) return null;
  if (entry.token !== token) { removeCached(key); return null; }
  cache.delete(key); cache.set(key, entry);
  return entry.read;
}
function retain(key: string, token: string, read: Read) {
  if (!read.result.validatedActiveContext || !read.result.window?.prefixSequence) return false;
  // Bodies are only the actual tail. Never cache full/uncompacted archives.
  const bytes = Buffer.byteLength(JSON.stringify(read.result)) * 2
    + (read.result.window.sparse ? 0 : read.result.window.prefixSequence * 320) + ENTRY_OVERHEAD;
  if (bytes > MAX_ENTRY_BYTES) return false;
  removeCached(key);
  while (cache.size && (cacheBytes + bytes > CACHE_BYTES || cache.size >= CACHE_ENTRIES)) removeCached(cache.keys().next().value!);
  cache.set(key, { read, token, bytes }); cacheBytes += bytes;
  return true;
}
function send(response: ConversationLoadResponse) { globalThis.postMessage(response); }

async function pump() {
  if (working) return;
  working = true;
  try {
    while (jobs.length) {
      const interactive = jobs.findIndex(job => job.type !== "prefetch");
      let request = jobs.splice(interactive < 0 ? 0 : interactive, 1)[0];
      try {
        const store = storeFor(request.path);
        if(request.type==="tools"){send({requestId:request.requestId,outputs:store.loadToolOutputs(request.id,request.toolCallIds)});continue;}
        if (request.type === "prefetch" && !store.runtimeArchiveFitsCache(request.id, MAX_CONTENT_BYTES)) {
          send({ requestId: request.requestId, warmed: false }); continue;
        }
        const key = JSON.stringify([request.path, request.id]);
        const token = store.runtimeCacheToken(request.id);
        const full = request.type === "load" && request.full;
        let loaded = full ? null : cached(key, token);
        const cacheHit = !!loaded;
        let cancelled = false;
        if (!loaded) {
          const reader = store.readRuntimeWindow(request.id, randomUUID(), full);
          try {
            let step = reader.next();
            while (!step.done) {
              // Process urgent hashes/Stop-independent requests between batches.
              await new Promise<void>(resolve => setImmediate(resolve));
              if (request.type === "prefetch" && jobs.some(job => job.type === "load"
                  && (job.id !== request.id || job.path !== request.path || job.full))) {
                reader.return(null); cancelled = true; break;
              }
              step = reader.next();
            }
            if (step.done) loaded = step.value;
          } finally { reader.return(null); }
          // Never cache a snapshot changed during the read. Unrelated commits
          // do not invalidate it; trigger coverage is checked with schema changes.
          if (loaded && !full && token && loaded.result.window?.prefixSequence
              && store.runtimeCacheToken(request.id) === token && store.runtimeArchiveFitsCache(request.id, MAX_CONTENT_BYTES)) {
            retain(key, token, loaded);
          }
        }
        if (request.type === "prefetch") {
          const current = store.runtimeCacheToken(request.id);
          const warmed = !cancelled && !!cached(key, current);
          send({ requestId: request.requestId, warmed });
          // A large provider payload can put an apparently small tail over
          // budget. Give a waiting same-chat load this verified snapshot once,
          // without retaining it or making the foreground repeat the scan.
          if (warmed || !loaded || !current || current !== loaded.result.readRevision) continue;
          const joined = jobs.findIndex(job => job.type === "load" && !job.full
            && job.path === request.path && job.id === request.id);
          if (joined < 0) continue;
          request = jobs.splice(joined, 1)[0];
        }
        let result: ConversationLoadResult | null = null;
        if (loaded) {
          const handle = randomUUID();
          result = { ...loaded.result,
            window: loaded.result.window ? { ...loaded.result.window, handle } : undefined,
            loadDiagnostics: {
              ...loaded.result.loadDiagnostics, cacheHit,
              archiveRowsRead: cacheHit ? 0 : loaded.result.loadDiagnostics?.archiveRowsRead ?? loaded.result.conversation.messages.length,
              ...(cacheHit ? { archivedBodiesRead: 0 } : {}),
            },
          };
          if (result.window) prefixes.set(handle, {
            hash: loaded.baseHash.copy(), historyCount: result.window.prefixHistoryCount, hashes: loaded.prefixHashes,
            ends: [tailEnd(loaded.tailHash, result.window, result.conversation.messages)],
          });
        }
        send({ requestId: request.requestId, result });
      } catch (error) {
        send({ requestId: request.requestId, error: error instanceof Error ? error.message : String(error) });
      }
    }
  } finally { working = false; }
}

function tailEnd(state: ReplayHash, window: NonNullable<ConversationLoadResult["window"]>, messages: StoredMessage[]): TailEnd {
  const tail = window.sparse ? messages : messages.slice(window.prefixSequence);
  return { position: tail.length, historyCount: window.prefixHistoryCount + tail.filter(isReplayHistoryMessage).length, hash: digest(state), state };
}

globalThis.onmessage = (event: MessageEvent<ConversationLoadRequest>) => {
  const request = event.data;
  if (request.type === "instructions") {
    // A cooperative runtime scan may be holding the normal connection's
    // snapshot. Use the other connection, like an urgent hash restoration.
    try {
      send({ requestId: request.requestId, instructions: storeFor(request.path, true).loadSystemInstructions(request.id) });
    } catch (error) {
      send({ requestId: request.requestId, error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }
  if (request.type === "release") { prefixes.delete(request.handle); return; }
  if (request.type === "load" || request.type === "prefetch" || request.type === "tools") { jobs.push(request); void pump(); return; }
  try {
    let prefix = prefixes.get(request.window.handle);
    if(!prefix && request.window.hashAnchor){
      prefix={hash:checkpointTailHasher(request.window.hashAnchor),historyCount:request.window.prefixHistoryCount,
        hashes:[[request.window.hashAnchor.historyCount,request.window.hashAnchor.hash]],ends:[]};
      prefixes.set(request.window.handle,prefix);
    }
    if (!prefix) {
      // Separate connection: an interrupted/cooperative cold read may still own
      // a transaction on the normal connection. Never restore inside that txn.
      const restored = storeFor(request.path, true).loadPrefixHash(request.window.conversationId, request.window.prefixSequence);
      if (restored.historyCount !== request.window.prefixHistoryCount
          || digest(restored.hash) !== request.window.prefixHash) {
        throw new Error("Archived prefix changed while restoring its hash state");
      }
      prefix = { ...restored, hashes: [], ends: [] };
      prefixes.set(request.window.handle, prefix);
    }
    const from = request.from;
    const known = from && prefix.ends.findLast(end => end.position === from.position && end.historyCount === from.historyCount && end.hash === from.hash);
    if (from && !known) { send({ requestId: request.requestId, staleCursor: true }); return; }
    const hash = (known?.state ?? prefix.hash).copy();
    const hashes = new Map(known ? [] : prefix.hashes);
    let count = known?.historyCount ?? prefix.historyCount;
    if(!request.window.hashAnchor || count>request.window.hashAnchor.historyCount)hashes.set(count, digest(hash));
    for (const message of request.tail) {
      if (isReplayHistoryMessage(message)) {
        if(!request.window.hashAnchor || count>=request.window.hashAnchor.historyCount){
          hash.update(JSON.stringify({ role: message.role, content: message.content, providerData: message.providerData ?? null }));
          hash.update("\n");
        }
        count++;
      }
      if(!request.window.hashAnchor || count>request.window.hashAnchor.historyCount)hashes.set(count, digest(hash));
    }
    prefix.ends.push({ position: (from?.position ?? 0) + request.tail.length, historyCount: count, hash: digest(hash), state: hash });
    if (prefix.ends.length > MAX_TAIL_ENDS) prefix.ends.shift();
    send({ requestId: request.requestId, hashes: [...hashes] });
  } catch (error) {
    send({ requestId: request.requestId, error: error instanceof Error ? error.message : String(error) });
  }
};
