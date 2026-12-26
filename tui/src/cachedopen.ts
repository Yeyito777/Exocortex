/**
 * Opening a conversation from its on-disk copy (viewcache.ts) over /ssh.
 *
 * The copy paints at once, as if the daemon had answered, a running turn's
 * live part included, and the open's real request goes out as before. Its
 * answer then either matches what is on screen (the usual case: only
 * metadata is applied, and a running turn's newer text streams in where it
 * left off) or replaces it like an open landing, placed as that open would
 * have been unless the reader has already moved. A copy not known to be
 * current is marked as updating (topbar.ts) if that takes longer than a moment.
 */

import type { Block, ConversationSummary } from "./messages";
import type { AIMessagePayload, Event } from "./protocol";
import { clearPendingAI, type RenderState } from "./state";
import type { PendingConversationOpen } from "./conversationscroll/types";
import type { CachedView, HistoryPageEvent, LoadedEvent } from "./viewcache";
import { applyLoadedMetadata } from "./events/conversations";
import { STREAM_SEQ_SCOPED } from "./events/stream-sequence";
import { findSnapshotAlignment } from "./events/streaming-snapshot";
import { sameEntries, shownEntries } from "./shownentries";
import { markRelayout } from "./smoothscroll";

export interface ProvisionalOpen {
  convId: string;
  /** The real open's request: its answer confirms or replaces this view. */
  reqId: string;
  /** Known current when painted (its revision is the daemon's latest): never marked. */
  current: boolean;
  /** The painted copy, as kept: what the answer is compared with. */
  view: CachedView;
  /** Extra pages painted locally, outside the watched opening page. */
  fillRevision?: string;
  /** The painted live part of a running turn: an answer may only extend it. */
  live: { blocks: Block[]; blockOffset: number } | null;
  /** The request id the painted backfill pretended to answer. */
  cachedBackfillReqId: string | null;
  /** The open's placement intent, for an answer that replaces the view before the reader moves. */
  intent: PendingConversationOpen | null;
  scrollOffset: number;
  /** A matching answer whose backfill is still to compare. */
  confirmed: { loaded: LoadedEvent; backfillReqId: string; advanced?: boolean } | null;
}

type Page = Pick<LoadedEvent | HistoryPageEvent, "entries" | "historyStartIndex" | "historyStartBlockIndex" | "historyStartUserIndex" | "historyTotalEntries" | "hasOlderHistory"> & { historyEndIndex?: number; historyEndBlockIndex?: number };

/** Whether two pages show the same: their entries and cursors. */
export function samePage(a: Page, b: Page): boolean {
  return (a.historyStartIndex ?? 0) === (b.historyStartIndex ?? 0) && (a.historyStartBlockIndex ?? 0) === (b.historyStartBlockIndex ?? 0)
    && (a.historyStartUserIndex ?? 0) === (b.historyStartUserIndex ?? 0) && a.historyEndIndex === b.historyEndIndex
    && (a.historyEndBlockIndex ?? 0) === (b.historyEndBlockIndex ?? 0) && a.historyTotalEntries === b.historyTotalEntries
    && (a.hasOlderHistory ?? false) === (b.hasOlderHistory ?? false) && sameEntries(a.entries, b.entries);
}

/** A page the caches keep, as the UI may show and change it. */
export function shownPage<T extends LoadedEvent | HistoryPageEvent>(page: T): T {
  const live = page.type === "conversation_loaded" ? page.pendingAI : undefined;
  return {
    ...page,
    entries: shownEntries(page.entries),
    // A running turn's blocks grow in place as it streams.
    ...(live ? { pendingAI: { ...live, blocks: ownBlocks(live.blocks), metadata: live.metadata ? { ...live.metadata } : live.metadata } } : {}),
  };
}

function ownBlocks(blocks: Block[]): Block[] {
  return blocks.map(block => ({ ...block }));
}

/**
 * The events a cached view stands for, as answers to `reqId`. The sidebar's
 * summary is newer than the copy for the model, effort and goal, so it wins.
 */
export function cachedOpenEvents(
  view: CachedView,
  reqId: string,
  summary: ConversationSummary | undefined,
): { loaded: LoadedEvent; backfill: HistoryPageEvent | null; catchup: StreamingStarted | null } {
  const backfillReqId = view.backfill && view.loaded.hasOlderHistory ? `cached_${reqId}` : null;
  // A live part shows only while the turn still runs; one that ended is stale anyway.
  const live = view.live && summary?.streaming ? view.live : null;
  const loaded: LoadedEvent = {
    ...shownPage(view.loaded),
    reqId,
    ...(backfillReqId ? { initialBackfillReqId: backfillReqId } : {}),
    ...(summary ? {
      provider: summary.provider, model: summary.model, effort: summary.effort, fastMode: summary.fastMode, goal: summary.goal ?? null,
    } : {}),
    ...(live ? { pendingAI: { blocks: ownBlocks(live.blocks), blockOffset: live.blockOffset ?? 0, metadata: live.metadata ? { ...live.metadata } : live.metadata } } : {}),
  };
  const backfill = backfillReqId ? { ...shownPage(view.backfill!), reqId: backfillReqId, requestSource: "initial-backfill" as const } : null;
  return { loaded, backfill, catchup: live ? liveCatchup(loaded, live, false) : null };
}

type StreamingStarted = Extract<Event, { type: "streaming_started" }>;

/**
 * A live part as a subscription catch-up: its status rows and token count,
 * with `withBlocks` its blocks too (merged into what is shown, as a late joiner's are).
 */
export function liveCatchup(loaded: Pick<LoadedEvent, "convId" | "provider" | "model">, live: AIMessagePayload, withBlocks: boolean): StreamingStarted {
  return {
    type: "streaming_started",
    convId: loaded.convId,
    provider: loaded.provider,
    model: loaded.model,
    snapshotKind: "catchup",
    startedAt: live.metadata?.startedAt ?? Date.now(),
    streamTurnId: live.metadata?.streamTurnId,
    ...(live.metadata?.workTimerStartedAt !== undefined ? { workTimerStartedAt: live.metadata.workTimerStartedAt } : {}),
    ...(withBlocks ? { blocks: live.blocks, blockOffset: live.blockOffset ?? 0 } : {}),
    tokens: live.metadata?.tokens ?? 0,
    ...(live.metadata?.generationThroughput !== undefined ? { generationThroughput: live.metadata.generationThroughput } : {}),
    ...(live.compactionStartedAt !== undefined ? { compactionStartedAt: live.compactionStartedAt } : {}),
    ...(live.connectionWaitStartedAt !== undefined ? { connectionWaitStartedAt: live.connectionWaitStartedAt, connectionWaitLabel: live.connectionWaitLabel ?? null } : {}),
  };
}

export function beginProvisionalOpen(state: RenderState, view: CachedView, reqId: string, current: boolean, backfillReqId: string | null, live: AIMessagePayload | null = null): void {
  state.provisionalOpen = {
    convId: view.convId,
    reqId,
    current,
    view,
    live: live ? { blocks: ownBlocks(live.blocks), blockOffset: live.blockOffset ?? 0 } : null,
    cachedBackfillReqId: backfillReqId,
    intent: state.conversationScroll.pendingOpen ? { ...state.conversationScroll.pendingOpen } : null,
    scrollOffset: 0,
    confirmed: null,
  };
}

/** After the cached view's first layout: where the reader is, to tell whether they moved. */
export function noteProvisionalPlacement(state: RenderState): void {
  if (state.provisionalOpen) state.provisionalOpen.scrollOffset = state.scrollOffset;
}

export type ProvisionalOutcome =
  /** Not this view's business: handle it as usual. */
  | { kind: "pass" }
  /** The answer matched the view: nothing more to apply but a running turn's newer live part (`live`). */
  | { kind: "confirmed"; done: boolean; wasStale: boolean; live?: AIMessagePayload }
  /** The confirmed page is already out of date. Keep the live chat up until a fresh window arrives. */
  | { kind: "reload"; convId: string }
  /** The view is gone: handle these events (the answer) as usual instead. */
  | { kind: "replace"; events: Event[] };

/**
 * Compare an event with the provisional view it may answer. Called before
 * the event is handled; clears state.provisionalOpen once settled.
 */
export function reconcileProvisionalOpen(state: RenderState, event: Event): ProvisionalOutcome {
  const provisional = state.provisionalOpen;
  if (!provisional) return { kind: "pass" };
  if (provisional.convId !== state.convId) {
    state.provisionalOpen = null;
    return { kind: "pass" };
  }
  if (event.type === "conversation_loaded" && event.reqId === provisional.reqId && !provisional.confirmed) {
    // A running turn's live part may have grown since the copy (a push is a fraction of a second behind), never changed.
    const live = provisional.live;
    const liveMatches = event.pendingAI
      ? live !== null && (event.pendingAI.blockOffset ?? 0) === live.blockOffset && findSnapshotAlignment(live.blocks, event.pendingAI.blocks) !== null
      : live === null;
    const matches = event.convId === provisional.convId && liveMatches
      && (!provisional.fillRevision || event.historyRev === provisional.fillRevision)
      && Boolean(event.initialBackfillReqId) === (provisional.view.backfill !== null)
      && samePage(event, provisional.view.loaded);
    if (!matches) return replace(state, provisional, [event]);
    applyLoadedMetadata(state, event);
    const wasStale = !provisional.current;
    provisional.current = true;
    const grown = event.pendingAI ? { live: event.pendingAI } : {};
    if (event.initialBackfillReqId) {
      provisional.confirmed = { loaded: event, backfillReqId: event.initialBackfillReqId };
      return { kind: "confirmed", done: false, wasStale, ...grown };
    }
    state.provisionalOpen = null;
    return { kind: "confirmed", done: true, wasStale, ...grown };
  }
  // A subscription starts before the older page arrives. Once the stream
  // moves on, replaying the first page can resurrect a finished turn and
  // redirect Stop from the current prompt to its predecessor.
  if (provisional.confirmed && "convId" in event && event.convId === provisional.convId
      && STREAM_SEQ_SCOPED.has(event.type)
      && !(event.type === "streaming_started" && event.snapshotKind === "catchup")) {
    provisional.confirmed.advanced = true;
  }
  if (event.type === "conversation_history_loaded" && provisional.confirmed
      && event.reqId === provisional.confirmed.backfillReqId) {
    // Older history changed under an unchanged opening page: apply the answer whole.
    if (event.convId !== provisional.convId || !provisional.view.backfill || !samePage(event, provisional.view.backfill)) {
      const initial = provisional.confirmed.loaded.pendingAI?.metadata;
      const live = state.pendingAI?.metadata;
      if (provisional.confirmed.advanced || live?.streamTurnId !== initial?.streamTurnId || live?.startedAt !== initial?.startedAt) {
        state.provisionalOpen = null;
        return { kind: "reload", convId: provisional.convId };
      }
      return replace(state, provisional, [provisional.confirmed.loaded, event]);
    }
    state.provisionalOpen = null;
    return { kind: "confirmed", done: true, wasStale: false };
  }
  if (event.type === "error" && event.reqId !== undefined && (event.reqId === provisional.reqId || event.reqId === provisional.confirmed?.backfillReqId)) {
    // A deleted conversation's list update clears the view; a failed backfill keeps the confirmed page.
    state.provisionalOpen = null;
  }
  return { kind: "pass" };
}

function replace(state: RenderState, provisional: ProvisionalOpen, events: Event[]): ProvisionalOutcome {
  state.provisionalOpen = null;
  const moved = state.scrollOffset !== provisional.scrollOffset || state.pendingHistoryNavigation !== null
    || (state.panelFocus === "chat" && state.chatFocus === "history");
  if (moved && provisional.live && state.pendingAIHydratedFromSnapshot && state.pendingAI
      && findSnapshotAlignment(provisional.live.blocks, state.pendingAI.blocks)?.strictlyNewer === false) {
    // Scroll restoration uses a same-chat reload. Its live-tail preservation
    // must not revive the provisional copy the daemon just contradicted.
    clearPendingAI(state);
  }
  if (!moved) {
    // Land like the open it answers: placed by that open's intent (unread
    // response, saved position), the copy staying up until it can paint.
    state.conversationLoading = { convId: provisional.convId, startedAt: Date.now() };
    state.conversationScroll.pendingOpen = provisional.intent;
  }
  // Newer content under a bottom anchor snaps; it is not output arriving.
  markRelayout(state);
  return { kind: "replace", events };
}
