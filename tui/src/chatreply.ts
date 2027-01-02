/**
 * His replies (Record's r): in the history, r on a chat message (one he typed,
 * or one the agent sent him) makes the prompt's next message a reply to it.
 * The prompt's top separator carries the reply, as Record draws it
 * (`────↩ Replying: Paramount: Chapters 3 and 4.────`); Backspace at the start
 * of the prompt, or Esc in normal mode, drops it. docs/owner-chat.md.
 */

import { chatNewBelowLabel } from "./chatnewbelow";
import { waitingEntryOf } from "./chatorder";
import { activeHistorySurface } from "./historysurface";
import { voiceText, chatMessageId, isSentMessageEntry, type Message, type MessageQuote } from "./messages";
import { focusPrompt, pushSystemMessage, type RenderState } from "./state";
import { theme } from "./theme";
import { termWidth, truncateToWidth } from "./textwidth";
import { sanitizeUntrustedText } from "./terminaltext";

export interface ReplyTarget {
  /** The conversation it was chosen in: a reply never follows him to another. */
  convId: string;
  quote: MessageQuote;
}

const EXCERPT_CHARS = 200;
const BAR_SUMMARY_WIDTH = 40;
const BAR_LEADING_DASHES = 4;

/** One plain line, as the daemon quotes (owner-chat.ts quoteExcerpt). */
function excerptOf(text: string): string {
  const plain = text.replace(/\s+/g, " ").trim();
  return plain.length > EXCERPT_CHARS ? `${plain.slice(0, EXCERPT_CHARS - 1).trimEnd()}…` : plain;
}

/**
 * The chat message a rendered row belongs to: a quote of it, "pending" for his
 * message the daemon doesn't have yet (no chat id), or null for anything else.
 * One waiting in the queue is a message like any other.
 */
export function chatMessageQuote(state: Pick<RenderState, "unconfirmedSends" | "queuedMessages" | "voiceTranscript">, owner: object | undefined): MessageQuote | "pending" | null {
  if (!owner) return null;
  const waiting = waitingEntryOf(owner) ?? state.queuedMessages.find(entry => entry === owner);
  if (waiting) {
    if (waiting.automation || waiting.command) return null;
    // Voice still being written out is not sent yet.
    if (!waiting.id) return "pending";
    // The daemon gives a queued message its chat id from its queue entry (ownerChatPrompt).
    return { id: chatMessageId(waiting.id), author: "owner", excerpt: excerptOf(voiceText(waiting.text, state.voiceTranscript, "[audio]")) || (waiting.images?.length ? "(image)" : ""), at: waiting.createdAt ?? 0 };
  }
  const msg = owner as Message;
  if (msg.role === "system" && isSentMessageEntry(msg)) {
    const id = msg.metadata?.sent?.id;
    if (!id) return null;
    return { id, author: "agent", excerpt: excerptOf(msg.text) || "(attachment)", at: msg.metadata?.startedAt ?? 0 };
  }
  if (msg.role !== "user" || msg.metadata?.automation) return null;
  const id = msg.metadata?.messageId;
  if (!id) return state.unconfirmedSends.some(send => send.message === msg) ? "pending" : null;
  return { id, author: "owner", excerpt: excerptOf(voiceText(msg.text, state.voiceTranscript, "[audio]")) || (msg.images?.length ? "(image)" : ""), at: msg.metadata?.startedAt ?? 0 };
}

/** The quote of the chat message with id `id`, waiting in the queue or in the loaded history (a queued reply's), newest first. */
export function quoteForChatId(state: Pick<RenderState, "unconfirmedSends" | "queuedMessages" | "messages" | "convId">, id: string): MessageQuote | null {
  // Even the opening suffix can quote a much older message. Check its
  // id before collapsing the whitespace of an entire pasted message.
  for (const entry of state.queuedMessages) {
    if (entry.convId !== state.convId || !entry.id || chatMessageId(entry.id) !== id) continue;
    const quote = chatMessageQuote(state, entry);
    if (quote && quote !== "pending" && quote.id === id) return quote;
  }
  for (let index = state.messages.length - 1; index >= 0; index--) {
    const msg = state.messages[index]!;
    const candidate = msg.role === "user" ? msg.metadata?.messageId : msg.metadata?.sent?.id;
    if (candidate !== id) continue;
    const quote = chatMessageQuote(state, msg);
    if (quote && quote !== "pending" && quote.id === id) return quote;
  }
  return null;
}

/** What his waiting reply quotes; the message may be on a page not loaded yet. */
export function waitingQuote(state: RenderState, entry: { replyTo?: string; replyQuote?: MessageQuote }): MessageQuote | null {
  const id = entry.replyTo;
  if (!id) return null;
  return quoteForChatId(state, id)
    ?? (entry.replyQuote?.id === id ? entry.replyQuote : { id, author: "agent", excerpt: "", at: 0 });
}

/** r in the history: reply to the chat message under the cursor. Whether r was taken. */
export function startReplyAtHistoryCursor(state: RenderState): boolean {
  if (!state.convId) return false;
  const surface = activeHistorySurface(state);
  const quote = chatMessageQuote(state, surface.lineAnchors[surface.cursor.row]?.owner);
  if (!quote) return false;
  if (quote === "pending") {
    pushSystemMessage(state, "That message isn't sent yet.", "warning");
    return true;
  }
  state.replyTarget = { convId: state.convId, quote };
  focusPrompt(state);
  return true;
}

/** The reply the open conversation's prompt carries, if any. */
export function currentReplyTarget(state: Pick<RenderState, "replyTarget" | "convId">): ReplyTarget | null {
  return state.replyTarget && state.replyTarget.convId === state.convId ? state.replyTarget : null;
}

/** Drop the open conversation's reply. Whether there was one. */
export function clearReplyTarget(state: RenderState): boolean {
  if (!currentReplyTarget(state)) return false;
  state.replyTarget = null;
  return true;
}

/** Sending: the reply goes with this message and no further. */
export function takeReplyTarget(state: RenderState): MessageQuote | undefined {
  const target = currentReplyTarget(state);
  if (!target) return undefined;
  state.replyTarget = null;
  return target.quote;
}

function agentName(state: Pick<RenderState, "convId" | "sidebar">): string {
  return state.sidebar.conversations.find(conv => conv.id === state.convId)?.title?.trim() || "agent";
}

/** The separator above the prompt: with a reply, Record's bar in it; with messages below (chatnewbelow.ts), their count. */
export function renderPromptSeparator(state: RenderState, width: number, color: string): string {
  const safeWidth = Math.max(0, width);
  const below = chatNewBelowLabel(state);
  // The label with a space and at least one dash on either side.
  const belowWidth = below ? termWidth(below) + 4 : 0;
  const reply = replyBar(state, safeWidth - belowWidth, color) ?? replyBar(state, safeWidth, color);
  const used = reply?.width ?? 0;
  let end = "─".repeat(safeWidth - used);
  if (below && used + belowWidth <= safeWidth) {
    const label = termWidth(below) + 2;
    const at = Math.max(used + 1, Math.floor((safeWidth - label) / 2));
    end = `${"─".repeat(at - used)} ${theme.reset}${theme.accent}${below}${theme.reset}${color} ${"─".repeat(safeWidth - at - label)}`;
  }
  return `${color}${reply?.text ?? ""}${end}${theme.reset}`;
}

/** The dashes before the reply bar and the bar, then the separator's `color` again; null without a reply or room for it. */
function replyBar(state: RenderState, width: number, color: string): { text: string; width: number } | null {
  const target = currentReplyTarget(state);
  if (!target) return null;
  const { quote } = target;
  const name = quote.author === "owner" ? "you" : agentName(state);
  const nameColor = quote.author === "owner" ? theme.accent : theme.text;
  const head = `↩ Replying: ${name}: `;
  const room = width - BAR_LEADING_DASHES - 1 - termWidth(head);
  if (room < 0) return null;
  const words = sanitizeUntrustedText(quote.excerpt.replace(/\s+/g, " ").trim()) || "(earlier message)";
  const summary = truncateToWidth(words, Math.min(BAR_SUMMARY_WIDTH, room));
  return {
    text: `${"─".repeat(BAR_LEADING_DASHES)}${theme.muted}↩ Replying: ${nameColor}${name}: ${theme.text}${summary}${theme.reset}${color}`,
    width: BAR_LEADING_DASHES + termWidth(head + summary),
  };
}
