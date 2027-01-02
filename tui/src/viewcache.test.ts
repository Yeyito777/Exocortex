import { afterEach, describe, expect, jest, setSystemTime, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HistoryCache } from "./history-cache";
import { encodeHistoryDelta } from "@exocortex/shared/history-delta";
import { encodePagePush, pageBase } from "@exocortex/shared/history-push";
import type { Command, DisplayEntry, Event } from "./protocol";
import { ViewCache, ViewCacheStore, type CachedView, type ViewCacheContext } from "./viewcache";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "viewcache-"));
  dirs.push(dir);
  return dir;
}

const entry = (text: string, repeat = 300): DisplayEntry => ({ type: "user", text: text.repeat(repeat), metadata: null });
type Loaded = Extract<Event, { type: "conversation_loaded" }>;
type Page = Extract<Event, { type: "conversation_history_loaded" }>;
const loaded = (convId: string, reqId: string, rev: string, entries = [entry("a"), entry("b")], extra: Partial<Loaded> = {}): Loaded => ({
  type: "conversation_loaded", reqId, convId, provider: "openai", model: "gpt-5.4", effort: "high", fastMode: false,
  entries, historyStartIndex: 4, historyStartUserIndex: 2, historyTotalEntries: 6, hasOlderHistory: true,
  contextTokens: 10, toolOutputsIncluded: false, historyRev: rev, ...extra,
});
const page = (convId: string, reqId: string, rev: string, entries = [entry("o")]): Page => ({
  type: "conversation_history_loaded", reqId, convId, requestSource: "initial-backfill", entries,
  historyStartIndex: 0, historyStartUserIndex: 0, historyEndIndex: 4, historyTotalEntries: 6, hasOlderHistory: false, historyRev: rev,
});
const view = (convId: string, rev: string | null = "e.1", entries = [entry("a")]): CachedView => {
  const { reqId: _r, ...rest } = loaded(convId, "x", rev ?? "", entries);
  return { convId, rev, folded: true, loaded: rest as Loaded, backfill: null, live: null };
};
const open = (convId: string, reqId: string, peek = false): Extract<Command, { type: "load_conversation" }> => ({
  type: "load_conversation", reqId, convId, turns: 5, viewport: { rows: 40, cols: 100, folded: true },
  initialBackfill: { reqId: `${reqId}-b`, turns: 10 }, ...(peek ? { peek: true as const } : {}),
});

describe("on-disk view store", () => {
  test("starting another TUI leaves a live writer's temporary view alone", async () => {
    const dir = tempDir();
    const temp = `c@e.1@f.json.tmp-${process.pid}`;
    writeFileSync(join(dir, temp), "publishing");
    // Refreshes copy the old last-opened time before the atomic rename.
    utimesSync(join(dir, temp), new Date(0), new Date(0));
    const other = new ViewCacheStore(dir);
    expect(other.ids()).toEqual([]);
    await other.flush();
    expect(readdirSync(dir)).toEqual([temp]);
  });

  test("an exit flush wins over a queued write of the same revision", async () => {
    const dir = tempDir();
    const store = new ViewCacheStore(dir);
    store.put(view("c", "e.1", [entry("old")]));
    const earlier = store.flush();
    store.put(view("c", "e.1", [entry("fresh")]));
    store.flushSync();
    await earlier;
    expect(new ViewCacheStore(dir).get("c")?.loaded.entries).toEqual([entry("fresh")]);
  });

  test("a live push during a periodic write still leaves a complete snapshot on disk", async () => {
    const dir = tempDir();
    const store = new ViewCacheStore(dir);
    store.put(view("c", "e.1"));
    const earlier = store.flush();
    store.put(view("c", "e.2"));
    await earlier;
    expect(new ViewCacheStore(dir).rev("c")).toBe("e.1");
    await store.flush();
    expect(readdirSync(dir)).toEqual(["c@e.2@f.json"]);
  });

  test.each([
    ["queued", "e.1"], ["queued", "e.2"], ["in flight", "e.1"], ["in flight", "e.2"],
  ])("an exit flush wins over an eviction (%s, reopening at %s)", async (phase, rev) => {
    const dir = tempDir();
    const store = new ViewCacheStore(dir);
    store.put(view("c"));
    await store.flush();
    store.remove("c");
    // queueWrite submits its removal in a microtask, before the I/O completes.
    if (phase === "in flight") await Promise.resolve();
    store.put(view("c", rev, [entry("fresh")]), 1_000);
    store.flushSync();
    // The process can exit before the asynchronous eviction finishes.
    const reopened = new ViewCacheStore(dir);
    expect(reopened.get("c")?.loaded.entries).toEqual([entry("fresh")]);
    await store.flush();
    reopened.put(view("c", "e.3"));
    await reopened.flush();
    expect(readdirSync(dir)).toEqual(["c@e.3@f.json"]);
  });

  test("keeps views across TUI restarts, keyed by conversation, revision and fold", async () => {
    const dir = tempDir();
    const store = new ViewCacheStore(dir);
    store.put(view("c1", "e.4"));
    store.put(view("c1", "e.5", [entry("new")]));
    await store.flush();
    expect(readdirSync(dir)).toEqual(["c1@e.5@f.json"]);
    const reopened = new ViewCacheStore(dir);
    expect(reopened.rev("c1")).toBe("e.5");
    expect(reopened.get("c1")!.loaded.entries).toEqual([entry("new")]);
    // Held in memory from then on: reopening neither reads nor parses.
    expect(reopened.get("c1")).toBe(reopened.get("c1"));
  });

  test("evicts the least recently used by count and bytes, and never keeps an oversized view", async () => {
    const dir = tempDir();
    const store = new ViewCacheStore(dir, { maxEntries: 2, maxBytes: 1_000_000, maxEntryBytes: 100_000 });
    store.put(view("old"), 1);
    store.put(view("mid"), 2);
    store.touch("old");
    store.put(view("new"), 3);
    expect(store.ids()).toEqual(["old", "new"]);
    store.put(view("huge", "e.1", [entry("x", 200_000)]));
    expect(store.has("huge")).toBe(false);
    await store.flush();
    expect(readdirSync(dir).sort()).toEqual(["new@e.1@f.json", "old@e.1@f.json"]);

    const small = new ViewCacheStore(tempDir(), { maxEntries: 10, maxBytes: 1_000, maxEntryBytes: 100_000 });
    small.put(view("a"), 1);
    small.put(view("b"), 2);
    expect(small.ids()).toEqual(["b"]);
  });

  test("sidebar browsing evicts older previews before the twelve watched opens", async () => {
    const dir = tempDir();
    const limits = { maxEntries: 14, maxBytes: 1_000_000, maxEntryBytes: 100_000 };
    const store = new ViewCacheStore(dir, limits);
    const opened = Array.from({ length: 13 }, (_, i) => "open" + i);
    opened.forEach((id, i) => store.put(view(id), 1_000 + i));
    for (let i = 0; i < 10; i++) store.put(view("peek" + i), 2_000 + i, true);
    // Ordinary LRU outside the working set. Both spare slots are usable.
    expect(store.ids()).toEqual(["peek9", "peek8", ...opened.slice(1).reverse()]);
    await store.flush();
    const restarted = new ViewCacheStore(dir, limits);
    restarted.put(view("next"), 3_000, true);
    expect(restarted.ids()).toEqual(["next", "peek9", ...opened.slice(1).reverse()]);
    // An old on-screen fetch can still lose to every existing copy.
    expect(restarted.put(view("old"), 1, true)).toBe(false);
    await restarted.flush();
  });

  test("a full cache keeps the newest selection even when only one preview fits", async () => {
    const store = new ViewCacheStore(tempDir(), { maxEntries: 2, maxBytes: 1_000_000, maxEntryBytes: 100_000 });
    store.put(view("old"), 1);
    store.put(view("read"), 2);
    store.put(view("first"), 3, true);
    expect(store.ids()).toEqual(["first", "read"]);
    store.put(view("second"), 4, true);
    expect(store.ids()).toEqual(["second", "read"]);
    await store.flush();
  });

  test("multibyte views respect the entry and total byte limits before writing", async () => {
    const limits = { maxEntries: 10, maxBytes: 9_000, maxEntryBytes: 8_000 };
    const store = new ViewCacheStore(tempDir(), limits);
    expect(store.put(view("too big", "e.1", [entry("中", 3_000)]))).toBe(false);
    store.put(view("older", "e.1", [entry("中", 2_000)]), 1);
    store.put(view("newer", "e.1", [entry("📄", 1_500)]), 2);
    expect(store.ids()).toEqual(["newer"]);
    await store.flush();
  });

  test.each(["periodic", "exit"])("%s writes account for escaped output without a restart", async mode => {
    const dir = tempDir();
    const limits = { maxEntries: 10, maxBytes: 12_000, maxEntryBytes: 8_000 };
    const store = new ViewCacheStore(dir, limits);
    store.put(view("older", "e.1", [entry("\n", 3_000)]), 1);
    store.put(view("newer", "e.1", [entry("\n", 3_000)]), 2);
    store.put(view("too big", "e.1", [entry("\x1b", 1_500)]), 3);
    if (mode === "exit") store.flushSync();
    else await store.flush();
    expect(store.ids()).toEqual(["newer"]);
    expect(readdirSync(dir)).toEqual(["newer@e.1@f.json"]);
    expect(new ViewCacheStore(dir, limits).ids()).toEqual(["newer"]);
    await store.flush();
  });

  test("leaves an oversized file from an older TUI out of the index", async () => {
    const dir = tempDir();
    const prior = new ViewCacheStore(dir);
    prior.put(view("large", "e.1", [entry("中", 2_000)]));
    await prior.flush();
    const current = new ViewCacheStore(dir, { maxEntries: 10, maxBytes: 10_000, maxEntryBytes: 5_000 });
    expect(current.ids()).toEqual([]);
    await current.flush();
    expect(readdirSync(dir)).toEqual([]);
  });

  test("drops damaged files, leftovers and duplicates instead of trusting them", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "bad@e.1@f.json"), "{not json");
    writeFileSync(join(dir, "c@e.1@f.json.tmp-123"), "partial");
    writeFileSync(join(dir, "dup@e.1@f.json"), JSON.stringify({ format: 1, convId: "dup", loaded: view("dup").loaded, backfill: null }));
    writeFileSync(join(dir, "dup@e.2@f.json"), JSON.stringify({ format: 1, convId: "dup", loaded: view("dup").loaded, backfill: null }));
    utimesSync(join(dir, "dup@e.1@f.json"), new Date(1_000), new Date(1_000));
    writeFileSync(join(dir, "other@e.1@f.json"), JSON.stringify({ format: 1, convId: "someone-else", loaded: view("x").loaded }));
    setSystemTime(Date.now() + 120_000);
    try {
      const store = new ViewCacheStore(dir);
      expect(store.rev("dup")).toBe("e.2");
      expect(store.get("bad")).toBeNull();
      expect(store.get("other")).toBeNull();
      await store.flush();
    } finally {
      setSystemTime();
    }
    expect(readdirSync(dir)).toEqual(["dup@e.2@f.json"]);
  });
});

function session(options: { summaries?: Record<string, { streaming: boolean }>; openConvId?: string | null; prefetchDwellMs?: number } = {}) {
  const store = new ViewCacheStore(tempDir());
  const cache = new ViewCache(store, { refreshDelayMs: 1, prefetchDwellMs: options.prefetchDwellMs ?? 60 });
  const sent: Command[] = [];
  const context: ViewCacheContext = {
    openConvId: options.openConvId ?? null,
    request: () => ({ turns: 5, viewport: { rows: 40, cols: 100, folded: true }, backfillTurns: 10 }),
    summary: id => options.summaries?.[id] ?? { streaming: false },
  };
  cache.setContext(() => context);
  const send = (command: Command) => { sent.push(command); cache.sent(command); };
  return { store, cache, sent, send, context };
}

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(2);
  expect(done()).toBe(true);
}

describe("view cache session", () => {
  test("keeps an open's answer and its backfill as one view, current while the revision holds", () => {
    const { cache, store, send } = session();
    cache.connected(send);
    send(open("c", "r1"));
    expect(cache.receive(loaded("c", "r1", "e.7", undefined, { initialBackfillReqId: "r1-b", queuedMessages: [] }))).toBe(false);
    expect(store.has("c")).toBe(false);
    expect(cache.receive(page("c", "r1-b", "e.7"))).toBe(false);
    const kept = cache.view("c", true)!;
    expect(kept.rev).toBe("e.7");
    expect(kept.backfill?.entries).toEqual([entry("o")]);
    expect(kept.loaded).not.toHaveProperty("queuedMessages");
    expect(kept.loaded).not.toHaveProperty("reqId");
    expect(kept.live).toBeNull();
    expect(cache.view("c", false)).toBeNull();
    expect(cache.isCurrent(kept)).toBe(true);
    // Any change the daemon pushes makes it stale.
    cache.receive({ type: "history_revisions", revs: { c: "e.8" } });
    expect(cache.isCurrent(kept)).toBe(false);
  });

  test("pairs an older daemon's backfill too, which never makes its copy current", () => {
    const { cache, send } = session();
    cache.connected(send);
    send(open("c", "r1"));
    const { historyRev: _rev, ...legacy } = loaded("c", "r1", "", undefined, { initialBackfillReqId: "r1-b" });
    const { historyRev: _pageRev, ...legacyPage } = page("c", "r1-b", "");
    cache.receive(legacy);
    cache.receive(legacyPage);
    const kept = cache.view("c", true)!;
    expect(kept.rev).toBeNull();
    expect(kept.backfill?.entries).toEqual([entry("o")]);
    expect(cache.isCurrent(kept)).toBe(false);
  });

  test("never pairs a backfill built at another revision, and is never current while streaming", () => {
    const { cache, send } = session({ summaries: { c: { streaming: true } } });
    cache.connected(send);
    send(open("c", "r1"));
    cache.receive(loaded("c", "r1", "e.7", undefined, { initialBackfillReqId: "r1-b" }));
    cache.receive(page("c", "r1-b", "e.8"));
    const kept = cache.view("c", true)!;
    expect(kept.backfill).toBeNull();
    expect(cache.isCurrent(kept)).toBe(false);
  });

  test("a new connection forgets revisions, asks for the cached ones', and refreshes the stale working set with peeks", async () => {
    const { cache, store, sent, send } = session({ summaries: { busy: { streaming: true }, a: { streaming: false }, b: { streaming: false }, same: { streaming: false } }, openConvId: "open" });
    for (const id of ["a", "b", "busy", "open", "same"]) store.put(view(id, "e.1"), 1);
    store.touch("a");
    cache.connected(send);
    const ask = sent.find(command => command.type === "get_history_revisions") as Extract<Command, { type: "get_history_revisions" }>;
    expect(new Set(ask.convIds)).toEqual(new Set(["a", "b", "busy", "open", "same"]));
    expect(cache.receive({ type: "history_revisions", reqId: ask.reqId, revs: { a: "e.2", b: "e.1", busy: "e.1", open: "e.2", same: "e.1" } })).toBe(true);
    // The stale one, and the running one the daemon does not keep current yet; never the open or a current one.
    await until(() => sent.filter(command => command.type === "load_conversation").length === 2);
    const peeks = sent.filter(command => command.type === "load_conversation") as Array<Extract<Command, { type: "load_conversation" }>>;
    expect(peeks.map(peek => peek.convId).sort()).toEqual(["a", "busy"]);
    expect(peeks.every(peek => peek.peek === true && peek.watch === true && peek.viewport?.folded === true && peek.initialBackfill)).toBe(true);
    // A peek's pages are the cache's own and update the copy without making it look used.
    const before = store.ids();
    const peekA = peeks.find(peek => peek.convId === "a")!;
    expect(cache.receive(loaded("a", peekA.reqId!, "e.2", [entry("fresh")], { initialBackfillReqId: peekA.initialBackfill!.reqId }))).toBe(true);
    expect(cache.receive(page("a", peekA.initialBackfill!.reqId, "e.2"))).toBe(true);
    expect(cache.view("a", true)!.loaded.entries).toEqual([entry("fresh")]);
    expect(cache.isCurrent(cache.view("a", true)!)).toBe(true);
    expect(store.ids()).toEqual(before);
  });

  test.each(["error", "timeout"])("a refresh %s leaves slots for other chats until a new revision arrives", reason => {
    jest.useFakeTimers();
    const { cache, store, sent, send, context } = session();
    try {
      for (const [i, id] of ["good", "slow", "bad"].entries()) store.put(view(id), i + 1);
      context.onScreen = () => ["bad", "slow", "other"];
      cache.connected(send);
      cache.receive({ type: "history_revisions", revs: { bad: "e.2", slow: "e.2", good: "e.2" } });
      const loads = () => sent.filter(command => command.type === "load_conversation");
      jest.advanceTimersByTime(5);
      expect(loads().map(cmd => cmd.convId)).toEqual(["bad", "slow"]);
      if (reason === "timeout") jest.advanceTimersByTime(30_000);
      else for (const cmd of loads()) cache.receive({ type: "error", reqId: cmd.reqId, convId: cmd.convId, message: "Read failed" });
      jest.advanceTimersByTime(5);
      expect(loads().map(cmd => cmd.convId)).toEqual(["bad", "slow", "good"]);
      cache.receive(loaded("good", loads()[2]!.reqId!, "e.2"));
      jest.advanceTimersByTime(5);
      expect(loads()[3]?.convId).toBe("other");
      cache.receive({ type: "history_revisions", revs: { bad: "e.3" } });
      jest.advanceTimersByTime(5);
      expect(loads().slice(4).map(cmd => cmd.convId)).toEqual(["bad"]);
    } finally {
      cache.disconnected();
      jest.useRealTimers();
    }
  });

  test("a dropped SSH backfill releases the next selection even without further activity", () => {
    jest.useFakeTimers();
    const { cache, sent, send, store } = session();
    const loads = () => sent.filter(command => command.type === "load_conversation");
    try {
      cache.connected(send);
      cache.receive({ type: "history_revisions", revs: {} });
      cache.selected("slow");
      jest.advanceTimersByTime(100);
      const first = loads()[0]!;
      const backfill = first.initialBackfill!.reqId;
      cache.receive(loaded("slow", first.reqId!, "e.1", undefined, { initialBackfillReqId: backfill }));
      cache.selected("next");
      jest.advanceTimersByTime(20_000);
      expect(loads()).toHaveLength(1);
      jest.advanceTimersByTime(10_000);
      expect(loads().map(load => load.convId)).toEqual(["slow", "next"]);
      expect(cache.receive(page("slow", backfill, "e.1"))).toBe(true);
      expect(store.has("slow")).toBe(false);
      cache.disconnected();
      jest.advanceTimersByTime(60_000);
      expect(loads()).toHaveLength(2);
    } finally {
      jest.useRealTimers();
    }
  });

  test.each(["evicted", "other fold", "newer open", "late error"])("a sidebar prefetch keeps the usable copy after a watched open (%s)", reason => {
    jest.useFakeTimers();
    const { cache, sent, send, store } = session();
    try {
      cache.connected(send);
      cache.receive({ type: "history_revisions", revs: {} });
      send({ ...open("target", "old"), viewport: { rows: 40, cols: 100, folded: reason === "evicted" } });
      cache.receive(loaded("target", "old", "e.1", [entry("old")], { copySeq: 1 }));
      if (reason === "evicted") store.remove("target");
      cache.selected("target");
      jest.advanceTimersByTime(100);
      const peek = sent.filter(command => command.type === "load_conversation").find(command => command.peek);
      expect(peek).toMatchObject({ convId: "target", viewport: { folded: true } });
      const opened = reason === "newer open" || reason === "late error";
      if (opened) {
        send(open("target", "opened"));
        cache.receive(loaded("target", "opened", "e.3", [entry("opened")], { copySeq: 2 }));
      }
      if (reason === "late error") cache.receive({ type: "error", reqId: peek!.reqId!, message: "Conversation not found" });
      else cache.receive(loaded("target", peek!.reqId!, "e.2", [entry("peek")]));
      expect(cache.view("target", true)?.loaded.entries).toEqual([entry(opened ? "opened" : "peek")]);
      expect(cache.isCurrent(cache.view("target", true)!)).toBe(true);
      expect(cache.prepare(open("target", "next")).baseCopy).toBe(opened ? 2 : undefined);
    } finally {
      cache.disconnected();
      jest.useRealTimers();
    }
  });

  test.each(["ready", "loading", "on screen"])("changing folds without moving the sidebar selection prefetches the new view (%s)", phase => {
    jest.useFakeTimers();
    const { cache, sent, send, context } = session();
    const loads = () => sent.filter(command => command.type === "load_conversation");
    let folded = true;
    context.request = () => ({ viewport: { rows: 40, cols: 100, folded }, backfillTurns: 0 });
    try {
      cache.connected(send);
      cache.receive({ type: "history_revisions", revs: {} });
      if (phase === "on screen") context.onScreen = () => ["target"];
      cache.selected("target", folded);
      jest.advanceTimersByTime(100);
      const first = loaded("target", loads()[0]!.reqId!, "e.1");
      if (phase === "ready") cache.receive(first);
      folded = false;
      cache.selected("target", folded);
      jest.advanceTimersByTime(40);
      cache.selected("target", folded);
      expect(loads()).toHaveLength(1);
      jest.advanceTimersByTime(25);
      if (phase !== "ready") {
        expect(loads()).toHaveLength(1);
        cache.receive(first);
      }
      expect(loads().map(load => load.viewport?.folded)).toEqual([true, false]);
      cache.receive(loaded("target", loads()[1]!.reqId!, "e.1"));
      expect(cache.view("target", false)).not.toBeNull();
      cache.selected("target", true);
      cache.selected("target", folded);
      jest.advanceTimersByTime(100);
      expect(loads()).toHaveLength(2);
    } finally {
      cache.disconnected();
      jest.useRealTimers();
    }
  });

  test("returning to a pending fold does not retry the same failed peek", () => {
    jest.useFakeTimers();
    const { cache, sent, send } = session();
    const loads = () => sent.filter(command => command.type === "load_conversation");
    try {
      cache.connected(send);
      cache.receive({ type: "history_revisions", revs: {} });
      cache.selected("target", true);
      jest.advanceTimersByTime(100);
      cache.selected("target", false);
      cache.selected("target", true);
      jest.advanceTimersByTime(100);
      cache.receive({ type: "error", reqId: loads()[0]!.reqId!, message: "Too large" });
      expect(loads()).toHaveLength(1);
    } finally {
      cache.disconnected();
      jest.useRealTimers();
    }
  });

  test("reconnect resumes a settled sidebar selection whose prefetch was interrupted", async () => {
    const { cache, sent, send } = session({ prefetchDwellMs: 1 });
    const connect = () => {
      cache.connected(send);
      const revisions = sent.at(-1)! as Extract<Command, { type: "get_history_revisions" }>;
      cache.receive({ type: "history_revisions", reqId: revisions.reqId, revs: {} });
    };
    const loads = () => sent.filter(command => command.type === "load_conversation");
    connect();
    cache.selected("target");
    await until(() => loads().length === 1);
    cache.disconnected();
    connect();
    cache.selected("target");
    expect(loads()).toHaveLength(2);
    expect(loads()[1]).toMatchObject({ peek: true, convId: "target" });
    expect(loads()[1]!.reqId).not.toBe(loads()[0]!.reqId);
    cache.disconnected();
  });

  test("an earlier prefetch finishing does not skip the new selection's dwell time", async () => {
    const { cache, sent, send } = session({ prefetchDwellMs: 1 });
    cache.connected(send);
    cache.receive({ type: "history_revisions", revs: {} });
    const loads = () => sent.filter(command => command.type === "load_conversation");
    cache.selected("first");
    await until(() => loads().length === 1);
    cache.selected("passing");
    cache.receive(loaded("first", loads()[0]!.reqId!, "e.1"));
    cache.selected("target");
    await until(() => loads().length === 2);
    expect(loads().map(load => load.convId)).toEqual(["first", "target"]);
    cache.disconnected();
  });

  for (const reason of ["too large", "failed"] as const) {
    test(`a selected row's ${reason} prefetch waits for a new selection before retrying`, async () => {
      const store = new ViewCacheStore(null, { maxEntries: 2, maxBytes: 2048, maxEntryBytes: 1024 });
      const cache = new ViewCache(store, { refreshDelayMs: 1, prefetchDwellMs: 1 });
      const loads: Extract<Command, { type: "load_conversation" }>[] = [];
      cache.setContext(() => ({
        openConvId: "open", request: () => ({ turns: 5, backfillTurns: 0 }), summary: () => ({ streaming: false }),
      }));
      cache.connected(command => {
        if (command.type === "load_conversation") loads.push(command);
        cache.sent(command);
      });
      cache.receive({ type: "history_revisions", revs: {} });
      cache.selected("target");
      await until(() => loads.length === 1);
      const reqId = loads[0]!.reqId!;
      expect(cache.receive(reason === "too large"
        ? loaded("target", reqId, "e.1", [entry("x", 2048)])
        : { type: "error", reqId, message: "Conversation not found" })).toBe(true);
      expect(store.has("target")).toBe(false);
      expect(loads).toHaveLength(1);
      cache.selected(null);
      cache.selected("target");
      await until(() => loads.length === 2);
      cache.disconnected();
    });
  }

  test("fetches the copy of the conversation the sidebar selection rests on: once it rests, one at a time, unwatched, kept as used", async () => {
    const store = new ViewCacheStore(tempDir(), { maxEntries: 2, maxBytes: 64 * 1024 * 1024, maxEntryBytes: 8 * 1024 * 1024 });
    const cache = new ViewCache(store, { refreshDelayMs: 1, prefetchDwellMs: 5 });
    const sent: Command[] = [];
    const prefetched: string[] = [];
    cache.setContext(() => ({
      openConvId: "open",
      request: () => ({ turns: 5, viewport: { rows: 40, cols: 100, folded: true }, backfillTurns: 10 }),
      summary: id => id === "gone" ? null : { streaming: false },
      prefetched: id => prefetched.push(id),
    }));
    const send = (command: Command) => { sent.push(command); cache.sent(command); };
    // A full cache of current copies: nothing to refresh.
    store.put(view("old1", "e.1"), 1);
    store.put(view("old2", "e.1"), 2);
    cache.connected(send);
    const ask = sent[0] as Extract<Command, { type: "get_history_revisions" }>;
    cache.receive({ type: "history_revisions", reqId: ask.reqId, revs: { old1: "e.1", old2: "e.1" } });
    const loads = () => sent.filter(command => command.type === "load_conversation") as Array<Extract<Command, { type: "load_conversation" }>>;
    // The open conversation, one with a copy, or one the sidebar no longer lists: nothing to fetch.
    for (const id of ["open", "old2", "gone"]) cache.selected(id);
    await Bun.sleep(20);
    expect(loads()).toHaveLength(0);
    // Passed over on the way to another: only where it rests is fetched.
    cache.selected("x");
    cache.selected("y");
    await until(() => loads().length === 1);
    const peekY = loads()[0]!;
    expect(peekY).toMatchObject({ convId: "y", peek: true, viewport: { folded: true } });
    // DaemonClient.writeCommand prepares every SSH load again before sending.
    expect(cache.prepare(peekY)).not.toHaveProperty("watch");
    // The next waits for the one in flight.
    cache.selected("z");
    await Bun.sleep(20);
    expect(loads()).toHaveLength(1);
    expect(cache.receive(loaded("y", peekY.reqId!, "e.3", [entry("y")], { initialBackfillReqId: peekY.initialBackfill!.reqId }))).toBe(true);
    expect(cache.receive(page("y", peekY.initialBackfill!.reqId, "e.3"))).toBe(true);
    // Kept as just used, so a full cache drops its oldest copy instead.
    expect(cache.view("y", true)!.loaded.entries).toEqual([entry("y")]);
    expect(store.has("old1")).toBe(false);
    expect(prefetched).toEqual(["y"]);
    await until(() => loads().length === 2);
    expect(loads()[1]!.convId).toBe("z");
    // Selected again with its copy kept: no second fetch.
    cache.selected("y");
    await Bun.sleep(20);
    expect(loads()).toHaveLength(2);
  });

  test("while idle, fetches copies of the sidebar rows on screen: missing or stale ones, one at a time, once each", async () => {
    const store = new ViewCacheStore(tempDir());
    const cache = new ViewCache(store, { refreshDelayMs: 1, prefetchDwellMs: 5 });
    const sent: Command[] = [];
    const landed: string[] = [];
    const streaming = new Set(["running"]);
    let onScreen = ["open", "kept", "stale", "running", "new", "huge", "gone"];
    cache.setContext(() => ({
      openConvId: "open",
      request: () => ({ turns: 5, viewport: { rows: 40, cols: 100, folded: true }, backfillTurns: 0 }),
      summary: id => id === "gone" ? null : { streaming: streaming.has(id) },
      onScreen: () => onScreen,
      prefetched: id => landed.push(id),
    }));
    // Opened after the ones below, so it stays ahead of them. "stale" and "running" are outside the 12 kept fresh.
    const now = Date.now();
    for (let i = 0; i < 12; i++) store.put(view(`recent${i}`, "e.1"), now - i);
    store.put(view("kept", "e.1"), 3);
    store.put(view("stale", "e.1"), 2);
    store.put(view("running", "e.1"), 1);
    cache.connected(command => { sent.push(command); cache.sent(command); });
    const ask = sent[0] as Extract<Command, { type: "get_history_revisions" }>;
    cache.receive({ type: "history_revisions", reqId: ask.reqId, revs: {
      ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`recent${i}`, "e.1"])), kept: "e.1", stale: "e.2", running: "e.2",
    } });
    const loads = () => sent.filter(command => command.type === "load_conversation") as Array<Extract<Command, { type: "load_conversation" }>>;
    const answer = (index: number, rev: string, entries = [entry("fetched")]) => {
      const load = loads()[index]!;
      return cache.receive(loaded(load.convId, load.reqId!, rev, entries));
    };
    await until(() => loads().length === 1);
    expect(loads()[0]).toMatchObject({ convId: "stale", peek: true });
    expect(cache.prepare(loads()[0]!)).not.toHaveProperty("watch");
    cache.poke();
    await Bun.sleep(10);
    expect(loads()).toHaveLength(1);
    expect(answer(0, "e.2")).toBe(true);
    // A running turn's copy stays as it is, and one just fetched is not one just opened.
    await until(() => loads().length === 2);
    expect(loads()[1]!.convId).toBe("new");
    expect(answer(1, "e.5")).toBe(true);
    expect(cache.isCurrent(cache.view("new", true)!)).toBe(true);
    expect(store.ids().slice(0, 13)).toEqual([...Array.from({ length: 12 }, (_, i) => `recent${i}`), "new"]);
    await until(() => loads().length === 3);
    expect(loads()[2]!.convId).toBe("huge");
    answer(2, "e.9", [entry("x", 9 * 1024 * 1024)]);
    expect(store.has("huge")).toBe(false);
    cache.poke();
    await Bun.sleep(10);
    expect(loads()).toHaveLength(3);
    expect(landed).toEqual(["stale", "new"]);
    // Its turn ended: now it is fetched.
    streaming.clear();
    onScreen = ["running"];
    cache.poke();
    await until(() => loads().length === 4);
    expect(loads()[3]!.convId).toBe("running");
  });

  for (const source of ["selection", "on screen"]) {
    test(`a running ${source} prefetch leaves watch slots for opened chats`, () => {
      jest.useFakeTimers();
      const { cache, context, sent, send } = session({ summaries: { busy: { streaming: true } }, prefetchDwellMs: 1 });
      const loads = () => sent.filter(command => command.type === "load_conversation");
      try {
        if (source === "selection") cache.selected("busy");
        else context.onScreen = () => ["busy"];
        cache.connected(send);
        cache.receive({ type: "history_revisions", revs: {} });
        jest.advanceTimersByTime(5);
        expect(loads()[0]).toMatchObject({ convId: "busy", peek: true });
        expect(loads()[0]?.watch).toBeUndefined();
        context.onScreen = () => ["busy", "next"];
        cache.receive(loaded("busy", loads()[0]!.reqId!, "e.1"));
        jest.advanceTimersByTime(5);
        // Even in an empty cache, a second load of "busy" must not delay "next".
        expect(loads().map(load => load.convId)).toEqual(["busy", "next"]);
        cache.receive(loaded("next", loads()[1]!.reqId!, "e.1"));
        cache.opened("busy");
        cache.left("busy");
        jest.advanceTimersByTime(5);
        expect(loads()[2]).toMatchObject({ convId: "busy", peek: true, watch: true });
      } finally {
        cache.disconnected();
        jest.useRealTimers();
      }
    });
  }

  test("a first start, with no copies at all, fetches ahead too", async () => {
    const cache = new ViewCache(new ViewCacheStore(tempDir()), { refreshDelayMs: 1, prefetchDwellMs: 5 });
    const sent: Command[] = [];
    cache.setContext(() => ({
      openConvId: null, request: () => ({ turns: 5, viewport: { rows: 40, cols: 100, folded: true }, backfillTurns: 0 }),
      summary: () => ({ streaming: false }), onScreen: () => ["a"],
    }));
    cache.connected(command => { sent.push(command); cache.sent(command); });
    expect(sent[0]).toMatchObject({ type: "get_history_revisions", convIds: [] });
    cache.receive({ type: "history_revisions", reqId: (sent[0] as { reqId: string }).reqId, revs: {} });
    await until(() => sent.length === 2);
    expect(sent[1]).toMatchObject({ type: "load_conversation", convId: "a", peek: true });
  });

  test("an older daemon gets no peeks and its copies are never current", async () => {
    const { cache, store, sent, send } = session();
    store.put(view("a", null));
    cache.connected(send);
    const ask = sent[0] as Extract<Command, { type: "get_history_revisions" }>;
    expect(cache.receive({ type: "error", reqId: ask.reqId, message: "Unknown command: get_history_revisions" })).toBe(true);
    cache.poke();
    await Bun.sleep(5);
    expect(sent).toHaveLength(1);
    expect(cache.isCurrent(cache.view("a", true)!)).toBe(false);
  });

  test("a copy kept while the revisions answer is on its way is not taken for deleted", () => {
    // The open a TUI starts with rides the SSH probe and is answered before the
    // revisions of what was on disk: that answer cannot name the new copy.
    const { cache, store, sent, send } = session();
    store.put(view("old"));
    cache.connected(send);
    const ask = sent.find(command => command.type === "get_history_revisions") as Extract<Command, { type: "get_history_revisions" }>;
    send(open("launch", "r1"));
    cache.receive(loaded("launch", "r1", "e.3", undefined, { initialBackfillReqId: "r1-b" }));
    cache.receive(page("launch", "r1-b", "e.3"));
    expect(store.has("launch")).toBe(true);
    cache.receive({ type: "history_revisions", reqId: ask.reqId, revs: { old: "e.1" } });
    expect(store.has("launch")).toBe(true);
    expect(store.has("old")).toBe(true);
  });
  test("a deleted conversation's copy goes", () => {
    const { cache, store, sent, send } = session();
    store.put(view("gone"));
    store.put(view("missing"));
    store.put(view("deleted-while-away"));
    cache.connected(send);
    const ask = sent[0] as Extract<Command, { type: "get_history_revisions" }>;
    cache.receive({ type: "history_revisions", reqId: ask.reqId, revs: { gone: "e.1", missing: "e.1" } });
    expect(store.has("deleted-while-away")).toBe(false);
    cache.receive({ type: "conversation_deleted", convId: "gone" });
    send(open("missing", "r2"));
    cache.receive({ type: "error", reqId: "r2", convId: "missing", message: "Conversation missing not found" });
    expect(store.has("gone")).toBe(false);
    expect(store.has("missing")).toBe(false);
  });

  test("a sidebar peek finishing after deletion cannot repopulate the cache or notify the screen", async () => {
    const { cache, store, context, send, sent } = session();
    const landed: string[] = [];
    context.onScreen = () => ["gone"];
    context.prefetched = id => landed.push(id);
    cache.connected(send);
    cache.receive({ type: "history_revisions", revs: {} });
    await until(() => sent.length === 2);
    const peek = sent[1] as Extract<Command, { type: "load_conversation" }>;
    const backfill = peek.initialBackfill!.reqId;
    cache.receive(loaded("gone", peek.reqId!, "e.1", undefined, { initialBackfillReqId: backfill }));
    cache.receive({ type: "conversation_deleted", convId: "gone" });
    context.onScreen = () => [];
    expect(cache.receive(page("gone", backfill, "e.1"))).toBe(true);
    expect(store.has("gone")).toBe(false);
    expect(landed).toEqual([]);
    cache.disconnected();
  });

  test("an old backfill failure after undo cannot replace the restored conversation's copy", () => {
    const { cache, send } = session();
    send(open("c", "old"));
    cache.receive(loaded("c", "old", "e.1", undefined, { initialBackfillReqId: "old-b", copySeq: 1 }));
    cache.receive({ type: "conversation_deleted", convId: "c" });
    send(open("c", "again"));
    cache.receive(loaded("c", "again", "e.2", undefined, { copySeq: 2 }));
    const handled = cache.receive({ type: "error", reqId: "old-b", convId: "c", message: "Conversation c not found" });
    expect(cache.view("c", true)?.rev).toBe("e.2");
    expect(cache.prepare(open("c", "next")).baseCopy).toBe(2);
    expect(handled).toBe(true);
  });

  test("deleting a chat cancels an outstanding load without affecting other chats", () => {
    const { cache, store, send } = session();
    send(open("gone", "r1"));
    send(open("kept", "r2"));
    cache.receive({ type: "conversation_deleted", convId: "gone" });
    const handled = cache.receive(loaded("gone", "r1", "e.1"));
    expect(cache.receive(loaded("kept", "r2", "e.2"))).toBe(false);
    expect(store.ids()).toEqual(["kept"]);
    expect(handled).toBe(true);
  });

  test("seeds the transport cache, so a fresh TUI's open still gets a delta", () => {
    const history = new HistoryCache();
    const kept = view("c", "e.1", [entry("a"), entry("b")]);
    const command = open("c", "r1");
    history.seed(command, kept.loaded, null);
    const prepared = history.prepare(command);
    expect(prepared.cachedEntryHashes).toHaveLength(2);
    const answer = loaded("c", "r1", "e.2", [entry("a"), entry("b"), entry("c")]);
    const delta = encodeHistoryDelta(answer, prepared.cachedEntryHashes);
    expect(delta.entries).toEqual([entry("c")]);
    expect(history.receive(delta, () => { throw new Error("retry"); })).toEqual(answer);
    // A copy kept newer than the last answer (pushes, peeks) replaces it as the base.
    const newer = view("c", "e.3", [entry("a"), entry("b"), entry("c"), entry("d")]);
    history.seed(open("c", "r2"), newer.loaded, null);
    expect(history.prepare(open("c", "r2")).cachedEntryHashes).toHaveLength(4);
  });
});

describe("copies kept current by pushes", () => {
  const thinking = (text: string) => ({ type: "thinking" as const, text });
  const live = (blocks: Array<ReturnType<typeof thinking>>) => ({ blocks, blockOffset: 0, metadata: null });

  /** An open answered with copy number `copySeq`, a running turn's live part included. */
  function watched(copySeq = 1) {
    const s = session({ summaries: { c: { streaming: true } } });
    s.cache.connected(s.send);
    s.send(s.cache.prepare(open("c", "r1")));
    s.cache.receive(loaded("c", "r1", "e.1", [entry("a"), entry("b")], { copySeq, initialBackfillReqId: "r1-b",
      pendingAI: { blocks: [thinking("Look"), { type: "tool_result", toolCallId: "t", toolName: "bash", output: "big", isError: false }], blockOffset: 2, metadata: null } }));
    s.cache.receive(page("c", "r1-b", "e.1"));
    return s;
  }

  test("keep a running turn's live part without tool output; current while the daemon keeps it so and the turn runs", () => {
    const { cache } = watched();
    const kept = cache.view("c", true)!;
    expect(kept.live).toEqual({ blocks: [thinking("Look"), { type: "tool_result", toolCallId: "t", toolName: "bash", output: "", isError: false }], blockOffset: 2, metadata: null });
    expect(cache.isCurrent(kept)).toBe(true);
    // Left after being open: current again once the daemon's push confirms it.
    cache.left("c");
    expect(cache.isCurrent(cache.view("c", true)!)).toBe(false);
    cache.receive({ type: "history_push", convId: "c", base: 1, copySeq: 2 });
    expect(cache.isCurrent(cache.view("c", true)!)).toBe(true);
    cache.receive({ type: "history_push", convId: "c", unwatched: true });
    expect(cache.isCurrent(kept)).toBe(false);
  });

  test("apply pushes to the copy they were built against: page, backfill and live text", () => {
    const { cache } = watched(1);
    expect(cache.receive({ type: "history_push", convId: "c", base: 1, copySeq: 2, live: { blocksBase: { keep: 0, extend: "ing closer" }, blocks: [], blockOffset: 2, metadata: null } })).toBe(true);
    expect(cache.view("c", true)!.live!.blocks).toEqual([thinking("Looking closer")]);
    const nextPage = { ...loaded("c", "", "e.2", [entry("c")]), entryOrder: [-2, 0], reqId: undefined };
    cache.receive({ type: "history_push", convId: "c", base: 2, copySeq: 3, rev: "e.2", loaded: nextPage, backfill: null, live: null });
    const after = cache.view("c", true)!;
    expect(after.loaded.entries).toEqual([entry("b"), entry("c")]);
    expect(after.backfill).toBeNull();
    expect(after.live).toBeNull();
    expect(after.rev).toBe("e.2");
  });

  test("refresh a copy whose push cannot apply, and ask again for a live part that cannot be rebuilt", async () => {
    const { cache, sent, send, store } = watched(1);
    cache.receive({ type: "history_push", convId: "c", base: 7, copySeq: 8, live: null });
    expect(cache.isCurrent(cache.view("c", true)!)).toBe(false);
    cache.receive({ type: "history_revisions", revs: { c: "e.1" } });
    await until(() => sent.some(command => command.type === "load_conversation" && command.peek));
    const peek = sent.find(command => command.type === "load_conversation" && command.peek) as Extract<Command, { type: "load_conversation" }>;
    expect(peek.watch).toBe(true);
    expect(peek.liveBase?.hashes).toHaveLength(2);

    const retried: Command[] = [];
    send(cache.prepare(open("c", "r9")));
    const bad = loaded("c", "r9", "e.1", undefined, { pendingAI: { blocksBase: { keep: 5 }, blocks: [], blockOffset: 2, metadata: null } });
    expect(cache.receive(bad, command => retried.push(command))).toBe(true);
    expect(retried).toHaveLength(1);
    expect(retried[0]).not.toHaveProperty("liveBase");
    expect(store.get("c")!.live).toBeNull();
  });

  test("an open's live part comes against the copy's and is rebuilt before anything sees it", () => {
    const { cache, send } = watched(1);
    const command = cache.prepare(open("c", "r2"));
    expect(command.liveBase?.tailChars).toBeUndefined();
    send(command);
    const answer = loaded("c", "r2", "e.1", undefined, { copySeq: 4, pendingAI: { blocksBase: { keep: 2 }, blocks: [thinking("more")], blockOffset: 2, metadata: null } });
    expect(cache.receive(answer)).toBe(false);
    expect(answer.pendingAI!.blocks.map(block => block.type)).toEqual(["thinking", "tool_result", "thinking"]);
    expect(answer.pendingAI).not.toHaveProperty("blocksBase");
  });

  test("an answer based on a deleted copy cannot trigger a retry", () => {
    const { cache, send } = watched(1);
    send(cache.prepare(open("c", "r3")));
    cache.receive({ type: "conversation_deleted", convId: "c" });
    const retried: Command[] = [];
    expect(cache.decodeCopyAnswer({ ...loaded("c", "r3", "e.1", []), entryOrder: [-9], baseCopy: 1 },
      command => retried.push(command))).toBeNull();
    expect(retried).toEqual([]);
  });

  test("an open names a watched copy by number, and its answer is rebuilt from that copy first", () => {
    const { cache, send } = watched(1);
    const command = cache.prepare(open("c", "r3"));
    expect(command.baseCopy).toBe(1);
    expect(command).not.toHaveProperty("liveBase");
    send(command);
    const fromCopy = { ...loaded("c", "r3", "e.1", []), entryOrder: [-1, -2], baseCopy: 1, initialBackfillReqId: "r3-b",
      pendingAI: { blocksBase: { keep: 1 }, blocks: [], blockOffset: 2, metadata: null } };
    const rebuilt = cache.decodeCopyAnswer(fromCopy) as Loaded;
    expect(rebuilt.entries).toEqual([entry("a"), entry("b")]);
    expect(rebuilt).not.toHaveProperty("baseCopy");
    expect(cache.receive(rebuilt)).toBe(false);
    expect(rebuilt.pendingAI!.blocks).toEqual([thinking("Look")]);
    const backfill = cache.decodeCopyAnswer({ ...page("c", "r3-b", "e.1", []), entryOrder: [-1], baseCopy: 1 }) as Page;
    expect(backfill.entries).toEqual([entry("o")]);
    // One that cannot be rebuilt is asked for again plainly, and the copy is no longer named.
    const retried: Command[] = [];
    send(cache.prepare(open("c", "r4")));
    expect(cache.decodeCopyAnswer({ ...loaded("c", "r4", "e.1", []), entryOrder: [-9], baseCopy: 1 }, command => retried.push(command))).toBeNull();
    expect(retried[0]).not.toHaveProperty("baseCopy");
    expect(cache.prepare(open("c", "r5"))).not.toHaveProperty("baseCopy");
  });

  /**
   * Two TUIs on one machine share the directory. Each watches its own copy of
   * c (their windows differ, so the daemon split the pages differently), a
   * turn ends and both keep the push; B quits last, writing its copy over A's,
   * which A no longer holds in memory.
   */
  async function sharedDirectory() {
    const dir = tempDir();
    const tui = (copySeq: number, pageEntries: DisplayEntry[], backfillEntries: DisplayEntry[]) => {
      const cache = new ViewCache(new ViewCacheStore(dir, undefined, 60_000, 0), { refreshDelayMs: 1 });
      cache.setContext(() => ({ openConvId: null, request: () => ({ turns: 5, backfillTurns: 10 }), summary: () => ({ streaming: false }) }));
      cache.connected(() => {});
      cache.sent(cache.prepare(open("c", `${copySeq}`)));
      cache.receive(loaded("c", `${copySeq}`, "e.1", pageEntries, { copySeq, initialBackfillReqId: `${copySeq}-b` }));
      cache.receive(page("c", `${copySeq}-b`, "e.1", backfillEntries));
      const next = [...pageEntries, entry("5")];
      const { reqId: _r, ...built } = loaded("c", "", "e.2", next);
      cache.receive({ type: "history_push", convId: "c", base: copySeq, copySeq: copySeq + 1, rev: "e.2", loaded: encodePagePush(built, pageBase(pageEntries)) });
      return { cache, record: { seq: copySeq + 1, page: next, backfill: backfillEntries } };
    };
    const a = tui(10, [entry("3"), entry("4")], [entry("1"), entry("2")]);
    const b = tui(20, [entry("2"), entry("3"), entry("4")], [entry("1")]);
    await a.cache.store.flush();
    b.cache.store.flushSync();
    return a;
  }

  test("a copy another TUI wrote over is not named by number, so the open's pages are never rebuilt from it", async () => {
    const { cache, record } = await sharedDirectory();
    const command = cache.prepare(open("c", "r2"));
    cache.sent(command);
    // As the daemon answers: against its record of A's copy when the open names it, else whole.
    const fromRecord = <T extends Loaded | Page>(event: T, base: DisplayEntry[]) =>
      command.baseCopy === record.seq ? { ...encodePagePush(event, pageBase(base)), baseCopy: record.seq } : event;
    const shown = [
      fromRecord(loaded("c", "r2", "e.2", record.page, { copySeq: 30, initialBackfillReqId: "r2-b" }), record.page),
      fromRecord(page("c", "r2-b", "e.2", record.backfill), record.backfill),
    ].map(event => cache.decodeCopyAnswer(event));
    expect(shown.map(event => event?.type === "error" ? event.message : (event as Loaded | Page).entries)).toEqual([record.page, record.backfill]);
  });

  test("a push for a copy another TUI wrote over is not applied to that one", async () => {
    const { cache, record } = await sharedDirectory();
    const { reqId: _r, ...built } = loaded("c", "", "e.3", [...record.page, entry("6")]);
    cache.receive({ type: "history_push", convId: "c", base: record.seq, copySeq: record.seq + 1, rev: "e.3", loaded: encodePagePush(built, pageBase(record.page)) });
    expect(cache.view("c", true)!.loaded.entries).toEqual([entry("2"), entry("3"), entry("4"), entry("5")]);
    expect(cache.prepare(open("c", "r3"))).not.toHaveProperty("baseCopy");
  });

  test("a fold mismatch on disk leaves the usable copy in memory", async () => {
    const dir = tempDir();
    const first = new ViewCacheStore(dir);
    first.put(view("older"), 1_000);
    first.put(view("recent"), 2_000);
    await first.flush();
    const size = statSync(join(dir, "recent@e.1@f.json")).size;
    const store = new ViewCacheStore(dir, undefined, undefined, 1.5 * size);
    const cache = new ViewCache(store);
    await store.warm(1);
    expect(cache.view("older", false)).toBeNull();
    rmSync(dir, { recursive: true });
    expect(cache.view("recent", true)?.loaded.entries).toEqual([entry("a")]);
    expect(cache.view("older", true)).toBeNull();
  });

  test("after a restart, hovering twelve rows cannot displace opened chats from the watch set", async () => {
    const dir = tempDir();
    const first = new ViewCacheStore(dir);
    first.put(view("read"), 1_000);
    for (let i = 0; i < 12; i++) first.put(view("hover" + i), 2_000 + i, true);
    await first.flush();
    const store = new ViewCacheStore(dir);
    expect(store.ids({ openedOnly: true })).toEqual(["read"]);
    expect(store.get("hover3")?.convId).toBe("hover3");
    store.touch("hover3");
    await store.flush();
    const restarted = new ViewCacheStore(dir);
    expect(restarted.ids({ openedOnly: true })).toEqual(["hover3", "read"]);
    expect(restarted.ids()).toHaveLength(13);
    await restarted.warm(2);
    rmSync(dir, { recursive: true });
    expect(restarted.get("read")?.convId).toBe("read");
    expect(restarted.get("hover3")?.convId).toBe("hover3");
    expect(restarted.get("hover11")).toBeNull();
  });

  test("opening while a sidebar save is pending persists the opened status on exit", () => {
    const dir = tempDir();
    const store = new ViewCacheStore(dir);
    store.put(view("held"), 2_000, true);
    store.put(view("hover"), 3_000, true);
    store.touch("held");
    store.flushSync();
    const next = new ViewCacheStore(dir);
    expect(next.ids({ openedOnly: true })).toEqual(["held"]);
    expect(next.get("hover")?.loaded.entries).toEqual([entry("a")]);
  });

  test("read ahead skips a copy that does not fit and keeps the smaller one after it", async () => {
    const dir = tempDir();
    const first = new ViewCacheStore(dir);
    first.put(view("a"), 1_000);
    first.put(view("b", "e.1", [entry("b", 4_000)]), 2_000);
    first.put(view("c"), 3_000);
    await first.flush();
    const size = statSync(join(dir, "c@e.1@f.json")).size;
    const store = new ViewCacheStore(dir, undefined, undefined, 2.5 * size);
    await store.warm(3);
    rmSync(dir, { recursive: true });
    expect(store.get("c")?.convId).toBe("c");
    expect(store.get("a")?.convId).toBe("a");
    expect(store.get("b")).toBeNull();
  });

  test("parsed copies keep recent opens and the newest preview when hovering a long list", async () => {
    const dir = tempDir();
    const first = new ViewCacheStore(dir);
    first.put(view("opened"), 1_000);
    await first.flush();
    const bytes = statSync(join(dir, "opened@e.1@f.json")).size;
    const store = new ViewCacheStore(dir, undefined, undefined, 2.5 * bytes);
    await store.warm(2);
    for (let i = 0; i < 8; i++) {
      store.put(view("peek" + i), 2_000 + i, true);
      await store.flush();
    }
    expect(store.ids()).toHaveLength(9);
    rmSync(dir, { recursive: true });
    expect(store.get("opened")?.convId).toBe("opened");
    expect(store.get("peek7")?.convId).toBe("peek7");
    expect(store.get("peek6")).toBeNull();
  });

  test("warming older copies never makes them more recent than the last conversation opened", async () => {
    const dir = tempDir();
    const first = new ViewCacheStore(dir);
    first.put(view("a"), 1_000);
    first.put(view("b"), 2_000);
    await first.flush();
    const size = statSync(join(dir, "b@e.1@f.json")).size;
    const store = new ViewCacheStore(dir, undefined, undefined, 2.5 * size);
    await store.warm(2);
    store.put(view("c"), 3_000);
    await store.flush();
    rmSync(dir, { recursive: true });
    expect(store.get("b")?.convId).toBe("b");
    expect(store.get("a")).toBeNull();
  });

  test("the most recent copies are read ahead without blocking, within the memory budget", async () => {
    const dir = tempDir();
    const first = new ViewCacheStore(dir);
    for (const [index, id] of ["a", "b", "c"].entries()) first.put(view(id), 1_000 * (index + 1));
    await first.flush();
    const size = statSync(join(dir, "c@e.1@f.json")).size;
    const store = new ViewCacheStore(dir, undefined, undefined, 2.5 * size);
    await store.warm(3);
    rmSync(dir, { recursive: true });
    expect(store.get("c")!.loaded.entries).toEqual([entry("a")]);
    expect(store.get("b")!.loaded.entries).toEqual([entry("a")]);
    expect(store.get("a")).toBeNull();
  });

  test("write pushed copies lazily, and all of them on exit; a restarted TUI reads them as not known current", async () => {
    const dir = tempDir();
    const store = new ViewCacheStore(dir, undefined, 60_000);
    store.put(view("c"));
    await store.flush();
    store.put({ ...view("c", "e.2"), live: live([thinking("streaming")]) }, 0);
    expect(store.get("c")!.live!.blocks).toEqual([thinking("streaming")]);
    expect(readdirSync(dir)).toEqual(["c@e.1@f.json"]);
    store.flushSync();
    expect(readdirSync(dir)).toEqual(["c@e.2@f.json"]);
    const restarted = new ViewCache(new ViewCacheStore(dir));
    restarted.setContext(() => ({ openConvId: null, request: () => ({ backfillTurns: 0 }), summary: () => ({ streaming: true }) }));
    const reread = restarted.view("c", true)!;
    expect(reread.live!.blocks).toEqual([thinking("streaming")]);
    expect(restarted.isCurrent(reread)).toBe(false);
  });
});
