import { createConversationScrollState } from "./conversationscroll/types";
import { pushDisplayEntries } from "./events/display";
import type { Message } from "./messages";
import type { ChatPreviewEvent } from "./protocol";
import { chatViewActive, isActiveConversationLoading, type RenderState } from "./state";

function awaitingChat(state: RenderState, reqId: string): boolean {
  const open = state.conversationOpenRequest;
  return isActiveConversationLoading(state) && open?.convId === state.convId && open?.reqId === reqId
    && chatViewActive(state) && !state.messages.length && !state.pendingAI && !state.scrollOffset;
}

export function acceptChatPreview(state: RenderState, event: ChatPreviewEvent): boolean {
  if (state.convId !== event.convId || !awaitingChat(state, event.reqId)) return false;
  const messages: Message[] = [];
  pushDisplayEntries({ messages }, event.entries);
  state.conversationLoading!.preview = {
    reqId: event.reqId, messages, hasOlder: event.hasOlderHistory,
    pendingAI: event.pendingMetadata === undefined ? null : { role: "assistant", blocks: [], metadata: event.pendingMetadata },
  };
  return true;
}

/** Only the next frame uses the picture. Loading and the real transcript remain untouched. */
export function currentChatPreview(state: RenderState): RenderState | null {
  const preview = state.conversationLoading?.preview;
  if (!preview || !awaitingChat(state, preview.reqId)) return null;
  return {
    ...state, messages: preview.messages, pendingAI: preview.pendingAI, conversationLoading: null,
    conversationScroll: createConversationScrollState(), historyCursor: { ...state.historyCursor },
    layout: { ...state.layout }, historyHasOlder: preview.hasOlder, historyStartIndex: preview.hasOlder ? 1 : 0,
  };
}
