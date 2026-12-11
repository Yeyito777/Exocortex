import type { DaemonShutdownMode, Event, SystemMessageEvent } from "../protocol";
import type { RenderState } from "../state";
import { AGENT_MESSAGE_KIND, REACTION_KIND, SENT_MESSAGE_KIND, type MessageMetadata } from "../messages";
import { resolveSystemMessageColor } from "../state";
import { commitPendingAISegment } from "./pending-ai";

export function pushInlineSystemNotice(
  state: RenderState,
  text: string,
  color: string | undefined,
  reconcileOnStop = false,
  metadata: MessageMetadata | null = null,
): void {
  const notice = { role: "system" as const, text, color: resolveSystemMessageColor(color), metadata };
  // An ordinary notice can arrive halfway through a provider block. Splitting
  // there makes later canonical rewrites impossible to reconcile without
  // rewriting history around the notice. Keep it in the live tail instead.
  // Retry notices still arrive after their completed prefix was explicitly
  // committed, so their pending block list is empty and they remain inline.
  // A message the agent sent the owner (send_user_message) or a reaction
  // (react_to_message), or a message to another conversation (exo message),
  // comes while its tool call runs, so no block is half done: it splits the
  // turn there like a steered message does, and stays in time order above the
  // live turn (as the daemon stores it).
  const ownerChatEntry = metadata?.kind === SENT_MESSAGE_KIND || metadata?.kind === REACTION_KIND || metadata?.kind === AGENT_MESSAGE_KIND;
  if (state.pendingAI && !reconcileOnStop && state.pendingAI.blocks.length > 0 && !ownerChatEntry) {
    state.streamingTailMessages.push(notice);
    return;
  }
  if (state.pendingAI) {
    const startedAt = state.pendingAI.metadata?.startedAt ?? null;
    const segmentBlockOffset = state.pendingAIBlockOffset;
    const localBlockIndex = state.pendingAIPartialCommittedBlocks.length;
    const finalized = commitPendingAISegment(state);
    if (finalized) {
      if (reconcileOnStop) finalized.metadata = state.pendingAI.metadata ? { ...state.pendingAI.metadata } : null;
      state.messages.push(finalized);
      if (reconcileOnStop) {
        state.pendingAICommittedIndex = state.messages.length - 1;
        state.pendingAICommittedBlockOffset = segmentBlockOffset;
        state.pendingAICommittedLocalBlockIndex = localBlockIndex;
      }
    } else if (reconcileOnStop) {
      state.suppressPendingAIMetadataStartedAt = startedAt;
    }
  }
  state.messages.push(notice);
}

export function formatStreamRetryNotice(event: Extract<Event, { type: "stream_retry" }>): string {
  if (event.kind === "usage_limit_reset") {
    const reset = event.resetAt != null ? ` at ${new Date(event.resetAt).toLocaleString()}` : "";
    return `${event.errorMessage} — retrying${reset}…`;
  }
  return `⟳ ${event.errorMessage} — retrying in ${event.delaySec}s (${event.attempt}/${event.maxAttempts})…`;
}

export function formatConnectionLostNotice(_shutdownMode: DaemonShutdownMode | null): string {
  return "✗ Lost connection to daemon. Reconnecting…";
}

export function shouldReconcileInlineSystemNoticeOnStop(event: SystemMessageEvent): boolean {
  // The daemon currently uses `system_message` both for durable stream
  // failures (timeouts, interrupts, hard errors) and for ordinary notices.
  // Only the durable failure class should claim the pending assistant slot
  // and get its final blocks reconciled when streaming_stopped arrives.
  if (event.metadata?.kind === SENT_MESSAGE_KIND || event.metadata?.kind === AGENT_MESSAGE_KIND) return false;
  return event.color === "error" || event.text.startsWith("✗");
}
