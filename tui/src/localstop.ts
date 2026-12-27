/**
 * What Ctrl+Q shows at once, before the daemon answers: the reply freezes
 * where it is, the interrupt notice appears and the sidebar's dot goes off.
 */

import { trackToolCalls } from "./messages";
import type { Event } from "./protocol";
import { preserveViewportAcrossTurnEnd } from "./chatscroll";
import { handleStreamingStopped } from "./events/streaming";
import { clearPendingAI, clearStreamingTailMessages, markStoppedLocally, releaseLocalStop, pushSystemMessage, type RenderState } from "./state";
import { theme } from "./theme";

function pendingAIHasVisibleContent(state: RenderState): boolean {
  return state.pendingAI?.blocks.some((block) => {
    if (block.type === "text" || block.type === "thinking") return block.text.trim().length > 0;
    return true;
  }) ?? false;
}

export function showStoppedLocally(state: RenderState, convId: string, startedAt: number | null): void {
  const pending = state.pendingAI;
  state.pendingLocalInterrupt = { convId, startedAt, turnId: pending?.metadata?.streamTurnId };
  if (pending) {
    // As the daemon does: a tool call cut off before its result isn't kept.
    const { open } = trackToolCalls(pending.blocks);
    pending.blocks = pending.blocks.filter(block => block.type !== "tool_call" || open.get(block.toolCallId) !== block);
  }
  if (pendingAIHasVisibleContent(state)) {
    preserveViewportAcrossTurnEnd(state, () => handleStreamingStopped({ type: "streaming_stopped", convId }, state));
  } else {
    // Nothing shown yet (still connecting): no empty reply is left behind.
    clearPendingAI(state);
    clearStreamingTailMessages(state);
  }
  // Stopped first, so the notice goes straight into the history (not the live
  // tail): it is the same row the daemon's copy shows after a reload.
  markStoppedLocally(state, convId, startedAt);
  pushSystemMessage(state, "✗ Interrupted", theme.error);
}

/** The old socket can miss streaming_stopped entirely. A fresh stream id
 * releases the local freeze even if both prompts share a timestamp. */
export function ignoreStoppedStream(state: RenderState, event: Event): boolean {
  const stopped = state.pendingLocalInterrupt;
  if (!stopped || !("convId" in event) || event.convId !== stopped.convId) return false;
  switch (event.type) {
    case "system_message":
      return event.text === "✗ Interrupted";
    case "streaming_stopped":
      state.pendingLocalInterrupt = null;
      // An optimistic reply to a later send must not be finalized by this stop.
      if (state.pendingAI && state.pendingAI.metadata?.startedAt !== stopped.startedAt) {
        releaseLocalStop(state, stopped.convId);
        return true;
      }
      return false;
    case "streaming_started":
      // Ctrl+Q can precede the first frame carrying a turn id. Match
      // the same clock as the abort command until we learn that id.
      if (stopped.turnId && event.streamTurnId) {
        if (event.streamTurnId === stopped.turnId) return true;
      } else if (stopped.startedAt === event.startedAt || (stopped.startedAt === null
          && !(state.convId === event.convId && state.pendingAI?.metadata?.startedAt === event.startedAt))) {
        stopped.startedAt = event.startedAt;
        stopped.turnId ??= event.streamTurnId;
        return true;
      }
      state.pendingLocalInterrupt = null;
      releaseLocalStop(state, stopped.convId);
      return false;
    case "block_start":
    case "text_chunk":
    case "thinking_chunk":
    case "streaming_sync":
    case "tool_call":
    case "tool_result":
    case "tokens_update":
    case "context_update":
    case "message_complete":
    case "stream_retry":
      return true;
    default:
      return false;
  }
}
