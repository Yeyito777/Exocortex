/**
 * Daemon event handler.
 *
 * Top-level daemon-event orchestrator. Feature-specific event helpers live in
 * ./events/* modules, while this file keeps the global event flow and switch
 * routing visible in one place.
 */

import { editConversation } from "./sidebar/version";
import type { QueuedMessage, RenderState } from "./state";
import { clearElidedBlockRequests, clearToolOutputRequests, clearPendingAI, clearStreamingTailMessages, focusedConversation, pushSystemMessage, releaseLocalStop } from "./state";
import { handleInstructionsEvent } from "./instructions/controller";
import { buildTokenStatsViewMessage } from "./commands/tokens";
import { theme } from "./theme";
import { censorKnownAuthEmails } from "./privacy";
import { formatProviderProxies } from "./provider-proxies";
import type { Event } from "./protocol";
import {
  handleConversationCreated,
  handleConversationHistoryLoaded,
  handleConversationDeleted,
  handleConversationLoaded,
  handleConversationMoved,
  handleSidebarItemsReordered,
  handleSidebarStatePatched,
  handleConversationRestored,
  handleConversationsList,
  handleConversationUpdated,
} from "./events/conversations";
import { keepVoiceDraft, refusedVoiceClips } from "./voicedraft";
import { keepRefusedDraft } from "./pendingauth";
import { removeOptimisticConversation } from "./sidebar";
import {
  applyPreservedToolResultOutputs,
  capturePendingBlocks,
  collectDisplayedToolResultOutputs,
  preserveLocalAssistantExtensionAfterDiskSync,
} from "./events/disk-sync";
import { applyConversationUnwound } from "./editmessage";
import { pushDisplayEntries } from "./events/display";
import { preserveViewportAcrossHistoryMutation, preserveViewportAcrossTurnEnd } from "./chatscroll";
import { joinSplitAssistantEntry, retainedAssistantPrefix } from "./historypagination";
import { completeInitialConversationBackfill } from "./conversationscroll";
import { CONV_SCOPED, observeStreamSeq } from "./events/stream-sequence";
import {
  handleBlockStart,
  handleContextUpdate,
  handleContextCompactionStatus,
  handleConnectionWaitStatus,
  handleMessageComplete,
  handleStreamRetry,
  handleStreamingStarted,
  handleStreamingStopped,
  handleStreamingSync,
  handleSystemMessage,
  handleTextChunk,
  handleThinkingChunk,
  handleTokensUpdate,
  handleToolCall,
  handleToolResult,
  handleUserMessage,
} from "./events/streaming";
import { handleToolOutputsError, handleToolOutputsLoaded } from "./events/tool-outputs";
import { handleDisplayBlocksError, handleDisplayBlocksLoaded } from "./events/elided-blocks";
import { handleToolsAvailable } from "./events/provider";
import { formatConversationDefaults, receiveConversationDefaults } from "./events/conversation-defaults";
import { hydratePendingAIFromSnapshot } from "./events/pending-ai";
import { imagePreviewRouteSwitched } from "./inlineimages";
import { handleUserMacroError, handleUserMacrosEvent, userMacrosRouteSwitched } from "./usermacros/controller";
import type { DaemonActions } from "./events/types";
import { accountsMayHaveChanged, closeAccountsScreen, handleAccountsEvent, isAccountsPrefetchError, prefetchAccounts, type AccountsRequester } from "./accountsscreen";
import { failBtwRequest, handleBtwEvent } from "./btw/events";
import { noteImmediateQueuedDeliveries, settleRejectedQueueRequest } from "./queue";
import { confirmDirectSendRequest, isClientOnlyHistoryRow, removeRepeatedPrompts, restoreFailedSends, restoreUnconfirmedSends, settleRejectedDirectSend } from "./sendecho";
import { formatChronoResult } from "./chronoschedule";
import { turnRequestDirectSendId, turnRequestStartedAt } from "./request-ids";
import { applyMachineResources, machineResourcesBootstrapped } from "./machine-resources";
import { handleResourcesBreakdownEvent, isResourcesBreakdownError } from "./resourcespanel";
import { conversationById } from "./sidebar/state";
import { isDrawingHash, scratchpadHash } from "@exocortex/shared/scratchpad";
import { receiveAttachedDrawing } from "./attacheddrawings";
import { releaseLadderOnError } from "./modelladder";

export type { DaemonActions } from "./events/types";

export function browserOpenCommand(url: string, platform: NodeJS.Platform = process.platform): string[] {
  if (platform === "darwin") return ["open", url];
  if (platform === "win32") return ["cmd", "/c", "start", "", url];
  return ["xdg-open", url];
}

/** A drawing shows as it comes, ahead of the summary naming it (up to a second later); the one it replaces is let go. */
function showDrawing(state: RenderState, convId: string, hash: string): void {
  const conversation = conversationById(state.sidebar, convId);
  const previous = conversation?.scratchpad;
  if (!conversation || previous === hash) return;
  // The sidebar shows nothing of it, so its caches stay as they are (editConversation would drop them every frame).
  conversation.scratchpad = hash;
  if (previous && isDrawingHash(previous) && focusedConversation(state)?.scratchpad !== previous) state.scratchpads.drop(previous);
}

/** Whether `reqId` belongs to the turn-starting command that created the current pendingAI. */
function isFailedSendOfPendingAI(state: RenderState, reqId: string | undefined): boolean {
  // Direct sends with ids settle by identity in takeRejectedDirectSend.
  // A timestamp alone also cannot identify a daemon-confirmed peer turn.
  if (turnRequestDirectSendId(reqId) || state.pendingAI?.metadata?.streamTurnId) return false;
  const startedAt = turnRequestStartedAt(reqId);
  return startedAt !== null && startedAt === state.pendingAI?.metadata?.startedAt;
}

export function handleEvent(
  event: Event,
  state: RenderState,
  daemon: DaemonActions,
): void {
  // A stop shown locally is over once the daemon stops that turn or starts a
  // different one (the stop never took), in whichever conversation.
  if (event.type === "streaming_stopped") releaseLocalStop(state, event.convId);
  else if (event.type === "streaming_started") releaseLocalStop(state, event.convId, event.startedAt);

  // Early exit for conversation-scoped events targeting a different conversation.
  if (CONV_SCOPED.has(event.type) && "convId" in event && event.convId !== state.convId) {
    return;
  }

  observeStreamSeq(event, state);

  if (handleBtwEvent(event, state)) return;
  if (handleInstructionsEvent(state, event, daemon)) return;
  // Keep a fresh snapshot for the Accounts screen to open with.
  if (daemon?.accounts && accountsMayHaveChanged(event)) prefetchAccounts(state, daemon as AccountsRequester);

  switch (event.type) {
    case "user_macros":
      handleUserMacrosEvent(state, daemon, event);
      break;

    case "conversation_defaults":
      receiveConversationDefaults(state, event, Boolean(event.message));
      if (event.message) pushSystemMessage(state, `${event.message}:\n${formatConversationDefaults(event.defaults)}`);
      break;

    case "conversation_created":
      handleConversationCreated(event, state, daemon);
      break;

    case "streaming_started":
      handleStreamingStarted(event, state);
      break;

    case "block_start":
      handleBlockStart(event, state);
      break;

    case "text_chunk":
      handleTextChunk(event, state);
      break;

    case "thinking_chunk":
      handleThinkingChunk(event, state);
      break;

    case "streaming_sync":
      handleStreamingSync(event, state);
      break;

    case "tool_call":
      handleToolCall(event, state);
      break;

    case "tool_result":
      handleToolResult(event, state);
      break;

    case "tokens_update":
      handleTokensUpdate(event, state);
      break;

    case "context_update":
      handleContextUpdate(event, state);
      break;

    case "message_complete":
      preserveViewportAcrossTurnEnd(state, () => handleMessageComplete(event, state));
      break;

    case "streaming_stopped":
      preserveViewportAcrossTurnEnd(state, () => handleStreamingStopped(event, state));
      break;

    case "error": {
      if (handleUserMacroError(state, event)) break;
      if (isAccountsPrefetchError(state, event)) break;
      if (event.reqId && event.reqId === state.accountsOpenRequest?.reqId) {
        closeAccountsScreen(state, null);
        pushSystemMessage(state, `✗ ${censorKnownAuthEmails(state, event.message)}`, theme.error);
        break;
      }
      // A Shift+Up/Down step the daemon refused: the top bar shows what it has.
      releaseLadderOnError(state, event.convId);
      if (isResourcesBreakdownError(state, event)) break;
      if (event.reqId && state.pendingTokenStatsView?.reqId === event.reqId) {
        // Daemons predating get_token_stats still push snapshots unprompted.
        const view = state.pendingTokenStatsView;
        state.pendingTokenStatsView = null;
        if (state.tokenStats) pushSystemMessage(state, buildTokenStatsViewMessage(state, state.tokenStats, view));
        else pushSystemMessage(state, "Token stats are still loading. Try again in a moment.");
        break;
      }
      // The daemon rejected a creation shown optimistically. Its row goes now;
      // an opened one returns to the draft once the error is shown below.
      // A follow-up may fail first. While the creation itself still
      // awaits a reply, preserve both its row and the pending response.
      const creating = !!event.convId && state.sidebar.optimisticConversations.has(event.convId)
        && daemon.hasUnresolvedCreation?.(event.convId);
      const first = event.convId ? state.sidebar.optimisticConversations.get(event.convId) : undefined;
      const rejectedCreation = !creating && event.convId !== undefined && removeOptimisticConversation(state.sidebar, event.convId);
      const clips = refusedVoiceClips.get(event);
      if (rejectedCreation && first) keepVoiceDraft(first, clips);
      const kept = rejectedCreation && keepRefusedDraft(state, event.convId!, first);
      // Rejected queue/BTW mutations settle the optimistic UI they created.
      const rejectedQueueEntry = settleRejectedQueueRequest(state, event.reqId, event.message, clips);
      // Sent from the chat view: its bubble says it was not delivered.
      if (rejectedQueueEntry === "chat") break;
      const savedDraft = kept || rejectedQueueEntry === "kept";
      const refusal = savedDraft ? `Message not sent. Kept in this window. ${event.message}` : event.message;
      failBtwRequest(state, event.reqId, event.message);
      // A rejected send never stays on screen looking sent.
      const rejectedSend = settleRejectedDirectSend(state, daemon, event.reqId, event.message, event.convId, clips);
      // Sent from the chat: its bubble stays where he sent it, marked not delivered.
      if (rejectedSend === "queued" || rejectedSend === "chat") break;
      if (rejectedSend === "kept") {
        pushSystemMessage(state, `✗ Message not sent. Kept in this window. ${event.message}`, theme.error);
        break;
      }
      if (rejectedSend === "restored") {
        pushSystemMessage(state, `✗ Message not sent: ${event.message}. It is back in the prompt.`, theme.error);
        break;
      }
      // Only show errors for the current conversation (or unscoped errors).
      if (event.convId && event.convId !== state.convId) {
        // Give the reason here without displaying a private message in a different chat.
        if (savedDraft || rejectedCreation) pushSystemMessage(state, savedDraft ? `✗ ${refusal}` : `✗ Could not create conversation: ${event.message}`, theme.error);
        else if (rejectedQueueEntry) pushSystemMessage(state, `✗ Could not queue message: ${event.message}`, theme.error);
        break;
      }
      // The opened conversation may have been deleted remotely. Stop the
      // spinner; the authoritative list update then clears the chat.
      if (event.convId && state.conversationLoading?.convId === event.convId
          && (!state.conversationOpenRequest || !event.reqId || state.conversationOpenRequest.reqId === event.reqId)) {
        state.conversationLoading = null;
      }
      if (event.convId === state.convId && event.reqId === state.historyLoadingRequestId) {
        state.pendingHistoryNavigation = null;
        state.historyLoadingOlder = false;
        state.historyLoadingStartedAt = null;
        state.historyLoadingRequestId = null;
        // A failed opening backfill still has to release frame presentation;
        // restore against the opening window instead of freezing indefinitely.
        completeInitialConversationBackfill(state, event.convId, true);
      }
      // A failed tool-output fetch (the viewport loader runs mid-stream) says
      // nothing about the turn being streamed; keep its pending response.
      if (event.convId === state.convId) handleToolOutputsError(state, event.reqId);
      handleDisplayBlocksError(state, event.reqId, daemon);
      // Only a failure of the send that created the optimistic response clears
      // it. Unrelated errors on this conversation (a rejected /instructions
      // while streaming, an older-history page) must not hide the live turn.
      if (event.convId === state.convId && state.pendingAI && state.pendingAI.blocks.length === 0
          && !creating && (rejectedCreation || isFailedSendOfPendingAI(state, event.reqId))) clearPendingAI(state);
      if (event.quiet && !rejectedCreation) break;
      pushSystemMessage(state, /^Unknown command: provider_proxy\b/.test(event.message)
        ? "✗ The connected Exocortex daemon does not support /proxy; update it."
        : `✗ ${refusal}`, theme.error);
      if (rejectedCreation) {
        // Keep the echoed message and error; the next send creates a fresh conversation.
        state.convId = null;
        state.conversationLoading = null;
      }
      break;
    }

    case "provider_proxies":
      state.providerProxies = Array.isArray(event.proxies) ? event.proxies : [];
      // Only the answer to this TUI's /proxy prints; link changes just update the status line.
      if (event.reqId) {
        if (event.message) pushSystemMessage(state, censorKnownAuthEmails(state, event.message), event.error ? theme.error : theme.muted);
        else pushSystemMessage(state, formatProviderProxies(state), theme.muted);
      }
      break;

    case "usage_update":
      state.usageByProvider[event.provider] = event.usage;
      break;

    case "machine_resources":
      applyMachineResources(state, event.resources);
      break;

    case "accounts":
      handleAccountsEvent(state, event);
      break;

    case "resources_breakdown":
      handleResourcesBreakdownEvent(state, event, daemon);
      break;

    case "usage_reset_result": {
      const remaining = event.remainingResets;
      const remainingSuffix = remaining === undefined
        ? ""
        : ` You have ${remaining} usage ${remaining === 1 ? "reset" : "resets"} left.`;
      switch (event.outcome) {
        case "reset":
          pushSystemMessage(state, `Usage reset.${remainingSuffix}`, theme.muted);
          break;
        case "already_redeemed":
          pushSystemMessage(state, `Usage was already reset.${remainingSuffix}`, theme.muted);
          break;
        case "nothing_to_reset":
          pushSystemMessage(state, "Your usage does not need a reset right now.", theme.muted);
          break;
        case "no_credit":
          pushSystemMessage(state, "No usage limit resets are available.", theme.muted);
          break;
      }
      break;
    }

    case "token_stats":
      state.tokenStats = event.stats;
      if (event.reqId && state.pendingTokenStatsView?.reqId === event.reqId) {
        const view = state.pendingTokenStatsView;
        state.pendingTokenStatsView = null;
        pushSystemMessage(state, buildTokenStatsViewMessage(state, event.stats, view));
      }
      break;

    case "conversations_list":
      handleConversationsList(event, state);
      // Old-route lists may still arrive during the probe. Only the selected
      // route's bootstrap (after the switched status) completes the transition,
      // once tool styles are here too (an incremental first page comes first).
      if (state.sshConnecting?.phase === "loading" && state.toolsAvailableReceived) state.sshConnecting = null;
      break;

    case "conversation_updated":
      handleConversationUpdated(event, state);
      break;

    case "conversation_unwound":
      handleConversationUpdated({ type: "conversation_updated", summary: event.summary }, state);
      applyConversationUnwound(state, event);
      break;

    case "scratchpad_updated":
      // Summaries say which contents a conversation shows; these are only held.
      if (event.content !== null) {
        const hash = event.hash ?? scratchpadHash(event.content);
        state.scratchpads.put(hash, event.content);
        if (isDrawingHash(hash)) showDrawing(state, event.convId, hash);
      }
      break;

    case "attached_drawing":
      receiveAttachedDrawing(event);
      break;

    case "scratchpads":
      for (const { hash, content } of event.scratchpads) state.scratchpads.put(hash, content);
      break;

    case "goal_updated":
      state.goal = event.goal ?? null;
      if (event.message) pushSystemMessage(state, event.message, theme.muted);
      break;

    case "chrono_result":
      pushSystemMessage(state, formatChronoResult(event), theme.muted);
      break;

    case "conversation_restored":
      handleConversationRestored(event, state);
      break;

    case "conversation_deleted":
      handleConversationDeleted(event, state);
      break;

    case "conversation_marked": {
      const conv = state.sidebar.conversations.find(c => c.id === event.convId);
      if (conv) editConversation(state.sidebar, conv, { marked: event.marked });
      break;
    }

    case "conversation_moved":
      handleConversationMoved(event, state);
      break;

    case "sidebar_items_reordered":
      handleSidebarItemsReordered(event, state);
      break;

    case "sidebar_state_patched":
      handleSidebarStatePatched(event, state);
      break;

    case "conversation_loaded":
      handleConversationLoaded(event, state, daemon);
      break;

    case "queue_updated":
      // Canonical daemon snapshot. Locally-created entries were already rendered
      // optimistically; stable ids make this replacement duplicate-safe.
      // Pending voice transcription placeholders have no id because they are not
      // sent to the daemon until final text exists; retain those local-only rows.
      {
        const canonicalIds = new Set(event.messages.map(message => message.id));
        const settledIds = new Set(event.settledQueueIds ?? []);
        for (const id of settledIds) {
          // The same id may settle an idempotently replayed enqueue while a later
          // unqueue is still unresolved. Canonical presence proves this was not
          // yet the unqueue settlement, so keep its optimistic removal tombstone.
          if (!canonicalIds.has(id)) state.pendingQueueRemovalIds.delete(id);
        }
        // The server stores only a reply id. Keep the picked excerpt
        // for as long as this same queue entry still targets that id.
        const quoted = new Map<string, QueuedMessage>();
        const pendingLocal = state.queuedMessages.filter(message => {
          if (message.id && message.replyQuote) quoted.set(message.id, message);
          return !message.id || (message.optimistic && !canonicalIds.has(message.id) && !settledIds.has(message.id));
        });
        state.queuedMessages = [
          ...event.messages
            .filter(message => !state.pendingQueueRemovalIds.has(message.id))
            .map(message => {
              const prior = message.replyTo ? quoted.get(message.id) : undefined;
              return prior && prior.convId === message.convId && prior.replyQuote?.id === message.replyTo
                ? { ...message, replyQuote: prior.replyQuote }
                : { ...message };
            }),
          ...pendingLocal,
        ];
        noteImmediateQueuedDeliveries(state);
      }
      break;

    case "queue_notice":
      // Every client gets every notice; show it only in the conversation it is about.
      if (event.convId && event.convId !== state.convId) break;
      pushSystemMessage(state, `✗ ${event.message}`, event.level === "error" ? theme.error : theme.warning);
      break;

    case "conversation_history_loaded":
      handleConversationHistoryLoaded(event, state, daemon);
      break;

    case "stream_retry":
      handleStreamRetry(event, state);
      break;

    case "context_compaction_status":
      handleContextCompactionStatus(event, state);
      break;

    case "connection_wait_status":
      handleConnectionWaitStatus(event, state);
      break;

    case "connectivity_status":
      state.daemonOfflineSince = event.online ? null : (event.offlineSince ?? Date.now());
      break;

    case "user_message":
      handleUserMessage(event, state);
      break;

    case "system_message":
      // Program-only notices (moves onto or off API credits): the usage block shows those.
      if (!event.hidden) handleSystemMessage(event, state);
      break;

    case "tools_available":
      handleToolsAvailable(event, state);
      machineResourcesBootstrapped(state);
      if (state.sshConnecting?.phase === "loading" && state.sidebar.listLoaded) state.sshConnecting = null;
      break;

    case "history_updated": {
      // Context tool modified historical messages — replace committed messages
      // but preserve pendingAI (the active streaming response). Flush buffered
      // system messages — they reference pre-modification state.
      const pendingBefore = capturePendingBlocks(state);
      // A window reset follows a destructive rewrite (/trim replaces tool
      // results): outputs held here may no longer be what the daemon has, so
      // nothing is carried over and the viewport loader fetches them afresh.
      const preservedToolOutputs = event.toolOutputsIncluded || event.resetHistoryWindow
        ? []
        : collectDisplayedToolResultOutputs(state, event.pendingAI);
      if (event.resetHistoryWindow) {
        clearToolOutputRequests(state);
        state.historyTrimmedAboveView = null;
      } else {
        // A replacement can reuse the same entry and block coordinates. Neither
        // a previous miss nor a late answer should suppress the new request.
        clearElidedBlockRequests(state);
      }
      const previousHistoryStartIndex = state.historyStartIndex;
      const previousHistoryStartBlockIndex = state.historyStartBlockIndex;
      const previousHistoryStartUserIndex = state.historyStartUserIndex;
      const previousHistoryHasOlder = state.historyHasOlder;
      const eventHistoryStartIndex = event.historyStartIndex ?? 0;
      const eventHistoryStartBlockIndex = event.historyStartBlockIndex ?? 0;
      // A fold can put back an earlier split even when this refresh
      // starts exactly at the cut. Check that overlap as well.
      const trimmedSplit = state.historyTrimmedAboveView?.split;
      const canPreserveLoadedPrefix = !event.resetHistoryWindow
        && event.historyStartIndex !== undefined
        && (previousHistoryStartIndex < eventHistoryStartIndex
          || (previousHistoryStartIndex === eventHistoryStartIndex
            && (previousHistoryStartBlockIndex < eventHistoryStartBlockIndex
              || (trimmedSplit && previousHistoryStartBlockIndex === eventHistoryStartBlockIndex))));
      const prefixEntryCount = canPreserveLoadedPrefix
        ? eventHistoryStartIndex - previousHistoryStartIndex
        : 0;
      const currentMessages = state.messages;
      let currentPinnedCount = 0;
      while (currentMessages[currentPinnedCount]?.role === "system_instructions") currentPinnedCount += 1;
      let preservedPrefix: typeof currentMessages | null = null;
      // Count daemon entries, not rows: local notices and unsent prompts sit
      // between canonical rows and would otherwise shift the kept prefix by one,
      // dropping a real entry that the refresh window no longer carries.
      const prefix: typeof currentMessages = [];
      let prefixCanonicalCount = 0;
      let prefixEnd = currentPinnedCount;
      while (prefixCanonicalCount < prefixEntryCount && prefixEnd < currentMessages.length) {
        const message = currentMessages[prefixEnd++]!;
        prefix.push(message);
        if (!isClientOnlyHistoryRow(state, message)) prefixCanonicalCount += 1;
      }
      if (canPreserveLoadedPrefix && prefixCanonicalCount === prefixEntryCount) {
        if (eventHistoryStartBlockIndex === 0) {
          preservedPrefix = prefix;
        } else {
          // The refresh starts inside an AI entry; keep its leading blocks loaded here.
          while (prefixEnd < currentMessages.length && isClientOnlyHistoryRow(state, currentMessages[prefixEnd]!)) {
            prefix.push(currentMessages[prefixEnd++]!);
          }
          const loaded = currentMessages[prefixEnd];
          const firstIncoming = event.entries.find((entry) => entry.type !== "system_instructions");
          if (loaded?.role === "assistant" && firstIncoming?.type === "ai") {
            const start = prefixEntryCount === 0 ? previousHistoryStartBlockIndex : 0;
            const head = retainedAssistantPrefix(loaded, firstIncoming, start, eventHistoryStartBlockIndex);
            if (head) preservedPrefix = [...prefix, head];
          }
        }
      }

      preserveViewportAcrossHistoryMutation(state, () => {
        state.messages = [];
        state.deferredHistoryRender = null;
        clearStreamingTailMessages(state);
        state.contextTokens = event.contextTokens;
        pushDisplayEntries(state, event.entries);

        // Canonical history and its live tail are one atomic daemon snapshot.
        // Keeping the old local pendingAI while replacing only entries can show
        // every completed provider round twice when an external transcript was
        // interleaved into the active turn. New daemons always include this field;
        // absence remains backward-compatible with older daemon payloads.
        if (event.pendingAI !== undefined) {
          clearPendingAI(state);
          if (event.pendingAI) {
            hydratePendingAIFromSnapshot(
              state,
              event.pendingAI,
              event.pendingAI.blockOffset ?? 0,
            );
          }
        }

        if (preservedPrefix) {
          let incomingPinnedCount = 0;
          while (state.messages[incomingPinnedCount]?.role === "system_instructions") incomingPinnedCount += 1;
          const incomingMessages = state.messages.slice(incomingPinnedCount);
          if (eventHistoryStartBlockIndex > 0) joinSplitAssistantEntry(preservedPrefix, incomingMessages);
          state.messages = [
            ...state.messages.slice(0, incomingPinnedCount),
            ...removeRepeatedPrompts(state, preservedPrefix, incomingMessages, event.historyStartUserIndex),
            ...incomingMessages,
          ];
          state.historyStartIndex = previousHistoryStartIndex;
          state.historyStartBlockIndex = previousHistoryStartBlockIndex;
          state.historyStartUserIndex = previousHistoryStartUserIndex;
          state.historyHasOlder = previousHistoryHasOlder;
        } else {
          if (trimmedSplit) state.historyTrimmedAboveView = null;
          state.historyStartIndex = eventHistoryStartIndex;
          state.historyStartBlockIndex = eventHistoryStartBlockIndex;
          state.historyStartUserIndex = event.historyStartUserIndex ?? 0;
          state.historyHasOlder = event.hasOlderHistory ?? false;
          if (event.resetHistoryWindow) state.scrollOffset = 0;
        }
        // A send the daemon has not seen yet is not in this snapshot.
        restoreUnconfirmedSends(state, event.convId, Date.now(), daemon);
        restoreFailedSends(state, event.convId);
        state.historyTotalEntries = event.historyTotalEntries
          ?? event.entries.filter((entry) => entry.type !== "system_instructions").length;
        state.pendingHistoryNavigation = null;
        state.historyLoadingOlder = false;
        state.historyLoadingStartedAt = null;
        state.historyLoadingRequestId = null;
        // Carry loaded bodies over inside the mutation so an expanded viewport
        // is remapped against the final layout. A result absent locally (notably
        // a deferred Chrono sleep interrupted by a user message) is fetched by
        // the viewport loader instead.
        if (preservedToolOutputs.length > 0) {
          applyPreservedToolResultOutputs(state, preservedToolOutputs);
        }
      });
      // A bounded refresh can start deep inside the last turn. Its folded
      // rows may not fill the screen, even if the previous layout did.
      // Check the new layout without waiting for a key or mouse event.
      state.historyFillAwaitsLayout = state.historyHasOlder;
      // A canonical replacement supersedes any initial page that was in flight.
      // It is now the best available document for the pending saved position.
      completeInitialConversationBackfill(state, event.convId);
      preserveLocalAssistantExtensionAfterDiskSync("history_updated", event.convId, pendingBefore, state);
      break;
    }

    case "tool_outputs_loaded":
      if (event.convId !== state.convId) break;
      handleToolOutputsLoaded(state, event);
      break;

    case "display_blocks_loaded":
      if (event.convId !== state.convId) break;
      handleDisplayBlocksLoaded(state, event, daemon);
      break;

    case "auth_status":
      if (event.message) {
        pushSystemMessage(state, censorKnownAuthEmails(state, event.message), theme.muted);
      }
      if (event.openUrl) {
        try {
          Bun.spawn(browserOpenCommand(event.openUrl), { stdout: "ignore", stderr: "ignore" }).unref();
        } catch {
          pushSystemMessage(state, "Could not automatically open a browser. Paste this URL into a browser instead:", theme.warning);
          pushSystemMessage(state, event.openUrl, theme.muted);
          pushSystemMessage(state, "On a remote or headless machine, use /login openai code instead.", theme.warning);
        }
      }
      if (event.deviceCode) {
        const minutes = Math.round(event.deviceCode.expiresInSeconds / 60);
        pushSystemMessage(state, [
          "OpenAI code authorization:",
          "1. Go to chatgpt.com > Settings > Security and login > Enable device authorization for Codex.",
          `2. Open ${event.deviceCode.verificationUrl} in any browser and sign in.`,
          `3. Enter this one-time code: ${event.deviceCode.userCode}`,
          `The code expires in ${minutes} minutes.`,
          "Continue only if you started this login in Exocortex.",
        ].join("\n"), theme.muted);
      }
      break;

    case "ssh_status":
      if (event.state === "switching") {
        state.sshConnecting = { phase: "probing", message: event.message };
      } else if (event.state === "connected" && event.switched) {
        state.macroEnvironment = null;
        imagePreviewRouteSwitched();
        userMacrosRouteSwitched(state);
        state.conversationDefaults = null;
        state.sshConnecting = {
          phase: "loading",
          message: event.mode === "remote"
            ? `Loading remote Exocortex daemon through SSH alias ${event.alias}…`
            : "Loading local Exocortex daemon…",
        };
      } else if (event.state === "failed" || !event.silent) {
        // A failed probe or cancellation returns to the untouched old view.
        // Silent transport activation is not readiness: wait for its bootstrap.
        state.sshConnecting = null;
      }
      if (event.state === "connected") {
        state.sshRemote = event.mode === "remote" && event.alias
          ? { alias: event.alias, connected: true }
          : null;
      } else if (event.state === "failed" && event.mode === "remote" && event.alias) {
        state.sshRemote = { alias: event.alias, connected: false };
      }
      if (!event.silent) {
        pushSystemMessage(
          state,
          event.message,
          event.state === "failed" ? theme.error : event.state === "switching" ? theme.warning : theme.muted,
        );
      }
      break;

    case "system_prompt":
      pushSystemMessage(state, event.systemPrompt);
      break;

    case "system_instructions_updated":
      // No-op — the daemon sends history_updated which rebuilds everything.
      break;

    case "ack":
      confirmDirectSendRequest(state, event.convId, event.reqId);
      break;

    case "llm_complete_result":
    case "pong":
      break;
  }
}
