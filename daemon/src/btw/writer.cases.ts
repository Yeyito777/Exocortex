import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { EventEmitter } from "node:events";
import { BtwSessionManager } from "./manager";
import * as convStore from "../conversations";
import * as persistence from "../persistence";
import type { ConversationBtw } from "../messages";
import type { Event } from "../protocol";
import type { ConnectedClient, DaemonServer } from "../server";
import { refuseWrites, stopDisk } from "../slow-disk-test-helper";

const path = persistence.sqliteConversationStorePath();

function stored(convId: string) {
  const db = new Database(path, { readonly: true });
  try {
    const row = db.query<{ payload_json: string }, [string]>("SELECT payload_json FROM btw_sessions WHERE conversation_id=?").get(convId);
    return row ? JSON.parse(row.payload_json) as ConversationBtw : null;
  } finally { db.close(); }
}

async function setup() {
  const convId = crypto.randomUUID();
  convStore.create(convId, "deepseek", "deepseek-v4-pro", "writer");
  await persistence.saved(convId);
  const events: Event[] = [];
  const server = {
    sendTo(_client: unknown, event: Event) { events.push(event); },
    sendToSubscribers() {},
  } as unknown as DaemonServer;
  const client = { socket: new EventEmitter(), subscriptions: new Set<string>() } as ConnectedClient;
  const signals: AbortSignal[] = [];
  const manager = new BtwSessionManager(server, { onComplete() {}, onHeaders() {} }, {
    hasConfiguredCredentials: () => true,
    runAgentLoop(_messages, _provider, _model, callbacks, options) {
      const signal = options!.signal!;
      signals.push(signal);
      callbacks.onTextChunk("partial");
      return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError"))));
    },
  });
  const start = { type: "btw_query" as const, convId, sessionId: "panel", startedAt: 1, query: "initial", reqId: "first" };
  const accepted = () => events.some(e => e.type === "btw_mutation_settled");
  const cleanup = async () => {
    await manager.dispose();
    convStore.remove(convId);
    persistence.settleSaves();
  };
  return { client, convId, manager, signals, events, start, accepted, cleanup };
}

test("a slow start waits for the writer before running or exposing a question", async () => {
  const f = await setup();
  const disk = await stopDisk(path);
  try {
    const pending = f.manager.start(f.client, f.start);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(stored(f.convId)).toBeNull();
    expect(f.accepted()).toBe(false);
    expect(f.signals).toHaveLength(0);
    expect(f.manager.getSnapshot(f.convId)).toBeNull();
    disk.release();
    await pending;
    expect(stored(f.convId)?.query).toBe("initial");
    expect(f.accepted()).toBe(true);
    expect(f.signals).toHaveLength(1);
  } finally { disk.release(); await f.cleanup(); }
});

test("a refused start neither launches nor silently returns in a later snapshot", async () => {
  const f = await setup();
  const unblock = refuseWrites(path, "INSERT ON btw_receipts", "NEW.session_id='panel'");
  try {
    try {
      await f.manager.start(f.client, f.start);
      persistence.settleSaves();
      expect(stored(f.convId)).toBeNull();
      expect(f.signals).toHaveLength(0);
      expect(f.accepted()).toBe(false);
      expect(f.manager.getSnapshot(f.convId)).toBeNull();
    } finally { unblock(); }
    await f.manager.close(f.client, f.convId, "another");
    persistence.settleSaves();
    expect(stored(f.convId)).toBeNull();
    await f.manager.start(f.client, f.start);
    expect(f.signals).toHaveLength(1);
  } finally { await f.cleanup(); }
});

test("a refused close leaves the original runner and durable panel intact", async () => {
  const f = await setup();
  try {
    await f.manager.start(f.client, f.start);
    persistence.settleSaves();
    f.events.length = 0;
    const unblock = refuseWrites(path, "DELETE ON btw_sessions", `OLD.conversation_id='${f.convId}'`);
    try {
      const result = await f.manager.close(f.client, f.convId, "panel");
      persistence.settleSaves();
      expect(stored(f.convId)?.query).toBe("initial");
      expect(result).toBe("failed");
      expect(f.accepted()).toBe(false);
      expect(f.signals[0]!.aborted).toBe(false);
      expect(f.manager.getSnapshot(f.convId)?.text).toBe("partial");
    } finally { unblock(); }
    expect(await f.manager.close(f.client, f.convId, "panel")).toBe("closed");
    expect(f.signals[0]!.aborted).toBe(true);
    expect(stored(f.convId)).toBeNull();
  } finally { await f.cleanup(); }
});

test("a rejected follow-up stays retryable and overlapping retries can only run it once", async () => {
  const f = await setup();
  try {
    await f.manager.start(f.client, { ...f.start, query: "" });
    const follow = { ...f.start, type: "btw_followup" as const, turnId: "another", expectedTurnId: "panel", query: "why?" };
    f.events.length = 0;
    const unblock = refuseWrites(path, "INSERT ON btw_receipts", "NEW.session_id='another'");
    try {
      await f.manager.followup(f.client, follow);
      expect(f.accepted()).toBe(false);
      expect(f.manager.getSnapshot(f.convId)?.turns).toHaveLength(1);
      expect(stored(f.convId)?.turns).toHaveLength(1);
      expect(f.signals).toHaveLength(0);
    } finally { unblock(); }
    await Promise.all([f.manager.followup(f.client, follow), f.manager.followup(f.client, follow)]);
    expect(f.signals).toHaveLength(1);
    expect(stored(f.convId)?.turns?.map(t => t.id)).toEqual(["panel", "another"]);
    expect(f.events.filter(e => e.type === "btw_mutation_settled")).toHaveLength(2);
  } finally { await f.cleanup(); }
});

test("while an aside save waits, unrelated panels can still answer and changing panels stay committed", async () => {
  const f = await setup();
  const other = crypto.randomUUID();
  try {
    convStore.create(other, "deepseek", "deepseek-v4-pro");
    await persistence.saved(other);
    await f.manager.start(f.client, f.start);
    const sibling = { ...f.start, convId: other, sessionId: "elsewhere" };
    await f.manager.start(f.client, sibling);
    f.events.length = 0;
    const disk = await stopDisk(path);
    try {
      const pending = f.manager.close(f.client, f.convId, "panel");
      const retry = f.manager.close(f.client, f.convId, "panel");
      await f.manager.start(f.client, sibling);
      expect(f.events.filter(e => e.type === "btw_mutation_settled").map(e => e.convId)).toEqual([other]);
      expect(f.manager.getSnapshot(f.convId)?.query).toBe("initial");
      expect(f.signals.map(s => s.aborted)).toEqual([false, false]);
      disk.release();
      expect(await Promise.all([pending, retry])).toEqual(["closed", "already_closed"]);
      expect(f.signals.map(s => s.aborted)).toEqual([true, false]);
    } finally { disk.release(); }
  } finally {
    convStore.remove(other);
    await f.cleanup();
  }
});

test("a refused replacement cannot erase live progress, and a different panel is not rewritten", async () => {
  const f = await setup();
  try {
    await f.manager.start(f.client, f.start);
    const unblock = refuseWrites(path, "INSERT ON btw_receipts", "NEW.session_id='replacement'");
    try {
      await f.manager.start(f.client, { ...f.start, sessionId: "replacement", query: "try this" });
      persistence.settleSaves();
      expect(f.signals).toHaveLength(1);
      expect(f.signals[0]!.aborted).toBe(false);
      expect(stored(f.convId)?.text).toBe("partial");
    } finally { unblock(); }
    const unrelated = refuseWrites(path, "DELETE ON btw_sessions", `OLD.conversation_id='${f.convId}'`);
    try {
      expect(await f.manager.close(f.client, crypto.randomUUID(), "a different panel")).toBe("already_closed");
      expect(stored(f.convId)?.text).toBe("partial");
    } finally { unrelated(); }
  } finally { await f.cleanup(); }
});

test("a refused question receipt is only final after the writer accepts it", async () => {
  const f = await setup();
  try {
    await f.manager.start(f.client, f.start);
    f.events.length = 0;
    const guarded = { ...f.start, sessionId: "blocked", requireAbsent: true as const };
    const unblock = refuseWrites(path, "INSERT ON btw_receipts", "NEW.session_id='btw:refused:blocked'");
    try {
      await f.manager.start(f.client, guarded);
      expect(f.accepted()).toBe(false);
      expect(persistence.loadConversationBtwState().seenSessionIds.get(f.convId)?.has("blocked")).toBe(false);
    } finally { unblock(); }
    await f.manager.start(f.client, guarded);
    expect(f.events.find(e => e.type === "btw_mutation_settled")).toMatchObject({ refusal: expect.any(String) });
    expect(persistence.loadConversationBtwState().seenSessionIds.get(f.convId)?.has("blocked")).toBe(true);
    expect(f.signals).toHaveLength(1);
  } finally { await f.cleanup(); }
});
