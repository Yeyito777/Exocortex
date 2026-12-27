import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LoadedChats, type ChatWrite, type PreparedChatWrite } from "./chat-writes";
import { archiveHashesAreCurrent, archiveWindow } from "./conversation-window";
import { createConversation, createStoredUserContextCheckpoint, type Conversation, type StoredMessage } from "./messages";
import { SqliteConversationStore } from "./sqlite-conversation-store";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const undo of cleanup.splice(0).reverse()) undo(); });

function open(name: string): SqliteConversationStore {
  const root = mkdtempSync(join(tmpdir(), `exo-writes-${name}-`));
  const store = new SqliteConversationStore({ path: join(root, "store.sqlite3") });
  cleanup.push(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  return store;
}

/** Main's half and the store's half with a thread between them: copies go over, and nothing is known of a write before it is reported. */
class Remote {
  readonly loaded = new LoadedChats();
  constructor(readonly store: SqliteConversationStore) {}
  write(conv: Conversation, prepared: PreparedChatWrite): ChatWrite {
    const sent = structuredClone(prepared.write);
    this.loaded.wrote(conv, prepared, null);
    return sent;
  }
}

const tables = ["conversations", "messages", "message_blobs", "tool_outputs", "active_contexts", "checkpoint_integrity",
  "message_integrity", "display_entries", "display_parts", "display_integrity", "unwind_receipts"];
const dump = (store: SqliteConversationStore) => Object.fromEntries(tables.map(table =>
  [table, (store.db.query(`SELECT * FROM ${table}`).all() as object[]).map(row => JSON.stringify(row)).sort()]));

const user = (text: string): StoredMessage => ({ role: "user", content: text, metadata: null });
const round = (n: number, size = 20): StoredMessage[] => [
  { role: "assistant", content: [{ type: "text", text: `step ${n}` }, { type: "tool_use", id: `t${n}`, name: "bash", input: { command: "x".repeat(size) } }], metadata: null },
  { role: "user", content: [{ type: "tool_result", tool_use_id: `t${n}`, content: `out ${n}` }], metadata: null },
];

test("saves that crossed to another thread store exactly what inline saves do", () => {
  const inline = open("inline"), remote = new Remote(open("remote"));
  const make = () => {
    const conv = createConversation("chat", "openai", "gpt-5.6-sol", 0, "title");
    conv.createdAt = conv.updatedAt = 1;
    conv.messages.push(user("first"), { role: "assistant", content: "reply", metadata: null });
    return conv;
  };
  const a = make(), b = make();
  const queued: ChatWrite[] = [];
  const both = (change: (conv: Conversation) => void, kind: "save" | "force" | "append" | "tokens") => {
    for (const conv of [a, b]) {
      const at = conv.messages.length;
      change(conv);
      if (conv === a) {
        if (kind === "append") inline.appendMessages(conv, at);
        else if (kind === "tokens") inline.saveContextAttribution(conv);
        else inline.save(conv, { forceMessages: kind === "force" });
      } else {
        const { loaded } = remote;
        queued.push(remote.write(conv, kind === "append" ? loaded.append(conv, at) : kind === "tokens" ? loaded.tokens(conv)
          : loaded.save(conv, { forceMessages: kind === "force" })));
      }
    }
  };
  // Several under way at once: the later ones are made before any is stored.
  both(() => {}, "save");
  both(conv => { conv.messages.push(user("second")); }, "append");
  for (let n = 0; n < 6; n++) both(conv => { conv.messages.push(...round(n, 9000)); conv.updatedAt++; }, "append");
  both(conv => { conv.messages[2]!.contextTokens = { total: 5 } as unknown as StoredMessage["contextTokens"]; }, "tokens");
  both(conv => { (conv.messages[3]!.content as Array<{ text?: string }>)[0]!.text = "edited in place"; }, "force");
  both(conv => { conv.title = "renamed"; }, "save");
  both(conv => { conv.messages.splice(6, 2); }, "save");
  for (const write of queued) remote.store.applyChatWrite(write);
  expect(dump(remote.store)).toEqual(dump(inline));

  const cut = (conv: Conversation) => ({ ...conv, messages: conv.messages.slice(0, 2), updatedAt: 9 });
  const options = { operationId: "op", userMessageIndex: 1, historyTotalEntries: 2, messageCount: 2, supersededQueueIds: [] };
  inline.saveUnwind(a, cut(a), 2, options);
  remote.store.applyChatWrite(remote.write(b, remote.loaded.unwind(b, cut(b), options)));
  expect(dump(remote.store)).toEqual(dump(inline));
  expect(remote.store.load("chat")!.messages).toEqual(inline.load("chat")!.messages);
});

test("a write after one that was refused is refused too, and leaves nothing behind", () => {
  const remote = new Remote(open("chain"));
  const conv = createConversation("chat", "openai", "gpt-5.6-sol", 0, "title");
  conv.messages.push(user("first"));
  remote.store.applyChatWrite(remote.write(conv, remote.loaded.save(conv)));
  const append = (message: StoredMessage) => {
    conv.messages.push(message);
    return remote.write(conv, remote.loaded.append(conv, conv.messages.length - 1));
  };
  const lost = append(user("lost")), next = append(user("next"));
  const before = dump(remote.store);
  if (lost.kind === "append") lost.messages.push(null as unknown as StoredMessage); // fails after the first is inserted
  expect(() => remote.store.applyChatWrite(lost)).toThrow();
  expect(() => remote.store.applyChatWrite(next)).toThrow("append boundary");
  expect(dump(remote.store)).toEqual(before);
});

test("a write is refused once someone else changed the conversation, whatever was sent before it", () => {
  const remote = new Remote(open("foreign"));
  const { store, loaded } = remote;
  const conv = createConversation("chat", "openai", "gpt-5.6-sol", 0, "title");
  conv.messages.push(user("first"));
  store.applyChatWrite(remote.write(conv, loaded.save(conv)));
  conv.title = "ours";
  const ours = remote.write(conv, loaded.save(conv));
  store.db.exec("UPDATE conversations SET storage_generation=storage_generation+1, title='theirs'");
  expect(() => store.applyChatWrite(ours)).toThrow("Stale conversation generation");
  expect(store.updateChatColumns("chat", { marked: true }, loaded.base(conv))).toBe(true);
  loaded.wroteColumns(conv);
  expect(() => store.applyChatWrite(remote.write(conv, loaded.save(conv)))).toThrow("Stale conversation");
  expect(store.getSummary("chat")).toMatchObject({ title: "theirs", marked: true });
});

test("only the attribution that changed is written", () => {
  const loaded = new LoadedChats();
  const conv = createConversation("chat", "openai", "gpt-5.6-sol", 0, "title");
  conv.messages.push(user("a"), user("b"), user("c"));
  loaded.wrote(conv, loaded.save(conv), 1);
  conv.messages[1]!.contextTokens = { total: 5 } as unknown as StoredMessage["contextTokens"];
  const { write } = loaded.tokens(conv);
  expect(write).toMatchObject({ kind: "tokens", tokens: [{ sequence: 1, json: '{"total":5}', has: true }] });
});

test("a whole chat sent from a worker binds its verified hashes on adoption", () => {
  const store = open("transfer");
  const conv = createConversation("chat", "openai", "gpt-5.6-sol");
  conv.messages.push(user("first"), ...round(1));
  store.save(conv);
  const direct = store.loadRuntimeWindow(conv.id, "h")!.result;
  expect(archiveHashesAreCurrent(direct.conversation.messages)).toBe(true);
  const worker = new SqliteConversationStore({ path: store.path, readonly: true, transferRuntimeReads: true });
  try {
    const read = worker.loadRuntimeWindow(conv.id, "h")!.result;
    expect(archiveWindow(read.conversation.messages)).toBeNull();
    expect(read).toEqual(direct);
    const arrived = structuredClone(read);
    expect(store.adoptLoadedConversation(arrived)).toBe(true);
    const messages = arrived.conversation.messages;
    expect(archiveHashesAreCurrent(messages)).toBe(true);
    expect(Object.isFrozen(messages[1]!.content)).toBe(true);
    expect(Object.isFrozen(messages[1]!.content[0])).toBe(true);
    messages[0]!.content = "changed";
    expect(archiveHashesAreCurrent(messages)).toBe(false);
  } finally { worker.close(); }
});

test("message snapshots distinguish absent fields and notice in-place checkpoint edits", () => {
  const loaded = new LoadedChats(), conv = createConversation("chat", "openai", "gpt-5.6-sol");
  const message = user("second");
  conv.messages.push(user("first"), message);
  let generation = 0;
  const record = () => loaded.wrote(conv, loaded.save(conv), ++generation);
  record();
  for (const key of ["providerData", "contextTokens", "contextCheckpoint"] as const) {
    expect(loaded.save(conv).write).toMatchObject({ from: null });
    Object.assign(message, { [key]: undefined });
    expect(loaded.save(conv).write).toMatchObject({ from: 1 });
    record();
    expect(loaded.save(conv).write).toMatchObject({ from: null });
    delete message[key];
    expect(loaded.save(conv).write).toMatchObject({ from: 1 });
    record();
  }
  message.contextCheckpoint = createStoredUserContextCheckpoint(conv)!;
  record();
  message.contextCheckpoint.contextTokens = 42;
  expect(loaded.save(conv).write).toMatchObject({ from: 1 });
});
