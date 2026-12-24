import { afterAll, afterEach, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as convStore from "./conversations";
import * as persistence from "./persistence";
import { loadConversationOffThread } from "./conversation-loader";
import { SHORT_LOAD_MIN_ROWS, SHORT_LOAD_ROWS, recordLoadStarts } from "./load-start";
import { SqliteConversationStore } from "./sqlite-conversation-store";
import { CLIENT_HOST_NOTICE_KIND, GOAL_NOTICE_KIND, createConversation, createModelVisibleSystemNotice, createStoredUserContextCheckpoint, createStoredUserMessage, type Conversation, type StoredMessage } from "./messages";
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

/** A Claude chat of about `rows` rows as turns append it, with notices in its first rows only. Built once, copied per case. */
function claudeChat(rows = SHORT_LOAD_MIN_ROWS + 400): { store: SqliteConversationStore; conv: Conversation } {
  const known = built.get(rows);
  if (known) {
    const root = mkdtempSync(join(tmpdir(), "exo-archive-worker-"));
    roots.push(root);
    copyFileSync(known.file, join(root, "store.sqlite3"));
    const store = new SqliteConversationStore({ path: join(root, "store.sqlite3") });
    stores.push(store);
    return { store, conv: structuredClone(known.conv) };
  }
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
    // Loads compare the count only, and hashing each prefix of a long chat here would take most of the test.
    const contextCheckpoint = { version: 1 as const, provider: "anthropic" as const, model: MODEL as never, windowId: null,
      transcriptHistoryCount: conv.messages.length - 1, transcriptPrefixHash: "0".repeat(24), contextTokens: 1 };
    add(createStoredUserMessage(`prompt ${n}`, MODEL, n, undefined, { contextCheckpoint }));
    for (let i = 0; i < 9; i++) add(answer(n * 10 + i));
  }
  const file = join(builtIn, `${rows}.sqlite3`);
  const store = new SqliteConversationStore({ path: file });
  store.save(conv);
  store.close();
  built.set(rows, { file, conv });
  return claudeChat(rows);
}
const said = async (store: SqliteConversationStore, id: string) => {
  const { loaded, why, couldBeginAt } = (await loadConversationOffThread(id, false, store.path))!.loadDiagnostics!;
  return { loaded, why, couldBeginAt };
};

test("a prompt records the older rows a load beginning at it needs", () => {
  const { conv } = claudeChat(40);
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

test("a load says where it could begin, and why it cannot", async () => {
  const { store, conv } = claudeChat();
  const begin = (await said(store, conv.id)).couldBeginAt!;
  expect(conv.messages[begin]!.contextCheckpoint).toBeDefined();
  expect(conv.messages.length - begin).toBeGreaterThanOrEqual(SHORT_LOAD_ROWS);
  expect(conv.messages.length - begin).toBeLessThan(SHORT_LOAD_ROWS + 10);
  expect((await loadConversationOffThread(conv.id, true, store.path))!.loadDiagnostics!.why).toBeUndefined();

  const small = fixture(8, 1);
  expect((await said(small.store, small.conv.id)).why).toBe("other provider");
  const short = claudeChat(100);
  expect((await said(short.store, short.conv.id)).why).toBe("small chat");
});

test("a record that no longer fits its rows is not used", async () => {
  const change = async (edit: (messages: StoredMessage[], begin: number) => void) => {
    const { store, conv } = claudeChat();
    edit(conv.messages, (await said(store, conv.id)).couldBeginAt!);
    store.save(conv, { forceMessages: true });
    const { why, couldBeginAt } = await said(store, conv.id);
    expect(couldBeginAt).toBeUndefined();
    return why;
  };
  const strip = (message: StoredMessage) => { const { loadStart: _, ...checkpoint } = message.contextCheckpoint!; message.contextCheckpoint = checkpoint; };
  expect(await change((messages, begin) => strip(messages[begin]!))).toBe("no field yet");
  // Instructions added at the front move every row by one.
  expect(await change(messages => { messages.unshift({ role: "system_instructions", content: "new", metadata: null }); })).toBe("rows moved");
  // One row fewer and one more: the sequences fit again, the history before the prompt does not.
  expect(await change(messages => {
    messages.splice(10, 1); messages.unshift({ role: "system_instructions", content: "new", metadata: null });
  })).toBe("rows moved");
  expect(await change(messages => { messages[2] = { ...messages[2]!, metadata: { ...messages[2]!.metadata!, kind: "other" } }; })).toBe("older rows changed");
  // The same notice twice says nothing about the kind it leaves out.
  expect(await change(messages => { messages[2] = { ...messages[2]!, metadata: messages[3]!.metadata }; })).toBe("older rows changed");
}, 30_000);

test("a damaged older row keeps the load whole, and the whole load refuses it as before", async () => {
  const { store, conv } = claudeChat();
  store.db.query("UPDATE messages SET metadata_json=json_set(metadata_json,'$.startedAt',5) WHERE conversation_id=? AND sequence=2").run(conv.id);
  await expect(loadConversationOffThread(conv.id, false, store.path)).rejects.toThrow(/checksum/);
}, 30_000);

test("a copy of a chat keeps records only while its rows are the source's", async () => {
  const { store, conv } = claudeChat();
  store.cloneConversation(conv.id, { id: "copy", title: "copy", sortOrder: 1, createdAt: 2, updatedAt: 2 });
  expect((await said(store, "copy")).couldBeginAt).toBe((await said(store, conv.id)).couldBeginAt!);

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
