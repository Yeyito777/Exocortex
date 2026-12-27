import { openEditMessageModal, confirmEditMessage } from "./editmessage";
import { describe, expect, mock, setSystemTime, test } from "bun:test";
import { imageIdForBytes } from "@exocortex/shared/image-sniff";
import { browserOpenCommand, handleEvent, type DaemonActions } from "./events";
import { CONTEXT_COMPACTION_FINISHED_KIND, CONTEXT_COMPACTION_FINISHED_TEXT, createPendingAI, type ConversationSummary, type FolderSummary } from "./messages";
import { createInitialState, isStreaming, canInterrupt, LOCAL_STOP_HOLD_MS, markStoppedLocally, noteConversationOpenRequest, settleConversationRead, resetDraftConversationState, type RenderState } from "./state";
import { buildMessageLines } from "./conversation";
import { getViewStartFor } from "./chatscroll";
import { applyToolOutputs, requestToolOutputs, requestVisibleToolOutputs } from "./events/tool-outputs";
import { requestElidedBlocksIfNeeded } from "./events/elided-blocks";
import { subtractLoadedAssistantPrefix } from "./events/streaming-snapshot";
import { prepareConversationOpen } from "./conversationscroll";
import { beginConversationLoad, beginOptimisticConversation } from "./events/conversations";
import { focusConversationById, handleSidebarAction, isOptimisticConversation } from "./sidebar";
import type { Command, Event } from "./protocol";
import { DaemonClient } from "./client";
import { waitForSignIn } from "./pendingauth";
import { createStartingBtw } from "./btw/state";
import { createGenerationThroughput, generationTokensPerSecond } from "@exocortex/shared/generation-throughput";

const daemon: DaemonActions = {
  subscribe() {},
  unsubscribe() {},
  sendMessage() {},
  setSystemInstructions() {},
  loadToolOutputs() {},
};

/** Mirror a presented frame: the viewport loader reads the last rendered rows. */
function presentHistory(state: RenderState, messageAreaHeight = 40): void {
  const rendered = buildMessageLines(state, state.cols);
  state.historyLines = rendered.lines;
  state.historyLineAnchors = rendered.lineAnchors;
  state.layout.totalLines = rendered.lines.length;
  state.layout.messageAreaHeight = messageAreaHeight;
}

describe("generation throughput events", () => {
  test("hydrates, updates, and preserves round samples through completion", () => {
    const state = createInitialState();
    state.convId = "throughput";
    const first = { provider: "openai" as const, model: "gpt-5.4", rates: [100] };
    handleEvent({
      type: "streaming_started", convId: state.convId, provider: "openai", model: "gpt-5.4",
      startedAt: 1_000, snapshotKind: "catchup", generationThroughput: first,
    }, state, daemon);
    expect(generationTokensPerSecond(state.pendingAI?.metadata?.generationThroughput)).toBe(100);
    const latest = { ...first, rates: [100, 200] };
    handleEvent({
      type: "tokens_update", convId: state.convId, tokens: 300, generationThroughput: latest,
    }, state, daemon);
    expect(generationTokensPerSecond(state.pendingAI?.metadata?.generationThroughput)).toBeCloseTo(155);
    handleEvent({
      type: "message_complete", convId: state.convId, endedAt: 3_600_000,
      blocks: [], tokens: 300, generationThroughput: latest,
    }, state, daemon);
    expect(state.pendingAI).toBeNull();
    expect(state.messages.at(-1)?.metadata?.generationThroughput).toEqual(latest);

    handleEvent({
      type: "streaming_started", convId: state.convId, provider: "openai", model: "gpt-5.4",
      startedAt: 4_000_000, snapshotKind: "start",
      generationThroughput: createGenerationThroughput("openai", "gpt-5.4"),
    }, state, daemon);
    expect(generationTokensPerSecond(state.pendingAI?.metadata?.generationThroughput)).toBe(0);
    handleEvent({
      type: "tokens_update", convId: state.convId, tokens: 500,
      generationThroughput: { ...first, rates: [500] },
    }, state, daemon);
    expect(generationTokensPerSecond(state.pendingAI?.metadata?.generationThroughput)).toBe(500);
    expect(state.messages.at(-1)?.metadata?.generationThroughput).toEqual(latest);
  });
});

describe("metadata timer to finish clock", () => {
  test("the live timer stops and the clock follows it on the render where the message turns final", () => {
    try {
      const state = createInitialState();
      state.convId = "finish-clock";
      const startedAt = new Date(2026, 9, 23, 14, 1, 48).getTime();
      const endedAt = new Date(2026, 9, 23, 14, 3, 30).getTime();
      const metadataRow = () => {
        const built = buildMessageLines(state, 120);
        return built.lines.filter((_, i) => built.lineAnchors[i].segment === "assistant_metadata")
          .map(line => line.replace(/\x1b\[[0-9;]*m/g, ""));
      };

      handleEvent({
        type: "streaming_started", convId: state.convId, provider: "openai", model: "gpt-5.4",
        startedAt, snapshotKind: "start", generationThroughput: createGenerationThroughput("openai", "gpt-5.4"),
      }, state, daemon);
      handleEvent({ type: "text_chunk", convId: state.convId, text: "Working on it" } as Event, state, daemon);
      setSystemTime(new Date(2026, 9, 23, 14, 3, 0));
      expect(metadataRow()).toEqual(["  GPT-5.4 | 0.0 tokens/s | 1m 12s"]);

      handleEvent({
        type: "message_complete", convId: state.convId, endedAt, blocks: [{ type: "text", text: "Working on it" }],
        tokens: 10, generationThroughput: { provider: "openai", model: "gpt-5.4", rates: [50] },
      }, state, daemon);
      setSystemTime(new Date(2026, 9, 23, 14, 3, 31));
      // One render after the event: only the finished row, showing the clock and no duration.
      expect(state.pendingAI).toBeNull();
      expect(metadataRow()).toEqual(["  GPT-5.4 | 50.0 tokens/s | 1m 42s | 2:03pm"]);
      setSystemTime(new Date(2026, 9, 23, 14, 9, 0));
      expect(metadataRow()).toEqual(["  GPT-5.4 | 50.0 tokens/s | 1m 42s | 2:03pm"]);
    } finally {
      setSystemTime();
    }
  });
});

describe("auth browser opener", () => {
  test("uses macOS open on Darwin", () => {
    expect(browserOpenCommand("https://example.com/auth", "darwin")).toEqual(["open", "https://example.com/auth"]);
  });

  test("uses xdg-open on Linux", () => {
    expect(browserOpenCommand("https://example.com/auth", "linux")).toEqual(["xdg-open", "https://example.com/auth"]);
  });

  test("uses cmd start on Windows", () => {
    expect(browserOpenCommand("https://example.com/auth", "win32")).toEqual(["cmd", "/c", "start", "", "https://example.com/auth"]);
  });
});

describe("ordinary turn handoff state", () => {
  test("Stop remains available for an active goal while the provider is suspended", () => {
    const state = createInitialState();
    state.convId = "sleeping-goal";
    state.goal = { objective: "wait then finish", status: "active", turns: 1, createdAt: 1, updatedAt: 1 };
    expect(isStreaming(state)).toBe(false);
    expect(canInterrupt(state)).toBe(true);
    state.goal.status = "paused";
    expect(canInterrupt(state)).toBe(false);
  });
  test("queues sends while the daemon hands off the focused conversation", () => {
    const state = createInitialState();
    state.convId = "conv-1";

    handleEvent({
      type: "conversation_updated",
      summary: summary({ streaming: true }),
    }, state, daemon);

    expect(state.pendingAI).toBeNull();
    expect(isStreaming(state)).toBe(true);

    handleEvent({
      type: "conversation_updated",
      summary: summary({ streaming: false }),
    }, state, daemon);
    expect(isStreaming(state)).toBe(false);
  });
});

describe("auth device code instructions", () => {
  test("starts by directing users to enable Codex device authorization", () => {
    const state = createInitialState();

    handleEvent({
      type: "auth_status",
      deviceCode: {
        verificationUrl: "https://auth.openai.com/codex/device",
        userCode: "CODE-1234",
        expiresInSeconds: 900,
      },
    }, state, daemon);

    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]).toMatchObject({
      role: "system",
      text: [
        "OpenAI code authorization:",
        "1. Go to chatgpt.com > Settings > Security and login > Enable device authorization for Codex.",
        "2. Open https://auth.openai.com/codex/device in any browser and sign in.",
        "3. Enter this one-time code: CODE-1234",
        "The code expires in 15 minutes.",
        "Continue only if you started this login in Exocortex.",
      ].join("\n"),
    });
  });
});

describe("older-daemon compatibility", () => {
  test("ignores retired events and extra snapshot fields without policy-specific UI state", () => {
    const state = createInitialState();
    state.convId = "conv-tools";

    // Old wire frames are deliberately no longer part of the current Event schema.
    for (const reqId of [undefined, "tools-request"]) {
      handleEvent({
        type: "tool_policy",
        reqId,
        convId: state.convId,
        snapshot: { internal: [], external: [] },
        changed: true,
      } as unknown as Event, state, daemon);
    }
    handleEvent({
      type: "conversation_loaded",
      convId: "conv-tools",
      provider: "openai",
      model: "gpt-5.5",
      effort: "high",
      fastMode: false,
      entries: [],
      contextTokens: 0,
      toolOutputsIncluded: false,
      toolPolicySnapshot: { internal: [], external: [] },
    } as unknown as Event, state, daemon);

    expect(state).not.toHaveProperty("pendingToolPolicyDraftId");
    expect(state).not.toHaveProperty("activeToolPolicy");
    expect(state.messages).toEqual([]);
  });
});

describe("retired call events", () => {
  test("ignores call events from an older daemon", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    const before = structuredClone({ messages: state.messages, pendingAI: state.pendingAI });

    for (const event of [
      { type: "call_state", convId: "conv-1", callId: "call-1", state: "live", message: "Realtime call started." },
      { type: "call_activity", convId: "conv-1", callId: "call-1", active: true },
      { type: "call_transcript", convId: "conv-1", callId: "call-1", role: "user", text: "hi", final: true, startedAt: 1, endedAt: 2, model: "gpt-live-1-boulder-alpha", tokens: 0 },
      { type: "call_sdp_answer", convId: "conv-1", callId: "call-1", sdp: "v=0" },
    ]) {
      expect(() => handleEvent(event as never, state, daemon)).not.toThrow();
    }

    expect({ messages: state.messages, pendingAI: state.pendingAI }).toEqual(before);
  });
});

describe("history_updated during a stream", () => {
  test("atomically replaces canonical history and the active stream tail", () => {
    const state = createInitialState();
    state.convId = "conv-call";
    state.pendingAI = {
      role: "assistant",
      blocks: [
        { type: "thinking", text: "Reading documentation" },
        { type: "tool_call", toolCallId: "call-glob", toolName: "glob", input: {}, summary: "Glob docs/**" },
        { type: "tool_call", toolCallId: "call-read", toolName: "read", input: {}, summary: "Read README.md" },
      ],
      metadata: { startedAt: 1_000, endedAt: null, model: "gpt-5.6-sol", tokens: 20 },
    };

    handleEvent({
      type: "history_updated",
      convId: "conv-call",
      entries: [
        {
          type: "ai",
          blocks: [
            { type: "thinking", text: "Reading documentation" },
            { type: "tool_call", toolCallId: "call-glob", toolName: "glob", input: {}, summary: "Glob docs/**" },
          ],
          metadata: { startedAt: 1_000, endedAt: null, model: "gpt-5.6-sol", tokens: 10 },
        },
        {
          type: "user",
          text: "How long will this take?",
          metadata: {
            startedAt: 2_000,
            endedAt: 2_000,
            model: "gpt-5.6-sol",
            tokens: 0,
          },
        },
      ],
      pendingAI: {
        blocks: [
          { type: "tool_call", toolCallId: "call-read", toolName: "read", input: {}, summary: "Read README.md" },
        ],
        blockOffset: 2,
        metadata: { startedAt: 1_000, endedAt: null, model: "gpt-5.6-sol", tokens: 20 },
      },
      contextTokens: null,
      toolOutputsIncluded: false,
    }, state, daemon);

    const displayedBlocks = [
      ...state.messages
        .filter(message => message.role === "assistant")
        .flatMap(message => message.blocks),
      ...(state.pendingAI?.blocks ?? []),
    ];
    expect(displayedBlocks.filter(block => block.type === "tool_call" && block.toolCallId === "call-glob")).toHaveLength(1);
    expect(displayedBlocks.filter(block => block.type === "tool_call" && block.toolCallId === "call-read")).toHaveLength(1);
    expect(state.pendingAIBlockOffset).toBe(2);
    expect(state.pendingAIPartialCommittedBlocks).toEqual([]);
  });
});

describe("conversation scroll restoration", () => {
  test("carries pre-load unread state into completed background conversation placement", () => {
    const state = createInitialState();
    state.convId = "current";
    state.layout.totalLines = 100;
    state.layout.messageAreaHeight = 20;
    state.scrollOffset = 40;
    state.sidebar.conversations = [
      summary({ id: "current" }),
      summary({ id: "background", unread: true, streaming: false }),
    ];

    prepareConversationOpen(state, "background");
    handleEvent({
      type: "conversation_loaded",
      convId: "background",
      provider: "openai",
      model: "gpt-5.6-sol",
      effort: "medium",
      fastMode: false,
      entries: [{
        type: "ai",
        blocks: [{ type: "text", text: Array.from({ length: 30 }, (_, index) => `answer ${index + 1}`).join("\n") }],
        metadata: null,
      }],
      contextTokens: 100,
      toolOutputsIncluded: false,
      hasOlderHistory: true,
    }, state, daemon);

    expect(state.conversationScroll.positions.get("current")).toBe(0.5);
    expect(state.conversationScroll.pendingRestore).toEqual({
      convId: "background",
      mode: "unread-response",
      waitForInitialBackfill: false,
    });
  });
});

describe("remote conversation open placeholder", () => {
  const loaded = (convId: string, text = "answer"): Extract<Event, { type: "conversation_loaded" }> => ({
    type: "conversation_loaded",
    convId,
    provider: "openai",
    model: "gpt-5.5",
    effort: "high",
    fastMode: false,
    entries: [{ type: "ai", blocks: [{ type: "text", text }], metadata: null }],
    contextTokens: 100,
    toolOutputsIncluded: false,
  });

  function openedState(): { state: RenderState; unsubscribed: string[]; actions: DaemonActions } {
    const state = createInitialState();
    state.convId = "current";
    state.messages = [{ role: "system", text: "old transcript", metadata: null }];
    state.sidebar.conversations = [
      summary({ id: "current" }),
      summary({ id: "target", title: "Remote chat", model: "gpt-5.4", effort: "low" }),
      summary({ id: "other" }),
    ];
    const unsubscribed: string[] = [];
    return { state, unsubscribed, actions: { ...daemon, unsubscribe: convId => unsubscribed.push(convId) } };
  }

  test("switching again before an open lands cannot resurrect its unread badge", () => {
    const { state, actions } = openedState();
    const old = summary({ id: "target", ownerChat: true, unread: true, unreadCount: 2, streaming: true });
    const target = () => state.sidebar.conversations.find(c => c.id === old.id)!;
    handleEvent({ type: "conversation_updated", summary: old, ownerMessage: true }, state, actions);
    for (const id of ["target", "other"]) {
      beginConversationLoad(state, id, actions);
      noteConversationOpenRequest(state, id, "load-" + id);
    }
    // While the opens cross the network, another agent update carries the old count.
    handleEvent({ type: "conversation_updated", summary: { ...old, streaming: false } }, state, actions);
    expect(target()).toMatchObject({ unread: false, streaming: false });
    handleEvent({ type: "conversations_list", conversations: [old, summary({ id: "other" })] }, state, actions);
    expect(target().unread).toBe(false);
    handleEvent({ type: "sidebar_state_patched", conversations: [old] }, state, actions);
    expect(target().unread).toBe(false);

    // Even a superseded answer confirms the read. A later send counts normally.
    settleConversationRead(state, "target", "load-target");
    handleEvent({ ...loaded("target"), reqId: "load-target" }, state, actions);
    expect(state.convId).toBe("other");
    handleEvent({ type: "conversation_updated", summary: { ...old, unreadCount: 1 }, ownerMessage: true }, state, actions);
    expect(target().unread).toBe(true);
  });

  test("a cached page and a previous open cannot confirm a later read of the same chat", () => {
    const { state, actions } = openedState();
    noteConversationOpenRequest(state, "target", "first");
    noteConversationOpenRequest(state, "target", "second");
    // A cached paint uses the request id but arrives outside the daemon event path.
    handleEvent({ ...loaded("target"), reqId: "second" }, state, actions);
    noteConversationOpenRequest(state, "other", "third");
    settleConversationRead(state, "target", "first");
    handleEvent({ type: "conversation_updated", summary: summary({ id: "target", unread: true }) }, state, actions);
    expect(state.sidebar.conversations.find(conv => conv.id === "target")?.unread).toBe(false);
    settleConversationRead(state, "target", "second");
    expect(state.pendingReads.has("target")).toBe(false);
  });

  test("switches to the chat immediately and shows a loading spinner", () => {
    const { state, unsubscribed, actions } = openedState();

    prepareConversationOpen(state, "target");
    beginConversationLoad(state, "target", actions);

    expect(state.convId).toBe("target");
    expect(state.messages).toEqual([]);
    expect(state.model).toBe("gpt-5.4");
    expect(state.effort).toBe("low");
    expect(state.contextTokens).toBeNull();
    expect(unsubscribed).toEqual(["current"]);
    expect(state.sidebar.previousEnteredId).toBe("current");
    const lines = buildMessageLines(state, 80).lines.map(line => line.replace(/\x1b\[[0-9;]*m/g, ""));
    expect(lines).toEqual([expect.stringMatching(/^  . Loading\.\.\.$/)]);
  });

  test("replaces the spinner with the loaded transcript as a fresh open", () => {
    const { state, actions } = openedState();
    state.conversationScroll.positions.set("target", 0.25);
    prepareConversationOpen(state, "target");
    beginConversationLoad(state, "target", actions);
    presentHistory(state, 20);

    handleEvent({ ...loaded("target"), hasOlderHistory: true }, state, actions);

    expect(state.conversationLoading).toBeNull();
    expect(buildMessageLines(state, 80).lines.join("\n")).not.toContain("Loading...");
    expect(state.messages.at(-1)).toMatchObject({ role: "assistant" });
    // The placeholder's one-line layout must not overwrite the remembered position.
    expect(state.conversationScroll.pendingRestore).toMatchObject({ convId: "target", mode: "percentage", percentage: 0.25 });
  });

  test("keeps the sidebar cursor where the user moved it during the load", () => {
    const { state, actions } = openedState();
    beginConversationLoad(state, "target", actions);
    expect(state.sidebar.selectedId).toBe("target");

    focusConversationById(state.sidebar, "other");
    handleEvent(loaded("target"), state, actions);

    expect(state.convId).toBe("target");
    expect(state.sidebar.selectedItem).toEqual({ type: "conversation", id: "other" });
    expect(state.sidebar.selectedId).toBe("other");
  });

  test("drops an earlier in-flight open after switching again", () => {
    const { state, unsubscribed, actions } = openedState();
    beginConversationLoad(state, "other", actions);
    beginConversationLoad(state, "target", actions);
    expect(unsubscribed).toEqual(["current", "other"]);

    handleEvent(loaded("other", "stale"), state, actions);
    expect(state.convId).toBe("target");
    expect(state.messages).toEqual([]);
    expect(state.conversationLoading?.convId).toBe("target");

    handleEvent(loaded("target", "fresh"), state, actions);
    expect(state.convId).toBe("target");
    expect(state.conversationLoading).toBeNull();
    expect(unsubscribed).toEqual(["current", "other"]);
  });

  test("an older reply cannot replace a newer open of the same conversation", () => {
    const { state, unsubscribed, actions } = openedState();
    beginConversationLoad(state, "target", actions);
    noteConversationOpenRequest(state, "target", "conversation_1");
    noteConversationOpenRequest(state, "target", "conversation_2");
    handleEvent({ ...loaded("target", "fresh"), reqId: "conversation_2" }, state, actions);
    const fresh = state.messages;
    handleEvent({ ...loaded("target", "stale"), reqId: "conversation_1" }, state, actions);
    expect(state.messages).toBe(fresh);
    expect(unsubscribed).toEqual(["current"]);
  });

  test("a superseded error does not end the newer placeholder", () => {
    const { state, actions } = openedState();
    beginConversationLoad(state, "target", actions);
    noteConversationOpenRequest(state, "target", "conversation_1");
    noteConversationOpenRequest(state, "target", "conversation_2");
    handleEvent({ type: "error", convId: "target", reqId: "conversation_1", message: "failed" }, state, actions);
    expect(state.conversationLoading?.convId).toBe("target");
  });

  test("deleting a pending open releases its unread badge after undo", () => {
    const { state, actions } = openedState();
    noteConversationOpenRequest(state, "target", "cancelled");
    noteConversationOpenRequest(state, "other", "wanted");
    handleEvent({ type: "conversation_deleted", convId: "target" }, state, actions);
    handleEvent({ type: "conversation_restored", summary: summary({ id: "target" }) }, state, actions);
    handleEvent({ type: "conversation_updated", summary: summary({ id: "target", unread: true }) }, state, actions);
    expect(state.sidebar.conversations.find(conv => conv.id === "target")?.unread).toBe(true);
    expect(state.pendingReads.get("other")).toBe("wanted");
  });

  test("a late reply cannot reopen a conversation deleted during the load", () => {
    const { state, actions } = openedState();
    beginConversationLoad(state, "target", actions);
    noteConversationOpenRequest(state, "target", "conversation_1");
    handleEvent({ type: "conversation_deleted", convId: "target" }, state, actions);
    handleEvent({ ...loaded("target"), reqId: "conversation_1" }, state, actions);
    expect(state.convId).toBeNull();
    expect(state.messages).toEqual([]);
  });

  test("a reconnect snapshot of a later turn replaces the old pending response", () => {
    const { state, actions } = openedState();
    const metadata = { startedAt: 100, endedAt: null, model: "gpt-5.5", tokens: 5 };
    state.pendingAI = { role: "assistant", blocks: [{ type: "text", text: "stale" }], metadata };
    state.pendingAIBlockOffset = 4;
    noteConversationOpenRequest(state, "current", "conversation_2");
    const pendingAI = { blocks: [{ type: "text" as const, text: "new turn" }], metadata: { ...metadata, startedAt: 300 } };
    handleEvent({ ...loaded("current"), reqId: "conversation_2", pendingAI }, state, actions);
    expect(state.pendingAI).toMatchObject(pendingAI);
    expect(state.pendingAIBlockOffset).toBe(0);
  });

  test("a reply completed while disconnected is not repeated as a live tail", () => {
    const { state, actions } = openedState();
    const metadata = { startedAt: 100, endedAt: null, model: "gpt-5.5", tokens: 5 };
    state.pendingAI = { role: "assistant", blocks: [{ type: "text", text: "partial" }], metadata };
    noteConversationOpenRequest(state, "current", "conversation_2");
    handleEvent({
      ...loaded("current"), reqId: "conversation_2",
      entries: [{ type: "ai", blocks: [{ type: "text", text: "partial" }, { type: "text", text: "final" }],
        metadata: { ...metadata, endedAt: 200 } }],
    }, state, actions);
    expect(state.pendingAI).toBeNull();
    expect(state.messages).toHaveLength(1);
  });

  test("a late remote load does not yank the user out of a new draft", () => {
    const { state, unsubscribed, actions } = openedState();
    beginConversationLoad(state, "target", actions);
    noteConversationOpenRequest(state, "target", "conversation_1");
    resetDraftConversationState(state);

    handleEvent({ ...loaded("target"), reqId: "conversation_1" }, state, actions);

    expect(state.convId).toBeNull();
    expect(state.messages.some(message => message.role === "assistant")).toBe(false);
    expect(unsubscribed).toEqual(["current", "target"]);
  });

  test("a reconnect-replayed open queued before /new is not applied", () => {
    const { state, unsubscribed, actions } = openedState();
    // Opened while disconnected: the load sits in the offline queue.
    beginConversationLoad(state, "target", actions);
    noteConversationOpenRequest(state, "target", "conversation_1");
    resetDraftConversationState(state);
    // The replayed load answers after reconnect.
    handleEvent({ ...loaded("target"), reqId: "conversation_1" }, state, actions);

    expect(state.convId).toBeNull();
    expect(unsubscribed.at(-1)).toBe("target");
  });

  test("a local open still navigates when it answers the latest request", () => {
    const { state, unsubscribed, actions } = openedState();
    noteConversationOpenRequest(state, "other", "conversation_1");
    noteConversationOpenRequest(state, "target", "conversation_2");

    handleEvent({ ...loaded("other"), reqId: "conversation_1" }, state, actions);
    expect(state.convId).toBe("current");
    expect(unsubscribed).toEqual(["other"]);

    handleEvent({ ...loaded("target"), reqId: "conversation_2" }, state, actions);
    expect(state.convId).toBe("target");
  });

  test("a superseded load keeps the subscription a newer open of the same conversation needs", () => {
    const { state, unsubscribed, actions } = openedState();
    noteConversationOpenRequest(state, "target", "conversation_1");
    noteConversationOpenRequest(state, "target", "conversation_2");

    handleEvent({ ...loaded("target"), reqId: "conversation_1" }, state, actions);

    expect(state.convId).toBe("current");
    expect(unsubscribed).toEqual([]);
  });

  test("stops the spinner when the load fails", () => {
    const { state, actions } = openedState();
    beginConversationLoad(state, "target", actions);

    handleEvent({ type: "error", reqId: "conversation_1", convId: "target", message: "Conversation target not found" }, state, actions);

    expect(state.conversationLoading).toBeNull();
    expect(buildMessageLines(state, 80).lines.join("\n")).not.toContain("Loading...");
  });
});

describe("usage reset results", () => {
  test("reports a successful reset and remaining balance", () => {
    const state = createInitialState();
    handleEvent({
      type: "usage_reset_result",
      provider: "openai",
      outcome: "reset",
      windowsReset: 2,
      remainingResets: 3,
    }, state, daemon);

    expect(state.messages.at(-1)).toMatchObject({
      role: "system",
      text: "Usage reset. You have 3 usage resets left.",
    });
  });

  test("reports when there is no eligible window to reset", () => {
    const state = createInitialState();
    handleEvent({
      type: "usage_reset_result",
      provider: "openai",
      outcome: "nothing_to_reset",
      windowsReset: 0,
    }, state, daemon);

    expect(state.messages.at(-1)).toMatchObject({
      role: "system",
      text: "Your usage does not need a reset right now.",
    });
  });
});

describe("daemon queue synchronization", () => {
  test("replaces queue shadows from the shared snapshot while retaining unsent voice placeholders", () => {
    const state = createInitialState();
    state.queuedMessages = [
      { id: "stale", convId: "conv-1", text: "stale", timing: "message-end", source: "daemon", createdAt: 1 },
      { convId: "conv-1", text: "Transcribing…", timing: "message-end" },
    ];

    handleEvent({
      type: "queue_updated",
      messages: [{
        id: "shared",
        convId: "conv-2",
        text: "from another client",
        timing: "next-turn",
        source: "daemon",
        createdAt: 2,
        automation: { kind: "chrono_wake", sourceId: "chrono:test" },
      }],
    }, state, daemon);

    expect(state.queuedMessages).toEqual([
      {
        id: "shared",
        convId: "conv-2",
        text: "from another client",
        timing: "next-turn",
        source: "daemon",
        createdAt: 2,
        automation: { kind: "chrono_wake", sourceId: "chrono:test" },
      },
      { convId: "conv-1", text: "Transcribing…", timing: "message-end" },
    ]);
  });

  test("keeps unrelated optimistic entries until the daemon settles their ids", () => {
    const state = createInitialState();
    state.queuedMessages = [{ id: "optimistic", optimistic: true, convId: "conv-1", text: "pending", timing: "message-end", source: "daemon", createdAt: 1 }];

    handleEvent({ type: "queue_updated", messages: [] }, state, daemon);
    expect(state.queuedMessages).toHaveLength(1);

    handleEvent({ type: "queue_updated", messages: [], settledQueueIds: ["optimistic"] }, state, daemon);
    expect(state.queuedMessages).toEqual([]);
  });

  test("does not reintroduce an optimistically removed entry before its command settles", () => {
    const state = createInitialState();
    state.pendingQueueRemovalIds.add("removing");
    const canonical = {
      id: "removing", convId: "conv-1", text: "remove me", timing: "message-end" as const,
      source: "daemon" as const, createdAt: 1,
    };

    handleEvent({ type: "queue_updated", messages: [canonical] }, state, daemon);
    expect(state.queuedMessages).toEqual([]);

    // An enqueue replay can settle this id while it remains canonical; that must
    // not expose the entry or clear the later unqueue tombstone.
    handleEvent({ type: "queue_updated", messages: [canonical], settledQueueIds: ["removing"] }, state, daemon);
    expect(state.queuedMessages).toEqual([]);
    expect(state.pendingQueueRemovalIds.has("removing")).toBe(true);

    handleEvent({ type: "queue_updated", messages: [], settledQueueIds: ["removing"] }, state, daemon);
    expect(state.pendingQueueRemovalIds.size).toBe(0);
  });
});

describe("rejected queue and BTW requests", () => {
  for (const mode of ["here", "away", "draft", "occupied chat"] as const) {
    test(`refused queued prompts remain editable with their pictures and reply (${mode})`, () => {
      const state = createInitialState();
      const draft = mode === "draft";
      const convId = draft ? "reserved" : "original";
      const quote = { id: "asked", author: "agent" as const, excerpt: "which photo?", at: 5 };
      const photo = { mediaType: "image/png" as const, base64: "Zg==", sizeBytes: 1 };
      state.convId = mode === "here" || mode === "occupied chat" ? convId : "other";
      const typing = { convId: state.convId, quote: { ...quote, id: "new" } };
      state.replyTarget = typing;
      state.inputBuffer = "later typing";
      state.queuedMessages = [{
        id: "lost", convId, optimistic: true, createdAt: 21, text: "the caption", timing: "message-end", images: [photo],
        source: mode === "here" ? "daemon" : "global-idle", target: draft ? "new-conversation" : "conversation",
        ...(mode === "occupied chat" ? { fromChat: true } : {}), ...(!draft ? { replyTo: quote.id, replyQuote: quote } : {}),
      }];
      const refused = { type: "error" as const, reqId: "queue_message:lost", convId, message: "queue full" };
      handleEvent(refused, state, daemon);
      handleEvent({ type: "queue_updated", messages: [], settledQueueIds: ["lost"] }, state, daemon);
      handleEvent(refused, state, daemon);
      expect(state.inputBuffer).toBe("later typing");
      expect(state.replyTarget).toBe(typing);
      expect(state.pendingImages).toHaveLength(0);
      expect(state.queuedMessages).toHaveLength(0);
      expect(state.keptDrafts.size).toBe(1);
      if (mode !== "occupied chat") {
        expect(state.messages.some(m => m.role === "system" && m.text.includes("Message not sent. Kept in this window."))).toBe(true);
        expect(state.messages.some(m => m.role === "system" && m.text.includes("the caption"))).toBe(false);
      }
      state.inputBuffer = "";
      state.replyTarget = null;
      state.convId = "unrelated";
      openEditMessageModal(state);
      expect(state.editMessagePrompt).toBeNull();
      state.convId = draft ? null : convId;
      openEditMessageModal(state);
      expect(confirmEditMessage(state)).toEqual({ action: "edit_waiting" });
      expect(state.inputBuffer).toBe("the caption");
      expect(state.pendingImages).toEqual([photo]);
      expect(state).toMatchObject({ replyTarget: draft ? null : { convId, quote } });
      expect(state.keptDrafts.size).toBe(0);
    });
  }

  test("a rejected enqueue drops its optimistic row instead of waiting forever", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.queuedMessages = [
      { id: "bad", optimistic: true, convId: "conv-1", text: "never", timing: "message-end", source: "daemon", createdAt: 1 },
      { id: "good", optimistic: true, convId: "conv-1", text: "fine", timing: "message-end", source: "daemon", createdAt: 2 },
    ];

    handleEvent({ type: "error", reqId: "queue_message:bad", convId: "conv-1", message: "Invalid queue timing" }, state, daemon);

    expect(state.queuedMessages.map(message => message.id)).toEqual(["good"]);
    expect(state.messages.at(-1)).toMatchObject({ role: "system", text: "✗ Message not sent. Kept in this window. Invalid queue timing" });
  });

  test("a quiet error settles its history page without a row", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.historyLoadingOlder = true;
    state.historyLoadingStartedAt = 100;
    state.historyLoadingRequestId = "history-backfill";
    const rows = state.messages.length;

    handleEvent({ type: "error", reqId: "history-backfill", convId: "conv-1", message: "Invalid conversation history delta", quiet: true }, state, daemon);

    expect(state.historyLoadingRequestId).toBeNull();
    expect(state.historyLoadingOlder).toBe(false);
    expect(state.messages).toHaveLength(rows);
  });

  test("a rejected enqueue for a background conversation is still reported", () => {
    const state = createInitialState();
    state.convId = "open";
    state.queuedMessages = [{ id: "bad", optimistic: true, convId: "other", text: "never", timing: "message-end", source: "global-idle", createdAt: 1 }];

    handleEvent({ type: "error", reqId: "queue_message:bad", convId: "other", message: "boom" }, state, daemon);

    expect(state.queuedMessages).toEqual([]);
    expect(state.messages.at(-1)).toMatchObject({ role: "system", text: "✗ Message not sent. Kept in this window. boom" });
  });

  test("a rejected unqueue lifts its tombstone so the canonical entry shows again", () => {
    const state = createInitialState();
    state.pendingQueueRemovalIds.add("keep");
    const canonical = { id: "keep", convId: "conv-1", text: "still queued", timing: "message-end" as const, source: "daemon" as const, createdAt: 1 };

    handleEvent({ type: "error", reqId: "unqueue_message:keep", message: "boom" }, state, daemon);
    handleEvent({ type: "queue_updated", messages: [canonical] }, state, daemon);

    expect(state.queuedMessages.map(message => message.id)).toEqual(["keep"]);
  });

  test("a rejected BTW query ends its starting panel turn", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.btw = createStartingBtw("conv-1", "btw-1", "question", "openai", "gpt-5.5", 100);

    handleEvent({ type: "error", reqId: "btw:query:btw-1:btw-1", convId: "conv-1", message: "boom" }, state, daemon);

    expect(state.btw?.phase).toBe("error");
    expect(state.btw?.status).toBe("boom");
  });
});

describe("paged conversation history events", () => {
  test("prepends a matching older page and advances the absolute rewind cursor", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.messages = [
      { role: "system_instructions", text: "rules", metadata: null },
      { role: "user", text: "u3", metadata: null },
      { role: "assistant", blocks: [{ type: "text", text: "a3" }], metadata: null },
    ];
    state.historyStartIndex = 4;
    state.historyStartUserIndex = 2;
    state.historyTotalEntries = 6;
    state.historyHasOlder = true;
    state.historyLoadingOlder = true;
    state.historyLoadingStartedAt = 100;
    state.historyLoadingRequestId = "history-1";
    state.conversationScroll.pendingRestore = {
      convId: "conv-1",
      mode: "percentage",
      percentage: 0.25,
      waitForInitialBackfill: true,
    };
    state.deferredHistoryRender = {
      convId: "conv-1",
      width: 80,
      startMessageIndex: 1,
      generation: 1,
      complete: false,
    };
    state.layout.messageAreaHeight = 20;
    state.historyLines = ["cached visible bottom"];

    handleEvent({
      type: "conversation_history_loaded",
      reqId: "history-1",
      convId: "conv-1",
      requestSource: "initial-backfill",
      entries: [
        { type: "user", text: "u1" },
        { type: "ai", blocks: [{ type: "text", text: "a1" }], metadata: null },
        { type: "user", text: "u2" },
        { type: "ai", blocks: [{ type: "text", text: "a2" }], metadata: null },
      ],
      historyStartIndex: 0,
      historyStartUserIndex: 0,
      historyEndIndex: 4,
      historyTotalEntries: 6,
      hasOlderHistory: false,
    }, state, daemon);

    expect(state.messages.map((message) => message.role === "user" ? message.text : message.role)).toEqual([
      "system_instructions", "u1", "assistant", "u2", "assistant", "u3", "assistant",
    ]);
    expect(state.historyStartIndex).toBe(0);
    expect(state.historyStartUserIndex).toBe(0);
    expect(state.historyHasOlder).toBe(false);
    expect(state.historyLoadingOlder).toBe(false);
    expect(state.deferredHistoryRender).toBeNull();
    expect(state.conversationScroll.pendingRestore?.waitForInitialBackfill).toBe(false);
    // Bottom-anchored initial expansion skips the old/new double history reflow;
    // the normal render scheduled by main.ts replaces this cache afterward.
    expect(state.historyLines).toEqual(["cached visible bottom"]);
  });

  test("ignores a stale page without clearing the newer in-flight request", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.historyStartIndex = 20;
    state.historyStartUserIndex = 10;
    state.historyTotalEntries = 40;
    state.historyHasOlder = true;
    state.historyLoadingOlder = true;
    state.historyLoadingRequestId = "history-new";

    handleEvent({
      type: "conversation_history_loaded",
      reqId: "history-old",
      convId: "conv-1",
      entries: [{ type: "user", text: "stale" }],
      historyStartIndex: 10,
      historyStartUserIndex: 5,
      historyEndIndex: 20,
      historyTotalEntries: 40,
      hasOlderHistory: true,
    }, state, daemon);

    expect(state.messages).toEqual([]);
    expect(state.historyLoadingOlder).toBe(true);
    expect(state.historyLoadingRequestId).toBe("history-new");
  });

  test("releases a saved-position restore when its matching initial page is superseded", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.historyStartIndex = 20;
    state.historyLoadingOlder = true;
    state.historyLoadingRequestId = "history-initial";
    state.conversationScroll.pendingRestore = {
      convId: "conv-1",
      mode: "percentage",
      percentage: 0.25,
      waitForInitialBackfill: true,
    };

    handleEvent({
      type: "conversation_history_loaded",
      reqId: "history-initial",
      convId: "conv-1",
      requestSource: "initial-backfill",
      entries: [{ type: "user", text: "stale" }],
      historyStartIndex: 10,
      historyStartUserIndex: 5,
      historyEndIndex: 15,
      historyTotalEntries: 40,
      hasOlderHistory: true,
    }, state, daemon);

    expect(state.messages).toEqual([]);
    expect(state.historyLoadingOlder).toBe(false);
    expect(state.historyLoadingRequestId).toBeNull();
    expect(state.conversationScroll.pendingRestore?.waitForInitialBackfill).toBe(false);
  });

  test("releases a saved-position restore when the initial page request fails", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.historyLoadingOlder = true;
    state.historyLoadingRequestId = "history-initial";
    state.conversationScroll.pendingRestore = {
      convId: "conv-1",
      mode: "percentage",
      percentage: 0.25,
      waitForInitialBackfill: true,
    };

    handleEvent({
      type: "error",
      reqId: "history-initial",
      convId: "conv-1",
      message: "history failed",
    }, state, daemon);

    expect(state.historyLoadingOlder).toBe(false);
    expect(state.historyLoadingRequestId).toBeNull();
    expect(state.conversationScroll.pendingRestore?.waitForInitialBackfill).toBe(false);
  });

  test("fetches only the omitted body of a prepended page while expanded", () => {
    const requests: Array<{ convId: string; toolCallIds?: string[] }> = [];
    const localDaemon: DaemonActions = {
      ...daemon,
      loadToolOutputs(convId, toolCallIds) { requests.push({ convId, toolCallIds }); },
    };
    const state = createInitialState();
    state.convId = "conv-1";
    state.showToolOutput = true;
    state.messages = [{
      role: "assistant",
      blocks: [{ type: "tool_result", toolCallId: "newer-call", toolName: "bash", output: "already loaded", isError: false }],
      metadata: null,
    }];
    state.historyStartIndex = 1;
    state.historyStartUserIndex = 1;
    state.historyTotalEntries = 2;
    state.historyHasOlder = true;
    state.historyLoadingOlder = true;
    state.historyLoadingRequestId = "history-tools";

    handleEvent({
      type: "conversation_history_loaded",
      reqId: "history-tools",
      convId: "conv-1",
      entries: [{
        type: "ai",
        blocks: [{ type: "tool_result", toolCallId: "older-call", toolName: "", output: "", isError: false }],
        metadata: null,
      }],
      historyStartIndex: 0,
      historyStartUserIndex: 0,
      historyEndIndex: 1,
      historyTotalEntries: 2,
      hasOlderHistory: false,
    }, state, localDaemon);

    expect(requests).toEqual([]);
    presentHistory(state);
    requestVisibleToolOutputs(state, localDaemon);
    expect(requests).toEqual([{ convId: "conv-1", toolCallIds: ["older-call"] }]);
    expect(state.toolOutputsLoading).toBe(true);

    // The in-flight request gates the per-frame loader.
    requestVisibleToolOutputs(state, localDaemon);
    expect(requests).toHaveLength(1);
  });

  test("keeps already-loaded older entries across a non-destructive canonical update", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.messages = [
      { role: "user", text: "u1", metadata: null },
      { role: "assistant", blocks: [{ type: "text", text: "a1" }], metadata: null },
      { role: "user", text: "u2 old", metadata: null },
      { role: "assistant", blocks: [{ type: "text", text: "a2 old" }], metadata: null },
      { role: "user", text: "u3 old", metadata: null },
      { role: "assistant", blocks: [{ type: "text", text: "a3 old" }], metadata: null },
    ];
    state.historyStartIndex = 0;
    state.historyStartUserIndex = 0;
    state.historyTotalEntries = 6;

    handleEvent({
      type: "history_updated",
      convId: "conv-1",
      entries: [
        { type: "user", text: "u2 canonical" },
        { type: "ai", blocks: [{ type: "text", text: "a2 canonical" }], metadata: null },
        { type: "user", text: "u3 canonical" },
        { type: "ai", blocks: [{ type: "text", text: "a3 canonical" }], metadata: null },
      ],
      historyStartIndex: 2,
      historyStartUserIndex: 1,
      historyTotalEntries: 6,
      hasOlderHistory: true,
      contextTokens: 10,
      toolOutputsIncluded: false,
    }, state, daemon);

    expect(state.messages.map((message) => message.role === "user"
      ? message.text
      : message.role === "assistant" ? message.blocks[0]?.type === "text" && message.blocks[0].text : message.role))
      .toEqual(["u1", "a1", "u2 canonical", "a2 canonical", "u3 canonical", "a3 canonical"]);
    expect(state.historyStartIndex).toBe(0);
    expect(state.historyStartUserIndex).toBe(0);
  });

  test("joins an older page's leading AI blocks onto the partially loaded entry", () => {
    const text = (value: string) => ({ type: "text" as const, text: value });
    const state = createInitialState();
    state.convId = "conv-1";
    state.messages = [{ role: "assistant", blocks: [text("c"), text("d")], metadata: null }];
    state.historyStartIndex = 3;
    state.historyStartBlockIndex = 2;
    state.historyStartUserIndex = 2;
    state.historyHasOlder = true;
    state.historyLoadingOlder = true;
    state.historyLoadingRequestId = "history-1";

    const page = {
      type: "conversation_history_loaded" as const,
      reqId: "history-1",
      convId: "conv-1",
      entries: [
        { type: "user" as const, text: "u2" },
        { type: "ai" as const, blocks: [text("a"), text("b")], metadata: null },
      ],
      historyStartIndex: 2,
      historyStartUserIndex: 1,
      historyEndIndex: 3,
      historyTotalEntries: 4,
      hasOlderHistory: true,
    };
    // A page that does not end at the loaded block cursor is stale.
    handleEvent(page, state, daemon);
    expect(state.messages).toHaveLength(1);

    state.historyLoadingOlder = true;
    state.historyLoadingRequestId = "history-1";
    handleEvent({ ...page, historyEndBlockIndex: 2 }, state, daemon);

    expect(state.messages.map((message) => message.role === "assistant"
      ? message.blocks.map((block) => block.type === "text" ? block.text : block.type).join("")
      : message.role === "user" ? message.text : message.role)).toEqual(["u2", "abcd"]);
    expect([state.historyStartIndex, state.historyStartBlockIndex, state.historyStartUserIndex]).toEqual([2, 0, 1]);
  });

  test.each(["user", "missing", "short", "different time", "different turn", "wrong range", "folded", "local notice", "switched"])(
    "a split history page at a reused cursor checks the actual head (%s)", mode => {
      const state = createInitialState();
      state.convId = "split";
      const metadata = { startedAt: 5, endedAt: 10, tokens: 4, model: "gpt-5.6-sol" as const, streamTurnId: "old" };
      const tail = { role: "assistant" as const, metadata, blocks: [{ type: "text" as const, text: "original tail" }] };
      const notice = { role: "system" as const, text: "local", metadata: null, localOnly: true as const };
      state.messages = mode === "local notice" ? [notice, tail] : [tail];
      if (mode === "switched") noteConversationOpenRequest(state, "another", "newer");
      state.historyStartIndex = 3;
      state.historyStartBlockIndex = 6;
      state.historyStartUserIndex = 2;
      state.historyHasOlder = state.historyLoadingOlder = true;
      state.historyLoadingRequestId = "before";
      const reload = mock((_id: string) => "fresh");
      const actions = { ...daemon, loadConversation: reload };
      const page: Extract<Event, { type: "conversation_history_loaded" }> = {
        type: "conversation_history_loaded", convId: "split", reqId: "before",
        historyStartIndex: 3, historyStartBlockIndex: 4, historyStartUserIndex: 2,
        historyEndIndex: 3, historyEndBlockIndex: 6, historyTotalEntries: 5, hasOlderHistory: true,
        entries: mode === "missing" || mode === "switched" ? [] : mode === "user" ? [{ type: "user", text: "replacement" }] : [{
          type: "ai",
          metadata: mode === "different time" ? { ...metadata, startedAt: 8 }
            : mode === "different turn" ? { ...metadata, streamTurnId: "new" } : metadata,
          blocks: mode === "short" ? [{ type: "text", text: "single" }]
            : [{ type: "thinking", text: "", elided: { entry: 3, block: mode === "wrong range" ? 3 : 4, end: 6 } }],
        }],
      };
      handleEvent(page, state, actions);
      expect(state.historyLoadingOlder).toBe(false);
      expect(state.historyLoadingRequestId).toBeNull();
      if (mode === "switched") {
        expect(state.conversationOpenRequest).toEqual({ convId: "another", reqId: "newer" });
        expect(reload).not.toHaveBeenCalled();
      } else if (mode === "folded" || mode === "local notice") {
        expect(state.historyStartBlockIndex).toBe(4);
        expect(state.messages.at(-1)).toMatchObject({ role: "assistant", blocks: [{ type: "thinking" }, ...tail.blocks] });
        if (mode === "local notice") expect(state.messages[0]).toBe(notice);
        expect(reload).not.toHaveBeenCalled();
      } else {
        expect(state.messages).toEqual([tail]);
        expect(state.historyStartBlockIndex).toBe(6);
        expect(state.conversationOpenRequest).toEqual({ convId: "split", reqId: "fresh" });
        handleEvent(page, state, actions);
        expect(reload).toHaveBeenCalledTimes(1);
      }
    });

  test("subtracts persisted rounds from live blocks when the window starts inside the active entry", () => {
    const call = (id: string) => ({ type: "tool_call" as const, toolCallId: id, toolName: "Bash", input: {}, summary: "" });
    const result = (id: string) => ({ type: "tool_result" as const, toolCallId: id, toolName: "Bash", output: "", isError: false });
    const local = [
      { type: "text" as const, text: "a" }, call("1"), result("1"),
      { type: "text" as const, text: "b" }, call("2"), result("2"),
      { type: "text" as const, text: "live" },
    ];
    const tail = { type: "ai" as const, blocks: local.slice(3, 6), metadata: null };

    expect(subtractLoadedAssistantPrefix(local, [tail], 3)).toEqual([{ type: "text", text: "live" }]);
    expect(subtractLoadedAssistantPrefix(local, [{ ...tail, blocks: local.slice(0, 6) }])).toEqual([{ type: "text", text: "live" }]);
    // A tail that does not line up with the live blocks leaves them untouched.
    expect(subtractLoadedAssistantPrefix(local, [tail], 2)).toEqual(local);
  });

  test("keeps loaded leading blocks when a canonical update starts inside that AI entry", () => {
    const text = (value: string) => ({ type: "text" as const, text: value });
    const refresh = {
      type: "history_updated" as const,
      convId: "conv-1",
      entries: [{ type: "ai" as const, blocks: [text("c"), text("d"), text("e")], metadata: null }],
      historyStartIndex: 1,
      historyStartBlockIndex: 2,
      historyStartUserIndex: 1,
      historyTotalEntries: 2,
      hasOlderHistory: true,
      contextTokens: 10,
      toolOutputsIncluded: false,
    };
    const joined = (state: RenderState) => state.messages.map((message) => message.role === "assistant"
      ? message.blocks.map((block) => block.type === "text" ? block.text : block.type).join("")
      : message.role === "user" ? message.text : message.role);

    const state = createInitialState();
    state.convId = "conv-1";
    state.messages = [
      { role: "user", text: "u1", metadata: null },
      { role: "assistant", blocks: [text("a"), text("b"), text("c")], metadata: null },
    ];
    handleEvent(refresh, state, daemon);
    expect(joined(state)).toEqual(["u1", "abcde"]);
    expect([state.historyStartIndex, state.historyStartBlockIndex]).toEqual([0, 0]);

    // Without the leading blocks locally, adopt the refresh's own window.
    const partial = createInitialState();
    partial.convId = "conv-1";
    partial.messages = [{ role: "assistant", blocks: [text("a")], metadata: null }];
    partial.historyStartIndex = 1;
    handleEvent(refresh, partial, daemon);
    expect(joined(partial)).toEqual(["cde"]);
    expect([partial.historyStartIndex, partial.historyStartBlockIndex, partial.historyHasOlder]).toEqual([1, 2, true]);
  });

  for (const kind of ["login", "voice", "offline"] as const) {
    test(`the ${kind} echo does not consume a real entry in a retained history prefix`, () => {
      const state = createInitialState();
      state.convId = "conv-1";
      const echo = { role: "user", text: "still here", metadata: null } as const;
      if (kind === "login") state.pendingAuthQueue.push({ convId: state.convId, echo });
      if (kind === "voice") state.voiceMessage = { message: echo, phase: "transcribing", frameIndex: 0 };
      if (kind === "offline") state.unconfirmedSends.push({ convId: "conv-1", startedAt: 2, sentAt: 2, offline: true, message: echo });
      const peer = { role: "user", text: "peer", metadata: null } as const;
      state.messages = [{ role: "user", text: "first", metadata: null }, echo, peer];
      state.historyTotalEntries = 2;
      handleEvent({
        type: "history_updated", convId: "conv-1", entries: [{ type: "user", text: "latest" }],
        historyStartIndex: 2, historyStartUserIndex: 2, historyTotalEntries: 3, hasOlderHistory: true,
        contextTokens: 10, toolOutputsIncluded: false,
      }, state, daemon);
      expect(state.messages).toContain(peer);
      expect(state.messages.filter(row => row === echo)).toHaveLength(1);
    });
  }

  test("a peer entry with an offline prompt's clock survives the history refresh", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    const metadata = { startedAt: 12, endedAt: 12, model: "gpt-5.5", tokens: 0 };
    const echo = { role: "user", text: "still offline", metadata } as const;
    state.unconfirmedSends.push({ convId: state.convId, startedAt: 12, sentAt: 12, offline: true, message: echo });
    handleEvent({
      type: "history_updated", convId: state.convId,
      entries: [{ type: "user", text: "sent elsewhere", metadata }],
      historyStartIndex: 0, historyStartUserIndex: 0, historyTotalEntries: 1, hasOlderHistory: false,
      contextTokens: 10, toolOutputsIncluded: false,
    }, state, daemon);
    expect(state.messages.map(row => row.role === "user" && row.text)).toEqual(["sent elsewhere", "still offline"]);
  });

  test("history refresh keeps the canonical copy of a locally echoed direct turn", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.messages = [
      {
        role: "user",
        text: "older",
        metadata: { startedAt: 1, endedAt: 1, model: "gpt-5.5", tokens: 0 },
      },
      {
        role: "user",
        text: "join call",
        metadata: { startedAt: 2, endedAt: 2, model: "gpt-5.5", tokens: 0 },
      },
    ];
    state.historyStartIndex = 0;
    state.historyStartUserIndex = 0;
    state.historyTotalEntries = 2;

    handleEvent({
      type: "history_updated",
      convId: "conv-1",
      entries: [{
        type: "user",
        text: "join call",
        metadata: { startedAt: 2, endedAt: 2, model: "gpt-5.5", tokens: 9 },
      }],
      historyStartIndex: 2,
      historyStartUserIndex: 1,
      historyTotalEntries: 3,
      hasOlderHistory: true,
      contextTokens: 10,
      toolOutputsIncluded: false,
    }, state, daemon);

    expect(state.messages.map(message => message.role === "user" && message.text)).toEqual(["older", "join call"]);
    expect(state.messages[1]?.metadata?.tokens).toBe(9);
  });

  test("a refresh distinguishes simultaneous phone and terminal messages from an optimistic copy", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    const metadata = { startedAt: 2, endedAt: 2, model: "gpt-5.5", tokens: 0 };
    state.messages = [{ role: "user", text: "first", metadata }];
    handleEvent({
      type: "history_updated", convId: "conv-1",
      entries: [
        { type: "user", text: "first", metadata: { ...metadata, messageId: "term1" } },
        { type: "user", text: "second", metadata: { ...metadata, messageId: "phone" } },
      ],
      historyStartIndex: 1, historyStartUserIndex: 0, historyTotalEntries: 3, hasOlderHistory: true,
      contextTokens: 10, toolOutputsIncluded: false,
    }, state, daemon);
    expect(state.messages.map(m => m.metadata?.messageId)).toEqual(["term1", "phone"]);
  });

  test("drops invalid ranges and resets scroll after a destructive canonical rewrite", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.messages = [{ role: "user", text: "removed old turn", metadata: null }];
    state.historyStartIndex = 0;
    state.historyHasOlder = false;
    state.scrollOffset = 50;

    handleEvent({
      type: "history_updated",
      convId: "conv-1",
      entries: [{ type: "user", text: "remaining" }],
      historyStartIndex: 4,
      historyStartUserIndex: 2,
      historyTotalEntries: 5,
      hasOlderHistory: true,
      resetHistoryWindow: true,
      contextTokens: 10,
      toolOutputsIncluded: false,
    }, state, daemon);

    expect(state.messages).toMatchObject([{ role: "user", text: "remaining" }]);
    expect(state.historyStartIndex).toBe(4);
    expect(state.scrollOffset).toBe(0);
  });
});

describe("context compaction status events", () => {
  test("replaces the spinner with a retained marker below completed assistant content", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.pendingAI = createPendingAI(100, state.model);
    state.pendingAI.blocks.push({ type: "text", text: "work before compaction" });

    handleEvent({
      type: "context_compaction_status",
      convId: "conv-1",
      active: true,
      startedAt: 123,
    }, state, daemon);
    expect(state.contextCompactionStartedAt).toBe(123);

    handleEvent({
      type: "context_compaction_status",
      convId: "conv-1",
      active: false,
      completedAt: 456,
    }, state, daemon);
    expect(state.contextCompactionStartedAt).toBeNull();
    expect(state.messages).toHaveLength(2);
    expect(state.messages[0]).toMatchObject({
      role: "assistant",
      blocks: [{ type: "text", text: "work before compaction" }],
    });
    expect(state.messages[1]).toMatchObject({
      role: "system",
      text: CONTEXT_COMPACTION_FINISHED_TEXT,
      metadata: {
        startedAt: 456,
        endedAt: 456,
        kind: CONTEXT_COMPACTION_FINISHED_KIND,
      },
    });
    expect(state.pendingAI?.blocks).toEqual([]);
    expect(state.suppressPendingAIMetadataStartedAt).toBe(100);

    // A same-conversation refresh can load the durable marker just before the
    // matching completion event; do not retain it twice.
    handleEvent({
      type: "context_compaction_status",
      convId: "conv-1",
      active: false,
      completedAt: 456,
    }, state, daemon);
    expect(state.messages.filter((message) => message.role === "system")).toHaveLength(1);
  });

  test("a message waiting for sign-in stays available to Ctrl-W after compaction", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    waitForSignIn(state, { role: "user", text: "still waiting", metadata: null });

    handleEvent({ type: "context_compaction_status", convId: state.convId, active: false, completedAt: 456 }, state, daemon);
    openEditMessageModal(state);
    expect(state.editMessagePrompt?.items).toHaveLength(1);
    expect(confirmEditMessage(state)).toEqual({ action: "edit_waiting" });
    expect(state.inputBuffer).toBe("still waiting");
    expect(state.pendingAuthQueue).toHaveLength(0);
  });

  test("a peer message with the transcription's clock still belongs to the checkpoint", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    const metadata = { startedAt: 100, endedAt: null, model: state.model, tokens: 0 };
    const message = { role: "user" as const, text: "⠋ Transcribing…", metadata };
    state.voiceMessage = { message, phase: "transcribing", frameIndex: 0 };
    state.messages = [message, { role: "user", text: "peer", metadata: { ...metadata, endedAt: 100, messageId: "phone" } }];

    handleEvent({ type: "context_compaction_status", convId: state.convId, active: false, completedAt: 456 }, state, daemon);
    openEditMessageModal(state);
    expect(state.editMessagePrompt?.items.map(item => item.text)).toEqual([message.text]);
  });

  test("immediately locks user messages represented by a completed compaction", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.messages.push({
      role: "user",
      text: "now represented",
      metadata: null,
      contextCheckpoint: { contextTokens: 123_000, editable: true },
    });

    handleEvent({
      type: "context_compaction_status",
      convId: "conv-1",
      active: false,
      completedAt: 456,
    }, state, daemon);

    expect(state.messages[0]).toMatchObject({
      role: "user",
      contextCheckpoint: { contextTokens: 123_000, editable: false },
    });
  });
});

function summary(overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id: "conv-1",
    provider: "openai",
    model: "gpt-5.5",
    effort: "high",
    fastMode: false,
    createdAt: 1,
    updatedAt: 1,
    messageCount: 0,
    title: "Existing chat",
    marked: false,
    pinned: false,
    streaming: false,
    unread: false,
    sortOrder: 1,
    ...overrides,
  };
}

describe("restored conversation sidebar selection", () => {
  function browsing() {
    const state = createInitialState();
    state.sidebar.open = true;
    state.sidebar.listLoaded = true;
    state.sidebar.folders = [{ id: "work", name: "work", parentId: null, createdAt: 1, updatedAt: 1, pinned: false, sortOrder: 0 }];
    state.sidebar.conversations = [summary({ id: "reading" })];
    focusConversationById(state.sidebar, "reading");
    return state;
  }

  const restored = summary({ id: "restored", folderId: "work" });
  for (const reqId of [undefined, "restore_other_1"]) {
    test(`another client's restore leaves Enter on the selected conversation (request ${reqId})`, () => {
      const state = browsing();
      handleEvent({ type: "conversation_restored", reqId, summary: restored }, state, daemon);
      handleEvent({ type: "sidebar_state_patched", conversations: [restored] }, state, daemon);
      expect(state.sidebar.conversations.some(row => row.id === "restored")).toBe(true);
      expect(handleSidebarAction("nav_select", state.sidebar)).toEqual({ type: "select", convId: "reading" });
      expect(state.sidebar.currentFolderId).toBeNull();
    });
  }

  test("the requesting TUI still selects its clone, undo and redo results", () => {
    const client = new DaemonClient(() => {}, "mock", false);
    const commands: Command[] = [];
    client.send = command => { commands.push(command); };
    client.cloneConversation("reading");
    client.undoDelete();
    client.redoDelete();
    expect(commands).toHaveLength(3);
    for (const command of commands) {
      const state = browsing();
      const reqId = "reqId" in command ? command.reqId : undefined;
      handleEvent({ type: "conversation_restored", reqId, summary: restored }, state, client);
      expect(handleSidebarAction("nav_select", state.sidebar)).toEqual({ type: "select", convId: "restored" });
      expect(state.sidebar.currentFolderId).toBe("work");
    }
  });
});

describe("conversation creation sidebar selection", () => {
  for (const panelFocus of ["chat", "sidebar"] as const) {
    test(`selects the created conversation while ${panelFocus} is focused`, () => {
      const state = createInitialState();
      state.panelFocus = panelFocus;
      state.sidebar.open = true;
      state.sidebar.conversations = [summary({ id: "old-conv" })];
      state.sidebar.selectedItem = { type: "conversation", id: "old-conv" };
      state.sidebar.selectedId = "old-conv";

      handleEvent({
        type: "conversation_created",
        convId: "new-conv",
        provider: "openai",
        model: "gpt-5.5",
        effort: "high",
        fastMode: false,
      }, state, daemon);
      handleEvent({
        type: "conversation_updated",
        summary: summary({ id: "new-conv", title: "New chat", sortOrder: 2 }),
      }, state, daemon);

      expect(state.panelFocus).toBe(panelFocus);
      expect(state.sidebar.selectedItem).toEqual({ type: "conversation", id: "new-conv" });
      expect(state.sidebar.selectedId).toBe("new-conv");
      expect(state.sidebar.pendingFocusItem).toBeNull();
    });
  }
});

describe("optimistic conversation creation", () => {
  function folder(id: string, parentId: string | null = null): FolderSummary {
    return { id, name: id, parentId, createdAt: 1, updatedAt: 1, pinned: false, sortOrder: 0 };
  }

  function recordingDaemon(): { actions: DaemonActions; calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      actions: {
        ...daemon,
        subscribe(convId) { calls.push(`subscribe:${convId}`); },
        unsubscribe(convId) { calls.push(`unsubscribe:${convId}`); },
      },
    };
  }

  /** A draft in folder "work" whose first message was just sent as "new-conv". */
  function sentDraft(): RenderState {
    const state = createInitialState();
    state.sidebar.open = true;
    state.sidebar.folders = [folder("work"), folder("other")];
    state.sidebar.conversations = [
      summary({ id: "work-chat", folderId: "work", sortOrder: -2 }),
      summary({ id: "other-chat", folderId: "other", sortOrder: -1 }),
    ];
    state.sidebar.currentFolderId = "other";
    state.sidebar.selectedItem = { type: "conversation", id: "other-chat" };
    state.pendingAI = createPendingAI(1_000, "gpt-5.5");
    beginOptimisticConversation(state, {
      convId: "new-conv", provider: "openai", model: "gpt-5.5", effort: "high", fastMode: false,
      folderId: "work", title: "pending",
    });
    return state;
  }

  test("opens and focuses the conversation at the top of its folder before the daemon answers", () => {
    const state = sentDraft();

    expect(state.convId).toBe("new-conv");
    expect(state.sidebar.currentFolderId).toBe("work");
    expect(state.sidebar.selectedItem).toEqual({ type: "conversation", id: "new-conv" });
    const row = state.sidebar.conversations.find(conv => conv.id === "new-conv")!;
    expect(row).toMatchObject({ folderId: "work", streaming: true, sortOrder: -3 });
    expect(isOptimisticConversation(state.sidebar, "new-conv")).toBe(true);
  });

  test("acceptance adopts settings without moving the cursor the user moved", () => {
    const state = sentDraft();
    const { actions, calls } = recordingDaemon();
    // The user browses back to another folder while creation crosses the network.
    focusConversationById(state.sidebar, "other-chat");

    handleEvent({ type: "conversation_created", convId: "new-conv", provider: "openai", model: "gpt-5.5", effort: "xhigh", fastMode: false }, state, actions);
    expect(state.effort).toBe("xhigh");
    handleEvent({ type: "conversation_updated", summary: summary({ id: "new-conv", folderId: "work", sortOrder: -3, streaming: true }) }, state, actions);

    expect(state.convId).toBe("new-conv");
    expect(state.sidebar.currentFolderId).toBe("other");
    expect(state.sidebar.selectedItem).toEqual({ type: "conversation", id: "other-chat" });
    expect(isOptimisticConversation(state.sidebar, "new-conv")).toBe(false);
    expect(state.sidebar.conversations.filter(conv => conv.id === "new-conv")).toHaveLength(1);
    expect(calls).toEqual(["subscribe:new-conv"]);
  });

  test("acceptance after the user opened another conversation does not navigate back", () => {
    const state = sentDraft();
    const { actions, calls } = recordingDaemon();
    beginConversationLoad(state, "other-chat", actions);
    calls.length = 0;

    handleEvent({ type: "conversation_created", convId: "new-conv", provider: "openai", model: "gpt-5.5", effort: "high", fastMode: false }, state, actions);
    handleEvent({ type: "conversation_updated", summary: summary({ id: "new-conv", folderId: "work", sortOrder: -3, streaming: true }) }, state, actions);

    expect(state.convId).toBe("other-chat");
    expect(state.sidebar.currentFolderId).toBe("other");
    expect(state.sidebar.selectedItem).toEqual({ type: "conversation", id: "other-chat" });
    expect(calls).toEqual(["unsubscribe:new-conv"]);
  });

  test("a conversation created by another flow never replaces an open conversation", () => {
    const state = createInitialState();
    state.convId = "open-conv";
    state.sidebar.conversations = [summary({ id: "open-conv" })];
    state.sidebar.selectedItem = { type: "conversation", id: "open-conv" };
    const { actions, calls } = recordingDaemon();

    handleEvent({ type: "conversation_created", convId: "background", provider: "openai", model: "gpt-5.5", effort: "high", fastMode: false }, state, actions);
    handleEvent({ type: "conversation_updated", summary: summary({ id: "background", sortOrder: -1 }) }, state, actions);

    expect(state.convId).toBe("open-conv");
    expect(state.sidebar.selectedItem).toEqual({ type: "conversation", id: "open-conv" });
    expect(calls).toEqual(["unsubscribe:background"]);
  });

  test("a list sent before the daemon processed the creation keeps the row and the open view", () => {
    const state = sentDraft();
    const listed = state.sidebar.conversations.filter(conv => conv.id !== "new-conv");

    handleEvent({ type: "conversations_list", conversations: listed, folders: state.sidebar.folders }, state, daemon);

    expect(state.convId).toBe("new-conv");
    expect(state.sidebar.conversations.map(conv => conv.id)).toContain("new-conv");
    expect(isOptimisticConversation(state.sidebar, "new-conv")).toBe(true);

    handleEvent({ type: "conversations_list", conversations: [...listed, summary({ id: "new-conv", folderId: "work", sortOrder: -3 })], folders: state.sidebar.folders }, state, daemon);
    expect(isOptimisticConversation(state.sidebar, "new-conv")).toBe(false);
  });

  test.each(["history", undefined, "turn_1000_9_other"])("an unrelated failure on a provisional chat never removes its row (%s)", reqId => {
    const state = sentDraft();
    handleEvent({ type: "error", convId: "new-conv", reqId, message: "unrelated" }, state,
      { ...daemon, hasUnresolvedCreation: convId => convId === "new-conv" });
    expect(isOptimisticConversation(state.sidebar, "new-conv")).toBe(true);
    expect(state.convId).toBe("new-conv");
    expect(state.pendingAI).not.toBeNull();
  });

  test("a rejected creation reports the error and returns to the draft", () => {
    const state = sentDraft();

    handleEvent({ type: "error", convId: "new-conv", message: "Not authenticated for provider openai." }, state, daemon);

    expect(state.convId).toBeNull();
    expect(state.pendingAI).toBeNull();
    expect(state.sidebar.conversations.map(conv => conv.id)).not.toContain("new-conv");
    expect(state.sidebar.selectedItem?.type).toBe("conversation");
    expect(state.messages.at(-1)).toMatchObject({ role: "system", text: "✗ Not authenticated for provider openai." });
  });

  test("a creation rejected after the user left it is still reported", () => {
    const state = sentDraft();
    beginConversationLoad(state, "other-chat", daemon);

    handleEvent({ type: "error", convId: "new-conv", message: "Unknown provider: nope" }, state, daemon);

    expect(state.convId).toBe("other-chat");
    expect(state.sidebar.conversations.map(conv => conv.id)).not.toContain("new-conv");
    expect(state.messages.at(-1)).toMatchObject({ role: "system", text: "✗ Could not create conversation: Unknown provider: nope" });
  });
});

describe("disk sync of the shown conversation", () => {
  function assistantBlocks(state: ReturnType<typeof createInitialState>) {
    return state.messages.flatMap((msg) => msg.role === "assistant" ? msg.blocks : []);
  }

  test("canonical same-conversation load replaces non-streaming local assistant tail", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.messages.push(
      { role: "assistant", blocks: [{ type: "text", text: "persisted answer" }], metadata: null },
      { role: "assistant", blocks: [{ type: "text", text: "new local tail" }], metadata: null },
    );

    handleEvent({
      type: "conversation_loaded",
      convId: "conv-1",
      provider: "openai",
      model: "gpt-5.5",
      effort: "high",
      fastMode: false,
      entries: [{ type: "ai", blocks: [{ type: "text", text: "persisted answer" }], metadata: null }],
      contextTokens: null,
      toolOutputsIncluded: false,
    }, state, daemon);

    expect(assistantBlocks(state)).toEqual([
      { type: "text", text: "persisted answer" },
    ]);
  });

  test("preserves only the live pending assistant tail across a stale same-conversation load", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.messages.push({ role: "assistant", blocks: [{ type: "text", text: "persisted answer" }], metadata: null });
    state.pendingAI = {
      role: "assistant",
      blocks: [{ type: "text", text: "new local tail" }],
      metadata: { startedAt: 2, endedAt: null, model: "gpt-5.5", tokens: 0 },
    };

    handleEvent({
      type: "conversation_loaded",
      convId: "conv-1",
      provider: "openai",
      model: "gpt-5.5",
      effort: "high",
      fastMode: false,
      entries: [{ type: "ai", blocks: [{ type: "text", text: "persisted answer" }], metadata: null }],
      contextTokens: null,
      toolOutputsIncluded: false,
    }, state, daemon);

    expect(state.messages).toEqual([
      { role: "assistant", blocks: [{ type: "text", text: "persisted answer" }], metadata: null },
    ]);
    expect(state.pendingAI?.blocks).toEqual([{ type: "text", text: "new local tail" }]);
  });

  test("canonical history update replaces non-streaming local assistant tail", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.messages.push({
      role: "assistant",
      blocks: [
        { type: "text", text: "persisted answer" },
        { type: "thinking", text: "still working" },
        { type: "tool_call", toolCallId: "call-1", toolName: "bash", input: {}, summary: "$ pwd" },
      ],
      metadata: null,
    });

    handleEvent({
      type: "history_updated",
      convId: "conv-1",
      entries: [{ type: "ai", blocks: [{ type: "text", text: "persisted answer" }], metadata: null }],
      contextTokens: null,
      toolOutputsIncluded: false,
    }, state, daemon);

    expect(assistantBlocks(state)).toEqual([
      { type: "text", text: "persisted answer" },
    ]);
  });

  test("history update keeps the live pending assistant tail", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.messages.push({ role: "assistant", blocks: [{ type: "text", text: "persisted answer" }], metadata: null });
    state.pendingAI = {
      role: "assistant",
      blocks: [
        { type: "thinking", text: "still working" },
        { type: "tool_call", toolCallId: "call-1", toolName: "bash", input: {}, summary: "$ pwd" },
      ],
      metadata: { startedAt: 2, endedAt: null, model: "gpt-5.5", tokens: 0 },
    };

    handleEvent({
      type: "history_updated",
      convId: "conv-1",
      entries: [{ type: "ai", blocks: [{ type: "text", text: "persisted answer" }], metadata: null }],
      contextTokens: null,
      toolOutputsIncluded: false,
    }, state, daemon);

    expect(state.messages).toEqual([
      { role: "assistant", blocks: [{ type: "text", text: "persisted answer" }], metadata: null },
    ]);
    expect(state.pendingAI?.blocks).toEqual([
      { type: "thinking", text: "still working" },
      { type: "tool_call", toolCallId: "call-1", toolName: "bash", input: {}, summary: "$ pwd" },
    ]);
  });

  test("does not preserve local assistant content over an incompatible disk rewrite", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.messages.push({
      role: "assistant",
      blocks: [
        { type: "text", text: "old local answer" },
        { type: "text", text: "old local tail" },
      ],
      metadata: null,
    });

    handleEvent({
      type: "history_updated",
      convId: "conv-1",
      entries: [{ type: "ai", blocks: [{ type: "text", text: "new compact summary" }], metadata: null }],
      contextTokens: null,
      toolOutputsIncluded: false,
    }, state, daemon);

    expect(assistantBlocks(state)).toEqual([
      { type: "text", text: "new compact summary" },
    ]);
  });

  test("preserves expanded tool output across a compact same-conversation load", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.showToolOutput = true;
    state.messages.push({
      role: "assistant",
      blocks: [
        { type: "tool_call", toolCallId: "call-1", toolName: "bash", input: {}, summary: "$ make" },
        { type: "tool_result", toolCallId: "call-1", toolName: "bash", output: "full output", isError: false },
      ],
      metadata: null,
    });

    handleEvent({
      type: "conversation_loaded",
      convId: "conv-1",
      provider: "openai",
      model: "gpt-5.5",
      effort: "high",
      fastMode: false,
      entries: [{
        type: "ai",
        blocks: [
          { type: "tool_call", toolCallId: "call-1", toolName: "bash", input: {}, summary: "$ make" },
          { type: "tool_result", toolCallId: "call-1", toolName: "", output: "", isError: false },
        ],
        metadata: null,
      }],
      contextTokens: null,
      toolOutputsIncluded: false,
    }, state, daemon);

    expect(state.showToolOutput).toBe(true);
    expect(state.messages[0]).toMatchObject({
      role: "assistant",
      blocks: [
        { type: "tool_call", toolCallId: "call-1" },
        { type: "tool_result", toolCallId: "call-1", toolName: "bash", output: "full output", isError: false },
      ],
    });
  });

  test.each(["all", "middle", "legacy"])("reused provider call IDs keep each output in its own turn (%s)", view => {
    const state = createInitialState();
    state.convId = "chat";
    const blocks = (n: number, output = "") => [
      { type: "tool_call" as const, toolCallId: "call_0", toolName: "bash", input: {}, summary: "run" },
      { type: "tool_result" as const, toolCallId: "call_0", toolName: "bash", isError: false, output,
        ...(view === "legacy" ? {} : { outputRef: String(n) }) },
    ];
    const outputs = ["older", "middle", "latest"].map((output, n) =>
      ({ toolCallId: "call_0", output, ...(view === "legacy" ? {} : { outputRef: String(n) }) }));
    const indexes = view === "middle" ? [1] : [0, 1, 2];
    const rows = () => indexes.map(n => ({ type: "ai" as const, blocks: blocks(n), metadata: null }));
    const load = () => handleEvent({
      type: "conversation_loaded", convId: "chat", provider: "openai", model: "gpt-5.5", effort: "high", fastMode: false,
      entries: rows(), toolOutputsIncluded: false, contextTokens: null,
    }, state, daemon);
    const bodies = () => assistantBlocks(state).flatMap(b => b.type === "tool_result" ? [b.output] : []);
    load();
    applyToolOutputs(state, outputs);
    expect(bodies()).toEqual(indexes.map(i => outputs[i].output));
    load();
    expect(bodies()).toEqual(indexes.map(i => outputs[i].output));
  });

  test("a late body lookup for an earlier call never replaces a live tool result with that ID", () => {
    const state = createInitialState();
    state.pendingAI = createPendingAI(123, "gpt-5.5");
    const result = (output: string) => ({ type: "tool_result" as const, toolCallId: "call_0", toolName: "bash", isError: false, output });
    state.pendingAI.blocks = [result("live")];
    state.messages = [{ role: "assistant", blocks: [result("")], metadata: null }];
    applyToolOutputs(state, [{ toolCallId: "call_0", output: "older" }]);
    expect(assistantBlocks(state)).toEqual([result("older")]);
    expect(state.pendingAI.blocks).toEqual([result("live")]);
  });

  test.each(["offset", "input", "tool", "position", "same"])("a catch-up does not join output across retry boundaries (%s)", change => {
    const state = createInitialState();
    state.convId = "chat";
    function catchup(next: boolean) {
      const toolName = next && change === "tool" ? "write" : "read";
      const input = next && change === "input" ? { file: "new", count: 1 } : next ? { count: 1, file: "old" } : { file: "old", count: 1 };
      handleEvent({
        type: "streaming_started", convId: "chat", provider: "openai", model: "gpt-5.5", startedAt: 123,
        streamTurnId: "turn", snapshotKind: "catchup", blockOffset: next && change === "offset" ? 2 : 0,
        blocks: [
          { type: "tool_call", toolName, toolCallId: "run", input, summary: next ? "new summary" : "read" },
          { type: "tool_result", toolName, toolCallId: "run", isError: false, output: next ? "" : "previous body",
            outputRef: next && change === "position" ? "~new" : "~old" },
        ],
      }, state, daemon);
    }
    catchup(false);
    catchup(true);
    expect(state.pendingAI!.blocks[1]).toMatchObject({ output: change === "same" ? "previous body" : "" });
  });

  test("a completed command with the same ID cannot consume the live round beyond its own offset", () => {
    const state = createInitialState();
    state.convId = "chat";
    const blocks = (command: string) => [
      { type: "tool_call" as const, toolName: "bash", toolCallId: "run", input: { command }, summary: command },
      { type: "tool_result" as const, toolName: "bash", toolCallId: "run", output: command, isError: false },
    ];
    state.pendingAI = createPendingAI(123, "gpt-5.5");
    state.pendingAIBlockOffset = 2;
    state.pendingAI.blocks = [...blocks("current"), { type: "text", text: "continuing" }];
    handleEvent({ type: "conversation_loaded", convId: "chat", provider: "openai", model: "gpt-5.5", effort: "high", fastMode: false,
      entries: [{ type: "ai", blocks: blocks("previous"), metadata: null }], contextTokens: null, toolOutputsIncluded: true,
      pendingAI: { metadata: state.pendingAI.metadata, blockOffset: 2, blocks: [] },
    }, state, daemon);
    expect(state.pendingAI.blocks).toEqual([...blocks("current"), { type: "text", text: "continuing" }]);
    expect(state.pendingAIBlockOffset).toBe(2);
  });

  test("an empty result arriving with a replacement live round stays empty", () => {
    const state = createInitialState();
    state.convId = "chat";
    state.pendingAI = createPendingAI(123, "gpt-5.5");
    state.pendingAI.blocks = [{ type: "tool_result", toolName: "bash", toolCallId: "run", isError: false, output: "old" }];
    handleEvent({ type: "history_updated", convId: "chat", entries: [], contextTokens: null, toolOutputsIncluded: false,
      pendingAI: { metadata: state.pendingAI.metadata, blockOffset: 2, blocks: [
        { type: "tool_result", toolName: "bash", toolCallId: "run", isError: false, output: "" },
      ] } }, state, daemon);
    expect(state.pendingAI.blocks[0]).toMatchObject({ output: "" });
  });

  test("a stored reply cannot fill a genuinely empty live result after the old page is hidden", () => {
    const state = createInitialState();
    state.pendingAI = createPendingAI(123, "gpt-5.5");
    state.pendingAI.blocks = [{ type: "tool_result", toolCallId: "call_0", toolName: "bash", isError: false, output: "" }];
    applyToolOutputs(state, [{ toolCallId: "call_0", outputRef: "2", output: "earlier" }]);
    expect(state.pendingAI.blocks[0]).toMatchObject({ output: "" });
  });

  test("a partial legacy page cannot choose between two earlier bodies with the same call ID", () => {
    const state = createInitialState();
    const block = { type: "tool_result" as const, toolCallId: "id", toolName: "bash", isError: false, output: "" };
    state.messages = [{ role: "assistant", blocks: [block], metadata: null }];
    applyToolOutputs(state, ["one", "two"].map(output => ({ toolCallId: "id", output })));
    expect(block.output).toBe("");
  });

  test("an ambiguous legacy result can be resolved once its older page is present", () => {
    const state = createInitialState();
    state.convId = "chat";
    state.showToolOutput = true;
    const loadToolOutputs = mock(() => "fetch");
    const row = () => ({ role: "assistant" as const, metadata: null, blocks: [
      { type: "tool_call" as const, toolCallId: "id", toolName: "bash", input: {}, summary: "run" },
      { type: "tool_result" as const, toolCallId: "id", toolName: "bash", isError: false, output: "" },
    ] });
    const reply = () => handleEvent({ type: "tool_outputs_loaded", reqId: "fetch", convId: "chat",
      outputs: ["one", "two"].map(output => ({ toolCallId: "id", output })) }, state, daemon);
    state.messages = [row()];
    presentHistory(state);
    requestVisibleToolOutputs(state, { loadToolOutputs });
    reply();
    requestVisibleToolOutputs(state, { loadToolOutputs });
    expect(loadToolOutputs).toHaveBeenCalledTimes(1);
    state.messages.unshift(row());
    presentHistory(state);
    requestVisibleToolOutputs(state, { loadToolOutputs });
    expect(loadToolOutputs).toHaveBeenCalledTimes(2);
    reply();
    expect(assistantBlocks(state).flatMap(b => b.type === "tool_result" ? [b.output] : [])).toEqual(["one", "two"]);
  });

  test("an empty body blocks retries only for its own position", () => {
    const state = createInitialState();
    state.convId = "chat";
    state.showToolOutput = true;
    const loadToolOutputs = mock(() => "fetch");
    const add = (outputRef: string) => state.messages.push({ role: "assistant", metadata: null, blocks: [
      { type: "tool_call", toolCallId: "run", toolName: "bash", input: {}, summary: "run" },
      { type: "tool_result", toolCallId: "run", outputRef, toolName: "bash", isError: false, output: "" },
    ] });
    add("1");
    presentHistory(state);
    requestVisibleToolOutputs(state, { loadToolOutputs });
    handleEvent({ type: "tool_outputs_loaded", reqId: "fetch", convId: "chat",
      outputs: [{ toolCallId: "run", outputRef: "1", output: "" }] }, state, daemon);
    requestVisibleToolOutputs(state, { loadToolOutputs });
    expect(loadToolOutputs).toHaveBeenCalledTimes(1);
    add("7");
    presentHistory(state);
    requestVisibleToolOutputs(state, { loadToolOutputs });
    expect(loadToolOutputs).toHaveBeenCalledTimes(2);
  });

  function outputReload() {
    const state = createInitialState();
    const calls: string[][] = [];
    const actions: DaemonActions = {
      ...daemon, loadToolOutputs(_convId, ids) { calls.push(ids ?? []); return "fetch-" + calls.length; },
    };
    const load = (historyRev: string) => {
      handleEvent({
        type: "conversation_loaded", convId: "chat", provider: "openai", model: "gpt-5.5", effort: "high", fastMode: false,
        historyRev, contextTokens: null, toolOutputsIncluded: false,
        entries: [{ type: "ai", metadata: null, blocks: [
          { type: "tool_call", toolCallId: "run", toolName: "bash", input: {}, summary: "$ make" },
          { type: "tool_result", toolCallId: "run", toolName: "bash", output: "", isError: false },
        ] }],
      }, state, actions);
      presentHistory(state);
    };
    const reply = (reqId: string, output: string) => handleEvent({
      type: "tool_outputs_loaded", convId: "chat", reqId, outputs: [{ toolCallId: "run", output }],
    }, state, actions);
    state.showTurnWork = true;
    load("first");
    return { state, actions, calls, load, reply };
  }

  test("a trim while disconnected invalidates fetched output even when the compact rows are identical", () => {
    const { state, actions, calls, load, reply } = outputReload();
    state.showToolOutput = true;
    presentHistory(state);
    requestVisibleToolOutputs(state, actions);
    reply("fetch-1", "before trim");
    load("first");
    requestVisibleToolOutputs(state, actions);
    expect(calls).toEqual([["run"]]);
    expect(assistantBlocks(state)[1]).toMatchObject({ output: "before trim" });
    load("after-trim");
    requestVisibleToolOutputs(state, actions);
    expect(calls).toEqual([["run"], ["run"]]);
    reply("fetch-2", "[Output removed by /trim]");
    expect(assistantBlocks(state)[1]).toMatchObject({ output: "[Output removed by /trim]" });
  });

  test("a reload during tool expansion replaces its outstanding fetch without losing the expansion", () => {
    const { state, actions, calls, load, reply } = outputReload();
    state.showToolOutputAfterLoad = true;
    requestToolOutputs(state, actions, ["run"]);
    load("after-trim");
    requestElidedBlocksIfNeeded(state, actions);
    reply("fetch-1", "before trim");
    expect(calls).toEqual([["run"], ["run"]]);
    expect(assistantBlocks(state)[1]).toMatchObject({ output: "" });
    reply("fetch-2", "after trim");
    expect(state.showToolOutput).toBe(true);
    expect(assistantBlocks(state)[1]).toMatchObject({ output: "after trim" });
  });

  test("fetches only the result a compact same-conversation load introduced", () => {
    const loadRequests: string[][] = [];
    const localDaemon: DaemonActions = {
      ...daemon,
      loadToolOutputs(_convId, toolCallIds) { loadRequests.push(toolCallIds ?? []); },
    };
    const state = createInitialState();
    state.convId = "conv-1";
    state.showToolOutput = true;
    state.messages.push({
      role: "assistant",
      blocks: [
        { type: "tool_call", toolCallId: "call-1", toolName: "bash", input: {}, summary: "$ make" },
        { type: "tool_result", toolCallId: "call-1", toolName: "bash", output: "full output", isError: false },
      ],
      metadata: null,
    });

    handleEvent({
      type: "conversation_loaded",
      convId: "conv-1",
      provider: "openai",
      model: "gpt-5.5",
      effort: "high",
      fastMode: false,
      entries: [{
        type: "ai",
        blocks: [
          { type: "tool_call", toolCallId: "call-1", toolName: "bash", input: {}, summary: "$ make" },
          { type: "tool_result", toolCallId: "call-1", toolName: "", output: "", isError: false },
          { type: "tool_call", toolCallId: "sleep-1", toolName: "chrono", input: {}, summary: "sleep: 1h" },
          { type: "tool_result", toolCallId: "sleep-1", toolName: "", output: "", isError: false },
        ],
        metadata: null,
      }],
      contextTokens: null,
      toolOutputsIncluded: false,
    }, state, localDaemon);

    expect(state.showToolOutput).toBe(true);
    expect(loadRequests).toEqual([]);
    presentHistory(state);
    requestVisibleToolOutputs(state, localDaemon);
    expect(loadRequests).toEqual([["sleep-1"]]);
  });

  test("re-fetches a visible tool body replaced by a folded history run", () => {
    const requests: string[][] = [];
    const localDaemon: DaemonActions = {
      ...daemon,
      loadToolOutputs(_convId, ids) { requests.push(ids ?? []); return `req-${requests.length}`; },
    };
    const state = createInitialState();
    state.convId = "conv-1";
    state.showToolOutput = true;
    const blocks = () => [
      { type: "tool_call" as const, toolCallId: "run", toolName: "bash", input: {}, summary: "$ make" },
      { type: "tool_result" as const, toolCallId: "run", toolName: "bash", output: "", isError: false },
    ];
    state.messages.push({ role: "assistant", blocks: blocks(), metadata: null });
    presentHistory(state);
    requestVisibleToolOutputs(state, localDaemon);
    handleEvent({ type: "tool_outputs_loaded", convId: "conv-1", reqId: "req-1",
      outputs: [{ toolCallId: "run", output: "built" }] }, state, localDaemon);
    presentHistory(state);
    requestVisibleToolOutputs(state, localDaemon);
    expect(requests).toEqual([["run"]]);

    // A Chat subscription's refresh can hide a whole run, including its tool
    // results. Loading the run returns the blocks with their bodies omitted.
    handleEvent({
      type: "history_updated", convId: "conv-1", contextTokens: null, toolOutputsIncluded: false,
      entries: [{ type: "ai", metadata: null, blocks: [
        { type: "thinking", text: "", elided: { entry: 0, block: 0, end: 2, tool: true } },
        { type: "text", text: "done" },
      ] }],
    }, state, localDaemon);
    state.elidedBlocksRequestId = "blocks";
    handleEvent({ type: "display_blocks_loaded", reqId: "blocks", convId: "conv-1",
      ranges: [{ entry: 0, start: 0, blocks: blocks() }] }, state, localDaemon);
    presentHistory(state);
    requestVisibleToolOutputs(state, localDaemon);
    expect(requests).toEqual([["run"], ["run"]]);
    handleEvent({ type: "tool_outputs_loaded", convId: "conv-1", reqId: "req-2",
      outputs: [{ toolCallId: "run", output: "built" }] }, state, localDaemon);
    expect(state.messages[0]).toMatchObject({ blocks: [{}, { output: "built" }, {}] });
  });

  test("does not re-request a body that loaded empty on every frame", () => {
    const requests: string[][] = [];
    const localDaemon: DaemonActions = {
      ...daemon,
      loadToolOutputs(_convId, toolCallIds) { requests.push(toolCallIds ?? []); return `req-${requests.length}`; },
    };
    const state = createInitialState();
    state.convId = "conv-1";
    state.showToolOutput = true;
    state.messages.push({
      role: "assistant",
      blocks: [
        { type: "tool_call", toolCallId: "quiet", toolName: "bash", input: {}, summary: "$ true" },
        { type: "tool_result", toolCallId: "quiet", toolName: "", output: "", isError: false },
      ],
      metadata: null,
    });
    presentHistory(state);
    requestVisibleToolOutputs(state, localDaemon);
    expect(requests).toEqual([["quiet"]]);

    handleEvent({ type: "tool_outputs_loaded", reqId: "req-1", convId: "conv-1", outputs: [{ toolCallId: "quiet", output: "" }] }, state, localDaemon);
    presentHistory(state);
    requestVisibleToolOutputs(state, localDaemon);
    requestVisibleToolOutputs(state, localDaemon);

    expect(requests).toEqual([["quiet"]]);
    expect(state.toolOutputsLoading).toBe(false);
  });

  test("keeps an expanded, scrolled viewport on the same output row across a compact history update", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.cols = 80;
    state.showToolOutput = true;
    state.layout.messageAreaHeight = 8;
    const blocks = (output: string) => [
      { type: "tool_call" as const, toolCallId: "call-1", toolName: "bash", input: {}, summary: "$ make" },
      { type: "tool_result" as const, toolCallId: "call-1", toolName: "bash", output, isError: false },
      { type: "text" as const, text: Array.from({ length: 30 }, (_, i) => `after ${i + 1}`).join("\n") },
    ];
    state.messages.push({ role: "assistant", blocks: blocks(Array.from({ length: 30 }, (_, i) => `out ${i + 1}`).join("\n")), metadata: null });
    state.scrollOffset = 40;
    const topVisibleLine = () => {
      const lines = buildMessageLines(state, state.cols).lines.map(line => line.replace(/\x1b\[[0-9;]*m/g, ""));
      return lines[getViewStartFor(lines.length, state.layout.messageAreaHeight, state.scrollOffset)];
    };
    expect(topVisibleLine()).toBe("    out 13");

    handleEvent({
      type: "history_updated",
      convId: "conv-1",
      entries: [{ type: "ai", blocks: blocks(""), metadata: null }],
      contextTokens: null,
      toolOutputsIncluded: false,
    }, state, daemon);

    expect(topVisibleLine()).toBe("    out 13");
  });

  test("preserves expanded tool output across a compact history update", () => {
    let loadToolOutputsCalls = 0;
    const localDaemon: DaemonActions = {
      ...daemon,
      loadToolOutputs() { loadToolOutputsCalls += 1; },
    };
    const state = createInitialState();
    state.convId = "conv-1";
    state.showToolOutput = true;
    state.messages.push({
      role: "assistant",
      blocks: [
        { type: "tool_call", toolCallId: "call-1", toolName: "bash", input: {}, summary: "$ make" },
        { type: "tool_result", toolCallId: "call-1", toolName: "bash", output: "full output", isError: false },
      ],
      metadata: null,
    });

    handleEvent({
      type: "history_updated",
      convId: "conv-1",
      entries: [{
        type: "ai",
        blocks: [
          { type: "tool_call", toolCallId: "call-1", toolName: "bash", input: {}, summary: "$ make" },
          { type: "tool_result", toolCallId: "call-1", toolName: "", output: "", isError: false },
        ],
        metadata: null,
      }],
      contextTokens: null,
      toolOutputsIncluded: false,
    }, state, localDaemon);

    expect(state.showToolOutput).toBe(true);
    presentHistory(state);
    requestVisibleToolOutputs(state, localDaemon);
    expect(loadToolOutputsCalls).toBe(0);
    expect(state.messages[0]).toMatchObject({
      role: "assistant",
      blocks: [
        { type: "tool_call", toolCallId: "call-1" },
        { type: "tool_result", toolCallId: "call-1", toolName: "bash", output: "full output", isError: false },
      ],
    });
  });

  test("fetches only a newly introduced deferred-sleep result after a compact history update", () => {
    const loadRequests: string[][] = [];
    const localDaemon: DaemonActions = {
      ...daemon,
      loadToolOutputs(_convId, toolCallIds) { loadRequests.push(toolCallIds ?? []); },
    };
    const state = createInitialState();
    state.convId = "conv-1";
    state.showToolOutput = true;
    state.messages.push({
      role: "assistant",
      blocks: [
        { type: "tool_call", toolCallId: "call-1", toolName: "bash", input: {}, summary: "$ make" },
        { type: "tool_result", toolCallId: "call-1", toolName: "bash", output: "full output", isError: false },
        { type: "tool_call", toolCallId: "sleep-1", toolName: "chrono", input: {}, summary: "sleep: 1h" },
      ],
      metadata: null,
    });

    handleEvent({
      type: "history_updated",
      convId: "conv-1",
      entries: [{
        type: "ai",
        blocks: [
          { type: "tool_call", toolCallId: "call-1", toolName: "bash", input: {}, summary: "$ make" },
          { type: "tool_result", toolCallId: "call-1", toolName: "", output: "", isError: false },
          { type: "tool_call", toolCallId: "sleep-1", toolName: "chrono", input: {}, summary: "sleep: 1h" },
          { type: "tool_result", toolCallId: "sleep-1", toolName: "", output: "", isError: false },
        ],
        metadata: null,
      }],
      contextTokens: null,
      toolOutputsIncluded: false,
    }, state, localDaemon);

    expect(state.showToolOutput).toBe(true);
    presentHistory(state);
    requestVisibleToolOutputs(state, localDaemon);
    expect(state.toolOutputsLoading).toBe(true);
    expect(loadRequests).toEqual([["sleep-1"]]);

    handleEvent({
      type: "tool_outputs_loaded",
      convId: "conv-1",
      outputs: [
        { toolCallId: "sleep-1", output: "Sleep interrupted after 9s because the user sent a message (requested 1h)." },
      ],
    }, state, localDaemon);

    expect(state.toolOutputsLoading).toBe(false);
    expect(state.messages[0]).toMatchObject({
      role: "assistant",
      blocks: [
        { type: "tool_call", toolCallId: "call-1" },
        { type: "tool_result", toolCallId: "call-1", output: "full output" },
        { type: "tool_call", toolCallId: "sleep-1" },
        {
          type: "tool_result",
          toolCallId: "sleep-1",
          output: "Sleep interrupted after 9s because the user sent a message (requested 1h).",
        },
      ],
    });
  });
});

describe("user_message images", () => {
  test("a queue edit or reorder cannot put the wrong photo on a delivered prompt", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    const image = (data: string) => ({ mediaType: "image/png" as const, base64: Buffer.from(data).toString("base64"), sizeBytes: data.length });
    const first = image("one");
    const second = image("two");
    const echoed = { ...second, base64: "", imageId: imageIdForBytes(Buffer.from(second.base64, "base64")) };
    state.queuedMessages.push({ id: "q", convId: "conv-1", text: "look", timing: "message-end", images: [first, second], source: "daemon", createdAt: 1 });
    handleEvent({ type: "user_message", convId: "conv-1", text: "look", startedAt: 5000, queueId: "q", images: [echoed, first] }, state, daemon);
    expect(state.messages.at(-1)).toMatchObject({ role: "user", images: [echoed, first] });
  });

  test("a delivered queued message keeps the bytes this client sent when the echo carries only ids", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    const sent = { mediaType: "image/png" as const, base64: "iVBORw0KGgo=", sizeBytes: 300_000 };
    const echoed = { mediaType: "image/png" as const, base64: "", sizeBytes: 300_000, imageId: imageIdForBytes(Buffer.from(sent.base64, "base64")), width: 800, height: 600 };
    state.queuedMessages.push({ id: "queue-img", optimistic: true, convId: "conv-1", text: "look", timing: "message-end", images: [sent], source: "daemon", createdAt: 1 });
    handleEvent({ type: "user_message", convId: "conv-1", text: "look", startedAt: 5_000, queueId: "queue-img", images: [echoed] } as Event, state, daemon);
    expect(state.messages.at(-1)).toMatchObject({ role: "user", images: [sent] });
    // Another client's message: the ids are all there is, and a preview is fetched.
    handleEvent({ type: "user_message", convId: "conv-1", text: "theirs", startedAt: 6_000, queueId: "queue-other", images: [echoed] } as Event, state, daemon);
    expect(state.messages.at(-1)).toMatchObject({ role: "user", images: [echoed] });
  });
});

describe("instant steering display", () => {
  test("keeps the preempted partial reply above the steer without duplicating it on completion", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    const event = (value: Record<string, unknown>) => handleEvent({ convId: "conv-1", ...value } as Event, state, daemon);
    event({ type: "streaming_started", provider: "openai", model: "gpt-5.5", startedAt: 1_000, snapshotKind: "start" });
    // A reasoning summary can open without ever producing text.
    event({ type: "block_start", blockType: "thinking" });
    event({ type: "block_start", blockType: "text" });
    event({ type: "text_chunk", text: "I'll draw a cozy cat" });
    event({ type: "user_message", text: "3 ducks!", startedAt: 2_000, queueId: "steer-1" });
    event({ type: "block_start", blockType: "text" });
    event({ type: "text_chunk", text: "Three ducks it is!" });
    event({
      type: "message_complete",
      blocks: [{ type: "text", text: "I'll draw a cozy cat" }, { type: "text", text: "Three ducks it is!" }],
      endedAt: 3_000,
      tokens: 5,
    });

    expect(state.messages.map(message => message.role === "assistant"
      ? message.blocks.filter(block => block.type === "text").map(block => block.type === "text" ? block.text : "")
      : message.text)).toEqual([
      ["I'll draw a cozy cat"],
      "3 ducks!",
      ["Three ducks it is!"],
    ]);
  });
});

describe("streaming assistant metadata", () => {
  test("carries the work timer on start and heartbeat; injected prompts continue it", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    handleEvent({
      type: "streaming_started", convId: "conv-1", provider: "openai", model: "gpt-5.5",
      startedAt: 137_000, workTimerStartedAt: 3_000, snapshotKind: "start",
    }, state, daemon);
    expect(state.pendingAI?.metadata?.workTimerStartedAt).toBe(3_000);
    handleEvent({
      type: "user_message", convId: "conv-1", text: "automatic", startedAt: 140_000,
      automation: { kind: "goal_continuation" },
    }, state, daemon);
    expect(state.pendingAI?.metadata?.workTimerStartedAt).toBe(3_000);
    handleEvent({
      type: "user_message", convId: "conv-1", text: "human", startedAt: 145_000,
    }, state, daemon);
    expect(state.pendingAI?.metadata?.workTimerStartedAt).toBe(3_000);
    handleEvent({
      type: "streaming_started", convId: "conv-1", provider: "openai", model: "gpt-5.5",
      startedAt: 137_000, workTimerStartedAt: 3_000, snapshotKind: "heartbeat",
    }, state, daemon);
    expect(state.pendingAI?.metadata?.workTimerStartedAt).toBe(3_000);
  });
  for (const scrollOffset of [0, 20]) {
    for (const automated of [false, true]) {
      test(`incoming ${automated ? "background" : "user"} message preserves scroll offset ${scrollOffset}, including duplicate delivery`, () => {
        const state = createInitialState();
        state.convId = "conv-1";
        state.scrollOffset = scrollOffset;
        const event = {
          type: "user_message" as const,
          convId: "conv-1",
          text: automated ? "[notification] Background task completed" : "next question",
          startedAt: 2,
          ...(automated ? {
            queueId: "completion-1",
            automation: { kind: "background_task_completion" as const, sourceId: "exec:test" },
          } : {}),
        };

        handleEvent(event, state, daemon);
        expect(state.scrollOffset).toBe(scrollOffset);
        handleEvent(event, state, daemon);
        expect(state.scrollOffset).toBe(scrollOffset);
        expect(state.messages).toHaveLength(1);
      });
    }
  }

  test("preserves automated-message provenance on a live user event", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.model = "gpt-5.5";

    handleEvent({
      type: "user_message",
      convId: "conv-1",
      text: "scheduled work",
      startedAt: 2,
      queueId: "chrono:test:2",
      automation: { kind: "chrono_wake", sourceId: "chrono:test" },
    }, state, daemon);

    expect(state.messages.at(-1)?.metadata).toMatchObject({
      queueEntryId: "chrono:test:2",
      automation: { kind: "chrono_wake", sourceId: "chrono:test" },
    });
  });

  test("does not duplicate a queued user turn when canonical history wins the race", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.model = "gpt-5.5";
    state.messages.push({
      role: "user",
      text: "join the call",
      metadata: {
        startedAt: 2,
        endedAt: 2,
        model: "gpt-5.5",
        tokens: 0,
        queueEntryId: "queue-call-1",
      },
    });
    state.queuedMessages.push({
      id: "queue-call-1",
      convId: "conv-1",
      text: "join the call",
      timing: "next-turn",
      createdAt: 1,
    });

    handleEvent({
      type: "user_message",
      convId: "conv-1",
      text: "join the call",
      startedAt: 2,
      queueId: "queue-call-1",
    }, state, daemon);

    expect(state.messages.filter(message => message.role === "user")).toHaveLength(1);
    expect(state.queuedMessages).toHaveLength(0);
  });

  test("does not duplicate a direct user turn when canonical history wins the race", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.model = "gpt-5.5";
    state.messages.push({
      role: "user",
      text: "join the call",
      metadata: {
        startedAt: 2,
        endedAt: 2,
        model: "gpt-5.5",
        tokens: 0,
      },
    });

    handleEvent({
      type: "user_message",
      convId: "conv-1",
      text: "join the call",
      startedAt: 2,
    }, state, daemon);

    expect(state.messages).toHaveLength(1);
  });

  test("a phone prompt with the terminal timestamp keeps its own row, even on a repeated echo", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    const first = { type: "user_message", convId: "conv-1", text: "again", startedAt: 2, messageId: "term1" } as const;
    const second = { ...first, messageId: "phone" };
    for (const event of [first, second, first, second]) handleEvent(event, state, daemon);
    expect(state.messages.map(m => m.metadata?.messageId)).toEqual(["term1", "phone"]);
  });

  test("a phone prompt leaves a separate queued copy of the same text until its delivery", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    const phone = { type: "user_message", convId: "conv-1", text: "again", startedAt: 2, messageId: "phone" } as const;
    handleEvent({ ...phone, text: "first", messageId: "term1" }, state, daemon);
    handleEvent({
      type: "queue_updated",
      messages: [{ id: "q1", convId: "conv-1", text: "again", source: "daemon", timing: "next-turn", createdAt: 2 }],
    }, state, daemon);
    handleEvent(phone, state, daemon);
    expect(state.queuedMessages.map(m => m.id)).toEqual(["q1"]);
    handleEvent({ ...phone, queueId: "q1", messageId: "term2" }, state, daemon);
    expect(state.queuedMessages).toEqual([]);
    expect(state.messages.map(m => m.metadata?.messageId)).toEqual(["term1", "phone", "term2"]);
  });

  test("a direct prompt cannot match a queued prompt from the same millisecond", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    const direct = { type: "user_message", convId: "conv-1", text: "two", startedAt: 2 } as const;
    handleEvent({ ...direct, text: "one", queueId: "queued" }, state, daemon);
    handleEvent(direct, state, daemon);
    expect(state.messages.map(m => m.role === "user" && m.text)).toEqual(["one", "two"]);
  });

  test("keeps direct repeated text with different client timestamps", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.model = "gpt-5.5";
    state.messages.push({
      role: "user",
      text: "same text",
      metadata: { startedAt: 2, endedAt: 2, model: "gpt-5.5", tokens: 0 },
    });

    handleEvent({
      type: "user_message",
      convId: "conv-1",
      text: "same text",
      startedAt: 3,
    }, state, daemon);

    expect(state.messages).toHaveLength(2);
  });

  test("keeps repeated queued text when the stable identities differ", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.model = "gpt-5.5";
    state.messages.push({
      role: "user",
      text: "again",
      metadata: {
        startedAt: 1,
        endedAt: 1,
        model: "gpt-5.5",
        tokens: 0,
        queueEntryId: "queue-1",
      },
    });

    handleEvent({
      type: "user_message",
      convId: "conv-1",
      text: "again",
      startedAt: 2,
      queueId: "queue-2",
    }, state, daemon);

    expect(state.messages.filter(message => message.role === "user")).toHaveLength(2);
    expect(state.messages[1]?.metadata?.queueEntryId).toBe("queue-2");
  });

  test("heartbeat offsets do not invalidate locally committed completion blocks", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.model = "gpt-5.5";
    const completedPrefix = [
      { type: "tool_call" as const, toolCallId: "call-1", toolName: "bash", input: {}, summary: "pwd" },
      { type: "tool_result" as const, toolCallId: "call-1", toolName: "bash", output: "/tmp", isError: false },
    ];
    state.pendingAI = {
      role: "assistant",
      blocks: structuredClone(completedPrefix),
      metadata: { startedAt: 1, endedAt: null, model: "gpt-5.5", tokens: 0 },
    };
    handleEvent({ type: "user_message", convId: "conv-1", text: "next", startedAt: 2 }, state, daemon);

    handleEvent({
      type: "streaming_started",
      convId: "conv-1",
      provider: "openai",
      model: "gpt-5.5",
      snapshotKind: "heartbeat",
      startedAt: 1,
      blocks: [],
      blockOffset: completedPrefix.length,
    }, state, daemon);
    expect(state.pendingAIBlockOffset).toBe(0);

    handleEvent({ type: "text_chunk", convId: "conv-1", text: "foo" }, state, daemon);
    handleEvent({ type: "system_message", convId: "conv-1", text: "notice", color: "warning" }, state, daemon);
    handleEvent({ type: "text_chunk", convId: "conv-1", text: "bar" }, state, daemon);
    handleEvent({
      type: "message_complete",
      convId: "conv-1",
      blocks: [...completedPrefix, { type: "text", text: "foobar" }],
      endedAt: 3,
      tokens: 10,
    }, state, daemon);

    expect(state.messages.flatMap((message) => message.role === "assistant" ? message.blocks : [])).toEqual([
      ...completedPrefix,
      { type: "text", text: "foobar" },
    ]);
  });

  test("late-join completion honors the active-turn block offset from the daemon", () => {
    const state = createInitialState();
    state.model = "gpt-5.5";
    const completedPrefix = [
      { type: "thinking" as const, text: "checking" },
      { type: "tool_call" as const, toolCallId: "call-1", toolName: "bash", input: { command: "pwd" }, summary: "pwd" },
      { type: "tool_result" as const, toolCallId: "call-1", toolName: "", output: "", isError: false },
    ];

    handleEvent({
      type: "conversation_loaded",
      convId: "conv-1",
      provider: "openai",
      model: "gpt-5.5",
      effort: "high",
      fastMode: false,
      entries: [
        { type: "ai", blocks: completedPrefix, metadata: null },
        { type: "user", text: "also check tests" },
      ],
      pendingAI: {
        blocks: [{ type: "text", text: "done" }],
        blockOffset: completedPrefix.length,
        metadata: { startedAt: 1, endedAt: null, model: "gpt-5.5", tokens: 0 },
      },
      contextTokens: null,
      toolOutputsIncluded: false,
    }, state, daemon);
    expect(state.pendingAIBlockOffset).toBe(3);

    handleEvent({
      type: "message_complete",
      convId: "conv-1",
      blocks: [...completedPrefix, { type: "text", text: "done" }],
      endedAt: 3,
      tokens: 10,
    }, state, daemon);

    expect(state.messages.flatMap((message) => message.role === "assistant" ? message.blocks : [])).toEqual([
      ...completedPrefix,
      { type: "text", text: "done" },
    ]);
  });

  test("legacy reload derives a completion offset from locally committed blocks", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.model = "gpt-5.5";
    const completedPrefix = [
      { type: "tool_call" as const, toolCallId: "call-1", toolName: "bash", input: {}, summary: "pwd" },
      { type: "tool_result" as const, toolCallId: "call-1", toolName: "bash", output: "/tmp", isError: false },
    ];
    state.pendingAI = {
      role: "assistant",
      blocks: structuredClone(completedPrefix),
      metadata: { startedAt: 1, endedAt: null, model: "gpt-5.5", tokens: 0 },
    };
    handleEvent({ type: "user_message", convId: "conv-1", text: "next", startedAt: 2 }, state, daemon);
    handleEvent({ type: "text_chunk", convId: "conv-1", text: "done" }, state, daemon);

    handleEvent({
      type: "conversation_loaded",
      convId: "conv-1",
      provider: "openai",
      model: "gpt-5.5",
      effort: "high",
      fastMode: false,
      entries: [
        { type: "ai", blocks: completedPrefix, metadata: null },
        { type: "user", text: "next" },
      ],
      pendingAI: {
        blocks: [{ type: "text", text: "done" }],
        metadata: state.pendingAI!.metadata,
      },
      contextTokens: null,
      toolOutputsIncluded: false,
    }, state, daemon);
    expect(state.pendingAIBlockOffset).toBe(completedPrefix.length);

    handleEvent({
      type: "message_complete",
      convId: "conv-1",
      blocks: [...completedPrefix, { type: "text", text: "done" }],
      endedAt: 3,
      tokens: 10,
    }, state, daemon);
    expect(state.messages.flatMap((message) => message.role === "assistant" ? message.blocks : [])).toEqual([
      ...completedPrefix,
      { type: "text", text: "done" },
    ]);
  });

  test("message_complete does not duplicate a prefix committed around an injected user message", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.model = "gpt-5.5";
    const completedPrefix = [
      { type: "thinking" as const, text: "checking" },
      { type: "tool_call" as const, toolCallId: "call-1", toolName: "bash", input: { command: "pwd" }, summary: "pwd" },
      { type: "tool_result" as const, toolCallId: "call-1", toolName: "bash", output: "/tmp", isError: false },
    ];
    state.pendingAI = {
      role: "assistant",
      blocks: structuredClone(completedPrefix),
      metadata: { startedAt: 1, endedAt: null, model: "gpt-5.5", tokens: 0 },
    };

    handleEvent({
      type: "user_message",
      convId: "conv-1",
      text: "also check tests",
      startedAt: 2,
    }, state, daemon);
    expect(state.pendingAIBlockOffset).toBe(0);
    expect(state.pendingAIPartialCommittedBlocks).toEqual(completedPrefix);

    handleEvent({
      type: "text_chunk",
      convId: "conv-1",
      text: "done",
    }, state, daemon);
    handleEvent({
      type: "message_complete",
      convId: "conv-1",
      blocks: [...completedPrefix, { type: "text", text: "done" }],
      endedAt: 3,
      tokens: 10,
    }, state, daemon);

    expect(state.messages).toEqual([
      { role: "assistant", blocks: completedPrefix, metadata: null },
      {
        role: "user",
        text: "also check tests",
        images: undefined,
        metadata: { startedAt: 2, endedAt: 2, model: "gpt-5.5", tokens: 0 },
      },
      {
        role: "assistant",
        blocks: [{ type: "text", text: "done" }],
        metadata: { startedAt: 1, endedAt: 3, model: "gpt-5.5", tokens: 10 },
      },
    ]);
    expect(state.pendingAI).toBeNull();
    expect(state.pendingAIBlockOffset).toBe(0);
  });

  test("message_complete keeps adjacent goal-continuation assistant messages separate", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.model = "gpt-5.5";
    state.messages.push({
      role: "assistant",
      blocks: [{ type: "text", text: "Initial progress" }],
      metadata: { startedAt: 0, endedAt: 1_000, model: "gpt-5.5", tokens: 10 },
    });
    state.pendingAI = {
      role: "assistant",
      blocks: [{ type: "text", text: "Final result" }],
      metadata: { startedAt: 3_600_000, endedAt: null, model: "gpt-5.5", tokens: 0 },
    };

    handleEvent({
      type: "message_complete",
      convId: "conv-1",
      blocks: [{ type: "text", text: "Final result" }],
      endedAt: 7_200_000,
      tokens: 25,
    }, state, daemon);

    expect(state.messages).toEqual([
      {
        role: "assistant",
        blocks: [{ type: "text", text: "Initial progress" }],
        metadata: { startedAt: 0, endedAt: 1_000, model: "gpt-5.5", tokens: 10 },
      },
      {
        role: "assistant",
        blocks: [{ type: "text", text: "Final result" }],
        metadata: { startedAt: 3_600_000, endedAt: 7_200_000, model: "gpt-5.5", tokens: 25 },
      },
    ]);
    expect(state.pendingAI).toBeNull();
  });
});

describe("conversation_updated", () => {
  test("ignores a null summary from a malformed daemon event", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.sidebar.conversations = [summary()];

    expect(() => {
      handleEvent({ type: "conversation_updated", summary: null } as never, state, daemon);
    }).not.toThrow();

    expect(state.sidebar.conversations).toEqual([summary()]);
  });

  test("applies an authoritative unread completion summary immediately", () => {
    const state = createInitialState();
    state.sidebar.conversations = [summary({ id: "queued-chain", streaming: true, unread: true })];

    handleEvent({
      type: "conversation_updated",
      summary: summary({ id: "queued-chain", streaming: false, unread: true }),
    }, state, daemon);

    expect(state.sidebar.conversations.find(conversation => conversation.id === "queued-chain"))
      .toMatchObject({ streaming: false, unread: true });
  });
});

describe("opening an unread conversation", () => {
  test("drops the unread mark when the open is sent, before the daemon answers", () => {
    const state = createInitialState();
    state.sidebar.conversations = [summary({ id: "done", unread: true })];
    prepareConversationOpen(state, "done");
    noteConversationOpenRequest(state, "done", "req-1");
    expect(state.sidebar.conversations[0].unread).toBe(false);
    // The scroll still lands on the reply that was unread.
    expect(state.conversationScroll.pendingOpen).toEqual({ convId: "done", unreadAtOpen: true });
  });

  test("a summary or list sent before the open landed doesn't bring the mark back", () => {
    const state = createInitialState();
    state.sidebar.conversations = [summary({ id: "done", unread: true }), summary({ id: "other", unread: true })];
    noteConversationOpenRequest(state, "done", "req-1");

    handleEvent({ type: "conversation_updated", summary: summary({ id: "done", unread: true }) }, state, daemon);
    handleEvent({ type: "conversations_list", conversations: [summary({ id: "done", unread: true }), summary({ id: "other", unread: true })] }, state, daemon);

    expect(state.sidebar.conversations.find(conversation => conversation.id === "done")?.unread).toBe(false);
    expect(state.sidebar.conversations.find(conversation => conversation.id === "other")?.unread).toBe(true);
  });

  test("a list before any open leaves the restored conversation unread for its scroll placement", () => {
    const state = createInitialState();
    state.convId = "restored";
    handleEvent({ type: "conversations_list", conversations: [summary({ id: "restored", unread: true })] }, state, daemon);
    expect(state.sidebar.conversations[0].unread).toBe(true);
  });
});

describe("a stop shown before the daemon confirms it", () => {
  const streamingOf = (state: RenderState, id: string) => state.sidebar.conversations.find(conversation => conversation.id === id)?.streaming;

  test("the dot goes off at once and summaries sent before the stop landed keep it off", () => {
    const state = createInitialState();
    state.convId = "busy";
    state.sidebar.conversations = [summary({ id: "busy", streaming: true }), summary({ id: "other", streaming: true })];
    markStoppedLocally(state, "busy", 1_000);
    expect(streamingOf(state, "busy")).toBe(false);
    expect(isStreaming(state)).toBe(false);

    handleEvent({ type: "conversation_updated", summary: summary({ id: "busy", streaming: true }) }, state, daemon);
    handleEvent({ type: "conversations_list", conversations: [summary({ id: "busy", streaming: true }), summary({ id: "other", streaming: true })] }, state, daemon);
    expect(streamingOf(state, "busy")).toBe(false);
    expect(streamingOf(state, "other")).toBe(true);
  });

  test("the daemon's own stop ends the hold", () => {
    const state = createInitialState();
    state.sidebar.conversations = [summary({ id: "busy", streaming: true })];
    markStoppedLocally(state, "busy", 1_000);
    handleEvent({ type: "streaming_stopped", convId: "busy" }, state, daemon);
    expect(state.locallyStopped.has("busy")).toBe(false);
    handleEvent({ type: "conversation_updated", summary: summary({ id: "busy", streaming: true }) }, state, daemon);
    expect(streamingOf(state, "busy")).toBe(true);
  });

  test("a stopped summary ends the hold; a later turn shows streaming again", () => {
    const state = createInitialState();
    state.sidebar.conversations = [summary({ id: "busy", streaming: true })];
    markStoppedLocally(state, "busy", 1_000);
    handleEvent({ type: "conversation_updated", summary: summary({ id: "busy", streaming: false }) }, state, daemon);
    expect(state.locallyStopped.has("busy")).toBe(false);
    handleEvent({ type: "conversation_updated", summary: summary({ id: "busy", streaming: true }) }, state, daemon);
    expect(streamingOf(state, "busy")).toBe(true);
  });

  test("a different turn starting ends the hold; the stopped turn's own start does not", () => {
    const state = createInitialState();
    state.sidebar.conversations = [summary({ id: "busy", streaming: true })];
    markStoppedLocally(state, "busy", 1_000);
    const started = (startedAt: number) => ({
      type: "streaming_started", convId: "busy", provider: "openai", model: "gpt-5.4", startedAt,
    }) as Event;
    handleEvent(started(1_000), state, daemon);
    expect(state.locallyStopped.has("busy")).toBe(true);
    handleEvent(started(2_000), state, daemon);
    expect(state.locallyStopped.has("busy")).toBe(false);
  });

  test("a stop the daemon never confirms stops hiding the dot after the hold", () => {
    const state = createInitialState();
    state.sidebar.conversations = [summary({ id: "busy", streaming: true })];
    const now = Date.now();
    markStoppedLocally(state, "busy", 1_000, now - LOCAL_STOP_HOLD_MS);
    handleEvent({ type: "conversation_updated", summary: summary({ id: "busy", streaming: true }) }, state, daemon);
    expect(streamingOf(state, "busy")).toBe(true);
    expect(state.locallyStopped.has("busy")).toBe(false);
  });
});
