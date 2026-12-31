/**
 * Readonly checkpoint/tail and requested-chunk verification, a batch at a time.
 * A chat of 50,000 rows takes seconds, so the jobs take turns (see nextJob).
 */
import { randomUUID } from "node:crypto";
import { SHORT_LOAD_MIN_ROWS } from "./load-start";
import { SqliteConversationStore } from "./sqlite-conversation-store";
import { isReplayHistoryMessage, type StoredMessage } from "./messages";
import type { ArchiveHashCursor, ConversationLoadPiece, ConversationLoadRequest, ConversationLoadResponse, ConversationLoadResult } from "./conversation-load-protocol";
import { checkpointTailHasher, updateCheckpointTailHash, type ReplayHash } from "./checkpoint-tail-integrity";

/** One connection per path for hashes, instructions and questions, which never wait for a job. */
const urgentStores = new Map<string, SqliteConversationStore>();
/** A job reads one snapshot across its turns, so each has a connection of its own; two are kept for the next. */
const idleStores: SqliteConversationStore[] = [];
const IDLE_STORES = 2;
/** `ends`: states after a tail that was hashed before, newest last, so an append hashes only what it adds. */
type Prefix = { hash: ReplayHash; historyCount: number; hashes: Array<[number, string]>; ends: TailEnd[] };
type TailEnd = ArchiveHashCursor & { state: ReplayHash };
/** A turn hashes the transcript and a copy with the queued message on it: the last few ends cover both. */
const MAX_TAIL_ENDS = 4;
const digest = (hash: ReplayHash) => hash.copy().digest("hex").slice(0, 24);
const prefixes = new Map<string, Prefix>();
type Read = NonNullable<ReturnType<SqliteConversationStore["loadRuntimeWindow"]>>;
const cache = new Map<string, { read: Read; token: string; bytes: number; short: boolean }>();
let cacheBytes = 0;
const CACHE_BYTES = 64 * 1024 * 1024;
const CACHE_ENTRIES = 8;
const MAX_ENTRY_BYTES = CACHE_BYTES / 2;
const ENTRY_OVERHEAD = 4096;
// Content alone can rule out admission. Still charge the actual serialized
// result below, including provider state, metadata, and hash proofs.
const MAX_CONTENT_BYTES = (MAX_ENTRY_BYTES - ENTRY_OVERHEAD) / 2;
type JobRequest = Extract<ConversationLoadRequest, { type: "load" | "prefetch" | "tools" }>;
interface Job {
  request: JobRequest;
  key: string;
  store: SqliteConversationStore;
  turns: number;
  read?: { rows: ReturnType<SqliteConversationStore["readRuntimeWindow"]>; token: string | null };
}
const queued: JobRequest[] = [];
const active: Job[] = [];
const ACTIVE_JOBS = 8;
/** After this many turns (2,048 rows) a load counts as long: the long ones finish in the order they came. */
const LONG_TURNS = 16;
let working = false;

/** Rows per message to the main thread, and how many of those it may have waiting, so that it is never held up for long. */
const PIECE_ROWS = 64;
const PIECES_AHEAD = 8;
const deliveries = new Map<number, { ahead: number; more?: () => void }>();

function urgentStore({ path, readAhead }: { path: string; readAhead: Int32Array }) {
  let store = urgentStores.get(path);
  if (!store) { store = new SqliteConversationStore({ path, readonly: true, readAhead }); urgentStores.set(path, store); }
  return store;
}
function takeStore({ path, readAhead }: JobRequest) {
  const index = idleStores.findIndex(store => store.path === path);
  if (index >= 0) return idleStores.splice(index, 1)[0];
  return new SqliteConversationStore({
    path, readonly: true, readAhead, transferRuntimeReads: true, laneFull: () => active.length >= ACTIVE_JOBS,
  });
}
function giveStore(store: SqliteConversationStore) {
  idleStores.push(store);
  if (idleStores.length > IDLE_STORES) idleStores.shift()!.close();
}
function removeCached(key: string) {
  const entry = cache.get(key);
  if (entry) cacheBytes -= entry.bytes;
  cache.delete(key);
}
function cached(key: string, token: string | null, short: boolean): Read | null {
  const entry = cache.get(key);
  if (!entry) return null;
  if (entry.token !== token) { removeCached(key); return null; }
  const { window, conversation } = entry.read.result;
  // Only a session resume can use a recent part. Conversely, a previous
  // whole read for a switch should not cost a resume tens of thousands of rows.
  if (window?.sparse?.recent && !short) return null;
  if (short && !entry.short && conversation.provider === "anthropic" && conversation.messages.length >= SHORT_LOAD_MIN_ROWS) return null;
  cache.delete(key); cache.set(key, entry);
  return entry.read;
}
function retain(key: string, token: string, read: Read, short: boolean) {
  if (!read.result.validatedActiveContext || !read.result.window?.prefixSequence) return false;
  // Bodies are only the actual tail. Never cache full/uncompacted archives.
  // JSON skips the Map of older notices in a recent part.
  const notices = read.result.window.sparse?.recent?.notices;
  const bytes = Buffer.byteLength(JSON.stringify(read.result)) * 2
    + (notices ? Buffer.byteLength(JSON.stringify([...notices])) * 2 : 0)
    + (read.result.window.sparse ? 0 : read.result.window.prefixSequence * 320) + ENTRY_OVERHEAD;
  if (bytes > MAX_ENTRY_BYTES) return false;
  removeCached(key);
  while (cache.size && (cacheBytes + bytes > CACHE_BYTES || cache.size >= CACHE_ENTRIES)) removeCached(cache.keys().next().value!);
  cache.set(key, { read, token, bytes, short }); cacheBytes += bytes;
  return true;
}
function send(response: ConversationLoadResponse | ConversationLoadPiece) { globalThis.postMessage(response); }

const keyOf = (request: JobRequest) => JSON.stringify([request.path, request.id]);

function admit() {
  for (let i = 0; i < queued.length && active.length < ACTIVE_JOBS;) {
    const request = queued[i], key = keyOf(request);
    // A load of a chat being read waits for that read, and takes its result if it can.
    if (request.type !== "tools" && active.some(job => job.key === key && job.request.type !== "tools")) { i++; continue; }
    queued.splice(i, 1);
    try { active.push({ request, key, store: takeStore(request), turns: 0 }); }
    catch (error) { fail(request.requestId, error); }
  }
}

/** The job that has read least, so a small chat never waits for a large one; speculation last. */
function nextJob(): Job | undefined {
  const rank = (job: Job) => job.request.type === "prefetch" && !queued.some(request => keyOf(request) === job.key)
    ? LONG_TURNS + 1 : Math.min(job.turns, LONG_TURNS);
  return active.reduce<Job | undefined>((best, job) => best && rank(best) <= rank(job) ? best : job, undefined);
}

async function pump() {
  if (working) return;
  working = true;
  try {
    for (;;) {
      admit();
      const job = nextJob();
      if (!job) return;
      let done = true;
      try { done = takeTurn(job); } catch (error) { fail(job.request.requestId, error); }
      if (done) {
        active.splice(active.indexOf(job), 1);
        try { job.read?.rows.return(null); } finally { giveStore(job.store); }
      }
      // Hashes, instructions and new requests come in between turns.
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  } finally { working = false; }
}

/** One batch of a job; true when the job is done. */
function takeTurn(job: Job): boolean {
  const { request, key, store } = job;
  job.turns++;
  if (request.type === "tools") {
    send({ requestId: request.requestId, outputs: store.loadToolOutputs(request.id, request.toolCallIds) });
    return true;
  }
  const full = request.type === "load" && request.full;
  // Opening a chat should warm the same window as an ordinary first turn.
  const short = request.type === "prefetch" || request.short;
  if (!job.read) {
    if (request.type === "prefetch" && !store.runtimeArchiveFitsCache(request.id, MAX_CONTENT_BYTES)) {
      send({ requestId: request.requestId, warmed: false });
      return true;
    }
    const token = store.runtimeCacheToken(request.id);
    const hit = full ? null : cached(key, token, short);
    if (hit) { finish(request, key, store, hit, true); return true; }
    job.read = { rows: store.readRuntimeWindow(request.id, randomUUID(), full, false, short), token };
  }
  const step = job.read.rows.next();
  if (!step.done) return false;
  const loaded = step.value, { token } = job.read;
  // Never cache a snapshot changed during the read. Unrelated commits
  // do not invalidate it; trigger coverage is checked with schema changes.
  if (loaded && !full && token && loaded.result.window?.prefixSequence
      && store.runtimeCacheToken(request.id) === token && store.runtimeArchiveFitsCache(request.id, MAX_CONTENT_BYTES)) {
    retain(key, token, loaded, short);
  }
  finish(request, key, store, loaded, false);
  return true;
}

function finish(request: JobRequest, key: string, store: SqliteConversationStore, loaded: Read | null, cacheHit: boolean) {
  if (request.type === "prefetch") {
    const current = store.runtimeCacheToken(request.id);
    const warmed = !!cached(key, current, true);
    send({ requestId: request.requestId, warmed });
    // A large provider payload can put an apparently small tail over
    // budget. Give a waiting same-chat load this verified snapshot once,
    // without retaining it or making the foreground repeat the scan.
    if (warmed || !loaded || !current || current !== loaded.result.readRevision) return;
    const joined = queued.findIndex(other => other.type === "load" && !other.full
      && (other.short || !loaded.result.window?.sparse?.recent) && keyOf(other) === key);
    if (joined < 0) return;
    request = queued.splice(joined, 1)[0];
  }
  if (!loaded) { send({ requestId: request.requestId, result: null }); return; }
  // Adoption stores this newly discovered resume point outside the transcript.
  // Its revision stays the same, so another load must check for it on disk.
  if (loaded.result.leftLoadStart && cache.get(key)?.read === loaded) removeCached(key);
  const handle = randomUUID();
  const result: ConversationLoadResult = { ...loaded.result,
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
  void deliver(request.requestId, result);
}

/** The rows in pieces, each acknowledged by a "more", then the result without them. */
async function deliver(requestId: number, result: ConversationLoadResult) {
  const { conversation, hashes } = result, { messages } = conversation;
  const delivery: { ahead: number; more?: () => void } = { ahead: 0 };
  deliveries.set(requestId, delivery);
  try {
    for (let start = 0; start < Math.max(messages.length, hashes.length); start += PIECE_ROWS) {
      if (delivery.ahead === PIECES_AHEAD) await new Promise<void>(resolve => { delivery.more = resolve; });
      delivery.ahead++;
      send({ requestId, piece: { messages: messages.slice(start, start + PIECE_ROWS), hashes: hashes.slice(start, start + PIECE_ROWS) } });
    }
    send({ requestId, result: { ...result, conversation: { ...conversation, messages: [] }, hashes: [] } });
  } catch (error) { fail(requestId, error); }
  finally { deliveries.delete(requestId); }
}

function fail(requestId: number, error: unknown) {
  send({ requestId, error: error instanceof Error ? error.message : String(error) });
}

function tailEnd(state: ReplayHash, window: NonNullable<ConversationLoadResult["window"]>, messages: StoredMessage[]): TailEnd {
  const tail = window.sparse ? messages : messages.slice(window.prefixSequence);
  return { position: tail.length, historyCount: window.prefixHistoryCount + tail.filter(isReplayHistoryMessage).length, hash: digest(state), state };
}

globalThis.onmessage = (event: MessageEvent<ConversationLoadRequest>) => {
  const request = event.data;
  if (request.type === "more") {
    const delivery = deliveries.get(request.requestId);
    if (delivery) { delivery.ahead--; delivery.more?.(); }
    return;
  }
  if (request.type === "instructions") {
    try { send({ requestId: request.requestId, instructions: urgentStore(request).loadSystemInstructions(request.id) }); }
    catch (error) { fail(request.requestId, error); }
    return;
  }
  if (request.type === "ask") {
    try { send({ requestId: request.requestId, answer: (urgentStore(request)[request.question] as (...args: unknown[]) => unknown)(...request.args) }); }
    catch (error) { fail(request.requestId, error); }
    return;
  }
  if (request.type === "release") { prefixes.delete(request.handle); return; }
  if (request.type === "load" || request.type === "prefetch" || request.type === "tools") { queued.push(request); void pump(); return; }
  try {
    let prefix = prefixes.get(request.window.handle);
    if(!prefix && request.window.hashAnchor){
      prefix={hash:checkpointTailHasher(request.window.hashAnchor),historyCount:request.window.prefixHistoryCount,
        hashes:[[request.window.hashAnchor.historyCount,request.window.hashAnchor.hash]],ends:[]};
      prefixes.set(request.window.handle,prefix);
    }
    if (!prefix) {
      const restored = urgentStore(request).loadPrefixHash(request.window.conversationId, request.window.prefixSequence);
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
          updateCheckpointTailHash(hash, message);
        }
        count++;
      }
      if(!request.window.hashAnchor || count>request.window.hashAnchor.historyCount)hashes.set(count, digest(hash));
    }
    prefix.ends.push({ position: (from?.position ?? 0) + request.tail.length, historyCount: count, hash: digest(hash), state: hash });
    if (prefix.ends.length > MAX_TAIL_ENDS) prefix.ends.shift();
    send({ requestId: request.requestId, hashes: [...hashes] });
  } catch (error) { fail(request.requestId, error); }
};
