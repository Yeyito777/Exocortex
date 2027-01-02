/**
 * The chat's "new message below" label (docs/owner-chat.md): while he reads
 * further up, messages sent to him below are counted on the line above the
 * prompt, which covers no text: `── ↓ 1 new message ──`. It goes when he
 * reaches the bottom.
 */

import { chatPingsFor } from "./ping";
import { chatViewActive, type RenderState } from "./state";

export interface ChatNewBelow {
  convId: string;
  count: number;
}

/** Count only the update accompanying a send, never a turn status or a repeated unread count. */
export function noteChatMessageBelow(
  state: RenderState,
  event: { summary: { id: string; ownerChat?: true }; ownerMessage?: boolean },
): void {
  if (event.ownerMessage !== true) return;
  if (event.summary.id !== state.convId || !chatPingsFor(event.summary, state) || state.scrollOffset <= 0) return;
  // A reply too tall for the pane is opened at its start: he is reading it.
  const placed = state.conversationScroll.finalResponseViewport;
  if (placed?.mode === "anchored" && placed.convId === state.convId && placed.lastScrollOffset === state.scrollOffset) return;
  const count = state.chatNewBelow?.convId === state.convId ? state.chatNewBelow.count : 0;
  state.chatNewBelow = { convId: event.summary.id, count: count + 1 };
}

/** The label for the prompt separator, or null. Clears the count at the bottom. */
export function chatNewBelowLabel(state: RenderState): string | null {
  const below = state.chatNewBelow;
  if (!below) return null;
  if (below.convId !== state.convId || state.scrollOffset <= 0) {
    state.chatNewBelow = null;
    return null;
  }
  if (!chatViewActive(state)) return null;
  return `↓ ${below.count} new message${below.count === 1 ? "" : "s"}`;
}
