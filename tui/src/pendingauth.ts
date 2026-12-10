/**
 * Messages he sent while the chosen provider isn't signed in. The bubble stays
 * where he sent it, labelled as waiting, and goes from there once he signs in
 * or switches to a signed-in model (docs/owner-chat.md).
 */

import type { ImageAttachment, Message, ProviderId, UserMessage } from "./messages";
import { availableProviders } from "./providerselection";
import { isStreaming, pushSystemMessage, type RenderState } from "./state";

type AuthState = Pick<RenderState, "provider" | "hasChosenProvider" | "authByProvider" | "pendingAuthQueue" | "providerRegistry">;

/** The chosen provider, the one whose sign-in sends it; otherwise every one not signed in. */
export function loginRequiredProviders(state: AuthState): ProviderId[] {
  if (state.hasChosenProvider) return [state.provider];
  return availableProviders(state).filter((provider) => !state.authByProvider[provider]);
}

export function loginRequiredNotice(state: AuthState): string {
  const waiting = state.pendingAuthQueue.length;
  return [
    state.hasChosenProvider ? `${state.provider} isn't signed in.` : "Not signed in.",
    waiting === 0 ? "Sign in with:" : waiting === 1 ? "Sign in to send it:" : "Sign in to send them:",
    ...loginRequiredProviders(state).map((provider) => `  /login ${provider}`),
  ].join("\n");
}

const notices = new WeakSet<Message>();

/** Says what to sign in to; it goes once nothing waits on it. */
export function showLoginRequired(state: RenderState): void {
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
  const startedAt = message.metadata?.startedAt;
  return typeof startedAt === "number"
    && (state.pendingAuthQueue ?? []).some((queued) => queued.echoStartedAt === startedAt);
}

export interface PendingAuthSend {
  text: string;
  images?: ImageAttachment[];
  /** The bubble shown when he sent it; it goes from where it is. */
  echo?: UserMessage;
}

/** The next waiting message, once the provider is signed in and nothing is streaming. */
export function takePendingAuthSend(state: RenderState, streaming: boolean): PendingAuthSend | null {
  if (state.pendingAuthQueue.length === 0 || streaming) return null;
  if (!state.authByProvider[state.provider]) return null;
  const next = state.pendingAuthQueue.shift();
  if (!next) return null;
  if (state.pendingAuthQueue.length === 0) dropLoginRequiredNotices(state);
  const echo = state.messages.find((message): message is UserMessage => (
    message.role === "user" && message.metadata?.startedAt === next.echoStartedAt
  ));
  return { text: next.text, images: next.images, echo };
}
