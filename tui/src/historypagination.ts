import { inlineImagesActive, inlineImageCellSize } from "./inlineimages";
import { getViewStart } from "./chatscroll";
import { conversationScrollRestoreMissingTurns } from "./conversationscroll/position";
import type { HistoryViewport } from "./protocol";
import type { Message } from "./messages";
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
 * Longest the first paint of an opening window waits for older history when
 * that window cannot fill the screen (e.g. byte-budgeted tool-heavy turns).
 */
export const OPENING_FILL_HOLD_MS = 300;
/**
 * The same cap over /ssh, where the backfill needs a network round trip plus
 * up to a byte-budgeted page on the wire: 300 ms is less than that on a
 * ~100 ms link, so the partial window used to flash before older rows arrived.
 */
export const REMOTE_OPENING_FILL_HOLD_MS = 1500;

/** How long an opening window may wait for its backfill on this transport. */
export function openingFillHoldMs(remote: boolean): number {
  return remote ? REMOTE_OPENING_FILL_HOLD_MS : OPENING_FILL_HOLD_MS;
}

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
  const folded = !state.showTurnWork && !state.showToolOutput;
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

/** Use the painted rows to catch short pages, even on older daemons. */
export function needsOpeningBackfill(state: RenderState, pushed: boolean, restoring: boolean): boolean {
  return pushed || restoring || !state.convId || !opensAsChat(state, state.convId) || olderHistoryDue(state);
}

/** Start holding presentation of a just-opened window until it fills the screen. */
export function beginOpeningFillHold(state: RenderState, now = Date.now(), holdMs = OPENING_FILL_HOLD_MS): void {
  state.historyOpeningFillUntil = now + holdMs;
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

/**
 * Whether painting the rendered window now would show a partially filled
 * screen, or the top of the window (its pinned system instructions), that
 * older history, already on its way, is about to push down. Ends the hold
 * once a frame may be presented.
 */
export function shouldHoldOpeningFrame(state: RenderState, now = Date.now()): boolean {
  const until = state.historyOpeningFillUntil;
  if (until === null) return false;
  if (now < until && hasOlderHistoryCursor(state)
      && state.layout.totalLines - openingWindowLeadRows(state) < state.layout.messageAreaHeight) return true;
  state.historyOpeningFillUntil = null;
  return false;
}

export interface OlderHistoryRequest {
  convId: string;
  beforeEntryIndex: number;
  beforeBlockIndex: number;
  turns: number;
}

/** Whether the loaded window's start cursor has anything before it. */
export function hasOlderHistoryCursor(state: RenderState): boolean {
  return state.historyHasOlder && (state.historyStartIndex > 0 || state.historyStartBlockIndex > 0);
}

export function beginOlderHistoryLoad(state: RenderState, turns: number): OlderHistoryRequest | null {
  if (!state.convId || state.historyLoadingOlder || !hasOlderHistoryCursor(state)) return null;
  state.historyLoadingOlder = true;
  state.historyLoadingStartedAt = Date.now();
  return {
    convId: state.convId,
    beforeEntryIndex: state.historyStartIndex,
    beforeBlockIndex: state.historyStartBlockIndex,
    turns,
  };
}

function hasHistoryLayout(state: RenderState): boolean {
  // Folded tools and compaction markers can fill a page without rendering
  // a single row, even outside owner chat. Legacy agent messages can also
  // be discarded on receipt, leaving only the absolute window bounds.
  return state.layout.messageAreaHeight > 0 && (
    state.layout.totalLines > 0 || state.messages.length > 0 || state.historyTotalEntries > state.historyStartIndex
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
  // A byte-limited chat may cover the screen with a modest buffer. Save
  // the extra round trip until the reader actually starts scrolling.
  const bottomChat = state.scrollOffset === 0 && chatViewActive(state);
  const thresholdRows = Math.max(3, Math.ceil(state.layout.messageAreaHeight / (bottomChat ? 4 : 2)));
  return getViewStart(state) - openingWindowLeadRows(state) <= thresholdRows;
}

/**
 * A history window may begin inside a long AI entry. When the leading blocks of
 * that entry arrive (as the last message of `older`), join them onto the loaded
 * tail (the first message of `newer`) so every display entry stays one message.
 */
export function joinSplitAssistantEntry(older: Message[], newer: Message[]): void {
  const head = older.at(-1);
  const tail = newer[0];
  if (head?.role !== "assistant" || tail?.role !== "assistant") return;
  older.pop();
  newer[0] = { ...tail, blocks: [...head.blocks, ...tail.blocks] };
}
