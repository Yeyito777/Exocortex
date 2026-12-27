import { log } from "../log";
import { isLocalRestore } from "../request-ids";
import type { ConversationSummary } from "../messages";
import type { Event } from "../protocol";
import { syncChosenProvider } from "../providerselection";
import { ladderHoldsSummary } from "../modelladder";
import { clearAllQueuedMessagesForConversation } from "../queue";
import {
  acknowledgeOptimisticConversation,
  addOptimisticConversation,
  focusConversationById,
  applySidebarItemOrderUpdates,
  applySidebarStatePatch,
  isOptimisticConversation,
  rememberEnteredConversation,
  syncSelectedIndex,
  updateConversation,
  updateConversationList,
  type OptimisticConversation,
} from "../sidebar";
import { rejectPendingSidebarMove } from "../sidebar/pendingmoves";
import { focusTargetAfterRemovingSidebarItems } from "../sidebar/removal";
import { focusSidebarItem } from "../sidebar/selection";
import { removeConversationAt } from "../sidebar/state";
import { reapplyLocalReads, hidesUnread, pushSystemMessage, reapplyLocalStops, withLocalStop, type RenderState } from "../state";
import { theme } from "../theme";
import { preserveViewportAcrossHistoryPrepend } from "../chatscroll";
import { markRelayout } from "../smoothscroll";
import { resumeHistoryNavigation } from "../historycursor";
import { joinSplitAssistantEntry, openingHistoryTurns, openingViewport, splitPageFits } from "../historypagination";
import {
  clearPendingAI,
  clearStreamingTailMessages,
  clearToolOutputRequests,
  isActiveConversationLoading,
  noteConversationOpenRequest,
  noConversationOpen,
  resetNewConversationDefaults,
  resetHistoryPagination,
  resetToolOutputState,
} from "../state";
import { projectConversationBtw } from "../btw/state";
import {
  applyPreservedToolResultOutputs,
  capturePendingBlocks,
  collectDisplayedToolResultOutputs,
  preserveLocalAssistantExtensionAfterDiskSync,
} from "./disk-sync";
import { pushDisplayEntries } from "./display";
import { hydratePendingAIFromSnapshot } from "./pending-ai";
import { fallbackProvider } from "./provider";
import {
  blockStats,
  clonePendingAI,
  findSnapshotAlignment,
  logStreamingRepair,
  mergeSnapshotBlocksPreservingLocalDetails,
  subtractLoadedAssistantPrefix,
} from "./streaming-snapshot";
import { isClientOnlyHistoryRow, restoreFailedSends, restoreUnconfirmedSends } from "../sendecho";
import type { DaemonActions } from "./types";
import {
  beginConversationScrollRestore,
  completeInitialConversationBackfill,
  forgetConversationScroll,
  pruneConversationScrollPositions,
} from "../conversationscroll";
import { pruneFoldedCards } from "../sidecards";

/**
 * Open a conversation the moment its first message is sent, as a local open
 * would. Over SSH creation is a network round trip; the sidebar row, cursor and
 * active conversation would otherwise lag the message already echoed.
 */
export function beginOptimisticConversation(state: RenderState, conversation: OptimisticConversation): void {
  addOptimisticConversation(state.sidebar, conversation);
  // A refused draft stays available to recall, outside this new chat.
  if (state.keptDrafts.size) state.messages = state.messages.filter(row => row.role !== "user" || !state.keptDrafts.has(row));
  state.convId = conversation.convId;
  state.goal = null;
  state.btw = null;
  resetHistoryPagination(state);
  // Focus now. The daemon's acceptance lands later, after the user may have
  // browsed elsewhere in the sidebar, so it must not move the cursor.
  focusConversationById(state.sidebar, conversation.convId);
}

function syncCreatedConversationSettings(
  state: RenderState,
  event: Extract<Event, { type: "conversation_created" }>,
): void {
  syncChosenProvider(state, event.provider ?? fallbackProvider(state));
  state.model = event.model ?? state.model;
  state.effort = event.effort ?? state.effort;
  state.fastMode = event.fastMode ?? state.fastMode;
  state.goal = event.goal ?? null;
}

export function handleConversationCreated(
  event: Extract<Event, { type: "conversation_created" }>,
  state: RenderState,
  daemon: DaemonActions,
): void {
  const wasOptimistic = acknowledgeOptimisticConversation(state.sidebar, event.convId);
  if (state.convId === event.convId) {
    // Opened when its message was sent; adopt only the daemon-resolved settings.
    syncCreatedConversationSettings(state, event);
    daemon.subscribe(event.convId);
    return;
  }
  if (wasOptimistic || state.convId !== null) {
    // The user moved on before the daemon accepted it, or it was created in the
    // background. Never navigate back to it, and drop the subscription the
    // daemon gives the creating client.
    daemon.unsubscribe(event.convId);
    return;
  }

  rememberEnteredConversation(state.sidebar, state.convId, event.convId);
  // The summary arrives in the following conversation_updated event. Remember
  // which row to select so creation moves the sidebar cursor even when keyboard
  // focus remains in the chat panel.
  state.sidebar.pendingFocusItem = { type: "conversation", id: event.convId };
  state.convId = event.convId;
  syncCreatedConversationSettings(state, event);
  state.btw = null;
  resetHistoryPagination(state);
  daemon.subscribe(event.convId);

  if (state.pendingSystemInstructions !== null) {
    daemon.setSystemInstructions(event.convId, state.pendingSystemInstructions);
    state.pendingSystemInstructions = null;
  }

  // If we had a pending message, send it now.
  if (state.pendingSend.active && (state.pendingSend.text || state.pendingSend.images) && state.pendingAI) {
    daemon.sendMessage(event.convId, state.pendingSend.text, state.pendingAI.metadata!.startedAt, state.pendingSend.images);
    state.pendingSend.text = "";
    state.pendingSend.images = undefined;
    state.pendingSend.active = false;
  }
}

export function handleConversationsList(event: Extract<Event, { type: "conversations_list" }>, state: RenderState): void {
  // The list that answers a refused move is the authoritative rollback.
  const rejectedMove = rejectPendingSidebarMove(state.sidebar, event.reqId);
  updateConversationList(state.sidebar, event.conversations, event.folders ?? []);
  reapplyLocalReads(state);
  reapplyLocalStops(state);
  // A first page carries every folder but not every conversation: what it
  // leaves out isn't gone, and arrives with the rest of the same bootstrap.
  const partial = event.sidebarPartial;
  state.sidebar.partial = partial ? { folderConversationCounts: partial.folderConversationCounts } : null;
  if (rejectedMove) pushSystemMessage(state, `✗ Could not move ${rejectedMove.label}; the sidebar was restored`, theme.error);
  if (!partial) {
    const ids = event.conversations.map(conversation => conversation.id);
    pruneConversationScrollPositions(state, ids);
    pruneFoldedCards(state, ids);
  }
  // Forget expansion of folders deleted here or while this TUI was closed.
  if (event.folders) pruneExpandedFolders(state.sidebar.expandedFolderIds, event.folders);
  const activeConvId = state.convId;
  if (!partial && activeConvId && !event.conversations.some(conversation => conversation.id === activeConvId)
      && !isOptimisticConversation(state.sidebar, activeConvId)) {
    // The list is authoritative reconnect catch-up. If this client missed a
    // deletion while offline, do not leave its conversation-owned BTW orphaned.
    clearRemovedActiveConversation(state, activeConvId);
    clearAllQueuedMessagesForConversation(state, activeConvId);
  }
}

function pruneExpandedFolders(expandedFolderIds: Set<string>, folders: { id: string }[]): void {
  const folderIds = new Set(folders.map(folder => folder.id));
  for (const id of expandedFolderIds) {
    if (!folderIds.has(id)) expandedFolderIds.delete(id);
  }
}

function clearRemovedActiveConversation(state: RenderState, convId: string): void {
  forgetConversationScroll(state, convId);
  state.convId = null;
  state.conversationLoading = null;
  clearStreamingTailMessages(state);
  if (state.conversationOpenRequest?.convId === convId) state.conversationOpenRequest = noConversationOpen();
  if (state.provisionalOpen?.convId === convId) state.provisionalOpen = null;
  state.draftFolderId = state.sidebar.currentFolderId;
  state.messages = [];
  clearPendingAI(state);
  delete state.lastStreamSeqByConv[convId];
  state.contextTokens = 0;
  state.goal = null;
  state.btw = null;
  resetToolOutputState(state);
  resetHistoryPagination(state);
  resetNewConversationDefaults(state);
}

export function handleConversationUpdated(event: Extract<Event, { type: "conversation_updated" }>, state: RenderState): void {
  if (!event.summary) return;
  // A summary sent before this TUI's stop landed still says streaming.
  const summary = withLocalStop(state, event.summary);

  // The open conversation's unread clears when our open lands, so a summary
  // sent before that must not bring the mark back.
  updateConversation(state.sidebar, summary.unread && hidesUnread(state, summary.id) ? { ...summary, unread: false } : summary);
  // Sync provider/model/effort if this is the active conversation.
  if (summary.id === state.convId) syncActiveConversationSummary(state, summary);
}

function syncActiveConversationSummary(state: RenderState, summary: ConversationSummary): void {
  // A summary that predates a Shift+Up/Down step still on its way keeps the step on screen.
  if (ladderHoldsSummary(state, summary)) {
    state.goal = summary.goal ?? null;
    return;
  }
  const nextProvider = summary.provider ?? fallbackProvider(state);
  const nextModel = summary.model ?? state.model;
  const providerChanged = nextProvider !== state.provider;
  syncChosenProvider(state, nextProvider);
  state.model = nextModel;
  state.effort = summary.effort ?? state.effort;
  state.fastMode = summary.fastMode ?? state.fastMode;
  state.goal = summary.goal ?? null;
  // The last context figure outlives a model change within one provider (commands/shared.ts).
  if (providerChanged && state.contextTokens !== 0) state.contextTokens = null;
}

/**
 * Switch to a conversation before its canonical load arrives. Over SSH the load
 * is a network round trip; the empty transcript shows a spinner meanwhile
 * instead of leaving the previous conversation on screen with no feedback.
 */
export function beginConversationLoad(state: RenderState, convId: string, daemon: DaemonActions): void {
  const previousConvId = state.convId;
  if (previousConvId === convId) return;
  if (previousConvId) {
    daemon.unsubscribe(previousConvId);
    delete state.lastStreamSeqByConv[previousConvId];
  }
  rememberEnteredConversation(state.sidebar, previousConvId, convId);
  // Focus now, as a local open would. The load lands later, after the user may
  // have browsed elsewhere in the sidebar, so it must not move the cursor.
  focusConversationById(state.sidebar, convId);
  state.messages = [];
  clearPendingAI(state);
  clearStreamingTailMessages(state);
  state.convId = convId;
  state.conversationLoading = { convId, startedAt: Date.now() };
  state.provisionalOpen = null;
  state.btw = null;
  state.scrollOffset = 0;
  state.contextTokens = null;
  const summary = state.sidebar.conversations.find(conversation => conversation.id === convId);
  if (summary) syncActiveConversationSummary(state, summary);
  resetHistoryPagination(state);
  resetToolOutputState(state);
}

export function handleConversationRestored(event: Extract<Event, { type: "conversation_restored" }>, state: RenderState): void {
  const summary = event.summary;
  if (!summary) return;

  updateConversation(state.sidebar, summary);
  if (!isLocalRestore(event.reqId)) return;
  focusConversationById(state.sidebar, summary.id);
  syncSelectedIndex(state.sidebar);
}

export function handleConversationDeleted(event: Extract<Event, { type: "conversation_deleted" }>, state: RenderState): void {
  forgetConversationScroll(state, event.convId);
  // A cancelled load may never answer. Undo must not inherit its read overlay.
  state.pendingReads.delete(event.convId);
  // A local open can still be in flight while another conversation is visible.
  if (state.conversationOpenRequest?.convId === event.convId) state.conversationOpenRequest = noConversationOpen();
  // Remove from sidebar (in case another client deleted it).
  const idx = state.sidebar.conversations.findIndex(c => c.id === event.convId);
  if (idx !== -1) {
    const selectedWasDeleted = state.sidebar.selectedItem?.type === "conversation" && state.sidebar.selectedItem.id === event.convId;
    const focusTarget = selectedWasDeleted
      ? focusTargetAfterRemovingSidebarItems(state.sidebar, [{ type: "conversation", id: event.convId }])
      : null;
    removeConversationAt(state.sidebar, idx);
    if (selectedWasDeleted) focusSidebarItem(state.sidebar, focusTarget);
    else syncSelectedIndex(state.sidebar);
  }
  // If this was the current conversation, clear the chat.
  if (state.convId === event.convId) {
    clearRemovedActiveConversation(state, event.convId);
  }
  clearAllQueuedMessagesForConversation(state, event.convId);
}

export function handleConversationMoved(event: Extract<Event, { type: "conversation_moved" }>, state: RenderState): void {
  updateConversationList(state.sidebar, event.conversations, event.folders ?? state.sidebar.folders);
  reapplyLocalReads(state);
}

export function handleSidebarItemsReordered(event: Extract<Event, { type: "sidebar_items_reordered" }>, state: RenderState): void {
  applySidebarItemOrderUpdates(state.sidebar, event.updates);
}

export function handleSidebarStatePatched(event: Extract<Event, { type: "sidebar_state_patched" }>, state: RenderState): void {
  applySidebarStatePatch(state.sidebar, event);
  reapplyLocalReads(state);
}

/** What a load says about the conversation besides its history: model, goal, BTW, context size. */
export function applyLoadedMetadata(state: RenderState, event: Extract<Event, { type: "conversation_loaded" }>): void {
  syncChosenProvider(state, event.provider ?? fallbackProvider(state));
  state.model = event.model ?? state.model;
  state.effort = event.effort ?? state.effort;
  state.fastMode = event.fastMode ?? state.fastMode;
  state.goal = event.goal ?? null;
  state.btw = projectConversationBtw(event.convId, event.btw);
  state.contextTokens = event.contextTokens;
}

/** Check before scheduling a backfill as well as when applying a load directly. */
export function discardSupersededConversationLoad(
  event: Extract<Event, { type: "conversation_loaded" }>,
  state: RenderState,
  daemon: DaemonActions,
): boolean {
  const wanted = state.conversationOpenRequest;
  // Legacy daemons also answer an edit/unwind with a same-chat snapshot.
  if (event.convId === state.convId && event.reqId?.startsWith("unwind_")) return false;
  if (!wanted || event.reqId === undefined) {
    return isActiveConversationLoading(state) && event.convId !== state.convId;
  }
  // The latest open wins even when a different placeholder is still visible
  // (a cached open paints directly), or the user went A → B → A.
  if (event.reqId === wanted.reqId && event.convId === wanted.convId) return false;
  if (event.convId !== wanted.convId && event.convId !== state.convId) daemon.unsubscribe(event.convId);
  return true;
}

export function handleConversationLoaded(
  event: Extract<Event, { type: "conversation_loaded" }>,
  state: RenderState,
  daemon: DaemonActions,
): void {
  if (discardSupersededConversationLoad(event, state, daemon)) return;
  const placeholderLoading = isActiveConversationLoading(state) && event.convId === state.convId;
  const previousConvId = state.convId;
  // A placeholder has no transcript to reconcile: apply its load as a fresh open.
  const sameConversation = previousConvId === event.convId && !placeholderLoading;
  beginConversationScrollRestore(
    state,
    event.convId,
    sameConversation,
    event.hasOlderHistory ?? false,
  );
  const pendingBefore = sameConversation ? capturePendingBlocks(state) : null;
  // A reconnect can cross a turn boundary. Do not merge an old partial
  // response into the next turn or show it again below its final answer.
  const localStart = state.pendingAI?.metadata?.startedAt;
  const snapshotStart = event.pendingAI?.metadata?.startedAt;
  const localId = state.pendingAI?.metadata?.streamTurnId;
  const snapshotId = event.pendingAI?.metadata?.streamTurnId;
  const turnEnded = localStart != null && (snapshotStart != null
    ? snapshotStart > localStart || (snapshotStart === localStart && localId && snapshotId && localId !== snapshotId)
    : !event.pendingAI && event.entries.some(entry => entry.type === "ai"
      && entry.metadata?.startedAt === localStart && entry.metadata.endedAt != null));
  const sameTurn = sameConversation && !turnEnded;
  // Once local active-turn segments have been committed into messages, rebuilding
  // those messages while preserving only their ledger would subtract invisible
  // content at completion. Rebase fully whenever the daemon supplies a pending
  // snapshot; this also keeps compatibility with snapshots predating blockOffset.
  // A page can merge several rounds into one AI entry, including rounds
  // already in history here. Its last entry need not be a prefix of the
  // local tail. An advancing canonical offset rebases both sides together.
  const advanced = event.pendingAI?.blockOffset !== undefined
    && event.pendingAI.blockOffset > state.pendingAIBlockOffset;
  const preserveLivePendingAI = sameTurn
    && !advanced
    && state.pendingAI !== null
    && !(state.pendingAIPartialCommittedBlocks.length > 0 && event.pendingAI);
  const preservedPendingAICommittedBlocks = sameTurn ? structuredClone(state.pendingAIPartialCommittedBlocks) : [];
  const legacyRebasedBlockOffset = state.pendingAIBlockOffset + preservedPendingAICommittedBlocks.length;
  // Only infer an overlap for legacy snapshots. With an explicit offset,
  // an unchanged boundary cannot have consumed another provider round.
  const preservedPendingAIBlocks = !preserveLivePendingAI ? []
    : event.pendingAI?.blockOffset !== undefined ? state.pendingAI!.blocks
    : subtractLoadedAssistantPrefix(state.pendingAI!.blocks, event.entries, event.historyStartBlockIndex ?? 0);
  const loadedPendingPrefixBlocks = preserveLivePendingAI
    ? state.pendingAI!.blocks.length - preservedPendingAIBlocks.length
    : 0;
  // A trim while disconnected can leave the same call IDs and compact rows
  // but replace the bodies. Reuse them only across matching revisions (or
  // two legacy snapshots). The viewport fetches missing results on demand.
  const preservedToolOutputs = sameConversation && !event.toolOutputsIncluded && state.loadedHistoryRev === event.historyRev
    ? collectDisplayedToolResultOutputs(state, event.pendingAI, loadedPendingPrefixBlocks)
    : [];

  const preservedPendingAIBlockOffset = state.pendingAIBlockOffset + loadedPendingPrefixBlocks;
  const preservedPendingAI = preserveLivePendingAI && preservedPendingAIBlocks.length > 0
    ? clonePendingAI({ blocks: preservedPendingAIBlocks, metadata: state.pendingAI!.metadata })
    : null;
  if (sameConversation && (preserveLivePendingAI || event.pendingAI)) {
    log("info", `tui: conversation load pending preservation ${JSON.stringify({
      convId: event.convId,
      hadLocalPendingAI: preserveLivePendingAI,
      eventHasPendingAI: Boolean(event.pendingAI),
      localPending: state.pendingAI ? blockStats(state.pendingAI.blocks) : null,
      eventPending: event.pendingAI ? blockStats(event.pendingAI.blocks) : null,
      preservedPending: preservedPendingAI ? blockStats(preservedPendingAI.blocks) : null,
    })}`);
  }
  // Queue synchronization is global, so background subscriptions are no longer
  // needed merely to observe queued-message consumption.
  if (previousConvId && previousConvId !== event.convId) {
    daemon.unsubscribe(previousConvId);
    delete state.lastStreamSeqByConv[previousConvId];
  }
  state.messages = [];
  clearPendingAI(state);
  clearStreamingTailMessages(state);
  rememberEnteredConversation(state.sidebar, previousConvId, event.convId);
  state.convId = event.convId;
  state.conversationLoading = null;
  if (sameConversation || placeholderLoading) {
    // Same-conversation loads are used for silent rehydration after daemon
    // reconnects (and other refreshes), and placeholder opens focused the
    // sidebar when the user chose the conversation. Do not move the sidebar
    // into the conversation's folder in either case; the user may be browsing
    // elsewhere in the Conversations menu. Still reconcile the selected index
    // in case the sidebar list/order changed while disconnected.
    syncSelectedIndex(state.sidebar);
  } else {
    focusConversationById(state.sidebar, event.convId);
  }
  applyLoadedMetadata(state, event);
  state.scrollOffset = 0;
  // The cursor's row belonged to the conversation left: in this one it starts
  // on the newest row (render clamps it there), where the open lands.
  if (!sameConversation) {
    state.historyCursor = { row: Number.MAX_SAFE_INTEGER, col: 0 };
    state.historyCurswant = null;
  }
  state.loadedHistoryRev = event.historyRev;
  state.historyStartIndex = event.historyStartIndex ?? 0;
  state.historyStartBlockIndex = event.historyStartBlockIndex ?? 0;
  state.historyStartUserIndex = event.historyStartUserIndex ?? 0;
  state.historyTotalEntries = event.historyTotalEntries
    ?? event.entries.filter((entry) => entry.type !== "system_instructions").length;
  state.historyHasOlder = event.hasOlderHistory ?? false;
  // A saved prompt already inside the opening window can be placed now.
  // Negative offsets may still need rows above the first loaded prompt.
  const restore = state.conversationScroll.pendingRestore;
  if (restore?.mode === "anchor" && restore.anchor && restore.anchor.rowOffset >= 0
      && restore.anchor.userIndex >= state.historyStartUserIndex
      && restore.anchor.userIndex < state.historyStartUserIndex + event.entries.filter(entry => entry.type === "user").length) {
    completeInitialConversationBackfill(state, event.convId);
  }
  state.historyTrimmedAboveView = null;
  state.historyFillAwaitsLayout = false;
  state.pendingHistoryNavigation = null;
  state.historyLoadingOlder = false;
  state.historyLoadingStartedAt = null;
  state.historyLoadingRequestId = null;
  state.deferredHistoryRender = null;
  if (sameConversation) clearToolOutputRequests(state);
  else resetToolOutputState(state);

  // Entries arrive in display order — just map to TUI message types.
  pushDisplayEntries(state, event.entries);

  if (preservedPendingAI) {
    const alignment = event.pendingAI
      ? findSnapshotAlignment(preservedPendingAI.blocks, event.pendingAI.blocks)
      : null;
    if (event.pendingAI && alignment?.strictlyNewer) {
      // Same-conversation reloads usually preserve local live state to avoid
      // clobbering newer chunks with an older snapshot. However, the daemon
      // snapshot may contain blocks this TUI missed while it was unfocused or
      // between load and subscribe. In that compatible-extension case, adopt
      // the daemon's fuller snapshot while preserving any full local tool output
      // omitted from the compact snapshot.
      const mergedBlocks = mergeSnapshotBlocksPreservingLocalDetails(preservedPendingAI.blocks, event.pendingAI.blocks, alignment);
      logStreamingRepair(
        "conversation_loaded",
        event.convId,
        preservedPendingAI.blocks,
        event.pendingAI.blocks,
        mergedBlocks,
        alignment,
        preservedPendingAI.metadata?.tokens,
        event.pendingAI.metadata?.tokens,
        false,
      );
      hydratePendingAIFromSnapshot(state, {
        ...event.pendingAI,
        blocks: mergedBlocks,
      }, event.pendingAI.blockOffset ?? preservedPendingAIBlockOffset);
    } else {
      state.pendingAI = preservedPendingAI;
      state.pendingAIBlockOffset = preservedPendingAIBlockOffset;
      state.pendingAIPartialCommittedBlocks = preservedPendingAICommittedBlocks;
      state.pendingAIHydratedFromSnapshot = false;
    }
  } else if (event.pendingAI) {
    hydratePendingAIFromSnapshot(
      state,
      event.pendingAI,
      event.pendingAI.blockOffset ?? (preservedPendingAICommittedBlocks.length > 0 ? legacyRebasedBlockOffset : 0),
    );
  }

  // A send made while this load was in flight is not in it yet.
  restoreUnconfirmedSends(state, event.convId, Date.now(), daemon);
  restoreFailedSends(state, event.convId);

  const preservedToolOutputResult = preservedToolOutputs.length > 0
    ? applyPreservedToolResultOutputs(state, preservedToolOutputs)
    : { patchedOutputs: 0, patchedToolNames: 0 };
  if (preservedToolOutputResult.patchedOutputs > 0) {
    log("info", `tui: preserved compact disk-sync tool outputs ${JSON.stringify({
      source: "conversation_loaded",
      convId: event.convId,
      patchedOutputs: preservedToolOutputResult.patchedOutputs,
      patchedToolNames: preservedToolOutputResult.patchedToolNames,
      showToolOutput: state.showToolOutput,
    })}`);
  }

  if (sameTurn) preserveLocalAssistantExtensionAfterDiskSync("conversation_loaded", event.convId, pendingBefore, state);

  // Queue state is synchronized independently through queue_updated so every
  // client sees all conversations' entries, not only the one being loaded.
}

export function handleConversationHistoryLoaded(
  event: Extract<Event, { type: "conversation_history_loaded" }>,
  state: RenderState,
  daemon?: DaemonActions,
): void {
  if (event.convId !== state.convId) return;
  if (!event.reqId || event.reqId !== state.historyLoadingRequestId) return;

  // A canonical history refresh may have replaced the window while this page
  // was in flight. Even at the same cursor, check both parts of a split.
  const stale = event.historyEndIndex !== state.historyStartIndex
    || (event.historyEndBlockIndex ?? 0) !== state.historyStartBlockIndex;
  const split = (event.historyEndBlockIndex ?? 0) > 0;
  const tail = split ? state.messages.findIndex(row => row.role !== "system_instructions" && !isClientOnlyHistoryRow(state, row)) : -1;
  if (stale || (split && !splitPageFits(event, state.messages[tail]))) {
    state.pendingHistoryNavigation = null;
    state.historyLoadingOlder = false;
    state.historyLoadingStartedAt = null;
    state.historyLoadingRequestId = null;
    // The expected opening page was superseded by another canonical history
    // window. Do not keep presentation blocked on a request we just discarded.
    completeInitialConversationBackfill(state, event.convId);
    if (!stale) {
      // Do not keep asking for the same invalid page while awaiting a fresh window.
      state.historyHasOlder = false;
      const wanted = state.conversationOpenRequest;
      // If this was a cached page, let the real open replace the copy.
      if (state.provisionalOpen?.convId === event.convId && !state.provisionalOpen.confirmed) {
        state.provisionalOpen = null;
      } else if (daemon?.loadConversation && (!wanted || wanted.convId === event.convId)) {
        const request = daemon.loadConversation(event.convId, openingHistoryTurns(state.rows), openingViewport(state));
        noteConversationOpenRequest(state, event.convId, request);
      }
    }
    return;
  }

  const prependOlderMessages = () => {
    const currentMessages = state.messages;
    let pinnedCount = 0;
    while (currentMessages[pinnedCount]?.role === "system_instructions") pinnedCount += 1;

    state.messages = [];
    pushDisplayEntries(state, event.entries);
    const olderMessages = state.messages;
    const newerMessages = currentMessages.slice(pinnedCount);
    // A page ending inside the oldest loaded AI entry carries its leading blocks.
    if (split) joinSplitAssistantEntry(olderMessages, newerMessages, tail - pinnedCount);
    state.messages = [
      ...currentMessages.slice(0, pinnedCount),
      ...olderMessages,
      ...newerMessages,
    ];
    // The prepend changes every suffix index. Recompute the viewport-sized
    // suffix on the next render rather than advancing stale deferred state.
    state.deferredHistoryRender = null;
    state.historyStartIndex = event.historyStartIndex;
    state.historyStartBlockIndex = event.historyStartBlockIndex ?? 0;
    state.historyStartUserIndex = event.historyStartUserIndex;
    state.historyTotalEntries = event.historyTotalEntries;
    state.historyHasOlder = event.hasOlderHistory;
    state.historyLoadingOlder = false;
    state.historyLoadingStartedAt = null;
    state.historyLoadingRequestId = null;
  };

  // The automatic post-open backfill is bottom-anchored and normally arrives
  // before the user can enter history navigation. Prepending older rows cannot
  // change the visible bottom in that state, so avoid rendering/wrapping the old
  // and new windows solely to remap a viewport that does not need remapping.
  const canFastPathInitialBackfill = event.requestSource === "initial-backfill"
    && !state.pendingHistoryNavigation
    && state.scrollOffset === 0
    && !(state.panelFocus === "chat" && state.chatFocus === "history");
  // Older rows going in above are a re-layout, not output arriving: a history
  // shorter than the pane moves down under them, which must snap, not glide.
  markRelayout(state);
  if (canFastPathInitialBackfill) prependOlderMessages();
  else preserveViewportAcrossHistoryPrepend(state, prependOlderMessages);
  const pageIsEmpty = event.historyStartIndex > event.historyEndIndex
    || (event.historyStartIndex === event.historyEndIndex
      && (event.historyStartBlockIndex ?? 0) >= (event.historyEndBlockIndex ?? 0));
  if (pageIsEmpty) state.pendingHistoryNavigation = null;
  // Continue from the semantic cursor, not from the new page's first row.
  // Pages without a matching human prompt/AI text leave the action pending.
  resumeHistoryNavigation(state);
  // A matching page is sufficient to place a saved percentage. requestSource
  // may be absent when talking to an older daemon, so key this off pending state.
  // An empty page cannot bring a saved anchor any closer.
  completeInitialConversationBackfill(state, event.convId, pageIsEmpty);
}
