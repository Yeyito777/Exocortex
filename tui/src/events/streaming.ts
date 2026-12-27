import { log } from "../log";
import { sameAttachments } from "../image-identity";
import { theme } from "../theme";
import { clearPendingAI, clearStreamingTailMessages } from "../state";
import type { RenderState } from "../state";
import {
  CONTEXT_COMPACTION_FINISHED_KIND,
  CONTEXT_COMPACTION_FINISHED_TEXT,
  createMessageMetadata,
  createPendingAI,
  ensureCurrentBlock,
  replacePendingStreamingTail,
  truncateToCompletedRounds,
} from "../messages";
import { syncChosenProvider } from "../providerselection";
import type { Event } from "../protocol";
import { isLegacyAgentMessage, isModelNotice, type ImageAttachment, type MessageMetadata } from "../messages";
import { removeLocalQueueEntry } from "../queue";
import { samePrompt } from "../send-receipt";
import { confirmDirectSend, isClientOnlyHistoryRow, keepUnconfirmedSendsLast } from "../sendecho";
import { formatStreamRetryNotice, pushInlineSystemNotice, shouldReconcileInlineSystemNoticeOnStop } from "./notices";
import { commitPendingAISegment, hydratePendingAIFromSnapshot, markPendingAILive, subtractPartialCommittedBlocks } from "./pending-ai";
import { fallbackProvider } from "./provider";
import {
  blockStats,
  findSnapshotAlignment,
  logStreamingRepair,
  mergeSnapshotBlocksPreservingLocalDetails,
} from "./streaming-snapshot";

function displayedAssistantBlocks(state: RenderState) {
  const blocks = [] as NonNullable<RenderState["pendingAI"]>["blocks"];
  for (const msg of state.messages) {
    if (msg.role === "assistant") blocks.push(...msg.blocks);
  }
  if (state.pendingAI) blocks.push(...state.pendingAI.blocks);
  return blocks;
}

function recentBlockSignatures(blocks: ReturnType<typeof displayedAssistantBlocks>, count = 8): string[] {
  return blocks.slice(-count).map((block) => {
    switch (block.type) {
      case "text":
      case "thinking":
        return `${block.type}:${block.text.length}`;
      case "tool_call":
        return `tool_call:${block.toolName}:${block.toolCallId}`;
      case "tool_result":
        return `tool_result:${block.toolName}:${block.toolCallId}:${block.output.length}:${block.isError ? "err" : "ok"}`;
    }
  });
}

function logOrphanToolResult(event: Extract<Event, { type: "tool_result" }>, state: RenderState): void {
  const blocks = displayedAssistantBlocks(state);
  const hasMatchingToolCall = blocks.some((block) => block.type === "tool_call" && block.toolCallId === event.toolCallId);
  if (hasMatchingToolCall) return;
  log("warn", `tui: stream tool_result without matching tool_call ${JSON.stringify({
    convId: event.convId,
    streamSeq: event.streamSeq ?? null,
    toolCallId: event.toolCallId,
    toolName: event.toolName,
    pending: state.pendingAI ? blockStats(state.pendingAI.blocks) : null,
    displayed: blockStats(blocks),
    recentBlocks: recentBlockSignatures(blocks),
  })}`);
}

export function handleStreamingStarted(event: Extract<Event, { type: "streaming_started" }>, state: RenderState): void {
  const previous = state.pendingAI?.metadata;
  const sameTurn = !!event.streamTurnId && previous?.streamTurnId === event.streamTurnId;
  if (previous?.streamTurnId && event.streamTurnId && !sameTurn) {
    // Ignore a late snapshot of an older turn. A new turn after a missed
    // stop must not reuse the old live tail, token count or terminal slot.
    if (event.snapshotKind !== "start" && event.startedAt < previous.startedAt) return;
    finalizePendingTurn({ convId: event.convId }, state);
    if (event.streamSeq !== undefined) state.lastStreamSeqByConv[event.convId] = event.streamSeq;
  }
  if (event.compactionStartedAt !== undefined) {
    state.contextCompactionStartedAt = event.compactionStartedAt;
  }
  if (event.connectionWaitStartedAt !== undefined) {
    state.connectionWaitStartedAt = event.connectionWaitStartedAt;
    state.connectionWaitLabel = event.connectionWaitLabel ?? null;
  }
  // Late-joining client: create pendingAI so future chunks are captured.
  // Original client already has pendingAI from handleSubmit.
  if (!state.pendingAI) {
    syncChosenProvider(state, event.provider ?? fallbackProvider(state));
    hydratePendingAIFromSnapshot(state, createPendingAI(event.startedAt, event.model), event.blockOffset ?? 0);
  } else if (!state.pendingAI.metadata) {
    state.pendingAI.metadata = createMessageMetadata(event.startedAt, event.model);
  } else {
    state.pendingAI.metadata.startedAt = event.startedAt;
    state.pendingAI.metadata.model = event.model;
    state.pendingAI.metadata.endedAt = null;
  }
  const pending = state.pendingAI;
  if (!pending) return;
  if (pending.metadata) {
    pending.metadata.workTimerStartedAt = event.workTimerStartedAt;
    pending.metadata.streamTurnId = event.streamTurnId;
  }
  if (pending.metadata && (event.snapshotKind === "start" || event.generationThroughput !== undefined)) {
    pending.metadata.generationThroughput = event.generationThroughput;
  }
  if (event.snapshotKind === "start" && !sameTurn) {
    state.pendingAIBlockOffset = event.blockOffset ?? 0;
    state.pendingAIPartialCommittedBlocks = [];
  }
  if (pending.metadata?.startedAt !== state.suppressPendingAIMetadataStartedAt || event.snapshotKind === "start") {
    state.suppressPendingAIMetadataStartedAt = null;
  }
  // Only replace blocks when we do not already have live local state. A
  // same-conversation reload can deliver an older snapshot after newer local
  // chunks were already rendered; clobbering with that stale snapshot makes
  // already-streamed text disappear until completion. The exception is a
  // compatible strict extension: if the daemon snapshot contains all local
  // blocks plus more (commonly a missed just-started tool_call), use it to
  // repair the live tail.
  if (event.blocks) {
    const localOffset = state.pendingAIBlockOffset + state.pendingAIPartialCommittedBlocks.length;
    const alignment = event.blockOffset === undefined || event.blockOffset === localOffset
      ? findSnapshotAlignment(pending.blocks, event.blocks) : null;
    if (
      state.pendingAIHydratedFromSnapshot
      || pending.blocks.length === 0
      || alignment?.strictlyNewer
    ) {
      const localBlocks = [...pending.blocks];
      const localTokens = pending.metadata?.tokens;
      const wasHydratedFromSnapshot = state.pendingAIHydratedFromSnapshot;
      const mergedBlocks = mergeSnapshotBlocksPreservingLocalDetails(localBlocks, event.blocks, alignment);
      pending.blocks = mergedBlocks;
      // Heartbeats describe a daemon-side history base that is not included in
      // this event. If local blocks have already been committed around an inline
      // event, keep the older base and consume that ledger from message_complete.
      // conversation_loaded carries entries and performs a full safe rebase.
      if (event.blockOffset !== undefined && state.pendingAIPartialCommittedBlocks.length === 0) {
        state.pendingAIBlockOffset = event.blockOffset;
      }
      state.pendingAIHydratedFromSnapshot = true;
      if (alignment?.strictlyNewer && localBlocks.length > 0) {
        logStreamingRepair(
          "streaming_started",
          event.convId,
          localBlocks,
          event.blocks,
          mergedBlocks,
          alignment,
          localTokens,
          event.tokens,
          wasHydratedFromSnapshot,
          { streamSeq: event.streamSeq ?? null, snapshotKind: event.snapshotKind ?? null },
        );
      }
    }
  }
  // Restore accumulated token count for late-joining clients.
  if (typeof event.tokens === "number") {
    if (state.pendingAIHydratedFromSnapshot || pending.metadata!.tokens === 0 || event.tokens >= pending.metadata!.tokens) {
      pending.metadata!.tokens = event.tokens;
    }
  }
}

export function handleBlockStart(event: Extract<Event, { type: "block_start" }>, state: RenderState): void {
  const pending = markPendingAILive(state);
  if (pending) pending.blocks.push({ type: event.blockType, text: "" });
}

export function handleTextChunk(event: Extract<Event, { type: "text_chunk" }>, state: RenderState): void {
  const pending = markPendingAILive(state);
  if (pending) {
    const block = ensureCurrentBlock(pending, "text");
    if (block.type === "text") block.text += event.text;
  }
}

export function handleThinkingChunk(event: Extract<Event, { type: "thinking_chunk" }>, state: RenderState): void {
  const pending = markPendingAILive(state);
  if (pending) {
    const block = ensureCurrentBlock(pending, "thinking");
    if (block.type === "thinking") block.text += event.text;
  }
}

export function handleStreamingSync(event: Extract<Event, { type: "streaming_sync" }>, state: RenderState): void {
  const pending = markPendingAILive(state);
  if (pending) replacePendingStreamingTail(pending, event.blocks);
}

export function handleToolCall(event: Extract<Event, { type: "tool_call" }>, state: RenderState): void {
  const pending = markPendingAILive(state);
  if (pending) {
    pending.blocks.push({
      type: "tool_call",
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      input: event.input,
      summary: event.summary,
      ...(event.presentation ? { presentation: event.presentation } : {}),
    });
  }
}

export function handleToolResult(event: Extract<Event, { type: "tool_result" }>, state: RenderState): void {
  logOrphanToolResult(event, state);
  const pending = markPendingAILive(state);
  if (pending) {
    pending.blocks.push({
      type: "tool_result",
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      output: event.output,
      isError: event.isError,
      ...(event.images?.length ? { images: event.images } : {}),
    });
  }
}

export function handleTokensUpdate(event: Extract<Event, { type: "tokens_update" }>, state: RenderState): void {
  if (state.pendingAI) {
    state.pendingAI.metadata!.tokens = event.tokens;
    if (event.generationThroughput !== undefined) state.pendingAI.metadata!.generationThroughput = event.generationThroughput;
  }
}

export function handleContextUpdate(event: Extract<Event, { type: "context_update" }>, state: RenderState): void {
  state.contextTokens = event.contextTokens;
}

export function handleMessageComplete(event: Extract<Event, { type: "message_complete" }>, state: RenderState): void {
  if (state.pendingAI) {
    // Use the daemon's canonical blocks — catches anything a late-joining
    // client missed during streaming. message_complete describes the whole
    // active turn, while retries/compaction/injected user messages may already
    // have committed a prefix into state.messages.
    const offset = state.pendingAIBlockOffset;
    if (offset <= event.blocks.length) {
      state.pendingAI.blocks = subtractPartialCommittedBlocks(state, event.blocks.slice(offset));
    } else {
      log("warn", `tui: completion block offset exceeded canonical turn ${JSON.stringify({
        convId: event.convId,
        offset,
        canonicalBlocks: event.blocks.length,
        pending: blockStats(state.pendingAI.blocks),
      })}`);
    }
    state.pendingAI.metadata!.endedAt = event.endedAt;
    state.pendingAI.metadata!.tokens = event.tokens;
    if (event.generationThroughput !== undefined) state.pendingAI.metadata!.generationThroughput = event.generationThroughput;
    if (event.billing) state.pendingAI.metadata!.billing = event.billing;
    if (event.ownerReply !== undefined) state.pendingAI.metadata!.ownerReply = event.ownerReply;
    state.messages.push(state.pendingAI);
    keepUnconfirmedSendsLast(state, event.convId);
    clearPendingAI(state);
  }
}

export function handleStreamingStopped(event: Extract<Event, { type: "streaming_stopped" }>, state: RenderState): void {
  finalizePendingTurn(event, state);
  delete state.lastStreamSeqByConv[event.convId];
}

function finalizePendingTurn(
  event: Pick<Extract<Event, { type: "streaming_stopped" }>, "convId" | "persistedBlocks">,
  state: RenderState,
): void {
  // On normal completion, message_complete already finalized pendingAI.
  // On abort/error, pendingAI is still live — finalize with persisted blocks.
  if (state.pendingAI) {
    const committedIndex = state.pendingAICommittedIndex;
    if (committedIndex !== null) {
      const committed = state.messages[committedIndex];
      if (committed?.role === "assistant") {
        if (event.persistedBlocks !== undefined) {
          const offset = state.pendingAICommittedBlockOffset ?? 0;
          const localIndex = state.pendingAICommittedLocalBlockIndex ?? 0;
          committed.blocks = subtractPartialCommittedBlocks(
            state,
            event.persistedBlocks.slice(offset),
            state.pendingAIPartialCommittedBlocks.slice(0, localIndex),
          );
        }
        if (state.pendingAI.metadata) {
          committed.metadata = {
            ...state.pendingAI.metadata,
            endedAt: state.pendingAI.metadata.endedAt ?? Date.now(),
          };
        }
      }
    } else {
      if (event.persistedBlocks !== undefined) {
        state.pendingAI.blocks = subtractPartialCommittedBlocks(
          state,
          event.persistedBlocks.slice(state.pendingAIBlockOffset),
        );
      }
      if (state.pendingAI.blocks.length > 0) {
        state.pendingAI.metadata!.endedAt ??= Date.now();
        state.messages.push(state.pendingAI);
        keepUnconfirmedSendsLast(state, event.convId);
      }
    }
  }
  clearPendingAI(state);

  // Flush user-invoked notices that were intentionally kept in the live tail.
  for (const msg of state.streamingTailMessages) {
    state.messages.push(msg);
  }
  clearStreamingTailMessages(state);
}

export function handleStreamRetry(event: Extract<Event, { type: "stream_retry" }>, state: RenderState): void {
  // Transient stream error mid-stream. Split pendingAI so completed rounds stay
  // committed, then insert the retry notice inline before the next attempt
  // continues streaming.
  if (state.pendingAI) {
    truncateToCompletedRounds(state.pendingAI);
    const finalized = commitPendingAISegment(state);
    if (finalized) state.messages.push(finalized);
  }
  pushInlineSystemNotice(state, formatStreamRetryNotice(event), theme.warning);
}

export function handleConnectionWaitStatus(
  event: Extract<Event, { type: "connection_wait_status" }>,
  state: RenderState,
): void {
  state.connectionWaitStartedAt = event.active ? (event.startedAt ?? Date.now()) : null;
  state.connectionWaitLabel = event.active ? event.label ?? null : null;
}

export function handleContextCompactionStatus(
  event: Extract<Event, { type: "context_compaction_status" }>,
  state: RenderState,
): void {
  state.contextCompactionStartedAt = event.active ? (event.startedAt ?? Date.now()) : null;
  if (event.completedAt == null) return;

  const alreadyLoaded = state.messages.some((message) =>
    message.role === "system"
    && message.metadata?.kind === CONTEXT_COMPACTION_FINISHED_KIND
    && message.metadata.startedAt === event.completedAt
  );
  if (alreadyLoaded) return;

  // Every canonical user message currently visible was included in the new
  // checkpoint. Lock them immediately instead of waiting for the eventual
  // history refresh at the end of a potentially long tool-running turn.
  const pendingVoiceStartedAt = state.voiceMessage?.message.metadata?.startedAt;
  for (const message of state.messages) {
    if (message.role !== "user") continue;
    // An in-progress local transcription has not entered provider context yet.
    if (message === state.voiceMessage?.message
        || (pendingVoiceStartedAt != null && message.metadata?.startedAt === pendingVoiceStartedAt)) continue;
    message.contextCheckpoint = {
      contextTokens: message.contextCheckpoint?.contextTokens ?? null,
      editable: false,
    };
  }

  if (state.pendingAI) {
    const pendingStartedAt = state.pendingAI.metadata?.startedAt ?? null;
    const finalized = commitPendingAISegment(state);
    if (finalized) state.messages.push(finalized);
    // Keep the continuation's metadata placeholder below the divider hidden
    // until the next real assistant block arrives.
    state.suppressPendingAIMetadataStartedAt = pendingStartedAt;
  }

  state.messages.push({
    role: "system",
    text: CONTEXT_COMPACTION_FINISHED_TEXT,
    metadata: {
      ...createMessageMetadata(event.completedAt, state.model, { endedAt: event.completedAt }),
      kind: CONTEXT_COMPACTION_FINISHED_KIND,
    },
  });
}

/**
 * The daemon echoes large pasted images as id and size only. When the message
 * is our own queued one, keep the bytes we sent: they draw without a fetch and
 * keep the message editable.
 */
function imagesWithLocalBytes(state: RenderState, event: Extract<Event, { type: "user_message" }>): ImageAttachment[] | undefined {
  const images = event.images;
  if (!images?.some(image => image.base64.length === 0) || !event.queueId) return images;
  const local = state.queuedMessages.find(entry => entry.id === event.queueId)?.images;
  if (local?.length !== images.length || local.some(image => image.base64.length === 0)) return images;
  // The provider may have taken an earlier revision than the one we
  // still display. An equal image count cannot prove which photos won.
  return sameAttachments(local, images) ? local : images;
}

export function handleUserMessage(event: Extract<Event, { type: "user_message" }>, state: RenderState): void {
  if (!event.queueId) confirmDirectSend(state, event.convId, event.startedAt, event.directSendId, event);
  // Queue delivery and an unrelated history refresh (for example external call
  // startup persisting its status) can cross on the socket. If the canonical
  // snapshot wins that race, the later live event describes a user turn that is
  // already rendered. Reconcile by the daemon-owned queue identity rather than
  // text: repeated text is a valid pair of distinct user turns.
  const canonical = state.messages.find(message => message.role === "user" && (
    event.queueId
      ? message.metadata?.queueEntryId === event.queueId
      : typeof event.startedAt === "number" && message.metadata?.startedAt === event.startedAt
        && !message.metadata.queueEntryId && message.metadata.directSendId === event.directSendId && !isClientOnlyHistoryRow(state, message)
        // Phone and terminal clocks can agree to the millisecond. An optimistic
        // row has no id yet, but two different confirmed ids mean two prompts.
        && (message.metadata.messageId && event.messageId ? message.metadata.messageId === event.messageId
          : !!event.directSendId || (message.metadata.automation?.kind === event.automation?.kind && samePrompt(message, event)))
  ));
  if (canonical) {
    // His optimistic copy learns its chat id, so a reaction finds it before history reloads.
    if (event.messageId && canonical.metadata && !canonical.metadata.messageId) {
      canonical.metadata = { ...canonical.metadata, messageId: event.messageId, ...(event.replyTo ? { replyTo: event.replyTo } : {}) };
    }
    // The sender's own echo carries no queueId; a text match there could only
    // hit an unrelated queued copy of the same prompt.
    if (event.queueId) removeLocalQueueEntry(state, event.convId, event.text, event.queueId);
    return;
  }

  // During streaming: split pendingAI so the user message appears inline between
  // tool rounds (after completed blocks, before new ones). This is purely for
  // visual correctness during streaming — after completion, history_updated
  // rebuilds from canonical daemon state.
  if (state.pendingAI) {
    const finalized = commitPendingAISegment(state);
    if (finalized) state.messages.push(finalized);
  }

  const metadata = typeof event.startedAt === "number"
    ? createMessageMetadata(event.startedAt, state.model, { endedAt: event.startedAt })
    : null;
  if (metadata && event.directSendId) metadata.directSendId = event.directSendId;
  if (metadata && event.queueId) metadata.queueEntryId = event.queueId;
  if (metadata && event.queuedAt !== undefined) metadata.queuedAt = event.queuedAt;
  if (metadata && event.automation) metadata.automation = { ...event.automation };
  if (metadata && event.messageId) metadata.messageId = event.messageId;
  if (metadata && event.replyTo) metadata.replyTo = { ...event.replyTo };
  state.messages.push({
    role: "user",
    text: event.text,
    images: imagesWithLocalBytes(state, event),
    metadata,
  });

  // A current daemon names a delivered queue entry. A direct chat message
  // with the same text can belong to a different client. Only legacy echoes
  // with neither id need the text fallback.
  if (event.queueId || (!event.messageId && !event.directSendId)) removeLocalQueueEntry(state, event.convId, event.text, event.queueId);
  keepUnconfirmedSendsLast(state, event.convId);

  // Incoming turns (including background completions) are not navigation.
  // Let render's normal growth pinning preserve history browsing; offset zero
  // already follows new output when the user is at the bottom.
}

/** What the model was told before a new message: it sits right above that message, which may be drawn already. */
function addTurnNotice(text: string, metadata: MessageMetadata, state: RenderState): void {
  if (state.messages.some(msg => msg.role === "system" && msg.metadata?.kind === metadata.kind && msg.metadata?.startedAt === metadata.startedAt)) return;
  const prompt = state.messages.findLastIndex(msg => msg.role === "user" && msg.metadata?.startedAt === metadata.startedAt);
  state.messages.splice(prompt < 0 ? state.messages.length : prompt, 0, { role: "system", text, color: theme.muted, metadata });
}

export function handleSystemMessage(event: Extract<Event, { type: "system_message" }>, state: RenderState): void {
  // A daemon from before Dec 12 2026 still sends an exo message's copy: the exo call shows it.
  if (isLegacyAgentMessage(event.metadata)) return;
  if (isModelNotice(event.metadata) && !event.metadata!.reminder) return addTurnNotice(event.text, event.metadata!, state);
  pushInlineSystemNotice(state, event.text, event.color, shouldReconcileInlineSystemNoticeOnStop(event), event.metadata ?? null);
}
