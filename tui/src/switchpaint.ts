import type { RenderState } from "./state";

export interface SwitchPaint {
  convId: string;
  reqId: string;
  input: "keyboard" | "mouse";
  startedAt: number;
  copy: "current" | "stale" | "prefetched" | "none" | "local";
  loaded?: boolean;
}

type Reply = { type: "conversation_loaded" | "error"; convId?: string; reqId?: string };

export function switchReply(pending: SwitchPaint, event: Reply): SwitchPaint | null {
  if (pending.reqId === event.reqId) {
    if (event.type === "error") return null;
    if (pending.convId === event.convId) pending.loaded = true;
  }
  return pending;
}

export function switchFrame(
  pending: SwitchPaint,
  state: Pick<RenderState, "conversationOpenRequest" | "convId" | "conversationLoading">,
  previewMessages: number | undefined,
  profiling: boolean,
): "paint" | "discard" | "wait" {
  if (profiling) {
    const open = state.conversationOpenRequest;
    if (open?.reqId !== pending.reqId || open.convId !== pending.convId) return "discard";
    // The local request frame still shows the outgoing page, even on a
    // same-chat reopen. An uncached remote request can show a preview first.
    if (!pending.loaded && (pending.copy === "local" || pending.copy === "none") && !previewMessages) return "wait";
  }
  if (state.convId !== pending.convId) return "discard";
  return state.conversationLoading?.convId === state.convId && !previewMessages ? "wait" : "paint";
}
