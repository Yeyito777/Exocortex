/**
 * Portable owner chat, not a clone of an execution environment. In particular,
 * compacted provider state, tools, private work logs and instructions never
 * cross the wire. Read the complete committed archive, not the paged UI or
 * the current model window. See docs/chat-transfer.md.
 */
import { createHash, randomUUID } from "node:crypto";
import { sniffImage } from "@exocortex/shared/image-sniff";
import {
  createMessageMetadata, createStoredUserMessage, EFFORT_LEVELS, isFastMode, isOwnerPrompt,
  isProviderId, isReactionEntry, isRealUserMessage, isSentMessageEntry, REACTION_KIND, SENT_MESSAGE_KIND,
  type Conversation, type ImageAttachment, type ImageRef, type MessageQuote, type ReactionInfo,
  type SentMessageInfo, type StoredMessage,
} from "./messages";
import { packChatMedia, restoreChatMedia, type ChatMedia } from "./chat-transfer-media";
import type { SqliteConversationStore } from "./sqlite-conversation-store";

type ChatEntry = { at: number; model: string; text: string } & (
  | { type: "user"; id?: string; replyTo?: MessageQuote; queuedAt?: number; images?: ImageAttachment[] }
  | { type: "sent"; sent: SentMessageInfo }
  | { type: "reaction"; reaction: ReactionInfo }
  | { type: "reply" } // legacy, before send_user_message
);
type ChatArchive = Pick<Conversation, "title" | "provider" | "model" | "effort" | "fastMode"> & {
  entries: ChatEntry[];
  media: ChatMedia;
};
const digest = (json: string) => createHash("sha256").update(json).digest("hex");

function chatEntry(message: StoredMessage, source: Conversation): ChatEntry | null {
  const { content, metadata } = message;
  const user = isRealUserMessage(message);
  const legacy = message.role === "assistant" && metadata?.ownerReply === true;
  if (!user && !legacy && !isSentMessageEntry(message) && !isReactionEntry(message)) return null;
  const text = typeof content === "string" ? content
    : content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
  const base = { text, at: metadata?.startedAt ?? source.createdAt, model: metadata?.model ?? source.model };
  if (user) {
    if (!isOwnerPrompt(text, metadata)) return null;
    const images = Array.isArray(content) ? content.flatMap(block => block.type === "image" ? [{
      mediaType: block.source.media_type as ImageAttachment["mediaType"], base64: block.source.data,
      sizeBytes: Buffer.byteLength(block.source.data, "base64"),
    }] : []) : [];
    return { ...base, type: "user", id: metadata?.messageId, queuedAt: metadata?.queuedAt,
      replyTo: metadata?.replyTo, images: images.length ? images : undefined };
  }
  if (legacy) return text ? { ...base, type: "reply" } : null;
  if (isReactionEntry(message)) {
    if (!metadata?.reaction) throw new Error("Missing reaction metadata");
    return { ...base, type: "reaction", reaction: metadata.reaction };
  }
  const sent: SentMessageInfo = metadata?.sent ? structuredClone(metadata.sent) : { route: "chat" };
  for (const image of sent.images ?? []) {
    if (image.video) image.video.path = "";
    if (image.drawing) image.drawing.path = "";
  }
  return { ...base, type: "sent", sent };
}

function mediaRefs(entries: ChatEntry[]): ImageRef[] {
  return entries.flatMap(entry => entry.type === "sent" ? entry.sent.images ?? [] : []);
}

export function exportChat(store: SqliteConversationStore, id: string): string {
  const source = store.loadRuntimeWindow(id, randomUUID(), true)?.result.conversation;
  if (!source) throw new Error(`Cannot read chat ${id}`);
  const entries: ChatEntry[] = [];
  for (const message of source.messages) {
    const entry = chatEntry(message, source);
    if (entry) entries.push(entry);
  }
  if (!entries.length) throw new Error("No owner chat messages to transfer");
  const { title, provider, model, effort, fastMode } = source;
  const json = JSON.stringify({ title, provider, model, effort, fastMode, entries,
    media: packChatMedia(mediaRefs(entries)) } satisfies ChatArchive);
  return `exocortex-chat-v1 ${digest(json)}\n${json}\n`;
}

function validateQuote(quote: MessageQuote): void {
  if (!quote || typeof quote.id !== "string" || typeof quote.excerpt !== "string"
      || !["agent", "owner"].includes(quote.author) || !Number.isSafeInteger(quote.at)) {
    throw new Error("Invalid chat quote");
  }
}

/** Rebuild from a narrow list of fields; never accept arbitrary StoredMessages. */
function restoreEntry(entry: ChatEntry): StoredMessage[] {
  if (!entry || !Number.isSafeInteger(entry.at) || typeof entry.text !== "string" || typeof entry.model !== "string") {
    throw new Error("Invalid chat entry");
  }
  const { at, model, text } = entry;
  const metadata = createMessageMetadata(at, model, { endedAt: at });
  switch (entry.type) {
    case "user": {
      if (entry.id !== undefined && typeof entry.id !== "string") throw new Error("Invalid chat message ID");
      if (entry.queuedAt !== undefined && !Number.isSafeInteger(entry.queuedAt)) throw new Error("Invalid queue time");
      if (entry.replyTo !== undefined) validateQuote(entry.replyTo);
      if (entry.images !== undefined && !Array.isArray(entry.images)) throw new Error("Invalid image list");
      for (const image of entry.images ?? []) {
        if (typeof image?.base64 !== "string") throw new Error("Invalid inline image");
        const bytes = Buffer.from(image.base64, "base64");
        const header = sniffImage(bytes);
        if (!header || header.mediaType !== image.mediaType || bytes.length !== image.sizeBytes
            || bytes.toString("base64") !== image.base64) {
          throw new Error("Invalid inline image");
        }
      }
      return [createStoredUserMessage(text, model, at, entry.images,
        { messageId: entry.id, replyTo: entry.replyTo, queuedAt: entry.queuedAt })];
    }
    case "sent": {
      const { sent } = entry;
      if (!sent || !["chat", "terminal", "phone"].includes(sent.route)
          || (sent.id !== undefined && typeof sent.id !== "string")
          || (sent.images !== undefined && !Array.isArray(sent.images))) throw new Error("Invalid sent message");
      if (sent.replyTo !== undefined) validateQuote(sent.replyTo);
      // sent_message is display-only. Replace the missing tool round with
      // plain assistant replay, folded from Chat so a reply shows just once.
      return [
        { role: "assistant", content: text || "(attachment)", metadata: { ...metadata, ownerReply: false } },
        { role: "system", content: text, metadata: { ...metadata, kind: SENT_MESSAGE_KIND, sent } },
      ];
    }
    case "reaction":
      if (typeof entry.reaction?.emoji !== "string") throw new Error("Invalid reaction");
      validateQuote(entry.reaction.target);
      return [{ role: "system", content: text, metadata: { ...metadata, kind: REACTION_KIND, reaction: entry.reaction } }];
    case "reply":
      return [{ role: "assistant", content: text, metadata: { ...metadata, ownerReply: true } }];
    default: throw new Error("Unknown chat entry");
  }
}

export function decodeChat(input: string) {
  const newline = input.indexOf("\n");
  const json = input.slice(newline + 1).trimEnd();
  if (newline < 0 || input.slice(0, newline) !== `exocortex-chat-v1 ${digest(json)}`) {
    throw new Error("Unsupported or incomplete chat archive (checksum mismatch)");
  }
  const archive: ChatArchive = JSON.parse(json);
  const { provider, model, effort, fastMode, title, entries, media } = archive;
  if (!isProviderId(provider) || typeof model !== "string" || !model || !EFFORT_LEVELS.includes(effort)
      || !isFastMode(fastMode) || typeof title !== "string" || !Array.isArray(entries) || !entries.length) {
    throw new Error("Invalid chat archive");
  }
  const messages = entries.flatMap(restoreEntry);
  restoreChatMedia(mediaRefs(entries), media);
  return { settings: { provider, model, effort, fastMode, title }, messages, count: entries.length };
}

/** The destination daemon owns creation and its workspace. This is the same
 * online replica contract as reload_store_changes: append in one transaction
 * and have the daemon invalidate its cached snapshot after commit. */
export function fillEmptyChat(store: SqliteConversationStore, id: string, messages: StoredMessage[]): void {
  const read = store.loadRuntimeWindow(id, randomUUID(), true)?.result;
  const target = read?.conversation;
  if (!read || !target || target.goal || target.subagentPolicy || target.activeContext
      || target.messages.some(message => message.role !== "system_instructions")) {
    throw new Error(`Destination ${id} is not an empty owner chat`);
  }
  // Bind the snapshot revision to this object: appendMessages checks it again
  // inside its transaction, including changes made since the IPC preflight.
  if (!store.adoptLoadedConversation(read)) throw new Error(`Destination ${id} changed`);
  const boundary = target.messages.length;
  target.messages = target.messages.concat(messages);
  target.updatedAt = Date.now();
  target.lastContextTokens = null;
  store.appendMessages(target, boundary);
}
