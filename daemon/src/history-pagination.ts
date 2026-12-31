import { voiceHistory } from "./voice-clips";
import { fitImageBox, historyImageLimits } from "@exocortex/shared/history-images";
import type { DisplayEntry } from "./display";
import type { ConversationRenderSnapshot, StoredDisplayHistoryPage } from "./conversations";
import type { HistoryUpdatedEvent, HistoryViewport } from "./protocol";
export type { HistoryViewport } from "./protocol";
import { trackToolCalls, exoMessageOf, isAutomatedUserPrompt, isLegacyAgentMessage, isInformationalNotice, isModelNotice, isOwnerPrompt, isReactionEntry, isReplyToolBoundary, isSentMessageEntry, ownerRelayedText, splitAgentMessageHeader, splitReplyReveal, splitReplyTextStart, type Block, type ImageAttachment } from "./messages";

export const INITIAL_HISTORY_TURNS = 5;
export const BUFFERED_HISTORY_TURNS = 15;
/** Largest `turns` a client may request in one history window. */
export const MAX_HISTORY_REQUEST_TURNS = 100;
/**
 * Approximate serialized size of one history window for clients that page
 * within entries. A single agent turn can span hundreds of tool rounds, so a
 * user-turn limit alone does not bound what an open or backfill transfers.
 */
export const HISTORY_PAGE_BYTE_BUDGET = 128 * 1024;
/**
 * Allow room for quiet turns and their metadata between visible Chat rows.
 * Older clients also need individual tool references for Ctrl+O.
 */
export const CHAT_OPENING_BYTE_BUDGET_PAGES = 4;
/** The same for one page back to a prompt (throughUserIndex): nothing shows until it is in, so it comes whole where it can. */
export const THROUGH_PROMPT_BYTE_BUDGET = 2 * 1024 * 1024;
const RECENT_HISTORY_IMAGE_PAYLOAD_ENTRIES = 8;
/** Blocks `start` to `end` of the display entry at an absolute history index. */
export interface DisplayBlockRange { entry: number; start: number; end: number }

/** Most ranges one load_display_blocks may name. */
export const MAX_DISPLAY_BLOCK_RANGES = 1_000;
/** Approximate serialized size at which a display_blocks_loaded response stops. */
export const DISPLAY_BLOCKS_RESPONSE_BYTES = 2 * 1024 * 1024;

/**
 * Rendered rows an opening window should cover: the client's visible history
 * height plus one more screen of scrollback above it.
 */
export const OPENING_WINDOW_VIEWPORTS = 2;

export function isValidHistoryViewport(value: unknown): value is HistoryViewport {
  const { rows, cols, folded, chat, imageCell } = (value ?? {}) as Partial<HistoryViewport>;
  return Number.isSafeInteger(rows) && rows! >= 1 && rows! <= 1000
    && Number.isSafeInteger(cols) && cols! >= 1 && cols! <= 4000
    && (folded === undefined || typeof folded === "boolean")
    && (chat === undefined || typeof chat === "boolean")
    && (imageCell === undefined || (!!imageCell && [imageCell.width, imageCell.height].every(n => Number.isFinite(n) && n >= 1 && n <= 4096)));
}

/** A load_conversation's initialBackfill, held to load_conversation_history's limits. */
export function isValidInitialBackfill(value: unknown): value is { reqId: string; turns: number; cachedEntryHashes?: string[] } {
  if (typeof value !== "object" || value === null) return false;
  const { reqId, turns, cachedEntryHashes } = value as { reqId?: unknown; turns?: unknown; cachedEntryHashes?: unknown };
  return typeof reqId === "string" && reqId.length > 0 && reqId.length <= 200
    && Number.isSafeInteger(turns) && (turns as number) >= 1 && (turns as number) <= 100
    && (cachedEntryHashes === undefined || Array.isArray(cachedEntryHashes));
}

export interface HistoryWindowOptions {
  /** With beforeEntryIndex, also include blocks before this index of that AI entry. */
  beforeBlockIndex?: number;
  /** Stop once the window reaches this many serialized bytes, cutting AI entries between tool rounds. */
  byteBudget?: number;
  /**
   * Stop once the window's estimated rendered rows cover OPENING_WINDOW_VIEWPORTS
   * screens of this viewport, rather than after a fixed number of turns.
   */
  viewport?: HistoryViewport;
  /** Reach back to the prompt with this absolute index, however many turns or rows that takes, within THROUGH_PROMPT_BYTE_BUDGET. */
  throughUserIndex?: number;
  /** Leave out the content of the work a folded client hides (elideFoldedWork). */
  elideFoldedWork?: boolean;
  /** Replace hidden Chat work with fetchable ranges before budgeting. */
  chatRanges?: boolean;
  /**
   * The conversation has a turn running: a folded client may show its newest
   * committed step. Chat needs only the newest committed call.
   */
  turnRunning?: boolean;
  /**
   * Given for a top-level conversation: whether a sender is one of its
   * subagents, whose messages a folded client shows no row for.
   */
  isOwnSubagent?: (id: string) => boolean;
}

export interface HistoryWindowLimits {
  byteBudget?: number;
  /** Prompts to include, automated ones too, in place of a number of turns. */
  prompts?: number;
  /** Estimated rendered rows after which the window is full. */
  rowTarget?: HistoryViewport & { isOwnSubagent?: (id: string) => boolean };
  /**
   * Pasted image payloads ride along only in budget the history itself left
   * over; otherwise they are dropped (as for old history) so a large screenshot
   * cannot crowd the turns around it out of the window. Clients fetch bounded
   * previews by image id.
   */
  optionalImagePayloads?: boolean;
  /**
   * Entries are elided (elideFoldedWork) before they count against the budget,
   * so a window covers the history a folded client shows, not the work it hides.
   */
  elideFoldedWork?: boolean;
  /** Replace hidden Chat work with fetchable ranges before budgeting. */
  chatRanges?: boolean;
  /** Keep possible live steps when a turn is running, even before the newest entry. */
  keepLastToolCall?: boolean;
}

/** Limits for a paged history window (opening or backfill) with these options, ending after `usersBeforeEnd` prompts. */
export function pageWindowLimits(options: HistoryWindowOptions, usersBeforeEnd: number): HistoryWindowLimits {
  const viewport = options.viewport;
  const chat = viewport?.folded === true && viewport.chat === true;
  const prompts = options.throughUserIndex === undefined ? 0 : usersBeforeEnd - options.throughUserIndex;
  const through = prompts > 0;
  return {
    byteBudget: options.byteBudget === undefined ? undefined
      : through ? THROUGH_PROMPT_BYTE_BUDGET
      : chat ? options.byteBudget * CHAT_OPENING_BYTE_BUDGET_PAGES : options.byteBudget,
    ...(through ? { prompts } : {}),
    ...(viewport ? { rowTarget: {
      rows: through ? Number.POSITIVE_INFINITY : viewport.rows * OPENING_WINDOW_VIEWPORTS,
      cols: viewport.cols,
      ...(chat && viewport.imageCell ? { imageCell: viewport.imageCell } : {}),
      ...(viewport.folded ? { folded: true, ...(viewport.chat ? { chat: true } : {}), ...(options.isOwnSubagent ? { isOwnSubagent: options.isOwnSubagent } : {}) } : {}),
    } } : {}),
    ...(chat && options.chatRanges ? { chatRanges: true } : {}),
    optionalImagePayloads: options.byteBudget !== undefined,
    ...(options.elideFoldedWork ? { elideFoldedWork: true, ...(options.turnRunning ? { keepLastToolCall: true } : {}) } : {}),
  };
}

// ── Folded-work elision ──────────────────────────────────────────────
// A client that folds turns (tui/src/turncollapse.ts) shows of an assistant
// entry only the reply after its last tool round, plus, for a turn still
// running, its newest step. Every tool call and thinking block up to the
// entry's last tool call is hidden, and those inputs and summaries are most of
// a tool-heavy turn's bytes. They go out empty, with where to fetch them from.
// Text and tool results (already without output) stay, and so does the last
// tool call of an entry a running turn may show as its newest step: every
// entry's while a turn runs (in Chat, only the newest call),
// otherwise a window's newest assistant entry's
// (a turn resumed after a daemon restart continues it without a new prompt).

/** Stored parts and page windows can both start after a complete tool round. */
export const startsRound = (blocks: readonly Block[], index: number): boolean =>
  index > 0 && blocks[index]!.type !== "tool_result" && blocks[index - 1]!.type === "tool_result";

/** Fold one stored block, including when Ctrl+O requests only part of a run. */
export function foldedWorkBlock(source: Block, entry: number, block: number): Block {
  if (source.type === "tool_call") {
    return { type: "tool_call", toolCallId: source.toolCallId, toolName: source.toolName, input: {}, summary: "", elided: { entry, block } };
  }
  if (source.type === "thinking" && source.text) return { type: "thinking", text: "", elided: { entry, block } };
  return source;
}

/**
 * The entry at absolute history index `index` with its folded-away tool calls
 * and thinking emptied and marked elided. Returns the entry itself when there
 * is nothing to leave out.
 */
export function elideFoldedWork(
  entry: DisplayEntry, index: number, keepLastToolCall: boolean,
  { newer, inProgress, wholeBlock, beforeBlock, remainingBytes }: {
    newer?: readonly DisplayEntry[]; inProgress?: boolean;
    /** Given when `entry` was read folded (HistoryWindowCandidate.folded): a block that stays in view, whole. */
    wholeBlock?: (block: number, remainingBytes: number) => Block;
    /** Restore only blocks which could make the requested page. */
    beforeBlock?: number;
    remainingBytes?: number;
  } = {},
): DisplayEntry {
  if (entry.type !== "ai") return entry;
  let lastToolCall = -1;
  for (let block = entry.blocks.length - 1; block >= 0; block--) {
    if (entry.blocks[block]!.type === "tool_call") { lastToolCall = block; break; }
  }
  const end = keepLastToolCall ? lastToolCall : lastToolCall + 1;
  // A sent message can divide one turn into several assistant entries. The
  // TUI decides which calls split a reply across the whole turn. Looking
  // only at the entry ending in calls can retain megabytes of hidden inputs.
  // planTurn only reveals split replies after the running turn finishes.
  let reveal = inProgress ? [] : splitReplyReveal(entry.blocks);
  if (reveal.length && newer?.length) {
    // Selection walks newest first. Only join for a possible split reply.
    const turn = entry.blocks.slice();
    let start = newer.length;
    while (start && newer[start - 1]!.type !== "user") start--;
    for (let i = newer.length - 1; i >= start; i--) {
      const part = newer[i]!;
      if (part.type === "ai") for (const block of part.blocks) turn.push(block);
    }
    reveal = splitReplyReveal(turn);
  }
  const shown = new Set(reveal);
  let blocks: Block[] | null = null;
  // A split reply can reveal megabytes of inputs. Its visibility depends
  // on the whole turn, but a page takes a suffix ending at its cursor.
  // Once even the restored inputs alone overflow, aiTailStart can reach
  // no further back than the start of this round (including an oversized
  // final round, which the first page must still deliver whole).
  let remaining = remainingBytes ?? Infinity;
  const limit = Math.min(beforeBlock ?? entry.blocks.length, entry.blocks.length);
  for (let block = limit - 1; block >= 0; block--) {
    const source = entry.blocks[block]!;
    if (block >= end || shown.has(block)) {
      if (wholeBlock && "elided" in source && source.elided) {
        blocks ??= entry.blocks.slice();
        const whole = wholeBlock(block, remaining);
        blocks[block] = whole;
        if (remaining < Infinity) remaining -= serializedBytes(whole);
      }
    } else {
      const elided = foldedWorkBlock(source, index, block);
      if (elided !== source) {
        blocks ??= entry.blocks.slice();
        blocks[block] = elided;
      }
    }
    if (remaining < 0 && startsRound(entry.blocks, block)) break;
  }
  return blocks ? { ...entry, blocks } : entry;
}

/**
 * Keep the reply, split reply text and attached images. A single reference
 * replaces each intervening run, including tool results and progress text.
 * Block coordinates always name the stored entry, even on a partial page.
 */
function chatEntry(entry: Extract<DisplayEntry, { type: "ai" }>, index: number, inProgress: boolean): DisplayEntry {
  const { blocks } = entry;
  const hidden = inProgress || entry.metadata?.ownerReply === false;
  // A notice can split a turn across entries. The client tests the length
  // across the whole turn: even a short fragment can complete its answer
  // or separate the last run of calls from an earlier progress update.
  const lastTool = blocks.findLastIndex(isReplyToolBoundary);
  const replyStart = hidden ? blocks.length : splitReplyTextStart(blocks, lastTool);
  // What it sent other agents (exo message): a chat only agents ran shows those (tui planAgentChat).
  const { open, failed, unmatchedFailures } = trackToolCalls(blocks);
  const compact: Block[] = [];
  let from = 0;
  let tool = false;
  const flush = (end: number) => {
    if (end > from) compact.push({ type: "thinking", text: "", elided: { entry: index, block: from, end, ...(tool ? { tool } : {}) } });
    tool = false;
  };
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    if ((block.type === "text" && i >= replyStart)
        // A notice can separate a send from its result, even across pages.
        // Keep the failure for the client's cross-fragment call matching.
        || (block.type === "tool_result" && (block.images?.length || unmatchedFailures?.has(block)))
        || (block.type === "tool_call" && !failed.has(block) && exoMessageOf(block))) {
      flush(i);
      compact.push(block);
      from = i + 1;
    } else if (block.type === "tool_call" && open.get(block.toolCallId) === block) {
      // Preserve the ID, not the input. A failure in the next fragment
      // belongs to this call, even if an earlier send used the same ID.
      flush(i);
      compact.push(foldedWorkBlock(block, index, i));
      from = i + 1;
    } else if (block.type === "tool_call" || block.type === "tool_result") tool = true;
  }
  flush(blocks.length);
  return { ...entry, blocks: compact };
}

export interface DisplayHistoryPage {
  /** Conversation/folder instructions stay pinned above every paged history window. */
  pinnedEntries: DisplayEntry[];
  entries: DisplayEntry[];
  startIndex: number;
  /** First included block of the entry at startIndex; nonzero only for a partial AI entry. */
  startBlockIndex: number;
  startUserIndex: number;
  endIndex: number;
  /** Blocks of the entry at endIndex included as the window's last (partial) entry. */
  endBlockIndex: number;
  totalEntries: number;
  hasOlder: boolean;
}

export interface HistoryWindowCandidate {
  index: number;
  entry: DisplayEntry;
  /** Serialized size of the whole entry when the caller already knows it. */
  bytes?: number;
  /** The stored tail alone already exceeds the page budget. Earlier blocks are absent. */
  partialTail?: boolean;
  /**
   * Set when the entry was read folded, every hidden block already elided:
   * reads the few blocks a folded client shows whole, newest first.
   */
  wholeBlock?: (block: number, remainingBytes: number) => Block;
  /** Set when a user entry came without its images' bytes: reads them. */
  withImages?: () => DisplayEntry;
}

export interface HistoryWindow {
  entries: DisplayEntry[];
  startIndex: number;
  startBlockIndex: number;
  /** User entries included in the window. */
  userEntries: number;
}

const serializedBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

// ── Rendered-row estimates ───────────────────────────────────────────
// Mirror the TUI's default presentation closely enough to size a window to a
// screen: text wraps at the content width, a tool call shows its summary, tool
// results and images' pixels stay out of the count (results are collapsed by
// default; image boxes depend on the terminal's cell size). Character wrapping
// never yields more rows than the TUI's word wrapping, so the estimate errs low
// and a window that reaches its row target fills at least that many rows.

/** Columns the TUI keeps around assistant content and the user bubble. */
const CONTENT_MARGIN_COLS = 4;
/** Rows around an assistant entry: its metadata line (when it has one) and the gap after it. */
const aiEntryChromeRows = (entry: Extract<DisplayEntry, { type: "ai" }>): number => (entry.metadata ? 2 : 1);
/** Rows around a user entry: the gap below its bubble. */
const USER_ENTRY_CHROME_ROWS = 1;
/** Estimating megabytes of one block is wasted work once it alone fills the target. */
const MAX_ESTIMATED_TEXT_CHARS = 256 * 1024;
/**
 * A non-shell tool call whose detail wraps past this many rows (e.g. a long
 * `exo` subagent prompt) shows only its first COLLAPSED_TOOL_CALL_ROWS and an
 * expand hint while tool output is collapsed (tui/src/blockrenderer.ts).
 */
const COLLAPSE_TOOL_CALL_AFTER_ROWS = 12;
const COLLAPSED_TOOL_CALL_ROWS = 8;
const SHELL_TOOL_NAMES = new Set(["bash", "Bash", "exec_command"]);

function wrappedRows(text: string, cols: number): number {
  const width = Math.max(1, cols);
  let rows = 0;
  for (const line of text.slice(0, MAX_ESTIMATED_TEXT_CHARS).split("\n")) {
    rows += Math.max(1, Math.ceil(line.length / width));
  }
  return rows;
}

export function estimateBlockRows(block: Block, cols: number): number {
  const contentCols = cols - CONTENT_MARGIN_COLS;
  switch (block.type) {
    case "thinking": {
      const text = block.text.replace(/^\n+|\n+$/g, "");
      return text.trim() ? wrappedRows(text, contentCols) : 0;
    }
    case "text":
      return wrappedRows(block.text.replace(/^\n+/, ""), contentCols);
    case "tool_call": {
      const rows = wrappedRows(block.summary ?? "", contentCols - 2);
      return rows > COLLAPSE_TOOL_CALL_AFTER_ROWS && !SHELL_TOOL_NAMES.has(block.toolName)
        ? COLLAPSED_TOOL_CALL_ROWS + 1
        : rows;
    }
    case "tool_result":
      return 0;
  }
}

export function estimateEntryRows(entry: DisplayEntry, cols: number): number {
  switch (entry.type) {
    case "system_instructions":
      return 0;
    case "user":
      return wrappedRows(entry.text, cols - 2 * CONTENT_MARGIN_COLS) + USER_ENTRY_CHROME_ROWS + (entry.images?.length ? 1 : 0);
    case "ai":
      return entry.blocks.reduce((rows, block) => rows + estimateBlockRows(block, cols), aiEntryChromeRows(entry));
    case "system":
      // A legacy agent_message entry, still in display pages built before Dec 12 2026: clients drop it.
      if (isLegacyAgentMessage(entry.metadata)) return 0;
      return wrappedRows(entry.text, cols - CONTENT_MARGIN_COLS) + 1;
  }
}

/** Rows of automated input cut to its start (tui planAutomation: at most 4 lines and 320 characters). */
function automatedBubbleRows(entry: Extract<DisplayEntry, { type: "user" | "system" }>, cols: number): number {
  return Math.min(4, wrappedRows(entry.text, cols - 2 * CONTENT_MARGIN_COLS)) + USER_ENTRY_CHROME_ROWS;
}

/**
 * Rows of an entry in a client that folds turns (tui/src/turncollapse.ts).
 * Entries arrive newest first, so `newerInTurn` says whether a newer assistant
 * entry of the same turn was already counted (this one then shows nothing).
 * An assistant entry shows only the text after its last tool round; one with none is a silent
 * turn, which folds under one row or into a run of background turns with
 * others, so it counts nothing. What the agent was told besides his words (a
 * notification, a message from one of a top-level conversation's own subagents
 * (`isOwnSubagent`), a notice to the model) shows only its start, unless it
 * carries the agent-message header (it then reads as from that agent). Like the unfolded estimate it errs low: work and run rows
 * and margins are not counted.
 */
export function estimateFoldedEntryRows(
  entry: DisplayEntry,
  cols: number,
  newerInTurn: boolean,
  isOwnSubagent?: (id: string) => boolean,
): number {
  switch (entry.type) {
    case "user": {
      const automation = entry.metadata?.automation;
      if (automation?.kind === "exo_send") {
        // An agent's message (exo message, with its header) reads as from that
        // agent: a provenance row and its body as text (tui turncollapse.ts).
        const { header, body } = splitAgentMessageHeader(entry.text);
        if (header) return estimateBlockRows({ type: "text", text: body }, cols) + 1;
        return automation.sourceId && isOwnSubagent?.(automation.sourceId) ? automatedBubbleRows(entry, cols) : estimateEntryRows(entry, cols);
      }
      // Prompts another conversation sent (above) read as prompts.
      if (!isAutomatedUserPrompt(entry.text, entry.metadata)) return estimateEntryRows(entry, cols);
      // The owner's relayed message shows as their bubble.
      const relayed = ownerRelayedText(entry.text, entry.metadata);
      if (relayed !== null) return estimateEntryRows({ ...entry, text: relayed }, cols);
      return automatedBubbleRows(entry, cols);
    }
    case "ai": {
      if (newerInTurn) return 0;
      const reply = foldedReplyRows(entry, cols);
      return reply > 0 ? aiEntryChromeRows(entry) + reply : 0;
    }
    case "system":
      if (isModelNotice(entry.metadata)) return automatedBubbleRows(entry, cols);
      return isInformationalNotice(entry) ? 0 : estimateEntryRows(entry, cols);
    default:
      return estimateEntryRows(entry, cols);
  }
}

/** A strip occupies one row of thumbnails, however many attachments.
 * Count the first (always shown), so hidden overflow never inflates it. */
function chatImageRows(entry: DisplayEntry, target: HistoryViewport): number {
  if (!target.imageCell) return 0;
  const image = entry.type === "user" && isOwnerPrompt(entry.text, entry.metadata) ? entry.images?.[0]
    : entry.type === "system" && isSentMessageEntry({ role: "system", metadata: entry.metadata }) ? entry.metadata?.sent?.images?.[0]
    : undefined;
  if (!image?.width || !image.height) return 0;
  const limits = historyImageLimits(target.cols, target.rows / OPENING_WINDOW_VIEWPORTS);
  return fitImageBox({ width: image.width, height: image.height }, limits.cols, limits.rows, target.imageCell).rows;
}

/**
 * Rows the owner chat shows for an entry (tui/src/turncollapse.ts planChat):
 * his own messages; of a turn the daemon stamped quiet (ownerReply: false, on
 * its newest assistant entry) only sent messages, agent messages (exo message,
 * in the sender's transcript) and errors; reactions are a
 * chip under his message. Other turns read as in the folded view.
 */
export function estimateChatEntryRows(
  entry: DisplayEntry,
  cols: number,
  newerInTurn: boolean,
  quietTurn: boolean,
): number {
  switch (entry.type) {
    case "user":
      // His reply (r) has a quote row above his bubble.
      return isOwnerPrompt(entry.text, entry.metadata) ? estimateEntryRows(entry, cols) + (entry.metadata?.replyTo ? 1 : 0) : 0;
    case "ai":
      if (quietTurn || newerInTurn) return 0;
      const reply = foldedReplyRows(entry, cols, false);
      return reply > 0 ? aiEntryChromeRows(entry) + reply : 0;
    case "system": {
      const message = { role: "system", metadata: entry.metadata };
      if (isReactionEntry(message)) return 0;
      // A sent message, or an error, stays in view in quiet work too (chatKeeps).
      if (isSentMessageEntry(message)) return estimateEntryRows(entry, cols) + (entry.metadata?.sent?.replyTo ? 1 : 0);
      // Notices that fold with the work (a compaction, the folder's agents) show in no chat.
      return isInformationalNotice(entry) ? 0 : estimateEntryRows(entry, cols);
    }
    default:
      return estimateEntryRows(entry, cols);
  }
}

/** Rows of the text after an assistant entry's last tool round (its reply when folded). */
function foldedReplyRows(entry: Extract<DisplayEntry, { type: "ai" }>, cols: number, showCalls = true): number {
  let rows = 0;
  for (let index = entry.blocks.length - 1; index >= 0; index--) {
    const block = entry.blocks[index]!;
    if (isReplyToolBoundary(block)) break;
    if (block.type === "text" && block.text.trim()) rows += estimateBlockRows(block, cols);
  }
  // A reply split by its last tool calls also shows its first part and those
  // calls, each on one row (tui/src/blockrenderer.ts foldedToolCallRow).
  for (const index of splitReplyReveal(entry.blocks)) {
    const block = entry.blocks[index]!;
    // Chat keeps the text but skips calls even in a split reply.
    if (showCalls || block.type !== "tool_call") rows += block.type === "tool_call" ? 1 : estimateBlockRows(block, cols);
  }
  return rows;
}

function hasImagePayload(entry: DisplayEntry): boolean {
  return entry.type === "user" && !!entry.images?.some((image) => image.base64.length > 0);
}

function withoutImagePayloads(entry: Extract<DisplayEntry, { type: "user" }>): DisplayEntry {
  return { ...entry, images: entry.images!.map(compactImageForHistory) };
}

function sliceAIEntry(entry: Extract<DisplayEntry, { type: "ai" }>, start: number, end?: number): DisplayEntry {
  return { ...entry, blocks: entry.blocks.slice(start, end) };
}

/**
 * Where a window may begin inside an AI entry: the first block of each
 * provider round, so a tool call is never separated from its result. Returns
 * the latest round start whose tail covers `rows.needed`, else 0 (the whole
 * entry) when it fits the budget, else the earliest round start whose tail
 * fits `remaining` bytes; when nothing fits and the window is still empty, the
 * last round (or 0 when the entry has no rounds); otherwise -1.
 */
function aiTailStart(
  blocks: Block[],
  remaining: number,
  required: boolean,
  rows?: { needed: number; cols: number; wholeFits: boolean; chrome: number },
): number {
  let tailBytes = 0;
  let tailRows = rows?.chrome ?? 0;
  let fitting = -1;
  let lastRound = -1;
  for (let index = blocks.length - 1; index > 0; index--) {
    tailBytes += serializedBytes(blocks[index]) + 1;
    if (rows) tailRows += estimateBlockRows(blocks[index]!, rows.cols);
    if (!startsRound(blocks, index)) continue;
    if (lastRound < 0) lastRound = index;
    if (tailBytes > remaining) break;
    fitting = index;
    if (rows && tailRows >= rows.needed) return index;
  }
  if (rows?.wholeFits) return 0;
  if (fitting > 0) return fitting;
  if (!required) return -1;
  return lastRound > 0 ? lastRound : 0;
}

/**
 * Select a history window walking backward from an end cursor. Entries are
 * taken whole until `turns` user turns are included, the estimated rendered
 * rows reach the row target (or, instead of both, until `prompts` prompts
 * are included), or, with a byte budget, the next entry would
 * overflow it. An AI entry that overflows either limit is cut at a round
 * boundary so long agent turns page the same way as many short turns. The
 * window always includes something when a candidate exists.
 *
 * `candidates` must be in descending index order starting at the entry at
 * `endIndex` when `endBlockIndex` is nonzero, else at `endIndex - 1`.
 */
export function selectHistoryWindow(
  candidates: Iterable<HistoryWindowCandidate>,
  turns: number,
  endIndex: number,
  endBlockIndex = 0,
  limits: HistoryWindowLimits = {},
): HistoryWindow {
  const { byteBudget, prompts, rowTarget, optionalImagePayloads, elideFoldedWork: elide, keepLastToolCall = false } = limits;
  const safeTurns = prompts !== undefined ? Number.POSITIVE_INFINITY : Math.max(1, Math.floor(Number.isFinite(turns) ? turns : 1));
  const selected: DisplayEntry[] = [];
  /** Entries whose image payloads were set aside, by position in `selected`. */
  const withImages = new Map<number, { entry: () => DisplayEntry; extraBytes: number }>();
  let startIndex = endIndex;
  let startBlockIndex = endBlockIndex;
  let usedBytes = 0;
  let usedRows = 0;
  let userEntries = 0;
  let countedTurns = 0;
  /** A newer assistant entry of the turn being walked was already counted. */
  let aiNewerInTurn = false;
  /** A newer assistant entry of the window was already walked. */
  let aiNewerInWindow = false;
  // Mirror planChat/continuationStart (tui/src/turncollapse.ts). A prompt
  // delivered after its answer started is part of the same run. The work
  // *before* that prompt is hidden too, even across consecutive reports.
  let runStart: number | undefined;
  let carriedOn = false;
  let hasNewerCall = false;
  // As in planChat, a quiet stamp also hides unstamped work going
  // backwards through automated prompts. An owner's prompt ends the run.
  let quietTurn = false;
  let unstampedReply: DisplayEntry | undefined;
  for (const candidate of candidates) {
    const value = candidate.entry;
    let inProgress = false;
    let keepStep = keepLastToolCall || !aiNewerInWindow;
    if (rowTarget?.chat && value.type === "ai") {
      runStart = value.metadata?.startedAt;
      inProgress = value.metadata?.ownerReply === undefined && (carriedOn || (keepLastToolCall && userEntries === 0));
      // Only one committed step can be current. Don't pay for the last
      // tool input of every fragment of a long running turn.
      keepStep = !aiNewerInWindow || (keepLastToolCall && !hasNewerCall && value.metadata?.ownerReply === undefined);
      if (value.metadata?.ownerReply !== undefined || value.blocks.some(block => block.type === "tool_call")) hasNewerCall = true;
    } else if (rowTarget?.chat && value.type === "user") {
      const midRun = runStart !== undefined && value.metadata != null && runStart < value.metadata.startedAt;
      carriedOn = midRun || value.metadata?.automation?.kind === "daemon_restart";
      if (!midRun) runStart = undefined;
    }
    const source = elide && !limits.chatRanges
      ? elideFoldedWork(candidate.entry, candidate.index, keepStep, {
        newer: aiNewerInTurn ? selected : undefined, inProgress, wholeBlock: candidate.wholeBlock,
        beforeBlock: candidate.index === endIndex ? endBlockIndex : undefined,
        remainingBytes: byteBudget === undefined ? undefined : byteBudget - usedBytes,
      })
      : candidate.entry;
    if (candidate.entry.type === "ai") aiNewerInWindow = true;
    let entry = endBlockIndex > 0 && candidate.index === endIndex && source.type === "ai"
      ? sliceAIEntry(source, 0, endBlockIndex)
      : source;
    if (limits.chatRanges && entry.type === "ai") entry = chatEntry(entry, candidate.index, inProgress);
    // Never stringify a sparse tail as a whole entry. The unread prefix
    // alone would cost one JSON null per block on every backfill.
    let bytes = candidate.partialTail ? Infinity
      : entry !== candidate.entry || candidate.bytes === undefined ? serializedBytes(entry) : candidate.bytes;
    if (candidate.withImages && entry.type === "user") {
      withImages.set(selected.length, {
        entry: candidate.withImages,
        extraBytes: entry.images!.reduce((sum, image) => sum + 4 * Math.ceil(image.sizeBytes / 3), 0),
      });
    } else if (optionalImagePayloads && entry.type === "user" && hasImagePayload(entry)) {
      const full = entry;
      const fullBytes = bytes;
      entry = withoutImagePayloads(entry);
      bytes = serializedBytes(entry);
      withImages.set(selected.length, { entry: () => full, extraBytes: fullBytes - bytes });
    }
    const rowsNeeded = rowTarget ? rowTarget.rows - usedRows : undefined;
    const overBytes = byteBudget !== undefined && usedBytes + bytes > byteBudget;
    if (rowTarget?.chat && entry.type === "ai" && !aiNewerInTurn) {
      if (entry.metadata?.ownerReply !== undefined) quietTurn = !entry.metadata.ownerReply;
      else if (quietTurn && !inProgress) unstampedReply = entry;
    }
    const entryRows = !rowTarget || inProgress ? 0
      : rowTarget.chat ? estimateChatEntryRows(entry, rowTarget.cols, aiNewerInTurn, quietTurn) + chatImageRows(entry, rowTarget)
      : rowTarget.folded ? estimateFoldedEntryRows(entry, rowTarget.cols, aiNewerInTurn, rowTarget.isOwnSubagent)
      : estimateEntryRows(entry, rowTarget.cols);
    if (entry.type === "ai") aiNewerInTurn = true;
    else if (entry.type === "user") {
      aiNewerInTurn = false;
      if (rowTarget?.chat && entryRows > 0) {
        // An unstamped answer to an owner still shows, even immediately
        // before a quiet run. We only know its prompt now.
        if (unstampedReply) usedRows += estimateChatEntryRows(unstampedReply, rowTarget.cols, false, false);
        quietTurn = false;
      }
      unstampedReply = undefined;
    }
    if (overBytes || (entry.type === "ai" && rowsNeeded !== undefined && entryRows > rowsNeeded)) {
      // A compact entry has different block offsets. Never make a raw
      // pagination cursor out of an index in its shortened block array.
      if (limits.chatRanges) {
        if (overBytes && selected.length > 0) break;
      } else if (entry.type !== "ai") {
        if (selected.length > 0) break;
      } else {
        const tailStart = aiTailStart(
          entry.blocks,
          byteBudget === undefined ? Number.POSITIVE_INFINITY : byteBudget - usedBytes,
          selected.length === 0,
          // Raw tool rows cannot fill a folded viewport. On byte overflow,
          // take every complete round that fits instead of stopping on hidden rows.
          rowsNeeded === undefined || (rowTarget?.folded && overBytes) ? undefined
            : { needed: rowsNeeded, cols: rowTarget!.cols, wholeFits: !overBytes, chrome: aiEntryChromeRows(entry) },
        );
        if (tailStart < 0) break;
        if (tailStart > 0) {
          const tail = sliceAIEntry(entry, tailStart);
          selected.push(tail);
          if (withImages.size) usedBytes += serializedBytes(tail);
          startIndex = candidate.index;
          startBlockIndex = tailStart;
          break;
        }
      }
    }
    selected.push(entry);
    usedBytes += bytes;
    usedRows += entryRows;
    startIndex = candidate.index;
    startBlockIndex = 0;
    if (entry.type === "user") {
      // SQLite derives the absolute user cursor from every prompt in the window,
      // including wakes and reports that do not consume the chat's turn limit.
      userEntries++;
      if (userEntries === prompts) break;
      if ((!rowTarget?.chat || entryRows > 0) && ++countedTurns >= safeTurns) break;
    }
    if (rowTarget && usedRows >= rowTarget.rows) break;
  }
  // Newest first, restore the image payloads that still fit.
  for (const [position, { entry, extraBytes }] of withImages) {
    if (position >= selected.length || selected[position]!.type !== "user") continue;
    if (byteBudget !== undefined && usedBytes + extraBytes > byteBudget) continue;
    selected[position] = entry();
    usedBytes += extraBytes;
  }
  selected.reverse();
  return { entries: selected, startIndex, startBlockIndex, userEntries };
}

/**
 * Slice display history on user-turn boundaries (and, with a byte budget,
 * between the tool rounds of an oversized AI entry).
 *
 * The absolute cursor addresses entries after system instructions have been
 * removed. That keeps the cursor stable while instructions remain pinned at the
 * top of every initial/canonical payload.
 */
export function pageDisplayHistory(
  allEntries: DisplayEntry[],
  turns: number,
  beforeEntryIndex?: number,
  options: HistoryWindowOptions = {},
): DisplayHistoryPage {
  const pinnedEntries = allEntries.filter((entry) => entry.type === "system_instructions");
  const historyEntries = allEntries.filter((entry) => entry.type !== "system_instructions");
  const endIndex = Math.max(0, Math.min(
    beforeEntryIndex === undefined ? historyEntries.length : Math.floor(beforeEntryIndex),
    historyEntries.length,
  ));
  const endBlockIndex = endIndex < historyEntries.length ? Math.max(0, Math.floor(options.beforeBlockIndex ?? 0)) : 0;
  const candidates = function* (): Generator<HistoryWindowCandidate> {
    for (let index = endBlockIndex > 0 ? endIndex : endIndex - 1; index >= 0; index--) {
      yield { index, entry: historyEntries[index]! };
    }
  };
  const usersBeforeEnd = historyEntries.slice(0, endIndex).filter((entry) => entry.type === "user").length;
  const window = selectHistoryWindow(candidates(), turns, endIndex, endBlockIndex, pageWindowLimits(options, usersBeforeEnd));

  return {
    pinnedEntries,
    entries: window.entries,
    startIndex: window.startIndex,
    startBlockIndex: window.startBlockIndex,
    startUserIndex: usersBeforeEnd - window.userEntries,
    endIndex,
    endBlockIndex,
    totalEntries: historyEntries.length,
    hasOlder: window.startIndex > 0 || window.startBlockIndex > 0,
  };
}

/**
 * Bound an already paginated canonical refresh for clients that page within
 * entries. Older loaded history is preserved client-side, so only the newest
 * budgeted window needs to cross the wire.
 */
export function budgetHistoryUpdatedEvent(event: HistoryUpdatedEvent, byteBudget = HISTORY_PAGE_BYTE_BUDGET, folded = false, chatRanges = false): HistoryUpdatedEvent {
  if (event.historyStartIndex === undefined || event.historyStartBlockIndex) return event;
  const pinnedEntries = event.entries.filter((entry) => entry.type === "system_instructions");
  const pageEntries = event.entries.filter((entry) => entry.type !== "system_instructions");
  const pageStart = event.historyStartIndex;
  const candidates = function* (): Generator<HistoryWindowCandidate> {
    for (let offset = pageEntries.length - 1; offset >= 0; offset--) {
      yield { index: pageStart + offset, entry: pageEntries[offset]! };
    }
  };
  // A refresh must budget the same representation as an open. Otherwise
  // one hidden tool input can cut the window inside the last turn, leaving
  // the client without enough matching blocks to keep its loaded prefix.
  const window = selectHistoryWindow(candidates(), Number.MAX_SAFE_INTEGER, pageStart + pageEntries.length, 0, {
    byteBudget, chatRanges, elideFoldedWork: folded, optionalImagePayloads: folded, keepLastToolCall: folded && !!event.pendingAI,
  });
  if (window.startIndex === pageStart && window.startBlockIndex === 0) {
    return folded ? { ...event, entries: [...pinnedEntries, ...window.entries] } : event;
  }
  const droppedUsers = pageEntries.slice(0, window.startIndex - pageStart).filter((entry) => entry.type === "user").length;
  return {
    ...event,
    entries: [...pinnedEntries, ...window.entries],
    historyStartIndex: window.startIndex,
    historyStartUserIndex: (event.historyStartUserIndex ?? 0) + droppedUsers,
    ...(window.startBlockIndex > 0 ? { historyStartBlockIndex: window.startBlockIndex } : {}),
    hasOlderHistory: true,
  };
}

const compactImageForHistory = (image: ImageAttachment): ImageAttachment => ({
  mediaType: image.mediaType,
  base64: "",
  sizeBytes: image.sizeBytes,
  ...(image.imageId ? { imageId: image.imageId } : {}),
  ...(image.width ? { width: image.width, height: image.height } : {}),
});

export function compactHistoryImages(data: ConversationRenderSnapshot): ConversationRenderSnapshot {
  return {
    ...data,
    entries: data.entries.map((entry, index) => entry.type === "user"
      && entry.images?.length
      && index < data.entries.length - RECENT_HISTORY_IMAGE_PAYLOAD_ENTRIES
      ? { ...entry, images: entry.images.map(compactImageForHistory) }
      : entry),
  };
}

export function buildHistoryUpdatedEvents(
  data: ConversationRenderSnapshot,
  options: { resetHistoryWindow?: boolean } = {},
): {
  legacy: HistoryUpdatedEvent;
  paginated: HistoryUpdatedEvent;
} {
  const compactData = compactHistoryImages(data);
  const entries = voiceHistory(compactData.entries);
  const page = pageDisplayHistory(entries, BUFFERED_HISTORY_TURNS);
  const base = {
    type: "history_updated" as const,
    convId: compactData.convId,
    contextTokens: compactData.contextTokens,
    toolOutputsIncluded: compactData.toolOutputsIncluded,
    pendingAI: compactData.pendingAI ?? null,
    ...(options.resetHistoryWindow ? { resetHistoryWindow: true } : {}),
  };
  return {
    legacy: { ...base, entries },
    paginated: {
      ...base,
      entries: [...page.pinnedEntries, ...page.entries],
      historyStartIndex: page.startIndex,
      historyStartUserIndex: page.startUserIndex,
      historyTotalEntries: page.totalEntries,
      hasOlderHistory: page.hasOlder,
    },
  };
}

/** Build the paginated canonical refresh directly from the durable projection. */
export function buildStoredHistoryUpdatedEvent(
  page: StoredDisplayHistoryPage,
  pendingAI: NonNullable<HistoryUpdatedEvent["pendingAI"]> | null = null,
): HistoryUpdatedEvent {
  return {
    type: "history_updated",
    convId: page.convId,
    entries: voiceHistory([...page.pinnedEntries, ...page.entries]),
    historyStartIndex: page.startIndex,
    historyStartUserIndex: page.startUserIndex,
    historyTotalEntries: page.totalEntries,
    hasOlderHistory: page.hasOlder,
    contextTokens: page.contextTokens,
    toolOutputsIncluded: false,
    pendingAI,
  };
}
