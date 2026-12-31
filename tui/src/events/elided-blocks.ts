/**
 * Elided history blocks (protocol `history-folded-elision`).
 *
 * Chat can omit a whole run (elided.end). Ctrl+O fills those runs with
 * folded blocks. Ctrl+I, detail and search fetch the originals directly.
 *
 * Folded, the history shows a turn's reply and none of its work, so pages
 * requested folded arrive with the tool calls and thinking the view hides
 * emptied and marked `elided` with where they live. Nothing reads that content
 * until the work is shown: Ctrl+I and Ctrl+Shift+I, or a search that may land in it,
 * fetch it first (load_display_blocks) and act once it is in. A page that
 * arrives folded while the work is shown is filled in the same way.
 */
import { getViewStart, preserveViewportAcrossHistoryMutation, preserveViewportAcrossViewChange } from "../chatscroll";
import { saveAllMessagesPreference, saveTurnWorkPreference } from "../diagnostics";
import { prepareLayout } from "../historylayout";
import type { Block, ElidedBlockRef, Message } from "../messages";
import type { Event } from "../protocol";
import { chatViewActive, isProvisionalStale, type RenderState } from "../state";
import { jumpToSearchMatch } from "../search";
import { keptByCut, planHistoryTrimAboveView, restoreHistoryAboveView, topInView, trimHistoryAboveView, type HistoryCut } from "./history-trim";
import { omittedToolOutputIdsNearViewport, requestToolOutputs } from "./tool-outputs";
import type { DaemonActions } from "./types";

/** Most ranges one request names (the daemon accepts up to 1,000). */
const MAX_RANGES_PER_REQUEST = 500;
/** Size of an answer with folded blocks of runs Ctrl+O fills in: many screens of them, and quick to read, send and lay out. */
const FOLDED_RUNS_BYTES = 256 * 1024;

const refKey = (ref: ElidedBlockRef): string => `${ref.entry}:${ref.block}`;

function elidedRef(block: Block): ElidedBlockRef | undefined {
  return block.type === "tool_call" || block.type === "thinking" ? block.elided : undefined;
}

/**
 * Visit elided blocks (through message index `through`, none a trim at `cut`
 * would drop) until `visit` returns true.
 */
function forEachElided(state: RenderState, visit: (ref: ElidedBlockRef) => boolean | void, through = Number.POSITIVE_INFINITY, cut: HistoryCut | null = null): void {
  for (let index = cut?.at ?? 0; index < state.messages.length && index <= through; index++) {
    const message = state.messages[index]!;
    if (message.role !== "assistant") continue;
    for (let block = 0; block < message.blocks.length; block++) {
      const ref = elidedRef(message.blocks[block]!);
      if (ref && keptByCut(cut, index, block) && !state.elidedBlocksUnavailable.has(refKey(ref)) && visit(ref) === true) return;
    }
  }
}

/** Whether loaded history (through message `through`) still holds elided blocks the daemon may fill in. */
export function hasElidedBlocks(state: RenderState, through?: number): boolean {
  let found = false;
  forEachElided(state, () => (found = true), through);
  return found;
}

/**
 * The last message with a row in view. Showing the work keeps the first row
 * in view where it is, so what lies below this only grows off-screen.
 */
function lastMessageInView(state: RenderState): number {
  const last = state.messages.length - 1;
  const anchors = state.historyLineAnchors;
  const height = state.layout.messageAreaHeight;
  if (state.scrollOffset === 0 || height <= 0 || anchors.length === 0) return last;
  // This runs on every scrolled Messages frame. Index only the screen,
  // then stop at its newest owner instead of indexing the entire history.
  const start = getViewStart(state);
  const visible = new Set<object>();
  for (let row = start; row < Math.min(anchors.length, start + height); row++) visible.add(anchors[row]!.owner);
  for (let at = last; at >= 0; at--) {
    const message = state.messages[at]!;
    if (visible.has(message)) return Math.min(last, at + 1);
    if (message.role === "assistant") {
      for (const block of message.blocks) if (visible.has(block)) return Math.min(last, at + 1);
    }
  }
  return last;
}

/** The view shows (or is about to show) folded work, so elided blocks are needed. */
function needsElidedBlocks(state: RenderState): boolean {
  return state.showTurnWork || state.showToolOutput
    || state.unfoldAfterElidedLoad !== null || state.searchAfterElidedLoad !== null
    || (state.search?.barOpen === true && state.search.barMode === "search" && state.search.originChatFocus !== "btw");
}

/**
 * One range per entry, from its first elided block to its last, in history
 * order: the blocks between (tool results, text) are small and come back
 * unchanged, and a long turn is one range instead of hundreds.
 */
export function elidedBlockRanges(state: RenderState, limit = MAX_RANGES_PER_REQUEST, through?: number, cut: HistoryCut | null = null): Array<{ entry: number; start: number; end: number }> {
  const ranges: Array<{ entry: number; start: number; end: number }> = [];
  forEachElided(state, (ref) => {
    const last = ranges.at(-1);
    if (last && last.entry === ref.entry) {
      last.start = Math.min(last.start, ref.block);
      last.end = Math.max(last.end, ref.end ?? ref.block + 1);
      return;
    }
    if (ranges.length >= limit) return true;
    ranges.push({ entry: ref.entry, start: ref.block, end: ref.end ?? ref.block + 1 });
  }, through, cut);
  return ranges;
}

/**
 * Messages can expose calls between two parts of a reply that Chat hid
 * across a mid-run report. Fetch just those now on screen after Ctrl+O.
 * Only inspect anchors after layout, never while applying a page change.
 */
export function requestVisibleFoldedCalls(state: RenderState, daemon: Pick<DaemonActions, "loadDisplayBlocks">): void {
  if (!state.showAllMessages || !state.convId || !daemon.loadDisplayBlocks || state.elidedBlocksRequestId !== null
      || isProvisionalStale(state) || needsElidedBlocks(state)) return;
  const ranges: Array<{ entry: number; start: number; end: number }> = [];
  // Ctrl+O (also when a Chat page arrives after the toggle). Restore what is
  // in view first, then what is above it, leaving individual tool inputs
  // folded for Ctrl+I.
  const count = state.messages.length, inView = lastMessageInView(state);
  for (let i = 0; i < count && ranges.length < MAX_RANGES_PER_REQUEST; i++) {
    const message = state.messages[(inView - i + count) % count]!;
    if (message.role !== "assistant") continue;
    for (const block of message.blocks) {
      const ref = elidedRef(block);
      if (ref?.end === undefined || state.elidedBlocksUnavailable.has(refKey(ref))) continue;
      ranges.push({ entry: ref.entry, start: ref.block, end: ref.end });
      if (ranges.length === MAX_RANGES_PER_REQUEST) break;
    }
  }
  if (ranges.length) {
    state.elidedBlocksRequestRanges = ranges;
    state.elidedBlocksRequestId = daemon.loadDisplayBlocks(state.convId, ranges, FOLDED_RUNS_BYTES, true) ?? null;
    return;
  }
  const seen = new Set<string>();
  for (const row of state.layout.historyViewportRows) {
    const anchor = row && state.historyLineAnchors[row.lineIndex];
    if (anchor?.segment !== "assistant_block") continue;
    const block = anchor.owner as Block;
    const ref = block.type === "tool_call" && block.elided;
    if (!ref || seen.has(refKey(ref)) || state.elidedBlocksUnavailable.has(refKey(ref))) continue;
    seen.add(refKey(ref));
    ranges.push({ entry: ref.entry, start: ref.block, end: ref.block + 1 });
    if (ranges.length === MAX_RANGES_PER_REQUEST) break;
  }
  if (!ranges.length) return;
  state.elidedBlocksRequestRanges = ranges;
  state.elidedBlocksRequestId = daemon.loadDisplayBlocks(state.convId, ranges) ?? null;
}

/** What showing folded work (Ctrl+I, Ctrl+Shift+I) switches on. */
type Unfold = NonNullable<RenderState["unfoldAfterElidedLoad"]>;

/**
 * Scrolled up, showing work means laying out everything below the reader too:
 * up to a second in a long chat. Whether that is ready. If not, some more of it
 * was laid out, and the caller waits (state.preparingLayout) as it does for blocks.
 */
function laidOut(state: RenderState, view: Partial<RenderState>, about: object, messages: () => Message[]): boolean {
  if (state.scrollOffset === 0 || state.layout.messageAreaHeight <= 0 || prepareLayout(state, view, about, messages)) return true;
  state.preparingLayout = true;
  return false;
}

const unfoldLaidOut = (state: RenderState, unfold: Unfold): boolean => laidOut(state,
  unfold === "turn_work" ? { showTurnWork: true, showToolOutput: false } : { showToolOutput: true },
  state.messages, () => state.messages.slice(planHistoryTrimAboveView(state)?.at));

/** Whether folded work can show in this very frame: all fetched, and laid out. */
export function canUnfoldNow(state: RenderState, unfold: Unfold): boolean {
  return !hasElidedBlocks(state) && unfoldLaidOut(state, unfold);
}

/** Ctrl+O: fold everything to the chat, or to every turn's final response (`shown`), once that is laid out. Returns whether it is. */
export function switchAllMessages(state: RenderState, shown: boolean): boolean {
  state.allMessagesAfterLayout = shown;
  if (!laidOut(state, { showAllMessages: shown, showTurnWork: false, showToolOutput: false }, state.messages, () => state.messages)) return false;
  finishAllMessagesSwitch(state);
  return true;
}

/** Do what Ctrl+O is about to, laid out or not: the next key builds on it. */
export function finishAllMessagesSwitch(state: RenderState): void {
  const shown = state.allMessagesAfterLayout;
  if (shown === null) return;
  state.allMessagesAfterLayout = null;
  const unfolded = state.showTurnWork || state.showToolOutput;
  preserveViewportAcrossViewChange(state, () => {
    state.showAllMessages = shown;
    state.showTurnWork = false;
    state.showToolOutput = false;
    if (unfolded) restoreHistoryAboveView(state);
  });
  // A deferred switch finishes after the key handler checked the old
  // viewport. Chat may hide every turn that filled it.
  state.historyFillAwaitsLayout = state.historyHasOlder;
  if (unfolded) saveTurnWorkPreference(false);
  saveAllMessagesPreference(shown);
}

/**
 * After each frame and history change: fetch elided blocks while they are
 * needed, or, with none left, do what was waiting for them. Call it again on a
 * later tick while it leaves state.preparingLayout set.
 * Returns whether it changed the view (something waiting was applied).
 */
export function requestElidedBlocksIfNeeded(
  state: RenderState,
  daemon: Pick<DaemonActions, "loadDisplayBlocks" | "loadToolOutputs">,
): boolean {
  state.preparingLayout = false;
  if (state.allMessagesAfterLayout !== null) return switchAllMessages(state, state.allMessagesAfterLayout);
  if (state.preparingBlocks) {
    const held = state.preparingBlocks;
    state.preparingBlocks = null;
    handleDisplayBlocksLoaded(state, held, daemon);
    return state.preparingBlocks === null;
  }
  if (state.elidedBlocksRequestId !== null || !needsElidedBlocks(state)) return false;
  // A cached copy's entry indexes may be stale: wait for the open's answer before
  // asking for blocks. Work that is all here shows without it.
  if ((!state.convId || isProvisionalStale(state)) && hasElidedBlocks(state)) return false;
  // About to show the work: the history above the view goes rather than all its
  // work coming (history-trim.ts), and the work shows once what is in view and
  // above it is in; the rest below fills in after. The trim waits for the work
  // to show: the folded view keeps the history meanwhile.
  let through: number | undefined;
  let cut: HistoryCut | null = null;
  if (state.unfoldAfterElidedLoad !== null && state.searchAfterElidedLoad === null) {
    // A screen already filled in (at the bottom by the open's prefetch) shows at
    // once; the work around it is fetched right after, out of view.
    const bottom = state.scrollOffset === 0;
    if (bottom ? bottomScreenFilledIn(state) : walkScreenFromTop(state, () => true)) {
      const settled = settleElidedBlocks(state, daemon);
      if (settled) requestElidedBlocksIfNeeded(state, daemon);
      return settled;
    }
    // Chat left out whole runs there: only a part of them is on that screen.
    const screen = daemon.loadDisplayBlocks ? bottom ? bottomScreenRanges(state) : screenRangesFromTop(state) : [];
    if (screen.length > 0) {
      state.elidedBlocksRequestRanges = screen;
      state.elidedBlocksRequestId = daemon.loadDisplayBlocks!(state.convId!, screen, SCREEN_BYTES) ?? null;
      return false;
    }
    through = lastMessageInView(state);
    cut = planHistoryTrimAboveView(state);
  }
  const ranges = daemon.loadDisplayBlocks ? elidedBlockRanges(state, MAX_RANGES_PER_REQUEST, through, cut) : [];
  if (ranges.length === 0) {
    const settled = settleElidedBlocks(state, daemon);
    // Anything still elided (below the view) is fetched now that the work shows.
    if (settled && through !== undefined) requestElidedBlocksIfNeeded(state, daemon);
    return settled;
  }
  state.elidedBlocksRequestRanges = ranges;
  state.elidedBlocksRequestId = daemon.loadDisplayBlocks!(state.convId!, ranges) ?? null;
  return false;
}

// --- The newest screen ---
// After an open, the folded work of the newest screen is fetched in the
// background (prefetchBottomScreen), so Ctrl+I and Ctrl+Shift+I at the bottom show
// it without a round trip.

/** About one screen of tool calls and thinking: the prefetch's reply limit. */
export const PREFETCH_SCREEN_BYTES = 32 * 1024;
/** What Ctrl+I waits for: enough for a screen of long calls. */
const SCREEN_BYTES = 128 * 1024;

/** Rows a block shows at least once folded work is shown (Ctrl+I), at `cols` wide. */
function shownRows(block: Block, cols: number): number {
  const wrapped = (text: string) => text.split("\n").reduce((rows, line) => rows + Math.max(1, Math.ceil(line.length / cols)), 0);
  switch (block.type) {
    case "text": return block.text.trim() ? wrapped(block.text) : 0;
    case "thinking": return block.text.trim() ? wrapped(block.text) : 0;
    // Long non-shell calls collapse to a few rows; counting one row errs low.
    case "tool_call": return block.toolName === "bash" || block.toolName === "Bash" || block.toolName === "exec_command" ? wrapped(block.summary) : 1;
    case "tool_result": return 0;
  }
}

/** The rows and text columns history is shown in. */
function screenSize(state: RenderState): { height: number; cols: number } {
  return {
    height: state.layout.messageAreaHeight > 0 ? state.layout.messageAreaHeight : state.rows,
    cols: Math.max(20, (state.layout.chatWidth > 0 ? state.layout.chatWidth : state.cols) - 6),
  };
}

/**
 * Elided blocks from the bottom of the history up, until the blocks below them
 * fill a screen once folded work is shown. `visit` returns true to stop; the
 * result says whether the screen was filled without an elided block.
 */
function walkBottomScreen(state: RenderState, visit: (ref: ElidedBlockRef) => boolean | void): boolean {
  const { height, cols } = screenSize(state);
  let rows = 0;
  let clean = true;
  for (let index = state.messages.length - 1; index >= 0 && rows < height; index--) {
    const message = state.messages[index]!;
    if (message.role !== "assistant") {
      rows += message.role === "system_instructions" ? 0 : 2;
      continue;
    }
    for (let block = message.blocks.length - 1; block >= 0 && rows < height; block--) {
      const candidate = message.blocks[block]!;
      const ref = elidedRef(candidate);
      if (ref && !state.elidedBlocksUnavailable.has(refKey(ref))) {
        clean = false;
        if (visit(ref) === true) return false;
        rows += 1;
      } else {
        rows += shownRows(candidate, cols);
      }
    }
  }
  return clean;
}

/**
 * The bottom screen's elided blocks, newest first and one range each, so that
 * an answer cut at its limit has the newest: when a run Chat left out is among
 * them. Several short runs can share the same round trip. Budget a screen
 * of calls and their results over all of them, newest blocks first.
 */
function bottomScreenRanges(state: RenderState): Array<{ entry: number; start: number; end: number }> {
  const ranges: Array<{ entry: number; start: number; end: number }> = [];
  const limit = Math.min(MAX_RANGES_PER_REQUEST, Math.max(1, 2 * state.rows));
  let run = false;
  walkBottomScreen(state, ({ entry, block, end = block + 1 }) => {
    if (end > block + 1) run = true;
    for (let at = end - 1; at >= Math.max(block, end - limit) && ranges.length < limit; at--) {
      if (!state.elidedBlocksUnavailable.has(`${entry}:${at}`)) ranges.push({ entry, start: at, end: at + 1 });
    }
    return ranges.length >= limit;
  });
  return run ? ranges : [];
}

/**
 * The same scrolled up, where the first row in view stays: elided blocks from
 * there down. False when nothing says what is in view.
 */
function walkScreenFromTop(state: RenderState, visit: (ref: ElidedBlockRef) => boolean | void): boolean {
  const { height, cols } = screenSize(state);
  const top = topInView(state);
  if (!top) return false;
  let rows = 0;
  let clean = true;
  for (let index = top.message; index < state.messages.length && rows < height; index++) {
    const message = state.messages[index]!;
    if (message.role !== "assistant") {
      // The first may show no more than its last row.
      rows += index === top.message ? 0 : 2;
      continue;
    }
    const from = index === top.message ? top.block : 0;
    for (let block = from; block < message.blocks.length && rows < height; block++) {
      const candidate = message.blocks[block]!;
      const ref = elidedRef(candidate);
      if (ref && !state.elidedBlocksUnavailable.has(refKey(ref))) {
        clean = false;
        if (visit(ref) === true) return false;
        // Of a run, a round is a call and its result, often after some thinking.
        rows += Math.max(1, Math.floor(((ref.end ?? ref.block) - ref.block) / 3));
      } else if (index !== top.message || block !== from) {
        rows += shownRows(candidate, cols);
      }
    }
  }
  return clean;
}

/** Its ranges, in history order, when a run Chat left out is among them. Of a run, its first blocks. */
function screenRangesFromTop(state: RenderState): Array<{ entry: number; start: number; end: number }> {
  const ranges: Array<{ entry: number; start: number; end: number }> = [];
  let run = false;
  walkScreenFromTop(state, ({ entry, block, end = block + 1 }) => {
    if (end > block + 1) run = true;
    ranges.push({ entry, start: block, end: Math.min(end, block + 2 * state.rows) });
    return end - block >= 2 * state.rows || ranges.length === MAX_RANGES_PER_REQUEST;
  });
  return run ? ranges : [];
}

/** Whether the bottom screen, folded work shown, has nothing left to fetch. */
export function bottomScreenFilledIn(state: RenderState): boolean {
  return walkBottomScreen(state, () => true);
}

/**
 * After a folded open outside chat, fetch the newest screen's folded work, newest
 * first and at most PREFETCH_SCREEN_BYTES, without waiting on it. Called after
 * the first paint, so it never delays first content.
 */
export function prefetchBottomScreen(state: RenderState, daemon: Pick<DaemonActions, "loadDisplayBlocks">): void {
  if (!state.convId || !daemon.loadDisplayBlocks || state.elidedBlocksRequestId !== null || isProvisionalStale(state)) return;
  // Ctrl+O in chat shows messages, not tool inputs. Defer these to
  // explicit work, output or search requests.
  if (state.showTurnWork || state.showToolOutput || chatViewActive(state)) return;
  // Newest first, one range per block: a reply cut at its limit keeps the newest.
  const ranges: Array<{ entry: number; start: number; end: number }> = [];
  walkBottomScreen(state, (ref) => {
    if (ref.end !== undefined) return;
    ranges.push({ entry: ref.entry, start: ref.block, end: ref.block + 1 });
    return ranges.length >= MAX_RANGES_PER_REQUEST;
  });
  if (ranges.length === 0) return;
  state.elidedBlocksRequestRanges = ranges;
  state.elidedBlocksRequestId = daemon.loadDisplayBlocks(state.convId, ranges, PREFETCH_SCREEN_BYTES) ?? null;
}

/** Put fetched blocks in place of the elided ones they answer. */
export function applyDisplayBlocks(
  state: RenderState,
  ranges: Extract<Event, { type: "display_blocks_loaded" }>["ranges"],
  unavailable?: Set<string>,
): number {
  const loaded = new Map<number, Map<number, Block>>();
  for (const { entry, start, blocks } of ranges) {
    let of = loaded.get(entry);
    if (!of) loaded.set(entry, of = new Map());
    for (let at = 0; at < blocks.length; at++) of.set(start + at, blocks[at]!);
  }
  let patched = 0;
  for (const message of state.messages) {
    if (message.role !== "assistant") continue;
    let blocks: Block[] | null = null;
    let copied = 0;
    for (let index = 0; index < message.blocks.length; index++) {
      const block = message.blocks[index]!;
      const ref = elidedRef(block);
      const of = ref && loaded.get(ref.entry);
      if (!of) continue;
      let replacement: Block[];
      if (ref.end === undefined) {
        const full = of.get(ref.block);
        if (!full || elidedRef(full)) continue;
        if (full.type !== block.type
          || (full.type === "tool_call" && block.type === "tool_call" && full.toolCallId !== block.toolCallId)) {
          // The position still exists but the requested block is gone. A
          // full-length answer would otherwise trigger the same request again.
          unavailable?.add(refKey(ref));
          continue;
        }
        replacement = [full];
        patched++;
      } else {
        // Any part of a run may have come: what is before and after it stays elided.
        replacement = [];
        let left = ref.block;
        const leave = (end: number) => { if (end > left) replacement.push({ type: "thinking", text: "", elided: { ...ref, block: left, end } }); };
        for (let at = ref.block; at < ref.end; at++) {
          const full = of.get(at);
          if (!full) continue;
          leave(at);
          replacement.push(full);
          left = at + 1;
          patched++;
        }
        if (left === ref.block) continue;
        leave(ref.end);
      }
      // The original array may be shared with the SSH history cache.
      blocks ??= [];
      while (copied < index) blocks.push(message.blocks[copied++]!);
      copied = index + 1;
      for (const next of replacement) blocks.push(next);
    }
    if (blocks) message.blocks = blocks.concat(message.blocks.slice(copied));
  }
  // A folded range may have supplied entire rows. Invalidate the static
  // history render, which otherwise reuses a frame by messages identity.
  if (patched) state.messages = state.messages.slice();
  return patched;
}

export function handleDisplayBlocksLoaded(
  state: RenderState,
  event: Extract<Event, { type: "display_blocks_loaded" }>,
  daemon: Pick<DaemonActions, "loadDisplayBlocks" | "loadToolOutputs">,
): void {
  // Only one range request is active. A replacement history can reuse the
  // same coordinates for unrelated work, with no tool ids in a folded run.
  if (event.reqId !== state.elidedBlocksRequestId) return;
  if (showsWork(state) && !laidOut(state, {}, event, () => withDisplayBlocks(state, event.ranges))) {
    state.preparingBlocks = event;
    return;
  }
  const requested = state.elidedBlocksRequestRanges;
  state.elidedBlocksRequestId = null;
  state.elidedBlocksRequestRanges = [];
  patchPreservingView(state, event.ranges, state.elidedBlocksUnavailable);
  // Blocks the daemon no longer has (the history changed) are not asked for
  // again; a reply cut at its size limit is continued by the next request.
  if (!event.truncated) {
    for (const range of requested) {
      const answer = event.ranges.find(loaded => loaded.entry === range.entry && loaded.start === range.start);
      for (let block = range.start + (answer?.blocks.length ?? 0); block < range.end; block++) {
        state.elidedBlocksUnavailable.add(`${range.entry}:${block}`);
      }
    }
  }
  requestElidedBlocksIfNeeded(state, daemon);
}

const showsWork = (state: RenderState): boolean => state.showAllMessages || state.showTurnWork || state.showToolOutput;

/** The messages these blocks change, as they will be with them in; the history on screen stays as it is. */
function withDisplayBlocks(state: RenderState, ranges: Extract<Event, { type: "display_blocks_loaded" }>["ranges"]): Message[] {
  const next = { ...state, messages: state.messages.map(message => ({ ...message })) };
  applyDisplayBlocks(next, ranges);
  return next.messages.filter((message, index) => message.role === "assistant" && message.blocks !== (state.messages[index] as typeof message).blocks);
}

function patchPreservingView(
  state: RenderState,
  ranges: Extract<Event, { type: "display_blocks_loaded" }>["ranges"],
  unavailable?: Set<string>,
): void {
  const apply = () => applyDisplayBlocks(state, ranges, unavailable);
  if (showsWork(state)) preserveViewportAcrossHistoryMutation(state, apply);
  else apply();
}

/** A failed fetch: what was waiting for it goes ahead with what is loaded. */
export function handleDisplayBlocksError(state: RenderState, reqId: string | undefined, daemon: Pick<DaemonActions, "loadToolOutputs">): boolean {
  if (!reqId || reqId !== state.elidedBlocksRequestId) return false;
  for (const range of state.elidedBlocksRequestRanges) {
    for (let block = range.start; block < range.end; block++) state.elidedBlocksUnavailable.add(`${range.entry}:${block}`);
  }
  state.elidedBlocksRequestId = null;
  state.elidedBlocksRequestRanges = [];
  settleElidedBlocks(state, daemon);
  return true;
}

/** Everything is in: show the work (Ctrl+I, Ctrl+Shift+I) or run the search that waited. */
function settleElidedBlocks(state: RenderState, daemon: Pick<DaemonActions, "loadToolOutputs">): boolean {
  const unfold = state.unfoldAfterElidedLoad;
  const search = state.searchAfterElidedLoad;
  if (unfold === null && search === null) return false;
  if (unfold !== null && search === null && !unfoldLaidOut(state, unfold)) return false;
  state.unfoldAfterElidedLoad = null;
  state.searchAfterElidedLoad = null;
  if (unfold === "turn_work") {
    preserveViewportAcrossUnfold(state, () => {
      state.showTurnWork = true;
      state.showToolOutput = false;
    });
    saveTurnWorkPreference(true);
  } else if (unfold === "tool_output") {
    expandToolOutput(state, daemon);
  }
  if (search) jumpToSearchMatch(state, search.direction, search.fromPrompt);
  return true;
}

/** With nothing to trim, the same switch as when all the work was loaded already (focus.ts). */
function preserveViewportAcrossUnfold(state: RenderState, unfold: () => void): void {
  if (!planHistoryTrimAboveView(state)) return preserveViewportAcrossViewChange(state, unfold);
  preserveViewportAcrossHistoryMutation(state, () => {
    trimHistoryAboveView(state);
    unfold();
  });
}

/**
 * Ctrl+I's expansion: once the bodies around the viewport arrive, so rows do
 * not flash empty; the rest load as they scroll into view.
 */
export function expandToolOutput(state: RenderState, daemon: Pick<DaemonActions, "loadToolOutputs">): void {
  const toolCallIds = state.convId ? omittedToolOutputIdsNearViewport(state, { retry: true }) : [];
  if (toolCallIds.length === 0) {
    preserveViewportAcrossUnfold(state, () => { state.showToolOutput = true; });
    return;
  }
  state.showToolOutputAfterLoad = true;
  requestToolOutputs(state, daemon, toolCallIds);
}
