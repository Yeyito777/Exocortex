import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as convStore from "./conversations";
import * as persistence from "./persistence";
import { askStoreOffThread, loadConversationOffThread, prefetchConversation } from "./conversation-loader";
import { SHORT_LOAD_MIN_ROWS, SHORT_LOAD_ROWS, recordLoadStarts } from "./load-start";
import { SqliteConversationStore } from "./sqlite-conversation-store";
import { SENT_MESSAGE_KIND } from "@exocortex/shared/messages";
import { archivedUserCount, findLatestNotice, inheritArchiveHashProof, isRecentPart, replayHistoryCount, storedMessageCount, systemInstructionMessages } from "./conversation-window";
import { buildConversationApiContext } from "./context-compaction";
import { CLIENT_HOST_NOTICE_KIND, GOAL_NOTICE_KIND, createConversation, createModelVisibleSystemNotice, createStoredUserContextCheckpoint, createStoredUserMessage, isRealUserMessage, summarizeConversation, type Conversation, type StoredMessage } from "./messages";
import { planClaudePrompt } from "./providers/anthropic/prompt";
import { pendingTurnNotices } from "./turn-notices";
import { cleanupLoaderFixtures, fixture, roots, stores } from "./conversation-loader-test-helpers";

afterEach(cleanupLoaderFixtures);

const MODEL = "claude-opus-5-6";
const notice = (kind: string, text: string) => createModelVisibleSystemNotice(text, MODEL, kind, 1);
const answer = (n: number): StoredMessage => ({
  role: "assistant", content: `answer ${n}`, metadata: { startedAt: n, endedAt: n, model: MODEL, tokens: 1 },
  providerData: { anthropic: { sessionId: "s", uuid: `u${n}`, cwd: "/w" } } as never,
});

const built = new Map<number, { file: string; conv: Conversation }>();
const builtIn = mkdtempSync(join(tmpdir(), "exo-load-start-"));
afterAll(() => rmSync(builtIn, { recursive: true, force: true }));

/** A Claude chat of about `rows` rows as turns store it, with notices in its first rows only. Built once, copied per case. */
async function claudeChat(rows = SHORT_LOAD_MIN_ROWS + SHORT_LOAD_ROWS / 5): Promise<{ store: SqliteConversationStore; conv: Conversation }> {
  if (!built.has(rows)) {
    const conv = createConversation("claude-chat", "anthropic", MODEL, 0, "fixture");
    const add = (...messages: StoredMessage[]) => {
      const from = conv.messages.length;
      conv.messages.push(...messages);
      recordLoadStarts(conv.messages, from);
    };
    add({ role: "system_instructions", content: "instructions", metadata: null });
    add(notice(CLIENT_HOST_NOTICE_KIND, "first machine"));
    add(notice(GOAL_NOTICE_KIND, "goal"), notice(CLIENT_HOST_NOTICE_KIND, "second machine"));
    for (let n = 0; conv.messages.length < rows; n++) {
      const contextCheckpoint = { version: 1 as const, provider: "anthropic" as const, model: MODEL as never, windowId: null,
        transcriptHistoryCount: replayHistoryCount(conv.messages), transcriptPrefixHash: "", contextTokens: 1 };
      add(createStoredUserMessage(`prompt ${n}`, MODEL, n, undefined, { contextCheckpoint, messageId: `m${n}` }));
      for (let i = 0; i < 9; i++) add(answer(n * 10 + i));
    }
    const file = join(builtIn, `${rows}.sqlite3`);
    const store = new SqliteConversationStore({ path: file });
    store.save(conv);
    // The hashes a load of all of it finds are those a turn would have stored.
    const hashes = new Map((await loadConversationOffThread(conv.id, false, file))!.hashes);
    for (const { contextCheckpoint } of conv.messages) if (contextCheckpoint) contextCheckpoint.transcriptPrefixHash = hashes.get(contextCheckpoint.transcriptHistoryCount)!;
    store.save(conv, { forceMessages: true });
    store.close();
    built.set(rows, { file, conv });
  }
  const { file, conv } = built.get(rows)!;
  const root = mkdtempSync(join(tmpdir(), "exo-archive-worker-"));
  roots.push(root);
  copyFileSync(file, join(root, "store.sqlite3"));
  const store = new SqliteConversationStore({ path: join(root, "store.sqlite3") });
  stores.push(store);
  return { store, conv: structuredClone(conv) };
}
const short = async (store: SqliteConversationStore, id: string) => (await loadConversationOffThread(id, false, store.path, true))!;
const adopted = async (store: SqliteConversationStore, id: string, shortly: boolean) => {
  const result = (await loadConversationOffThread(id, false, store.path, shortly))!;
  expect(store.adoptLoadedConversation(result)).toBe(true);
  return result;
};
const strip = (message: StoredMessage) => { const { loadStart: _, ...checkpoint } = message.contextCheckpoint!; message.contextCheckpoint = checkpoint; };

test("a prompt records the older rows a load beginning at it needs", async () => {
  const { conv } = await claudeChat(40);
  const prompts = conv.messages.flatMap((message, sequence) => message.contextCheckpoint ? [{ sequence, start: message.contextCheckpoint.loadStart }] : []);
  expect(prompts.length).toBeGreaterThan(2);
  // The goal at 2 and the second of two client machines at 3.
  for (const { sequence, start } of prompts) expect(start).toEqual({ sequence, instructions: [0], notices: [2, 3] });
});

test("several prompts of one append each name what is before them", () => {
  const messages: StoredMessage[] = [notice(GOAL_NOTICE_KIND, "goal")];
  const conv = { ...createConversation("x", "anthropic", MODEL, 0, "x"), messages };
  const prompt = (text: string) => createStoredUserMessage(text, MODEL, 1, undefined, { contextCheckpoint: createStoredUserContextCheckpoint(conv) });
  messages.push(prompt("one"), notice(GOAL_NOTICE_KIND, "changed goal"), prompt("two"));
  recordLoadStarts(messages, 1);
  expect(messages.map(message => message.contextCheckpoint?.loadStart?.notices)).toEqual([undefined, [0], undefined, [2]]);
});

test("requesting a recent window on Astra verifies its checkpoint just once", () => {
  const { store, conv } = fixture(8, 2);
  const queries = spyOn(store.db, "query");
  try {
    const read = store.readRuntimeWindow(conv.id, "fixture", false, false, true);
    let step = read.next();
    while (!step.done) step = read.next();
    expect(step.value?.result.validatedActiveContext).toBe(true);
    expect(queries.mock.calls.filter(([sql]) => sql.includes("SELECT a.payload_json,i.*"))).toHaveLength(1);
  } finally { queries.mockRestore(); }
});

function backOnClaude() {
  const { store, conv } = fixture(8, 2);
  conv.activeContext = { ...conv.activeContext!, kind: "plaintext",
    messages: [createModelVisibleSystemNotice("summary", conv.model, "context_checkpoint", 123)] };
  conv.provider = "anthropic";
  conv.model = MODEL;
  for (let i = 0; i < SHORT_LOAD_MIN_ROWS; i++) conv.messages.push(answer(i));
  const from = conv.messages.length;
  conv.messages.push(createStoredUserMessage("resume here", MODEL, from, undefined, {
    contextCheckpoint: createStoredUserContextCheckpoint(conv),
  }));
  recordLoadStarts(conv.messages, from);
  for (let i = 1; i < SHORT_LOAD_ROWS; i++) conv.messages.push(answer(from + i));
  return { store, conv, from };
}

test("a compacted chat with a new resume point does not stay on a cached whole load", async () => {
  const { store, conv, from } = backOnClaude();
  strip(conv.messages[from]!);
  store.save(conv);
  const first = await short(store, conv.id);
  expect(first.loadDiagnostics?.loaded).toBe("whole");
  store.saveLoadStart(conv.id, first.leftLoadStart!);
  const next = await short(store, conv.id);
  expect(next.loadDiagnostics?.loaded).toBe("short");
  expect(next.window?.prefixSequence).toBe(from);
});

test("opening a compacted chat back on Claude warms the recent session without replacing whole reads", async () => {
  const { store, conv, from } = backOnClaude();
  store.save(conv);
  const warming = prefetchConversation(conv.id, store.path);
  const joined = await short(store, conv.id);
  expect(await warming).toBe(true);
  expect(joined.loadDiagnostics).toMatchObject({ cacheHit: true, loaded: "short", archiveRowsRead: 0 });
  expect(joined.conversation.messages).toHaveLength(SHORT_LOAD_ROWS);
  expect(store.adoptLoadedConversation(joined)).toBe(true);
  const again = await short(store, conv.id);
  expect(again.conversation.messages).toEqual(conv.messages.slice(from));

  // A model switch needs every row from the checkpoint on.
  const whole = await adopted(store, conv.id, false);
  expect(whole.loadDiagnostics).toMatchObject({ loaded: "whole" });
  expect(whole.conversation.messages).toEqual(conv.messages.slice(whole.window!.prefixSequence));
  expect(whole.window!.prefixSequence).toBeLessThan(from);
  const resumed = planClaudePrompt(buildConversationApiContext(joined.conversation, undefined, "left out").messages, "/w");
  expect(resumed.resume).not.toBeNull();
  expect(resumed).toEqual(planClaudePrompt(buildConversationApiContext(whole.conversation).messages, "/w"));
  expect((await short(store, conv.id)).conversation.messages).toHaveLength(SHORT_LOAD_ROWS);
});

test("a saved resume point remains eligible when it names the sized prompt", async () => {
  const { store, conv, from } = backOnClaude();
  strip(conv.messages[from]!);
  store.save(conv);
  const first = await short(store, conv.id);
  store.saveLoadStart(conv.id, first.leftLoadStart!);
  store.db.query("UPDATE conversations SET content_bytes=content_bytes+? WHERE id=?").run(17 * 1024 * 1024, conv.id);
  expect(await prefetchConversation(conv.id, store.path)).toBe(true);
  expect((await short(store, conv.id)).loadDiagnostics).toMatchObject({ loaded: "short", cacheHit: true });
});

test("prefetch checks the size of older title prompts before parsing them", async () => {
  const { store, conv, from } = backOnClaude();
  store.save(conv);
  const earlier = from - SHORT_LOAD_MIN_ROWS - 2;
  expect(conv.messages[earlier]!.content).toBe("recent editable task");
  const extra = 17 * 1024 * 1024;
  store.db.query("UPDATE conversations SET content_bytes=content_bytes+? WHERE id=?").run(extra, conv.id);
  store.db.query("UPDATE messages SET content_bytes=content_bytes+?, content_json='null' WHERE conversation_id=? AND sequence=?")
    .run(extra, conv.id, earlier);
  expect(await prefetchConversation(conv.id, store.path)).toBe(false);
  await expect(short(store, conv.id)).rejects.toThrow(/checksum/);
});

test("a large gap after compaction does not count against a recent Claude prefetch", async () => {
  const { store, conv, from } = backOnClaude();
  store.save(conv);
  // Use the same byte counters as the oversize-tail test. Simulate 17 MiB
  // between the compaction and the latest eligible prompt, outside this read.
  const extra = 17 * 1024 * 1024;
  const add = store.db.query("UPDATE messages SET content_bytes=content_bytes+? WHERE conversation_id=? AND sequence=?");
  store.db.query("UPDATE conversations SET content_bytes=content_bytes+? WHERE id=?").run(extra, conv.id);
  add.run(extra, conv.id, from - 1);
  expect(await prefetchConversation(conv.id, store.path)).toBe(true);
  const joined = await short(store, conv.id);
  expect(joined.loadDiagnostics).toMatchObject({ cacheHit: true, loaded: "short" });
  expect(joined.conversation.messages).toEqual(conv.messages.slice(from));

  // Move those bytes into the actual tail. Do not speculate even on the
  // damaged prompt, and leave integrity checks to the foreground reader.
  add.run(-extra, conv.id, from - 1);
  add.run(extra, conv.id, from);
  store.db.query("UPDATE messages SET content_json='null' WHERE conversation_id=? AND sequence=?").run(conv.id, from);
  expect(await prefetchConversation(conv.id, store.path)).toBe(false);
  await expect(short(store, conv.id)).rejects.toThrow(/checksum/);
});

test("a short load begins at a recent prompt and answers what a whole load does", async () => {
  const { store, conv } = await claudeChat();
  const whole = (await adopted(store, conv.id, false)).conversation;
  expect(whole.messages).toHaveLength(conv.messages.length);
  const { conversation: part, window, loadDiagnostics, leftLoadStart, archivedTitleContext, ...result } = await adopted(store, conv.id, true);
  expect(loadDiagnostics).toMatchObject({ loaded: "short" });
  expect(leftLoadStart).toBeUndefined();
  const begin = window!.prefixSequence;
  expect(part.messages.length).toBeGreaterThanOrEqual(SHORT_LOAD_ROWS);
  expect(part.messages.length).toBeLessThan(SHORT_LOAD_ROWS + 10);
  expect(part.messages[0]!.contextCheckpoint).toBeDefined();
  expect(part.messages).toEqual(whole.messages.slice(begin));
  const { messages: _part, ...rest } = part, { messages: _whole, ...expected } = whole;
  expect(rest).toEqual(expected);

  expect(isRecentPart(part.messages)).toBe(true);
  expect(isRecentPart(whole.messages)).toBe(false);
  expect(storedMessageCount(part.messages)).toBe(whole.messages.length);
  expect(replayHistoryCount(part.messages)).toBe(replayHistoryCount(whole.messages));
  expect(archivedUserCount(part.messages)).toBe(whole.messages.slice(0, begin).filter(isRealUserMessage).length);
  expect(summarizeConversation(part).messageCount).toBe(summarizeConversation(whole).messageCount);
  expect(systemInstructionMessages(part.messages)).toEqual(systemInstructionMessages(whole.messages));
  expect(archivedTitleContext![0]).toBe("prompt 0");
  expect(pendingTurnNotices(part)).toEqual(pendingTurnNotices(whole));
  expect(findLatestNotice(part.messages, message => message.metadata?.kind === CLIENT_HOST_NOTICE_KIND)).toEqual(conv.messages[3]!);

  // The same session is resumed at the same point with the same messages.
  const prompt = (loaded: Conversation, older?: "left out") => planClaudePrompt(buildConversationApiContext(loaded, undefined, older).messages, "/w");
  expect(prompt(part, "left out")).toEqual(prompt(whole));
  expect(prompt(whole).resume).not.toBeNull();
  // And nothing replays a part as if it were everything.
  expect(() => buildConversationApiContext(part)).toThrow(/older messages/);
  expect(buildConversationApiContext(part, undefined, whole.messages.slice(0, begin)).messages).toEqual(buildConversationApiContext(whole).messages);

  // The first prompt's own count and hash are what the hashes go on from.
  const start = part.messages[0]!.contextCheckpoint!;
  expect(new Map(result.hashes).get(start.transcriptHistoryCount)).toBe(start.transcriptPrefixHash);
  // A prompt added now records the same rows as one added to all of it.
  const next = (loaded: Conversation) => {
    const messages = [...loaded.messages];
    inheritArchiveHashProof(loaded.messages, messages);
    messages.push(createStoredUserMessage("next", MODEL, 9, undefined, { contextCheckpoint: createStoredUserContextCheckpoint(loaded) }));
    recordLoadStarts(messages, messages.length - 1);
    return messages.at(-1)!.contextCheckpoint!;
  };
  const { transcriptPrefixHash: after, ...fromPart } = next(part), { transcriptPrefixHash: before, ...fromWhole } = next(whole);
  expect(fromPart).toEqual(fromWhole);
  expect(after).not.toBe(before);
}, 30_000);

test("a load is short only for a long Claude chat whose session it can resume", async () => {
  const why = async ({ store, conv }: { store: SqliteConversationStore; conv: Conversation }) => {
    const { loadDiagnostics } = await short(store, conv.id);
    expect(loadDiagnostics!.loaded).toBe("whole");
    return loadDiagnostics!.why;
  };
  expect(await why(fixture(8, 1))).toBe("other provider");
  expect(await why(await claudeChat(100))).toBe("small chat");
  const foreign = await claudeChat();
  for (const message of foreign.conv.messages) delete message.providerData;
  foreign.store.save(foreign.conv, { forceMessages: true });
  expect(await why(foreign)).toBe("no session in the recent part");
  const { store, conv } = await claudeChat();
  expect((await loadConversationOffThread(conv.id, false, store.path))!.loadDiagnostics).toMatchObject({ loaded: "whole" });
}, 30_000);

test("a chat whose prompts have no record is short from the second load on", async () => {
  const { store, conv } = await claudeChat();
  const begin = (await short(store, conv.id)).window!.prefixSequence;
  const recorded = conv.messages[begin]!.contextCheckpoint!.loadStart!;
  for (const message of conv.messages) if (message.contextCheckpoint) strip(message);
  store.save(conv, { forceMessages: true });

  const first = await short(store, conv.id);
  expect(first.loadDiagnostics).toMatchObject({ loaded: "whole", why: "no field yet" });
  expect(first.leftLoadStart!.start).toEqual(recorded);
  store.saveLoadStart(conv.id, first.leftLoadStart!);
  // The prompt can include an image. Checking a legacy record, then
  // loading the tail it identifies, should read its body just once.
  const parse = spyOn(JSON, "parse");
  const queries = spyOn(store.db, "query");
  try {
    const read = store.readRuntimeWindow(conv.id, "local", false, false, true);
    let step = read.next();
    while (!step.done) step = read.next();
    expect(step.value?.result.window?.prefixSequence).toBe(begin);
    const reads = [begin, ...recorded.instructions].map(index => {
      const stored = JSON.stringify(conv.messages[index]!.content);
      return parse.mock.calls.filter(([text]) => text === stored).length;
    });
    expect(reads).toEqual([1, 1]);
    // The prompt and the older rows need checks, but the index rules
    // out payloads in every subsequent batch of messages and title rows.
    const payloads = queries.mock.calls.filter(([sql]) => sql.includes("FROM resolved_message_blobs"));
    expect(payloads.length).toBeLessThanOrEqual(2);
  } finally { parse.mockRestore(); queries.mockRestore(); }
  const second = await adopted(store, conv.id, true);
  expect(second.loadDiagnostics!.loaded).toBe("short");
  expect(second.window!.prefixSequence).toBe(begin);
  expect([...second.window!.sparse!.recent!.notices.keys()]).toEqual(recorded.notices);
  // Later prompts go on from it.
  const more = second.conversation;
  more.messages.push(createStoredUserMessage("next", MODEL, 9, undefined, { contextCheckpoint: createStoredUserContextCheckpoint(more) }));
  recordLoadStarts(more.messages, more.messages.length - 1);
  expect(more.messages.at(-1)!.contextCheckpoint!.loadStart).toEqual({ ...recorded, sequence: conv.messages.length });

  // It belongs to the prompt it was made for, and to the older rows as they were.
  const { start, prompt } = first.leftLoadStart!;
  for (const [left, why] of [
    [{ start, prompt: "0".repeat(prompt.length) }, "no field yet"],
    [{ start: { ...start, notices: [2] }, prompt: "x" }, "no field yet"],
    [{ start: { ...start, notices: [1, 2, 3] }, prompt }, "no field yet"],
    [{ start: { ...start, sequence: start.sequence + 1 }, prompt }, "no field yet"],
    [{ start: { ...start, instructions: [1] }, prompt }, "no field yet"],
  ] as const) {
    store.saveLoadStart(conv.id, left as never);
    const { loadDiagnostics, leftLoadStart } = await short(store, conv.id);
    expect(loadDiagnostics).toMatchObject({ loaded: "whole", why });
    expect(leftLoadStart).toEqual(first.leftLoadStart);
  }
  store.db.query("UPDATE store_metadata SET value='{' WHERE key LIKE 'load_start:%'").run();
  expect((await short(store, conv.id)).loadDiagnostics!.loaded).toBe("whole");
  store.saveLoadStart(conv.id, first.leftLoadStart!);
  store.purgeConversations([conv.id]);
  expect(store.db.query("SELECT 1 FROM store_metadata WHERE key LIKE 'load_start:%'").all()).toEqual([]);
  store.saveLoadStart(conv.id, first.leftLoadStart!);
  expect(store.db.query("SELECT 1 FROM store_metadata WHERE key LIKE 'load_start:%'").all()).toEqual([]);
}, 60_000);

const changed: [string, string, (messages: StoredMessage[], begin: number) => void][] = [
  ["the prompt lost its record", "no field yet", (messages, begin) => strip(messages[begin]!)],
  ["instructions at the front moved every row by one", "rows moved", messages => { messages.unshift({ role: "system_instructions", content: "new", metadata: null }); }],
  // The sequences fit again, the history before the prompt does not.
  ["one row fewer and one more", "rows moved", messages => {
    messages.splice(10, 1); messages.unshift({ role: "system_instructions", content: "new", metadata: null });
  }],
  ["a notice became something else", "older rows changed", messages => { messages[2] = { ...messages[2]!, metadata: { ...messages[2]!.metadata!, kind: "other" } }; }],
  // The same notice twice says nothing about the kind it leaves out.
  ["two notices of one kind", "older rows changed", messages => { messages[2] = { ...messages[2]!, metadata: messages[3]!.metadata }; }],
];
for (const [name, why, edit] of changed) test(`everything is loaded when ${name}`, async () => {
  const { store, conv } = await claudeChat();
  edit(conv.messages, (await short(store, conv.id)).window!.prefixSequence);
  store.save(conv, { forceMessages: true });
  const { loadDiagnostics, conversation, leftLoadStart } = await short(store, conv.id);
  expect(loadDiagnostics).toMatchObject({ loaded: "whole", why });
  expect(conversation.messages).toHaveLength(conv.messages.length);
  // What it leaves for the next load is right again, or nothing when the prompt itself no longer counts the rows before it.
  if (name === "one row fewer and one more") return expect(leftLoadStart).toBeUndefined();
  store.saveLoadStart(conv.id, leftLoadStart!);
  const { conversation: part, window } = await adopted(store, conv.id, true);
  expect(isRecentPart(part.messages)).toBe(true);
  expect(pendingTurnNotices(part)).toEqual(pendingTurnNotices(conversation));
  expect(window!.sparse!.instructions).toEqual(conversation.messages.filter(message => message.role === "system_instructions"));
}, 30_000);

test("a damaged older row that is needed keeps the load whole, and the whole load refuses it as before", async () => {
  const { store, conv } = await claudeChat();
  store.db.query("UPDATE messages SET metadata_json=json_set(metadata_json,'$.startedAt',5) WHERE conversation_id=? AND sequence=2").run(conv.id);
  await expect(short(store, conv.id)).rejects.toThrow(/checksum/);
}, 30_000);

test("a copy of a chat keeps records only while its rows are the source's", async () => {
  const { store, conv } = await claudeChat();
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" } } as const;
  const count = conv.messages.length;
  conv.messages.push({ role: "user", content: [image], metadata: null });
  store.appendMessages(conv, count);
  store.cloneConversation(conv.id, { id: "copy", title: "copy", sortOrder: 1, createdAt: 2, updatedAt: 2 });
  const copied = await short(store, "copy");
  expect(copied.window!.prefixSequence).toBe((await short(store, conv.id)).window!.prefixSequence);
  expect(copied.loadDiagnostics!.loaded).toBe("short");
  expect(copied.conversation.messages.at(-1)!.content).toEqual([image]);
  // The copy has only an alias. A later snapshot without it must fail.
  store.db.run("DELETE FROM message_blob_aliases WHERE conversation_id='copy'");
  await expect(short(store, "copy")).rejects.toThrow(/missing or duplicate message blobs/);

  const compacted = fixture();
  compacted.conv.messages.at(-2)!.contextCheckpoint = {
    ...createStoredUserContextCheckpoint({ ...compacted.conv, messages: compacted.conv.messages.slice(0, -2) }),
    loadStart: { sequence: compacted.conv.messages.length - 2, instructions: [0], notices: [] },
  };
  compacted.store.save(compacted.conv, { forceMessages: true });
  compacted.store.cloneConversation(compacted.conv.id, { id: "short-copy", title: "copy", sortOrder: 1, createdAt: 2, updatedAt: 2 });
  const copy = (await loadConversationOffThread("short-copy", false, compacted.store.path))!.conversation;
  const checkpoint = copy.messages.find(message => message.contextCheckpoint)!.contextCheckpoint!;
  expect(checkpoint.loadStart).toBeUndefined();
}, 30_000);

test("a chat message is found among all stored by its id", async () => {
  const { store, conv } = await claudeChat(100);
  const sent = (id: string, text: string): StoredMessage => ({ role: "system", content: text, metadata: { startedAt: 7, endedAt: 7, model: MODEL, tokens: 0, kind: SENT_MESSAGE_KIND, sent: { route: "chat", id } } });
  conv.messages.splice(20, 0, sent("s1", "first"), sent("s2", "second"));
  store.save(conv, { forceMessages: true });
  expect(store.findChatMessage(conv.id, "s1")!.content).toBe("first");
  expect(store.findChatMessage(conv.id, "m3")!.content).toContain("prompt 3");
  expect(store.findChatMessage(conv.id, "nothing")).toBeNull();
  expect(store.findChatMessage("no chat", "m3")).toBeNull();

  // A cold worker sees a direct chat even if only parent turns are loaded now.
  const child = createConversation("child", "anthropic", MODEL, 0);
  const automation = { kind: "exo_send" as const, sourceId: "parent" };
  for (let i = 0; i < 40; i++) child.messages.push(createStoredUserMessage(
    "parent message [msg:fake]", MODEL, i, undefined, { automation, messageId: "fake" },
  ));
  store.save(child);
  const contacted = () => askStoreOffThread("hasOwnerChatPrompt", [child.id], store.path);
  expect(await contacted()).toBe(false);
  child.messages[1] = createStoredUserMessage("let me know", MODEL, 1, undefined, { messageId: "owner" });
  store.save(child, { forceMessages: true });
  expect(await contacted()).toBe(true);
});

test("prompts added to a Claude chat carry the record, others none", () => {
  for (const [provider, model] of [["anthropic", MODEL], ["openai", "gpt-6.1-sol"]] as const) {
    const id = `load-start-${provider}`;
    const conv = convStore.create(id, provider, model as never, "x");
    convStore.appendMessages(id, [notice(GOAL_NOTICE_KIND, "goal")]);
    convStore.appendMessages(id, [createStoredUserMessage("prompt", model as never, 1, undefined, { contextCheckpoint: createStoredUserContextCheckpoint(conv) })]);
    convStore.flush(id);
    const stored = persistence.load(id)!.messages.at(-1)!.contextCheckpoint!;
    expect(stored.loadStart).toEqual(provider === "anthropic" ? { sequence: 1, instructions: [], notices: [0] } : undefined);
    convStore.remove(id);
  }
});
