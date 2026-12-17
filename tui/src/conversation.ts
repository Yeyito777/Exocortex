/**
 * Conversation rendering — message flow and line anchoring.
 *
 * Turns the message list + pendingAI into display lines while preserving stable
 * anchors for viewport/cursor behavior. Block-level styling and wrapping live
 * in blockrenderer.ts.
 */

import { CONTEXT_COMPACTION_FINISHED_KIND, FOLDER_AGENTS_NOTICE_KIND, combineMessageMetadata, exoMessageOf, isReactionEntry, isSentMessageEntry, type MessageQuote, convDisplayName, ownerRelayedText, type Block, type ImageAttachment, type Message, type MessageMetadata, type UserMessageAutomation } from "./messages";
import {
  fitImageBox,
  historyImageLimits,
  inlineImageCellSize,
  inlineImageGeneration,
  inlineImagesActive,
  layoutInlineImageStrip,
  renderInlineImage,
  renderInlineImageStrip,
  sourceFromAttachment,
  sourceFromRef,
  type InlineImageHit,
  type InlineImageSource,
  type VideoCaptionSlot,
} from "./inlineimages";
import { chatViewActive, focusedConversation, isActiveConversationLoading, isStreaming, type RenderState } from "./state";
import { conversationById } from "./sidebar/state";
import { formatChatTime, formatDividerDate, formatDuration, formatFinishTime, localDayKey, renderChatMetadata, renderMetadata } from "./metadata";
import { activeDurableSleepAssistant, inlineSleepMetadataEndedAt } from "./durable-sleep-metadata";
import { liveChronoCalls, liveChronoProgressTexts } from "./chronocalls";
import { inlineLongSleepStartedAt } from "./taskvisibility";
import { theme } from "./theme";
import { DEFAULT_BUBBLE_SIDE, type BubbleSide } from "./chatbubbles";
import {
  renderBlockCached,
  renderSystemMessage,
  renderUserMessageCached,
  USER_BUBBLE_MARGIN,
  userBubbleMaxWidth,
  userMessageFlowMetadataCached,
  type UserMessageFlowDocument,
  type UserMessageFlowCursor,
  type UserMessageRowText,
} from "./blockrenderer";
import { isVisuallyBlankLine, sanitizeUntrustedText } from "./terminaltext";
import { agentSendTitle, automationLabel, liveTurnAwaitsOwner, noOwnerWords, type AgentChatInput, notificationProvenance, ownerWaitingSince, notificationSource, ownerRelay, ownerWords, parentPromptLabel, planHistory, type HistoryPlan, type PendingPlan } from "./turncollapse";

const COMPACTION_SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const COMPACTION_SPINNER_INTERVAL_MS = 80;

/** Whether the live turn shows its Working row (and so a turning spinner). */
export function workingRowVisible(state: RenderState): boolean {
  return state.pendingAI !== null && isStreaming(state) && !state.showTurnWork && !state.showToolOutput
    && state.pendingAI.metadata?.startedAt !== state.suppressPendingAIMetadataStartedAt
    // The chat shows nothing of a quiet turn, unless his queued message waits on it.
    && (!chatViewActive(state) || ((liveTurnAwaitsOwner(state.messages, !state.historyHasOlder) || ownerQueuedHere(state)) && !chatTurnSleepsInline(state)));
}

/**
 * His own message queued in the open conversation while it works: the chat
 * shows the Working row from the moment he sends it, not only once the turn
 * takes it (a quiet turn otherwise shows nothing).
 */
function ownerQueuedHere(state: RenderState): boolean {
  return state.convId !== null && state.queuedMessages.some(qm => qm.convId === state.convId && ownerWords(qm.text, qm.automation));
}

export function compactionSpinnerText(startedAt: number, now = Date.now()): string {
  const frameIndex = Math.max(0, Math.floor((now - startedAt) / COMPACTION_SPINNER_INTERVAL_MS));
  return `${COMPACTION_SPINNER_FRAMES[frameIndex % COMPACTION_SPINNER_FRAMES.length]} Compacting...`;
}

/** `⠋ Waiting for connection… 3m 12s` while a turn waits out a network outage. */
export function connectionWaitSpinnerText(startedAt: number, now = Date.now()): string {
  const elapsed = Math.max(0, now - startedAt);
  const frameIndex = Math.floor(elapsed / COMPACTION_SPINNER_INTERVAL_MS);
  return `${COMPACTION_SPINNER_FRAMES[frameIndex % COMPACTION_SPINNER_FRAMES.length]} Waiting for connection… ${formatDuration(elapsed)}`;
}

/** Briefly hide automatic paging above a short, readable chat. */
export const CHAT_HISTORY_LOADING_DELAY_MS = 500;

export function showOlderHistoryProgress(state: RenderState, now = Date.now()): boolean {
  if (!state.historyLoadingOlder) return false;
  if (state.pendingHistoryNavigation !== null || !chatViewActive(state)) return true;
  // Inserting an offscreen row looks like new output to scroll pinning.
  // Wait until the reader reaches the edge, then keep the row until the
  // page replaces it so scrolling back down doesn't shift the text either.
  if (state.historyLineAnchors[0]?.segment === "history_loading") return true;
  if (state.layout.totalLines > state.layout.messageAreaHeight + state.scrollOffset) return false;
  return state.scrollOffset > 0 || now - (state.historyLoadingStartedAt ?? now) >= CHAT_HISTORY_LOADING_DELAY_MS;
}

export function historyLoadingSpinnerText(startedAt: number, now = Date.now()): string {
  const frameIndex = Math.max(0, Math.floor((now - startedAt) / COMPACTION_SPINNER_INTERVAL_MS));
  return `${COMPACTION_SPINNER_FRAMES[frameIndex % COMPACTION_SPINNER_FRAMES.length]} Loading...`;
}

/** A right-aligned label in the error colour: a chat message that was not delivered. */
/** A label under a bubble, at its outer edge: right-aligned, or at the left margin for his bubbles on the left. */
function edgeLabelPadding(text: string, width: number, side: BubbleSide): string {
  return " ".repeat(side === "left" ? USER_BUBBLE_MARGIN : Math.max(0, width - termWidth(text)));
}

function edgeErrorLabel(label: string, availableWidth: number, side: BubbleSide = "right"): string {
  const width = Math.max(1, availableWidth - 3);
  const text = truncateToWidth(sanitizeUntrustedText(label).replace(/[\r\n\t]/g, " "), width - (side === "left" ? USER_BUBBLE_MARGIN : 0));
  return `${edgeLabelPadding(text, width, side)}${theme.error}${text}${theme.reset}`;
}

function edgeProvenanceLabel(label: string, availableWidth: number, side: BubbleSide = "right"): string {
  // These are single terminal rows, not wrapped message content. Overflow can
  // autowrap into the next sidebar row, which retained-frame diffing may skip.
  const width = Math.max(1, availableWidth - 3);
  const text = truncateToWidth(sanitizeUntrustedText(label).replace(/[\r\n\t]/g, " "), width - (side === "left" ? USER_BUBBLE_MARGIN : 0));
  return `${edgeLabelPadding(text, width, side)}${theme.muted}${theme.italic}${text}${theme.reset}`;
}

/** WhatsApp's command word in front of his relayed words: how he addressed the agent, not what he said. */
const RELAY_COMMAND = /^\/ai(?:\s+|$)/i;

/** His relayed words as his bubble shows them: without the `/ai` he typed to address the agent. */
function relayBubbleText(text: string): string {
  const words = text.replace(RELAY_COMMAND, "");
  return words.trim() ? words : text;
}

/**
 * Where his relayed message came from: `via Discord/paramount | DM`, or, from a
 * chat with others in it, the app and that chat (`via WhatsApp | Mom`) rather
 * than the notification source's name. The chat is the notification's first
 * line (`Mom [chat:…]`). Its parts are set apart with `|`, like the metadata
 * row under the reply.
 */
function relayProvenance(text: string, source: string): string {
  const [app, kind, ...rest] = source.split(" · ");
  const chat = /^[^\n]*\n([^\n[]+?)[ \t]*\[(?:chat|ch):[^\]\n]*\][ \t]*(?:\n|$)/.exec(text)?.[1]?.trim();
  const parts = chat && kind && !/\bDM$/.test(kind) ? [app, chat] : [app, kind, ...rest];
  return `via ${parts.filter(Boolean).join(" | ")}`;
}

/** The line under a folder agents notice shown in full (Ctrl+I). */
const FOLDER_AGENTS_PROVENANCE = "⚙ Agents in this folder";

function automationProvenance(automation: UserMessageAutomation | undefined): string | null {
  return automation ? `⚙ ${automationLabel(automation)}` : null;
}


/** Build the muted markdown-style completion divider, ending at the screen midpoint. */
export function compactionFinishedDivider(availableWidth: number): string {
  const maxWidth = Math.max(1, availableWidth - 2); // two-space assistant indent
  const prefix = "─── Compaction finished ";
  if (maxWidth <= prefix.length) return prefix.slice(0, maxWidth);

  const minimumWidth = prefix.length + 3;
  const midpointWidth = Math.max(1, Math.floor(availableWidth / 2) - 2);
  const dividerWidth = Math.min(maxWidth, Math.max(minimumWidth, midpointWidth));
  return prefix + "─".repeat(dividerWidth - prefix.length);
}
import { termWidth, truncateToWidth, visibleLength } from "./textwidth";
import type { WrapCopyLine, WrapImage, WrapResult } from "./textwrap";
import { mathImageLayout, type HistoryImageLayout } from "./historyimages";
import { mathImageGeneration } from "./mathimages";
import type { LinkSpan } from "./links";
import { chatDisplayOrder, ownerSentAt, sendsAfterQueued } from "./chatorder";
import { isDeliveringQueuedMessage, isNewConversationQueuedMessage, queuedMessagesInDisplayOrder, queueTimingLabel } from "./queue";
import { FAILED_SEND_KIND, failedSendFor, isOfflineSend } from "./sendecho";
import { quoteForChatId } from "./chatreply";
import { isPendingAuthEcho } from "./pendingauth";

export { wordWrap, type WrapResult } from "./textwrap";

/**
 * Whether a user message at `index` needs a blank line above it. Only the top of
 * the transcript, or a block that already ends in its own margin, goes without.
 * A paged window can open mid-turn, so this asks what precedes the message
 * rather than whether an earlier user message happens to be loaded.
 */
function userMessageNeedsTopMargin(messages: Message[], index: number): boolean {
  for (let i = index - 1; i >= 0; i--) {
    // Instructions render no rows, so only what precedes them counts.
    if (messages[i].role !== "system_instructions") return true;
  }
  return false;
}

function isTerminalStreamNotice(msg: Message | undefined): boolean {
  return msg?.role === "system" && (msg.text.startsWith("✗") || msg.color === theme.error);
}

const MAX_SUMMARY_METADATA_SPAN_MS = 48 * 60 * 60 * 1000;
const MAX_ASSISTANT_SEGMENT_IDLE_GAP_MS = 2 * 60 * 60 * 1000;

function hasSummaryText(msg: Message): boolean {
  return msg.role === "assistant"
    && msg.blocks.some((block) => block.type === "text" && block.text.startsWith("[Summary"));
}

function metadataForDisplayAggregation(msg: Message): MessageMetadata | null {
  if (msg.role !== "assistant" || !msg.metadata) return null;

  // Older compaction code could collapse multiple real-user-bounded work
  // sessions into a single summary metadata span. That makes idle days render as
  // assistant work (for example a 4-day summary for a couple hours of activity).
  // Future summaries preserve only the final user-bounded segment; defensively
  // ignore already-persisted overbroad summary metadata until we have a richer
  // multi-segment metadata model.
  const spanMs = msg.metadata.endedAt == null ? 0 : msg.metadata.endedAt - msg.metadata.startedAt;
  if (msg.metadata.workTimerStartedAt === undefined && spanMs > MAX_SUMMARY_METADATA_SPAN_MS && hasSummaryText(msg)) return null;

  return msg.metadata;
}

function combineSegmentMetadata(
  current: MessageMetadata | null,
  next: MessageMetadata | null | undefined,
): MessageMetadata | null {
  if (!current || !next) return combineMessageMetadata(current, next);

  const currentEnd = current.endedAt ?? current.startedAt;
  const nextEnd = next.endedAt ?? next.startedAt;
  const gap = next.startedAt > currentEnd
    ? next.startedAt - currentEnd
    : current.startedAt > nextEnd
      ? current.startedAt - nextEnd
      : 0;
  if (gap > MAX_ASSISTANT_SEGMENT_IDLE_GAP_MS) return { ...next };

  return combineMessageMetadata(current, next);
}

function assistantRunMetadata(messages: Message[], endIndex: number): MessageMetadata | null {
  let startIndex = endIndex;
  while (startIndex > 0 && messages[startIndex - 1]?.role === "assistant") startIndex--;

  let metadata: MessageMetadata | null = null;
  for (let i = startIndex; i <= endIndex; i++) {
    const msg = messages[i];
    if (msg?.role === "assistant") metadata = combineSegmentMetadata(metadata, metadataForDisplayAggregation(msg));
  }
  return metadata;
}

function pendingAssistantRunMetadata(state: RenderState): MessageMetadata | null {
  let metadata = state.pendingAI?.metadata ? { ...state.pendingAI.metadata } : null;
  for (let i = state.messages.length - 1; i >= 0; i--) {
    const msg = state.messages[i];
    if (msg.role !== "assistant") break;
      metadata = combineSegmentMetadata(metadataForDisplayAggregation(msg), metadata);
  }
  return metadata;
}

function isRealUserMessage(msg: Message): boolean {
  return msg.role === "user" && msg.metadata?.system !== true;
}

function isAssistantMetadataBoundary(msg: Message): boolean {
  // A replay is a fresh request even though it has no new user message. The
  // terminal notice is its only durable boundary from the interrupted request;
  // crossing it would charge the idle time before /replay as active model time.
  return isRealUserMessage(msg) || isTerminalStreamNotice(msg);
}

function assistantSegmentMetadata(messages: Message[], endIndex: number): MessageMetadata | null {
  const current = messages[endIndex];
  if (current?.role !== "assistant") return null;

  let startIndex = endIndex;
  while (startIndex > 0 && !isAssistantMetadataBoundary(messages[startIndex - 1])) startIndex--;

  let metadata: MessageMetadata | null = null;
  for (let i = startIndex; i <= endIndex; i++) {
    const msg = messages[i];
    if (msg.role === "assistant") metadata = combineSegmentMetadata(metadata, metadataForDisplayAggregation(msg));
  }
  return metadata;
}

function pendingAssistantSegmentMetadata(state: RenderState): MessageMetadata | null {
  if (!state.pendingAI) return null;

  let startIndex = state.messages.length;
  while (startIndex > 0 && !isAssistantMetadataBoundary(state.messages[startIndex - 1])) startIndex--;

  let metadata: MessageMetadata | null = null;
  for (let i = startIndex; i < state.messages.length; i++) {
    const msg = state.messages[i];
    if (msg.role === "assistant") metadata = combineSegmentMetadata(metadata, metadataForDisplayAggregation(msg));
  }
  return combineSegmentMetadata(metadata, state.pendingAI.metadata);
}

/**
 * `⠹ Working · 7 tool calls` above the in-progress turn's latest step. The
 * spinner turns at the loading spinners' rate (main.ts ticks the frame while
 * it shows); the frame diff rewrites only the rows that changed.
 */
function workingRow(metadata: MessageMetadata | null, pending: PendingPlan, now = Date.now()): string {
  const startedAt = metadata?.workTimerStartedAt ?? metadata?.startedAt ?? now;
  const frame = COMPACTION_SPINNER_FRAMES[Math.max(0, Math.floor((now - startedAt) / COMPACTION_SPINNER_INTERVAL_MS)) % COMPACTION_SPINNER_FRAMES.length];
  const work = pending.summary ? ` · ${pending.summary}` : "";
  return `  ${theme.accent}${frame}${theme.reset} ${theme.muted}Working${work}${theme.reset}`;
}

/** Whether the turn `metadata` began with the prompt just before it (not a replay or a resumed run). */
function hasOwnPrompt(messages: readonly Message[], before: number, metadata: MessageMetadata): boolean {
  for (let i = before - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (isRealUserMessage(msg)) return msg.metadata?.startedAt === metadata.startedAt;
  }
  return false;
}

/**
 * Where the chat counts a turn's time from (docs/owner-chat.md): how long he
 * waited, from his oldest message it answers, or the turn's start when that is
 * later (it waited in the queue). A turn a daemon restart replayed has no start
 * of its own, so it counts from his message. A turn answering nothing of his
 * keeps its own start, or a replay its work timer.
 */
function chatTurnMetadata(messages: Message[], before: number, metadata: MessageMetadata | null): MessageMetadata | null {
  if (!metadata) return metadata;
  const ownPrompt = hasOwnPrompt(messages, before, metadata);
  const since = ownerWaitingSince(messages, before, metadata.startedAt);
  if (since !== null) return { ...metadata, startedAt: ownPrompt ? Math.max(since, metadata.startedAt) : since };
  if (ownPrompt || metadata.workTimerStartedAt === undefined || metadata.workTimerStartedAt >= metadata.startedAt) return metadata;
  return { ...metadata, startedAt: metadata.workTimerStartedAt };
}

/**
 * The chat view's working row for a reply on its way: `⠋ Working · 16s`
 * (since his message), `⠋ Working · retrying · 16s` while it waits to retry.
 */
function chatWorkingRow(metadata: MessageMetadata | null, now = Date.now(), retrying = false): string {
  const startedAt = metadata?.startedAt ?? now;
  const frame = COMPACTION_SPINNER_FRAMES[Math.max(0, Math.floor((now - startedAt) / COMPACTION_SPINNER_INTERVAL_MS)) % COMPACTION_SPINNER_FRAMES.length];
  return `  ${theme.accent}${frame}${theme.reset} ${theme.muted}Working · ${retrying ? "retrying · " : ""}${formatDuration(Math.max(0, now - startedAt))}${theme.reset}`;
}

/**
 * Whether the live turn waits to retry a failed request: its newest entry is
 * the retry notice (`⟳ …`, folded in the chat) and nothing of the next attempt
 * has come in yet.
 */
function chatRetrying(state: RenderState): boolean {
  const last = state.messages[state.messages.length - 1];
  return last?.role === "system" && last.text.startsWith("⟳ ") && (state.pendingAI?.blocks.length ?? 0) === 0;
}

/**
 * Whether his live turn is asleep inside a long Chrono call (Claude Code
 * sleeping inside the call). The chat view shows no row for it, as for a
 * turn suspended in one: the sidebar's sleeping marker covers both.
 */
function chatTurnSleepsInline(state: RenderState): boolean {
  const conversation = focusedConversation(state);
  return !!conversation && state.pendingAI !== null && inlineLongSleepStartedAt(conversation) !== null;
}

/** Chrome rows (the Working row): yanks and copies skip them. */
const DISPLAY_ONLY_ROW: WrapCopyLine = { text: "", displayStart: 0, skip: true };

// ── Message boundary tracking ───────────────────────────────────────

/** Row range for a single message in the rendered history lines. */
export interface MessageBound {
  /** Message role backing this rendered range. */
  role: Message["role"];
  /** First line index (inclusive). */
  start: number;
  /** Last line index (exclusive). */
  end: number;
  /** Start of primary content (inclusive), after margins. */
  contentStart: number;
  /** End of primary content (exclusive), before metadata/padding. im uses this. */
  contentEnd: number;
}

export type RenderLineSegment =
  | "assistant_block"
  | "assistant_image"
  | "assistant_metadata"
  | "compaction_finished"
  | "compaction_margin_bottom"
  | "compaction_margin_top"
  | "compaction_spinner"
  | "day_margin"
  | "day_separator"
  | "connection_wait_margin_top"
  | "connection_wait_spinner"
  | "history_loading"
  | "conversation_loading"
  | "queued_content"
  | "queued_label"
  | "queued_margin_top"
  | "streaming_tail"
  | "sent_margin_bottom"
  | "sent_margin_top"
  | "sent_message"
  | "sent_metadata"
  | "agent_message"
  | "agent_message_label"
  | "chat_notice"
  | "sent_quote"
  | "reply_quote"
  | "reaction_chip"
  | "system_message"
  | "automation_label"
  | "turn_working"
  | "user_content"
  | "user_image"
  | "user_margin_bottom"
  | "user_margin_top";

export interface RenderLineAnchor {
  /** Clickable ranges in this rendered row, retained with cached row metadata. */
  links?: LinkSpan[];
  /** Stable owner identity for this rendered segment (message/block/queued item). */
  owner: object;
  /** Segment within the owner (content, metadata, margins, etc). */
  segment: RenderLineSegment;
  /** Logical line index within the segment (increments on hard newlines / semantic rows). */
  index: number;
  /** Wrapped visual row within that logical line (0 for the first row). */
  subIndex: number;
  /** A queued row drawn dimmed (still waiting): a re-wrapped copy keeps the dim. */
  muted?: true;
  /** Width-independent source range for semantic user/queued text rows. */
  userFlowDocument?: UserMessageFlowDocument;
  userFlowStart?: UserMessageFlowCursor;
  userFlowEnd?: UserMessageFlowCursor;
  /** Where this row's text sits in its plain line. */
  userFlowText?: UserMessageRowText;
  /** Images covering this row (several side by side in a strip, or display math), and which of their rows this is. */
  images?: Array<{ layout: HistoryImageLayout; row: number }>;
  /** Columns where Enter or a click on this row (a thumbnail, a strip's `› +N`) opens an image. */
  openImages?: InlineImageHit[];
  /** A videos' caption row: where each caption sits. */
  videoCaptions?: VideoCaptionSlot[];
  /** A day divider's date: used to clip the rule beside the Tasks panel (dayDivider). */
  divider?: string;
  /** His bubble (or what hangs on it) at the left (/chat-bubbles left): it keeps its column beside the Tasks panel. */
  bubbleLeft?: true;
}

/** An image to draw in history, with the object that owns its placement. */
interface HistoryImage {
  source: InlineImageSource;
  owner: object;
  index: number;
}

/** Images the attach tool added to these assistant blocks, in call order. */
export function attachedImages(blocks: readonly Block[]): HistoryImage[] {
  const images: HistoryImage[] = [];
  for (const block of blocks) {
    if (block.type !== "tool_result" || !block.images?.length) continue;
    block.images.forEach((ref, index) => images.push({ source: sourceFromRef(ref), owner: block, index }));
  }
  return images;
}

/** A sent message's text as an assistant text block, one per entry so its rows stay cached. */
const sentTextBlocks = new WeakMap<object, { text: string; block: Block }>();
function sentTextBlock(msg: { text: string }): Block {
  const cached = sentTextBlocks.get(msg);
  if (cached && cached.text === msg.text) return cached.block;
  const block: Block = { type: "text", text: msg.text };
  sentTextBlocks.set(msg, { text: msg.text, block });
  return block;
}

/** An agent message's text as an assistant text block (a prompt's body without its header, or an entry's text), kept while the text is. */
const agentTextBlocks = new WeakMap<object, { text: string; block: Block }>();
function agentTextBlock(owner: object, text: string): Block {
  const cached = agentTextBlocks.get(owner);
  if (cached && cached.text === text) return cached.block;
  const block: Block = { type: "text", text };
  agentTextBlocks.set(owner, { text, block });
  return block;
}

/**
 * The agent's reactions to his messages (react_to_message), by the message's
 * chat id: the newest wins, as a second reaction replaces the first.
 */
function chatReactions(messages: readonly Message[]): Map<string, string> {
  const reactions = new Map<string, string>();
  for (const msg of messages) {
    const reaction = msg.role === "system" && isReactionEntry(msg) ? msg.metadata?.reaction : undefined;
    if (reaction) reactions.set(reaction.target.id, reaction.emoji);
  }
  return reactions;
}

/** His message's chat id: the one the daemon gave a message he typed. */
function chatIdOf(msg: Message): string | null {
  if (msg.role !== "user") return null;
  return msg.metadata?.messageId ?? null;
}

/** One plain line of a quoted message: markdown marks and newlines out. */
function plainExcerpt(text: string): string {
  return text
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|`+|~~)/g, "")
    .replace(/^\s*(#{1,6}|>|[-*+])\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The quote row above a reply: `▎ <excerpt…>`, the bar in the quoted author's
 * colour. Chats are one-to-one, so no name is written: the bar's colour says
 * whose it is (his accent, the agent's muted). An agent's (reply_to) starts at
 * the left; his own (r in the history) ends at his bubble's right edge, `right`
 * (none when his bubbles sit at the left: it starts at their edge).
 */
function quoteRow(quote: MessageQuote, width: number, right?: number): string {
  const bar = quote.author === "owner" ? theme.accent : theme.muted;
  // Within a bubble's width, as messaging apps keep a quote inside the reply.
  const room = Math.max(1, userBubbleMaxWidth(width) - termWidth("▎ "));
  const excerpt = truncateToWidth(sanitizeUntrustedText(plainExcerpt(quote.excerpt)) || "(earlier message)", room);
  const indent = right === undefined ? 2 : Math.max(2, right - termWidth(`▎ ${excerpt}`));
  return `${" ".repeat(indent)}${bar}▎${theme.reset}${theme.muted} ${excerpt}${theme.reset}`;
}

/** The agent's reaction under his bubble: the bare emoji, no background, at the bubble's outer edge. */
function reactionChip(emoji: string, bubble: readonly string[], side: BubbleSide): string {
  const right = Math.max(0, ...bubble.map(line => visibleLength(line)));
  // Its base emoji: terminals draw a skin tone as a separate swatch.
  const chip = ` ${emoji.replace(/[\u{1F3FB}-\u{1F3FF}]/gu, "") || emoji} `;
  const pad = side === "left" ? USER_BUBBLE_MARGIN : Math.max(2, right - termWidth(chip));
  return `${" ".repeat(pad)}${chip}`;
}

/** The files sent with a message (send_user_message attachments). */
function sentImages(msg: { metadata: MessageMetadata | null }): HistoryImage[] {
  return (msg.metadata?.sent?.images ?? []).map((ref, index) => ({ source: sourceFromRef(ref), owner: msg, index }));
}

/**
 * When a sent message's turn started working: the earliest start of the agent's
 * messages before it, back to the prompt that started the turn (or that prompt's
 * time when nothing of the agent's is in yet). Null when the history doesn't say.
 */
export function sentWorkStartedAt(messages: readonly Message[], index: number): number | null {
  let start: number | null = null;
  for (let at = index - 1; at >= 0; at--) {
    const msg = messages[at]!;
    if (msg.role === "user") return start ?? msg.metadata?.startedAt ?? null;
    if (msg.role !== "assistant" || !msg.metadata) continue;
    const from = msg.metadata.startedAt;
    if (start === null || from < start) start = from;
  }
  return start;
}

/**
 * When a message shows in the chat, for its day row: his and sent messages by
 * when they were sent, a reply by its clock (the end of its run of the agent's
 * messages). Null when the history doesn't say.
 */
/** Older history exists that is not loaded: the loaded window's first message is not the transcript's. */
export function olderHistoryUnloaded(state: Pick<RenderState, "historyHasOlder" | "historyStartIndex" | "historyStartBlockIndex">): boolean {
  return state.historyHasOlder && (state.historyStartIndex > 0 || state.historyStartBlockIndex > 0);
}

function chatMessageTime(messages: readonly Message[], index: number): number | null {
  const msg = messages[index]!;
  if (msg.role === "user") return ownerSentAt(msg);
  if (msg.role !== "assistant") return msg.metadata?.startedAt ?? null;
  let at: number | null = null;
  for (let i = index; i < messages.length && messages[i]!.role === "assistant"; i++) {
    const metadata = messages[i]!.metadata;
    if (metadata) at = metadata.endedAt ?? metadata.startedAt;
  }
  return at;
}

/** Discord's grouping window: a message joins the one before it within 7 minutes. */
export const CHAT_GROUP_WINDOW_MS = 7 * 60_000;

/** How a message takes part in the chat's message groups. */
type ChatGroupRole =
  | { kind: "member"; side: "owner" | "agent"; at: number | null; opensGroup: boolean; quote: string | null }
  /** A row that is not a member (an error, a relay): it ends any group. */
  | { kind: "break" }
  /** No rows (folded quiet work, a reaction): a group runs across it. */
  | { kind: "none" };

export interface ChatGroups {
  /** By message index from the window's start: it stacks under the group member before it. */
  joinsPrev: boolean[];
  /** By message index from the window's start: the next member joins the group running here. */
  continues: boolean[];
  /** By message index from the window's start: it quotes what the group member before it quotes, so its quote row is left off. */
  repeatsQuote: boolean[];
  /** His queued bubbles at the bottom, in display order. */
  queued: Array<{ prev: boolean; next: boolean; repeatsQuote: boolean }>;
}

/**
 * The chat view's message groups, as Discord's (docs/owner-chat.md): his
 * bubbles in a row, or the agent's messages in a row, each at most 7 minutes
 * after the one before on the same local day, with nothing shown between but
 * folded work. A message with a reply quote starts a group, unless it quotes
 * what the member before it quotes: then it joins, and its quote row is left
 * off (one quote over a run of replies to one message); a bubble with a
 * line under it (a relay's source, `sending…`) is a group of one; an error or
 * notice row ends one, as does his message from another channel even when the
 * chat folds it away. Owner bubbles stack directly. Agent messages keep a
 * blank row between them and share the final info line.
 */
export function chatGroups(
  messages: readonly Message[],
  start: number,
  plan: HistoryPlan,
  queued: ReadonlyArray<{ createdAt?: number; text: string; automation?: UserMessageAutomation; optimistic?: boolean; replyTo?: string } | { sent: Message }>,
  durableSleepAssistant: Message | null,
  state: Pick<RenderState, "unconfirmedSends" | "pendingAuthQueue" | "daemonLinkDown">,
): ChatGroups {
  const roles: ChatGroupRole[] = [];
  for (let index = start; index < messages.length; index++) {
    const msg = messages[index]!;
    const messagePlan = plan.messages[index - start];
    if (msg.role === "user" && ownerRelay(msg) !== null) {
      // His message from another channel, shown or folded away: the agent's messages either side of it are two exchanges.
      roles.push({ kind: "break" });
    } else if (messagePlan?.kind === "hidden" || messagePlan?.kind === "merged" || msg.role === "system_instructions") {
      roles.push({ kind: "none" });
    } else if (msg.role === "user") {
      const plain = messagePlan === null || messagePlan === undefined;
      const labelled = !plain || ownerRelay(msg) !== null || !ownerWords(msg.text, msg.metadata?.automation)
        || automationProvenance(msg.metadata?.automation) !== null
        || isOfflineSend(state, msg) || isPendingAuthEcho(state, msg);
      roles.push(labelled ? { kind: "break" } : {
        kind: "member", side: "owner", at: ownerSentAt(msg), opensGroup: Boolean(msg.metadata?.replyTo), quote: msg.metadata?.replyTo?.id ?? null,
      });
    } else if (msg.role === "assistant") {
      const hidden = messagePlan?.kind === "assistant" ? messagePlan.hidden : null;
      const shows = msg.blocks.some((_, blockIndex) => !hidden?.[blockIndex]);
      roles.push(msg === durableSleepAssistant ? { kind: "break" }
        : !shows ? { kind: "none" }
        : { kind: "member", side: "agent", at: chatMessageTime(messages, index), opensGroup: false, quote: null });
    } else if (msg.role === "system" && isSentMessageEntry(msg)) {
      roles.push({ kind: "member", side: "agent", at: msg.metadata?.startedAt ?? null, opensGroup: Boolean(msg.metadata?.sent?.replyTo), quote: msg.metadata?.sent?.replyTo?.id ?? null });
    } else if (msg.role === "system" && isReactionEntry(msg)) {
      roles.push({ kind: "none" });
    } else {
      roles.push({ kind: "break" });
    }
  }
  for (const qm of queued) {
    if ("sent" in qm) {
      // The agent's message that waits for his queued ones (chatorder.ts sendsAfterQueued).
      roles.push(isSentMessageEntry(qm.sent)
        ? { kind: "member", side: "agent", at: qm.sent.metadata?.startedAt ?? null, opensGroup: Boolean(qm.sent.metadata?.sent?.replyTo), quote: qm.sent.metadata?.sent?.replyTo?.id ?? null }
        : { kind: "break" });
      continue;
    }
    roles.push(state.daemonLinkDown && qm.optimistic ? { kind: "break" } : {
      kind: "member", side: "owner", at: typeof qm.createdAt === "number" ? qm.createdAt : null, opensGroup: Boolean(qm.replyTo), quote: qm.replyTo ?? null,
    });
  }

  const joins: boolean[] = new Array(roles.length).fill(false);
  const continues: boolean[] = new Array(roles.length).fill(false);
  const repeats: boolean[] = new Array(roles.length).fill(false);
  /** The last member seen, while no break followed it. */
  let last: { index: number; side: "owner" | "agent"; at: number; quote: string | null } | null = null;
  for (let index = 0; index < roles.length; index++) {
    const role = roles[index]!;
    if (role.kind === "none") continue;
    if (role.kind === "break") { last = null; continue; }
    const at = role.at;
    const sameQuote = role.quote !== null && role.quote === last?.quote;
    const joined = last !== null && at !== null && (!role.opensGroup || sameQuote) && role.side === last.side
      && at - last.at <= CHAT_GROUP_WINDOW_MS && localDayKey(at) === localDayKey(last.at);
    if (joined) {
      joins[index] = true;
      repeats[index] = sameQuote;
      for (let between = last!.index; between < index; between++) continues[between] = true;
    }
    last = at === null ? null : { index, side: role.side, at, quote: role.quote };
  }
  const count = messages.length - start;
  return {
    joinsPrev: joins.slice(0, count),
    continues: continues.slice(0, count),
    repeatsQuote: repeats.slice(0, count),
    queued: queued.map((_, i) => ({ prev: joins[count + i]!, next: continues[count + i]!, repeatsQuote: repeats[count + i]! })),
  };
}

/**
 * The chat view's day divider, as Discord's: a rule across the content width
 * with the full date in its middle (`──  December 10, 2026  ──`), the date dim
 * and the rule dimmer. The Tasks panel clips the right rule. Only shift the
 * label when the panel would cover it.
 */
export function dayDivider(label: string, width: number, fullWidth = width): string {
  const inner = Math.max(0, width - 4);
  const text = `  ${label}  `;
  const textWidth = termWidth(text);
  if (inner <= textWidth) {
    const pad = Math.max(0, Math.floor((width - termWidth(label)) / 2));
    return `${" ".repeat(pad)}${theme.dim}${truncateToWidth(label, Math.max(1, width))}${theme.reset}`;
  }
  const left = Math.min(Math.floor((fullWidth - 4 - textWidth) / 2), inner - textWidth);
  const rule = `${theme.dim}${theme.muted}`;
  return `  ${rule}${"─".repeat(left)}${theme.reset}${theme.dim}${text}${theme.reset}${rule}${"─".repeat(inner - textWidth - left)}${theme.reset}`;
}

/** noOwnerWords over the loaded transcript, kept while it holds the same messages. */
const ownerWordsMemo = new WeakMap<readonly Message[], { length: number; last: Message | undefined; none: boolean }>();
function noOwnerWordsCached(messages: readonly Message[]): boolean {
  const memo = ownerWordsMemo.get(messages);
  if (memo && memo.length === messages.length && memo.last === messages.at(-1) && memo.length > 0) return memo.none;
  const none = noOwnerWords(messages);
  ownerWordsMemo.set(messages, { length: messages.length, last: messages.at(-1), none });
  return none;
}

/** The row under a sent message outside the chat view: `↗ 3:41pm`, and `· phone` when it was pushed there. */
export function sentMessageLine(metadata: MessageMetadata | null, now: number, clock: RenderState["clock"], width: number): string {
  const time = formatFinishTime(metadata?.startedAt, now, undefined, clock);
  const route = metadata?.sent?.route === "phone" ? " · phone" : metadata?.sent?.pushFailed ? " · phone failed" : "";
  return `${theme.dim}${truncateToWidth(`  ↗ ${time ?? ""}${route}`, width)}${theme.reset}`;
}

function pastedImages(owner: object, images: readonly ImageAttachment[] | undefined, convId: string | null): HistoryImage[] {
  const out: HistoryImage[] = [];
  images?.forEach((image, index) => {
    const source = sourceFromAttachment(image, convId);
    if (source) out.push({ source, owner, index });
  });
  return out;
}

const USER_IMAGE_RIGHT_MARGIN = 2;
/** His bubble and what hangs on its edge: these move to the left with /chat-bubbles left. */
const HIS_SIDE_SEGMENTS: ReadonlySet<RenderLineSegment> = new Set<RenderLineSegment>([
  "user_content", "queued_content", "user_image", "reply_quote", "reaction_chip", "automation_label", "queued_label",
]);
const ASSISTANT_IMAGE_INDENT = 2;

export interface BuildMessageLinesResult {
  lines: string[];
  messageBounds: MessageBound[];
  wrapContinuation: boolean[];
  /** separator to reinsert before each continuation line when copying/yanking. */
  wrapJoiners: string[];
  /** Per-rendered-line source projection for vim yanks/copies. */
  copyLines: Array<WrapCopyLine | null>;
  /**
   * Stable per-line anchors used to preserve viewport/cursor position across
   * re-renders when optional blocks appear/disappear (for example Ctrl+I tool
   * result expansion).
   */
  lineAnchors: RenderLineAnchor[];
  /** True when this render intentionally contains only the newest suffix of history. */
  partial?: boolean;
  /** First state.messages index included when partial rendering is active. */
  startMessageIndex?: number;
  /** Unique per build; arrays can be reused in place, so identity alone does not identify content. */
  revision: number;
}

export interface BuildMessageLinesOptions {
  startMessageIndex?: number;
  partial?: boolean;
  /**
   * Let this build take over the arrays of the previous result at this width
   * instead of copying them; that result's arrays then change underneath it.
   * Only for the render loop, which replaces its result every frame. Callers
   * that compare an old and a new build must not set it.
   */
  reuseArrays?: boolean;
  /** Show each message's duration instead of its finish clock. For tests and tooling; not cached-state aware. */
  showDuration?: boolean;
}

let buildRevision = 0;

// ── Committed history reuse ─────────────────────────────────────────

/**
 * Rows already built for the committed messages (everything before pendingAI,
 * the streaming tail and queued shadows), reused by the next build at the same
 * width. Without it every streaming frame, keypress and daemon event re-walked
 * the whole loaded history, which costs hundreds of milliseconds per frame once
 * a long conversation has been scrolled through.
 *
 * Messages and blocks are mutated in place in a few places (tool outputs,
 * reconciled blocks, metadata), so validity is checked structurally on every
 * build: the reference of every message, block and content field is compared
 * with the build that produced the cached rows. Only the first changed message
 * onward is rebuilt.
 */
interface CommittedHistoryCache {
  key: readonly unknown[];
  startMessageIndex: number;
  messageCount: number;
  /** Flat content references of messages [startMessageIndex, messageCount). */
  sourceRefs: unknown[];
  /** sourceRefs end offset after each message. */
  sourceRefEnds: number[];
  /** Rendered row count before each message, and before any loading row above it. */
  lineStarts: number[];
  /** Chat view: the local day of the last shown message after each message (null before any). */
  dayStates: Array<string | null>;
  /** Rows after the last committed message. */
  committedLines: number;
  erroredToolCallIds: Set<string>;
  /** Running Chrono calls' progress text by tool call id, as drawn. */
  liveChronoTexts: Map<string, string>;
  /** turncollapse plan signature of each message [startMessageIndex, messageCount). */
  planSignatures: string[];
  /** The committed messages' share of erroredToolCallIds, reused while they are unchanged. */
  committedErroredToolCallIds: Set<string>;
  lastContinuesIntoPending: boolean;
  durableSleepIndex: number;
  /** Assistant images still waiting for the segment end when the committed rows stop. */
  carriedImages: HistoryImage[];
  /** Older-history spinner row text when built (null when not loading) and the message it precedes. */
  historyLoadingRow: string | null;
  historyLoadingInsertIndex: number;
  /** Whether the row arrays came from a reuseArrays build, i.e. only the render loop holds them. */
  ownsArrays: boolean;
  lines: string[];
  wrapContinuation: boolean[];
  wrapJoiners: string[];
  copyLines: Array<WrapCopyLine | null>;
  lineAnchors: RenderLineAnchor[];
  messageBounds: MessageBound[];
}

/** Per-state caches by width; resize and sidebar toggles build two widths back to back. */
const committedHistoryCaches = new WeakMap<RenderState, CommittedHistoryCache[]>();
const COMMITTED_HISTORY_CACHE_WIDTHS = 2;

/** Drop reusable committed rows, e.g. after changing a render input this module cannot observe. */
export function invalidateCommittedHistoryCache(state: RenderState): void {
  committedHistoryCaches.delete(state);
}

function appendBlockSourceRefs(block: Block, out: unknown[]): void {
  out.push(block);
  switch (block.type) {
    case "thinking":
    case "text":
      out.push(block.text);
      break;
    case "tool_call":
      out.push(block.toolName, block.summary, block.input, block.presentation, block.toolCallId);
      break;
    case "tool_result":
      out.push(block.isError, block.output, block.toolCallId, block.images);
      break;
  }
}

/** Every field buildMessageLines reads from a message, by reference. */
function appendMessageSourceRefs(message: Message, out: unknown[]): void {
  out.push(message, message.role, message.metadata);
  switch (message.role) {
    case "assistant":
      out.push(message.blocks, message.blocks.length);
      for (const block of message.blocks) appendBlockSourceRefs(block, out);
      break;
    case "user":
      out.push(message.text, message.images);
      break;
    case "system":
      out.push(message.text, message.color);
      break;
    case "system_instructions":
      out.push(message.text);
      break;
  }
}

/**
 * Whether `message` still has the references appendMessageSourceRefs recorded
 * at refs[offset, end). Mirrors it field for field without allocating; this
 * runs for every loaded message on every build.
 */
function messageSourceRefsMatch(message: Message, refs: readonly unknown[], offset: number, end: number): boolean {
  if (refs[offset] !== message || refs[offset + 1] !== message.role || refs[offset + 2] !== message.metadata) return false;
  let i = offset + 3;
  switch (message.role) {
    case "assistant": {
      const blocks = message.blocks;
      if (refs[i] !== blocks || refs[i + 1] !== blocks.length) return false;
      i += 2;
      for (const block of blocks) {
        if (refs[i] !== block) return false;
        switch (block.type) {
          case "thinking":
          case "text":
            if (refs[i + 1] !== block.text) return false;
            i += 2;
            break;
          case "tool_call":
            if (refs[i + 1] !== block.toolName || refs[i + 2] !== block.summary || refs[i + 3] !== block.input
              || refs[i + 4] !== block.presentation || refs[i + 5] !== block.toolCallId) return false;
            i += 6;
            break;
          case "tool_result":
            if (refs[i + 1] !== block.isError || refs[i + 2] !== block.output || refs[i + 3] !== block.toolCallId
              || refs[i + 4] !== block.images) return false;
            i += 5;
            break;
        }
      }
      break;
    }
    case "user":
      if (refs[i] !== message.text || refs[i + 1] !== message.images) return false;
      i += 2;
      break;
    case "system":
      if (refs[i] !== message.text || refs[i + 1] !== message.color) return false;
      i += 2;
      break;
    case "system_instructions":
      if (refs[i] !== message.text) return false;
      i += 1;
      break;
  }
  return i === end;
}

function sameRefs(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function committedErroredToolCalls(messages: Message[], start: number): Set<string> {
  const ids = new Set<string>();
  for (let index = start; index < messages.length; index++) {
    const message = messages[index];
    if (message.role !== "assistant") continue;
    for (const block of message.blocks) {
      if (block.type === "tool_result" && block.isError) ids.add(block.toolCallId);
    }
  }
  return ids;
}

function withPendingErroredToolCalls(committed: Set<string>, pending: Message | null): Set<string> {
  if (pending?.role !== "assistant" || !pending.blocks.some(block => block.type === "tool_result" && block.isError)) return committed;
  const ids = new Set(committed);
  for (const block of pending.blocks) {
    if (block.type === "tool_result" && block.isError) ids.add(block.toolCallId);
  }
  return ids;
}

/**
 * Whether rows after this message are independent of every message before it:
 * assistant metadata and segment images stop accumulating here, and a
 * following user message gets its top margin either way.
 */
function isSegmentBoundary(message: Message): boolean {
  return message.role !== "assistant" && isAssistantMetadataBoundary(message);
}

function firstChangedErroredToolCallMessage(
  messages: Message[],
  start: number,
  previous: Set<string>,
  next: Set<string>,
): number {
  const changed = new Set<string>();
  for (const id of previous) if (!next.has(id)) changed.add(id);
  for (const id of next) if (!previous.has(id)) changed.add(id);
  return firstMessageWithToolCall(messages, start, changed);
}

/** First message from `start` whose running Chrono call's line differs between the two. */
function firstChangedLiveChronoMessage(
  messages: Message[],
  start: number,
  previous: Map<string, string>,
  next: Map<string, string>,
): number {
  const changed = new Set<string>();
  for (const [id, text] of previous) if (next.get(id) !== text) changed.add(id);
  for (const id of next.keys()) if (!previous.has(id)) changed.add(id);
  return firstMessageWithToolCall(messages, start, changed);
}

function firstMessageWithToolCall(messages: Message[], start: number, changed: Set<string>): number {
  if (changed.size === 0) return Infinity;
  for (let index = start; index < messages.length; index++) {
    const message = messages[index];
    if (message.role !== "assistant") continue;
    if (message.blocks.some(block => block.type === "tool_call" && changed.has(block.toolCallId))) return index;
  }
  return Infinity;
}

// ── Build all display lines ─────────────────────────────────────────

export function buildMessageLines(
  state: RenderState,
  availableWidth: number,
  options: BuildMessageLinesOptions = {},
): BuildMessageLinesResult {
  const contentWidth = availableWidth - 4;
  const metadataOptions = { width: availableWidth, diagnostics: state.showDiagnostics, clock: state.clock, showDuration: options.showDuration };
  /** The chat view's metadata row (renderChatMetadata): no throughput or token counts. */
  const chatMetadataOptions = { width: availableWidth, clock: state.clock };
  /** Where his bubbles sit (/chat-bubbles); what hangs on their edge follows. */
  const bubbleSide: BubbleSide = state.chatBubbles ?? DEFAULT_BUBBLE_SIDE;
  /** The anchors from `from` on that belong to his bubble sit at the left with it. */
  const onHisSide = (from: number) => {
    if (bubbleSide !== "left") return;
    for (let row = from; row < lineAnchors.length; row++) {
      if (HIS_SIDE_SEGMENTS.has(lineAnchors[row]!.segment)) lineAnchors[row]!.bubbleLeft = true;
    }
  };
  /**
   * The first row of `segment` pushed since `from`: a bubble's first row, after
   * the day divider its first row may have brought in with it.
   */
  const firstRowSince = (from: number, segment: RenderLineSegment) => {
    let row = from;
    while (row < lineAnchors.length && lineAnchors[row]!.segment !== segment) row++;
    return row;
  };
  /** His reply's quote ends at his bubble's right edge; at the left it starts at the margin like the bubble. */
  const hisQuoteRight = (bubble: readonly string[]) => bubbleSide === "left" ? undefined : Math.max(0, ...bubble.map(line => visibleLength(line)));
  let lines: string[] = [];
  let wrapContinuation: boolean[] = [];
  let wrapJoiners: string[] = [];
  let copyLines: Array<WrapCopyLine | null> = [];
  let messageBounds: MessageBound[] = [];
  let lineAnchors: RenderLineAnchor[] = [];
  /** Chat view: the local day of the last message shown, and the day of the message being built until its first row. */
  let shownDay: string | null = null;
  let pendingDay: { key: string; at: number } | null = null;
  const durableSleepAssistant = activeDurableSleepAssistant(state);
  const startMessageIndex = Math.max(0, Math.min(options.startMessageIndex ?? 0, state.messages.length));
  // Older pages still to come: where the oldest loaded message's day starts is not known yet,
  // so it gets no day row (one there would sit where older messages of its day go).
  const dayStartUnknown = startMessageIndex === 0 && olderHistoryUnloaded(state);
  // Tool calls whose result failed; filled once the committed rows are planned.
  let erroredToolCallIds = new Set<string>();
  // Running Chrono sleeps and waits count up on their lines.
  const now = Date.now();
  const liveChrono = liveChronoCalls(state);
  const liveChronoTexts = liveChronoProgressTexts(liveChrono, now);

  /**
   * Folded, a finished turn's calls in view (those a split reply reveals) take
   * one row; a running turn's (its newest step, a durable sleep) render in full.
   */
  const foldsCalls = !state.showTurnWork && !state.showToolOutput;
  const renderAssistantBlock = (block: Extract<Message, { role: "assistant" }>["blocks"][number], oneRow = false): WrapResult => {
    const chrono = block.type === "tool_call" ? liveChrono.get(block.toolCallId) : undefined;
    return renderBlockCached(
      block,
      contentWidth,
      state.toolRegistry,
      state.externalToolStyles,
      state.showToolOutput,
      block.type === "tool_call" && erroredToolCallIds.has(block.toolCallId),
      true,
      { ...(chrono ? { progress: { ...chrono, now } } : {}), showTarget: state.showTurnWork },
      oneRow,
    );
  };

  const pushAnchoredLine = (
    line: string,
    cont: boolean,
    joiner: string,
    owner: object,
    segment: RenderLineSegment,
    index: number,
    subIndex: number,
    copyLine: WrapCopyLine | null = null,
  ) => {
    const closing = lineAnchors.at(-1);
    const needsMargin = closing && closing.owner !== owner
      && (closing.segment === "sent_metadata" || closing.segment === "chat_notice");
    if ((pendingDay || needsMargin) && !isVisuallyBlankLine(line)) {
      // Chat view: the first shown row of a new day comes under that day's row, a blank row on each side.
      if (pendingDay) {
        const day = pendingDay;
        pendingDay = null;
        if (day.key !== shownDay && !(shownDay === null && dayStartUnknown)) {
          if (lines.length > 0 && !isVisuallyBlankLine(lines[lines.length - 1]!)) pushChromeRow("", owner, "day_margin");
          const label = formatDividerDate(day.at);
          pushChromeRow(dayDivider(label, availableWidth), owner, "day_separator");
          lineAnchors[lineAnchors.length - 1]!.divider = label;
          pushChromeRow("", owner, "day_margin");
        }
        shownDay = day.key;
      }
      // A sent message's ↗ row, or an error's row, closes it: whatever follows stands one blank row apart.
      if (needsMargin && lineAnchors.at(-1) === closing) {
        pushChromeRow("", owner, "sent_margin_bottom");
      }
    }
    lines.push(line);
    wrapContinuation.push(cont);
    wrapJoiners.push(cont ? joiner : "");
    copyLines.push(copyLine);
    lineAnchors.push({ owner, segment, index, subIndex });
  };

  /** A row the layout adds between messages (a margin, a day row): yanks and copies skip it. */
  function pushChromeRow(line: string, owner: object, segment: RenderLineSegment): void {
    lines.push(line);
    wrapContinuation.push(false);
    wrapJoiners.push("");
    copyLines.push(line ? DISPLAY_ONLY_ROW : null);
    lineAnchors.push({ owner, segment, index: 0, subIndex: 0 });
  }

  /** Append block result (lines + continuation flags). */
  const pushBlock = (owner: object, segment: RenderLineSegment, br: WrapResult) => {
    let logicalIndex = -1;
    let subIndex = 0;
    const mathLayouts = new Map<WrapImage, HistoryImageLayout>();
    for (let i = 0; i < br.lines.length; i++) {
      if (i === 0 || !br.cont[i]) {
        logicalIndex++;
        subIndex = 0;
      } else {
        subIndex++;
      }
      pushAnchoredLine(br.lines[i], br.cont[i], br.join[i], owner, segment, logicalIndex, subIndex, br.copy?.[i] ?? null);
      if (br.links?.[i]?.length) lineAnchors[lineAnchors.length - 1].links = br.links[i];
      const imageRow = br.images?.[i];
      if (imageRow) {
        let layout = mathLayouts.get(imageRow.image);
        if (!layout) mathLayouts.set(imageRow.image, layout = mathImageLayout(imageRow.image, owner));
        lineAnchors[lineAnchors.length - 1].images = [{ layout, row: imageRow.row }];
      }
    }
  };

  /** Append a non-wrapped line (margin, metadata, etc). */
  const pushLine = (line: string, owner: object, segment: RenderLineSegment, index = 0) => {
    pushAnchoredLine(line, false, "", owner, segment, index, 0);
  };

  /**
   * Whether the last row is a user bubble's bottom margin (a notification shown
   * in full is one too). The next one then shares that blank row instead of
   * adding its own top margin: consecutive bubbles sit one blank row apart, not
   * two. The first message of a partial window has no rows above it and keeps its margin.
   */
  const followsBubble = () => lines.length > 0 && lineAnchors[lines.length - 1].segment === "user_margin_bottom";

  /** A chrome row (the Working row): yanks and copies skip it. */
  const pushChromeLine = (line: string, owner: object, segment: RenderLineSegment) => {
    pushAnchoredLine(line, false, "", owner, segment, 0, 0, DISPLAY_ONLY_ROW);
  };

  const imageLimits = historyImageLimits(availableWidth, state.rows);
  /**
   * Append a message's inline images after a blank row: one thumbnail, or a
   * strip of them side by side. User images align right like their bubble.
   * There is no caption row; the viewer shows each image's name and size.
   */
  const pushImages = (images: readonly HistoryImage[], segment: "assistant_image" | "user_image") => {
    if (!inlineImagesActive() || images.length === 0) return;
    const owner = images[0].owner;
    const placeAt = (width: number) => segment === "user_image"
      ? bubbleSide === "left" ? USER_BUBBLE_MARGIN : Math.max(0, availableWidth - USER_IMAGE_RIGHT_MARGIN - width)
      : ASSISTANT_IMAGE_INDENT;
    pushLine("", owner, segment, images[0].index);
    const pushRows = (
      rendered: { lines: string[]; copy: string[]; videoCaptions?: VideoCaptionSlot[] },
      col: number,
      covering: (row: number) => NonNullable<RenderLineAnchor["images"]>,
      hits: InlineImageHit[],
    ) => {
      rendered.lines.forEach((line, row) => {
        // Kitty rows are blank; keep the indent so narrow-history shifting stays exact.
        const text = line === "" ? " ".repeat(col) : line;
        // A yank copies the first row as `[image: …]`.
        pushAnchoredLine(text, false, "", owner, segment, images[0].index, row, rendered.copy[row]
          ? { text: rendered.copy[row], displayStart: col }
          : { text: "", displayStart: 0, skip: true });
        const anchor = lineAnchors[lineAnchors.length - 1];
        anchor.images = covering(row);
        anchor.openImages = hits;
        // Videos' caption row: the frame draws live playback status over it.
        if (rendered.videoCaptions && row === rendered.lines.length - 1) anchor.videoCaptions = rendered.videoCaptions;
      });
    };

    if (images.length === 1) {
      const [image] = images;
      const box = fitImageBox(image.source, imageLimits.cols, imageLimits.rows, imageCell);
      const col = placeAt(box.cols);
      // A notice may use the width beside an assistant image; a user image's ends at its right edge.
      const statusWidth = Math.max(box.cols, availableWidth - USER_IMAGE_RIGHT_MARGIN - col);
      const rendered = renderInlineImage(image.source, box, col, image.owner, image.index, statusWidth);
      const hits = [{ start: 0, end: Infinity, target: { images: [image.source], index: 0 }, layout: rendered.layout }];
      pushRows(rendered, col, row => row < rendered.layout.rows ? [{ layout: rendered.layout, row }] : [], hits);
      return;
    }
    const strip = layoutInlineImageStrip(images.map(image => image.source), imageLimits, Math.max(4, availableWidth - 4), imageCell);
    const col = placeAt(strip.width);
    const rendered = renderInlineImageStrip(images, strip, col);
    pushRows(rendered, col, row => rendered.rowImages[row], rendered.hits);
  };

  const pushAgentMargin = (msg: Message) => {
    // An inline image occupies its rows even when the terminal cells are blank.
    if (lines.length && ((chatView && lineAnchors.at(-1)?.images) || !isVisuallyBlankLine(lines.at(-1)!))) {
      pushLine("", msg, "sent_margin_top");
    }
  };

  /**
   * A message the agent sent the owner (send_user_message): its text as the
   * agent's, the files sent with it, and one dim row with when it was sent and
   * whether it also went to his phone. Every view shows it.
   */
  const pushSentMessage = (msg: Extract<Message, { role: "system" }>, workStartedAt: () => number | null, grouped: { next: boolean; repeatsQuote?: boolean }) => {
    const start = lines.length;
    pushAgentMargin(msg);
    const contentStart = lines.length;
    const quote = msg.metadata?.sent?.replyTo;
    // A run of replies to one message in a group shows its quote once, on the first.
    if (quote && !grouped.repeatsQuote) pushLine(quoteRow(quote, availableWidth), msg, "sent_quote");
    pushBlock(msg, "sent_message", renderAssistantBlock(sentTextBlock(msg)));
    pushImages(sentImages(msg), "assistant_image");
    const contentEnd = lines.length;
    // In a group only the last message has the info line.
    if (grouped.next) {
      pushMessageBound(msg.role, start, contentStart, contentEnd);
      return;
    }
    const meta = chatView
      ? renderChatMetadata(msg.metadata, { ...chatMetadataOptions, sent: { route: msg.metadata?.sent?.route, pushFailed: msg.metadata?.sent?.pushFailed, workStartedAt: workStartedAt() } })[0]!
      : sentMessageLine(msg.metadata, now, state.clock, availableWidth);
    pushLine(meta, msg, "sent_metadata");
    pushMessageBound(msg.role, start, contentStart, contentEnd);
  };

  /**
   * Agent chat: an exo message the agent sent, as its message (its text), then
   * one dim row like a send's: `Astra-6.3 | 10:21am | → <where it went>`.
   */
  const pushAgentSend = (msg: Message, block: Block) => {
    const send = block.type === "tool_call" ? exoMessageOf(block) : null;
    if (!send || !agentChat) return;
    pushAgentMargin(msg);
    pushBlock(block, "sent_message", renderAssistantBlock({ type: "text", text: send.text }));
    const to = agentSendTitle(block, agentChat, conversationTitle) ?? undefined;
    const sentAt = block.type === "tool_call" ? block.sentAt : undefined;
    const line = msg.metadata
      ? renderChatMetadata({ ...msg.metadata, startedAt: sentAt ?? NaN }, { ...chatMetadataOptions, sent: { to } })[0]
      : undefined;
    pushLine(line ?? `${theme.dim}${truncateToWidth(`  → ${to ?? ""}`, availableWidth)}${theme.reset}`, msg, "sent_metadata");
  };

  const trimTrailingBlankAssistantContent = (minLength: number) => {
    while (lines.length > minLength) {
      const anchor = lineAnchors[lineAnchors.length - 1];
      if (!anchor || anchor.segment !== "assistant_block" || anchor.images) break;
      if (!isVisuallyBlankLine(lines[lines.length - 1])) break;
      lines.pop();
      wrapContinuation.pop();
      wrapJoiners.pop();
      copyLines.pop();
      lineAnchors.pop();
    }
  };

  const pushMessageBound = (
    role: Message["role"],
    start: number,
    contentStart: number,
    contentEnd: number,
  ) => {
    messageBounds.push({ role, start, end: lines.length, contentStart, contentEnd });
  };

  // Plan which committed messages can keep their rows from the previous build.
  // The opening spinner animates above the committed rows while a conversation
  // is still loading; those frames take the full path and leave the cache alone.
  /** The transcript as stored. The chat view may show it in another order (`messages`, below). */
  const stored = state.messages;
  const messageCount = stored.length;
  const cacheable = !isActiveConversationLoading(state);
  const lastContinuesIntoPending = state.pendingAI?.role === "assistant";
  const imageCell = inlineImageCellSize();
  const collapse = !state.showTurnWork && !state.showToolOutput;
  // Senders by id, indexed on the first lookup: the sidebar list is sorted and patched in place.
  const sidebarConversation = (id: string) => conversationById(state.sidebar, id);
  const conversationTitle = (id: string) => {
    const conv = sidebarConversation(id);
    return conv ? convDisplayName(conv) : null;
  };
  // A top-level conversation's subagents: folded, their messages leave no row.
  const ownConversation = focusedConversation(state);
  const isOwnSubagent = ownConversation && !ownConversation.parentConversationId
    ? (id: string) => sidebarConversation(id)?.parentConversationId === ownConversation.id
    : undefined;
  // The chat view: only where the daemon splits replies from quiet work.
  const chatView = chatViewActive(state);
  // A chat only agents ran (he never wrote in it): it shows what agents sent it and it sent them.
  const agentChat: AgentChatInput | undefined = chatView && ownConversation
    && (ownConversation.parentConversationId || !state.historyHasOlder)
    && !state.queuedMessages.some(qm => qm.convId === state.convId && ownerWords(qm.text, qm.automation))
    && noOwnerWordsCached(stored)
    ? {
        isOwnChild: id => sidebarConversation(id)?.parentConversationId === ownConversation.id,
        parentId: ownConversation.parentConversationId ?? null,
        now,
        formatTime: at => formatChatTime(at, now, undefined, state.clock),
      }
    : undefined;
  const storedPlan: HistoryPlan = planHistory({
    messages: stored,
    start: startMessageIndex,
    pendingAI: state.pendingAI,
    collapse,
    active: durableSleepAssistant,
    conversationTitle,
    isOwnSubagent,
    chat: chatView,
    startsTranscript: !state.historyHasOlder,
    agentChat,
  });
  // A reconnect can load a delivered prompt before the queue snapshot
  // catches up. Older Codex histories can also contain multiple deliveries
  // of the same entry. Keep transcript indices intact for paging and undo.
  const delivered = new Set<string>();
  if (chatView) {
    for (let index = startMessageIndex; index < messageCount; index++) {
      const msg = stored[index]!;
      if (msg.role !== "user" || !msg.metadata?.queueEntryId) continue;
      const id = msg.metadata.queueEntryId;
      if (delivered.has(id)) {
        storedPlan.messages[index - startMessageIndex] = { kind: "hidden", spacer: false };
        storedPlan.signatures[index - startMessageIndex] = "hd";
      }
      delivered.add(id);
    }
  }
  // Queued messages — dimmed user bubbles with timing label (after pendingAI)
  // Folded history hides queued notifications too: only prompts (the owner's own,
  // typed or relayed, and a parent conversation's) wait at the bottom; Ctrl+I shows the rest.
  // The chat view shows only his own, as sent (docs/owner-chat.md): a plain bubble
  // right after his last one, above the Working row, where it stays once delivered.
  const ownQueued = (qm: (typeof state.queuedMessages)[number]) => chatView
    ? (!qm.id || !delivered.has(qm.id)) && ownerWords(qm.text, qm.automation)
    : !collapse
      || (qm.automation?.kind === "exo_send" && !(qm.automation.sourceId && isOwnSubagent?.(qm.automation.sourceId)))
      || ownerWords(qm.text, qm.automation);
  const queued = queuedMessagesInDisplayOrder(
    (state.convId
      ? state.queuedMessages.filter(qm => qm.convId === state.convId)
      : state.queuedMessages.filter(qm => isNewConversationQueuedMessage(qm) && qm.convId === state.pendingQueuedDraftConvId))
      .filter(ownQueued),
  );
  // The chat view's order (chatorder.ts): his messages where he sent them. The
  // rows below are built in display order, by slot; scans of the turn's times
  // read the stored transcript at the message's own index (storedIndex).
  const order = chatView ? chatDisplayOrder(stored, startMessageIndex, storedPlan) : null;
  const oldestQueuedAt = chatView ? Math.min(...queued.map(qm => qm.createdAt ?? Infinity)) : Infinity;
  const afterQueued = Number.isFinite(oldestQueuedAt) ? sendsAfterQueued(stored, startMessageIndex, oldestQueuedAt, storedPlan, order) : [];
  let messages = stored;
  let plan = storedPlan;
  if (order || afterQueued.length > 0) {
    const plans = storedPlan.messages.slice();
    const planSignatures = storedPlan.signatures.slice();
    if (order) {
      messages = stored.slice();
      order.forEach((index, slot) => {
        messages[startMessageIndex + slot] = stored[index]!;
        plans[slot] = storedPlan.messages[index - startMessageIndex]!;
        planSignatures[slot] = storedPlan.signatures[index - startMessageIndex]!;
      });
    }
    // Hide the displayed slots of sends that now belong in the queued tail.
    for (const index of afterQueued) {
      const slot = order ? order.indexOf(index) : index - startMessageIndex;
      plans[slot] = { kind: "hidden", spacer: false };
      planSignatures[slot] = "hq";
    }
    plan = { ...storedPlan, messages: plans, signatures: planSignatures };
  }
  const storedIndex = (slot: number) => order && slot >= startMessageIndex ? order[slot - startMessageIndex]! : slot;
  // The bottom of the chat: his queued bubbles and the sends that came after them, by time.
  type TailItem = { queued: (typeof queued)[number] } | { sent: Extract<Message, { role: "system" }>; index: number };
  const tail: TailItem[] = [];
  if (chatView) {
    let next = 0;
    const sentAt = (index: number) => stored[index]!.metadata?.startedAt ?? Infinity;
    for (const qm of queued) {
      while (next < afterQueued.length && sentAt(afterQueued[next]!) < (qm.createdAt ?? Infinity)) {
        tail.push({ sent: stored[afterQueued[next]!] as Extract<Message, { role: "system" }>, index: afterQueued[next]! });
        next++;
      }
      tail.push({ queued: qm });
    }
    for (; next < afterQueued.length; next++) tail.push({ sent: stored[afterQueued[next]!] as Extract<Message, { role: "system" }>, index: afterQueued[next]! });
  }
  // A reaction re-renders the message it reacts to: its chip is part of that message's rows.
  const reactions = chatReactions(messages);
  let signatures = plan.signatures;
  if (reactions.size > 0) {
    signatures = signatures.slice();
    for (let index = startMessageIndex; index < messageCount; index++) {
      const emoji = reactions.get(chatIdOf(messages[index]!) ?? "");
      if (emoji) signatures[index - startMessageIndex] = `${signatures[index - startMessageIndex]}|r${emoji}`;
    }
  }
  // Chat view: messages in succession stack as one group (chatGroups); a message's rows
  // depend on whether its neighbours join it, so that is part of its signature.
  const groups = chatView
    ? chatGroups(messages, startMessageIndex, plan, tail.map(item => "sent" in item ? { sent: item.sent } : item.queued), durableSleepAssistant, state)
    : null;
  if (groups) {
    if (signatures === plan.signatures) signatures = signatures.slice();
    for (let index = startMessageIndex; index < messageCount; index++) {
      const k = index - startMessageIndex;
      if (groups.joinsPrev[k] || groups.continues[k]) signatures[k] = `${signatures[k]}|g${groups.joinsPrev[k] ? 1 : 0}${groups.continues[k] ? 1 : 0}${groups.repeatsQuote[k] ? 1 : 0}`;
    }
  }
  const joinsPrev = (index: number) => groups?.joinsPrev[index - startMessageIndex] === true;
  const continuesGroup = (index: number) => groups?.continues[index - startMessageIndex] === true;
  const repeatsQuote = (index: number) => groups?.repeatsQuote[index - startMessageIndex] === true;
  const cacheKey: unknown[] = [
    state.convId, contentWidth, state.showToolOutput, state.showTurnWork, chatView, state.showDiagnostics, state.toolRegistry,
    state.externalToolStyles, theme.name, state.rows, inlineImageGeneration(), mathImageGeneration(),
    inlineImagesActive(), imageCell.width, imageCell.height, userMessageNeedsTopMargin(messages, startMessageIndex),
    // Metadata finish times follow /clock and read "yesterday"/dates relative to the local day.
    localDayKey(Date.now()), state.clock, bubbleSide,
    // The oldest loaded message's day row waits for the page before it.
    olderHistoryUnloaded(state),
  ];
  const widthCaches = committedHistoryCaches.get(state) ?? [];
  const cached = cacheable
    ? widthCaches.find(entry => entry.startMessageIndex === startMessageIndex && sameRefs(entry.key, cacheKey))
    : undefined;
  const durableSleepIndex = durableSleepAssistant ? messages.lastIndexOf(durableSleepAssistant) : -1;

  // The older-history spinner is a committed row above the oldest loaded turn.
  let historyLoadingInsertIndex = startMessageIndex;
  if (state.historyLoadingOlder && startMessageIndex === 0) {
    while (messages[historyLoadingInsertIndex]?.role === "system_instructions") {
      historyLoadingInsertIndex++;
    }
  }
  const loadingText = () => `${theme.dim}${historyLoadingSpinnerText(state.historyLoadingStartedAt ?? now, now)}${theme.reset}`;
  const historyLoadingRow = showOlderHistoryProgress(state, now) ? loadingText() : null;
  const pushHistoryLoadingLine = () => pushLine(historyLoadingRow!, state, "history_loading");

  let rebuildFrom = startMessageIndex;
  let rebuildTo = messageCount;
  let sourceRefs: unknown[] = [];
  let sourceRefEnds: number[] = [];
  let lineStarts: number[] = [];
  let dayStates: Array<string | null> = [];
  let carriedImages: HistoryImage[] = [];
  let committedErroredToolCallIds: Set<string> | undefined;
  /** Unchanged trailing messages whose rows are appended after rebuilding the front. */
  let reusedSuffix: { cached: CommittedHistoryCache; oldStart: number } | null = null;
  if (cached) {
    const s = startMessageIndex;
    const refStart = (entry: CommittedHistoryCache, index: number) => index === entry.startMessageIndex ? 0 : entry.sourceRefEnds[index - entry.startMessageIndex - 1];
    const sameAsCached = (index: number, cachedIndex: number) => messageSourceRefsMatch(
      messages[index], cached.sourceRefs, refStart(cached, cachedIndex), cached.sourceRefEnds[cachedIndex - s],
    ) && signatures[index - s] === cached.planSignatures[cachedIndex - s];
    let firstChanged = Math.min(messageCount, cached.messageCount);
    for (let index = s; index < firstChanged; index++) {
      if (!sameAsCached(index, index)) {
        firstChanged = index;
        break;
      }
    }
    const unchanged = firstChanged >= messageCount && messageCount === cached.messageCount;
    if (unchanged) committedErroredToolCallIds = cached.committedErroredToolCallIds;
    erroredToolCallIds = withPendingErroredToolCalls(
      committedErroredToolCallIds ??= committedErroredToolCalls(messages, s),
      state.pendingAI,
    );

    // Other inputs that dirty one message, by index in the current messages.
    const dirty: number[] = [];
    if (lastContinuesIntoPending !== cached.lastContinuesIntoPending) dirty.push(messageCount - 1);
    // An active durable sleep's metadata ticks with the clock.
    if (durableSleepIndex >= s) dirty.push(durableSleepIndex);
    // Its old index, both as it was and as moved by a prepend: either may be it.
    if (cached.durableSleepIndex >= s) {
      dirty.push(cached.durableSleepIndex, cached.durableSleepIndex + messageCount - cached.messageCount);
    }
    const erroredChange = firstChangedErroredToolCallMessage(messages, s, cached.erroredToolCallIds, erroredToolCallIds);
    if (erroredChange < messageCount) dirty.push(erroredChange);
    const chronoChange = firstChangedLiveChronoMessage(messages, s, cached.liveChronoTexts, liveChronoTexts);
    if (chronoChange < messageCount) dirty.push(chronoChange);
    if (historyLoadingRow !== cached.historyLoadingRow) {
      dirty.push(historyLoadingRow !== null ? historyLoadingInsertIndex : cached.historyLoadingInsertIndex);
    }
    const firstDirty = Math.min(firstChanged, ...dirty);

    if (firstDirty >= messageCount && messageCount === cached.messageCount) {
      rebuildFrom = messageCount;
      carriedImages = cached.carriedImages;
    } else {
      // A message's rows depend on whether the next message continues its
      // assistant segment, and segment images accumulate across that run, so
      // rebuild from the start of the run before the first change.
      rebuildFrom = Math.max(s, Math.min(firstDirty, messageCount) - 1);
      while (rebuildFrom > s && messages[rebuildFrom - 1].role === "assistant") rebuildFrom--;

      // A change near the top (an older page prepended, the loading row
      // animating) instead keeps the unchanged tail. Its rows can move as a
      // block from just after a segment boundary: nothing there reads earlier
      // messages except to stop at that boundary.
      const shift = messageCount - cached.messageCount;
      let suffixStart = messageCount;
      while (suffixStart > s && suffixStart - 1 - shift >= s && sameAsCached(suffixStart - 1, suffixStart - 1 - shift)) suffixStart--;
      let boundary = Math.max(suffixStart, s) + 1;
      // Chat durations read back past intermediate prompts until the
      // previous reply stamp. A prepend can change those durations even
      // when every row below a prompt still has the same source objects.
      if (chatView && suffixStart > s) {
        while (boundary <= messageCount) {
          const msg = messages[boundary - 1]!;
          if (msg.role === "assistant" && msg.metadata?.ownerReply !== undefined) break;
          boundary++;
        }
      }
      while (boundary <= messageCount && !isSegmentBoundary(messages[boundary - 1])) boundary++;
      const lastDirty = Math.max(-1, ...dirty.filter(index => index < messageCount));
      // A user message (or notification) right after the boundary shares the boundary's bottom margin, so it
      // reads the rows before it; those can still change, so it is rebuilt.
      if (boundary < messageCount && messages[boundary].role !== "user" && lastDirty < boundary && boundary - s < messageCount - rebuildFrom) {
        rebuildFrom = s;
        rebuildTo = boundary;
        reusedSuffix = { cached, oldStart: boundary - shift };
      }
    }
    // Drop the entry before reusing its arrays so a throw mid-build cannot
    // leave a truncated entry behind.
    committedHistoryCaches.set(state, widthCaches.filter(entry => entry !== cached));
    if (!reusedSuffix) {
      const kept = rebuildFrom - s;
      const keptLines = kept === cached.messageCount - s ? cached.committedLines : cached.lineStarts[kept];
      if (options.reuseArrays && cached.ownsArrays) {
        // The previous result's arrays continue as this one's: copying several
        // arrays of every loaded row on each streaming frame cost more than the
        // rest of the build.
        lines = cached.lines;
        wrapContinuation = cached.wrapContinuation;
        wrapJoiners = cached.wrapJoiners;
        copyLines = cached.copyLines;
        lineAnchors = cached.lineAnchors;
        messageBounds = cached.messageBounds;
        for (const rows of [lines, wrapContinuation, wrapJoiners, copyLines, lineAnchors]) rows.length = keptLines;
        messageBounds.length = kept;
      } else {
        lines = cached.lines.slice(0, keptLines);
        wrapContinuation = cached.wrapContinuation.slice(0, keptLines);
        wrapJoiners = cached.wrapJoiners.slice(0, keptLines);
        copyLines = cached.copyLines.slice(0, keptLines);
        lineAnchors = cached.lineAnchors.slice(0, keptLines);
        messageBounds = cached.messageBounds.slice(0, kept);
      }
      // Bookkeeping arrays are private to the entry this build replaces.
      sourceRefs = cached.sourceRefs;
      sourceRefs.length = kept > 0 ? cached.sourceRefEnds[kept - 1] : 0;
      sourceRefEnds = cached.sourceRefEnds;
      sourceRefEnds.length = kept;
      lineStarts = cached.lineStarts;
      lineStarts.length = kept;
      dayStates = cached.dayStates;
      dayStates.length = kept;
      shownDay = kept > 0 ? dayStates[kept - 1]! : null;
    }
  }

  if (!cached) {
    committedErroredToolCallIds = committedErroredToolCalls(messages, startMessageIndex);
    erroredToolCallIds = withPendingErroredToolCalls(committedErroredToolCallIds, state.pendingAI);
  }

  // A cold switch clears the previous transcript, so show progress on the
  // first frame. Only fetching older pages above visible messages waits.
  if (startMessageIndex === 0 && isActiveConversationLoading(state)) {
    pushLine(
      `  ${theme.dim}${historyLoadingSpinnerText(state.conversationLoading!.startedAt)}${theme.reset}`,
      state,
      "conversation_loading",
    );
  }

  let segmentImages: HistoryImage[] = carriedImages;
  /** Whether the assistant segment being built has shown any row (a rebuild starts at a segment's start). */
  let segmentShown = false;
  for (let messageIndex = rebuildFrom; ; messageIndex++) {
    if (messageIndex >= rebuildTo) {
      // The kept rows below were built after the day the front now ends on; when it changed (an older
      // page brought the same day in above), their first day row is wrong, so they are built too.
      if (!reusedSuffix || !chatView) break;
      const before = reusedSuffix.oldStart - startMessageIndex - 1;
      if ((before >= 0 ? reusedSuffix.cached.dayStates[before] : null) === shownDay) break;
      reusedSuffix = null;
      rebuildTo = messageCount;
      if (messageIndex >= rebuildTo) break;
    }
    // The loading row counts as the first row of the message below it, so a
    // rebuild from that message drops the old frame instead of keeping it.
    lineStarts.push(lines.length);
    // Above the message's day row: the spinner belongs to no day.
    if (historyLoadingRow !== null && messageIndex === historyLoadingInsertIndex) {
      pushHistoryLoadingLine();
    }
    if (chatView) {
      const at = chatMessageTime(messages, messageIndex);
      pendingDay = at === null ? null : { key: localDayKey(at), at };
    }
    const msg = messages[messageIndex];
    const start = lines.length;
    appendMessageSourceRefs(msg, sourceRefs);
    sourceRefEnds.push(sourceRefs.length);
    const messagePlan = plan.messages[messageIndex - startMessageIndex];
    if (messagePlan?.kind === "hidden") {
      // Folded away: no rows, or only the blank row before the reply it led to.
      if (messagePlan.spacer && !continuesGroup(messageIndex) && userMessageNeedsTopMargin(messages, messageIndex)) pushLine("", msg, "user_margin_top");
      pushMessageBound(msg.role, start, lines.length, lines.length);
      pendingDay = null;
      dayStates.push(shownDay);
      continue;
    }
    if (messagePlan?.kind === "merged") {
      // The notification that started the live turn: no row of its own (its label leads
      // the Working row), only the blank line that separates the turn from the one above.
      // A prompt right after it (one it joined the turn of) brings that margin itself,
      // as does a bubble right above it (it was delivered into a turn whose work folded).
      // The chat shows no Working row for it (a quiet turn shows nothing), so no margin either.
      if (!chatView && messages[messageIndex + 1]?.role !== "user" && userMessageNeedsTopMargin(messages, messageIndex) && !followsBubble()) pushLine("", msg, "user_margin_top");
      pushMessageBound(msg.role, start, lines.length, lines.length);
    } else if (msg.role === "user" && messagePlan?.kind === "agent_message") {
      // Another agent's message (exo message): who sent it and why, then its text as that agent's.
      if (userMessageNeedsTopMargin(messages, messageIndex) && !followsBubble()) pushLine("", msg, "user_margin_top");
      pushLine(`${theme.dim}${truncateToWidth(`  ${messagePlan.provenance}`, availableWidth)}${theme.reset}`, msg, "agent_message_label");
      const contentStart = lines.length;
      pushBlock(msg, "agent_message", renderAssistantBlock(agentTextBlock(msg, messagePlan.body)));
      const contentEnd = lines.length;
      pushLine("", msg, "user_margin_bottom");
      pushMessageBound(msg.role, start, contentStart, contentEnd);
    } else if (msg.role === "user") {
      if (userMessageNeedsTopMargin(messages, messageIndex) && !followsBubble() && !joinsPrev(messageIndex)) pushLine("", msg, "user_margin_top");
      // The owner's own Discord/WhatsApp message reads as theirs: their words in their bubble.
      // Only the owner's words get that background; a parent conversation's prompt and a
      // notification shown in full (Ctrl+I) are automated, with why they are there below.
      const relay = ownerRelay(msg);
      const text = relay ? relayBubbleText(relay.text) : messagePlan?.kind === "from" && messagePlan.text !== undefined ? messagePlan.text : msg.text;
      const from = messagePlan?.kind === "from" ? messagePlan.label
        : messagePlan?.kind === "notification" ? messagePlan.provenance ?? notificationProvenance(messagePlan.label, null) : null;
      // Untagged history's notifications have no automation metadata, but are not the owner's words either.
      const background = messagePlan?.kind !== "notification" && ownerWords(msg.text, msg.metadata?.automation) ? theme.userBg : theme.automatedUserBg;
      const rendered = renderUserMessageCached(msg, text, availableWidth, msg.images, background, bubbleSide);
      const sideStart = lines.length;
      // His reply (r in the history): what it answers, right above his bubble.
      const repliesTo = msg.metadata?.replyTo;
      if (repliesTo && !relay && !repeatsQuote(messageIndex)) pushLine(quoteRow(repliesTo, availableWidth, hisQuoteRight(rendered.lines)), msg, "reply_quote");
      const pushedFrom = lines.length;
      pushBlock(msg, "user_content", rendered);
      const contentStart = firstRowSince(pushedFrom, "user_content");
      const contentEnd = lines.length;
      const flow = userMessageFlowMetadataCached(msg, text, availableWidth, msg.images, background, bubbleSide);
      if (flow && flow.starts.length === contentEnd - contentStart) {
        for (let row = 0; row < flow.starts.length; row++) {
          lineAnchors[contentStart + row].userFlowDocument = flow.document;
          lineAnchors[contentStart + row].userFlowStart = flow.starts[row];
          lineAnchors[contentStart + row].userFlowEnd = flow.starts[row + 1] ?? flow.end;
          lineAnchors[contentStart + row].userFlowText = flow.texts[row];
        }
      }
      const reacted = reactions.size > 0 ? reactions.get(chatIdOf(msg) ?? "") : undefined;
      if (reacted) pushLine(reactionChip(reacted, rendered.lines, bubbleSide), msg, "reaction_chip");
      const provenance = relay ? relayProvenance(msg.text, relay.source) : from ?? automationProvenance(msg.metadata?.automation);
      if (provenance) pushLine(edgeProvenanceLabel(provenance, availableWidth, bubbleSide), msg, "automation_label");
      // Sent while the link was down (sendecho.ts): pending until it is back.
      else if (isOfflineSend(state, msg)) pushLine(edgeProvenanceLabel("sending…", availableWidth, bubbleSide), msg, "automation_label");
      else if (isPendingAuthEcho(state, msg)) pushLine(edgeProvenanceLabel("waiting for sign-in", availableWidth, bubbleSide), msg, "automation_label");
      pushImages(pastedImages(msg, msg.images, state.convId), "user_image");
      onHisSide(sideStart);
      // In a group the next bubble stacks right under this one.
      if (!continuesGroup(messageIndex)) pushLine("", msg, "user_margin_bottom");
      pushMessageBound(msg.role, start, contentStart, contentEnd);
    } else if (msg.role === "assistant") {
      // AI messages: content blocks, then metadata
      let contentStart = lines.length;
      const assistantPlan = messagePlan?.kind === "assistant" ? messagePlan : null;
      if (messages[messageIndex - 1]?.role !== "assistant") segmentShown = false;
      msg.blocks.forEach((block, blockIndex) => {
        if (assistantPlan?.hidden?.[blockIndex]) return;
        // An agent chat's exo message reads as the agent's message.
        if (chatView && assistantPlan?.sends?.[blockIndex]) {
          pushAgentSend(msg, block);
          return;
        }
        // A split reply can reveal the calls between its two parts in
        // Messages. Chat keeps just the reply, even on a partial page.
        if (chatView && (block.type === "tool_call" || block.type === "tool_result")) return;
        const rendered = renderAssistantBlock(block, foldsCalls && msg !== durableSleepAssistant);
        // A reply can follow a sent update in the same group. Separate only
        // its first visible block, keeping fragments of one reply together.
        if (!segmentShown && lines.length === start && joinsPrev(messageIndex) && rendered.lines.length) {
          pushAgentMargin(msg);
          contentStart = lines.length;
        }
        pushBlock(block, "assistant_block", rendered);
      });
      segmentImages.push(...attachedImages(msg.blocks));
      if (lines.length > contentStart) segmentShown = true;
      const nextMessage = stored[storedIndex(messageIndex) + 1];
      const nextContinuesAssistantSegment = nextMessage?.role === "assistant"
        || (storedIndex(messageIndex) === stored.length - 1 && state.pendingAI?.role === "assistant");
      const metadata = nextContinuesAssistantSegment
        ? null
        : assistantSegmentMetadata(stored, storedIndex(messageIndex)) ?? assistantRunMetadata(stored, storedIndex(messageIndex));
      // Folded work that shows nothing (a turn a notice split, its first part all folded) leaves no lone metadata line.
      const foldedAway = assistantPlan?.hidden != null && !segmentShown && segmentImages.length === 0;
      // A group's info line is its last message's.
      const metadataLines = nextContinuesAssistantSegment || continuesGroup(messageIndex) || ((assistantPlan?.metaHidden || foldedAway) && msg !== durableSleepAssistant)
        ? []
        : chatView
          ? renderChatMetadata(chatTurnMetadata(stored, storedIndex(messageIndex), metadata), { ...chatMetadataOptions, active: msg === durableSleepAssistant })
          : renderMetadata(metadata, { ...metadataOptions, active: msg === durableSleepAssistant });
      if (metadataLines.length > 0) trimTrailingBlankAssistantContent(contentStart);
      // Attached images close the visible message (the run of fragments), right before its metadata.
      if (!nextContinuesAssistantSegment) {
        pushImages(segmentImages, "assistant_image");
        segmentImages = [];
      }
      const contentEnd = lines.length;
      for (let i = 0; i < metadataLines.length; i++) {
        pushLine(metadataLines[i], msg, "assistant_metadata", i);
      }
      pushMessageBound(msg.role, start, contentStart, contentEnd);
    } else if (msg.role === "system" && msg.metadata?.kind === FOLDER_AGENTS_NOTICE_KIND) {
      // The agents working in this folder, as told to the model: folded away
      // (an informational notice), and under Ctrl+I an automated bubble, never the user's.
      if (userMessageNeedsTopMargin(messages, messageIndex) && !followsBubble()) pushLine("", msg, "user_margin_top");
      const contentStart = lines.length;
      pushBlock(msg, "system_message", renderUserMessageCached(msg, msg.text, availableWidth, undefined, theme.automatedUserBg, bubbleSide));
      const contentEnd = lines.length;
      pushLine(edgeProvenanceLabel(FOLDER_AGENTS_PROVENANCE, availableWidth, bubbleSide), msg, "automation_label");
      if (bubbleSide === "left") for (let row = contentStart; row < lineAnchors.length; row++) lineAnchors[row]!.bubbleLeft = true;
      pushLine("", msg, "user_margin_bottom");
      pushMessageBound(msg.role, start, contentStart, contentEnd);
    } else if (msg.role === "system" && isSentMessageEntry(msg)) {
      pushSentMessage(msg, () => {
        // From its turn's start, or his message when that came later (he joined the turn).
        const start = sentWorkStartedAt(stored, storedIndex(messageIndex));
        const since = ownerWaitingSince(stored, storedIndex(messageIndex));
        return start === null ? since : since === null ? start : Math.max(start, since);
      }, { next: continuesGroup(messageIndex), repeatsQuote: repeatsQuote(messageIndex) });
    } else if (msg.role === "system" && isReactionEntry(msg)) {
      // A chip under the message it reacts to, never a row of its own.
      pushMessageBound(msg.role, start, start, lines.length);
    } else if (msg.role === "system" && msg.metadata?.kind === FAILED_SEND_KIND) {
      // His message the daemon refused (sendecho.ts): his bubble where he sent it, marked.
      const failed = failedSendFor(state, msg);
      if (userMessageNeedsTopMargin(messages, messageIndex) && !followsBubble()) pushLine("", msg, "user_margin_top");
      const pushedFrom = lines.length;
      pushBlock(msg, "user_content", renderUserMessageCached(msg, msg.text, availableWidth, failed?.images, theme.userBg, bubbleSide));
      const contentStart = firstRowSince(pushedFrom, "user_content");
      const contentEnd = lines.length;
      pushLine(edgeErrorLabel(`✗ not delivered: ${failed?.reason ?? "refused"}`, availableWidth, bubbleSide), msg, "automation_label");
      pushImages(pastedImages(msg, failed?.images, state.convId), "user_image");
      onHisSide(contentStart);
      pushLine("", msg, "user_margin_bottom");
      pushMessageBound(msg.role, start, contentStart, contentEnd);
    } else if (msg.role === "system" && msg.metadata?.kind === CONTEXT_COMPACTION_FINISHED_KIND) {
      pushLine("", msg, "compaction_margin_top");
      const contentStart = lines.length;
      pushLine(`  ${theme.muted}${compactionFinishedDivider(availableWidth)}${theme.reset}`, msg, "compaction_finished");
      const contentEnd = lines.length;
      pushLine("", msg, "compaction_margin_bottom");
      pushMessageBound(msg.role, start, contentStart, contentEnd);
    } else if (msg.role === "system_instructions") {
      // Instructions are read and edited in /instructions, never in the history.
      pushMessageBound(msg.role, start, start, lines.length);
    } else if (chatView && msg.role === "system" && !automationProvenance(msg.metadata?.automation)) {
      // An error, a warning or a local notice (`Model set to …`) reads as it does with Ctrl+O, a blank row apart from the messages around it.
      if (lines.length > 0 && !isVisuallyBlankLine(lines[lines.length - 1]!)) pushLine("", msg, "sent_margin_top");
      const contentStart = lines.length;
      pushBlock(msg, "chat_notice", renderSystemMessage(msg.text, availableWidth, msg.color));
      pushMessageBound(msg.role, start, contentStart, lines.length);
    } else {
      pushBlock(msg, "system_message", renderSystemMessage(msg.text, availableWidth, msg.color));
      const provenance = automationProvenance(msg.metadata?.automation);
      if (provenance) pushLine(edgeProvenanceLabel(provenance, availableWidth), msg, "automation_label");
      pushMessageBound(msg.role, start, start, lines.length);
    }
    // A message that showed nothing leaves the day as it was.
    pendingDay = null;
    dayStates.push(shownDay);
  }

  if (reusedSuffix) {
    const { cached: previous, oldStart } = reusedSuffix;
    const s = startMessageIndex;
    const oldLine = previous.lineStarts[oldStart - s];
    const oldRef = previous.sourceRefEnds[oldStart - s - 1];
    const lineShift = lines.length - oldLine;
    const refShift = sourceRefs.length - oldRef;
    if (options.reuseArrays && previous.ownsArrays && lineShift === 0 && refShift === 0
      && messageCount === previous.messageCount) {
      // Same-height front (the loading row animating): patch it into the
      // previous arrays rather than copying every row behind it.
      const committedBounds = previous.messageCount - s;
      const patch = <T>(target: T[], front: T[], length: number) => {
        for (let i = 0; i < front.length; i++) target[i] = front[i];
        target.length = length;
        return target;
      };
      lines = patch(previous.lines, lines, previous.committedLines);
      wrapContinuation = patch(previous.wrapContinuation, wrapContinuation, previous.committedLines);
      wrapJoiners = patch(previous.wrapJoiners, wrapJoiners, previous.committedLines);
      copyLines = patch(previous.copyLines, copyLines, previous.committedLines);
      lineAnchors = patch(previous.lineAnchors, lineAnchors, previous.committedLines);
      messageBounds = patch(previous.messageBounds, messageBounds, committedBounds);
      lineStarts = patch(previous.lineStarts, lineStarts, committedBounds);
      dayStates = patch(previous.dayStates, dayStates, committedBounds);
      sourceRefEnds = patch(previous.sourceRefEnds, sourceRefEnds, committedBounds);
      sourceRefs = patch(previous.sourceRefs, sourceRefs, previous.sourceRefs.length);
    } else {
      for (let row = oldLine; row < previous.committedLines; row++) {
        lines.push(previous.lines[row]);
        wrapContinuation.push(previous.wrapContinuation[row]);
        wrapJoiners.push(previous.wrapJoiners[row]);
        copyLines.push(previous.copyLines[row]);
        lineAnchors.push(previous.lineAnchors[row]);
      }
      for (let i = oldStart - s; i < previous.messageCount - s; i++) {
        const bound = previous.messageBounds[i];
        messageBounds.push(lineShift === 0 ? bound : {
          ...bound,
          start: bound.start + lineShift,
          end: bound.end + lineShift,
          contentStart: bound.contentStart + lineShift,
          contentEnd: bound.contentEnd + lineShift,
        });
        lineStarts.push(previous.lineStarts[i] + lineShift);
        dayStates.push(previous.dayStates[i]!);
        sourceRefEnds.push(previous.sourceRefEnds[i] + refShift);
      }
      for (let i = oldRef; i < previous.sourceRefs.length; i++) sourceRefs.push(previous.sourceRefs[i]);
    }
    segmentImages = previous.carriedImages;
    shownDay = dayStates.length > 0 ? dayStates[dayStates.length - 1]! : null;
  }

  if (cacheable) {
    const entry: CommittedHistoryCache = {
      key: cacheKey,
      startMessageIndex,
      messageCount,
      sourceRefs,
      sourceRefEnds,
      lineStarts,
      dayStates,
      committedLines: lines.length,
      erroredToolCallIds,
      liveChronoTexts,
      planSignatures: signatures,
      committedErroredToolCallIds: committedErroredToolCallIds!,
      lastContinuesIntoPending,
      durableSleepIndex,
      carriedImages: segmentImages,
      historyLoadingRow,
      historyLoadingInsertIndex,
      ownsArrays: options.reuseArrays === true,
      lines,
      wrapContinuation,
      wrapJoiners,
      copyLines,
      lineAnchors,
      messageBounds,
    };
    const others = (committedHistoryCaches.get(state) ?? []).filter(other => other !== cached && !sameRefs(other.key, cacheKey));
    committedHistoryCaches.set(state, [entry, ...others].slice(0, COMMITTED_HISTORY_CACHE_WIDTHS));
  }

  // With no turn below it, the loading row trails the committed rows, outside
  // the cache like the streaming rows, so a cached build never keeps a stale frame.
  if (historyLoadingRow !== null && historyLoadingInsertIndex === state.messages.length) {
    pushHistoryLoadingLine();
  }

  const pushSentBubble = (qm: (typeof queued)[number], queuedIndex: number) => {
    const grouped = groups?.queued[queuedIndex];
    if (!followsBubble() && !grouped?.prev) pushLine("", qm, "user_margin_top");
    const at = qm.createdAt ?? now;
    pendingDay = { key: localDayKey(at), at };
    const relayed = ownerRelayedText(qm.text, qm.automation ? { automation: qm.automation } : null);
    const text = relayed === null ? qm.text : relayBubbleText(relayed);
    const bubble = renderUserMessageCached(qm, text, availableWidth, qm.images, theme.userBg, bubbleSide);
    const sideStart = lines.length;
    const repliesTo = qm.replyTo ? quoteForChatId(state, qm.replyTo) : null;
    if (repliesTo && !grouped?.repeatsQuote) pushLine(quoteRow(repliesTo, availableWidth, hisQuoteRight(bubble.lines)), qm, "reply_quote");
    const pushedFrom = lines.length;
    pushBlock(qm, "user_content", bubble);
    const contentStart = firstRowSince(pushedFrom, "user_content");
    const flow = userMessageFlowMetadataCached(qm, text, availableWidth, qm.images, theme.userBg, bubbleSide);
    if (flow && flow.starts.length === lines.length - contentStart) {
      for (let row = 0; row < flow.starts.length; row++) {
        lineAnchors[contentStart + row].userFlowDocument = flow.document;
        lineAnchors[contentStart + row].userFlowStart = flow.starts[row];
        lineAnchors[contentStart + row].userFlowEnd = flow.starts[row + 1] ?? flow.end;
        lineAnchors[contentStart + row].userFlowText = flow.texts[row];
      }
    }
    // Queued while the link is down: the daemon doesn't have it yet.
    if (state.daemonLinkDown && qm.optimistic) pushLine(edgeProvenanceLabel("sending…", availableWidth, bubbleSide), qm, "automation_label");
    pushImages(pastedImages(qm, qm.images, state.convId), "user_image");
    onHisSide(sideStart);
    if (!grouped?.next) pushLine("", qm, "user_margin_bottom");
    pendingDay = null;
  };
  tail.forEach((item, index) => {
    if ("queued" in item) return pushSentBubble(item.queued, index);
    const at = item.sent.metadata?.startedAt;
    pendingDay = at === undefined ? null : { key: localDayKey(at), at };
    pushSentMessage(item.sent, () => {
      const start = sentWorkStartedAt(stored, item.index);
      const since = ownerWaitingSince(stored, item.index);
      return start === null ? since : since === null ? start : Math.max(start, since);
    }, groups?.queued[index] ?? { next: false });
    pendingDay = null;
  });
  // Currently streaming AI message — no margins. The chat view shows a reply on
  // its way as one working row and nothing of a quiet turn; a quiet turn his
  // queued message waits on shows the Working row (its work stays hidden).
  const waitsOnQueue = chatView && plan.pending?.chat === "quiet" && queued.length > 0;
  const pendingChat = waitsOnQueue ? "owner" : plan.pending?.chat;
  // Its clock runs from his oldest queued message, as it does from his message once taken.
  const queuedSince = waitsOnQueue ? Math.min(...queued.map(qm => qm.createdAt ?? Infinity)) : Infinity;
  if (state.pendingAI && !(chatView && pendingChat === "quiet")) {
    const start = lines.length;
    const pendingPlan = plan.pending;
    const chatTyping = chatView && pendingChat === "owner";
    if (pendingPlan && isStreaming(state) && state.pendingAI.metadata?.startedAt !== state.suppressPendingAIMetadataStartedAt && !(chatTyping && chatTurnSleepsInline(state))) {
      const chatMetadata = Number.isFinite(queuedSince) && state.pendingAI.metadata
        ? { ...state.pendingAI.metadata, startedAt: queuedSince }
        : chatTurnMetadata(state.messages, state.messages.length, state.pendingAI.metadata);
      pushChromeLine(chatTyping ? chatWorkingRow(chatMetadata, now, chatRetrying(state)) : workingRow(state.pendingAI.metadata, pendingPlan), state.pendingAI, "turn_working");
    }
    // The newest step, when already committed, sits under the working row.
    if (pendingPlan?.revealed) pushBlock(pendingPlan.revealed, "assistant_block", renderAssistantBlock(pendingPlan.revealed));
    state.pendingAI.blocks.forEach((block, blockIndex) => {
      if (pendingPlan?.hidden?.[blockIndex]) return;
      pushBlock(block, "assistant_block", renderAssistantBlock(block));
    });
    const pendingImages = chatTyping ? [...segmentImages] : [...segmentImages, ...attachedImages(state.pendingAI.blocks)];
    segmentImages = [];
    // Terminal stream notices (abort/error/watchdog) arrive just before
    // streaming_stopped. Keep pendingAI around for reconciliation, but do not
    // render metadata-only pending state next to the notice: if no assistant
    // content was persisted, that line disappears one frame later and flickers.
    const terminalNoticePendingStop = isTerminalStreamNotice(state.messages[state.messages.length - 1])
      && state.pendingAI.metadata?.startedAt === state.suppressPendingAIMetadataStartedAt;
    const pendingMetadataSuppressed = state.pendingAI.metadata?.startedAt === state.suppressPendingAIMetadataStartedAt;
    const shouldRenderPendingMetadata = !chatTyping && !pendingMetadataSuppressed && (state.pendingAI.blocks.length > 0 || (
      state.contextCompactionStartedAt == null
      && state.pendingAICommittedIndex === null
      && !terminalNoticePendingStop
    ));
    const metadata = pendingAssistantSegmentMetadata(state) ?? pendingAssistantRunMetadata(state);
    const metadataLines = shouldRenderPendingMetadata
      ? renderMetadata(metadata, { ...metadataOptions, now: inlineSleepMetadataEndedAt(state) ?? undefined })
      : [];
    const compactionStartedAt = state.contextCompactionStartedAt;
    const compactionActive = compactionStartedAt != null;
    const connectionWaitStartedAt = state.connectionWaitStartedAt;
    const connectionWaitActive = connectionWaitStartedAt != null;
    if (metadataLines.length > 0 || compactionActive || connectionWaitActive) trimTrailingBlankAssistantContent(start);
    pushImages(pendingImages, "assistant_image");
    const contentEnd = lines.length;
    for (let i = 0; i < metadataLines.length; i++) pushLine(metadataLines[i], state.pendingAI, "assistant_metadata", i);
    if (compactionActive) {
      pushLine("", state.pendingAI, "compaction_margin_top");
      pushLine(
        `  ${theme.dim}${compactionSpinnerText(compactionStartedAt)}${theme.reset}`,
        state.pendingAI,
        "compaction_spinner",
      );
    }
    if (connectionWaitActive) {
      pushLine("", state.pendingAI, "connection_wait_margin_top");
      pushLine(
        `  ${theme.warning}${state.connectionWaitLabel ?? connectionWaitSpinnerText(connectionWaitStartedAt)}${theme.reset}`,
        state.pendingAI,
        "connection_wait_spinner",
      );
    }
    pushMessageBound(state.pendingAI.role, start, start, contentEnd);
  }

  // Live user-notice tail during streaming. These are buffered in state and
  // rendered after pendingAI so slash-command feedback stays visible at the
  // bottom instead of getting buried above a growing assistant message.
  for (const msg of state.streamingTailMessages ?? []) {
    const start = lines.length;
    pushBlock(msg, "streaming_tail", renderSystemMessage(msg.text, availableWidth, msg.color));
    pushMessageBound(msg.role, start, start, lines.length);
  }

  // Every other view: the queue after the live turn, each entry dimmed with when it goes.
  for (const qm of chatView ? [] : queued) {
    const relayed = ownerRelayedText(qm.text, qm.automation ? { automation: qm.automation } : null);
    // A queued notification (shown with Ctrl+I) reads like the delivered ones: an
    // automated bubble, dimmed, naming why it is there and when it will be delivered.
    const provenance = qm.automation?.kind === "exo_send" ? parentPromptLabel(qm.automation, conversationTitle)
      : qm.automation && relayed === null
        ? notificationProvenance(automationLabel(qm.automation), notificationSource(qm.text, qm.automation, conversationTitle))
        : automationProvenance(qm.automation);
    // One the daemon delivers at once (its turn sleeps in Chrono) reads as sent:
    // a plain bubble without a timing label.
    const delivering = isDeliveringQueuedMessage(state, qm);
    const timingLabel = [provenance, delivering ? null : queueTimingLabel(qm)].filter((label): label is string => Boolean(label)).join(" · ");
    if (!followsBubble()) pushLine("", qm, "queued_margin_top");
    // Render a dimmed user bubble
    const queuedText = relayed === null ? qm.text : relayBubbleText(relayed);
    const background = ownerWords(qm.text, qm.automation) ? theme.userBg : theme.automatedUserBg;
    const qr = renderUserMessageCached(qm, queuedText, availableWidth, qm.images, background, bubbleSide);
    const queuedPushedFrom = lines.length;
    for (let i = 0; i < qr.lines.length; i++) {
      pushLine(delivering ? qr.lines[i] : `${theme.muted}${qr.lines[i]}${theme.reset}`, qm, "queued_content", i);
      if (!delivering) lineAnchors[lines.length - 1].muted = true;
    }
    const queuedContentStart = firstRowSince(queuedPushedFrom, "queued_content");
    const flow = userMessageFlowMetadataCached(qm, queuedText, availableWidth, qm.images, background, bubbleSide);
    if (flow && flow.starts.length === qr.lines.length) {
      for (let row = 0; row < flow.starts.length; row++) {
        lineAnchors[queuedContentStart + row].userFlowDocument = flow.document;
        lineAnchors[queuedContentStart + row].userFlowStart = flow.starts[row];
        lineAnchors[queuedContentStart + row].userFlowEnd = flow.starts[row + 1] ?? flow.end;
        lineAnchors[queuedContentStart + row].userFlowText = flow.texts[row];
      }
    }
    // Timing label — right-aligned, muted italic
    if (timingLabel) pushLine(edgeProvenanceLabel(timingLabel, availableWidth, bubbleSide), qm, "queued_label");
    onHisSide(queuedContentStart);
  }

  // An entire page can be quiet work. Keep progress visible until there is
  // something to read, even while a background page would normally be silent.
  if (!options.partial && !lines.length && state.historyLoadingOlder) {
    pushLine(loadingText(), state, "history_loading");
  }

  return {
    lines,
    messageBounds,
    wrapContinuation,
    wrapJoiners,
    copyLines,
    lineAnchors,
    ...(options.partial ? { partial: true, startMessageIndex } : {}),
    revision: ++buildRevision,
  };
}
