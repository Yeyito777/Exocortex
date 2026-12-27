import { expect, test } from "bun:test";
import { beginConversationLoad } from "./events/conversations";
import type { DaemonActions } from "./events/types";
import { createMessageMetadata, type UserMessage } from "./messages";
import { bindWaitingDraft, isPendingAuthEcho, takePendingAuthSend, takeSignedInBackgroundDraft, waitForSignIn } from "./pendingauth";
import { createInitialState, type RenderState } from "./state";

const daemon: DaemonActions = { subscribe() {}, unsubscribe() {}, sendMessage() {}, setSystemInstructions() {}, loadToolOutputs() {} };

function wait(state: RenderState, text: string) {
  const echo: UserMessage = { role: "user", text, metadata: createMessageMetadata(42, state.model) };
  waitForSignIn(state, echo);
  return echo;
}

test("opening a signed-in conversation cannot send another chat's waiting message", () => {
  const state = createInitialState();
  state.convId = "original";
  const first = wait(state, "for the original");
  beginConversationLoad(state, "other", daemon);
  state.authByProvider[state.provider] = true;
  state.conversationLoading = null;
  expect(takePendingAuthSend(state, false)).toBeNull();
  const second = wait(state, "for other");
  expect(takePendingAuthSend(state, false)?.echo).toBe(second);
  beginConversationLoad(state, "original", daemon);
  expect(takePendingAuthSend(state, false)).toBeNull();
  state.conversationLoading = null;
  expect(takePendingAuthSend(state, false)?.echo).toBe(first);
  expect(state.messages).toContain(first);
  expect(takePendingAuthSend(state, false)).toBeNull();
});

test("a waiting sign-in never adopts a same-millisecond user message", () => {
  const state = createInitialState();
  state.convId = "chat";
  const peer: UserMessage = { role: "user", text: "peer", metadata: createMessageMetadata(42, state.model) };
  state.messages.push(peer);
  const local = wait(state, "mine");
  expect(isPendingAuthEcho(state, peer)).toBe(false);
  state.authByProvider[state.provider] = true;
  expect(takePendingAuthSend(state, false)?.echo).toBe(local);
});

test("two waiting messages from a draft stay together after leaving it", () => {
  const state = createInitialState();
  state.provider = "anthropic";
  state.draftFolderId = "folder";
  const first = wait(state, "draft one");
  const second = wait(state, "draft two");
  beginConversationLoad(state, "other", daemon);
  state.provider = "openai";
  state.authByProvider.openai = true;
  state.conversationLoading = null;
  expect(takePendingAuthSend(state, false)).toBeNull();
  expect(takeSignedInBackgroundDraft(state)).toBeNull();
  state.authByProvider.anthropic = true;
  const left = takeSignedInBackgroundDraft(state)!;
  expect(left.echo).toBe(first);
  expect(left.draft).toMatchObject({ provider: "anthropic", folderId: "folder" });
  bindWaitingDraft(state, "created", left.draft);
  expect(takeSignedInBackgroundDraft(state)).toBeNull();
  expect(takePendingAuthSend(state, false)).toBeNull();
  state.convId = "created";
  expect(takePendingAuthSend(state, false)?.echo).toBe(second);
});

test("creating a draft on sign-in keeps its next message out of any other chat", () => {
  const state = createInitialState();
  const first = wait(state, "draft one");
  const second = wait(state, "draft two");
  state.authByProvider[state.provider] = true;
  expect(takePendingAuthSend(state, false)?.echo).toBe(first);
  bindWaitingDraft(state, "created");
  state.convId = "created";
  expect(takeSignedInBackgroundDraft(state)).toBeNull();
  expect(takePendingAuthSend(state, false)?.echo).toBe(second);
});

test("a waiting photo survives a text-only model until images are supported", () => {
  const state = createInitialState();
  state.convId = "chat";
  const photo = wait(state, "look");
  photo.images = [{ mediaType: "image/png", base64: "QQ==", sizeBytes: 1 }];
  state.providerRegistry = [{ id: state.provider, label: "test", defaultModel: state.model, allowsCustomModels: false,
    supportsFastMode: false, models: [{ id: state.model, label: "test", supportsImages: false, maxContext: 1024,
      supportedEfforts: [], defaultEffort: state.effort }] }];
  state.authByProvider[state.provider] = true;
  expect(takePendingAuthSend(state, false)).toBeNull();
  expect(isPendingAuthEcho(state, photo)).toBe(true);
  state.providerRegistry[0].models[0].supportsImages = true;
  expect(takePendingAuthSend(state, false)?.echo).toBe(photo);
});
