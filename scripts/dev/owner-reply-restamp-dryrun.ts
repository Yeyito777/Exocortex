#!/usr/bin/env bun
/**
 * Dry run of the owner-reply restamp (daemon/src/owner-reply-restamp.ts)
 * against a conversation store, read-only: lists every turn it would change,
 * with the start of each message, so they can be checked by eye.
 *
 *   bun scripts/dev/owner-reply-restamp-dryrun.ts [path/to/exocortex.sqlite3]
 */
import { SqliteConversationStore } from "../../daemon/src/sqlite-conversation-store";
import { OWNER_CHAT_SINCE, restampOwnerReplies } from "../../daemon/src/owner-reply-restamp";
import type { StoredMessage } from "../../daemon/src/messages";
import { messageSequenceOffset } from "../../daemon/src/conversation-window";

const path = process.argv[2] ?? `${import.meta.dir}/../../config/data/exocortex.sqlite3`;
const store = new SqliteConversationStore({ path, readonly: true, autoImportLegacy: false });
const loaded = new Map<string, StoredMessage[]>();
const excerpt = (message: StoredMessage | undefined) => {
  if (!message) return "?";
  const text = typeof message.content === "string" ? message.content
    : message.content.map(block => block.type === "text" ? block.text : `[${block.type}]`).join(" ");
  return text.replace(/\s+/g, " ").slice(0, 110);
};
const report = restampOwnerReplies({
  candidates: () => store.listSummaries()
    .filter(summary => !summary.parentConversationId && summary.updatedAt >= OWNER_CHAT_SINCE)
    .filter(summary => store.hasMessageMetadata(summary.id, { ownerReply: true }, "assistant"))
    .map(summary => summary.id),
  load: id => {
    const conv = store.load(id);
    if (conv) loaded.set(id, conv.messages);
    return conv ?? undefined;
  },
  save: () => { throw new Error("dry run"); },
}, { dryRun: true });

const titles = new Map(store.listSummaries().map(summary => [summary.id, summary.title]));
for (const entry of report.restamps) {
  const messages = loaded.get(entry.conversationId)!;
  const at = (sequence: number) => messages[sequence - messageSequenceOffset(messages)];
  console.log(`${entry.conversationId} (${titles.get(entry.conversationId)})`);
  console.log(`  reply    seq ${entry.reply}: ${excerpt(at(entry.reply))}`);
  console.log(`  input    seq ${entry.automated}: ${excerpt(at(entry.automated))}`);
  console.log(`  demoted  seq ${entry.demoted}: ${excerpt(at(entry.demoted))}`);
}
for (const entry of report.midWork) {
  const messages = loaded.get(entry.conversationId)!;
  const at = (sequence: number) => messages[sequence - messageSequenceOffset(messages)];
  console.log(`left (mid-work) ${entry.conversationId} stamped seq ${entry.stamped}, input seq ${entry.automated}: ${excerpt(at(entry.automated))}`);
}
console.log(JSON.stringify({ conversations: report.conversations, changedMessages: report.changedMessages, restamps: report.restamps.length, midWork: report.midWork.length, failures: report.failures }));
store.close?.();
