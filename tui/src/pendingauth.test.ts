import { expect, test } from "bun:test";
import { confirmEditMessage, openEditMessageModal } from "./editmessage";
import { handleEvent } from "./events";
import { beginOptimisticConversation, beginConversationLoad } from "./events/conversations";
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

test("Ctrl-W recalls a waiting message without unwinding or sending it later", () => {
  const state = createInitialState();
  state.convId = "chat";
  const echo = wait(state, "for later");
  echo.images = [{ mediaType: "image/png", base64: "QQ==", sizeBytes: 1 }];
  const quote = { id: "first", author: "agent" as const, at: 1, excerpt: "question" };
  echo.metadata!.replyTo = quote;
  openEditMessageModal(state);
  expect(confirmEditMessage(state).action).toBe("edit_waiting");
  expect(state.inputBuffer).toBe("for later");
  expect(state.pendingImages).toEqual(echo.images);
  expect(state.replyTarget?.quote).toEqual(quote);
  expect(state.messages).not.toContain(echo);
  state.authByProvider[state.provider] = true;
  expect(takePendingAuthSend(state, false)).toBeNull();
});

test("sign-in while Ctrl-W is open invalidates the waiting message selection", () => {
  const state = createInitialState();
  state.convId = "chat";
  state.inputBuffer = "new";
  wait(state, "for later");
  openEditMessageModal(state);
  state.authByProvider[state.provider] = true;
  takePendingAuthSend(state, false);
  expect(confirmEditMessage(state).action).toBe("stale_message");
  expect(state.inputBuffer).toBe("new");
});

test("a local sign-in wait does not add to stored rewind indices", () => {
  const state = createInitialState();
  state.convId = "chat";
  state.historyStartUserIndex = 8;
  wait(state, "for later");
  state.messages.push({ role: "user", text: "from a peer", metadata: createMessageMetadata(43, state.model) });
  openEditMessageModal(state);
  expect(confirmEditMessage(state)).toMatchObject({ action: "edit_sent", userMessageIndex: 8 });
});

test("a refused draft creation keeps held follow-ups recoverable without sending them elsewhere", () => {
  const state = createInitialState();
  const first = wait(state, "first");
  const second = wait(state, "follow-up");
  second.images = [{ mediaType: "image/png", base64: "QQ==", sizeBytes: 1 }];
  state.authByProvider[state.provider] = true;
  takePendingAuthSend(state, false);
  bindWaitingDraft(state, "created");
  beginOptimisticConversation(state, { firstPrompt: first, convId: "created", folderId: null, title: "pending", provider: state.provider,
    model: state.model, effort: state.effort, fastMode: state.fastMode });
  handleEvent({ type: "error", convId: "created", message: "creation refused" }, state, daemon);
  expect(state.convId).toBeNull();
  expect(takePendingAuthSend(state, false)).toBeNull();
  expect(takeSignedInBackgroundDraft(state)).toBeNull();
  openEditMessageModal(state);
  expect(confirmEditMessage(state).action).toBe("edit_waiting");
  expect(state.inputBuffer).toBe("follow-up");
  expect(state.pendingImages).toEqual(second.images);
  expect(state.pendingAuthQueue).toEqual([]);
  openEditMessageModal(state);
  expect(state.editMessagePrompt?.items.map(item => item.text)).toEqual(["first"]);
  state.convId = "elsewhere";
  expect(confirmEditMessage(state).action).toBe("stale_message");
  expect(state.inputBuffer).toBe("follow-up");
  openEditMessageModal(state);
  expect(state.editMessagePrompt).toBeNull();
  state.convId = null;
  openEditMessageModal(state);
  expect(confirmEditMessage(state).action).toBe("edit_waiting");
  expect(state.inputBuffer).toBe("first");
  expect(state.keptDrafts.size).toBe(0);
});
