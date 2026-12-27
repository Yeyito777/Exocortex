import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { integritySha } from "./checkpoint-tail-integrity";
import { createConversation } from "./messages";
import type { DisplayEntry } from "./display";
import { pageDisplayHistory } from "./history-pagination";
import type { SqliteConversationStore } from "./sqlite-conversation-store";
import { openEmptyTestStore } from "./sqlite-store-test-helper";

let root: string;
let store: SqliteConversationStore;
afterEach(() => {
  store?.close();
  if (process.platform === "win32") Bun.gc(true);
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
});

function fixture() {
  root = mkdtempSync(join(tmpdir(), "exocortex-page-seek-"));
  store = openEmptyTestStore({ path: join(root, "store.sqlite3") });
  const conv = createConversation("page-seek", "openai", "gpt-5.6-sol");
  conv.messages.push({ role: "system_instructions", content: "Pinned instructions", metadata: null });
  for (let i = 0; i < 30; i++) {
    conv.messages.push(
      { role: "user", content: `Question ${i}`, metadata: null },
      { role: "assistant", content: `Answer ${i}: ` + "large historical payload ".repeat(1000), metadata: null },
    );
  }
  store.save(conv);
  return conv;
}

test("display metadata reads only counters, excluding pinned instructions", () => {
  const conv = fixture();
  conv.lastContextTokens = 123;
  store.save(conv);
  const queries = spyOn(store.db, "query");
  try {
    expect(store.displayMetadata(conv.id)).toEqual({ messageCount: 60, storedMessageCount: 61, contextTokens: 123 });
    expect(queries).toHaveBeenCalledTimes(1);
    expect(queries.mock.calls[0]![0]).not.toMatch(/\*|display_entries|messages|active_context/i);
  } finally {
    queries.mockRestore();
  }
});

test("chat seeks past automated prompts but stops reading at its visible turn limit", () => {
  const conv = fixture();
  conv.messages.push({ role: "user", content: "visible question", metadata: null });
  for (let i = 0; i < 120; i++) {
    conv.messages.push(
      { role: "user", content: "[notification] Subagent completed",
        metadata: { startedAt: 1, endedAt: 2, model: "m", tokens: 0, automation: { kind: "subagent_completion" } } },
      { role: "assistant", content: "internal",
        metadata: { startedAt: 1, endedAt: 2, model: "m", tokens: 1, ownerReply: false } },
    );
  }
  store.save(conv);
  // Anything before the visible question would fail verification if visited.
  store.db.query("UPDATE display_entries SET payload_json='bad' WHERE conversation_id=? AND pinned=0 AND entry_index<60").run(conv.id);
  const viewport = { rows: 20, cols: 80, folded: true, chat: true };
  const open = (chat: boolean) => store.loadDisplayPage(conv.id, 1, undefined, { viewport: { ...viewport, chat }, byteBudget: 128 * 1024 })!;
  const page = open(true);
  expect(page).toMatchObject({ startIndex: 60, startUserIndex: 30, endIndex: 301, hasOlder: true });
  expect(page.entries[0]).toMatchObject({ type: "user", text: "visible question" });
  expect(open(false)).toMatchObject({ startIndex: 299, startUserIndex: 150 });
});

test("one page reaches back to a named prompt past its turns, rows and automated prompts", () => {
  const conv = fixture();
  for (let i = 0; i < 120; i++) {
    conv.messages.push(
      { role: "user", content: i % 3 ? "[notification] Subagent completed" : `question ${i}`, metadata: i % 3
        ? { startedAt: 1, endedAt: 2, model: "m", tokens: 0, automation: { kind: "subagent_completion" } } : null },
      { role: "assistant", content: `answer ${i}`, metadata: null },
    );
  }
  store.save(conv);
  const viewport = { rows: 20, cols: 80, folded: true };
  for (const options of [{}, { viewport }, { viewport: { ...viewport, chat: true }, elideFoldedWork: true, chatRanges: true }]) {
    const page = store.loadDisplayPage(conv.id, 1, 250, { byteBudget: 128 * 1024, throughUserIndex: 7, ...options })!;
    expect(page).toMatchObject({ startUserIndex: 7, startIndex: 14, startBlockIndex: 0, endIndex: 250, hasOlder: true });
    expect(page.entries).toHaveLength(236);
    // A prompt that is not older than the cursor asks for an ordinary page.
    expect(store.loadDisplayPage(conv.id, 1, 250, { byteBudget: 128 * 1024, throughUserIndex: 125, ...options })!.startUserIndex).toBeGreaterThan(60);
  }
});

test("large display entries verify legacy checksums across UTF-16 boundaries on every open", () => {
  const conv = fixture();
  const chunkSize = 16 * 1024;
  const prefix = '{"type":"ai","blocks":[{"type":"text","text":"';
  const text = "a".repeat(chunkSize - prefix.length - 1) + '🌎 "quoted" \\ newline\n' + "字".repeat(chunkSize * 2);
  const entry: DisplayEntry = { type: "ai", blocks: [{ type: "text", text }], metadata: null };
  const payload = JSON.stringify(entry);
  expect(payload.indexOf("🌎")).toBe(chunkSize - 1);
  const index = store.loadDisplayPage(conv.id, 1)!.endIndex - 1;
  const update = store.db.query("UPDATE display_entries SET payload_json=? WHERE conversation_id=? AND pinned=0 AND entry_index=?");
  update.run(payload, conv.id, index);
  store.db.query("UPDATE display_integrity SET payload_hash=? WHERE conversation_id=? AND pinned=0 AND entry_index=?")
    .run(integritySha(JSON.stringify([0, index, null, "ai", payload])), conv.id, index);
  const open = () => store.loadDisplayPage(conv.id, 1, undefined, { byteBudget: 128 * 1024, elideFoldedWork: true });
  expect(open()!.entries.at(-1)).toEqual(entry);
  update.run(payload.replace(/字(?=")/, "文"), conv.id, index);
  expect(open).toThrow("projection checksum");
});

test("opening and backfilling seek the covering user index, not the payload-bearing history", () => {
  const conv = fixture();
  const queries = spyOn(store.db, "query");
  let sql: string[];
  try {
    const newest = store.loadDisplayPage(conv.id, 5)!;
    expect(newest.startUserIndex).toBe(25);
    const older = store.loadDisplayPage(conv.id, 10, newest.startIndex)!;
    expect(older.startUserIndex).toBe(15);
    expect(older.endIndex).toBe(newest.startIndex);
    sql = queries.mock.calls.map(call => call[0]);
  } finally {
    queries.mockRestore();
  }
  expect(sql!.some(query => /COUNT\(\*\).*FROM display_entries/is.test(query))).toBe(false);
  const boundaryQueries = sql!.filter(query => /SELECT user_index FROM display_entries/.test(query));
  expect(boundaryQueries).toHaveLength(2);
  for (const query of boundaryQueries) {
    const plan = store.db.query<{ detail: string }, [string, number]>("EXPLAIN QUERY PLAN " + query)
      .all(conv.id, 50).map(row => row.detail).join("\n");
    expect(plan).toContain("COVERING INDEX display_user_page_idx");
    expect(plan).not.toContain("USE TEMP B-TREE");
  }
});

test("indexed user ordinals preserve page boundaries at every cursor after append and truncation", () => {
  const conv = fixture();
  const check = () => {
    const rows = store.db.query<{ entry_index: number; type: string }, [string]>(`
      SELECT entry_index, type FROM display_entries
      WHERE conversation_id=? AND pinned=0 ORDER BY entry_index
    `).all(conv.id);
    for (const cursor of [undefined, -1, ...Array.from({ length: rows.length + 2 }, (_, i) => i)]) {
      const end = Math.max(0, Math.min(cursor ?? rows.length, rows.length));
      const users = rows.filter(row => row.type === "user" && row.entry_index < end);
      for (const turns of [1, 5, 10, 100]) {
        const startUser = Math.max(0, users.length - turns);
        const start = users.length ? users[startUser]!.entry_index : 0;
        const page = store.loadDisplayPage(conv.id, turns, cursor)!;
        expect([page.startIndex, page.startUserIndex, page.endIndex, page.totalEntries, page.hasOlder])
          .toEqual([start, startUser, end, rows.length, start > 0]);
        expect(page.entries).toHaveLength(end - start);
        expect(page.pinnedEntries).toEqual([{ type: "system_instructions", text: "Pinned instructions" }]);
      }
    }
  };
  check();
  conv.messages.push({ role: "user", content: "Appended turn still streaming", metadata: null });
  store.save(conv);
  check();
  conv.messages.splice(11);
  store.save(conv);
  check();
});

test("empty and assistant-only conversations have no user ordinal", () => {
  const conv = fixture();
  conv.messages = [];
  store.save(conv);
  expect(store.loadDisplayPage(conv.id, 5)).toMatchObject({
    entries: [], startIndex: 0, startUserIndex: 0, endIndex: 0, hasOlder: false,
  });
  conv.messages.push({ role: "assistant", content: "No user turn", metadata: null });
  store.save(conv);
  expect(store.loadDisplayPage(conv.id, 5)).toMatchObject({
    startIndex: 0, startUserIndex: 0, endIndex: 1, hasOlder: false,
  });
  expect(store.loadDisplayPage(conv.id, 5)!.entries).toHaveLength(1);
  expect(store.loadDisplayPage("missing", 5)).toBeNull();
});

test("budgeted pages cut one long agent turn between tool rounds and match in-memory paging", () => {
  root = mkdtempSync(join(tmpdir(), "exocortex-page-rounds-"));
  store = openEmptyTestStore({ path: join(root, "store.sqlite3") });
  const conv = createConversation("page-rounds", "anthropic", "claude-opus-5-5");
  conv.messages.push({ role: "user", content: "Short warm-up", metadata: null });
  conv.messages.push({ role: "assistant", content: "Ready.", metadata: null });
  conv.messages.push({ role: "user", content: "Run the long task", metadata: null });
  for (let round = 0; round < 200; round++) {
    conv.messages.push({
      role: "assistant",
      content: [
        { type: "thinking", thinking: `Round ${round} reasoning `.repeat(60), signature: "sig" },
        { type: "tool_use", id: `toolu_${round}`, name: "Bash", input: { command: `echo ${round}` } },
      ],
      metadata: null,
    });
    conv.messages.push({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: `toolu_${round}`, content: `output ${round}` }],
      metadata: null,
    });
  }
  conv.messages.push({ role: "assistant", content: "All done.", metadata: null });
  store.save(conv);

  const full = store.loadDisplayPage(conv.id, 100)!;
  expect(full.entries).toHaveLength(4);
  const byteBudget = 24 * 1024;
  const pages = [store.loadDisplayPage(conv.id, 5, undefined, { byteBudget })!];
  while (pages.at(-1)!.hasOlder) {
    const newest = pages.at(-1)!;
    pages.push(store.loadDisplayPage(conv.id, 5, newest.startIndex, { byteBudget, beforeBlockIndex: newest.startBlockIndex })!);
    expect(pages.length).toBeLessThan(200);
  }
  expect(pages[0]).toMatchObject({ startIndex: 3, startUserIndex: 2, hasOlder: true });
  expect(pages[0]!.startBlockIndex).toBeGreaterThan(0);

  let joined: DisplayEntry[] = [];
  for (const page of pages) {
    expect(JSON.stringify(page.entries).length).toBeLessThan(byteBudget + 4096);
    const memory = pageDisplayHistory(full.entries, 5, page.endIndex === full.totalEntries ? undefined : page.endIndex, {
      byteBudget,
      beforeBlockIndex: page.endBlockIndex,
    });
    expect([page.entries, page.startIndex, page.startBlockIndex, page.startUserIndex, page.hasOlder])
      .toEqual([memory.entries, memory.startIndex, memory.startBlockIndex, memory.startUserIndex, memory.hasOlder]);
    const older = [...page.entries];
    const head = older.at(-1);
    if (page.endBlockIndex > 0 && head?.type === "ai" && joined[0]?.type === "ai") {
      older.pop();
      joined[0] = { ...joined[0], blocks: [...head.blocks, ...joined[0].blocks] };
    }
    joined = [...older, ...joined];
  }
  expect(joined).toEqual(full.entries);
});

test("a viewport-sized stored opening fills two screens past a large recent screenshot", () => {
  root = mkdtempSync(join(tmpdir(), "exocortex-page-viewport-"));
  store = openEmptyTestStore({ path: join(root, "store.sqlite3") });
  const conv = createConversation("page-viewport", "anthropic", "claude-opus-5-5");
  for (let i = 0; i < 60; i++) {
    conv.messages.push(
      { role: "user", content: `Question ${i}`, metadata: null },
      { role: "assistant", content: `Answer ${i}`, metadata: null },
    );
  }
  const screenshot = Buffer.alloc(450_000, 7).toString("base64");
  conv.messages.push(
    { role: "user", content: [{ type: "text", text: "see this" }, { type: "image", source: { type: "base64", media_type: "image/png", data: screenshot } }], metadata: null },
    { role: "assistant", content: "I see it", metadata: null },
  );
  store.save(conv);

  // The screenshot alone overflows the budget; it used to end every window.
  const byTurns = store.loadDisplayPage(conv.id, 20, undefined, { byteBudget: 128 * 1024 })!;
  expect(byTurns.entries.filter(entry => entry.type === "user")).toHaveLength(20);

  const page = store.loadDisplayPage(conv.id, 100, undefined, { byteBudget: 128 * 1024, viewport: { rows: 30, cols: 100 } })!;
  expect(JSON.stringify(page.entries).length).toBeLessThan(16 * 1024);
  expect(page.entries.length).toBeGreaterThan(10);
  const shot = page.entries.at(-2)!;
  expect(shot.type === "user" ? shot.images?.map(image => [image.base64, image.sizeBytes]) : null).toEqual([["", 450_000]]);
  expect(page.hasOlder).toBe(true);
});

test("folded pages elide the stored projection, and its entries are read back by absolute index", () => {
  root = mkdtempSync(join(tmpdir(), "exocortex-page-elide-"));
  store = openEmptyTestStore({ path: join(root, "store.sqlite3") });
  const conv = createConversation("page-elide", "openai", "gpt-5.6-sol");
  conv.messages.push({ role: "system_instructions", content: "Pinned instructions", metadata: null });
  conv.messages.push({ role: "user", content: "Do the big job.", metadata: null });
  for (let round = 0; round < 200; round++) {
    conv.messages.push(
      { role: "assistant", content: [{ type: "tool_use", id: `call-${round}`, name: "bash", input: { command: `make step-${round} `.padEnd(1_500, "x") } }], metadata: null },
      { role: "user", content: [{ type: "tool_result", tool_use_id: `call-${round}`, content: "ok", is_error: false }], metadata: null },
    );
  }
  conv.messages.push({ role: "assistant", content: "Done.", metadata: null });
  store.save(conv);

  const full = store.loadDisplayPage(conv.id, 100, undefined, { byteBudget: 128 * 1024 })!;
  const folded = store.loadDisplayPage(conv.id, 100, undefined, { byteBudget: 128 * 1024, elideFoldedWork: true })!;
  expect(full.hasOlder).toBe(true);
  expect(folded).toMatchObject({ startIndex: 0, startBlockIndex: 0, hasOlder: false });
  const turn = folded.entries[1]!;
  if (turn.type !== "ai") throw new Error("not ai");
  expect(turn.blocks[0]).toMatchObject({ type: "tool_call", toolCallId: "call-0", summary: "", elided: { entry: 1, block: 0 } });

  const read = store.readDisplayBlocks(conv.id, { ranges: [{ entry: 1, start: 0, end: 1 }, { entry: 99, start: 0, end: 1 }], folded: false, maxBytes: 1_000_000 })!;
  expect(JSON.parse(`[${read.ranges}]`)).toMatchObject([{ entry: 1, start: 0, blocks: [{ type: "tool_call", toolCallId: "call-0", summary: expect.stringContaining("make step-0") }] }]);
  expect(read.storedMessageCount).toBe(full.storedMessageCount);
});
