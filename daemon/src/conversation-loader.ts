import { sqliteConversationStorePath, type SqliteConversationStore } from "./sqlite-conversation-store";
import { existsSync } from "node:fs";
import { performanceProfilingEnabled } from "@exocortex/shared/config";
import { batchPerTick } from "./batch-per-tick";
import { readAheadSlot } from "./chat-read-ahead";
import { job } from "./freeze-monitor";
import { log } from "./log";
import type { StoredMessage } from "./messages";
import { ArrivedMessages } from "./chat-writes";
import type { ArchiveHashCursor, ConversationLoadPiece, ConversationLoadRequest, ConversationLoadResponse, ConversationLoadResult, ConversationRead, StoreQuestion } from "./conversation-load-protocol";
import {
  archiveWindow, archiveHashesAreCurrent, archiveProofSnapshot, archiveProofSnapshotMatches, bindArchiveHashProof,
  archiveGrowth, extendArchiveHashProof,
} from "./conversation-window";

// Two lanes, each of which gives its loads turns, so a large chat holds up no other.
// Background warming uses lane 1; hashes retain their native-state owner.
const workers: Array<Worker | null> = [null, null];
// Adopting a loaded chat can immediately prepare and send its first model
// request. Sixty such continuations in one tick stall other clients for
// over 100 ms. Only the final chat results share this budget across lanes.
const waitForDelivery = batchPerTick(3);
const affinity = new Map<string, number>();
const owners = new Map<string, number>();
const activeLoads = new Map<string, number>();
const PROFILE_RUNTIME_LOADS = performanceProfilingEnabled();
let nextId = 0;
let prewarmTimer: ReturnType<typeof setTimeout> | undefined;
let backgroundKey: string | null = null;
interface Pending {
  lane: number; resolve: (response: ConversationLoadResponse) => void;
  reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>;
  arrived: ArrivedMessages; hashes: Array<[number, string]>;
  questionKey?: string;
  waiting?: Extract<ConversationRead, { type: "ask" }>;
}
const pending = new Map<number, Pending>();

function stopLane(lane: number, reason: string) {
  const worker = workers[lane];
  workers[lane] = null;
  worker?.terminate();
  for (const [id, request] of pending) if (request.lane === lane) {
    clearTimeout(request.timer); request.reject(new Error(reason)); pending.delete(id);
  }
  for (const [handle, owner] of owners) if (owner === lane) owners.delete(handle);
  for (const [key, owner] of affinity) if (owner === lane) affinity.delete(key);
}
export function stopConversationLoader(reason = "Conversation loader stopped"): void {
  clearTimeout(prewarmTimer); prewarmTimer = undefined;
  for (let lane = 0; lane < workers.length; lane++) stopLane(lane, reason);
}
/** Tests: no request, prefetch or scheduled prewarm is outstanding, so the workers can be reused. */
export function conversationLoaderIdleForTest(): boolean {
  return pending.size === 0 && prewarmTimer === undefined && backgroundKey === null;
}
function getWorker(lane: number): Worker {
  if (workers[lane]) return workers[lane]!;
  const source = new URL("./conversation-load-worker.ts", import.meta.url);
  // Bun embeds explicit worker entrypoints as .js; source installs use .ts.
  const entry = existsSync(source) ? source : new URL("./conversation-load-worker.js", import.meta.url);
  const current = new Worker(entry.href, { type: "module" });
  (current as Worker & { unref?: () => void }).unref?.();
  const receive = (data: ConversationLoadResponse | ConversationLoadPiece) => job("receive loaded chat", () => {
    const request = pending.get(data.requestId);
    if (!request || request.lane !== lane || workers[lane] !== current) return;
    if ("piece" in data) {
      // A worker can refill its window faster than the event loop drains
      // it. Let other clients run before asking for more, even on a load
      // that has not yet reached the final-result delivery budget.
      const { requestId } = data;
      setImmediate(() => {
        if (pending.has(requestId)) current.postMessage({ type: "more", requestId } satisfies ConversationLoadRequest);
      });
      request.timer.refresh();
      request.arrived.add(data.piece.messages);
      for (const hash of data.piece.hashes) request.hashes.push(hash);
      return;
    }
    pending.delete(data.requestId); clearTimeout(request.timer);
    if ("result" in data && data.result) {
      data.result.conversation.messages = request.arrived.messages;
      data.result.arrived = request.arrived;
      data.result.hashes = request.hashes;
    }
    if (data.error) request.reject(new Error(data.error));
    else request.resolve(data);
    if (request.questionKey && pending.size) dispatchQuestions();
  });
  current.onmessage = ({ data }: MessageEvent<ConversationLoadResponse | ConversationLoadPiece>) => {
    // Keep the request pending until delivery. A lane that stops in the
    // meantime rejects it, and receive checks the worker and request again.
    const wait = "result" in data && data.result && waitForDelivery();
    if (wait) void wait.then(() => receive(data));
    else receive(data);
  };
  current.onerror = event => {
    if (workers[lane] === current) stopLane(lane, `Conversation loader failed: ${event.message}`);
  };
  current.addEventListener("close", () => { if (workers[lane] === current) stopLane(lane, "Conversation loader exited"); });
  workers[lane] = current;
  return current;
}
function post(requestId: number, entry: Pending, request: ConversationRead): boolean {
  try {
    workers[entry.lane]!.postMessage({ ...request, requestId, readAhead: readAheadSlot(request.path) } satisfies ConversationLoadRequest);
    return true;
  } catch (error) {
    pending.delete(requestId); clearTimeout(entry.timer);
    entry.reject(error instanceof Error ? error : new Error(String(error)));
    return false;
  }
}

// A question can scan thousands of cold prompts synchronously. Give each
// free worker a small batch from the pending FIFO, preserving deadlines
// and order within a chat. Four amortizes the round trip on warm bursts
// without stranding a whole burst behind a single cold read.
function dispatchQuestions() {
  const active = new Map<string, number>();
  const slots = workers.map<number>(worker => worker ? 4 : 0);
  for (const entry of pending.values()) {
    if (entry.questionKey && !entry.waiting) {
      active.set(entry.questionKey, entry.lane);
      // When only one worker has started there is nowhere to redistribute.
      if (workers[1 - entry.lane]) slots[entry.lane] = 0;
    }
  }
  for (const [id, entry] of pending) {
    if (!entry.waiting) continue;
    const key = entry.questionKey!, owner = active.get(key);
    if (owner !== undefined) entry.lane = owner;
    else if (!slots[entry.lane] && slots[1 - entry.lane]) entry.lane = 1 - entry.lane;
    if (!slots[entry.lane]) continue;
    const request = entry.waiting;
    entry.waiting = undefined;
    if (post(id, entry, request)) {
      active.set(key, entry.lane);
      slots[entry.lane]! -= 1;
    }
  }
}

function rpc(request: ConversationRead, lane: number): Promise<ConversationLoadResponse> {
  if (pending.size >= 128) return Promise.reject(new Error("Conversation loader queue is full"));
  getWorker(lane);
  const requestId = ++nextId;
  return new Promise((resolve, reject) => {
    // Snapshot delayed arguments on submission just as postMessage would.
    const waiting = request.type === "ask" && pending.size ? structuredClone(request) : undefined;
    const entry: Pending = {
      lane, resolve, reject, waiting, arrived: new ArrivedMessages(), hashes: [],
      questionKey: request.type === "ask" ? keyFor(request.path, String(request.args[0] ?? "")) : undefined,
      timer: setTimeout(() => stopLane(entry.lane, "Conversation loader timed out"), 120_000),
    };
    pending.set(requestId, entry);
    if (waiting) dispatchQuestions();
    else post(requestId, entry, request);
  });
}
function keyFor(path: string, id: string) { return JSON.stringify([path, id]); }
function rememberLane(key: string, lane: number) {
  affinity.delete(key); affinity.set(key, lane);
  while (affinity.size > 64) affinity.delete(affinity.keys().next().value!);
}
function chooseLane(key: string) {
  const counts = workers.map((_, lane) => [...pending.values()].filter(request => request.lane === lane).length);
  const owner = affinity.get(key);
  if (owner !== undefined && (counts[owner] === 0 || activeLoads.has(key) || backgroundKey === key)) return owner;
  return counts[0] <= counts[1] ? 0 : 1;
}
export function releaseArchiveWindow(messages: StoredMessage[], handle?: string): void {
  const key = handle ?? archiveWindow(messages)?.handle;
  if (!key) return;
  const lane = owners.get(key);
  if (lane !== undefined && workers[lane]) workers[lane]!.postMessage({ type: "release", handle: key } satisfies ConversationLoadRequest);
  owners.delete(key);
}
/** `short`: a long Claude chat may come from a recent prompt on (load-start.ts). `full`: also the rows a checkpoint replaced. */
export async function loadConversationOffThread(id: string, full = false, path = sqliteConversationStorePath(), short = false): Promise<ConversationLoadResult | null> {
  const key = keyFor(path, id), lane = chooseLane(key);
  rememberLane(key, lane);
  activeLoads.set(key, (activeLoads.get(key) ?? 0) + 1);
  try {
    const response = await rpc({ type: "load", id, full, short, path }, lane);
    if (!("result" in response)) throw new Error("Invalid conversation loader response");
    if (response.result?.window) owners.set(response.result.window.handle, lane);
    return response.result ?? null;
  } finally {
    const count = (activeLoads.get(key) ?? 1) - 1;
    if (count) activeLoads.set(key, count); else activeLoads.delete(key);
  }
}
/** Bounded readonly speculation. No foreground state, provider, write or title job. */
export async function prefetchConversation(id: string, path = sqliteConversationStorePath()): Promise<boolean> {
  const key = keyFor(path, id);
  if (backgroundKey || activeLoads.has(key)) return false;
  backgroundKey = key;
  rememberLane(key, 1);
  try {
    const response = await rpc({ type: "prefetch", id, path }, 1);
    return "warmed" in response && response.warmed === true;
  } finally { if (backgroundKey === key) backgroundKey = null; }
}
export async function loadInstructionsOffThread(id: string, path = sqliteConversationStorePath()) {
  const response = await rpc({ type: "instructions", id, path }, chooseLane(keyFor(path, id)));
  if (!("instructions" in response)) throw new Error("Invalid conversation instructions response");
  return response.instructions;
}
/** What the store's method answers. The rows of a chat not used lately come from disk, one wait each. Questions about one chat are answered in order. */
export async function askStoreOffThread<Q extends StoreQuestion>(question: Q, args: Parameters<SqliteConversationStore[Q]>, path = sqliteConversationStorePath()): Promise<ReturnType<SqliteConversationStore[Q]>> {
  const response = await rpc({ type: "ask", question, args, path }, Bun.hash.crc32(args[0] ?? "") % workers.length);
  if (!("answer" in response)) throw new Error("Invalid conversation loader response");
  return response.answer as ReturnType<SqliteConversationStore[Q]>;
}
export async function loadToolOutputsOffThread(id: string, toolCallIds?: readonly string[], path = sqliteConversationStorePath()) {
  const response = await rpc({ type: "tools", id, toolCallIds, path }, chooseLane(keyFor(path, id)));
  if (!("outputs" in response)) throw new Error("Invalid verified archive output response");
  return response.outputs;
}
/** Debounce sidebar hopping; never proactively scan the corpus at startup. */
export function scheduleConversationPrewarm(id: string): void {
  clearTimeout(prewarmTimer);
  prewarmTimer = setTimeout(() => {
    prewarmTimer = undefined;
    const started = performance.now();
    void prefetchConversation(id).then(warmed => {
      if (PROFILE_RUNTIME_LOADS) log("info", `perf: conversation_runtime_prefetch ${JSON.stringify({
        convId: id, warmed, durationMs: Math.round((performance.now() - started) * 100) / 100,
      })}`);
    }).catch(() => {}); // speculation must not fail a display open
  }, 120);
  prewarmTimer.unref?.();
}
export async function prepareArchiveHashes(messages: StoredMessage[]): Promise<void> {
  const window = archiveWindow(messages);
  if (!window || archiveHashesAreCurrent(messages)) return;
  const lane = owners.get(window.handle) ?? 0;
  const tailStart = window.sparse ? 0 : window.prefixSequence;
  const hash = (from?: ArchiveHashCursor) => rpc({
    type: "hash", window: {
      handle: window.handle, conversationId: window.conversationId, prefixHash: window.prefixHash,
      path: window.path, archivedBytes: window.archivedBytes,
      prefixSequence: window.prefixSequence, prefixHistoryCount: window.prefixHistoryCount,
      hashAnchor: window.hashAnchor,
    }, path: window.path, tail: messages.slice(tailStart + (from?.position ?? 0)), ...(from ? { from } : {}),
  }, lane);
  // Copying a long uncompacted tail to the worker takes the main thread most
  // of a second; normally it only grew, and the worker knows the rest.
  const growth = archiveGrowth(messages);
  if (growth) {
    const { hashes } = await hash(growth.from);
    if (hashes) {
      if (!extendArchiveHashProof(messages, growth, hashes)) throw new Error("Transcript changed during off-thread hashing");
      owners.set(window.handle, lane);
      return;
    }
  }
  const snapshot = archiveProofSnapshot(messages);
  const response = await hash();
  if (!response.hashes) throw new Error("Invalid conversation hash response");
  if (!archiveProofSnapshotMatches(messages, snapshot)) throw new Error("Transcript changed during off-thread hashing");
  owners.set(window.handle, lane);
  bindArchiveHashProof(messages, window, response.hashes);
}
