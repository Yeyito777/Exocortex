import { inlineImagesActive, inlineImageCellSize } from "./inlineimages";
import { getViewStart } from "./viewportscroll";
import { conversationScrollRestoreMissingTurns } from "./conversationscroll/position";
import type { ConversationHistoryLoadedEvent, DisplayEntry, HistoryViewport } from "./protocol";
import type { AIMessage, Block, Message } from "./messages";
import { chatViewActive, type RenderState } from "./state";

export const INITIAL_BUFFER_ADDITIONAL_TURNS = 10;
export const OLDER_HISTORY_PAGE_TURNS = 15;
/** Daemons reject history requests outside 1..100 turns. */
export const MAX_HISTORY_REQUEST_TURNS = 100;
/** Rows of the shortest ordinary turn: prompt, reply, metadata and a gap. */
const MIN_RENDERED_TURN_ROWS = 4;
/** Coarse steps keep the transport cache key stable across small resizes. */
const OPENING_TURNS_STEP = 5;

/**
 * Turns to request when opening a conversation: enough for a screen of the
 * shortest turns, so the first paint fills the viewport in one round trip.
 * The daemon's byte budget still bounds what long tool-heavy turns transfer.
 */
export function openingHistoryTurns(terminalRows: number): number {
  const rows = Number.isFinite(terminalRows) ? Math.max(1, terminalRows) : 24;
  const turns = Math.ceil(rows / MIN_RENDERED_TURN_ROWS / OPENING_TURNS_STEP) * OPENING_TURNS_STEP;
  return Math.min(MAX_HISTORY_REQUEST_TURNS, Math.max(OPENING_TURNS_STEP, turns));
}

/** Rows of the screen around history (title, prompt, status) before the first layout. */
const NON_HISTORY_ROWS = 6;
/** The daemon's accepted viewport range. */
const MAX_VIEWPORT_ROWS = 1000;
const MAX_VIEWPORT_COLS = 4000;

export function openingFolded(state: RenderState): boolean {
  return !state.showTurnWork && !state.showToolOutput;
}

/**
 * History viewport sent with an open, so the daemon can size the opening
 * window to fill it (plus a screen of scrollback) in rendered rows. Uses the
 * last layout, or the terminal size before the first one. Columns are the
 * width history is laid out at, not the narrower rows beside a task panel:
 * estimating at that width overstated each turn's rows, so the window came
 * back too short to fill the screen.
 */
export function openingViewport(state: RenderState): HistoryViewport {
  const rows = state.layout.messageAreaHeight > 0 ? state.layout.messageAreaHeight : state.rows - NON_HISTORY_ROWS;
  const cols = state.layout.chatWidth > 0 ? state.layout.chatWidth : state.cols;
  const clamp = (value: number, max: number) => Math.min(max, Math.max(1, Math.floor(Number.isFinite(value) ? value : 1)));
  // Folded turns are a few rows each, so the window needs more of them.
  const folded = openingFolded(state);
  // An owner chat shows as the chat (chatViewActive), which leaves quiet work out whole: more again.
  // The daemon knows which conversations are owner chats, also before the sidebar is in.
  const chat = folded && !state.showAllMessages;
  return {
    rows: clamp(rows, MAX_VIEWPORT_ROWS),
    cols: clamp(cols, MAX_VIEWPORT_COLS),
    ...(folded ? { folded } : {}),
    ...(chat ? { chat } : {}),
    ...(chat && inlineImagesActive() ? { imageCell: inlineImageCellSize() } : {}),
  };
}

// During SSH startup the sidebar may not have arrived. Let the daemon
// size the first page, then check the actual layout before asking for more.
function opensAsChat(state: RenderState, convId: string): boolean {
  if (state.showTurnWork || state.showToolOutput || state.showAllMessages) return false;
  const summary = state.sidebar.conversations.find(c => c.id === convId);
  return !summary || summary.ownerChat === true;
}

/**
 * A chat open already requests two screens. Skip the extra speculative
 * page for a bottom-pinned reader, including background copies. Keep it
 * for saved positions and for views with smaller opening budgets.
 */
export function openingBackfillTurns(state: RenderState, convId: string): number {
  if (!opensAsChat(state, convId)) return INITIAL_BUFFER_ADDITIONAL_TURNS;
  const position = state.conversationScroll.positions.get(convId);
  if ((position !== undefined && position !== 1) || (convId === state.convId && state.scrollOffset > 0)) {
    return INITIAL_BUFFER_ADDITIONAL_TURNS;
  }
  return 0;
}

/**
 * The same when a kept copy is shown meanwhile: the pages the copy has, as with
 * another number of them the answer replaces it. (A place kept as a percentage
 * is one of both pages.) Undefined, the usual choice, for a remote copy known
 * to be old: it is replaced anyway, and the link carries no page nobody asked for.
 */
export function copyBackfillTurns(state: RenderState, convId: string, copy: { backfill?: unknown } | null, copyMayStay: boolean): number | undefined {
  const position = state.conversationScroll.positions.get(convId);
  if (!copy || !copyMayStay || (typeof position === "number" && position !== 1)) return undefined;
  return copy.backfill ? INITIAL_BUFFER_ADDITIONAL_TURNS : 0;
}

/** Use the painted rows to catch short pages, even on older daemons. */
export function needsOpeningBackfill(state: RenderState, pushed: boolean, restoring: boolean): boolean {
  return pushed || restoring || !state.convId || !opensAsChat(state, state.convId) || olderHistoryDue(state);
}

/**
 * Rows at the top of the rendered window that older history will push away:
 * the pinned system instructions and the older-history spinner below them.
 */
function openingWindowLeadRows(state: RenderState): number {
  const anchors = state.historyLineAnchors;
  let rows = 0;
  while (rows < anchors.length) {
    const segment = anchors[rows]?.segment;
    if (segment !== "history_loading" && !segment?.startsWith("system_instructions_")) break;
    rows++;
  }
  return rows;
}

export interface OlderHistoryRequest {
  convId: string;
  beforeEntryIndex: number;
  beforeBlockIndex: number;
  turns: number;
  throughUserIndex?: number;
  /** Larger row target while scrolling through a remote chat. */
  viewport?: HistoryViewport;
}

/** Whether the loaded window's start cursor has anything before it. */
export function hasOlderHistoryCursor(state: RenderState): boolean {
  return state.historyHasOlder && (state.historyStartIndex > 0 || state.historyStartBlockIndex > 0);
}

export function beginOlderHistoryLoad(state: RenderState, turns: number): OlderHistoryRequest | null {
  if (!state.convId || state.historyLoadingOlder || !hasOlderHistoryCursor(state)) return null;
  state.historyLoadingOlder = true;
  state.historyLoadingStartedAt = Date.now();
  // gg needs the whole chat. Target a prompt to get past Chat's two-screen
  // limit on each round trip. Expanded pages have no row limit and keep
  // their smaller byte budget for tool-heavy turns.
  const jumping = state.pendingHistoryNavigation === "history_gg" && state.historyStartUserIndex > 0 && chatViewActive(state);
  // A fast wheel crosses more than two screens in one SSH round trip.
  // The daemon fills two windows per request. Ask it for four screens
  // while scrolling, keeping its usual byte limit and the small first paint.
  let viewport: HistoryViewport | undefined;
  if (state.sshRemote?.connected && state.scrollOffset > 0 && !state.pendingHistoryNavigation
      && !state.conversationScroll.pendingRestore && chatViewActive(state)) {
    viewport = openingViewport(state);
    viewport.rows = Math.min(MAX_VIEWPORT_ROWS, 2 * viewport.rows);
    turns = Math.max(turns, openingHistoryTurns(2 * viewport.rows));
  }
  return {
    convId: state.convId,
    beforeEntryIndex: state.historyStartIndex,
    beforeBlockIndex: state.historyStartBlockIndex,
    turns,
    ...(jumping && { throughUserIndex: Math.max(0, state.historyStartUserIndex - turns) }),
    ...(viewport && { viewport }),
  };
}

function hasHistoryLayout(state: RenderState): boolean {
  // A scroll during opening will finish laying out the loaded rows. Recheck
  // prefetch then, before treating the top of the suffix as the page edge.
  const deferred = state.deferredHistoryRender;
  if (state.scrollOffset > 0 && deferred?.convId === state.convId && !deferred.complete && chatViewActive(state)) return false;
  // Folded tools and compaction markers can fill a page without rendering
  // a single row, even outside owner chat. Legacy agent messages can also
  // be discarded on receipt. An unwind can leave all retained entries
  // before the window, with no rows or messages until the next page.
  return state.layout.messageAreaHeight > 0 && (
    state.layout.totalLines > 0 || state.messages.length > 0 || state.historyTotalEntries > 0
  );
}

/**
 * Whether to load older history now (shouldLoadOlderHistory). Asked before the
 * history has a layout (an /ssh startup paints only its connection progress
 * until the sidebar and tools arrive, while the open and its backfill may
 * already be in), the answer waits for the first frame that lays it out:
 * olderHistoryDueAfterLayout.
 */
export function olderHistoryDue(state: RenderState): boolean {
  state.historyFillAwaitsLayout = !hasHistoryLayout(state);
  return shouldLoadOlderHistory(state);
}

/** After a frame: an olderHistoryDue that waited for a layout, now that there is one. */
export function olderHistoryDueAfterLayout(state: RenderState): boolean {
  return state.historyFillAwaitsLayout && hasHistoryLayout(state) && olderHistoryDue(state);
}

/** Turns for the next older page: enough to reach a saved position in one go where possible. */
export function olderHistoryPageTurns(state: RenderState): number {
  if (state.pendingHistoryNavigation === "history_gg") return MAX_HISTORY_REQUEST_TURNS;
  // The older-page protocol counts raw turns. If the byte-limited opening
  // page was mostly hidden work, avoid many tiny sequential requests.
  const rows = Math.max(state.layout.messageAreaHeight, state.layout.totalLines);
  if (rows > 0 && state.messages.length > 2 * rows && chatViewActive(state)) return MAX_HISTORY_REQUEST_TURNS;
  const missing = conversationScrollRestoreMissingTurns(state);
  return Math.min(MAX_HISTORY_REQUEST_TURNS, Math.max(OLDER_HISTORY_PAGE_TURNS, missing));
}

/** Load before the viewport reaches the oldest rendered row. */
export function shouldLoadOlderHistory(state: RenderState): boolean {
  if (!state.convId || state.historyLoadingOlder || !hasOlderHistoryCursor(state)) return false;
  if (state.pendingHistoryNavigation) return true;
  // A saved position in older pages than were opened: fetch them before the first paint.
  if (conversationScrollRestoreMissingTurns(state) > 0) return true;
  if (!hasHistoryLayout(state)) return false;
  // Keep bottom-pinned opens cheap. Once scrolling, allow time for several
  // round trips: a chat page can consist entirely of hidden work. Count
  // visible rows so those pages keep the next request due. A fast wheel goes
  // up two screens in the ~100 ms a page of a big chat takes.
  const screens = state.scrollOffset > 0 ? 4 : chatViewActive(state) ? 0.25 : 0.5;
  const thresholdRows = Math.max(3, Math.ceil(state.layout.messageAreaHeight * screens));
  return getViewStart(state) - openingWindowLeadRows(state) <= thresholdRows;
}

/**
 * A refresh starting inside an entry uses stored block coordinates. The
 * existing Chat view may have replaced a whole run with one placeholder.
 * It may also belong to an older reply at the same index after a rewind.
 * Compare the overlap before joining, allowing live reply text corrections.
 */
export function retainedAssistantPrefix(
  loaded: AIMessage,
  incoming: Extract<DisplayEntry, { type: "ai" }>,
  start: number,
  cut: number,
): AIMessage | null {
  if (start > cut || loaded.metadata?.startedAt !== incoming.metadata?.startedAt) return null;
  const blocks: Block[] = [];
  let at = start;
  for (const block of loaded.blocks) {
    if (block.type === "thinking" && block.elided?.end !== undefined) {
      const run = block.elided;
      const end = block.elided.end;
      if (run.block !== at || end <= at) return null;
      if (at < cut) blocks.push(end <= cut ? block : { ...block, elided: { ...run, end: cut } });
      at = end;
      continue;
    }
    if (at < cut) blocks.push(block);
    else {
      // Unlike Chat ranges, a partial update always has one block per position.
      const next = incoming.blocks[at - cut];
      if (!next) break;
      if (block.type !== next.type) return null;
      if ("toolCallId" in block && "toolCallId" in next
          && (next.toolCallId !== block.toolCallId || next.toolName !== block.toolName)) return null;
      if (block.type === "thinking" && next.type === "thinking"
          && !block.elided && !next.elided && block.text !== next.text) return null;
    }
    at++;
  }
  return at < cut ? null : { ...loaded, blocks };
}

/** beforeBlockIndex is echoed even if a peer replaced or shortened
 * the entry. Check that the returned blocks actually reach the tail. */
export function splitPageFits(page: ConversationHistoryLoadedEvent, tail: Message | undefined): boolean {
  const head = page.entries.at(-1);
  if (tail?.role !== "assistant" || head?.type !== "ai" || !head.blocks.length
      || page.historyStartIndex + page.entries.length - 1 !== page.historyEndIndex) return false;
  if (head.metadata && tail.metadata) {
    if (head.metadata.startedAt !== tail.metadata.startedAt) return false;
    if (head.metadata.streamTurnId && tail.metadata.streamTurnId && head.metadata.streamTurnId !== tail.metadata.streamTurnId) return false;
  }
  let at = page.historyStartIndex === page.historyEndIndex ? page.historyStartBlockIndex ?? 0 : 0;
  for (const block of head.blocks) {
    const ref = block.type === "thinking" || block.type === "tool_call" ? block.elided : undefined;
    if (ref && (ref.entry !== page.historyEndIndex || ref.block !== at || (ref.end !== undefined && ref.end <= at))) return false;
    at = ref?.end ?? at + 1;
  }
  return at === page.historyEndBlockIndex;
}

/**
 * A history window may begin inside a long AI entry. When the leading blocks of
 * that entry arrive (as the last message of `older`), join them onto the loaded
 * tail (the first message of `newer`) so every display entry stays one message.
 */
export function joinSplitAssistantEntry(older: Message[], newer: Message[], tailIndex = 0): void {
  const head = older.at(-1);
  const tail = newer[tailIndex];
  if (head?.role !== "assistant" || tail?.role !== "assistant") return;
  older.pop();
  newer[tailIndex] = { ...tail, blocks: [...head.blocks, ...tail.blocks] };
}
