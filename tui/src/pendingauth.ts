/**
 * Messages he sent while the chosen provider isn't signed in. The bubble stays
 * where he sent it, labelled as waiting, and goes from there once he signs in
 * or switches to a signed-in model (docs/owner-chat.md).
 */

import type { Message, ProviderId, UserMessage } from "./messages";
import { availableProviders } from "./providerselection";
import { isActiveConversationLoading, isProvisionalStale, isStreaming, modelSupportsImages, pushSystemMessage, type AuthQueuedMessage, type RenderState } from "./state";

type AuthState = Pick<RenderState, "provider" | "hasChosenProvider" | "authByProvider" | "pendingAuthQueue" | "providerRegistry" | "convId" | "messages">;

/** The chosen provider, the one whose sign-in sends it; otherwise every one not signed in. */
export function loginRequiredProviders(state: AuthState): ProviderId[] {
  if (state.hasChosenProvider) return [state.provider];
  return availableProviders(state).filter((provider) => !state.authByProvider[provider]);
}

export function loginRequiredNotice(state: AuthState): string {
  const waiting = state.pendingAuthQueue.filter(entry => here(state, entry)).length;
  return [
    state.hasChosenProvider ? `${state.provider} isn't signed in.` : "Not signed in.",
    waiting === 0 ? "Sign in with:" : waiting === 1 ? "Sign in to send it:" : "Sign in to send them:",
    ...loginRequiredProviders(state).map((provider) => `  /login ${provider}`),
  ].join("\n");
}

const notices = new WeakSet<Message>();

/** Says what to sign in to; it goes once nothing waits on it. */
export function showLoginRequired(state: RenderState): void {
  dropLoginRequiredNotices(state);
  pushSystemMessage(state, loginRequiredNotice(state));
  const list = isStreaming(state) ? state.streamingTailMessages : state.messages;
  const notice = list.at(-1);
  if (notice) notices.add(notice);
}

function dropLoginRequiredNotices(state: RenderState): void {
  state.messages = state.messages.filter((message) => !notices.has(message));
  state.streamingTailMessages = state.streamingTailMessages.filter((message) => !notices.has(message));
}

export function isPendingAuthEcho(state: Pick<RenderState, "pendingAuthQueue">, message: UserMessage): boolean {
  return state.pendingAuthQueue?.some(queued => queued.echo === message) ?? false;
}

function here(state: AuthState, entry: AuthQueuedMessage): boolean {
  return entry.convId === state.convId && (entry.convId !== null || state.messages.includes(entry.echo));
}

/** Store the bubble itself. Another user message can share its millisecond. */
export function waitForSignIn(state: RenderState, echo: UserMessage): void {
  const convId = state.convId;
  const draft = convId ? undefined : state.pendingAuthQueue.find(entry => here(state, entry))?.draft ?? {
    provider: state.provider, model: state.model, effort: state.effort, fastMode: state.fastMode, folderId: state.draftFolderId,
  };
  state.pendingAuthQueue.push({ convId, echo, draft });
  if (!state.messages.includes(echo)) state.messages.push(echo);
}

/** The message has not reached the daemon. Only its own pending bubble can recall it. */
export function recallWaitingMessage(state: RenderState, echo: UserMessage): boolean {
  const at = state.pendingAuthQueue.findIndex(entry => entry.echo === echo && here(state, entry));
  const row = state.messages.indexOf(echo);
  if (at < 0 || row < 0) return false;
  state.pendingAuthQueue.splice(at, 1);
  state.messages.splice(row, 1);
  dropLoginRequiredNotices(state);
  if (state.pendingAuthQueue.some(entry => here(state, entry))) showLoginRequired(state);
  return true;
}

/** The reserved chat never existed. Neither auto-send its waiting
 * follow-ups on a later sign-in nor strand them under its unused id. */
export function keepRefusedDraft(state: RenderState, convId: string, first?: UserMessage): boolean {
  // A queue refusal can arrive on either side of the creation refusal.
  // Keep the queue id until its own result, even across a reconnect.
  for (const [draft, id] of state.keptDrafts) {
    if (id === convId) state.keptDrafts.set(draft, null);
  }
  for (const queued of state.queuedMessages) {
    if (queued.optimistic && queued.convId === convId) queued.creationRefused = true;
  }
  const held = state.pendingAuthQueue.filter(entry => entry.convId === convId);
  if (!first && !held.length) return false;
  if (first) state.keptDrafts.set(first, null);
  for (const entry of held) state.keptDrafts.set(entry.echo, null);
  if (held.length) {
    state.pendingAuthQueue = state.pendingAuthQueue.filter(entry => entry.convId !== convId);
    if (convId === state.convId) dropLoginRequiredNotices(state);
  }
  return true;
}

/** Once a blank chat is created, its other waiting messages belong there. */
export function bindWaitingDraft(state: RenderState, convId: string, draft?: AuthQueuedMessage["draft"]): void {
  for (const entry of state.pendingAuthQueue) {
    if (!entry.draft || (draft ? entry.draft !== draft : !here(state, entry))) continue;
    entry.convId = convId;
    delete entry.draft;
  }
}

/** The user left this blank chat before sign-in. Only its own provider
 * can release it, and it still starts a separate chat in its own folder. */
export function takeSignedInBackgroundDraft(state: RenderState) {
  const index = state.pendingAuthQueue.findIndex(entry => entry.draft && !here(state, entry)
    && state.authByProvider[entry.draft.provider]
    && (!entry.echo.images?.length || modelSupportsImages(state, entry.draft.provider, entry.draft.model)));
  if (index < 0) return null;
  const [entry] = state.pendingAuthQueue.splice(index, 1);
  return { draft: entry.draft!, echo: entry.echo };
}

/** Reattach only this chat's waiting echoes after its history reloads.
 * A model change in some other chat must never release them there. */
export function takePendingAuthSend(state: RenderState, streaming: boolean): { echo: UserMessage } | null {
  if (!state.pendingAuthQueue.length || isActiveConversationLoading(state) || isProvisionalStale(state)) return null;
  const index = state.pendingAuthQueue.findIndex(entry => here(state, entry));
  if (index < 0) return null;
  let restored = false;
  for (const entry of state.pendingAuthQueue) {
    if (entry.convId !== null && here(state, entry) && !state.messages.includes(entry.echo)) {
      state.messages.push(entry.echo);
      restored = true;
    }
  }
  if (!state.authByProvider[state.provider]) {
    if (restored) showLoginRequired(state);
    return null;
  }
  if (streaming) return null;
  const { echo } = state.pendingAuthQueue[index];
  if (echo.images?.length && !modelSupportsImages(state)) return null;
  state.pendingAuthQueue.splice(index, 1);
  if (!state.pendingAuthQueue.some(entry => here(state, entry))) dropLoginRequiredNotices(state);
  return { echo };
}
