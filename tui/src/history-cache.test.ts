import { describe, expect, test } from "bun:test";
import { encodeHistoryDelta, historyEntryHash, MAX_CACHED_HISTORY_ENTRIES } from "@exocortex/shared/history-delta";
import type { HistoryResponse } from "@exocortex/shared/history-delta";
import type { DisplayEntry, LoadConversationCommand, LoadConversationHistoryCommand } from "./protocol";
import { HistoryCache } from "./history-cache";

const entry = (text: string): DisplayEntry => ({ type: "user", text: text.repeat(1024), metadata: null });
const request = (reqId: string, convId = "a"): LoadConversationCommand => ({ type: "load_conversation", reqId, convId, turns: 5 });
const response = (reqId: string, entries = [entry("a"), entry("b")], convId = "a"): Extract<HistoryResponse, { type: "conversation_loaded" }> => ({
  type: "conversation_loaded", reqId, convId, provider: "openai", model: "gpt-5.4", effort: "high",
  fastMode: false, entries, contextTokens: 123, toolOutputsIncluded: false,
  historyStartIndex: 10, historyTotalEntries: 12, hasOlderHistory: true,
});
const noRetry = () => { throw new Error("unexpected retry"); };

describe("content-checked remote history cache", () => {
  test("reuses entries but always applies fresh metadata and pending streaming blocks", () => {
    const cache = new HistoryCache();
    expect(cache.prepare(request("1")).cachedEntryHashes).toBeUndefined();
    cache.receive(response("1"), noRetry);
    const cmd = cache.prepare(request("2"));
    const fresh = { ...response("2"), contextTokens: 999,
      pendingAI: { blocks: [{ type: "text" as const, text: "fresh stream" }], metadata: null } };
    const delta = encodeHistoryDelta(fresh, cmd.cachedEntryHashes);
    expect(delta.entries).toEqual([]);
    expect(delta.entryOrder).toEqual([-1, -2]);
    expect(cache.receive(delta, noRetry)).toEqual(fresh);
  });

  test("incrementally handles appends, edits, window shifts, truncation and duplicate entries", () => {
    const cache = new HistoryCache();
    const windows = [[entry("a"), entry("b")], [entry("a"), entry("b"), entry("c")],
      [entry("edited"), entry("b"), entry("c")], [entry("b"), entry("c")],
      [entry("b")], [entry("b"), entry("b")], []];
    for (const [i, entries] of windows.entries()) {
      const cmd = cache.prepare(request(String(i)));
      const full = response(String(i), entries);
      expect(cache.receive(encodeHistoryDelta(full, cmd.cachedEntryHashes), noRetry)).toEqual(full);
    }
  });

  test("caches initial backfill and viewport pages separately from opening windows", () => {
    const cache = new HistoryCache();
    const cmd: LoadConversationHistoryCommand = { type: "load_conversation_history", reqId: "1", convId: "a",
      beforeEntryIndex: 10, turns: 10, requestSource: "initial-backfill" };
    const full: HistoryResponse = { type: "conversation_history_loaded", reqId: "1", convId: "a",
      entries: [entry("older")], historyStartIndex: 0, historyStartUserIndex: 0,
      historyEndIndex: 10, historyTotalEntries: 12, hasOlderHistory: false, requestSource: "initial-backfill" };
    cache.prepare(cmd);
    cache.receive(full, noRetry);
    const second = cache.prepare({ ...cmd, reqId: "2", requestSource: "viewport" });
    const updated = { ...full, reqId: "2", requestSource: "viewport" as const };
    expect(encodeHistoryDelta(updated, second.cachedEntryHashes).entries).toEqual([]);
    expect(cache.receive(encodeHistoryDelta(updated, second.cachedEntryHashes), noRetry)).toEqual(updated);
    expect(cache.prepare(request("3")).cachedEntryHashes).toBeUndefined();
    expect(cache.prepare({ ...cmd, reqId: "4", beforeEntryIndex: 9 }).cachedEntryHashes).toBeUndefined();
  });

  test("reopens a short folded chat from matching contiguous pages including partial entries", () => {
    const cache = new HistoryCache();
    const open = { ...response("open"), historyRev: "epoch.4", historyStartBlockIndex: 8 };
    const fill = (from: number, to: number, folded = true, rev = "epoch.4") => {
      const reqId = String(from);
      const cmd = cache.prepare<LoadConversationHistoryCommand>({ type: "load_conversation_history", convId: "a",
        reqId, folded, requestSource: "initial-backfill", beforeEntryIndex: 10, beforeBlockIndex: from, turns: 15 });
      const page: HistoryResponse = { type: "conversation_history_loaded", convId: "a", reqId,
        requestSource: "initial-backfill", historyRev: rev, historyTotalEntries: 12, historyStartUserIndex: 3,
        historyStartIndex: 10, historyStartBlockIndex: to, historyEndIndex: 10, historyEndBlockIndex: from,
        hasOlderHistory: true, entries: [{ type: "ai", metadata: null, blocks: [{ type: "text", text: "tiny" }] }] };
      cache.receive(encodeHistoryDelta(page, cmd.cachedEntryHashes), noRetry);
    };
    fill(8, 4);
    fill(4, 0);
    const pages = cache.openingFill(open);
    expect(pages.map(p => p.historyStartBlockIndex)).toEqual([4, 0]);
    expect(cache.openingFill({ ...open, historyRev: "epoch.5" })).toEqual([]);
    expect(cache.openingFill({ ...open, historyRev: undefined })).toEqual([]);
    expect(cache.openingFill({ ...open, convId: "b" })).toEqual([]);
    expect(cache.openingFill({ ...open, historyStartBlockIndex: 9 })).toEqual([]);
    expect(cache.openingFill({ ...open, historyTotalEntries: 13 })).toEqual([]);
    expect(cache.openingFill({ ...open, initialBackfillReqId: "pushed" })).toEqual([]);
    fill(4, 0, true, "epoch.5");
    expect(cache.openingFill(open)).toHaveLength(1);
    fill(8, 4, false);
    expect(cache.openingFill(open)).toEqual([]);
    fill(8, 8);
    expect(cache.openingFill(open)).toEqual([]);
    fill(8, 4);
    cache.clear();
    expect(cache.openingFill(open)).toEqual([]);
  });

  test("a pushed initial backfill is delta-encoded against the conversation's last one, whatever its cursor", () => {
    const cache = new HistoryCache();
    const open = (reqId: string): LoadConversationCommand => ({ ...request(reqId), initialBackfill: { reqId: `${reqId}-backfill`, turns: 10 } });
    const backfill = (reqId: string, end: number, entries = [entry("older")]): HistoryResponse => ({
      type: "conversation_history_loaded", reqId, convId: "a", entries, historyStartIndex: 0, historyStartUserIndex: 0,
      historyEndIndex: end, historyTotalEntries: 12, hasOlderHistory: false, requestSource: "initial-backfill" });
    const first = cache.prepare(open("1"));
    expect(first.initialBackfill).toEqual({ reqId: "1-backfill", turns: 10 });
    cache.receive({ ...response("1"), initialBackfillReqId: "1-backfill" } as HistoryResponse, noRetry);
    cache.receive(backfill("1-backfill", 10), noRetry);
    // The conversation grew: the next open's backfill starts later, and still matches by content.
    const second = cache.prepare(open("2"));
    expect(second.initialBackfill?.cachedEntryHashes).toHaveLength(1);
    cache.receive({ ...response("2"), initialBackfillReqId: "2-backfill" } as HistoryResponse, noRetry);
    const grown = backfill("2-backfill", 11, [entry("older"), entry("newer")]);
    const delta = encodeHistoryDelta(grown, second.initialBackfill?.cachedEntryHashes);
    expect(delta.entryOrder).toEqual([-1, 0]);
    expect(cache.receive(delta, noRetry)).toEqual(grown);
  });

  test("an invalid pushed delta is asked for again as a plain page from its own cursor", () => {
    const cache = new HistoryCache();
    const open = (reqId: string): LoadConversationCommand => ({ ...request(reqId), initialBackfill: { reqId: `${reqId}-b`, turns: 10 } });
    cache.prepare(open("1"));
    cache.receive({ ...response("1"), initialBackfillReqId: "1-b" } as HistoryResponse, noRetry);
    cache.receive({ type: "conversation_history_loaded", reqId: "1-b", convId: "a", entries: [entry("older")], historyStartIndex: 0,
      historyStartUserIndex: 0, historyEndIndex: 10, historyTotalEntries: 12, hasOlderHistory: false }, noRetry);
    cache.prepare(open("2"));
    cache.receive({ ...response("2"), initialBackfillReqId: "2-b" } as HistoryResponse, noRetry);
    const retried: LoadConversationHistoryCommand[] = [];
    const bad: HistoryResponse = { type: "conversation_history_loaded", reqId: "2-b", convId: "a", entries: [], entryOrder: [-999],
      historyStartIndex: 0, historyStartUserIndex: 0, historyEndIndex: 11, historyEndBlockIndex: 2, historyTotalEntries: 13, hasOlderHistory: false };
    expect(cache.receive(bad, cmd => retried.push(cache.prepare(cmd) as LoadConversationHistoryCommand))).toBeNull();
    expect(retried).toEqual([{ type: "load_conversation_history", reqId: "2-b", convId: "a", beforeEntryIndex: 11, beforeBlockIndex: 2,
      turns: 10, requestSource: "initial-backfill" }]);
  });

  test("a load answered without the pushed page (older daemon, no older history) releases its pin", () => {
    // Room to pin one opening page (~4.5 KB) and one backfill page (~10 KB) at a time.
    const cache = new HistoryCache(20_000);
    const open = (reqId: string): LoadConversationCommand => ({ ...request(reqId), initialBackfill: { reqId: `${reqId}-b`, turns: 10 } });
    cache.prepare(open("1"));
    cache.receive({ ...response("1"), initialBackfillReqId: "1-b" } as HistoryResponse, noRetry);
    cache.receive({ type: "conversation_history_loaded", reqId: "1-b", convId: "a", entries: [entry("older")], historyStartIndex: 0,
      historyStartUserIndex: 0, historyEndIndex: 10, historyTotalEntries: 12, hasOlderHistory: false }, noRetry);
    expect(cache.prepare(open("2")).initialBackfill?.cachedEntryHashes).toBeDefined();
    cache.receive(response("2"), noRetry);
    // Pinned again only because the unanswered page's pin was released.
    expect(cache.prepare(open("3")).initialBackfill?.cachedEntryHashes).toBeDefined();
  });

  test("pins exact bases across concurrent responses, and LRU eviction", () => {
    const cache = new HistoryCache(100_000, 1);
    cache.prepare(request("1"));
    cache.receive(response("1"), noRetry);
    const a = cache.prepare(request("2"));
    const b = cache.prepare(request("3"));
    cache.prepare(request("4", "b"));
    cache.receive(response("4", [entry("other")], "b"), noRetry);
    const updated = response("3", [entry("new"), entry("b")]);
    expect(cache.receive(encodeHistoryDelta(updated, b.cachedEntryHashes), noRetry)).toEqual(updated);
    expect(cache.receive(encodeHistoryDelta(response("2"), a.cachedEntryHashes), noRetry)).toEqual(response("2"));
  });

  test("bounds memory and pending requests; clears endpoint state; preserves cache across reconnect", () => {
    const tiny = new HistoryCache(20);
    tiny.prepare(request("1")); tiny.receive(response("1"), noRetry);
    expect(tiny.prepare(request("2")).cachedEntryHashes).toBeUndefined();
    const cache = new HistoryCache();
    cache.prepare(request("1")); cache.receive(response("1"), noRetry);
    for (let i = 0; i < 64; i++) expect(cache.prepare(request(`pending-${i}`)).cachedEntryHashes).toBeDefined();
    expect(cache.prepare(request("overflow")).cachedEntryHashes).toBeUndefined();
    cache.resetPending();
    expect(cache.prepare(request("reconnect")).cachedEntryHashes).toBeDefined();
    cache.clear();
    expect(cache.prepare(request("route-switch")).cachedEntryHashes).toBeUndefined();
  });

  test("limits pinned bytes even when LRU pages fit; errors release pins", () => {
    const cache = new HistoryCache(3000);
    cache.prepare(request("1")); cache.receive(response("1"), noRetry);
    expect(cache.prepare(request("2")).cachedEntryHashes).toBeDefined();
    expect(cache.prepare(request("3")).cachedEntryHashes).toBeUndefined();
    cache.receive({ type: "error", reqId: "2", message: "deleted" }, noRetry);
    expect(cache.prepare(request("4")).cachedEntryHashes).toBeDefined();
  });

  test("falls back once on invalid delta using the same request id", () => {
    const cache = new HistoryCache();
    cache.prepare(request("1")); cache.receive(response("1"), noRetry);
    cache.prepare(request("2"));
    const retried: LoadConversationCommand[] = [];
    const bad = { ...response("2", []), entryOrder: [-999] };
    expect(cache.receive(bad, cmd => retried.push(cache.prepare(cmd) as LoadConversationCommand))).toBeNull();
    expect(retried).toEqual([request("2")]);
    expect(cache.receive(response("2"), noRetry)).toEqual(response("2"));
  });

  test("legacy responses work and unsolicited refreshes cannot overwrite request bases", () => {
    const cache = new HistoryCache();
    cache.prepare(request("1")); cache.receive(response("1"), noRetry);
    cache.prepare(request("2"));
    const unsolicited = { ...response("unknown"), entries: [entry("not cached")] };
    expect(cache.receive(unsolicited, noRetry)).toBe(unsolicited);
    expect(cache.receive(response("2"), noRetry)).toEqual(response("2"));
    expect(encodeHistoryDelta(response("2"))).not.toHaveProperty("entryOrder");
    for (const invalid of [["bad"], Array(2049).fill("a".repeat(64)), [42]]) {
      expect(encodeHistoryDelta(response("2"), invalid as string[])).not.toHaveProperty("entryOrder");
    }
  });

  test("avoids caching tiny entries and omits deltas that do not save bytes", () => {
    const full = response("1", [{ type: "user", text: "hi", metadata: null }]);
    const cache = new HistoryCache();
    cache.prepare(request("1")); cache.receive(full, noRetry);
    expect(cache.prepare(request("2")).cachedEntryHashes).toBeUndefined();
    expect(encodeHistoryDelta(full, full.entries.map(e => historyEntryHash(JSON.stringify(e))))).toBe(full);
  });

  test("reopening at a distant prompt reuses the largest entries even above the hash limit", () => {
    const cache = new HistoryCache();
    const start = 50_000;
    const rows: DisplayEntry[] = Array.from({ length: MAX_CACHED_HISTORY_ENTRIES + 50 }, (_, i) =>
      ({ type: "user", text: i + "x".repeat(280), metadata: null }));
    const repeated = entry("notice");
    rows.push(repeated, repeated, entry("large".repeat(100)));
    const end = start + rows.length;
    const ask = (reqId: string) => cache.prepare<LoadConversationHistoryCommand>({
      type: "load_conversation_history", convId: "a", reqId, requestSource: "initial-backfill",
      beforeEntryIndex: end, turns: 100, throughUserIndex: start,
    });
    const page = (reqId: string, entries: DisplayEntry[]): HistoryResponse => ({
      type: "conversation_history_loaded", convId: "a", reqId, requestSource: "initial-backfill",
      entries, historyStartIndex: start, historyStartUserIndex: start,
      historyEndIndex: end, historyTotalEntries: 62_000, hasOlderHistory: true,
    });
    ask("1");
    cache.receive(page("1", rows), noRetry);
    const again = ask("2");
    const updated = page("2", [entry("changed"), ...rows.slice(1)]);
    const delta = encodeHistoryDelta(updated, again.cachedEntryHashes);
    expect(again.cachedEntryHashes).toHaveLength(MAX_CACHED_HISTORY_ENTRIES);
    expect(new Set(again.cachedEntryHashes).size).toBe(MAX_CACHED_HISTORY_ENTRIES);
    expect(JSON.stringify(again).length + JSON.stringify(delta).length).toBeLessThan(JSON.stringify(updated).length / 5);
    expect(cache.receive(delta, noRetry)).toEqual(updated);
  });

  test("large unchanged windows avoid over 99% of transcript bytes including request hashes", () => {
    const cache = new HistoryCache();
    const entries = Array.from({ length: 15 }, (_, i) => entry(`${i}:` + "x".repeat(100)));
    cache.prepare(request("1")); cache.receive(response("1", entries), noRetry);
    const cmd = cache.prepare(request("2"));
    const full = response("2", entries);
    const delta = encodeHistoryDelta(full, cmd.cachedEntryHashes);
    const wireBytes = JSON.stringify(delta).length + JSON.stringify(cmd).length;
    expect(wireBytes).toBeLessThan(JSON.stringify(full).length / 100);
    expect(cache.receive(delta, noRetry)).toEqual(full);
  });
});
