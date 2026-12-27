import { randomUUID } from "node:crypto";
import type { RenderState } from "../state";
import { focusPrompt, pushSystemMessage } from "../state";
import { clearPrompt } from "../promptstate";
import { appendStartingBtwFollowup, createStartingBtw } from "./state";

export interface BtwDaemonActions {
  pendingBtwQuestion?(convId: string): { sessionId: string; turnId: string } | undefined;
  startBtw(convId: string, sessionId: string, query: string, startedAt: number): void;
  followupBtw(convId: string, sessionId: string, turnId: string, query: string, startedAt: number, expectedTurnId?: string): void;
  closeBtw(convId: string, sessionId?: string, expectedTurnId?: string): void;
}

/** Start a panel, or append a follow-up when that conversation already owns one. */
export function startBtwSession(
  state: RenderState,
  daemon: BtwDaemonActions,
  query: string,
  createSessionId: () => string = randomUUID,
  now: () => number = Date.now,
): void {
  if (!state.convId) return;
  // A peer or rollback snapshot may hide an unconfirmed local question.
  // Keep its replay slot and the newly typed question until it settles.
  if (daemon.pendingBtwQuestion?.(state.convId)) {
    pushSystemMessage(state, "Waiting for the previous /btw question to be confirmed.", "muted");
    return;
  }
  clearPrompt(state);
  const startedAt = now();
  if (state.btw?.sourceConvId === state.convId) {
    const turnId = createSessionId();
    const sessionId = state.btw.sessionId;
    const expectedTurnId = state.btw.turns.at(-1)?.id ?? sessionId;
    appendStartingBtwFollowup(state.btw, turnId, query, startedAt);
    daemon.followupBtw(state.convId, sessionId, turnId, query, startedAt, expectedTurnId);
    return;
  }
  const sessionId = createSessionId();
  state.btw = createStartingBtw(
    state.convId,
    sessionId,
    query,
    state.provider,
    state.model,
    startedAt,
  );
  daemon.startBtw(state.convId, sessionId, query, startedAt);
}

/** Close optimistically; the replay layer retains the mutation until settlement. */
export function closeBtwSession(state: RenderState, daemon: BtwDaemonActions): void {
  const session = state.btw;
  if (!session) return;
  const pending = daemon.pendingBtwQuestion?.(session.sourceConvId);
  if (pending && (pending.sessionId !== session.sessionId || pending.turnId !== session.turns.at(-1)?.id)) {
    pushSystemMessage(state, "Waiting for the previous /btw question to be confirmed.", "muted");
    return;
  }
  if (state.chatFocus === "btw") focusPrompt(state);
  state.btw = null;
  daemon.closeBtw(session.sourceConvId, session.sessionId, session.turns.at(-1)?.id ?? session.sessionId);
}

/** A refused aside may arrive after another question or a switch to a
 * different chat. Keep the command intact for editing in its own chat. */
export function keepRefusedBtw(state: RenderState, convId: string, query: string): void {
  state.keptDrafts.set({ role: "user", text: `/btw ${query}`, metadata: null }, convId);
}
