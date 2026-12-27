import { describe, expect, test } from "bun:test";
import { queueContentHash } from "@exocortex/shared/history-delta";
import { takeReplyTarget } from "./chatreply";
import {
  applyConversationUnwound,
  applyOptimisticEditMessageUnwind,
  classifyPendingEditMessageUnwindEvent,
  confirmEditMessage,
  editMessageItemIndexAtMouse,
  openEditMessageModal,
} from "./editmessage";
import { chatMessageId, createMessageMetadata, createPendingAI, type ImageAttachment, type UserMessage } from "./messages";
import { createInitialState, noteConversationOpenRequest } from "./state";
import { handleEvent, type DaemonActions } from "./events";
import { handleFocusedKey } from "./focus";
import { beginConversationLoad } from "./events/conversations";
import type { Event } from "./protocol";

describe("edit message modal", () => {
  const quote = { id: "quote", author: "agent" as const, excerpt: "Earlier question", at: 20 };
  const unrelated = { id: "other", author: "owner" as const, excerpt: "A newer draft", at: 99 };

  test("Ctrl-W restores the sent message's reply instead of sending it to the draft's target", () => {
    const state = createInitialState();
    state.convId = "chat";
    state.replyTarget = { convId: "chat", quote: unrelated };
    state.messages.push({ role: "user", text: "yes", metadata: { ...createMessageMetadata(42, state.model), replyTo: quote } });
    openEditMessageModal(state);
    expect(confirmEditMessage(state).action).toBe("edit_sent");
    expect(takeReplyTarget(state)).toEqual(quote);
  });

  test("Ctrl-W clears an unrelated reply when editing a plain message", () => {
    const state = createInitialState();
    state.convId = "chat";
    state.replyTarget = { convId: "chat", quote: unrelated };
    state.messages.push({ role: "user", text: "plain", metadata: null });
    openEditMessageModal(state);
    confirmEditMessage(state);
    expect(takeReplyTarget(state)).toBeUndefined();
  });

  test("Ctrl-W restores a queued reply even before the target's history page loads", () => {
    const state = createInitialState();
    state.convId = "chat";
    state.queuedMessages.push({ id: "q", convId: "chat", text: "yes", timing: "steer", replyTo: quote.id });
    openEditMessageModal(state);
    expect(confirmEditMessage(state).action).toBe("edit_queued");
    expect(takeReplyTarget(state)?.id).toBe(quote.id);
  });

  test("Ctrl-W resolves a queued target from this chat only", () => {
    const state = createInitialState();
    state.convId = "chat";
    const id = chatMessageId("target");
    state.messages.push({ role: "user", text: "this chat", metadata: { ...createMessageMetadata(42, state.model), messageId: id } });
    state.queuedMessages.push(
      { id: "target", convId: "other", text: "another chat", timing: "steer" },
      { id: "q", convId: "chat", text: "answer", timing: "steer", replyTo: id },
    );
    openEditMessageModal(state);
    confirmEditMessage(state);
    expect(takeReplyTarget(state)).toMatchObject({ id, excerpt: "this chat" });
  });

  test("a changed queued reply target cannot replace the current draft", () => {
    const state = createInitialState();
    state.convId = "chat";
    state.inputBuffer = "keep";
    state.replyTarget = { convId: "chat", quote: unrelated };
    const queued = { id: "q", convId: "chat", text: "yes", timing: "next-turn" as const, replyTo: quote.id };
    state.queuedMessages.push(queued);
    openEditMessageModal(state);
    state.queuedMessages = [{ ...queued, replyTo: "newer" }];
    expect(confirmEditMessage(state).action).toBe("stale_queue");
    expect(state.inputBuffer).toBe("keep");
    expect(takeReplyTarget(state)).toEqual(unrelated);
  });
  test("does not offer compact history whose image payload is unavailable", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.messages = [
      {
        role: "user",
        text: "old image prompt",
        images: [{ mediaType: "image/png", base64: "", sizeBytes: 123 }],
        metadata: null,
      },
      { role: "user", text: "editable text prompt", metadata: null },
    ];

    openEditMessageModal(state);

    expect(state.editMessagePrompt?.items.map((item) => item.text)).toEqual(["editable text prompt"]);
  });

  test("uses the absolute user index of a paged history window", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.historyStartUserIndex = 12;
    state.messages = [{ role: "user", text: "loaded later turn", metadata: null }];

    openEditMessageModal(state);

    expect(state.editMessagePrompt?.items[0]?.userMessageIndex).toBe(12);
  });

  test("Ctrl-W can edit a local pending voice message before a conversation exists", () => {
    const state = createInitialState();
    state.convId = null;
    const message: UserMessage = {
      role: "user",
      text: "⠋ Transcribing…",
      metadata: null,
    };
    state.messages.push(message);
    state.voiceMessage = { message, phase: "transcribing", frameIndex: 0 };

    openEditMessageModal(state);

    expect(state.editMessagePrompt?.items).toHaveLength(1);
    expect(state.editMessagePrompt?.items[0]).toMatchObject({
      text: "⠋ Transcribing…",
      isQueued: false,
      message,
    });
  });

  test("Ctrl-W includes a submitted voice echo even if it is not in canonical messages", () => {
    const state = createInitialState();
    state.convId = "conv-voice";
    const message: UserMessage = {
      role: "user",
      text: "draft ⠙ Transcribing…",
      metadata: null,
    };
    state.voiceMessage = { message, phase: "transcribing", frameIndex: 1 };

    openEditMessageModal(state);

    expect(state.editMessagePrompt?.items).toHaveLength(1);
    expect(state.editMessagePrompt?.items[0]).toMatchObject({
      text: "draft ⠙ Transcribing…",
      isQueued: false,
      message,
    });
  });

  test("Ctrl-W canonicalizes stale pending voice echo objects to the live voice message", () => {
    const state = createInitialState();
    state.convId = "conv-voice";
    const liveMessage: UserMessage = {
      role: "user",
      text: "draft ⠙ Transcribing…",
      metadata: { startedAt: 42, endedAt: null, tokens: 0, model: state.model },
    };
    const staleEcho: UserMessage = {
      role: "user",
      text: "draft ⠋ Transcribing…",
      metadata: { startedAt: 42, endedAt: null, tokens: 0, model: state.model },
    };
    state.messages.push(staleEcho);
    state.voiceMessage = { message: liveMessage, phase: "transcribing", frameIndex: 1 };

    openEditMessageModal(state);

    expect(state.editMessagePrompt?.items).toHaveLength(1);
    expect(state.editMessagePrompt?.items[0]?.message).toBe(liveMessage);
    expect(state.editMessagePrompt?.items[0]?.sourceMessage).toBe(staleEcho);
    expect(state.editMessagePrompt?.items[0]?.text).toBe(liveMessage.text);
  });

  test("Ctrl-W does not duplicate a queued pending voice echo", () => {
    const state = createInitialState();
    state.convId = "conv-voice";
    const message: UserMessage = {
      role: "user",
      text: "queued ⠹ Transcribing…",
      metadata: null,
    };
    const queuedMessage = {
      convId: state.convId,
      text: message.text,
      timing: "message-end" as const,
    };
    state.voiceMessage = { message, phase: "transcribing", frameIndex: 2 };
    state.queuedMessages.push(queuedMessage);

    openEditMessageModal(state);

    expect(state.editMessagePrompt?.items).toHaveLength(1);
    expect(state.editMessagePrompt?.items[0]).toMatchObject({
      text: "queued ⠹ Transcribing…",
      isQueued: true,
      queuedMessage,
    });
  });

  test("Ctrl-W includes queued new-conversation messages in draft chats", () => {
    const state = createInitialState();
    const queuedMessage = {
      convId: "reserved-conv",
      text: "start this later",
      timing: "message-end" as const,
      source: "global-idle" as const,
      target: "new-conversation" as const,
    };
    state.pendingQueuedDraftConvId = "reserved-conv";
    state.queuedMessages.push(queuedMessage);

    openEditMessageModal(state);

    expect(state.editMessagePrompt?.items).toHaveLength(1);
    expect(state.editMessagePrompt?.items[0]).toMatchObject({
      text: "start this later",
      isQueued: true,
      queuedMessage,
    });
  });

  test("Ctrl-W resolves the current queue object after a refresh", () => {
    const state = createInitialState();
    state.convId = "c";
    const images = [{ mediaType: "image/png" as const, base64: "QQ==", sizeBytes: 1 }];
    const queued = { id: "q", convId: "c", text: "edit me", timing: "next-turn" as const, images };
    state.queuedMessages = [queued];
    openEditMessageModal(state);
    const refreshed = { ...queued, images: images.map(image => ({ ...image })) };
    state.queuedMessages = [refreshed];
    const result = confirmEditMessage(state);
    expect(result.action === "edit_queued" && result.queuedMessage).toBe(refreshed);
    expect(state.pendingImages).toEqual(images);
  });

  test("Ctrl-W cannot recall a delivered or replaced item over the current draft", () => {
    const image = { mediaType: "image/png" as const, base64: "QQ==", sizeBytes: 1 };
    const queued = { id: "q", convId: "c", text: "edit me", timing: "next-turn" as const, images: [image] };
    for (const replacement of [
      [], [{ ...queued, id: "other" }], [{ ...queued, text: "new" }],
      [{ ...queued, timing: "message-end" as const }],
      [{ ...queued, images: [{ ...image, base64: "Qg==" }] }],
    ]) {
      const state = createInitialState();
      state.inputBuffer = "draft";
      state.convId = "c";
      state.queuedMessages = [queued];
      openEditMessageModal(state);
      state.queuedMessages = replacement;
      expect(confirmEditMessage(state).action).toBe("stale_queue");
      expect(state.inputBuffer).toBe("draft");
      expect(state.pendingImages).toEqual([]);
      expect(state.editMessagePrompt).toBeNull();
    }
  });

  test("Ctrl-W groups queued entries for display but initially selects the most recently queued", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.queuedMessages.push(
      { convId: "conv-1", text: "message end first", timing: "message-end", source: "daemon" },
      { convId: "conv-1", text: "steer second", timing: "steer", source: "daemon" },
      { convId: "conv-1", text: "next turn third", timing: "next-turn", source: "daemon" },
    );

    openEditMessageModal(state);

    expect(state.editMessagePrompt?.items.map(item => item.text)).toEqual([
      "steer second",
      "next turn third",
      "message end first",
    ]);
    expect(state.editMessagePrompt?.selection).toBe(1);
  });

  test("Ctrl-W does not include queued pending-conversation messages in unrelated blank drafts", () => {
    const state = createInitialState();
    state.queuedMessages.push({
      convId: "pending-conv",
      text: "belongs elsewhere",
      timing: "message-end",
      source: "global-idle",
      target: "new-conversation",
    });

    openEditMessageModal(state);

    expect(state.editMessagePrompt).toBeNull();
  });

  test("mouse hit testing selects visible Ctrl-W edit items", () => {
    const state = createInitialState();
    state.convId = "conv-click";
    state.cols = 100;
    state.layout.chatCol = 1;
    state.layout.sepAbove = 20;
    state.layout.messageAreaHeight = 17;
    state.messages.push(
      { role: "user", text: "first", metadata: null },
      { role: "user", text: "second", metadata: null },
      { role: "user", text: "third", metadata: null },
    );

    openEditMessageModal(state);

    expect(editMessageItemIndexAtMouse(state, 50, 16)).toBe(0);
    expect(editMessageItemIndexAtMouse(state, 50, 17)).toBe(1);
    expect(editMessageItemIndexAtMouse(state, 50, 18)).toBe(2);
    expect(editMessageItemIndexAtMouse(state, 50, 15)).toBeNull();
  });

  test("hides users represented by the latest compaction while preserving daemon indices", () => {
    const state = createInitialState();
    state.messages.push(
      {
        role: "user",
        text: "locked before checkpoint",
        metadata: null,
        contextCheckpoint: { contextTokens: 300_000, editable: false },
      },
      { role: "assistant", blocks: [], metadata: null },
      {
        role: "user",
        text: "editable tail",
        metadata: null,
        contextCheckpoint: { contextTokens: 42_123, editable: true },
      },
    );

    openEditMessageModal(state);

    expect(state.editMessagePrompt?.items).toHaveLength(1);
    expect(state.editMessagePrompt?.items[0]).toMatchObject({
      text: "editable tail",
      userMessageIndex: 1,
    });
    expect(confirmEditMessage(state)).toEqual({
      action: "edit_sent",
      text: "editable tail",
      userMessageIndex: 1,
      expectedLastUser: { index: 1 }, expectedQueue: [],
    });
    expect(state.contextTokens).toBe(42_123);
  });

  test("optimistically removes the selected sent message and active tail", () => {
    const state = createInitialState();
    state.convId = "conv-optimistic";
    state.messages = [
      { role: "system_instructions", text: "Keep this", metadata: null },
      { role: "user", text: "first", metadata: null },
      { role: "assistant", blocks: [{ type: "text", text: "first answer" }], metadata: null },
      { role: "user", text: "edit me", metadata: null },
      { role: "assistant", blocks: [{ type: "text", text: "old answer" }], metadata: null },
    ];
    state.pendingAI = createPendingAI(123, state.model);
    state.pendingAI.blocks.push({ type: "text", text: "still streaming" });
    state.streamingTailMessages.push({ role: "system", text: "old tail", metadata: null });
    state.historyTotalEntries = 4;
    state.historyLoadingOlder = true;
    state.historyLoadingStartedAt = 100;
    state.historyLoadingRequestId = "old-page";
    state.scrollOffset = 20;
    state.lastStreamSeqByConv[state.convId] = 9;

    expect(applyOptimisticEditMessageUnwind(state, 1)).toBe(true);

    expect(state.messages.map((message) => message.role)).toEqual([
      "system_instructions",
      "user",
      "assistant",
    ]);
    expect(state.pendingAI).toBeNull();
    expect(state.streamingTailMessages).toEqual([]);
    expect(state.historyTotalEntries).toBe(2);
    expect(state.historyLoadingOlder).toBe(false);
    expect(state.historyLoadingStartedAt).toBeNull();
    expect(state.historyLoadingRequestId).toBeNull();
    expect(state.scrollOffset).toBe(0);
    expect(state.lastStreamSeqByConv[state.convId]).toBeUndefined();
  });

  test("uses absolute user indices for an optimistic paged-history unwind", () => {
    const state = createInitialState();
    state.historyStartIndex = 20;
    state.historyStartUserIndex = 10;
    state.historyTotalEntries = 24;
    state.historyHasOlder = true;
    state.messages = [
      { role: "user", text: "user ten", metadata: null },
      { role: "assistant", blocks: [{ type: "text", text: "answer ten" }], metadata: null },
      { role: "user", text: "user eleven", metadata: null },
      { role: "assistant", blocks: [{ type: "text", text: "answer eleven" }], metadata: null },
    ];

    expect(applyOptimisticEditMessageUnwind(state, 11)).toBe(true);
    expect(state.messages).toHaveLength(2);
    expect(state.historyTotalEntries).toBe(22);
    expect(state.historyHasOlder).toBe(true);
  });

  test("applies a canonical unwind boundary without replacing retained history", () => {
    const state = createInitialState();
    state.convId = "conv-targeted";
    state.historyStartIndex = 20;
    state.historyStartUserIndex = 10;
    state.historyTotalEntries = 24;
    state.historyHasOlder = true;
    state.messages = [
      { role: "user", text: "user ten", metadata: null },
      { role: "assistant", blocks: [{ type: "text", text: "answer ten" }], metadata: null },
      { role: "user", text: "remove me", metadata: null },
      { role: "assistant", blocks: [{ type: "text", text: "old answer" }], metadata: null },
    ];

    applyConversationUnwound(state, {
      type: "conversation_unwound",
      status: "applied",
      operationId: "op-targeted",
      convId: state.convId,
      userMessageIndex: 11,
      historyTotalEntries: 22,
      contextTokens: 1234,
      summary: {} as never,
    });

    expect(state.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(state.historyStartIndex).toBe(20);
    expect(state.historyTotalEntries).toBe(22);
    expect(state.contextTokens).toBe(1234);
    expect(state.historyHasOlder).toBe(true);
  });

  test("drops only an out-of-range loaded suffix while retaining pinned instructions", () => {
    const state = createInitialState();
    state.convId = "conv-older-boundary";
    state.historyStartIndex = 20;
    state.historyStartUserIndex = 10;
    state.historyTotalEntries = 24;
    state.messages = [
      { role: "system_instructions", text: "Keep pinned", metadata: null },
      { role: "user", text: "newer page", metadata: null },
      { role: "assistant", blocks: [{ type: "text", text: "newer answer" }], metadata: null },
    ];

    applyConversationUnwound(state, {
      type: "conversation_unwound",
      status: "applied",
      operationId: "op-older-boundary",
      convId: state.convId,
      userMessageIndex: 5,
      historyTotalEntries: 10,
      contextTokens: 500,
      summary: {} as never,
    });

    expect(state.messages).toEqual([
      { role: "system_instructions", text: "Keep pinned", metadata: null },
    ]);
    expect(state.historyStartIndex).toBe(10);
    expect(state.historyStartUserIndex).toBe(5);
    expect(state.historyHasOlder).toBe(true);
  });

  test("suppresses doomed stream events until the matching targeted unwind", () => {
    const pending = { convId: "conv-1", reqId: "unwind-1" };

    expect(classifyPendingEditMessageUnwindEvent(pending, {
      type: "system_message",
      convId: "conv-1",
      text: "✗ Interrupted",
    })).toBe("ignore");
    expect(classifyPendingEditMessageUnwindEvent(pending, {
      type: "history_updated",
      convId: "conv-1",
      entries: [],
      contextTokens: null,
      toolOutputsIncluded: false,
    })).toBe("ignore");
    expect(classifyPendingEditMessageUnwindEvent(pending, {
      type: "conversation_loaded",
      reqId: "another-load",
      convId: "conv-1",
      provider: "openai",
      model: "gpt-5.5",
      effort: "high",
      fastMode: false,
      entries: [],
      contextTokens: null,
      toolOutputsIncluded: false,
    })).toBe("ignore");
    expect(classifyPendingEditMessageUnwindEvent(pending, {
      type: "conversation_unwound",
      reqId: "unwind-1",
      status: "applied",
      operationId: "unwind-1",
      convId: "conv-1",
      userMessageIndex: 1,
      historyTotalEntries: 2,
      contextTokens: null,
      summary: {} as never,
    })).toBe("complete");
    expect(classifyPendingEditMessageUnwindEvent(pending, {
      type: "error",
      reqId: "unwind-1",
      convId: "conv-1",
      message: "Cannot unwind conversation conv-1",
    })).toBe("failed");
    expect(classifyPendingEditMessageUnwindEvent(pending, {
      type: "system_message",
      convId: "conv-2",
      text: "unrelated",
    })).toBe("unrelated");
  });

  test("re-opening the conversation during a pending unwind still loads it", () => {
    const daemon: DaemonActions = { subscribe() {}, unsubscribe() {}, sendMessage() {}, setSystemInstructions() {}, loadToolOutputs() {} };
    const state = createInitialState();
    state.convId = "conv-1";
    const pending = { convId: "conv-1", reqId: "unwind-1" };
    // Switch away and back (remote route) while the unwind is still pending.
    beginConversationLoad(state, "conv-2", daemon);
    beginConversationLoad(state, "conv-1", daemon);
    noteConversationOpenRequest(state, "conv-1", "conversation_7");
    const reload: Event = {
      type: "conversation_loaded",
      reqId: "conversation_7",
      convId: "conv-1",
      provider: "openai",
      model: "gpt-5.5",
      effort: "high",
      fastMode: false,
      entries: [
        { type: "user", text: "kept", metadata: null },
        { type: "ai", blocks: [{ type: "text", text: "kept answer" }], metadata: null },
        { type: "user", text: "edited away", metadata: null },
      ],
      historyStartIndex: 0,
      historyStartUserIndex: 0,
      historyTotalEntries: 3,
      contextTokens: null,
      toolOutputsIncluded: false,
    };

    const kind = classifyPendingEditMessageUnwindEvent(pending, reload, state.conversationOpenRequest?.reqId ?? null);
    expect(kind).toBe("unrelated");
    handleEvent(reload, state, daemon);
    expect(state.conversationLoading).toBeNull();
    expect(state.messages.map(message => message.role)).toEqual(["user", "assistant", "user"]);

    // The targeted unwind that follows trims the doomed suffix.
    handleEvent({
      type: "conversation_unwound", reqId: "unwind-1", status: "applied", operationId: "unwind-1",
      convId: "conv-1", userMessageIndex: 1, historyTotalEntries: 2, contextTokens: null,
      summary: { id: "conv-1" } as never,
    }, state, daemon);
    expect(state.messages.map(message => message.role)).toEqual(["user", "assistant"]);
  });

  test("other loads of the pending conversation are still suppressed", () => {
    const pending = { convId: "conv-1", reqId: "unwind-1" };
    expect(classifyPendingEditMessageUnwindEvent(pending, {
      type: "conversation_loaded", reqId: "stale-load", convId: "conv-1", provider: "openai",
      model: "gpt-5.5", effort: "high", fastMode: false, entries: [], contextTokens: null, toolOutputsIncluded: false,
    }, "conversation_7")).toBe("ignore");
  });
});

describe("confirming an edit replaces the draft", () => {
  const draftImage: ImageAttachment = { mediaType: "image/png", base64: "AAA", sizeBytes: 3 };

  function editing(items: Array<{ text: string; images?: ImageAttachment[] }>) {
    const state = createInitialState();
    state.sidebar.open = false;
    state.inputBuffer = "my draft";
    state.cursorPos = 8;
    state.vim.mode = "insert";
    state.undo.insertEntry = { buffer: "", cursor: 0 };
    state.pendingImages = [draftImage];
    state.messages = items.map(item => ({ role: "user", metadata: null, ...item }));
    openEditMessageModal(state);
    return state;
  }

  test.each(["unconfirmed", "replaced", "gone", "locked"])("leaves the draft alone if the selected prompt is %s", cause => {
    const state = editing([]);
    const local: UserMessage = { role: "user", text: "selected", metadata: {
      startedAt: 2, endedAt: 2, model: "gpt-5.5", tokens: 0, directSendId: "local",
    } };
    state.messages = [local];
    openEditMessageModal(state);
    if (cause === "unconfirmed") {
      state.unconfirmedSends.push({ convId: "c", startedAt: 2, message: local, sentAt: 2 });
    } else if (cause === "replaced") {
      state.messages = [{ ...local, metadata: { ...local.metadata!, directSendId: "phone" } }];
    } else if (cause === "locked") {
      state.messages = [{ ...local, contextCheckpoint: { contextTokens: 6, editable: false } }];
    } else state.messages = [];
    expect(confirmEditMessage(state).action).toBe("stale_message");
    expect(state.inputBuffer).toBe("my draft");
    expect(state.pendingImages).toEqual([draftImage]);
  });

  test.each(["appended", "replaced", "removed", "unconfirmed"])("a later prompt was %s while choosing an earlier edit", change => {
    const state = editing([]);
    const later: UserMessage = { role: "user", text: "later", metadata: {
      startedAt: 2, endedAt: 2, model: "gpt-5.5", tokens: 0, messageId: "later",
    }, unwindFingerprint: "same-content" };
    state.messages = [{ role: "user", text: "selected", metadata: null }, later];
    openEditMessageModal(state);
    state.editMessagePrompt!.selection = 0;
    if (change === "appended") state.messages.push({ ...later, text: "another device" });
    if (change === "replaced") state.messages[1] = { ...later, metadata: { ...later.metadata!, messageId: "peer" } };
    if (change === "removed") state.messages.pop();
    if (change === "unconfirmed") state.unconfirmedSends.push({ convId: "c", startedAt: 2, message: later, sentAt: 2 });
    expect(confirmEditMessage(state).action).toBe("stale_message");
    expect(state.inputBuffer).toBe("my draft");
    expect(state.pendingImages).toEqual([draftImage]);
  });

  test("reports the last reviewed prompt after a backfill and new progress", () => {
    const state = editing([]);
    state.historyStartUserIndex = 4;
    const last: UserMessage = { role: "user", text: "last", metadata: {
      startedAt: 4, endedAt: 4, model: "gpt-5.5", tokens: 0, messageId: "four",
    }, unwindFingerprint: "current" };
    state.messages = [{ role: "user", text: "selected", metadata: null }, last];
    openEditMessageModal(state);
    state.editMessagePrompt!.selection = 0;
    state.historyStartUserIndex = 3;
    state.messages.unshift({ role: "user", text: "older", metadata: null });
    state.messages.push({ role: "system", text: "local", metadata: null, localOnly: true });
    expect(confirmEditMessage(state)).toMatchObject({
      action: "edit_sent", userMessageIndex: 4,
      expectedLastUser: { index: 5, startedAt: 4, messageId: "four", fingerprint: "current" },
    });
  });

  test.each(["new", "edited", "timing", "image"])("queue change (%s) while choosing a sent prompt preserves the draft", change => {
    const state = editing([]);
    state.convId = "chat";
    state.messages = [{ role: "user", text: "selected", metadata: null }];
    const entry = { id: "one", convId: "chat", text: "reviewed", timing: "message-end" as const, images: [draftImage] };
    state.queuedMessages = [entry];
    openEditMessageModal(state);
    state.editMessagePrompt!.selection = 0;
    if (change === "new") state.queuedMessages.push({ ...entry, id: "two" });
    if (change === "edited") state.queuedMessages[0] = { ...entry, text: "edited" };
    if (change === "timing") state.queuedMessages[0] = { ...entry, timing: "next-turn" };
    if (change === "image") state.queuedMessages[0] = { ...entry, images: [{ ...draftImage, base64: "BBB" }] };
    expect(confirmEditMessage(state).action).toBe("stale_queue");
    expect(state.inputBuffer).toBe("my draft");
  });

  test("rewind includes only the reviewed queue of this chat, without retransmitting images", () => {
    const state = editing([]);
    state.convId = "chat";
    state.messages = [{ role: "user", text: "selected", metadata: null }];
    const entry = { id: "one", convId: "chat", text: "reviewed", timing: "steer" as const, images: [draftImage] };
    state.queuedMessages = [entry];
    openEditMessageModal(state);
    state.editMessagePrompt!.selection = 0;
    state.queuedMessages.push({ ...entry, convId: "other", id: "two" },
      { ...entry, id: "wake", automation: { kind: "chrono_wake" } });
    const result = confirmEditMessage(state);
    expect(result.action === "edit_sent" && result.expectedQueue).toEqual([{ id: entry.id, timing: entry.timing, content: queueContentHash(entry) }]);
  });

  test("edits the same live prompt after a backfill and uses its refreshed fingerprint", () => {
    const state = editing([]);
    state.historyStartUserIndex = 1;
    const local: UserMessage = { role: "user", text: "local", metadata: {
      startedAt: 2, endedAt: 2, model: "gpt-5.5", tokens: 0, messageId: "same",
    } };
    state.messages = [local];
    openEditMessageModal(state);
    state.historyStartUserIndex = 0;
    state.messages = [{ role: "user", text: "older", metadata: null }, { ...local, unwindFingerprint: "current" }];
    expect(confirmEditMessage(state)).toEqual({
      action: "edit_sent", text: "local", userMessageIndex: 1, expectedStartedAt: 2, targetFingerprint: "current",
      expectedLastUser: { index: 1, startedAt: 2, messageId: "same", fingerprint: "current" }, expectedQueue: [],
    });
  });

  test("drops the draft's images when the edited message has none", () => {
    const state = editing([{ text: "old msg" }]);
    confirmEditMessage(state);
    expect(state.inputBuffer).toBe("old msg");
    expect(state.pendingImages).toEqual([]);
  });

  test("attaches the edited message's own images", () => {
    const image: ImageAttachment = { mediaType: "image/jpeg", base64: "BBB", sizeBytes: 3 };
    const state = editing([{ text: "old msg", images: [image] }]);
    confirmEditMessage(state);
    expect(state.pendingImages).toEqual([image]);
  });

  test("u brings the draft back, then the typing before it", () => {
    const state = editing([{ text: "old msg" }]);
    confirmEditMessage(state);
    handleFocusedKey({ type: "char", char: "!" }, state);
    handleFocusedKey({ type: "escape" }, state);
    const undone: string[] = [];
    for (let i = 0; i < 3; i++) {
      handleFocusedKey({ type: "char", char: "u" }, state);
      undone.push(state.inputBuffer);
    }
    expect(undone).toEqual(["old msg", "my draft", ""]);
  });
});

test("a pending voice job does not replace a peer message posted at the same millisecond", () => {
  const state = createInitialState();
  state.convId = "voice";
  const live: UserMessage = { role: "user", text: "draft ⠹ Transcribing…",
    metadata: { startedAt: 42, endedAt: null, tokens: 0, model: state.model } };
  const peer: UserMessage = { role: "user", text: "another device",
    metadata: { startedAt: 42, endedAt: 42, tokens: 0, model: state.model } };
  state.messages = [peer, live];
  state.voiceMessage = { message: live, phase: "transcribing", frameIndex: 1 };
  openEditMessageModal(state);
  expect(state.editMessagePrompt?.items.map(item => item.text)).toEqual([peer.text, live.text]);
});

for (const alias of [false, true]) {
  test(`a ${alias ? "refreshed" : "live"} transcription before another prompt does not shift the rewind boundary`, () => {
    const state = createInitialState();
    state.convId = "voice";
    state.historyStartUserIndex = 13;
    const live: UserMessage = { role: "user", text: "draft ⠹ Transcribing…",
      metadata: { startedAt: 42, endedAt: null, tokens: 0, model: state.model } };
    const snapshot = alias ? { ...live, text: "draft ⠏ Transcribing…" } : live;
    const peer: UserMessage = { role: "user", text: "another device",
      metadata: { startedAt: 42, endedAt: 42, tokens: 0, model: state.model } };
    state.messages = [snapshot, peer];
    state.voiceMessage = { message: live, phase: "transcribing", frameIndex: 1 };
    openEditMessageModal(state);
    expect(confirmEditMessage(state)).toMatchObject({ action: "edit_sent", text: peer.text, userMessageIndex: 13 });
    expect(applyOptimisticEditMessageUnwind(state, 13)).toBe(true);
    expect(state.messages).toEqual([snapshot]);
    expect(state.historyTotalEntries).toBe(0);
  });
}

test("a local notice takes no history entry when immediately projecting a rewind", () => {
  const state = createInitialState();
  state.convId = "rewind";
  state.historyStartIndex = 20;
  state.historyStartUserIndex = 10;
  state.messages = [
    { role: "user", text: "first", metadata: null },
    { role: "system", text: "local", metadata: null, localOnly: true },
    { role: "system", text: "stored", metadata: null },
    { role: "user", text: "later", metadata: null },
  ];
  expect(applyOptimisticEditMessageUnwind(state, 11)).toBe(true);
  expect(state.historyTotalEntries).toBe(22);
  expect(state.messages).toHaveLength(3);
});

test("an offline bubble does not move the following peer's rewind target", () => {
  const state = createInitialState();
  state.convId = "same";
  const local = { role: "user", text: "still offline", metadata: createMessageMetadata(15, state.model) } as const;
  state.unconfirmedSends.push({ convId: "same", startedAt: 15, sentAt: 15, message: local, offline: true });
  state.messages = [local, { role: "user", text: "another client", metadata: createMessageMetadata(16, state.model) }];
  openEditMessageModal(state);
  expect(confirmEditMessage(state)).toMatchObject({ action: "edit_sent", userMessageIndex: 0, text: "another client" });
  expect(applyOptimisticEditMessageUnwind(state, 0)).toBe(true);
  expect(state.messages).toEqual([local]);
  expect(state.historyTotalEntries).toBe(0);
});
