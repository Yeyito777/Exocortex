/**
 * The chat's "new message below" row (docs/owner-chat.md): while he reads
 * further up, each message to him that lands below (a reply, a sent message,
 * an error ending his turn) is counted, and one accent row at the bottom of the history pane says so:
 * `↓ 1 new message`. It goes when he reaches the bottom.
 */

import { chatPingsFor } from "./ping";
import { chatViewActive, type RenderState } from "./state";
import { theme } from "./theme";
import { termWidth } from "./textwidth";

export interface ChatNewBelow {
  convId: string;
  count: number;
}

/**
 * A conversation_updated: count it when it brings him a message he can't see:
 * the same events that ping, `unanswered` being his turn that ended in an
 * error instead of a reply (ping.ts chatUnansweredPingDue).
 */
export function noteChatMessageBelow(
  state: RenderState,
  event: { summary: { id: string; ownerChat?: true }; ownerReply?: boolean; ownerMessage?: boolean },
  unanswered = false,
): void {
  if (event.ownerReply !== true && event.ownerMessage !== true && !unanswered) return;
  if (event.summary.id !== state.convId || !chatPingsFor(event.summary, state) || state.scrollOffset <= 0) return;
  // A reply too tall for the pane is opened at its start: he is reading it.
  const placed = state.conversationScroll.finalResponseViewport;
  if (placed?.mode === "anchored" && placed.convId === state.convId && placed.lastScrollOffset === state.scrollOffset) return;
  const count = state.chatNewBelow?.convId === state.convId ? state.chatNewBelow.count : 0;
  state.chatNewBelow = { convId: event.summary.id, count: count + 1 };
}

/** The row to draw over the bottom of the history pane, or null. Clears the count at the bottom. */
export function chatNewBelowRow(state: RenderState, width: number): string | null {
  const below = state.chatNewBelow;
  if (!below) return null;
  if (below.convId !== state.convId || state.scrollOffset <= 0) {
    state.chatNewBelow = null;
    return null;
  }
  if (!chatViewActive(state)) return null;
  const label = `↓ ${below.count} new message${below.count === 1 ? "" : "s"}`;
  const left = Math.max(0, Math.floor((width - termWidth(label)) / 2));
  const right = Math.max(0, width - left - termWidth(label));
  return `${" ".repeat(left)}${theme.accent}${label}${theme.reset}${" ".repeat(right)}`;
}
