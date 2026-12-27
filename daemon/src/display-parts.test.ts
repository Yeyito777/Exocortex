import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RowPages } from "./chat-read-ahead";
import { ConversationIntegrityError } from "./checkpoint-tail-integrity";
import { buildDisplayData, type DisplayEntry } from "./display";
import { splitStoredDisplay } from "./display-splitting";
import { PART_BYTES } from "./display-parts";
import { pageDisplayHistory, type HistoryWindowOptions } from "./history-pagination";
import { pagedUserFingerprint } from "./message-fingerprint";
import { createConversation, currentReplayHistoryPrefix, isRealUserMessage, type Conversation, type StoredMessage } from "./messages";
import { SqliteConversationStore } from "./sqlite-conversation-store";
import { openEmptyTestStore } from "./sqlite-store-test-helper";
import { summarizeTool } from "./tools/registry";
import { ConversationWriter } from "./conversation-writer";
import { WriterConversationStore } from "./writer-conversation-store";

let root: string;
let store: SqliteConversationStore;
let calls: number;
beforeEach(() => {
  // Call numbers are repeated in image and command payloads. Use three
  // digits even when a test runs alone so the v15 image exceeds 48 KiB
  // and the long reply still fills more than ten parts.
  calls = 100;
  root = mkdtempSync(join(tmpdir(), "exocortex-display-parts-"));
  store = openEmptyTestStore({ path: join(root, "store.sqlite3") });
});
afterEach(() => {
  store.close();
  if (process.platform === "win32") Bun.gc(true);
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
});

/** Repeatable, so a failure names its seed. */
function random(seed: number) {
  const next = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  return { next, below: (n: number) => Math.floor(next() * n), chance: (p: number) => next() < p };
}

function toolRound(r: ReturnType<typeof random>, big: boolean): StoredMessage[] {
  const metadata = { startedAt: 1_000 + calls, endedAt: 2_000 + calls, model: "m", tokens: 1 };
  const uses = Array.from({ length: 1 + r.below(2) }, () => ({ id: `call-${++calls}`, name: r.chance(.15) ? "exo" : "Bash" }));
  return [
    { role: "assistant", metadata, content: [
      ...(r.chance(.5) ? [{ type: "thinking" as const, thinking: "why ".repeat(r.below(200)), signature: "s" }] : []),
      ...(r.chance(.3) ? [{ type: "text" as const, text: "progress ".repeat(1 + r.below(big ? 300 : 20)) }] : []),
      ...uses.map(use => ({ type: "tool_use" as const, ...use, input: use.name === "exo"
        ? { message: { conversation: "parent", text: `report ${use.id}` } }
        : { command: `echo ${use.id} "é🌎" `.repeat(1 + r.below(big ? 900 : 5)), ...(r.chance(.2) ? { timeout: 5 } : {}) } })),
    ] },
    { role: "user", metadata: null, content: uses.map(use => ({ type: "tool_result" as const, tool_use_id: use.id, content: "out", is_error: r.chance(.1) })) },
  ];
}
function turn(r: ReturnType<typeof random>): StoredMessage[][] {
  const image = r.chance(.3) ? Buffer.from(`image ${++calls} `.repeat(1 + r.below(6_000))).toString("base64") : null;
  const steps: StoredMessage[][] = [[{ role: "user", metadata: { startedAt: 500 + calls, endedAt: null, model: "m", tokens: 0 }, content: image
    ? [{ type: "text", text: "look" }, { type: "image", source: { type: "base64", media_type: "image/png", data: image } }] : `prompt ${++calls}` }]];
  const big = r.chance(.5);
  for (let round = r.below(big ? 25 : 4); round > 0; round--) {
    const [ask, answer] = toolRound(r, big) as [StoredMessage, StoredMessage];
    // Saved in one step or in two, as an interrupted round is.
    if (r.chance(.5)) steps.push([ask, answer]); else steps.push([ask], [answer]);
    if (r.chance(.05)) steps.push([{ role: "system", content: "⟳ retrying", metadata: null }]);
    if (r.chance(.03)) steps.push([{ role: "system", content: "folded", metadata: { startedAt: ++calls, endedAt: null, model: "m", tokens: 0, kind: "context_compaction_finished" } }]);
  }
  if (r.chance(.9)) steps.push([{ role: "assistant", content: "answer ".repeat(1 + r.below(400)), metadata: { startedAt: ++calls, endedAt: calls, model: "m", tokens: 2, ...(r.chance(.2) ? { ownerReply: false } : {}) } }]);
  return steps;
}

/** The whole display as it was built before entries were stored in parts. */
function expected(conv: Conversation): DisplayEntry[] {
  const users = conv.messages.filter(isRealUserMessage);
  let user = 0;
  const { entries } = buildDisplayData(conv.id, conv.provider, conv.model, conv.effort, conv.fastMode, conv.messages, null, summarizeTool, {
    includeToolOutputs: false, editableUserHistoryStart: conv.messages.some(m => m.metadata?.kind === "context_compaction_finished") ? null : undefined,
  });
  return entries.map(entry => entry.type === "user" ? { ...entry, unwindFingerprint: pagedUserFingerprint(conv.id, user, users[user++]!) } : entry)
    .map((entry, index) => entry.type === "user" && entry.images && index < entries.length - 8 ? { ...entry, images: entry.images.map(image => ({ ...image, base64: "" })) } : entry);
}
// Prompts saved before a compaction keep their old `editable`: nothing rebuilds them, then or now.
const comparable = (entries: readonly DisplayEntry[]) => entries.map(entry => entry.type === "user" ? { ...entry, contextCheckpoint: undefined } : entry);

const byteBudget = 40 * 1024;
const viewport = { rows: 30, cols: 100 };
const VIEWS: HistoryWindowOptions[] = [
  {}, { byteBudget }, { byteBudget, viewport }, { byteBudget, viewport: { ...viewport, folded: true } },
  { byteBudget, elideFoldedWork: true }, { byteBudget, elideFoldedWork: true, turnRunning: true, viewport: { ...viewport, folded: true } },
  { byteBudget, elideFoldedWork: true, viewport: { ...viewport, folded: true, chat: true } },
  { byteBudget, elideFoldedWork: true, chatRanges: true, viewport: { ...viewport, folded: true, chat: true } },
];
function check(conv: Conversation, label: string): void {
  const all = expected(conv);
  for (const [view, options] of VIEWS.entries()) {
    let before: number | undefined, beforeBlockIndex = 0;
    for (let pages = 0; pages < 20; pages++) {
      const stored = store.loadDisplayPage(conv.id, 5, before, { ...options, beforeBlockIndex })!;
      const memory = pageDisplayHistory(all, 5, before, { ...options, beforeBlockIndex });
      const at = `${label} view ${view} page ${pages}`;
      expect([at, stored.startIndex, stored.startBlockIndex, stored.startUserIndex, stored.totalEntries, stored.hasOlder])
        .toEqual([at, memory.startIndex, memory.startBlockIndex, memory.startUserIndex, memory.totalEntries, memory.hasOlder]);
      // Booleans, not a diff of megabytes, when they differ.
      const a = comparable(stored.entries).map(entry => JSON.stringify(entry)), b = comparable(memory.entries).map(entry => JSON.stringify(entry));
      const differs = b.findIndex((json, index) => json !== a[index]);
      if (differs >= 0 || a.length !== b.length) throw new Error(`${at}: entry ${stored.startIndex + differs} differs\n${a[differs]?.slice(0, 400)}\n${b[differs]?.slice(0, 400)}`);
      if (!stored.hasOlder) break;
      before = stored.startIndex; beforeBlockIndex = stored.startBlockIndex;
    }
  }
}

for (const seed of [1, 2, 4, 6]) test(`every view of appended and cut history matches the display built whole (seed ${seed})`, () => {
  const r = random(seed);
  const conv = createConversation(`parts-${seed}`, "anthropic", "claude-opus-5-5");
  store.save(conv);
  for (let turns = 0; turns < 5; turns++) for (const step of turn(r)) {
    const count = conv.messages.length;
    conv.messages.push(...step);
    store.appendMessages(conv, count);
  }
  expect(store.db.query("SELECT COUNT(*) AS n FROM display_parts").get()).not.toEqual({ n: 0 });
  check(conv, "appended");
  conv.messages.splice(1 + r.below(conv.messages.length - 1));
  store.save(conv);
  check(conv, "cut");
}, 15_000);

/** A conversation as schema v15 stored it: every entry whole, pasted images included.
 * 18 extra rounds make the last reply span several parts and two 256 KiB writes. */
function storedWhole(id: string, extraRounds = 18): Conversation {
  const r = random(9);
  const conv = createConversation(id, "anthropic", "claude-opus-5-5");
  for (let turns = 0; turns < 6; turns++) conv.messages.push(...turn(r).flat());
  conv.messages.push(...turn(random(3)).flat(), ...Array.from({ length: extraRounds }, () => toolRound(r, true)).flat());
  store.save(conv);
  // As v15 wrote them: whole, pasted images included.
  store.db.query("DELETE FROM display_parts").run();
  const whole = expected(conv);
  const built = buildDisplayData(conv.id, conv.provider, conv.model, conv.effort, conv.fastMode, conv.messages, null, summarizeTool, { includeToolOutputs: false }).entries;
  built.forEach((entry, index) => {
    const row = store.db.query<{ user_index: number | null; type: string }, [string, number]>(
      "SELECT user_index, type FROM display_entries WHERE conversation_id=? AND pinned=0 AND entry_index=?",
    ).get(conv.id, index)!;
    const stored = entry.type === "user" ? { ...(whole[index] as typeof entry), ...(entry.images ? { images: entry.images } : {}) } : entry;
    (store as unknown as { writeDisplayRow(...args: unknown[]): void }).writeDisplayRow(conv.id, 0, index, row.user_index, row.type, JSON.stringify(stored));
  });
  store.db.query("INSERT INTO display_splits_pending VALUES (?)").run(conv.id);
  return conv;
}

const parts = () => store.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM display_parts").get()!.n;
const split = () => new Promise<boolean>(resolve => { splitStoredDisplay(store, resolve); });

test("entries stored whole before v16 read the same before and after they are split, cloned too", async () => {
  const r = random(9);
  const conv = storedWhole("whole", 30);
  check(conv, "whole");
  expect(store.unsplitEntries(conv.id).length).toBeGreaterThan(1);
  expect(await split()).toBe(true);
  expect(parts()).toBeGreaterThan(10);
  expect(store.unsplitEntries(conv.id)).toEqual([]);
  expect(store.unsplitConversations()).toEqual([]);
  check(conv, "split");

  store.cloneConversation(conv.id, { id: "copy", title: "copy", sortOrder: 1, createdAt: 1, updatedAt: 1 });
  const copy = store.load("copy")!;
  check(copy, "clone");

  // The next round of its open turn is added to it, in parts from then on.
  for (const target of [conv, copy]) {
    const count = target.messages.length;
    target.messages.push(...toolRound(r, true));
    store.appendMessages(target, count);
    check(target, "continued");
  }
}, 15_000);

test("going back to v15 leaves every entry whole, and forward again splits them", async () => {
  const conv = storedWhole("back");
  const rows = () => store.db.query("SELECT * FROM display_entries JOIN display_integrity USING (conversation_id, pinned, entry_index) ORDER BY pinned, entry_index").all();
  const before = JSON.stringify(rows());
  expect(await split()).toBe(true);
  expect(JSON.stringify(rows()) === before).toBe(false);
  expect(store.downgradeDisplayToV15()).toBeGreaterThan(1);
  expect(JSON.stringify(rows()) === before).toBe(true);
  expect(store.db.query("SELECT MAX(version) AS v FROM schema_migrations").get()).toEqual({ v: 15 });
  store.close();
  store = new SqliteConversationStore({ path: join(root, "store.sqlite3") });
  expect(store.unsplitConversations()).toEqual([conv.id]);
  expect(await split()).toBe(true);
  check(conv, "again");
}, 15_000);

test("splitting stopped at any point goes on from there, and what it left is never read", async () => {
  const conv = storedWhole("stopped");
  for (let stops = 0; ; stops++) {
    const insert = store.storeSplitEntry.bind(store);
    const ended = await new Promise<boolean | "stopped">(resolve => {
      const stop = splitStoredDisplay(store, resolve);
      store.storeSplitEntry = (id, index, copy) => {
        // The last reply needs another write after this one, even without
        // the artificial half-write interruption below.
        if (stops === 0) expect(copy.payload).toBeUndefined();
        const half = Math.ceil(copy.parts.length / 2);
        insert(id, index, { ...copy, parts: copy.parts.slice(0, half), payload: undefined });
        const end = () => { stop(); resolve("stopped"); return false; };
        if (stops === 0) return end();
        const stored = insert(id, index, { ...copy, firstPart: copy.firstPart + half, parts: copy.parts.slice(half) });
        return stops === 1 ? end() : stored;
      };
    });
    store.close();
    store = new SqliteConversationStore({ path: join(root, "store.sqlite3") });
    check(conv, `stop ${stops}`);
    expect(ended).toBe(stops < 2 ? "stopped" : true);
    if (stops === 2) break;
    expect(store.unsplitConversations()).toEqual([conv.id]);
  }
  expect(store.unsplitConversations()).toEqual([]);
  expect(store.unsplitEntries(conv.id)).toEqual([]);
  check(conv, "done");
}, 15_000);

test("the daemon's writer splits them, among the saves of a turn that goes on", async () => {
  const other = storedWhole("other");
  const conv = createConversation("running", "anthropic", "claude-opus-5-5");
  store.save(conv);
  store.close();
  const writer = new ConversationWriter({ path: join(root, "store.sqlite3") });
  await writer.ready();
  const saves = new WriterConversationStore(writer, { saved() {}, failed(_, error) { throw error; } });
  store = saves;
  try {
    const r = random(7);
    let splits = 0;
    const ended = await new Promise<boolean>(resolve => {
      splitStoredDisplay(store, resolve, (method, args) => {
        // Both chats go on, the one being split too.
        for (const target of [conv, other]) {
          const count = target.messages.length;
          target.messages.push(...toolRound(r, true));
          store.appendMessages(target, count);
        }
        if (method === "storeSplitEntry") splits++;
        return saves.later(method, args);
      });
    });
    await Promise.all([saves.saved(conv.id), saves.saved(other.id)]);
    expect([ended, splits > 1, store.unsplitConversations(), store.unsplitEntries(other.id)]).toEqual([true, true, [], []]);
    check(other, "split");
    check(conv, "beside");
  } finally { await writer.stop(); }
}, 15_000);

for (const stored of ["nothing", "its first part"]) test(`a turn that goes on while it is split keeps what it added (${stored} stored)`, () => {
  const conv = storedWhole("raced");
  const index = store.unsplitEntries(conv.id)[0]!;
  const copy = store.splitStoredEntry(conv.id, index)!;
  expect(copy.parts.length).toBeGreaterThan(2);
  if (stored !== "nothing") expect(store.storeSplitEntry(conv.id, index, { payloadHash: copy.payloadHash, firstPart: 0, parts: copy.parts.slice(0, 1) })).toBe(true);
  const count = conv.messages.length;
  conv.messages.push(...toolRound(random(5), true));
  store.appendMessages(conv, count);
  const before = parts();
  expect(store.storeSplitEntry(conv.id, index, { payloadHash: copy.payloadHash, firstPart: 1, parts: copy.parts.slice(1), payload: copy.payload })).toBe(false);
  expect(store.storeSplitEntry(conv.id, index, { ...copy, firstPart: 0 })).toBe(false);
  expect(parts()).toBe(before);
  expect(store.splitStoredEntry(conv.id, index)).toBeNull();
  check(conv, "raced");
});

test("a round of a long turn rewrites its last part, not the turn", () => {
  const conv = createConversation("long", "anthropic", "claude-opus-5-5");
  conv.messages.push({ role: "user", content: "go", metadata: null });
  for (let i = 0; i < 400; i++) conv.messages.push(
    { role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "Bash", input: { command: `step ${i} `.repeat(200) } }], metadata: null },
    { role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: "ok" }], metadata: null },
  );
  store.save(conv);
  const hashes = () => store.db.query<{ hash: string }, []>("SELECT full_hash AS hash FROM display_parts ORDER BY part").all().map(row => row.hash);
  const before = hashes();
  expect(before.length).toBeGreaterThan(10);
  const count = conv.messages.length;
  conv.messages.push({ role: "assistant", content: [{ type: "tool_use", id: "next", name: "Bash", input: { command: "ls" } }], metadata: null });
  store.db.run("CREATE TEMP TABLE touched(part INTEGER)");
  store.db.run("CREATE TEMP TRIGGER touch AFTER INSERT ON display_parts BEGIN INSERT INTO touched VALUES (new.part); END");
  store.appendMessages(conv, count);
  expect(hashes().slice(0, before.length - 1)).toEqual(before.slice(0, -1));
  expect(store.db.query<{ part: number }, []>("SELECT part FROM touched").all().every(row => row.part >= before.length - 1)).toBe(true);
  const written = store.db.query<{ n: number }, []>("SELECT octet_length(full_json) AS n FROM display_parts ORDER BY part DESC LIMIT 1").get()!.n;
  expect(written).toBeLessThan(2 * PART_BYTES);
});

/** A turn of `rounds` rounds after one prompt, as entry 1. */
function longTurn(id: string, rounds: number): Conversation {
  const conv = createConversation(id, "anthropic", "claude-opus-5-5"), r = random(5);
  conv.messages.push({ role: "user", content: "go", metadata: null });
  for (let i = 0; i < rounds; i++) conv.messages.push(...toolRound(r, true));
  store.save(conv);
  return conv;
}
const blocksOf = (entry: DisplayEntry) => (entry as { blocks: unknown[] }).blocks;

function saveSplitReply(conv: Conversation, rounds: number, size: number, character = "x") {
  conv.messages = [{ role: "user", content: "go", metadata: null }];
  // A long reply followed by calls and a short finish keeps the calls visible.
  for (let i = 0; i < rounds; i++) {
    const id = `call-${i}`;
    conv.messages.push(
      { role: "assistant", metadata: null, content: [
        ...(i === 0 ? [{ type: "text" as const, text: "progress ".repeat(40) }] : []),
        { type: "tool_use", name: "Bash", id, input: { command: character.repeat(size) } },
      ] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "done" }], metadata: null },
    );
  }
  conv.messages.push({ role: "assistant", content: "ok", metadata: null });
  store.save(conv);
}

test("a legacy page disambiguates repeated result IDs without loading tool bodies", () => {
  const conv = createConversation("legacy-page", "openai", "gpt-5.6-sol");
  for (let i = 0; i < 5; i++) conv.messages.push(
    { role: "user", content: String(i), metadata: null },
    { role: "assistant", content: [{ type: "tool_use", name: "read", id: "call_0", input: {} }], metadata: null },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_0", content: String(i) }], metadata: null },
  );
  store.save(conv);
  const entries = expected(conv);
  // Before result positions, a stored block only named its call.
  for (const [index, entry] of entries.entries()) if (entry.type === "ai" && index < 9) {
    const json = JSON.stringify(entry, (key, value) => key === "outputRef" ? undefined : value);
    (store as unknown as { writeDisplayRow(...args: unknown[]): void }).writeDisplayRow(conv.id, 0, index, null, entry.type, json);
  }
  store.db.run("UPDATE message_blobs SET payload_json='bad'");
  const page = (before?: number) => store.loadDisplayPage(conv.id, 2, before, { byteBudget: 4096 })!;
  const recent = page();
  expect(recent.entries).toEqual(entries.slice(6));
  expect(page(recent.startIndex).entries).toEqual(entries.slice(2, 6));
  // A missing result in the index must not shift the other bodies.
  store.db.run("DELETE FROM tool_outputs WHERE message_sequence=5");
  expect(JSON.stringify(page(recent.startIndex).entries)).not.toContain("outputRef");
});

test("an appended reply or tool result needs no prompt or replay prefix counts", () => {
  const conv = createConversation("counts", "anthropic", "claude-opus-5-5");
  conv.messages.push({ role: "user", content: "first", metadata: null });
  store.save(conv);
  const queries = spyOn(store.db, "query");
  const counts = () => queries.mock.calls.filter(([sql]) => /COUNT\(\*\).*FROM messages/is.test(sql));
  try {
    conv.messages.push(
      { role: "assistant", content: [{ type: "tool_use", id: "tool", name: "Bash", input: { command: "true" } }], metadata: null },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "tool", content: "done" }], metadata: null },
    );
    store.appendMessages(conv, 1);
    expect(counts()).toHaveLength(0);
    conv.messages.push({ role: "assistant", content: "result", metadata: null }, { role: "user", content: "next", metadata: null });
    store.appendMessages(conv, 3);
    expect(counts()).toHaveLength(1);
    expect(counts()[0]![0]).toContain("is_real_user");
    expect(counts()[0]![0]).not.toContain("is_replay_history");
  } finally { queries.mockRestore(); }
  expect(store.loadDisplayPage(conv.id, 5)!.entries).toEqual(expected(conv));
});

test("a prompt appended after compaction still uses the absolute replay position", () => {
  const conv = createConversation("compacted", "openai", "gpt-5.6-sol");
  conv.messages.push({ role: "user", content: "first", metadata: null }, { role: "assistant", content: "answer", metadata: null });
  const { historyCount, hash } = currentReplayHistoryPrefix(conv.messages);
  conv.activeContext = {
    version: 1, kind: "openai_native", provider: "openai", model: conv.model,
    messages: [{ role: "assistant", content: [], providerData: { openai: { compactionItems: [{ encryptedContent: "opaque" }] } } }],
    transcriptHistoryCount: historyCount, transcriptPrefixHash: hash,
    compactionHistoryCount: historyCount, compactionPrefixHash: hash,
    windowId: "compacted:1", windowNumber: 1, compactedAt: 123, compactionCount: 1,
  };
  store.save(conv);
  conv.messages.push({ role: "user", content: "next", metadata: null });
  store.appendMessages(conv, 2);
  const prompts = store.loadDisplayPage(conv.id, 5)!.entries.filter(entry => entry.type === "user");
  expect(prompts.map(prompt => prompt.contextCheckpoint?.editable)).toEqual([false, true]);
});

test("a folded split reply fetches each revealed display part only once per page", () => {
  const conv = createConversation("reveal", "anthropic", "claude-opus-5-5");
  saveSplitReply(conv, 40, 900);
  const count = parts();
  expect(count).toBeGreaterThan(1);
  const options = { byteBudget: 128 * 1024, elideFoldedWork: true, viewport: { ...viewport, folded: true } };
  const memory = pageDisplayHistory(expected(conv), 5, undefined, options);
  const queries = spyOn(store.db, "query");
  try {
    const page = store.loadDisplayPage(conv.id, 5, undefined, options)!;
    expect(page.entries).toEqual(memory.entries);
    expect(queries.mock.calls.filter(([sql]) => /full_json.*FROM display_parts/is.test(sql)).length).toBe(count);
  } finally {
    queries.mockRestore();
  }
});

test.skipIf(process.platform !== "linux")("the workers hint folded and whole turns, skip partial tails and read the current WAL snapshot", () => {
  const conv = createConversation("prefetch", "anthropic", "claude-opus-5-5");
  saveSplitReply(conv, 40, 900);
  store.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  const reader = new SqliteConversationStore({ path: store.path, readonly: true, readAhead: true });
  const hint = spyOn(RowPages.prototype, "askDisplayParts");
  try {
    // The raw database file still has the shorter turn.
    saveSplitReply(conv, 64, 1800);
    const options = { byteBudget: 128 * 1024, elideFoldedWork: true, viewport: { ...viewport, folded: true } };
    const page = reader.loadDisplayPage(conv.id, 5, undefined, options)!;
    expect(page.entries).toEqual(pageDisplayHistory(expected(conv), 5, undefined, options).entries);
    expect(hint.mock.calls.map(([, ids, folded]) => [ids.length, folded])).toEqual([[parts(), true]]);
    hint.mockClear();
    reader.loadDisplayPage(conv.id, 5, undefined, { byteBudget: 256, viewport: { ...viewport, folded: false } });
    expect(hint).not.toHaveBeenCalled();
    expect([...reader.readWholeDisplay(conv.id)].slice(1)).toEqual(expected(conv));
    expect(hint.mock.calls.map(([, ids, folded]) => [ids.length, folded])).toEqual([[parts(), false]]);
  } finally {
    hint.mockRestore();
    reader.close();
  }
});

test.skipIf(process.platform !== "linux")("cold multi-entry block reads hint selected rows without changing order or verification", () => {
  const conv = createConversation("block-page", "anthropic", "claude-opus-5-5");
  for (let i = 0; i < 40; i++) conv.messages.push({
    role: i % 2 ? "assistant" : "user", content: String(i), metadata: null,
  });
  store.save(conv);
  store.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  const reader = new SqliteConversationStore({ path: store.path, readonly: true, readAhead: true });
  const ranges = Array.from({ length: 20 }, (_, i) => ({ entry: 39 - 2 * i, start: 0, end: 1 }));
  const request = { ranges, folded: true, maxBytes: 256 * 1024 };
  const expected = store.readDisplayBlocks(conv.id, request)!.ranges;
  let now = 0, step = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => now += step);
  const hint = spyOn(RowPages.prototype, "ask");
  try {
    expect(reader.readDisplayBlocks(conv.id, request)!.ranges).toBe(expected);
    step = 1;
    reader.readDisplayBlocks(conv.id, { ...request, maxBytes: 1 });
    reader.readDisplayBlocks(conv.id, { ...request, ranges: [...ranges].reverse() });
    reader.readDisplayBlocks(conv.id, { ...request, ranges: Array(20).fill(ranges[0]) });
    reader.readDisplayBlocks(conv.id, { ...request, ranges: [...ranges, { entry: 4_000, start: 0, end: 1 }] });
    expect(hint).not.toHaveBeenCalled();
    expect(reader.readDisplayBlocks(conv.id, request)!.ranges).toBe(expected);
    expect(hint.mock.calls).toHaveLength(1);
    expect(hint.mock.calls[0]![3]?.map(key => key[2])).toEqual(ranges.map(r => r.entry).reverse());
    hint.mockImplementation(() => { throw new Error("hint unavailable"); });
    expect(reader.readDisplayBlocks(conv.id, request)!.ranges).toBe(expected);
    store.db.run("UPDATE display_integrity SET payload_hash='broken' WHERE entry_index=1");
    expect(() => reader.readDisplayBlocks(conv.id, request)).toThrow("projection checksum");
  } finally { hint.mockRestore(); clock.mockRestore(); reader.close(); }
});

test.skipIf(process.platform !== "linux")("block reads hint batches only as a long range consumes parts", () => {
  const conv = createConversation("block-hints", "anthropic", "claude-opus-5-5");
  saveSplitReply(conv, 160, 8192);
  store.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  const reader = new SqliteConversationStore({ path: store.path, readonly: true, readAhead: true });
  const hint = spyOn(RowPages.prototype, "askDisplayParts");
  try {
    const read = (end: number, folded: boolean, maxBytes: number) => {
      const request = { ranges: [{ entry: 1, start: 0, end }], folded, maxBytes };
      const answer = reader.readDisplayBlocks(conv.id, request)!;
      expect(answer.ranges).toEqual(store.readDisplayBlocks(conv.id, request)!.ranges);
      return answer.truncated;
    };
    expect(read(1, true, 256 * 1024)).toBeFalse();
    expect(read(1_000, false, 32 * 1024)).toBeTrue();
    expect(hint).not.toHaveBeenCalled();
    expect(read(1_000, true, 256 * 1024)).toBeFalse();
    expect(hint.mock.calls.length).toBeGreaterThan(1);
    expect(hint.mock.calls.every(([, ids, folded]) => folded && ids.length <= 32)).toBeTrue();
    const ids = hint.mock.calls.flatMap(([, ids]) => ids);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeLessThan(parts());
  } finally {
    hint.mockRestore();
    reader.close();
  }
});

test("multibyte blocks fit the wire budget and resume at the next absolute block", () => {
  const conv = createConversation("utf8", "anthropic", "claude-opus-5-5");
  saveSplitReply(conv, 56, 2048, "界");
  const entries = expected(conv);
  const blocks = blocksOf(entries[1]!);
  for (const maxBytes of [PART_BYTES, 256 * 1024]) {
    const received: unknown[] = [];
    while (received.length < blocks.length) {
      const ranges = [{ entry: 1, start: received.length, end: blocks.length }];
      const answer = store.readDisplayBlocks(conv.id, { ranges, folded: false, maxBytes })!;
      expect(Buffer.byteLength(answer.ranges)).toBeLessThanOrEqual(maxBytes + 128 * 1024);
      const { start, blocks: batch } = JSON.parse(answer.ranges);
      expect(start).toBe(received.length);
      expect(batch.length).toBeGreaterThan(0);
      received.push(...batch);
      expect(answer.truncated).toBe(received.length < blocks.length);
    }
    expect(received).toEqual(blocks);
  }
  for (const elideFoldedWork of [false, true]) {
    const options = { beforeBlockIndex: 73, byteBudget: 64 * 1024, elideFoldedWork };
    const page = store.loadDisplayPage(conv.id, 5, 1, options)!;
    expect(Buffer.byteLength(JSON.stringify(page.entries))).toBeLessThan(66 * 1024);
    expect(page.entries).toEqual(pageDisplayHistory(entries, 5, 1, options).entries);
  }
});

test("expanded backfill does not serialize the unread prefix of an oversized turn", () => {
  const conv = createConversation("expanded-window", "anthropic", "claude-opus-5-5");
  saveSplitReply(conv, 80, 4096, "界");
  const entries = expected(conv);
  const options = { beforeBlockIndex: 123, byteBudget: 64 * 1024 };
  const expectedPage = pageDisplayHistory(entries, 5, 1, options);
  const stringify = spyOn(JSON, "stringify");
  try {
    const page = store.loadDisplayPage(conv.id, 5, 1, options)!;
    expect(page.startBlockIndex).toBeGreaterThan(0);
    expect(page.entries).toEqual(expectedPage.entries);
    expect(stringify.mock.calls.some(([entry]) => entry?.type === "ai" && !entry.blocks[0])).toBe(false);
  } finally { stringify.mockRestore(); }
});

test("a folded backfill restores only the split reply rounds near its cursor", () => {
  const conv = createConversation("reveal-window", "anthropic", "claude-opus-5-5");
  saveSplitReply(conv, 96, 8 * 1024);
  const all = expected(conv);
  expect(parts()).toBeGreaterThan(10);
  const queries = spyOn(store.db, "query");
  try {
    // The opening page, one near the middle, and a page smaller than a single call.
    for (const [beforeBlockIndex, byteBudget] of [[0, PART_BYTES], [97, PART_BYTES], [7, 256]] as const) {
      const before = beforeBlockIndex ? 1 : undefined;
      const options = { beforeBlockIndex, byteBudget, elideFoldedWork: true };
      const memory = pageDisplayHistory(all, 5, before, options);
      queries.mockClear();
      const page = store.loadDisplayPage(conv.id, 5, before, options)!;
      expect(page.entries).toEqual(memory.entries);
      expect(page.startBlockIndex).toBe(memory.startBlockIndex);
      expect(page.startBlockIndex).toBeGreaterThan(0);
      // A part holding the cursor, then at most one full part and the overflow round.
      expect(queries.mock.calls.filter(([sql]) => /full_json.*FROM display_parts/is.test(sql)).length).toBeLessThanOrEqual(3);
    }
  } finally {
    queries.mockRestore();
  }
});

test.skipIf(process.platform !== "linux")("revealing a split reply reads ahead toward the requested prompt, never past its cursor", () => {
  const conv = createConversation("reveal-prompt", "anthropic", "claude-opus-5-5");
  saveSplitReply(conv, 160, 8192);
  store.db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  const reader = new SqliteConversationStore({ path: store.path, readonly: true, readAhead: true });
  const hint = spyOn(RowPages.prototype, "askDisplayParts");
  try {
    const beforeBlockIndex = 200;
    const options = { beforeBlockIndex, byteBudget: 256, elideFoldedWork: true };
    reader.loadDisplayPage(conv.id, 5, 1, options);
    expect(hint.mock.calls.every(([, , folded]) => folded)).toBeTrue();
    hint.mockClear();
    const through = { ...options, throughUserIndex: 0 };
    const page = reader.loadDisplayPage(conv.id, 5, 1, through)!;
    expect(page.entries).toEqual(pageDisplayHistory(expected(conv), 5, 1, through).entries);
    const full = hint.mock.calls.flatMap(([, ids, folded]) => folded ? [] : ids);
    expect(full.length).toBeGreaterThan(1);
    const later = store.db.query<{ rowid: number }, [number]>("SELECT rowid FROM display_parts WHERE first_block>=?").all(beforeBlockIndex);
    expect(later.length).toBeGreaterThan(1);
    expect(later.some(row => full.includes(row.rowid))).toBeFalse();
  } finally {
    hint.mockRestore();
    reader.close();
  }
});

test("a stale full part cannot cover the next folded part even with a valid checksum", () => {
  const conv = createConversation("reveal", "anthropic", "claude-opus-5-5");
  saveSplitReply(conv, 52, 620);
  const prior = store.db.query<{ full_json: string; full_hash: string }, []>(
    "SELECT full_json, full_hash FROM display_parts WHERE part=0",
  ).get()!;
  saveSplitReply(conv, 40, 900);
  const open = () => store.loadDisplayPage(conv.id, 5, undefined, {
    byteBudget: 256 * 1024, elideFoldedWork: true, viewport: { ...viewport, folded: true },
  });
  // The old first part fits inside the entry but extends into the second part.
  const boundary = store.db.query<{ first_block: number }, []>("SELECT first_block FROM display_parts WHERE part=1").get()!;
  const oldLength = JSON.parse(prior.full_json).length;
  expect(oldLength).toBeGreaterThan(boundary.first_block);
  expect(oldLength).toBeLessThan(blocksOf(open()!.entries.at(-1)!).length);
  store.db.query("UPDATE display_parts SET full_json=?, full_hash=? WHERE part=0").run(prior.full_json, prior.full_hash);
  expect(open).toThrow(ConversationIntegrityError);
});

test("a page, block, or revision read does not copy the subagent's inherited instructions", () => {
  const conv = longTurn("read-header", 5);
  const read = () => ({
    page: store.loadDisplayPage(conv.id, 5),
    blocks: store.readDisplayBlocks(conv.id, { ranges: [{ entry: 1, start: 0, end: 1 }], folded: false, maxBytes: 1024 }),
    revision: store.runtimeCacheToken(conv.id),
    present: store.has(conv.id),
    deleted: store.hasDeleted(conv.id),
  });
  const before = read();
  // Fail if a SELECT asks SQLite for the policy column.
  store.db.run(`CREATE TEMP VIEW conversations AS SELECT id, provider, model, effort, fast_mode, ultrafast_mode,
    updated_at, last_context_tokens, display_entry_count, stored_message_count, storage_generation, content_bytes,
    deleted_at, json_extract('not JSON', '$') AS subagent_policy_json FROM main.conversations`);
  expect(read()).toEqual(before);
});

test("opening the first block does not walk the headers of all later parts", () => {
  const conv = longTurn("early-block", 30);
  expect(parts()).toBeGreaterThan(2);
  // A read of any later header fails. The numbered index suffices to find block zero.
  store.db.run(`CREATE TEMP VIEW display_parts AS SELECT conversation_id, pinned, entry_index, part,
    CASE WHEN part=0 THEN first_block ELSE json_extract('not JSON', '$') END AS first_block,
    fold_hash, full_hash, fold_json, full_json FROM main.display_parts`);
  const answer = store.readDisplayBlocks(conv.id, { ranges: [{ entry: 1, start: 0, end: 1 }], folded: false, maxBytes: 32_768 })!;
  expect(JSON.parse(answer.ranges).blocks).toEqual(blocksOf(expected(conv)[1]!).slice(0, 1));
  const options = { byteBudget, beforeBlockIndex: 1 };
  const page = store.loadDisplayPage(conv.id, 5, 1, options)!;
  expect(page.entries).toEqual(pageDisplayHistory(expected(conv), 5, 1, options).entries);
});

test("blocks by reference come a stored part at a time, none read twice", () => {
  const conv = longTurn("blocks", 100), all = blocksOf(expected(conv)[1]!);
  expect(parts()).toBeGreaterThan(8);
  const verified = spyOn(store as unknown as { verifiedPart(...args: unknown[]): unknown }, "verifiedPart");
  const read = (ranges: Array<{ entry: number; start: number; end: number }>, maxBytes: number) => {
    const answer = store.readDisplayBlocks(conv.id, { ranges, folded: false, maxBytes })!;
    return { ...answer, ranges: JSON.parse(`[${answer.ranges}]`) as Array<{ start: number; blocks: unknown[] }>, bytes: answer.ranges.length };
  };
  const got: unknown[] = [];
  let answers = 0;
  for (let more = true; more; answers++) {
    const answer = read([{ entry: 1, start: got.length, end: 1_000_000 }], 150_000);
    got.push(...answer.ranges[0]!.blocks);
    expect(answer.bytes).toBeLessThan(2 * 150_000);
    more = answer.truncated;
  }
  expect(got).toEqual(all);
  expect(answers).toBeGreaterThan(3);
  expect(verified).toHaveBeenCalledTimes(parts());

  // A block each, newest first, as the newest screen is asked for.
  verified.mockClear();
  const newest = Array.from({ length: 20 }, (_, i) => ({ entry: 1, start: all.length - 1 - i, end: all.length - i }));
  expect(read(newest, 1_000_000).ranges.map(range => range.blocks[0])).toEqual(all.slice(-20).reverse());
  expect(verified.mock.calls.length).toBeLessThan(6);

  // Jump between unrelated rounds, including positions inside each part.
  const r = random(7);
  const sparse = Array.from({ length: 40 }, () => {
    const start = r.below(all.length);
    return { entry: 1, start, end: start + 1 };
  });
  expect(read(sparse, 1_000_000).ranges.map(range => range.blocks[0])).toEqual(sparse.map(range => all[range.start]));

  // One block at least; nothing past the end, of a prompt or of an entry that is not there.
  expect(read([{ entry: 1, start: 3, end: 5 }], 1).ranges).toEqual([{ entry: 1, start: 3, blocks: all.slice(3, 5) }] as never);
  expect(read([{ entry: 1, start: all.length, end: all.length + 1 }, { entry: 0, start: 0, end: 1 }, { entry: 7, start: 0, end: 1 }], 1)).toMatchObject({ ranges: [], truncated: false });
  expect(store.readDisplayBlocks("none", { ranges: [], folded: false, maxBytes: 1 })).toBeNull();
});

test("blocks of a damaged or missing part are not given", () => {
  const conv = longTurn("damaged-blocks", 100);
  const read = () => store.readDisplayBlocks(conv.id, { ranges: [{ entry: 1, start: 0, end: 1_000 }], folded: false, maxBytes: 10_000_000 });
  store.db.query("UPDATE display_parts SET full_json=replace(full_json, 'call', 'cal1') WHERE part=1").run();
  expect(read).toThrow("part checksum");
  store.db.query("DELETE FROM display_parts WHERE part=1").run();
  expect(read).toThrow("parts are missing");
  store.db.query("DELETE FROM display_parts WHERE part=0").run();
  expect(read).toThrow("parts are missing");
});

test("a damaged or missing part is reported, never shown as shorter history", () => {
  const conv = createConversation("damaged", "anthropic", "claude-opus-5-5");
  conv.messages.push({ role: "user", content: "go", metadata: null });
  const r = random(4);
  for (let i = 0; i < 100; i++) conv.messages.push(...toolRound(r, true));
  store.save(conv);
  const open = (options: HistoryWindowOptions) => () => { store.loadDisplayPage(conv.id, 5, undefined, options); };
  store.db.query("UPDATE display_parts SET fold_json=replace(fold_json, 'call', 'cal1') WHERE part=1").run();
  expect(open({ byteBudget, elideFoldedWork: true })).toThrow("part checksum");
  expect(open({})).not.toThrow();
  store.db.query("DELETE FROM display_parts WHERE part=2").run();
  expect(open({})).toThrow("not contiguous");
  store.db.query("DELETE FROM display_parts WHERE part<=3").run();
  expect(open({})).toThrow("parts are missing");
  store.db.query("DELETE FROM display_parts").run();
  expect(open({})).toThrow("parts are missing");
});
