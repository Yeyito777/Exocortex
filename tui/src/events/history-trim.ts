/**
 * Trimming the loaded history above the view when folded work is shown, and
 * putting it back when the view folds again.
 *
 * A folded window covers far more history than the unfolded view needs (its
 * pages leave the work out, and a long turn's work sits between its prompt and
 * reply), so fetching all of its work would cost more than the unfolded view
 * ever loaded. Showing the work (Ctrl+O, Ctrl+I) drops the history above the
 * view instead, except about UNFOLD_KEEP_BLOCKS blocks right above the first
 * one in view; scrolling up pages the rest back in, in full. Folding again puts
 * back what was dropped: what is left folds to much less, often only the live
 * turn, which drew at the top of the pane until older pages came back a round
 * trip later.
 */
import { getViewStart } from "../chatscroll";
import { joinSplitAssistantEntry } from "../historypagination";
import type { Block, ElidedBlockRef, Message } from "../messages";
import type { RenderState } from "../state";
import { isClientOnlyHistoryRow } from "../sendecho";

/** Blocks (a message counts as a few) kept above the first one in view: a couple of screens of tool calls. */
const UNFOLD_KEEP_BLOCKS = 90;
const UNFOLD_MESSAGE_BLOCKS = 3;

/** What a trim dropped, and the window it cut. */
export interface TrimmedHistory {
  convId: string | null;
  /** Where the trimmed window starts (historyStartIndex, historyStartBlockIndex). */
  cutIndex: number;
  cutBlockIndex: number;
  /** The window before the trim. */
  startIndex: number;
  startBlockIndex: number;
  startUserIndex: number;
  hasOlder: boolean;
  /** The dropped messages; with `split`, the last holds the leading blocks of the message cut inside. */
  messages: Message[];
  split: boolean;
}

/** Where a trim would cut: message `at` (entry `entry`) from block `keepFrom` stays, the messages from `first` before it go. */
export interface HistoryCut {
  first: number;
  at: number;
  keepFrom: number;
  entry: number;
}

const elidedRef = (block: Block): ElidedBlockRef | undefined =>
  block.type === "tool_call" || block.type === "thinking" ? block.elided : undefined;

/**
 * Where trimming above the view would cut the loaded history, or null to keep
 * it whole: at the bottom it keeps the end of the history, scrolled up the
 * first row in view and what is right above it. A cut inside a turn falls at a
 * round start, so no call loses its result. Nothing is cut when the history
 * above holds no elided work (nothing to save).
 */
export function planHistoryTrimAboveView(state: RenderState): HistoryCut | null {
  const anchors = state.historyLineAnchors;
  if (state.layout.messageAreaHeight <= 0 || anchors.length === 0) return null;
  let first = 0;
  while (state.messages[first]?.role === "system_instructions") first++;
  let top: BlockPlace | undefined;
  if (state.scrollOffset === 0) {
    const last = state.messages.length - 1;
    const message = state.messages[last];
    if (last >= first && message) top = { message: last, block: message.role === "assistant" ? message.blocks.length : 0 };
  } else {
    top = topInView(state, first);
  }
  if (!top) return null;
  // Walk up from the first block in view until the budget is spent.
  let budget = UNFOLD_KEEP_BLOCKS;
  let at = top.message;
  let keepFrom = top.block;
  for (;;) {
    const message = state.messages[at]!;
    if (message.role === "assistant") {
      // At the bottom, what is after the newest run Chat left out fills the screen: no more is needed.
      const run = state.scrollOffset === 0 ? lastRun(message.blocks.slice(0, keepFrom)) : -1;
      if (run >= 0 && keepFrom - run <= budget) { keepFrom = run; break; }
      if (keepFrom > budget) { keepFrom -= budget; break; }
      budget -= keepFrom;
      keepFrom = 0;
    } else {
      budget -= UNFOLD_MESSAGE_BLOCKS;
    }
    if (budget <= 0 || at === first) break;
    at--;
    const previous = state.messages[at]!;
    keepFrom = previous.role === "assistant" ? previous.blocks.length : 0;
  }
  const message = state.messages[at]!;
  if (message.role === "assistant") {
    const { blocks } = message, run = lastRun(blocks);
    // Whether a round starts there; after a run, whose rounds are not known, a text does.
    const startsRound = (index: number) => blocks[index - 1]!.type === "tool_result" ? blocks[index]?.type !== "tool_result" : index === run + 1 && blocks[index]?.type === "text";
    if (run >= keepFrom) {
      // The run goes too where a screen of what is after it is loaded, else the entry stays whole.
      keepFrom = 0;
      if (state.scrollOffset === 0) for (let index = run + 1; index < blocks.length && !keepFrom; index++) if (startsRound(index)) keepFrom = index;
    }
    while (keepFrom > 0 && !startsRound(keepFrom)) keepFrom--;
    if (keepFrom >= message.blocks.length) { at++; keepFrom = 0; }
  }
  if (!state.messages[at]) return null;
  // Paging can reload stored prompts, but it can never fetch a local draft.
  if (state.pendingAuthQueue.length || state.voiceMessage || state.unconfirmedSends.length || state.keptDrafts.size) {
    for (let index = first; index < at; index++) {
      const row = state.messages[index]!;
      if (row.role === "user" && isClientOnlyHistoryRow(state, row)) {
        at = index;
        keepFrom = 0;
        break;
      }
    }
  }
  // The cut's entry: messages follow the window's entries one to one from
  // historyStartIndex, save entries with no message (legacy agent messages)
  // and notices with no entry. An elided reference names its own entry.
  const refIn = (index: number): ElidedBlockRef | undefined => {
    const candidate = state.messages[index]!;
    if (candidate.role !== "assistant") return;
    for (const block of candidate.blocks) {
      const ref = elidedRef(block);
      if (ref) return ref;
    }
  };
  let known = first, entry = state.historyStartIndex;
  for (let index = at; index > first; index--) {
    const ref = refIn(index);
    if (ref) { known = index; entry = ref.entry; break; }
  }
  let cutEntry = entry;
  for (let index = known; index < at; index++) {
    if (!isClientOnlyHistoryRow(state, state.messages[index]!)) cutEntry++;
  }
  let expected = cutEntry;
  for (let index = at; index < state.messages.length && known < at; index++) {
    const ref = refIn(index);
    if (ref) {
      // A gap of unknown size requires falling back to the known cursor.
      if (ref.entry !== expected) { at = known; keepFrom = 0; cutEntry = entry; }
      break;
    }
    if (!isClientOnlyHistoryRow(state, state.messages[index]!)) expected++;
  }
  if (at === first && keepFrom === 0) return null;
  for (let index = first; index <= at; index++) {
    const candidate = state.messages[index]!;
    if (candidate.role === "assistant" && candidate.blocks.some((block, blockIndex) => (index < at || blockIndex < keepFrom) && elidedRef(block))) {
      return { first, at, keepFrom, entry: cutEntry };
    }
  }
  return null;
}

/** A block of a message (0 for one without blocks). */
interface BlockPlace {
  message: number;
  block: number;
}

/** What the first row in view belongs to, from message `first` on. */
export function topInView(state: RenderState, first = 0): BlockPlace | undefined {
  const anchors = state.historyLineAnchors;
  const start = getViewStart(state);
  const owner = anchors[start]?.owner;
  if (!owner) return undefined;

  // Each layout slice asks again. Usually the very first row belongs to
  // history, so find that one owner without indexing every loaded block.
  // Search backwards to keep the last occurrence, as the map below does.
  for (let index = state.messages.length - 1; index >= first; index--) {
    const message = state.messages[index]!;
    if (message === owner) return { message: index, block: 0 };
    if (message.role !== "assistant") continue;
    const block = message.blocks.lastIndexOf(owner as Block);
    if (block >= 0) return { message: index, block };
  }

  // A spinner or a live tail can leave many rows without a committed owner.
  // Bound the remaining search to one pass over messages and rows.
  const owners = new Map<object, BlockPlace>();
  state.messages.forEach((message, index) => {
    if (index < first) return;
    owners.set(message, { message: index, block: 0 });
    if (message.role === "assistant") message.blocks.forEach((block, blockIndex) => owners.set(block, { message: index, block: blockIndex }));
  });
  for (let row = start + 1; row < anchors.length; row++) {
    const top = owners.get(anchors[row]!.owner);
    if (top) return top;
  }
  return undefined;
}

/** The last block that stands for a run Chat left out, or -1. */
const lastRun = (blocks: readonly Block[]): number => blocks.findLastIndex(block => elidedRef(block)?.end !== undefined);

/** How many stored blocks these stand for: one that replaces a run, all of the run. */
const storedCount = (blocks: readonly Block[]): number => blocks.reduce((count, block) => {
  const { block: start, end } = elidedRef(block) ?? {};
  return count + (end === undefined ? 1 : end - start!);
}, 0);

/** Whether `block` of message `index` is kept by `cut` (no cut keeps everything). */
export function keptByCut(cut: HistoryCut | null, index: number, block: number): boolean {
  return !cut || index > cut.at || (index === cut.at && block >= cut.keepFrom);
}

/**
 * Before showing folded work: drop the loaded history above the view, as if
 * it had never been loaded (planHistoryTrimAboveView), and keep what went for
 * restoreHistoryAboveView.
 */
export function trimHistoryAboveView(state: RenderState): void {
  const cut = planHistoryTrimAboveView(state);
  if (!cut) return;
  const { first, at, keepFrom, entry } = cut;

  const kept = state.messages[at]!;
  const dropped = state.messages.slice(first, at);
  const split = keepFrom > 0 && kept.role === "assistant";
  let messages = split ? [...dropped, { ...kept, blocks: kept.blocks.slice(0, keepFrom) }] : dropped;
  // A window already cut (Ctrl+I from the Ctrl+O view): what goes now joins what went then.
  const previous = currentTrim(state);
  if (previous) {
    const older = previous.messages.slice();
    if (previous.split) joinSplitAssistantEntry(older, messages);
    messages = [...older, ...messages];
  }
  const trimmed: TrimmedHistory = {
    convId: state.convId,
    cutIndex: entry,
    cutBlockIndex: (entry === state.historyStartIndex ? state.historyStartBlockIndex : 0) + (kept.role === "assistant" ? storedCount(kept.blocks.slice(0, keepFrom)) : 0),
    startIndex: previous?.startIndex ?? state.historyStartIndex,
    startBlockIndex: previous?.startBlockIndex ?? state.historyStartBlockIndex,
    startUserIndex: previous?.startUserIndex ?? state.historyStartUserIndex,
    hasOlder: previous?.hasOlder ?? state.historyHasOlder,
    messages,
    split,
  };
  if (split) state.messages[at] = { ...kept, blocks: kept.blocks.slice(keepFrom) };
  state.messages.splice(first, at - first);
  state.historyStartIndex = trimmed.cutIndex;
  state.historyStartBlockIndex = trimmed.cutBlockIndex;
  state.historyStartUserIndex += dropped.filter(candidate => candidate.role === "user").length;
  state.historyHasOlder = true;
  state.historyTrimmedAboveView = trimmed;
  state.deferredHistoryRender = null;
  // A delayed unfold can finish while gg is paging through the folded
  // window. Its next answer ends at the old cursor and would cancel the
  // jump as stale. Retire that request and page from the cut after layout.
  // Opening backfills still have to settle their saved scroll position.
  if (state.historyLoadingOlder && !state.conversationScroll.pendingRestore?.waitForInitialBackfill) {
    state.historyLoadingOlder = false;
    state.historyLoadingStartedAt = null;
    state.historyLoadingRequestId = null;
    if (state.pendingHistoryNavigation) state.historyFillAwaitsLayout = true;
  }
}

/** The trim the loaded window still starts at, if any. */
function currentTrim(state: RenderState): TrimmedHistory | null {
  const trimmed = state.historyTrimmedAboveView;
  return trimmed
    && trimmed.convId === state.convId
    && state.historyStartIndex === trimmed.cutIndex
    && state.historyStartBlockIndex === trimmed.cutBlockIndex
    ? trimmed
    : null;
}

/**
 * The view folded again (Ctrl+O, Ctrl+I): put back the history the unfold
 * dropped, while the window still starts where it was cut. Once older pages
 * moved the start (scrolling up while unfolded), they hold that history.
 */
export function restoreHistoryAboveView(state: RenderState): void {
  if (state.showTurnWork || state.showToolOutput) return;
  const trimmed = currentTrim(state);
  state.historyTrimmedAboveView = null;
  if (!trimmed) return;
  let first = 0;
  while (state.messages[first]?.role === "system_instructions") first++;
  const older = trimmed.messages.slice();
  const newer = state.messages.slice(first);
  if (trimmed.split) {
    // The window starts inside an entry: its leading blocks join it again.
    if (newer[0]?.role !== "assistant") return;
    joinSplitAssistantEntry(older, newer);
  }
  state.messages = [...state.messages.slice(0, first), ...older, ...newer];
  state.historyStartIndex = trimmed.startIndex;
  state.historyStartBlockIndex = trimmed.startBlockIndex;
  state.historyStartUserIndex = trimmed.startUserIndex;
  state.historyHasOlder = trimmed.hasOlder;
  // A page asked for at the cut no longer fits the window: drop its reply.
  state.historyLoadingOlder = false;
  state.historyLoadingStartedAt = null;
  state.historyLoadingRequestId = null;
  state.deferredHistoryRender = null;
}
