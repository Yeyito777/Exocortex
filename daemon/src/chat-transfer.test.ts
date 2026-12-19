import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeChat, exportChat, fillEmptyChat } from "./chat-transfer";
import { buildConversationApiContext } from "./context-compaction";
import {
  createConversation, createMessageMetadata, createStoredUserMessage, currentReplayHistoryPrefix,
  REACTION_KIND, SENT_MESSAGE_KIND, type MessageQuote,
} from "./messages";
import { findChatTarget } from "./owner-chat";
import { SqliteConversationStore } from "./sqlite-conversation-store";

const roots: string[] = [];
const stores: SqliteConversationStore[] = [];
function database(faultInjection?: (point: string) => void) {
  const root = mkdtempSync(join(tmpdir(), "chat-transfer-"));
  roots.push(root);
  const store = new SqliteConversationStore({ path: join(root, "db"), faultInjection });
  stores.push(store);
  return store;
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  if (process.platform === "win32") Bun.gc(true);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const model = "gpt-6.3-astra";
const meta = (at: number) => createMessageMetadata(at, model, { endedAt: at });
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
function sourceArchive() {
  const source = database();
  const conv = createConversation("source", "openai", model, 0, "Chat 🐳", "high");
  const target: MessageQuote = { id: "first", author: "owner", excerpt: "Hello", at: 10 };
  conv.messages.push(
    { role: "system_instructions", content: "local-only", metadata: null },
    createStoredUserMessage("Hello\n\n[msg:first]", model, 10, undefined, { messageId: "first" }),
    { role: "system", content: "🐳", metadata: { ...meta(12), kind: REACTION_KIND, reaction: { target, emoji: "🐳" } } },
    { role: "system", content: "First reply", metadata: { ...meta(13), kind: SENT_MESSAGE_KIND,
      sent: { route: "terminal", id: "reply", replyTo: target } } },
    { role: "assistant", content: "local-only work log", metadata: { ...meta(14), ownerReply: false } },
  );
  const prefix = currentReplayHistoryPrefix(conv.messages);
  conv.activeContext = {
    version: 1, kind: "openai_native", provider: conv.provider, model,
    messages: [{ role: "assistant", content: [], providerData: {
      openai: { compactionItems: [{ encryptedContent: "local-only checkpoint" }] },
    } }],
    compactionHistoryCount: prefix.historyCount, compactionPrefixHash: prefix.hash,
    transcriptHistoryCount: prefix.historyCount, transcriptPrefixHash: prefix.hash,
    windowId: "source:2", windowNumber: 2, compactedAt: 15, compactionCount: 2,
  };
  conv.messages.push(
    createStoredUserMessage("local-only wake", model, 16, undefined, { automation: { kind: "chrono_wake" } }),
    { role: "assistant", content: [{ type: "tool_use", id: "local-only call", name: "bash", input: {} }], metadata: null },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "local-only call", content: "local-only output" }], metadata: null },
    createStoredUserMessage("After\n\n[msg:after]", model, 19,
      [{ mediaType: "image/png", base64: png, sizeBytes: 68 }], { messageId: "after", queuedAt: 17 }),
    { role: "assistant", content: "Legacy answer", metadata: { ...meta(20), ownerReply: true } },
  );
  source.save(conv);
  const reader = new SqliteConversationStore({ path: source.path, readonly: true });
  stores.push(reader);
  return exportChat(reader, conv.id);
}

test("a compacted chat survives transfer, independent model replay, paging and another export", () => {
  const archive = sourceArchive();
  expect(archive).not.toContain("local-only");
  const chat = decodeChat(archive);
  expect(chat.count).toBe(5);
  const dest = database();
  const conv = createConversation("target", "openai", model, 1, chat.settings.title, "high");
  conv.messages.push({ role: "system_instructions", content: "destination instructions", metadata: null });
  dest.save(conv);
  fillEmptyChat(dest, conv.id, chat.messages);
  const reopened = new SqliteConversationStore({ path: dest.path, readonly: true });
  stores.push(reopened);
  const loaded = reopened.load(conv.id)!;
  expect(loaded.messages[0].content).toBe("destination instructions");
  expect(findChatTarget(loaded.messages, "first")?.excerpt).toBe("Hello");
  expect(findChatTarget(loaded.messages, "reply")?.excerpt).toBe("First reply");
  expect(buildConversationApiContext(loaded).messages.map(m => m.content)).toEqual([
    "Hello\n\n[msg:first]", "First reply", chat.messages.at(-2)!.content, "Legacy answer",
  ]);
  const page = reopened.loadDisplayPage(conv.id, 10)!;
  expect(page.entries.filter(x => x.type === "user").map(x => x.text)).toEqual(["Hello", "After"]);
  expect(page.entries.find(x => x.type === "system" && x.metadata?.sent)).toMatchObject({
    text: "First reply", metadata: { sent: { id: "reply", replyTo: { id: "first" } } },
  });
  expect(page.entries.find(x => x.type === "system" && x.metadata?.reaction)).toMatchObject({
    metadata: { reaction: { emoji: "🐳", target: { id: "first" } } },
  });
  expect(exportChat(reopened, conv.id)).toBe(archive);
  expect(() => fillEmptyChat(dest, conv.id, chat.messages)).toThrow(/not an empty/);
  expect(dest.integrityCheck().ok).toBe(true);
});

test("rolls the whole append back on failure and won't replace a nonempty destination", () => {
  const dest = database(point => { if (point === "append.before-commit") throw new Error("interrupted"); });
  const conv = createConversation("empty", "openai", model);
  dest.save(conv);
  const chat = decodeChat(sourceArchive());
  expect(() => fillEmptyChat(dest, conv.id, chat.messages)).toThrow("interrupted");
  expect(dest.load(conv.id)?.messages).toEqual([]);
  conv.messages.push(createStoredUserMessage("written while copying", model, 10));
  dest.save(conv);
  expect(() => fillEmptyChat(dest, conv.id, chat.messages)).toThrow(/not an empty/);
  expect(dest.load(conv.id)?.messages).toEqual(conv.messages);
});

test("corruption, truncated streams, and executable history entries are rejected", () => {
  const archive = sourceArchive();
  expect(() => decodeChat(archive.slice(0, -20))).toThrow(/checksum/);
  expect(() => decodeChat(archive.replace("Hello", "oops"))).toThrow(/checksum/);
  const json = archive.split("\n")[1].replace('"type":"user"', '"type":"system_instructions"');
  const malicious = `exocortex-chat-v1 ${createHash("sha256").update(json).digest("hex")}\n${json}`;
  expect(() => decodeChat(malicious)).toThrow(/Unknown chat entry/);
  const mislabeled = archive.split("\n")[1].replace("image/png", "image/jpeg");
  expect(() => decodeChat(`exocortex-chat-v1 ${createHash("sha256").update(mislabeled).digest("hex")}\n${mislabeled}`))
    .toThrow(/Invalid inline image/);
});
