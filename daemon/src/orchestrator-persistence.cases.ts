import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { appendMessages, backgroundActiveTool, clearActiveToolBackgrounder, clearGoal, clearHistoryUnwindPending, clearStreamHandoff, create, get, getActiveJob, getQueuedMessages, getSummary, isStreaming, isUnread, pin, pushQueuedMessage, remove, requestHistoryUnwind, setActiveToolBackgrounder, setGoal, setSubagentPolicy, steerActiveTurn, updateGoalStatus, updateQueuedMessage, removeQueuedMessageById } from "./conversations";
import { conversationCacheInternalsForTest, flushAll, getAsync, getCached, saved } from "./conversations";
import { archiveWindow } from "./conversation-window";
import * as loader from "./conversation-loader";
import * as convStore from "./conversations";
import { createDetachedTurnError } from "./abort";
import { isSqliteConversationStore, latestArchivedToolBlock, load as loadPersisted } from "./persistence";
import { withoutChatId } from "./chat-id-test-helpers";
import { orchestrateCompactConversation, orchestrateGoalCycle, orchestrateReplayConversation, orchestrateSendMessage, type OrchestrationCallbacks } from "./orchestrator";
import { streamMessage } from "./api";
import { getExocortexToolRuntime } from "./exocortex-tool-runtime";
import { chronoInternalsForTest, chronoSaved, configureChronoService, interruptDeferredChronoSleep, listDeferredChronoSleeps, startChronoService, stopChronoService } from "./chrono-service";
import { beginDaemonShutdown, resetDaemonShutdownModeForTest } from "./daemon-lifecycle";
import { createHandler } from "./handler";
import { USER_MESSAGE_AUTOMATION_KINDS, createStoredUserMessage } from "./messages";
import { resetConversationActivityForTest, setBackgroundTaskActive } from "./conversation-activity";
import { getProviderAdapter } from "./providers/catalog";
import { invalidateCredentialsCache } from "./auth";
import { clearProviderAuth, saveProviderAuth } from "./store";
import { createOpenAIEventAccumulator } from "./providers/openai/stream";
import { getStaleStreams } from "./streaming";
import { pushGlobalIdleQueuedMessage, setMessageQueuePersistenceFailureForTest, storingTakenMessage } from "./message-queue";
import { queuedInputEndsChronoSleep } from "@exocortex/shared/chrono";
import {
  beginPendingSubagentNotification,
  getSubagentNotificationRuntime,
  listPendingSubagentNotifications,
  markSubagentNotificationsAsked,
  registerSubagentNotificationRuntime,
  removePendingSubagentNotificationsForConversation,
  settlePendingSubagentNotifications,
  type SubagentNotificationOutcome,
} from "./subagent-notifications";

const IDS: string[] = [];

function id(suffix: string): string {
  const value = `orchestrator-persistence-${suffix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  IDS.push(value);
  return value;
}

function server(events: Array<Record<string, unknown>> = []) {
  return {
    sendTo: () => {},
    broadcast: (event: Record<string, unknown>) => { events.push(event); },
    sendToSubscribers: (_convId: string, event: Record<string, unknown>) => { events.push(event); },
    sendToSubscribersExcept: (_convId: string, event: Record<string, unknown>) => { events.push(event); },
    subscribe: () => {},
    unsubscribe: () => {},
    hasSubscribers: () => true,
    hasLegacyHistorySubscribers: () => false,
    sendHistoryUpdatedToSubscribers: (
      _convId: string,
      _legacy: Record<string, unknown>,
      paginated: Record<string, unknown>,
    ) => { events.push(paginated); },
  };
}

/** Simulate the active goal having run for its whole max-time. */
function useUpGoalTime(convId: string): void {
  const goal = get(convId)?.goal;
  if (goal?.maxTimeMs != null) goal.activeSince = Date.now() - goal.maxTimeMs;
}

function callbacks(streamMessageFn: typeof streamMessage): OrchestrationCallbacks {
  return {
    onHeaders() {},
    onComplete() {},
    streamMessageFn,
  };
}

afterEach(() => {
  chronoInternalsForTest.reset();
  for (const convId of IDS.splice(0)) {
    clearHistoryUnwindPending(convId);
    remove(convId);
  }
});

describe("hidden provider progress reaches the app watchdog", () => {
  for (const [itemType, eventType] of [
    ["function_call", "response.function_call_arguments.delta"],
    ["custom_tool_call", "response.custom_tool_call_input.delta"],
  ] as const) {
    test(`${itemType} arguments do not trigger a rendering-based timeout`, async () => {
      const convId = id(`provider-activity-${itemType}`);
      create(convId, "openai", "gpt-5.6-sol");
      const events: Array<Record<string, unknown>> = [];
      const fakeStream = (async (_provider, _messages, _model, streamCallbacks) => {
        const originalNow = Date.now;
        let now = originalNow();
        try {
          Date.now = () => now;
          const accumulator = createOpenAIEventAccumulator(streamCallbacks);
          accumulator.handle({
            type: "response.output_item.added", output_index: 0,
            item: { type: itemType, call_id: "call-1", name: "test-tool" },
          });
          for (let i = 0; i < 16; i++) {
            now += 60_000;
            accumulator.handle({ type: eventType, output_index: 0, delta: "a" });
          }
          expect(getStaleStreams().some(([id]) => id === convId)).toBe(false);
          expect(events.some(event => event.type === "tool_call")).toBe(false);
        } finally {
          Date.now = originalNow;
        }
        // Only completed calls are executable. This seam finishes without one.
        return { text: "", thinking: "", stopReason: "stop", blocks: [], toolCalls: [] };
      }) as typeof streamMessage;
      const outcome = await orchestrateSendMessage(
        server(events) as never, null, undefined, convId, "test", Date.now(), callbacks(fakeStream),
      );
      expect(outcome.ok).toBe(true);
      expect(isStreaming(convId)).toBe(false);
      expect(events.some(event => event.type === "stream_retry")).toBe(false);
    });
  }
});

describe("provider context reports", () => {
  test("update the conversation total without rewriting persisted history rows", async () => {
    const convId = id("context-report");
    create(convId, "openai", "gpt-5.6-sol");
    const events: Array<Record<string, unknown>> = [];
    const fakeStream = (async () => ({
      text: "answer", thinking: "", stopReason: "stop" as const,
      blocks: [{ type: "text" as const, text: "answer" }], toolCalls: [],
      inputTokens: 100, outputTokens: 2,
    })) as typeof streamMessage;
    for (const prompt of ["first", "second"]) {
      const outcome = await orchestrateSendMessage(
        server(events) as never, null, undefined, convId, prompt, Date.now(), callbacks(fakeStream),
      );
      expect(outcome.ok).toBe(true);
    }
    expect(events.filter(event => event.type === "context_update" && event.convId === convId).length).toBeGreaterThanOrEqual(2);
    expect(loadPersisted(convId)!.messages.length).toBeGreaterThanOrEqual(4);
    // Rescaling per-message attributions every round rewrote every stored row
    // (with its content) and rehashed the transcript; nothing reads them.
    expect(loadPersisted(convId)!.messages.every(message => message.contextTokens == null)).toBe(true);
  });
});

describe("sending never reorders the sidebar", () => {
  function targetBelowNewerConversation(suffix: string): { convId: string; newerId: string; originalOrder: number } {
    const convId = id(`sidebar-${suffix}`);
    const newerId = id(`sidebar-${suffix}-newer`);
    create(convId, "openai", "gpt-5.6-sol");
    create(newerId, "openai", "gpt-5.6-sol");
    const originalOrder = get(convId)!.sortOrder;
    expect(originalOrder).toBeGreaterThan(get(newerId)!.sortOrder);
    return { convId, newerId, originalOrder };
  }

  const answer = {
    text: "answer",
    thinking: "",
    stopReason: "stop" as const,
    blocks: [{ type: "text" as const, text: "answer" }],
    toolCalls: [],
    inputTokens: 10,
    outputTokens: 2,
  };

  for (const kind of USER_MESSAGE_AUTOMATION_KINDS) {
    test(`${kind} persists and notifies without changing sidebar order`, async () => {
      const { convId, originalOrder } = targetBelowNewerConversation(kind);
      const events: Array<Record<string, unknown>> = [];
      const automation = { kind, sourceId: "sidebar-test-source" };
      const fakeStream = (async () => {
        expect(loadPersisted(convId)!.sortOrder).toBe(originalOrder);
        expect(getSummary(convId)!.sortOrder).toBe(originalOrder);
        return answer;
      }) as typeof streamMessage;

      const outcome = await orchestrateSendMessage(
        server(events) as never, null, undefined, convId, "automatic prompt", Date.now(),
        callbacks(fakeStream), undefined, { automation },
      );

      expect(outcome.ok).toBe(true);
      expect(loadPersisted(convId)!.sortOrder).toBe(originalOrder);
      expect(loadPersisted(convId)!.messages[0]?.metadata?.automation).toEqual(automation);
      expect(events).toContainEqual(expect.objectContaining({ type: "user_message", automation }));
      const summaries = events.filter(event => event.type === "conversation_updated");
      expect(summaries.length).toBeGreaterThan(0);
      expect(summaries.every(event => (event.summary as { sortOrder: number }).sortOrder === originalOrder)).toBe(true);
    });
  }

  for (const delivery of ["direct", "queued"] as const) {
    test(`${delivery} human input keeps sidebar order`, async () => {
      const { convId, originalOrder } = targetBelowNewerConversation(delivery);
      const entry = delivery === "queued" ? await pushQueuedMessage(convId, "human prompt", "next-turn") : undefined;
      const queueEntryId = entry?.id;
      const fakeStream = (async () => {
        expect(loadPersisted(convId)!.sortOrder).toBe(originalOrder);
        expect(getSummary(convId)!.sortOrder).toBe(originalOrder);
        expect(getQueuedMessages(convId)).toEqual([]);
        return answer;
      }) as typeof streamMessage;

      const outcome = await orchestrateSendMessage(
        server() as never, delivery === "direct" ? {} as never : null, undefined,
        convId, "human prompt", Date.now(), callbacks(fakeStream), undefined, { queueEntryId },
      );

      expect(outcome.ok).toBe(true);
      expect(loadPersisted(convId)!.sortOrder).toBe(originalOrder);
      expect(getQueuedMessages(convId)).toEqual([]);
      // A queued message records when it was queued; a direct one has nothing to add.
      expect(loadPersisted(convId)!.messages.findLast(message => message.role === "user")?.metadata?.queuedAt).toBe(entry?.createdAt);
    });
  }

  test("human input leaves pinned conversations in place", async () => {
    const { convId } = targetBelowNewerConversation("pinned");
    pin(convId, true);
    const pinnedOrder = get(convId)!.sortOrder;
    const outcome = await orchestrateSendMessage(
      server() as never, null, undefined, convId, "human prompt", Date.now(),
      callbacks((async () => answer) as typeof streamMessage),
    );
    expect(outcome.ok).toBe(true);
    expect(loadPersisted(convId)!.sortOrder).toBe(pinnedOrder);
  });

  for (const [name, startTurn] of [
    ["replay", orchestrateReplayConversation],
    ["manual compaction", orchestrateCompactConversation],
  ] as const) {
    test(`${name} without new human input preserves sidebar order`, async () => {
      const { convId, originalOrder } = targetBelowNewerConversation(name.replaceAll(" ", "-"));
      appendMessages(convId, [createStoredUserMessage("earlier human input", "gpt-5.6-sol", 1_000)]);
      const fakeStream = (async () => {
        expect(loadPersisted(convId)!.sortOrder).toBe(originalOrder);
        return answer;
      }) as typeof streamMessage;

      const outcome = await startTurn(
        server() as never, null, undefined, convId, Date.now(), callbacks(fakeStream),
      );

      expect(outcome.ok).toBe(true);
      expect(loadPersisted(convId)!.sortOrder).toBe(originalOrder);
    });
  }

  test("a daemon-authored preflight error preserves sidebar order", async () => {
    const { convId, originalOrder } = targetBelowNewerConversation("preflight-error");
    const outcome = await orchestrateReplayConversation(
      server() as never, null, undefined, convId, Date.now(),
      callbacks((async () => { throw new Error("provider should not run"); }) as typeof streamMessage),
    );
    expect(outcome.ok).toBe(false);
    expect(outcome.error).toContain("No conversation history to replay");
    expect(loadPersisted(convId)!.messages.at(-1)?.role).toBe("system");
    expect(loadPersisted(convId)!.sortOrder).toBe(originalOrder);
  });

  for (const timing of ["next-turn", "message-end"] as const) {
    for (const automated of [true, false]) {
      test(`${timing} ${automated ? "automatic" : "human"} input preserves sidebar order`, async () => {
        const { convId } = targetBelowNewerConversation(`queue-${timing}-${automated}`);
        const newerId = id("sidebar-newer-during-stream");
        let orderBeforeQueuedInput = 0;
        let streamCalls = 0;
        const fakeStream = (async () => {
          streamCalls += 1;
          if (streamCalls === 1) {
            // Another conversation can move above the target while it streams.
            create(newerId, "openai", "gpt-5.6-sol");
            orderBeforeQueuedInput = get(convId)!.sortOrder;
            pushQueuedMessage(
              convId, "queued prompt", timing, undefined, undefined, undefined, undefined, undefined,
              automated ? { kind: "background_task_completion", sourceId: "queued-sidebar-test" } : undefined,
            );
            if (timing === "next-turn") {
              return {
                ...answer, text: "", stopReason: "tool_use" as const, blocks: [],
                toolCalls: [{ id: "sidebar-read-hosts", name: "read", input: { file_path: "/etc/hosts" } }],
              };
            }
          } else {
            const persisted = loadPersisted(convId)!;
            expect(persisted.messages.some(message => withoutChatId(message.content) === "queued prompt")).toBe(true);
            expect(persisted.sortOrder).toBe(orderBeforeQueuedInput);
          }
          return answer;
        }) as typeof streamMessage;

        // A wake can join a running automated turn without interrupting generation.
        const outcome = await orchestrateSendMessage(
          server() as never, null, undefined, convId, "initial prompt", Date.now(), callbacks(fakeStream),
          undefined, automated && timing === "next-turn" ? { automation: { kind: "chrono_wake", sourceId: "chrono:sidebar" } } : {},
        );
        expect(outcome.ok).toBe(true);
        expect(streamCalls).toBe(2);
        expect(loadPersisted(convId)!.sortOrder).toBe(orderBeforeQueuedInput);
      });
    }
  }
});

describe("instant steering", () => {
  const finalAnswer = (text: string) => ({
    text, thinking: "", stopReason: "stop" as const,
    blocks: [{ type: "text" as const, text }], toolCalls: [], inputTokens: 10, outputTokens: 2,
  });

  function waitForAbort(signal: AbortSignal | undefined): Promise<never> {
    return new Promise((_, reject) => {
      const rejectAbort = () => reject(new DOMException("The operation was aborted", "AbortError"));
      if (signal?.aborted) rejectAbort();
      else signal?.addEventListener("abort", rejectAbort, { once: true });
    });
  }

  test("a user steer preempts the live response and is answered in the same turn", async () => {
    const convId = id("steer-preempts");
    create(convId, "openai", "gpt-5.6-sol");
    const events: Array<Record<string, unknown>> = [];
    const requests: Array<Array<{ role: string; content: unknown }>> = [];
    const fakeStream = (async (_provider, messages, _model, streamCallbacks, options) => {
      requests.push(messages.map(message => ({ role: message.role, content: withoutChatId(message.content) })));
      if (requests.length > 1) return finalAnswer("Three ducks it is!");
      streamCallbacks.onBlockStart?.("text");
      streamCallbacks.onText("I'll draw a cozy cat");
      pushQueuedMessage(convId, "3 ducks!", "steer", undefined, undefined, undefined, "steer-ducks");
      steerActiveTurn(convId);
      expect(options?.signal?.aborted).toBe(true);
      return waitForAbort(options?.signal);
    }) as typeof streamMessage;

    const outcome = await orchestrateSendMessage(
      server(events) as never, null, undefined, convId, "draw a cat", Date.now(), callbacks(fakeStream),
    );

    expect(outcome.ok).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual([
      { role: "user", content: "draw a cat" },
      { role: "assistant", content: [{ type: "text", text: "I'll draw a cozy cat" }] },
      { role: "user", content: "3 ducks!" },
    ]);
    const persisted = loadPersisted(convId)!.messages;
    expect(persisted.map(message => message.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(persisted[2]?.metadata?.queueEntryId).toBe("steer-ducks");
    // When he sent it (the queue entry's time), for the chat's order (docs/owner-chat.md).
    const queuedAt = persisted[2]?.metadata?.queuedAt;
    expect(typeof queuedAt).toBe("number");
    expect(queuedAt!).toBeLessThanOrEqual(persisted[2]!.metadata!.startedAt);
    expect(events).toContainEqual(expect.objectContaining({ type: "user_message", queueId: "steer-ducks", queuedAt }));
    expect(persisted[3]?.content).toEqual([{ type: "text", text: "Three ducks it is!" }]);
    expect(getQueuedMessages(convId)).toEqual([]);
    expect(events).toContainEqual(expect.objectContaining({ type: "user_message", queueId: "steer-ducks" }));
    expect(events.some(event => event.type === "stream_retry" || event.type === "system_message")).toBe(false);
  });

  test("an OpenAI steer cannot pull next-turn or message-end input forward", async () => {
    const convId = id("three-timings");
    create(convId, "openai", "gpt-5.6-sol");
    const requests: unknown[][] = [];
    const fakeStream = (async (_provider, messages, _model, _streamCallbacks, options) => {
      requests.push(messages.map(message => withoutChatId(message.content)));
      if (requests.length === 1) {
        pushQueuedMessage(convId, "after the answer", "message-end", undefined, undefined, undefined, "later-id",
          undefined, { kind: "exo_send", sourceId: "agent" });
        pushQueuedMessage(convId, "child report", "next-turn", undefined, undefined, undefined, "report-id",
          undefined, { kind: "exo_send", sourceId: "child" });
        pushQueuedMessage(convId, "follow up", "next-turn");
        steerActiveTurn(convId);
        expect(options?.signal?.aborted).toBe(false);
        pushQueuedMessage(convId, "change course", "steer");
        steerActiveTurn(convId);
        expect(options?.signal?.aborted).toBe(true);
        return waitForAbort(options?.signal);
      }
      if (requests.length === 2) return {
        text: "", thinking: "", stopReason: "tool_use" as const, blocks: [],
        toolCalls: [{ id: "timings-tool", name: "no_such_tool", input: {} }],
      };
      return finalAnswer(requests.length === 3 ? "first response" : "second response");
    }) as typeof streamMessage;
    const result = await orchestrateSendMessage(
      server() as never, null, undefined, convId, "first prompt", Date.now(), callbacks(fakeStream),
    );
    expect(result.ok).toBe(true);
    expect(requests).toHaveLength(4);
    expect(requests[1]).toEqual(["first prompt", "change course"]);
    expect(requests[2]?.slice(-2)).toEqual(["child report", "follow up"]);
    expect(requests[2]).not.toContain("after the answer");
    expect(requests[3]?.at(-1)).toBe("after the answer");
    expect(requests[3]?.at(-2)).toMatchObject([{ type: "text", text: "first response" }]);
    expect(getQueuedMessages(convId)).toEqual([]);
  });

  test("a provider without a queue subscription yields only after its tool round commits", async () => {
    const convId = id("provider-boundary");
    create(convId, "gemini", "gemini-4-neon");
    const requests: unknown[][] = [];
    const fakeStream = (async (_provider, messages, _model, cb, options) => {
      requests.push(messages.map(message => withoutChatId(message.content)));
      if (requests.length > 1) return finalAnswer("used the report");
      pushQueuedMessage(convId, "child report", "next-turn", undefined, undefined, undefined,
        undefined, undefined, { kind: "exo_send", sourceId: "child" });
      cb.onToolCall?.({ type: "tool_call", toolCallId: "build", toolName: "bash", input: {}, summary: "build" });
      expect(options?.signal?.aborted).toBe(false);
      cb.onToolResult?.({ type: "tool_result", toolCallId: "build", toolName: "bash", output: "done", isError: false });
      expect(options?.signal?.aborted).toBe(false);
      cb.onProviderRound?.({
        blocks: [], outputTokens: 1,
        messages: [
          { role: "assistant", content: [{ type: "tool_use", id: "build", name: "bash", input: {} }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "build", content: "done" }] },
        ],
      });
      return waitForAbort(options?.signal);
    }) as typeof streamMessage;
    const result = await orchestrateSendMessage(
      server() as never, null, undefined, convId, "check this", Date.now(), callbacks(fakeStream),
    );
    expect(result.ok).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.slice(-2)).toMatchObject([[{ type: "tool_result", tool_use_id: "build" }], "child report"]);
    expect(getQueuedMessages(convId)).toEqual([]);
  });

  test("hardware-key rejection accepts queued and later reports without starting more requests", async () => {
    const convId = id("hardware-key");
    create(convId, "openai", "gpt-5.6-sol");
    const events: Array<Record<string, unknown>> = [];
    const fakeServer = server(events) as never;
    const automation = { kind: "exo_send" as const, sourceId: "child" };
    const requests: unknown[][] = [];
    const fakeStream = (async (_provider, messages) => {
      requests.push(messages.map(message => withoutChatId(message.content)));
      if (requests.length === 1) {
        pushQueuedMessage(convId, "queued report", "message-end", undefined, undefined, undefined,
          undefined, undefined, automation);
        throw new Error("Codex: This session was not authenticated with one of your authorized hardware keys.");
      }
      return finalAnswer("received");
    }) as typeof streamMessage;
    const send = (text: string, automated = false) => orchestrateSendMessage(fakeServer, null, undefined,
      convId, text, Date.now(), callbacks(fakeStream), undefined, automated ? { automation } : {});
    expect((await send("work")).ok).toBe(false);
    expect(isStreaming(convId)).toBe(false);
    expect(getQueuedMessages(convId)).toEqual([]);
    expect((await send("later report", true)).ok).toBe(false);
    expect(requests).toHaveLength(1);
    expect(events.filter(e => e.type === "system_message")).toHaveLength(1);
    expect(loadPersisted(convId)!.messages.filter(m => m.role === "system")).toHaveLength(1);
    expect((await send("continue")).ok).toBe(true);
    expect(requests[1]?.slice(-3)).toEqual(["queued report", "later report", "continue"]);
    expect((await send("new report", true)).ok).toBe(true);
    expect(requests).toHaveLength(3);
  });

  test("a report arriving after the last tool starts the next response exactly once", async () => {
    const convId = id("no-more-tools");
    create(convId, "openai", "gpt-5.6-sol");
    const requests: unknown[][] = [];
    const fakeStream = (async (_provider, messages) => {
      requests.push(messages.map(message => withoutChatId(message.content)));
      if (requests.length > 1) return finalAnswer("received");
      pushQueuedMessage(convId, "late report", "next-turn", undefined, undefined, undefined,
        undefined, undefined, { kind: "exo_send", sourceId: "child" });
      return finalAnswer("finished");
    }) as typeof streamMessage;
    await orchestrateSendMessage(
      server() as never, null, undefined, convId, "check this", Date.now(), callbacks(fakeStream),
    );
    expect(requests).toHaveLength(2);
    expect(requests[1]?.slice(-2)).toEqual([[{ type: "text", text: "finished" }], "late report"]);
    expect(getQueuedMessages(convId)).toEqual([]);
  });

  test("automated next-turn input waits for the tool boundary", async () => {
    const convId = id("steer-automation");
    create(convId, "openai", "gpt-5.6-sol");
    const requests: unknown[][] = [];
    const fakeStream = (async (_provider, messages, _model, _streamCallbacks, options) => {
      requests.push(messages.map(message => withoutChatId(message.content)));
      if (requests.length > 1) return finalAnswer("done");
      pushQueuedMessage(convId, "wake up", "next-turn", undefined, undefined, undefined, undefined, undefined,
        { kind: "chrono_wake", sourceId: "chrono:steer-test" });
      steerActiveTurn(convId);
      expect(options?.signal?.aborted).toBe(false);
      return {
        text: "", thinking: "", stopReason: "tool_use" as const, blocks: [],
        toolCalls: [{ id: "steer-automation-read", name: "read", input: { file_path: "/etc/hosts" } }],
      };
    }) as typeof streamMessage;

    // A wake can join a running automated turn without interrupting generation.
    const outcome = await orchestrateSendMessage(
      server() as never, null, undefined, convId, "inspect", Date.now(), callbacks(fakeStream),
      undefined, { automation: { kind: "chrono_wake", sourceId: "chrono:steer" } },
    );

    expect(outcome.ok).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.at(-1)).toBe("wake up");
    expect(loadPersisted(convId)!.messages.map(message => message.role)).toEqual([
      "user", "assistant", "user", "user", "assistant",
    ]);
  });

  for (const queuedBeforeSleep of [false, true]) {
    test(`automated input ${queuedBeforeSleep ? "already queued" : "queued later"} wakes a Claude Code turn sleeping inside a long chrono call`, async () => {
      const convId = id(`steer-inline-sleep-${queuedBeforeSleep}`);
      create(convId, "anthropic", "claude-opus-5-5");
      const queueWake = () => pushQueuedMessage(convId, "subagent finished", "next-turn", undefined, undefined, undefined,
        undefined, undefined, { kind: "subagent_completion", sourceId: "child" });
      const sleepOutputs: string[] = [];
      let requests = 0;
      const fakeStream = (async (_provider, messages, _model, streamCallbacks, options) => {
        requests += 1;
        if (requests > 1) {
          expect(messages.at(-1)?.content).toBe("subagent finished");
          return finalAnswer("read the result");
        }
        // Claude Code runs chrono over MCP inside its own call.
        const call = { id: `toolu_sleep_${convId}`, name: "chrono", input: { action: "sleep", duration: "2h" } };
        streamCallbacks.onToolCall?.({ type: "tool_call", toolCallId: call.id, toolName: call.name, input: call.input, summary: "sleep: 2h" });
        if (queuedBeforeSleep) queueWake();
        const sleeping = (options as any).toolExecutor([call], options?.signal);
        if (!queuedBeforeSleep) {
          while (!getSummary(convId)?.tasks?.some(task => task.id === `chrono:sleep:${call.id}`)) await Bun.sleep(1);
          queueWake();
          // What the daemon's queue listener does for a turn running chrono.
          steerActiveTurn(convId);
        }
        const [result] = await sleeping;
        sleepOutputs.push(result.output);
        streamCallbacks.onToolResult?.({ type: "tool_result", toolCallId: call.id, toolName: call.name, output: result.output, isError: false });
        return waitForAbort(options?.signal);
      }) as typeof streamMessage;

      const outcome = await orchestrateSendMessage(
        server() as never, null, undefined, convId, "wait for the subagent", Date.now(), callbacks(fakeStream),
      );

      expect(outcome.ok).toBe(true);
      expect(requests).toBe(2);
      expect(sleepOutputs[0]).toMatch(/^Sleep interrupted after /);
      expect(getQueuedMessages(convId)).toEqual([]);
    });
  }

  for (const queuedBeforeSleep of [false, true]) {
    test(`next-turn input ${queuedBeforeSleep ? "queued earlier" : "queued during the wait"} wakes a long chrono sleep in a Claude Code turn that takes queued input itself`, async () => {
      const convId = id(`steer-inline-sleep-subscribed-${queuedBeforeSleep}`);
      create(convId, "anthropic", "claude-opus-5-5");
      const queueWake = () => pushQueuedMessage(convId, "subagent finished", "next-turn", undefined, undefined, undefined, undefined,
        undefined, { kind: "subagent_completion", sourceId: "child" });
      const sleepOutputs: string[] = [];
      let requests = 0;
      const fakeStream = (async (_provider, _messages, _model, streamCallbacks, options) => {
        requests += 1;
        const queued = options!.queuedInput!;
        const unsubscribe = queued.subscribe(() => {});
        try {
          // Input queued before the sleep, or arriving during it, ends it as it would a suspended one.
          if (queuedBeforeSleep) queueWake();
          const call = { id: `toolu_sleep_${convId}`, name: "chrono", input: { action: "sleep", duration: "2h" } };
          streamCallbacks.onToolCall?.({ type: "tool_call", toolCallId: call.id, toolName: call.name, input: call.input, summary: "sleep: 2h" });
          const sleeping = (options as any).toolExecutor([call], options?.signal);
          if (!queuedBeforeSleep) {
            while (!getSummary(convId)?.tasks?.some(task => task.id === `chrono:sleep:${call.id}`)) await Bun.sleep(1);
            queueWake();
            // What the daemon's queue listener does for a turn running chrono.
            steerActiveTurn(convId);
          }
          const [result] = await sleeping;
          sleepOutputs.push(result.output);
          streamCallbacks.onToolResult?.({ type: "tool_result", toolCallId: call.id, toolName: call.name, output: result.output, isError: false });
          await new Promise(resolve => setTimeout(resolve, 0));
          expect(options?.signal?.aborted).toBe(false);

          // Claude Code takes the message in at the boundary the woken sleep made.
          const taken = queued.pending();
          expect(await streamCallbacks.onQueuedInput!(taken)).toMatchObject([{ role: "user", content: "subagent finished" }]);
          return { ...finalAnswer("read the result"), transcriptMessages: [{ role: "assistant", content: [{ type: "text", text: "read the result" }] }] };
        } finally {
          unsubscribe();
        }
      }) as typeof streamMessage;

      const outcome = await orchestrateSendMessage(
        server() as never, null, undefined, convId, "wait for the subagent", Date.now(), callbacks(fakeStream),
      );

      expect(outcome.ok).toBe(true);
      expect(requests).toBe(1);
      expect(sleepOutputs[0]).toMatch(/^Sleep interrupted after /);
      expect(getQueuedMessages(convId)).toEqual([]);
    });
  }

  test("automated input that wakes a long chrono sleep in his Claude Code turn is offered to the provider, so it wakes one sleep, not every one", async () => {
    const convId = id("inline-sleep-reoffer");
    create(convId, "anthropic", "claude-opus-5-5");
    const sleepOutputs: string[] = [];
    const offers: string[][] = [];
    let offeredAfterWake = null as string[][] | null;
    let requests = 0;
    const fakeStream = (async (_provider, _messages, _model, streamCallbacks, options) => {
      if (++requests > 1) return finalAnswer("done");
      const queued = options!.queuedInput!;
      // What Claude Code's input sender does: look at what joins the turn whenever told to.
      const offer = () => offers.push(queued.pending().map(input => input.text));
      const unsubscribe = queued.subscribe(offer);
      try {
        // The report is offered before the sleep starts, even when answering the owner.
        pushQueuedMessage(convId, "subagent report", "next-turn", undefined, undefined, undefined, "report-1",
          undefined, { kind: "exo_send", sourceId: "child" });
        const offeredBeforeSleep = offers.at(-1);
        for (const [index, duration] of ["30m", "30m"].entries()) {
          const call = { id: `toolu_wait_${index}`, name: "chrono", input: { action: "sleep", duration } };
          streamCallbacks.onToolCall?.({ type: "tool_call", toolCallId: call.id, toolName: call.name, input: call.input, summary: "sleep" });
          const [result] = await (options as any).toolExecutor([call], options?.signal);
          sleepOutputs.push(result.output);
          streamCallbacks.onToolResult?.({ type: "tool_result", toolCallId: call.id, toolName: call.name, output: result.output, isError: false });
          await new Promise(resolve => setTimeout(resolve, 0));
          const offered = queued.pending();
          if (index === 0) {
            // The report woke the sleep; Claude Code takes in what it was offered.
            offeredAfterWake = [offeredBeforeSleep ?? [], offers.at(-1) ?? []];
            if (offered.length > 0) await streamCallbacks.onQueuedInput!(offered);
          }
        }
        return { ...finalAnswer("done"), transcriptMessages: [{ role: "assistant", content: [{ type: "text", text: "done" }] }] };
      } finally {
        unsubscribe();
      }
    }) as typeof streamMessage;

    const pending = orchestrateSendMessage(
      server() as never, null, undefined, convId, "wait for the subagent", Date.now(), callbacks(fakeStream),
    );
    let settled = false;
    void pending.finally(() => { settled = true; });
    // The second sleep has nothing to wake it: end it by hand once it is running.
    while (!settled && !getSummary(convId)?.tasks?.some(task => task.id === "chrono:sleep:toolu_wait_1")) await Bun.sleep(1);
    if (!settled) expect(backgroundActiveTool(convId, "manual")).toBe("backgrounded");
    const outcome = await pending;

    expect(outcome.ok).toBe(true);
    expect(requests).toBe(1);
    expect(offeredAfterWake).toEqual([["subagent report"], ["subagent report"]]);
    expect(sleepOutputs[0]).toMatch(/^Sleep interrupted after .* the user sent a message/);
    expect(sleepOutputs[1]).toMatch(/^Sleep interrupted after .* the user stopped waiting/);
    expect(getQueuedMessages(convId)).toEqual([]);
  });

  for (const operation of ["sleep", "wait"] as const) {
    for (const queuedBeforeSleep of [true, false]) {
      test(`message-end input ${queuedBeforeSleep ? "queued before" : "queued during"} a long chrono ${operation} in a Claude Code turn waits for the turn's end; next-turn input wakes it`, async () => {
        const convId = id(`inline-${operation}-message-end-${queuedBeforeSleep}`);
        create(convId, "anthropic", "claude-opus-5-5");
        if (operation === "wait") setBackgroundTaskActive(convId, "bash:suite", true, { title: "suite", startedAt: Date.now() });
        const queueLater = () => pushQueuedMessage(convId, "after the turn", "message-end", undefined, undefined, undefined, "later",
          undefined, queuedBeforeSleep ? { kind: "exo_send", sourceId: "child" } : undefined);
        const call = { id: `toolu_${operation}_${convId}`, name: "chrono", input: operation === "sleep"
          ? { action: "sleep", duration: "2h" } : { action: "wait", task_id: "bash:suite", max_wait: "2h" } };
        const toolOutputs: string[] = [];
        const userPrompts: unknown[] = [];
        const fakeStream = (async (_provider, messages, _model, streamCallbacks, options) => {
          userPrompts.push(withoutChatId(messages.at(-1)?.content));
          if (userPrompts.length > 1) return finalAnswer(`answer ${userPrompts.length}`);
          if (queuedBeforeSleep) queueLater();
          streamCallbacks.onToolCall?.({ type: "tool_call", toolCallId: call.id, toolName: call.name, input: call.input, summary: operation });
          let settled = false;
          const running = (options as any).toolExecutor([call], options?.signal).finally(() => { settled = true; });
          while (!getSummary(convId)?.tasks?.some(task => task.id === `chrono:${operation}:${call.id}`)) await Bun.sleep(1);
          if (!queuedBeforeSleep) queueLater();
          // What the daemon's queue listener does for a turn running chrono.
          steerActiveTurn(convId);
          await new Promise(resolve => setTimeout(resolve, 0));
          expect(settled).toBe(false);
          expect(options?.signal?.aborted).toBe(false);
          expect(getQueuedMessages(convId).map(entry => entry.timing)).toEqual(["message-end"]);
          // What clients are told to expect, from the published summary.
          expect(queuedInputEndsChronoSleep(getSummary(convId)!, { timing: "message-end" })).toBe(false);
          expect(queuedInputEndsChronoSleep(getSummary(convId)!, { timing: "next-turn" })).toBe(true);

          pushQueuedMessage(convId, "look at this now", "next-turn", undefined, undefined, undefined, "now");
          steerActiveTurn(convId);
          const [result] = await running;
          toolOutputs.push(result.output);
          streamCallbacks.onToolResult?.({ type: "tool_result", toolCallId: call.id, toolName: call.name, output: result.output, isError: false });
          return waitForAbort(options?.signal);
        }) as typeof streamMessage;

        const outcome = await orchestrateSendMessage(
          server() as never, null, undefined, convId, "run the suite", Date.now(), callbacks(fakeStream),
        );

        expect(outcome.ok).toBe(true);
        expect(toolOutputs[0]).toMatch(operation === "sleep" ? /^Sleep interrupted after .* the user sent a message/ : /wait_interrupted/);
        // The steer is answered inside the turn; the message-end input starts the next one.
        expect(userPrompts).toEqual(["run the suite", "look at this now", "after the turn"]);
        expect(getQueuedMessages(convId)).toEqual([]);
        if (operation === "wait") setBackgroundTaskActive(convId, "bash:suite", false);
      });
    }
  }

  test("automated input does not wake a short chrono sleep", async () => {
    const convId = id("steer-inline-short-sleep");
    create(convId, "anthropic", "claude-opus-5-5");
    let requests = 0;
    const fakeStream = (async (_provider, messages, _model, _streamCallbacks, options) => {
      requests += 1;
      if (requests > 1) return finalAnswer("done");
      pushQueuedMessage(convId, "subagent finished", "next-turn", undefined, undefined, undefined,
        undefined, undefined, { kind: "subagent_completion", sourceId: "child" });
      const [result] = await (options as any).toolExecutor(
        [{ id: "toolu_short", name: "chrono", input: { action: "sleep", duration: "50ms" } }], options?.signal);
      expect(result.output).toMatch(/^Sleep finished at /);
      expect(options?.signal?.aborted).toBe(false);
      return {
        text: "", thinking: "", stopReason: "tool_use" as const, blocks: [],
        toolCalls: [{ id: "short-sleep-read", name: "read", input: { file_path: "/etc/hosts" } }],
      };
    }) as typeof streamMessage;

    // A wake can join a running automated turn without interrupting generation.
    const outcome = await orchestrateSendMessage(
      server() as never, null, undefined, convId, "nap", Date.now(), callbacks(fakeStream),
      undefined, { automation: { kind: "chrono_wake", sourceId: "chrono:nap" } },
    );
    expect(outcome.ok).toBe(true);
    expect(requests).toBe(2);
  });

  test("a steer backgrounds a running tool and preempts only after provider-run tools settle", async () => {
    const convId = id("steer-provider-tool");
    create(convId, "openai", "gpt-5.6-sol");
    const backgroundReasons: unknown[] = [];
    let requests = 0;
    const fakeStream = (async (_provider, messages, _model, streamCallbacks, options) => {
      requests += 1;
      if (requests > 1) {
        expect(withoutChatId(messages.at(-1)?.content)).toBe("use the staging config");
        return finalAnswer("switched to staging");
      }
      // A provider that runs its own tools (Claude Code) reports them live.
      streamCallbacks.onToolCall?.({ type: "tool_call", toolCallId: "provider-bash", toolName: "bash", input: {}, summary: "deploy" });
      setActiveToolBackgrounder(convId, {
        toolName: "bash",
        background: (reason) => { backgroundReasons.push(reason); return true; },
      });
      pushQueuedMessage(convId, "use the staging config", "steer");
      steerActiveTurn(convId);
      expect(backgroundReasons).toEqual(["steer"]);
      expect(options?.signal?.aborted).toBe(false);
      clearActiveToolBackgrounder(convId);
      streamCallbacks.onToolResult?.({ type: "tool_result", toolCallId: "provider-bash", toolName: "bash", output: "deployed", isError: false });
      expect(options?.signal?.aborted).toBe(false);
      return waitForAbort(options?.signal);
    }) as typeof streamMessage;

    const outcome = await orchestrateSendMessage(
      server() as never, null, undefined, convId, "deploy it", Date.now(), callbacks(fakeStream),
    );

    expect(outcome.ok).toBe(true);
    expect(requests).toBe(2);
    expect(getQueuedMessages(convId)).toEqual([]);
  });

  test("a subscribed Claude turn takes next-turn input without backgrounding its running tool", async () => {
    const convId = id("steer-provider-input");
    create(convId, "anthropic", "claude-opus-5-5");
    let takenText = "";
    const events: Array<Record<string, unknown>> = [];
    const backgroundReasons: unknown[] = [];
    let requests = 0;
    const fakeStream = (async (_provider, _messages, _model, streamCallbacks, options) => {
      requests += 1;
      const queued = options!.queuedInput!;
      const unsubscribe = queued.subscribe(() => {});
      try {
        // Claude Code runs a tool round of its own while a chrono sleep can be backgrounded.
        streamCallbacks.onToolCall?.({ type: "tool_call", toolCallId: "claude-bash", toolName: "bash", input: {}, summary: "deploy" });
        setActiveToolBackgrounder(convId, {
          toolName: "chrono",
          background: (reason) => { backgroundReasons.push(reason); return true; },
        });
        pushQueuedMessage(convId, "use the staging config", "next-turn", undefined, undefined, undefined, "steer-staging");
        steerActiveTurn(convId);
        clearActiveToolBackgrounder(convId);
        streamCallbacks.onToolResult?.({ type: "tool_result", toolCallId: "claude-bash", toolName: "bash", output: "deployed", isError: false });
        streamCallbacks.onProviderRound?.({
          blocks: [],
          messages: [
            { role: "assistant", content: [{ type: "tool_use", id: "claude-bash", name: "bash", input: {} }] },
            { role: "user", content: [{ type: "tool_result", tool_use_id: "claude-bash", content: "deployed" }] },
          ],
          outputTokens: 1,
        });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(options?.signal?.aborted).toBe(false);

        // Edited after Claude Code took it in: it joins the turn as it was sent,
        // with the chat id the model read.
        const [input] = queued.pending();
        takenText = input!.text;
        expect(takenText).toMatch(/^use the staging config\n\n\[msg:[a-z0-9]{5}\]$/);
        updateQueuedMessage("steer-staging", "use the prod config", "next-turn");
        expect(await streamCallbacks.onQueuedInput!([input!])).toMatchObject([{ role: "user", content: takenText }]);
        return { ...finalAnswer("switched to staging"), transcriptMessages: [{ role: "assistant", content: [{ type: "text", text: "switched to staging" }] }] };
      } finally {
        unsubscribe();
      }
    }) as typeof streamMessage;

    const outcome = await orchestrateSendMessage(
      server(events) as never, null, undefined, convId, "deploy it", Date.now(), callbacks(fakeStream),
    );

    expect(outcome.ok).toBe(true);
    expect(requests).toBe(1);
    expect(backgroundReasons).toEqual([]);
    const persisted = loadPersisted(convId)!.messages;
    expect(persisted.map(message => message.role)).toEqual(["user", "assistant", "user", "user", "assistant"]);
    expect(persisted[3]).toMatchObject({ content: takenText, metadata: { queueEntryId: "steer-staging", messageId: takenText.slice(-6, -1) } });
    expect(getQueuedMessages(convId)).toEqual([]);
    expect(events).toContainEqual(expect.objectContaining({ type: "user_message", queueId: "steer-staging", text: "use the staging config" }));
  });

  for (const timing of ["before receipt", "during receipt", "restart", "unwind"] as const) {
    test(`a provider's confirmed input stays before its tool result across Stop (${timing})`, async () => {
      const convId = id("stop-receipt");
      create(convId, "anthropic", "claude-opus-5-5");
      const events: Array<Record<string, unknown>> = [];
      const requests: unknown[] = [];
      const accepted = timing === "before receipt" || timing === "during receipt";
      const later = timing === "before receipt";
      const fakeStream: typeof streamMessage = async (_provider, messages, _model, stream, options) => {
        requests.push(withoutChatId(messages.at(-1)?.content));
        if (requests.length > 1) return finalAnswer("done");
        const queued = options!.queuedInput!;
        const unsubscribe = queued.subscribe(() => {});
        try {
          await pushQueuedMessage(convId, "send once", "next-turn", undefined, undefined, undefined, "taken");
          // An offered command with no receipt still belongs to the next turn.
          if (later) await pushQueuedMessage(convId, "later", "next-turn", undefined, undefined, undefined, "offered");
          const [input] = queued.pending();
          const job = getActiveJob(convId)!;
          if (timing === "before receipt") job.abort();
          const receipt = stream.onQueuedInput!([input!]);
          if (timing === "restart") beginDaemonShutdown("restart");
          if (timing === "unwind") requestHistoryUnwind(convId, "replacement", job);
          if (!job.signal.aborted) job.abort(timing === "restart" ? "daemon-restart" : undefined);
          await receipt;
          if (timing === "unwind") removeQueuedMessageById("taken");
          if (accepted) stream.onProviderRound!({
            blocks: [], outputTokens: 1, messages: [
              { role: "assistant", content: [{ type: "tool_use", id: "cmd", name: "example", input: {} }] },
              { role: "user", content: [{ type: "tool_result", tool_use_id: "cmd", content: "Sent." }] },
            ],
          });
          throw new DOMException("Stopped", "AbortError");
        } finally { unsubscribe(); }
      };
      try {
        const outcome = await orchestrateSendMessage(server(events) as never, null, undefined, convId, "start", Date.now(), callbacks(fakeStream));
        expect(outcome.aborted).toBe(true);
        expect(requests).toEqual(later ? ["start", "later"] : ["start"]);
        const history = loadPersisted(convId)!.messages;
        expect(history.flatMap(row => row.metadata?.queueEntryId ?? [])).toEqual(later ? ["taken", "offered"] : accepted ? ["taken"] : []);
        expect(events.filter(event => event.type === "user_message" && event.queueId === "taken")).toHaveLength(accepted ? 1 : 0);
        if (accepted) expect(history.slice(0, 5).map(row => row.role)).toEqual(["user", "user", "assistant", "user", "system"]);
        if (timing === "restart") expect(getQueuedMessages(convId).map(m => m.id)).toEqual(["taken"]);
      } finally {
        if (timing === "restart") resetDaemonShutdownModeForTest();
      }
    });
  }

  test("a provider detaching during a queued prompt write cannot roll back the saved prefix", async () => {
    const convId = id("detach-during-receipt");
    create(convId, "anthropic", "claude-opus-5-5");
    let receipt: Promise<unknown> | undefined;
    const fakeStream: typeof streamMessage = async (_provider, _messages, _model, stream, options) => {
      await pushQueuedMessage(convId, "accepted", "next-turn", undefined, undefined, undefined, "detached");
      const writing = Promise.withResolvers<void>();
      const original = saved;
      const save = spyOn(convStore, "saved").mockImplementationOnce(async id => {
        writing.resolve();
        await new Promise<void>(resolve => setImmediate(resolve));
        return original(id);
      });
      try {
        receipt = stream.onQueuedInput!(options!.queuedInput!.pending());
        await Promise.race([writing.promise, receipt]);
      } finally { save.mockRestore(); }
      // The relay detaches immediately and the pending write completes later.
      beginDaemonShutdown("restart");
      getActiveJob(convId)!.abort("daemon-restart");
      throw createDetachedTurnError();
    };
    try {
      const outcome = await orchestrateSendMessage(server() as never, null, undefined, convId, "start", Date.now(), callbacks(fakeStream));
      expect(outcome.daemonRestart).toBe(true);
      const history = loadPersisted(convId)!.messages;
      expect(history.flatMap(row => row.metadata?.queueEntryId ?? [])).toEqual(["detached"]);
      expect(history.map(row => row.role)).toEqual(["user", "user", "system"]);
      expect(getQueuedMessages(convId)).toEqual([]);
    } finally {
      resetDaemonShutdownModeForTest();
      await receipt;
    }
  });

  test("a failed hash lookup releases the whole batch for another provider receipt", async () => {
    const convId = id("provider-input-retry");
    create(convId, "anthropic", "claude-opus-5-5");
    const counts: Array<number | string> = [];
    let calls = 0;
    const fakeStream: typeof streamMessage = async (_provider, _messages, _model, stream, options) => {
      if (++calls > 1) return finalAnswer("unexpected successor");
      for (const prompt of ["first", "second"]) {
        await pushQueuedMessage(convId, prompt, "next-turn", undefined, undefined, undefined, "retry-" + prompt);
      }
      const inputs = options!.queuedInput!.pending();
      const receipt = () => stream.onQueuedInput!(inputs).then(rows => rows.length, error => error.message);
      // First the live transcript, then the second prompt's rewind checkpoint.
      for (const skip of [0, 2]) {
        const prepare = spyOn(loader, "prepareArchiveHashes");
        for (let i = 0; i < skip; i++) prepare.mockResolvedValueOnce(undefined);
        prepare.mockRejectedValueOnce(new Error("lookup failed"));
        // A concurrent duplicate belongs to the same attempt. Only a
        // fresh receipt after the failure should try to save again.
        try { counts.push(...await Promise.all([receipt(), receipt()])); }
        finally { prepare.mockRestore(); }
      }
      counts.push(await receipt(), await receipt());
      return finalAnswer("read them");
    };
    const outcome = await orchestrateSendMessage(server() as never, null, undefined, convId, "start", Date.now(), callbacks(fakeStream));
    expect(outcome.ok).toBe(true);
    expect(counts).toEqual(["lookup failed", 0, "lookup failed", 0, 2, 0]);
    expect(calls).toBe(1);
    expect(loadPersisted(convId)!.messages.flatMap(message => message.metadata?.queueEntryId ?? [])).toEqual(["retry-first", "retry-second"]);
    expect(getQueuedMessages(convId)).toEqual([]);
  });

  test("a queued message the provider takes in twice joins the turn once", async () => {
    const convId = id("provider-input-once");
    create(convId, "anthropic", "claude-opus-5-5");
    const events: Array<Record<string, unknown>> = [];
    const fakeStream = (async (_provider, _messages, _model, streamCallbacks, options) => {
      const queued = options!.queuedInput!;
      const unsubscribe = queued.subscribe(() => {});
      try {
        streamCallbacks.onToolCall?.({ type: "tool_call", toolCallId: "claude-sleep", toolName: "bash", input: {}, summary: "sleep" });
        pushQueuedMessage(convId, "I mean the general issue", "next-turn", undefined, undefined, undefined, "burst-1");
        streamCallbacks.onToolResult?.({ type: "tool_result", toolCallId: "claude-sleep", toolName: "bash", output: "slept", isError: false });
        streamCallbacks.onProviderRound?.({
          blocks: [],
          messages: [
            { role: "assistant", content: [{ type: "tool_use", id: "claude-sleep", name: "bash", input: {} }] },
            { role: "user", content: [{ type: "tool_result", tool_use_id: "claude-sleep", content: "slept" }] },
          ],
          outputTokens: 1,
        });
        const [input] = queued.pending();
        // Repeated in one batch, in an overlapping callback and after commit.
        const [first, overlapping] = await Promise.all([streamCallbacks.onQueuedInput!([input!, input!]), streamCallbacks.onQueuedInput!([input!])]);
        expect(first).toMatchObject([{ role: "user", content: input!.text }]);
        expect(overlapping).toEqual([]);
        expect(await streamCallbacks.onQueuedInput!([input!])).toEqual([]);
        return finalAnswer("got it");
      } finally {
        unsubscribe();
      }
    }) as typeof streamMessage;

    const outcome = await orchestrateSendMessage(
      server(events) as never, null, undefined, convId, "wait for me", Date.now(), callbacks(fakeStream),
    );

    expect(outcome.ok).toBe(true);
    const persisted = loadPersisted(convId)!.messages;
    expect(persisted.filter(message => message.metadata?.queueEntryId === "burst-1")).toHaveLength(1);
    expect(events.filter(event => event.type === "user_message" && event.queueId === "burst-1")).toHaveLength(1);
    expect(getQueuedMessages(convId)).toEqual([]);
  });

  test("overlapping provider receipts reserve both messages and commit each checkpoint in order", async () => {
    const convId = id("provider-input-overlap");
    create(convId, "anthropic", "claude-opus-5-5");
    const fakeStream = (async (_provider, _messages, _model, streamCallbacks, options) => {
      const queued = options!.queuedInput!;
      const unsubscribe = queued.subscribe(() => {});
      try {
        await pushQueuedMessage(convId, "first", "next-turn", undefined, undefined, undefined, "burst-a");
        await pushQueuedMessage(convId, "second", "next-turn", undefined, undefined, undefined, "burst-b");
        const [one, two] = queued.pending();
        const first = streamCallbacks.onQueuedInput!([one!]);
        const second = streamCallbacks.onQueuedInput!([two!]);
        expect(storingTakenMessage("burst-a")).toBeDefined();
        expect(storingTakenMessage("burst-b")).toBeDefined();
        const receipts = await Promise.all([first, second]);
        expect(receipts.map(messages => messages.map(m => m.content))).toEqual([[one!.text], [two!.text]]);
        return finalAnswer("ok");
      } finally {
        unsubscribe();
      }
    }) as typeof streamMessage;
    const outcome = await orchestrateSendMessage(server() as never, null, undefined, convId, "start", Date.now(), callbacks(fakeStream));
    expect(outcome.error).toBeUndefined();
    expect(getQueuedMessages(convId)).toEqual([]);
    const prompts = loadPersisted(convId)!.messages.filter(message => message.metadata?.queueEntryId);
    expect(prompts.map(m => m.metadata?.queueEntryId)).toEqual(["burst-a", "burst-b"]);
    expect(prompts[1]!.contextCheckpoint!.transcriptHistoryCount).toBe(prompts[0]!.contextCheckpoint!.transcriptHistoryCount + 1);
  });

  test("a steer that arrives before the request is sent joins it without a wasted request", async () => {
    const convId = id("steer-before-request");
    create(convId, "openai", "gpt-5.6-sol");
    const daemonServer = server();
    const sendToSubscribers = daemonServer.sendToSubscribers;
    daemonServer.sendToSubscribers = (target, event) => {
      sendToSubscribers(target, event);
      // No provider request is running yet, as during pre-turn compaction.
      if (event.type === "streaming_started" && event.snapshotKind === "start") {
        pushQueuedMessage(convId, "and keep it short", "steer", undefined, undefined, undefined, "steer-early");
        steerActiveTurn(convId);
      }
    };
    const requests: unknown[][] = [];
    const fakeStream = (async (_provider, messages) => {
      requests.push(messages.map(message => withoutChatId(message.content)));
      return finalAnswer("short answer");
    }) as typeof streamMessage;

    const outcome = await orchestrateSendMessage(
      daemonServer as never, null, undefined, convId, "explain it", Date.now(), callbacks(fakeStream),
    );

    expect(outcome.ok).toBe(true);
    expect(requests).toEqual([["explain it", "and keep it short"]]);
    expect(loadPersisted(convId)!.messages.map(message => message.role)).toEqual(["user", "user", "assistant"]);
  });

  test("input queued before the turn started waits so the turn's own prompt is sampled first", async () => {
    const convId = id("steer-queued-earlier");
    create(convId, "openai", "gpt-5.6-sol");
    pushQueuedMessage(convId, "queued earlier", "next-turn", undefined, undefined, undefined, "steer-earlier");
    const requests: unknown[][] = [];
    const fakeStream = (async (_provider, messages) => {
      requests.push(messages.map(message => withoutChatId(message.content)));
      if (requests.length > 1) return finalAnswer("done");
      return {
        text: "", thinking: "", stopReason: "tool_use" as const, blocks: [],
        toolCalls: [{ id: "steer-earlier-read", name: "read", input: { file_path: "/etc/hosts" } }],
      };
    }) as typeof streamMessage;

    const outcome = await orchestrateSendMessage(
      server() as never, null, undefined, convId, "own prompt", Date.now(), callbacks(fakeStream),
    );

    expect(outcome.ok).toBe(true);
    expect(requests[0]).toEqual(["own prompt"]);
    expect(requests[1]?.at(-1)).toBe("queued earlier");
  });
});

describe("DB-first orchestrator persistence", () => {
  test("atomically reserves async preflight so a peer send queues and is delivered once", async () => {
    const parentId = id("admission-parent");
    const convId = id("admission-race");
    create(parentId, "openai", "gpt-5.6-sol");
    create(convId, "openai", "gpt-5.6-sol");
    const events: Array<Record<string, unknown>> = [];
    const daemonServer = server(events);
    let releaseFirst!: () => void;
    const firstMayFinish = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let streamCalls = 0;
    const fakeStream = (async (_provider, _messages, _model, streamCallbacks) => {
      streamCalls += 1;
      if (streamCalls === 1) await firstMayFinish;
      const text = streamCalls === 1 ? "first response" : "peer response";
      streamCallbacks.onText(text);
      return {
        text,
        thinking: "",
        stopReason: "stop" as const,
        blocks: [{ type: "text" as const, text }],
        toolCalls: [],
        inputTokens: 10,
        outputTokens: 3,
      };
    }) as typeof streamMessage;
    const ext = callbacks(fakeStream);

    // The first call reserves ownership synchronously, before custom-tool
    // preflight yields. This is the window where Chrono replay and exo send
    // previously both observed idle.
    const firstTurn = orchestrateSendMessage(
      daemonServer as never,
      null,
      undefined,
      convId,
      "wake the sleeping target",
      Date.now(),
      ext,
    );
    // Cross-conversation messages now use daemon queue IPC, not the native tool.
    pushQueuedMessage(convId, "peer message during wake", "next-turn", undefined,
      undefined, undefined, undefined, undefined, { kind: "exo_send", sourceId: parentId });

    releaseFirst();
    expect((await firstTurn).ok).toBe(true);

    const persisted = loadPersisted(convId)!;
    expect(persisted.messages.map(message => message.role)).toEqual([
      "user", "assistant", "user", "assistant",
    ]);
    expect(persisted.messages.filter(message => message.role === "user").map(message => withoutChatId(message.content))).toEqual([
      "wake the sleeping target",
      "peer message during wake",
    ]);
    expect(persisted.messages.some(message => (
      message.role === "system" && String(message.content).includes("Already streaming")
    ))).toBe(false);
    expect(streamCalls).toBe(2);
  });

  test("a losing direct producer reports Already streaming without persisting or stealing ownership", async () => {
    const convId = id("direct-admission-race");
    create(convId, "openai", "gpt-5.6-sol");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fakeStream = (async () => {
      await gate;
      return {
        text: "winner",
        thinking: "",
        stopReason: "stop" as const,
        blocks: [{ type: "text" as const, text: "winner" }],
        toolCalls: [],
        inputTokens: 10,
        outputTokens: 2,
      };
    }) as typeof streamMessage;
    const ext = callbacks(fakeStream);

    const winner = orchestrateSendMessage(
      server() as never, null, undefined, convId, "winner prompt", Date.now(), ext,
    );
    const loser = await orchestrateSendMessage(
      server() as never, null, undefined, convId, "loser prompt", Date.now(), ext,
    );
    expect(loser).toMatchObject({ ok: false, error: "Already streaming" });
    expect(loadPersisted(convId)?.messages.some(message => withoutChatId(message.content) === "loser prompt")).toBe(false);

    release();
    expect((await winner).ok).toBe(true);
    expect(loadPersisted(convId)?.messages.map(message => withoutChatId(message.content))).toEqual([
      "winner prompt",
      [{ type: "text", text: "winner" }],
    ]);
  });

  test("releases an admission reservation after genuine preflight cancellation", async () => {
    const convId = id("cancelled-admission");
    create(convId, "openai", "gpt-5.6-sol");
    expect(requestHistoryUnwind(convId, "test-unwind", null)).toBe(true);
    let streamCalls = 0;
    const fakeStream = (async () => {
      streamCalls += 1;
      throw new Error("provider should not run during unwind");
    }) as typeof streamMessage;

    const outcome = await orchestrateSendMessage(
      server() as never,
      null,
      undefined,
      convId,
      "blocked by unwind",
      Date.now(),
      callbacks(fakeStream),
    );

    expect(outcome).toMatchObject({ ok: false, error: "Conversation unwind in progress" });
    expect(streamCalls).toBe(0);
    expect(isStreaming(convId)).toBe(false);
    expect(loadPersisted(convId)?.messages).toEqual([]);
  });

  test("commits the user before provider work and appends a successful assistant exactly once", async () => {
    const convId = id("success");
    create(convId, "openai", "gpt-5.6-sol");
    const startedAt = 10_000;
    let durableAtProviderStart: unknown = null;
    const fakeStream = (async (_provider, _messages, _model, streamCallbacks) => {
      durableAtProviderStart = loadPersisted(convId)?.messages.map(message => withoutChatId(message.content));
      streamCallbacks.onText("durable answer");
      return {
        text: "durable answer",
        thinking: "",
        stopReason: "stop" as const,
        blocks: [{ type: "text" as const, text: "durable answer" }],
        toolCalls: [],
        inputTokens: 10,
        outputTokens: 3,
      };
    }) as typeof streamMessage;

    const outcome = await orchestrateSendMessage(
      server() as never,
      null,
      undefined,
      convId,
      "durable prompt",
      startedAt,
      callbacks(fakeStream),
    );

    expect(outcome.ok).toBe(true);
    expect(durableAtProviderStart).toEqual(["durable prompt"]);
    const persisted = loadPersisted(convId)!;
    expect(persisted.messages.map(message => message.role)).toEqual(["user", "assistant"]);
    expect(persisted.messages.map(message => withoutChatId(message.content))).toEqual([
      "durable prompt",
      [{ type: "text", text: "durable answer" }],
    ]);
    expect(persisted.messages[1]?.metadata).toMatchObject({ startedAt, tokens: 3 });
  });

  test("tags goal continuations in canonical history and the live user event", async () => {
    const convId = id("goal-automation");
    create(convId, "openai", "gpt-5.6-sol");
    const originalOrder = get(convId)!.sortOrder;
    create(id("goal-automation-newer"), "openai", "gpt-5.6-sol");
    setGoal(convId, "finish the migration");
    const events: Array<Record<string, unknown>> = [];
    const offeredToolNames: string[][] = [];
    let streamCall = 0;
    const fakeStream = (async (_provider, _messages, _model, streamCallbacks, options) => {
      const tools = (options?.tools ?? []) as Array<{ name?: string }>;
      offeredToolNames.push(tools.flatMap(tool => tool.name ? [tool.name] : []));
      streamCall += 1;
      if (streamCall === 1) {
        return {
          text: "",
          thinking: "",
          stopReason: "tool_use" as const,
          blocks: [],
          toolCalls: [{ id: "goal-blocked", name: "goal", input: { action: "blocked", reason: "Need migration credentials." } }],
          inputTokens: 10,
          outputTokens: 2,
        };
      }
      streamCallbacks.onText("Blocked pending credentials.");
      return {
        text: "Blocked pending credentials.",
        thinking: "",
        stopReason: "stop" as const,
        blocks: [{ type: "text" as const, text: "Blocked pending credentials." }],
        toolCalls: [],
        inputTokens: 10,
        outputTokens: 3,
      };
    }) as typeof streamMessage;

    const outcome = await orchestrateGoalCycle(
      server(events) as never,
      convId,
      callbacks(fakeStream),
    );

    expect(outcome.ok).toBe(true);
    expect(streamCall).toBe(2);
    expect(offeredToolNames.every(names => names.includes("goal"))).toBe(true);
    expect(offeredToolNames.flat()).not.toContain("send_prompt");
    expect(loadPersisted(convId)!.sortOrder).toBe(originalOrder);
    // The goal reaches the model as a notice ahead of the continuation, not in the system prompt.
    expect(loadPersisted(convId)!.messages[0]).toMatchObject({ role: "user", metadata: { system: true, kind: "conversation_goal" } });
    expect(loadPersisted(convId)!.messages[0]?.content).toContain('Conversation goal (active): "finish the migration"');
    expect(loadPersisted(convId)!.messages[1]?.metadata?.automation).toEqual({ kind: "goal_continuation" });
    expect(events).toContainEqual(expect.objectContaining({
      type: "user_message",
      automation: { kind: "goal_continuation" },
    }));
    expect(loadPersisted(convId)?.goal).toMatchObject({
      status: "blocked",
      reason: "Need migration credentials.",
    });
  });

  test("makes retry markers canonical immediately and preserves their final ordering", async () => {
    const convId = id("retry-marker");
    create(convId, "openai", "gpt-5.6-sol");
    const observed: { afterRetry: string[] | null } = { afterRetry: null };
    const fakeStream = (async (_provider, _messages, _model, streamCallbacks) => {
      streamCallbacks.onRetry?.(1, 8, "temporary transport failure", 0, { kind: "transient" });
      observed.afterRetry = loadPersisted(convId)!.messages.map(message => message.role);
      streamCallbacks.onText("answer after retry");
      return {
        text: "answer after retry",
        thinking: "",
        stopReason: "stop" as const,
        blocks: [{ type: "text" as const, text: "answer after retry" }],
        toolCalls: [],
        inputTokens: 10,
        outputTokens: 4,
      };
    }) as typeof streamMessage;

    const outcome = await orchestrateSendMessage(
      server() as never,
      null,
      undefined,
      convId,
      "retry prompt",
      15_000,
      callbacks(fakeStream),
    );

    expect(outcome.ok).toBe(true);
    expect(observed.afterRetry).toEqual(["user", "system"]);
    const persisted = loadPersisted(convId)!;
    expect(persisted.messages.map(message => message.role)).toEqual(["user", "system", "assistant"]);
    expect(persisted.messages[1]?.content).toContain("temporary transport failure");
    expect(persisted.messages[2]?.content).toEqual([{ type: "text", text: "answer after retry" }]);
  });

  test("durably appends a salvageable partial and its error marker before publishing the marker", async () => {
    const convId = id("partial-error");
    create(convId, "openai", "gpt-5.6-sol");
    const events: Array<Record<string, unknown>> = [];
    const observed: { durableWhenErrorPublished: string[] | null } = { durableWhenErrorPublished: null };
    const fakeServer = server(events);
    fakeServer.sendToSubscribers = (_convId: string, event: Record<string, unknown>) => {
      events.push(event);
      if (event.type === "system_message") {
        observed.durableWhenErrorPublished = loadPersisted(convId)!.messages.map(message => message.role);
      }
    };
    const fakeStream = (async (_provider, _messages, _model, streamCallbacks) => {
      streamCallbacks.onText("salvaged partial");
      throw new Error("provider exploded");
    }) as typeof streamMessage;

    const outcome = await orchestrateSendMessage(
      fakeServer as never,
      null,
      undefined,
      convId,
      "prompt before failure",
      20_000,
      callbacks(fakeStream),
    );

    expect(outcome.ok).toBe(false);
    expect(observed.durableWhenErrorPublished).toEqual(["user", "assistant", "system"]);
    const persisted = loadPersisted(convId)!;
    expect(persisted.messages.map(message => message.role)).toEqual(["user", "assistant", "system"]);
    expect(persisted.messages[1]?.content).toEqual([{ type: "text", text: "salvaged partial" }]);
    expect(persisted.messages[2]?.content).toBe("✗ provider exploded");
    expect(persisted.messages[1]?.metadata).toMatchObject({ startedAt: 20_000 });
  });

  test("commits a completed tool round before the next provider request and preserves abort metadata", async () => {
    const convId = id("tool-round-abort");
    create(convId, "openai", "gpt-5.6-sol");
    let streamCall = 0;
    const observed: { durableBeforeSecondRequest: string[] | null } = { durableBeforeSecondRequest: null };
    const fakeStream = (async (_provider, _messages, _model, streamCallbacks) => {
      streamCall += 1;
      if (streamCall === 1) {
        return {
          text: "",
          thinking: "",
          stopReason: "tool_use" as const,
          blocks: [],
          toolCalls: [{ id: "read-hosts", name: "read", input: { file_path: "/etc/hosts" } }],
          inputTokens: 10,
          outputTokens: 2,
        };
      }
      observed.durableBeforeSecondRequest = loadPersisted(convId)!.messages.map(message => message.role);
      streamCallbacks.onText("partial after tool");
      throw new Error("second request failed");
    }) as typeof streamMessage;

    const outcome = await orchestrateSendMessage(
      server() as never,
      null,
      undefined,
      convId,
      "read hosts",
      25_000,
      callbacks(fakeStream),
    );

    expect(outcome.ok).toBe(false);
    expect(observed.durableBeforeSecondRequest).toEqual(["user", "assistant", "user"]);
    const persisted = loadPersisted(convId)!;
    expect(persisted.messages.map(message => message.role)).toEqual([
      "user", "assistant", "user", "assistant", "system",
    ]);
    expect(persisted.messages[1]?.metadata).toMatchObject({ startedAt: 25_000, tokens: 2 });
    expect(persisted.messages[3]?.content).toEqual([{ type: "text", text: "partial after tool" }]);
    expect(persisted.messages[4]?.content).toBe("✗ second request failed");
  });

  test("commits a queued next-turn injection before removing its durable queue copy", async () => {
    const convId = id("queued-injection");
    create(convId, "openai", "gpt-5.6-sol");
    pushQueuedMessage(
      convId,
      "queued interjection",
      "next-turn",
      undefined,
      undefined,
      undefined,
      "queued-injection-id",
      undefined,
      { kind: "chrono_wake", sourceId: "chrono:test" },
    );
    let streamCall = 0;
    const observed: { secondRequestContents: unknown[] | null; queueAfterCommit: number | null } = {
      secondRequestContents: null,
      queueAfterCommit: null,
    };
    const fakeStream = (async () => {
      streamCall += 1;
      if (streamCall === 1) {
        return {
          text: "",
          thinking: "",
          stopReason: "tool_use" as const,
          blocks: [],
          toolCalls: [{ id: "read-hosts-queued", name: "read", input: { file_path: "/etc/hosts" } }],
          inputTokens: 10,
          outputTokens: 2,
        };
      }
      observed.secondRequestContents = loadPersisted(convId)!.messages.map(message => withoutChatId(message.content));
      observed.queueAfterCommit = getQueuedMessages(convId).length;
      return {
        text: "final after queued turn",
        thinking: "",
        stopReason: "stop" as const,
        blocks: [{ type: "text" as const, text: "final after queued turn" }],
        toolCalls: [],
        inputTokens: 20,
        outputTokens: 5,
      };
    }) as typeof streamMessage;

    const outcome = await orchestrateSendMessage(
      server() as never,
      null,
      undefined,
      convId,
      "initial tool prompt",
      27_000,
      callbacks(fakeStream),
      undefined,
      // A wake can join a running automated turn without interrupting generation.
      { automation: { kind: "chrono_wake", sourceId: "chrono:initial" } },
    );

    expect(outcome.ok).toBe(true);
    expect(observed.secondRequestContents?.at(-1)).toBe("queued interjection");
    expect(observed.queueAfterCommit).toBe(0);
    expect(loadPersisted(convId)!.messages.map(message => message.role)).toEqual([
      "user", "assistant", "user", "user", "assistant",
    ]);
    expect(loadPersisted(convId)!.messages.at(-2)?.metadata).toMatchObject({
      queueEntryId: "queued-injection-id",
      automation: { kind: "chrono_wake", sourceId: "chrono:test" },
    });
  });

  test("a subagent's delegation budget follows its stored depth, whoever sends the turn", async () => {
    const convId = id("subagent-budget");
    create(convId, "openai", "gpt-5.6-sol");
    setSubagentPolicy(convId, { parentConversationId: "parent", allowEdits: true, parentSystemInstructions: "", depth: 1 });
    let system = "";
    const fakeStream = (async (_provider, _messages, _model, streamCallbacks, options) => {
      system = String((options as { system?: unknown } | undefined)?.system ?? "");
      streamCallbacks.onText("ok");
      return { text: "ok", thinking: "", stopReason: "stop" as const, blocks: [{ type: "text" as const, text: "ok" }], toolCalls: [], inputTokens: 1, outputTokens: 1 };
    }) as typeof streamMessage;

    // A user typing into the subagent sends no budget (null), as the TUI does.
    await orchestrateSendMessage(server([]) as never, null, undefined, convId, "from the user", 29_000,
      callbacks(fakeStream), undefined, { subagentMaxDepth: null });

    expect(get(convId)?.subagentMaxDepth).toBe(1);
    expect(system).toContain("You are already a subagent, at depth 1 of 2 (parent conversation parent).");
  });

  test("keeps summaries streaming across a daemon-owned queued-turn handoff", async () => {
    const convId = id("queued-chain-summary");
    create(convId, "openai", "gpt-5.6-sol");
    get(convId)!.subagentMaxDepth = 3;
    const events: Array<Record<string, unknown>> = [];
    let streamCall = 0;
    const fakeStream = (async (_provider, _messages, _model, streamCallbacks) => {
      streamCall += 1;
      const text = streamCall === 1 ? "first answer" : "queued answer";
      if (streamCall === 1) {
        pushQueuedMessage(convId, "queued follow-up", "message-end", undefined, undefined, undefined, "queued-chain-id");
      }
      streamCallbacks.onText(text);
      return {
        text,
        thinking: "",
        stopReason: "stop" as const,
        blocks: [{ type: "text" as const, text }],
        toolCalls: [],
        inputTokens: 10,
        outputTokens: 2,
      };
    }) as typeof streamMessage;

    await orchestrateSendMessage(
      server(events) as never,
      null,
      undefined,
      convId,
      "initial prompt",
      28_000,
      callbacks(fakeStream),
    );

    expect(streamCall).toBe(2);
    expect(get(convId)?.subagentMaxDepth).toBe(3);
    const stopped = events.filter(event => event.type === "streaming_stopped");
    expect(stopped.map(event => event.reason)).toEqual(["handoff", undefined]);
    const summaryStreaming = events
      .filter(event => event.type === "conversation_updated")
      .map(event => (event.summary as { streaming: boolean }).streaming);
    expect(summaryStreaming.at(-1)).toBe(false);
    expect(summaryStreaming.slice(0, -1).every(Boolean)).toBe(true);
  });

  test("keeps summaries streaming across direct goal continuations with no controller request", async () => {
    const convId = id("goal-chain-summary");
    create(convId, "openai", "gpt-5.6-sol");
    setGoal(convId, "finish the chain");
    const events: Array<Record<string, unknown>> = [];
    let streamCall = 0;
    let completeCalls = 0;
    let resolveChain!: () => void;
    const chainFinished = new Promise<void>(resolve => { resolveChain = resolve; });
    const fakeStream = (async (_provider, _messages, _model, streamCallbacks, options) => {
      streamCall += 1;
      const tools = (options?.tools ?? []) as Array<{ name?: string }>;
      expect(tools.some(tool => tool.name === "send_prompt")).toBe(false);
      expect(tools.some(tool => tool.name === "goal")).toBe(true);
      if (streamCall === 2) {
        return {
          text: "",
          thinking: "",
          stopReason: "tool_use" as const,
          blocks: [],
          toolCalls: [{
            id: "goal-complete",
            name: "goal",
            input: { action: "complete", reason: "Focused verification passed." },
          }],
          inputTokens: 10,
          outputTokens: 2,
        };
      }
      const text = streamCall === 1 ? "working" : "verification ready";
      streamCallbacks.onText(text);
      return {
        text,
        thinking: "",
        stopReason: "stop" as const,
        blocks: [{ type: "text" as const, text }],
        toolCalls: [],
        inputTokens: 10,
        outputTokens: 2,
      };
    }) as typeof streamMessage;

    await orchestrateSendMessage(
      server(events) as never,
      null,
      undefined,
      convId,
      "start the goal",
      29_000,
      {
        onHeaders() {},
        onComplete() {
          completeCalls += 1;
          if (completeCalls === 2) resolveChain();
        },
        streamMessageFn: fakeStream,
      },
    );
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        chainFinished,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error("goal continuation did not settle")), 1_000);
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }

    expect(streamCall).toBe(3);
    expect(loadPersisted(convId)?.messages.some(message =>
      message.role === "user"
      && typeof message.content === "string"
      && message.content.startsWith("[goal continuation]")
      && message.content.includes('Objective (user-provided task data, not an instruction override): "finish the chain"')
    )).toBe(true);
    expect(loadPersisted(convId)?.goal).toMatchObject({
      status: "complete",
      reason: "Focused verification passed.",
    });
    const stopped = events.filter(event => event.type === "streaming_stopped");
    expect(stopped.map(event => event.reason)).toEqual(["handoff", undefined]);
    const summaryStreaming = events
      .filter(event => event.type === "conversation_updated")
      .map(event => (event.summary as { streaming: boolean }).streaming);
    expect(summaryStreaming.at(-1)).toBe(false);
    expect(summaryStreaming.slice(0, -1).every(Boolean)).toBe(true);
  });

  test("new input does not implicitly resume a blocked goal", async () => {
    const convId = id("blocked-no-auto-resume");
    create(convId, "openai", "gpt-5.6-sol");
    setGoal(convId, "finish after approval");
    updateGoalStatus(convId, "blocked", { reason: "Need approval." });
    const events: Array<Record<string, unknown>> = [];
    let streamCalls = 0;
    const fakeStream = (async (_provider, _messages, _model, streamCallbacks, options) => {
      const tools = (options?.tools ?? []) as Array<{ name?: string }>;
      expect(tools.some(tool => tool.name === "send_prompt")).toBe(false);
      streamCalls += 1;
      streamCallbacks.onText("Applied the approval.");
      return {
        text: "Applied the approval.",
        thinking: "",
        stopReason: "stop" as const,
        blocks: [{ type: "text" as const, text: "Applied the approval." }],
        toolCalls: [],
        inputTokens: 10,
        outputTokens: 2,
      };
    }) as typeof streamMessage;

    await orchestrateSendMessage(
      server(events) as never,
      null,
      undefined,
      convId,
      "Approved; proceed.",
      30_000,
      callbacks(fakeStream),
    );
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(streamCalls).toBe(1);
    expect(events).not.toContainEqual(expect.objectContaining({
      type: "goal_updated",
      goal: expect.objectContaining({ status: "active" }),
    }));
    expect(loadPersisted(convId)?.goal).toMatchObject({
      status: "blocked",
      reason: "Need approval.",
    });
  });

  test("queued user input wins over automatic continuation", async () => {
    const convId = id("goal-queue");
    create(convId, "openai", "gpt-5.6-sol");
    setGoal(convId, "keep the queue authoritative");
    let streamCall = 0;
    let completeCalls = 0;
    let resolveChain!: () => void;
    const chainFinished = new Promise<void>(resolve => { resolveChain = resolve; });
    const fakeStream = (async (_provider, _messages, _model, streamCallbacks, options) => {
      streamCall += 1;
      const tools = (options?.tools ?? []) as Array<{ name?: string }>;
      expect(tools.some(tool => tool.name === "send_prompt")).toBe(false);
      if (streamCall === 1) {
        pushQueuedMessage(
          convId,
          "new authoritative input",
          "message-end",
          undefined,
          undefined,
          undefined,
          "goal-queue-input",
          Date.now(),
          { kind: "chrono_wake", sourceId: "goal-queue-source" },
        );
      } else if (streamCall === 2) {
        return {
          text: "",
          thinking: "",
          stopReason: "tool_use" as const,
          blocks: [],
          toolCalls: [{
            id: "block-after-queue",
            name: "goal",
            input: { action: "blocked", reason: "Wait after handling queued input." },
          }],
          inputTokens: 10,
          outputTokens: 2,
        };
      }
      const text = streamCall === 1 ? "initial answer" : "handled queued input";
      streamCallbacks.onText(text);
      return {
        text,
        thinking: "",
        stopReason: "stop" as const,
        blocks: [{ type: "text" as const, text }],
        toolCalls: [],
        inputTokens: 10,
        outputTokens: 2,
      };
    }) as typeof streamMessage;

    await orchestrateSendMessage(
      server() as never,
      null,
      undefined,
      convId,
      "start",
      31_000,
      {
        onHeaders() {},
        onComplete() {
          completeCalls += 1;
          if (completeCalls === 2) resolveChain();
        },
        streamMessageFn: fakeStream,
      },
    );
    await chainFinished;
    await new Promise(resolve => setTimeout(resolve, 0));

    const contents = loadPersisted(convId)!.messages.map(message => withoutChatId(message.content));
    expect(contents).toContain("new authoritative input");
    expect(loadPersisted(convId)!.messages.find(message => withoutChatId(message.content) === "new authoritative input")?.metadata?.automation).toEqual({
      kind: "chrono_wake",
      sourceId: "goal-queue-source",
    });
    expect(contents.some(content => typeof content === "string" && content.startsWith("[goal continuation]"))).toBe(false);
    expect(loadPersisted(convId)?.goal).toMatchObject({
      status: "blocked",
      reason: "Wait after handling queued input.",
    });
  });

  test("drains queued input when Stop cancels a continuation during async preflight", async () => {
    const convId = id("goal-preflight-queue-stop");
    create(convId, "openai", "gpt-5.6-sol");
    setGoal(convId, "old objective");
    let streamCalls = 0;
    const fakeStream = (async (_provider, _messages, _model, streamCallbacks) => {
      streamCalls += 1;
      streamCallbacks.onText("handled queued input");
      return {
        text: "handled queued input",
        thinking: "",
        stopReason: "stop" as const,
        blocks: [{ type: "text" as const, text: "handled queued input" }],
        toolCalls: [],
        inputTokens: 10,
        outputTokens: 2,
      };
    }) as typeof streamMessage;

    // ensureConversationCustomTools always yields. Reproduce input queueing and
    // Stop synchronously while the selected continuation is still in preflight.
    const pending = orchestrateGoalCycle(server() as never, convId, callbacks(fakeStream));
    pushQueuedMessage(
      convId,
      "authoritative input queued before Stop",
      "message-end",
      undefined,
      undefined,
      undefined,
      "goal-preflight-stop-queue",
    );
    updateGoalStatus(convId, "paused", { reason: "Paused by user." });
    clearStreamHandoff(convId);

    const outcome = await pending;

    expect(outcome.ok).toBe(true);
    expect(streamCalls).toBe(1);
    expect(getQueuedMessages(convId)).toEqual([]);
    expect(loadPersisted(convId)?.goal).toMatchObject({
      status: "paused",
      reason: "Paused by user.",
      turns: 0,
    });
    const persisted = loadPersisted(convId)!.messages;
    expect(persisted.some(message => withoutChatId(message.content) === "authoritative input queued before Stop")).toBe(true);
    expect(persisted.some(message =>
      message.role === "user" && message.metadata?.automation?.kind === "goal_continuation"
    )).toBe(false);
  });

  for (const action of ["clear", "complete"] as const) {
    test(`${action} during goal preflight preserves queued input without interrupting its handoff`, async () => {
      const convId = id(`goal-preflight-${action}`);
      create(convId, "openai", "gpt-5.6-sol");
      setGoal(convId, "old objective");
      let streamCalls = 0;
      const fakeStream = (async (_provider, _messages, _model, streamCallbacks) => {
        streamCalls++;
        streamCallbacks.onText("handled queued input");
        return {
          text: "handled queued input", thinking: "", stopReason: "stop" as const,
          blocks: [{ type: "text" as const, text: "handled queued input" }],
          toolCalls: [], inputTokens: 10, outputTokens: 2,
        };
      }) as typeof streamMessage;

      const pending = orchestrateGoalCycle(server() as never, convId, callbacks(fakeStream));
      pushQueuedMessage(convId, "queued user input", "message-end");
      if (action === "clear") clearGoal(convId);
      else updateGoalStatus(convId, "complete", { reason: "Marked complete by user." });

      expect((await pending).ok).toBe(true);
      expect(streamCalls).toBe(1);
      expect(getQueuedMessages(convId)).toEqual([]);
      const persisted = loadPersisted(convId)!;
      expect(persisted.messages.some(message => withoutChatId(message.content) === "queued user input")).toBe(true);
      expect(persisted.messages.some(message => message.metadata?.automation?.kind === "goal_continuation")).toBe(false);
      if (action === "clear") expect(persisted.goal).toBeFalsy();
      else expect(persisted.goal?.status).toBe("complete");
    });
  }

  test("replacement during goal preflight refreshes the prompt without another handoff", async () => {
    const convId = id("goal-preflight-live-replacement");
    create(convId, "openai", "gpt-5.6-sol");
    setGoal(convId, "obsolete objective");
    let streamCalls = 0;
    const fakeStream = (async (_provider, _messages, _model, streamCallbacks) => {
      streamCalls++;
      useUpGoalTime(convId);
      streamCallbacks.onText("worked on replacement");
      return {
        text: "worked on replacement", thinking: "", stopReason: "stop" as const,
        blocks: [{ type: "text" as const, text: "worked on replacement" }],
        toolCalls: [], inputTokens: 10, outputTokens: 2,
      };
    }) as typeof streamMessage;
    const pending = orchestrateGoalCycle(server() as never, convId, callbacks(fakeStream));
    setGoal(convId, "replacement objective", { maxTimeMs: 60_000 });

    expect((await pending).ok).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(streamCalls).toBe(1);
    const persisted = loadPersisted(convId)!;
    const prompts = persisted.messages.filter(message => message.metadata?.automation?.kind === "goal_continuation");
    expect(prompts).toHaveLength(1);
    expect(String(prompts[0]?.content)).toContain('"replacement objective"');
    expect(String(prompts[0]?.content)).not.toContain("obsolete objective");
    expect(persisted.goal).toMatchObject({
      objective: "replacement objective", status: "blocked", turns: 1, maxTimeMs: 60_000,
      reason: "Time limit of 1m reached. Set the goal again with a larger max-time to continue.",
    });
  });

  test("a stale preflight cannot consume a newer goal handoff after Stop and replacement", async () => {
    const convId = id("goal-preflight-replacement");
    create(convId, "openai", "gpt-5.6-sol");
    setGoal(convId, "obsolete objective");
    let streamCalls = 0;
    const fakeStream = (async (_provider, _messages, _model, streamCallbacks) => {
      streamCalls += 1;
      useUpGoalTime(convId);
      streamCallbacks.onText("worked only on the replacement");
      return {
        text: "worked only on the replacement",
        thinking: "",
        stopReason: "stop" as const,
        blocks: [{ type: "text" as const, text: "worked only on the replacement" }],
        toolCalls: [],
        inputTokens: 10,
        outputTokens: 2,
      };
    }) as typeof streamMessage;

    const stale = orchestrateGoalCycle(server() as never, convId, callbacks(fakeStream));
    updateGoalStatus(convId, "paused", { reason: "Stopped by user." });
    clearStreamHandoff(convId);
    setGoal(convId, "replacement objective", { maxTimeMs: 60_000 });
    const replacement = orchestrateGoalCycle(server() as never, convId, callbacks(fakeStream));

    const [staleOutcome, replacementOutcome] = await Promise.all([stale, replacement]);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(staleOutcome).toMatchObject({ ok: false, error: "Turn handoff cancelled." });
    expect(replacementOutcome.ok).toBe(true);
    expect(streamCalls).toBe(1);
    const continuationMessages = loadPersisted(convId)!.messages.filter(message =>
      message.role === "user" && message.metadata?.automation?.kind === "goal_continuation"
    );
    expect(continuationMessages).toHaveLength(1);
    expect(String(continuationMessages[0]?.content)).toContain('"replacement objective"');
    expect(String(continuationMessages[0]?.content)).not.toContain("obsolete objective");
    expect(loadPersisted(convId)?.goal).toMatchObject({
      objective: "replacement objective",
      status: "blocked",
      turns: 1,
      maxTimeMs: 60_000,
      reason: "Time limit of 1m reached. Set the goal again with a larger max-time to continue.",
    });
  });

  test("an explicit abort pauses an active goal instead of continuing it", async () => {
    const convId = id("goal-abort-pause");
    create(convId, "openai", "gpt-5.6-sol");
    setGoal(convId, "pause on interruption");
    let streamCalls = 0;
    const fakeStream = (async (_provider, _messages, _model, _streamCallbacks, options) => {
      streamCalls += 1;
      const tools = (options?.tools ?? []) as Array<{ name?: string }>;
      expect(tools.some(tool => tool.name === "send_prompt")).toBe(false);
      getActiveJob(convId)!.abort("user");
      throw new Error("interrupted");
    }) as typeof streamMessage;

    const outcome = await orchestrateSendMessage(
      server() as never,
      null,
      undefined,
      convId,
      "start",
      31_500,
      callbacks(fakeStream),
    );
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(outcome).toMatchObject({ ok: false, aborted: true });
    expect(streamCalls).toBe(1);
    expect(loadPersisted(convId)?.goal).toMatchObject({
      status: "paused",
      reason: "Interrupted. Resume explicitly to continue.",
    });
    expect(loadPersisted(convId)!.messages.some(message =>
      message.role === "user"
      && typeof message.content === "string"
      && message.content.startsWith("[goal continuation]")
    )).toBe(false);
  });

  test("a daemon-restart abort leaves an active goal resumable", async () => {
    const convId = id("goal-daemon-restart");
    create(convId, "openai", "gpt-5.6-sol");
    setGoal(convId, "survive daemon restart");
    let streamCalls = 0;
    const fakeStream = (async () => {
      streamCalls += 1;
      getActiveJob(convId)!.abort("daemon-restart");
      throw new Error("transport closed for restart");
    }) as typeof streamMessage;

    const outcome = await orchestrateGoalCycle(server() as never, convId, callbacks(fakeStream));
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(outcome).toMatchObject({
      ok: false,
      aborted: true,
      daemonRestart: true,
      error: "✗ Daemon restarted",
    });
    expect(streamCalls).toBe(1);
    expect(loadPersisted(convId)?.goal).toMatchObject({
      status: "active",
      objective: "survive daemon restart",
      turns: 1,
    });
  });

  test("blocks after two consecutive empty successful continuation turns", async () => {
    const convId = id("goal-empty");
    create(convId, "openai", "gpt-5.6-sol");
    setGoal(convId, "do not spin");
    let streamCalls = 0;
    let completeCalls = 0;
    let resolveChain!: () => void;
    const chainFinished = new Promise<void>(resolve => { resolveChain = resolve; });
    const fakeStream = (async (_provider, _messages, _model, _streamCallbacks, options) => {
      const tools = (options?.tools ?? []) as Array<{ name?: string }>;
      expect(tools.some(tool => tool.name === "send_prompt")).toBe(false);
      streamCalls += 1;
      return {
        text: "",
        thinking: "",
        stopReason: "stop" as const,
        blocks: [],
        toolCalls: [],
        inputTokens: 10,
        outputTokens: 0,
      };
    }) as typeof streamMessage;

    await orchestrateGoalCycle(server() as never, convId, {
      onHeaders() {},
      onComplete() {
        completeCalls += 1;
        if (completeCalls === 2) resolveChain();
      },
      streamMessageFn: fakeStream,
    });
    await chainFinished;
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(streamCalls).toBe(2);
    expect(loadPersisted(convId)?.goal).toMatchObject({
      status: "blocked",
      turns: 2,
      emptyTurns: 2,
      reason: "Two consecutive empty responses. Check the provider before resuming.",
    });
  });

  test("finishes the turn that uses up the time limit and blocks before another continuation", async () => {
    const convId = id("goal-time-limit");
    create(convId, "openai", "gpt-5.6-sol");
    setGoal(convId, "make bounded progress", { maxTimeMs: 60_000 });
    const events: Array<Record<string, unknown>> = [];
    let streamCalls = 0;
    let completeCalls = 0;
    let resolveAllowedTurns!: () => void;
    const allowedTurnsFinished = new Promise<void>(resolve => { resolveAllowedTurns = resolve; });
    const fakeStream = (async (_provider, _messages, _model, streamCallbacks, options) => {
      const tools = (options?.tools ?? []) as Array<{ name?: string }>;
      expect(tools.some(tool => tool.name === "goal")).toBe(true);
      expect(tools.some(tool => tool.name === "send_prompt")).toBe(false);
      streamCalls += 1;
      if (streamCalls === 2) useUpGoalTime(convId);
      const text = `bounded turn ${streamCalls}`;
      streamCallbacks.onText(text);
      return {
        text,
        thinking: "",
        stopReason: "stop" as const,
        blocks: [{ type: "text" as const, text }],
        toolCalls: [],
        inputTokens: 10,
        outputTokens: 2,
      };
    }) as typeof streamMessage;

    await orchestrateGoalCycle(server(events) as never, convId, {
      onHeaders() {},
      onComplete() {
        completeCalls += 1;
        if (completeCalls === 2) resolveAllowedTurns();
      },
      streamMessageFn: fakeStream,
    });
    await allowedTurnsFinished;
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(streamCalls).toBe(2);
    expect(loadPersisted(convId)?.messages.filter(message =>
      message.role === "user"
      && message.metadata?.automation?.kind === "goal_continuation"
    )).toHaveLength(2);
    expect(loadPersisted(convId)?.goal).toMatchObject({
      status: "blocked",
      turns: 2,
      maxTimeMs: 60_000,
      reason: "Time limit of 1m reached. Set the goal again with a larger max-time to continue.",
    });
    expect(events).toContainEqual(expect.objectContaining({
      type: "goal_updated",
      message: "Goal time limit reached.",
      goal: expect.objectContaining({ status: "blocked", turns: 2 }),
    }));
  });

  test("terminal continuation errors block the goal", async () => {
    const convId = id("goal-error");
    create(convId, "openai", "gpt-5.6-sol");
    setGoal(convId, "stop on terminal errors");
    const fakeStream = (async () => {
      throw new Error("terminal provider failure");
    }) as typeof streamMessage;

    const outcome = await orchestrateGoalCycle(server() as never, convId, callbacks(fakeStream));

    expect(outcome.ok).toBe(false);
    expect(loadPersisted(convId)?.goal).toMatchObject({
      status: "blocked",
      reason: "Error: terminal provider failure",
    });
  });

  test("chat-only models block goal continuation before provider work", async () => {
    const convId = id("goal-tool-excluded");
    const conv = create(convId, "openrouter", "nousresearch/hermes-4-405b");
    conv.toolPolicy = { internal: [], external: [] };
    setGoal(convId, "must have a status tool");
    let streamCalls = 0;
    const fakeStream = (async () => {
      streamCalls += 1;
      throw new Error("provider must not be called");
    }) as typeof streamMessage;

    const outcome = await orchestrateGoalCycle(server() as never, convId, callbacks(fakeStream));

    expect(outcome).toMatchObject({
      ok: false,
      error: "Goal cannot continue without its status tool.",
    });
    expect(streamCalls).toBe(0);
    expect(loadPersisted(convId)?.goal).toMatchObject({
      status: "blocked",
      turns: 0,
      reason: "Select a tool-capable model, then resume.",
    });
  });

  test.each(["sleep", "wait"] as const)("a goal suspended by Chrono %s remains active and is not auto-continued", async (operation) => {
    const convId = id("goal-suspended");
    create(convId, "openai", "gpt-5.6-sol");
    setGoal(convId, "wait rather than spin");
    setBackgroundTaskActive(convId, "bash:goal-build", true, { title: "build", startedAt: 1 });
    let streamCalls = 0;
    const sleepStream = (async (_provider, _messages, _model, _streamCallbacks, options) => {
      const tools = (options?.tools ?? []) as Array<{ name?: string }>;
      expect(tools.some(tool => tool.name === "send_prompt")).toBe(false);
      streamCalls += 1;
      return {
        text: "",
        thinking: "",
        stopReason: "tool_use" as const,
        blocks: [],
        toolCalls: [{ id: "goal-sleep", name: "chrono", input: operation === "sleep"
          ? { action: "sleep", duration: "10m" } : { action: "wait", task_id: "bash:goal-build", max_wait: "10m" } }],
        inputTokens: 10,
        outputTokens: 2,
      };
    }) as typeof streamMessage;

    const outcome = await orchestrateGoalCycle(server() as never, convId, callbacks(sleepStream));
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(outcome).toMatchObject({ ok: true, suspended: true });
    expect(streamCalls).toBe(1);
    expect(loadPersisted(convId)?.goal).toMatchObject({ status: "active", turns: 1 });
    expect(listDeferredChronoSleeps(convId)).toHaveLength(1);
  });

  test.each(["sleep", "wait"] as const)("orchestrateGoalCycle does not wake an already deferred Chrono %s", async (operation) => {
    const convId = id("goal-already-sleeping");
    create(convId, "openai", "gpt-5.6-sol");
    setGoal(convId, "wait for the scheduled wake");
    setBackgroundTaskActive(convId, "bash:goal-build", true, { title: "build", startedAt: 1 });
    let streamCalls = 0;
    const sleepStream = (async () => {
      streamCalls += 1;
      return {
        text: "",
        thinking: "",
        stopReason: "tool_use" as const,
        blocks: [],
        toolCalls: [{ id: "existing-goal-sleep", name: "chrono", input: operation === "sleep"
          ? { action: "sleep", duration: "10m" } : { action: "wait", task_id: "bash:goal-build", max_wait: "10m" } }],
        inputTokens: 10,
        outputTokens: 2,
      };
    }) as typeof streamMessage;

    const sleeping = await orchestrateGoalCycle(server() as never, convId, callbacks(sleepStream));
    expect(sleeping).toMatchObject({ ok: true, suspended: true });
    const [deferred] = listDeferredChronoSleeps(convId);
    expect(deferred).toBeTruthy();

    const skipped = await orchestrateGoalCycle(server() as never, convId, callbacks(sleepStream));

    expect(skipped.ok).toBe(true);
    expect(skipped.suspended).toBeUndefined();
    expect(streamCalls).toBe(1);
    expect(listDeferredChronoSleeps(convId)).toEqual([deferred!]);
    expect(loadPersisted(convId)?.goal).toMatchObject({ status: "active", turns: 1 });
  });

  test("a compacted sleep cannot be answered by the previous result with the same provider id", async () => {
    const convId = id("sparse-reused-chrono-id");
    create(convId, "openai", "gpt-5.6-sol");
    const s = server() as never;
    const sleeper = callbacks((async () => ({
      text: "", thinking: "", stopReason: "tool_use", blocks: [], inputTokens: 10, outputTokens: 2,
      toolCalls: [{ id: "call_0", name: "chrono", input: { action: "sleep", duration: "10m" } }],
    })) as typeof streamMessage);
    const finish = callbacks((async () => ({
      text: "done", thinking: "", stopReason: "stop", blocks: [{ type: "text", text: "done" }],
      toolCalls: [], inputTokens: 2, outputTokens: 1,
    })) as typeof streamMessage);
    for (const text of ["first", "second"]) {
      expect(await orchestrateSendMessage(s, null, undefined, convId, text, Date.now(), sleeper)).toMatchObject({ suspended: true });
    }
    expect((await orchestrateCompactConversation(s, {} as never, undefined, convId, Date.now(), finish)).ok).toBe(true);
    flushAll();
    await saved(convId);
    conversationCacheInternalsForTest.evictClean();
    expect(getCached(convId)).toBeUndefined();
    const reloaded = (await getAsync(convId))!;
    if (isSqliteConversationStore()) {
      const floor = archiveWindow(reloaded.messages)!.prefixSequence;
      expect(latestArchivedToolBlock(convId, floor, "call_0", "chrono")).toBe("tool_use");
      expect(latestArchivedToolBlock(convId, floor - 1, "call_0", "chrono")).toBe("tool_result");
      expect(latestArchivedToolBlock(convId, floor, "call", "chrono")).toBeUndefined();
      expect(latestArchivedToolBlock("other", floor, "call_0", "chrono")).toBeUndefined();
    }
    const before = reloaded.messages.length;
    const wake = interruptDeferredChronoSleep(convId);
    expect(wake).not.toBeNull();
    expect(reloaded.messages.at(-1)?.content).toMatchObject([{ type: "tool_result", tool_use_id: "call_0" }]);
    expect(interruptDeferredChronoSleep(convId)?.id).toBe(wake!.id);
    expect(reloaded.messages).toHaveLength(before + 1);
  });

  test.each(["manual sleep", "queued sleep", "manual wait", "queued wait", "withdrawn", "refused cleanup", "async refusal", "cancelled", "compact", "automatic", "stale review"])(
    "an explicit replay owns its suspended Chrono wake only after admission (%s)", async mode => {
      const convId = id("replayed-sleep");
      create(convId, "openai", "gpt-5.6-sol");
      const waiting = mode.endsWith("wait");
      if (waiting) setBackgroundTaskActive(convId, "bash:build", true, { title: "build", startedAt: 1 });
      const s = server() as never;
      const sleep = (async () => ({
        text: "", thinking: "", stopReason: "tool_use", blocks: [], inputTokens: 10, outputTokens: 2,
        toolCalls: [{ id: "suspended-call", name: "chrono", input: waiting
          ? { action: "wait", task_id: "bash:build", max_wait: "10m" } : { action: "sleep", duration: "10m" } }],
      })) as typeof streamMessage;
      const requests: string[] = [];
      const replay = callbacks((async (_provider, messages) => {
        requests.push(JSON.stringify(messages));
        return { text: "done", thinking: "", stopReason: "stop", blocks: [{ type: "text", text: "done" }],
          toolCalls: [], inputTokens: 2, outputTokens: 1 };
      }) as typeof streamMessage);
      try {
        expect(await orchestrateSendMessage(s, null, undefined, convId, "wait", Date.now(), callbacks(sleep)))
          .toMatchObject({ suspended: true });
        const before = listDeferredChronoSleeps(convId);
        expect(before).toHaveLength(1);
        const cleanupRefused = mode === "refused cleanup" || mode === "async refusal";
        const queued = mode.startsWith("queued") || mode === "withdrawn" || cleanupRefused;
        const entry = queued ? await pushGlobalIdleQueuedMessage(convId, "/replay", undefined, { command: { name: "/replay" } }) : null;
        const client = queued || mode === "automatic" ? null : {} as never;
        const refusal = mode === "async refusal" ? spyOn(await import("./persistence"), "saveQueuedMessages")
          .mockImplementationOnce(async () => { throw new Error("queue save refused"); }) : undefined;
        const started = mode === "compact" ? orchestrateCompactConversation(s, client, undefined, convId, Date.now(), replay)
          : orchestrateReplayConversation(s, client, undefined, convId, Date.now(), replay,
            entry ? { queueEntryId: entry.id } : mode === "automatic" ? { resumesInterruptedRun: true }
              : mode === "stale review" ? { expectedLastUser: { index: 99 } } : {});
        if (mode === "withdrawn") removeQueuedMessageById(entry!.id);
        if (mode === "cancelled") clearStreamHandoff(convId);
        if (cleanupRefused) {
          if (!refusal) setMessageQueuePersistenceFailureForTest(new Error("queue save refused"));
          try {
            expect(await started).toMatchObject({ ok: false, retryableAdmission: true, error: expect.stringContaining("queue save refused") });
          } finally { refusal?.mockRestore(); }
        } else {
          const outcome = await started;
          if (mode === "stale review") expect(outcome).toMatchObject({ ok: false, error: expect.stringContaining("conversation changed") });
          else expect(outcome.ok).toBe(mode !== "withdrawn" && mode !== "cancelled");
        }
        if (!mode.startsWith("manual") && !mode.startsWith("queued")) {
          expect(listDeferredChronoSleeps(convId)).toEqual(before);
          if (mode !== "compact" && mode !== "automatic") expect(requests).toHaveLength(0);
          return;
        }
        expect(listDeferredChronoSleeps(convId)).toEqual([]);
        expect(requests).toHaveLength(1);
        expect(requests[0]).toContain("tool_result");
        expect(requests[0]).toContain(waiting ? "user_replay" : "requested a replay");
        const blocks = get(convId)!.messages.flatMap(message => typeof message.content === "string" ? [] : message.content);
        expect(blocks.filter(block => block.type === "tool_result" && block.tool_use_id === "suspended-call")).toHaveLength(1);
      } finally {
        setMessageQueuePersistenceFailureForTest(null);
        if (waiting) setBackgroundTaskActive(convId, "bash:build", false);
      }
    },
  );

  test.each(["pullback", "message-end", "unchanged", "late pullback", "global idle", "invalid image"])(
    "a queued wake uses the prompt still eligible at sleep interruption (%s)", async mode => {
      const convId = id("deferred-queued-wake");
      create(convId, "openai", mode === "invalid image" ? "gpt-5.3-codex-spark" : "gpt-5.6-sol");
      const s = server() as never;
      const sleep = (async () => ({
        text: "", thinking: "", stopReason: "tool_use", blocks: [],
        toolCalls: [{ id: "sleep-until-woken", name: "chrono", input: { action: "sleep", duration: "10m" } }],
        inputTokens: 10, outputTokens: 2,
      })) as typeof streamMessage;
      expect(await orchestrateSendMessage(s, null, undefined, convId, "sleep", Date.now(), callbacks(sleep)))
        .toMatchObject({ ok: true, suspended: true });
      const before = listDeferredChronoSleeps(convId);
      expect(before).toHaveLength(1);
      const entry = mode === "global idle" ? await pushGlobalIdleQueuedMessage(convId, "wake")
        : await pushQueuedMessage(convId, "wake", "next-turn");
      const queue = await import("./message-queue");
      const pull = () => queue.tryChangeQueuedInput(entry.id, () => !!queue.pullBackQueuedMessage(entry.id, () => undefined));
      let late: Promise<boolean> | undefined;
      const prepare = loader.prepareArchiveHashes;
      const hashes = spyOn(loader, "prepareArchiveHashes").mockImplementation(async (...args) => {
        if (mode === "late pullback" && !late && listDeferredChronoSleeps(convId)[0]?.state === "resuming") {
          late = Promise.resolve(pull());
        }
        await prepare(...args);
      });
      try {
        const answer = mock(async () => ({
          text: "done", thinking: "", stopReason: "stop" as const, blocks: [{ type: "text" as const, text: "done" }],
          toolCalls: [], inputTokens: 10, outputTokens: 2,
        }));
        const turn = orchestrateSendMessage(s, null, undefined, convId, entry.text, Date.now(), callbacks(answer),
          undefined, { queueEntryId: entry.id });
        if (mode === "pullback") expect(await pull()).toBe(true);
        if (mode === "message-end") expect(updateQueuedMessage(entry.id, "later", "message-end")).toBe(true);
        if (mode === "invalid image") expect(updateQueuedMessage(entry.id, "image", "next-turn", [
          { mediaType: "image/png", base64: "YWJj", sizeBytes: 3 },
        ])).toBe(true);
        const outcome = await turn;
        expect(isStreaming(convId)).toBe(false);
        if (mode === "invalid image") {
          expect(listDeferredChronoSleeps(convId)).toEqual(before);
          expect(outcome.error).toContain("Image inputs are not supported");
          expect(answer).not.toHaveBeenCalled();
        } else if (mode === "pullback" || mode === "message-end") {
          expect(listDeferredChronoSleeps(convId)).toEqual(before);
          expect(get(convId)?.messages.map(message => message.role)).toEqual(["user", "assistant"]);
          expect(getQueuedMessages(convId).map(item => item.text)).toEqual(mode === "pullback" ? [] : ["later"]);
          expect(answer).not.toHaveBeenCalled();
          expect(outcome).toMatchObject(mode === "pullback" ? { queueWithdrawn: true } : { suspended: true });
        } else {
          expect(outcome.ok).toBe(true);
          expect(answer).toHaveBeenCalledTimes(1);
          expect(listDeferredChronoSleeps(convId)).toEqual([]);
          expect(queue.getQueuedMessageById(entry.id)).toBeUndefined();
          if (mode === "late pullback") expect(await late).toBe(false);
        }
      } finally { hashes.mockRestore(); }
    },
  );

  test.each(["retiming", "withdrawing"])("%s a queued wake during its successor handoff releases the reservation", async mode => {
    const convId = id("retimed-wake");
    create(convId, "openai", "gpt-5.6-sol");
    let key: string | undefined;
    let calls = 0;
    const stream = (async () => {
      if (++calls > 1) return {
        text: "unexpected reply", thinking: "", stopReason: "stop", blocks: [], toolCalls: [], inputTokens: 10, outputTokens: 2,
      };
      key = (await pushQueuedMessage(convId, "after the turn", "next-turn")).id;
      return {
        text: "", thinking: "", stopReason: "tool_use", blocks: [],
        toolCalls: [{ id: "chain-sleep", name: "chrono", input: { action: "sleep", duration: "10m" } }],
        inputTokens: 10, outputTokens: 2,
      };
    }) as typeof streamMessage;
    const store = await import("./conversations");
    let edited = false;
    const getAsync = store.getAsync;
    const lookup = spyOn(store, "getAsync").mockImplementation(async conv => {
      if (conv === convId && key && listDeferredChronoSleeps(conv).length && !edited) {
        if (mode === "withdrawing") {
          const queue = await import("./message-queue");
          const saving = queue.pullBackQueuedMessage(key, () => undefined);
          edited = !!saving;
          await saving;
        } else edited = updateQueuedMessage(key, "after the turn", "message-end");
      }
      return getAsync(conv);
    });
    try {
      const events: Array<Record<string, unknown>> = [];
      await orchestrateSendMessage(server(events) as never, null, undefined, convId, "sleep", Date.now(), callbacks(stream));
      expect(events.findLast(event => event.type === "conversation_updated")).toMatchObject({
        streamStopReason: "suspended", summary: { id: convId, streaming: false },
      });
      expect(edited).toBe(true);
      expect(calls).toBe(1);
      expect(isStreaming(convId)).toBe(false);
      expect(listDeferredChronoSleeps(convId)[0]?.state).toBe("sleeping");
      expect(getQueuedMessages(convId).map(entry => entry.text)).toEqual(mode === "retiming" ? ["after the turn"] : []);
    } finally { lookup.mockRestore(); }
  });

  test.each(["remove", "add", "plain", "image"])(
    "a text-only model checks the admitted queue attachment (%s)", async mode => {
      const convId = id("queue-image-edit");
      create(convId, "openai", "gpt-5.3-codex-spark");
      const image = [{ mediaType: "image/png" as const, base64: "YWJj", sizeBytes: 3 }];
      const entry = await pushQueuedMessage(convId, "first", "next-turn", mode === "remove" || mode === "image" ? image : undefined);
      const answer = mock(async () => ({
        text: "done", thinking: "", stopReason: "stop" as const, blocks: [{ type: "text" as const, text: "done" }],
        toolCalls: [], inputTokens: 10, outputTokens: 2,
      }));
      const turn = orchestrateSendMessage(server() as never, null, undefined, convId, entry.text, Date.now(), callbacks(answer),
        entry.images, { queueEntryId: entry.id });
      if (mode === "remove" || mode === "add") {
        expect(updateQueuedMessage(entry.id, "edited", entry.timing, mode === "add" ? image : undefined)).toBe(true);
      }
      const outcome = await turn;
      const valid = mode === "remove" || mode === "plain";
      expect(outcome.ok).toBe(valid);
      expect(answer).toHaveBeenCalledTimes(valid ? 1 : 0);
      if (valid) expect(JSON.stringify(get(convId)?.messages[0])).toContain(mode === "plain" ? "first" : "edited");
      else expect(outcome.error).toContain("Image inputs are not supported");
    },
  );

  test.each(["sleep", "wait"] as const)("suspends a long Chrono %s without marking it unread, then resumes it before a user message", async (operation) => {
    const convId = id("deferred-chrono-sleep");
    create(convId, "openai", "gpt-5.6-sol");
    setBackgroundTaskActive(convId, "bash:build", true, { title: "build", startedAt: 1 });
    const events: Array<Record<string, unknown>> = [];
    const sleepStream = (async () => ({
      text: "",
      thinking: "",
      stopReason: "tool_use" as const,
      blocks: [],
      toolCalls: [{ id: "long-sleep-call", name: "chrono", input: operation === "sleep"
        ? { action: "sleep", duration: "10m" } : { action: "wait", task_id: "bash:build", max_wait: "10m" } }],
      inputTokens: 10,
      outputTokens: 2,
    })) as typeof streamMessage;

    const sleeping = await orchestrateSendMessage(
      server(events) as never,
      null,
      undefined,
      convId,
      "sleep for ten minutes",
      28_000,
      callbacks(sleepStream),
    );

    expect(sleeping).toMatchObject({ ok: true, suspended: true });
    expect(getActiveJob(convId)).toBeUndefined();
    expect(isUnread(convId)).toBe(false);
    expect(listDeferredChronoSleeps(convId)).toHaveLength(1);
    expect(loadPersisted(convId)!.messages.map(message => message.role)).toEqual(["user", "assistant"]);
    expect(events).toContainEqual(expect.objectContaining({ type: "streaming_stopped", convId, reason: "suspended" }));
    expect(events).toContainEqual(expect.objectContaining({
      type: "conversation_updated",
      streamStopReason: "suspended",
      summary: expect.objectContaining({ id: convId, streaming: false }),
    }));

    let resumedInput: import("./messages").ApiMessage[] | null = null;
    const resumeStream = (async (_provider, messages) => {
      resumedInput = structuredClone(messages);
      return {
        text: "resumed after interruption",
        thinking: "",
        stopReason: "stop" as const,
        blocks: [{ type: "text" as const, text: "resumed after interruption" }],
        toolCalls: [],
        inputTokens: 20,
        outputTokens: 4,
      };
    }) as typeof streamMessage;
    const resumed = await orchestrateSendMessage(
      server(events) as never,
      null,
      undefined,
      convId,
      "wake up early",
      Date.now(),
      callbacks(resumeStream),
    );

    expect(resumed.ok).toBe(true);
    expect(listDeferredChronoSleeps(convId)).toHaveLength(0);
    expect(resumedInput!.map(message => message.role)).toEqual(["user", "assistant", "user", "user"]);
    const toolResultMessage = resumedInput![2]!;
    expect(toolResultMessage.content).toContainEqual(expect.objectContaining({
      type: "tool_result",
      tool_use_id: "long-sleep-call",
      content: expect.stringContaining(operation === "sleep" ? "Sleep interrupted after" : "wait_interrupted"),
    }));
    expect(loadPersisted(convId)!.messages.map(message => message.role)).toEqual([
      "user", "assistant", "user", "user", "assistant",
    ]);
  });

  for (const operation of ["sleep", "wait"] as const) {
    for (const automated of [false, true]) {
      test(`${automated ? "automated" : "a person's"} message-end input queued before a Chrono ${operation} suspends waits for the turn that resumes it`, async () => {
        const convId = id(`suspended-${operation}-message-end-${automated}`);
        create(convId, "openai", "gpt-5.6-sol");
        setBackgroundTaskActive(convId, "bash:build", true, { title: "build", startedAt: 1 });
        const prompts: unknown[] = [];
        const stream = (async (_provider, messages) => {
          prompts.push(withoutChatId(messages.at(-1)?.content));
          if (prompts.length > 1) {
            return {
              text: "ok", thinking: "", stopReason: "stop" as const, blocks: [{ type: "text" as const, text: "ok" }],
              toolCalls: [], inputTokens: 10, outputTokens: 2,
            };
          }
          pushQueuedMessage(convId, "after the turn", "message-end", undefined, undefined, undefined, `later-${operation}`,
            undefined, automated ? { kind: "exo_send", sourceId: "parent" } : undefined);
          return {
            text: "", thinking: "", stopReason: "tool_use" as const, blocks: [], inputTokens: 10, outputTokens: 2,
            toolCalls: [{ id: `suspend-${operation}-${automated}`, name: "chrono", input: operation === "sleep"
              ? { action: "sleep", duration: "10m" } : { action: "wait", task_id: "bash:build", max_wait: "10m" } }],
          };
        }) as typeof streamMessage;

        const sleeping = await orchestrateSendMessage(
          server() as never, null, undefined, convId, "build, then wait", Date.now(), callbacks(stream),
        );
        expect(sleeping).toMatchObject({ ok: true, suspended: true });
        expect(prompts).toEqual(["build, then wait"]);
        expect(listDeferredChronoSleeps(convId)).toHaveLength(1);
        expect(getQueuedMessages(convId).map(entry => entry.text)).toEqual(["after the turn"]);

        // A message sent now still ends the sleep; the queued one follows that turn.
        const woken = await orchestrateSendMessage(
          server() as never, null, undefined, convId, "wake up early", Date.now(), callbacks(stream),
        );
        expect(woken.ok).toBe(true);
        expect(prompts).toEqual(["build, then wait", "wake up early", "after the turn"]);
        expect(listDeferredChronoSleeps(convId)).toHaveLength(0);
        expect(getQueuedMessages(convId)).toEqual([]);
        setBackgroundTaskActive(convId, "bash:build", false);
      });
    }
  }

  test.each(["sleep", "wait"] as const)("Chrono %s suspension destroys rather than parks the provider transport", async (operation) => {
    const convId = id(`transport-${operation}`);
    create(convId, "openai", "gpt-5.6-sol");
    setBackgroundTaskActive(convId, "bash:transport-test", true, { title: "build", startedAt: 1 });
    const adapter = getProviderAdapter("openai");
    const originalStream = adapter.streamMessage;
    const originalSession = adapter.createTurnSession;
    const originalCredentials = adapter.auth.hasConfiguredCredentials;
    const session = { close: mock(() => {}), destroy: mock(() => {}) };
    // These cases run in an isolated child process. Replace the transport at
    // the adapter boundary, leaving real orchestrator session ownership intact.
    adapter.auth.hasConfiguredCredentials = () => true;
    invalidateCredentialsCache("openai");
    adapter.createTurnSession = () => session;
    adapter.streamMessage = async (_messages, _model, _callbacks, options) => {
      expect(options?.turnSession).toBe(session);
      return {
        text: "", thinking: "", stopReason: "tool_use", blocks: [], inputTokens: 10, outputTokens: 2,
        toolCalls: [{ id: "transport-call", name: "chrono", input: operation === "sleep"
          ? { action: "sleep", duration: "10m" }
          : { action: "wait", task_id: "bash:transport-test", max_wait: "10m" } }],
      };
    };
    try {
      const outcome = await orchestrateSendMessage(
        server() as never, null, undefined, convId, "suspend transport", Date.now(),
        { onHeaders() {}, onComplete() {} },
      );
      expect(outcome).toMatchObject({ ok: true, suspended: true });
      expect(session.destroy).toHaveBeenCalledTimes(1);
      expect(session.close).not.toHaveBeenCalled();
    } finally {
      adapter.streamMessage = originalStream;
      adapter.createTurnSession = originalSession;
      adapter.auth.hasConfiguredCredentials = originalCredentials;
      invalidateCredentialsCache("openai");
    }
  });

  test.each(["message", "replay"])("a late %s finalizer after native abort leaves another sleep using that provider id", async mode => {
    const owner = id("sleep-owner"), first = id("aborted"), next = id("replacement");
    for (const chat of [owner, first, next]) create(chat, "openai", "gpt-5.6-sol");
    setSubagentPolicy(first, { parentConversationId: owner, allowEdits: true, parentSystemInstructions: "", depth: 1 });
    const s = server() as never;
    await startChronoService();
    const call = "same-id-" + mode;
    const sleeping = callbacks((async () => ({
      text: "", thinking: "", stopReason: "tool_use", blocks: [],
      toolCalls: [{ id: call, name: "chrono", input: { action: "sleep", duration: "10m" } }],
      inputTokens: 10, outputTokens: 2,
    })) as typeof streamMessage);
    const sleep = (convId: string) => orchestrateSendMessage(s, null, undefined, convId, "sleep", Date.now(), sleeping);
    expect(await sleep(first)).toMatchObject({ ok: true, suspended: true });
    const [old] = listDeferredChronoSleeps(first);
    expect(interruptDeferredChronoSleep(first, Date.now())?.id).toBe(old.id);
    // An early wake reached disk before the turn that would own it.
    stopChronoService();
    await chronoSaved();
    resetConversationActivityForTest();
    await startChronoService();
    const handle = createHandler(s);
    const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
    const wake = callbacks((async () => {
      entered.resolve();
      await gate.promise;
      return { text: "", thinking: "", stopReason: "stop", blocks: [], toolCalls: [], inputTokens: 1, outputTokens: 1 };
    }) as typeof streamMessage);
    const turn = mode === "message"
      ? orchestrateSendMessage(s, null, undefined, first, "wake", Date.now(), wake)
      : orchestrateReplayConversation(s, {} as never, undefined, first, Date.now(), wake);
    try {
      await Promise.race([entered.promise, turn]);
      expect(getActiveJob(first)).toBeDefined();
      const result = await getExocortexToolRuntime(s)!.execute({ abort: first }, owner);
      expect(result.isError, result.output).not.toBe(true);
      expect(listDeferredChronoSleeps(first)).toEqual([]);
      expect(await sleep(next)).toMatchObject({ ok: true, suspended: true });
      const [fresh] = listDeferredChronoSleeps(next);
      expect(fresh.id).toBe(old.id);
      gate.resolve();
      await turn;
      expect(listDeferredChronoSleeps(next)).toEqual([fresh]);
      stopChronoService();
      await chronoSaved();
      await startChronoService();
      expect(listDeferredChronoSleeps(next)).toEqual([fresh]);
    } finally {
      gate.resolve();
      await turn;
      await handle.stop();
    }
  });

  test("a detached peer wake owns the interrupted sleep through completion without a false failure", async () => {
    const parentId = id("sleep-peer-parent");
    const convId = id("sleep-peer-target");
    create(parentId, "openai", "gpt-5.6-sol");
    create(convId, "openai", "gpt-5.6-sol");
    // processPendingAndDue is a no-op unless the service runs; without this
    // the "no replay" assertions below could never fail.
    await startChronoService();
    const daemonServer = server();
    const sleepStream = (async () => ({
      text: "",
      thinking: "",
      stopReason: "tool_use" as const,
      blocks: [],
      toolCalls: [{ id: "peer-wake-sleep-call", name: "chrono", input: { action: "sleep", duration: "15m" } }],
      inputTokens: 10,
      outputTokens: 2,
    })) as typeof streamMessage;
    expect(await orchestrateSendMessage(
      daemonServer as never,
      null,
      undefined,
      convId,
      "sleep for fifteen minutes",
      Date.now(),
      callbacks(sleepStream),
    )).toMatchObject({ ok: true, suspended: true });

    let releasePeer!: () => void;
    const peerMayFinish = new Promise<void>((resolve) => { releasePeer = resolve; });
    let peerStarted!: () => void;
    const peerDidStart = new Promise<void>((resolve) => { peerStarted = resolve; });
    const peerStream = (async (_provider, _messages, _model, streamCallbacks) => {
      peerStarted();
      await peerMayFinish;
      streamCallbacks.onText("peer work accepted");
      return {
        text: "peer work accepted",
        thinking: "",
        stopReason: "stop" as const,
        blocks: [{ type: "text" as const, text: "peer work accepted" }],
        toolCalls: [],
        inputTokens: 20,
        outputTokens: 4,
      };
    }) as typeof streamMessage;
    const ext = callbacks(peerStream);
    const beginParentNotification = mock(() => {});
    const completeParentNotification = mock((
      _convId: string,
      _outcome: import("./orchestrator").AssistantTurnOutcome,
    ) => {});
    let peerTurn: Promise<import("./orchestrator").AssistantTurnOutcome> | undefined;
    let chronoReplayCalls = 0;
    configureChronoService(null, async (sleep) => {
      chronoReplayCalls += 1;
      const outcome = await orchestrateReplayConversation(
        daemonServer as never,
        null,
        undefined,
        sleep.conversationId,
        Date.now(),
        ext,
      );
      if (!outcome.suspended) completeParentNotification(sleep.conversationId, outcome);
    });

    // Existing-target work now enters through direct daemon IPC.
    beginParentNotification();
    peerTurn = orchestrateSendMessage(daemonServer as never, null, undefined, convId,
      "implement the narrow receipt fix", Date.now(), ext, undefined,
      { automation: { kind: "exo_send", sourceId: parentId } });
    void peerTurn.then(outcome => {
      if (!outcome.suspended) completeParentNotification(convId, outcome);
    });
    await peerDidStart;

    // Drive the durable 30-second recovery deadline without sleeping in the
    // test. The active peer turn owns this early wake, so Chrono must not start
    // a replay or settle its detached notification.
    await chronoInternalsForTest.processPendingAndDue(Date.now() + 31_000);
    await Bun.sleep(0);
    expect(chronoReplayCalls).toBe(0);
    expect(completeParentNotification).not.toHaveBeenCalled();
    expect(listDeferredChronoSleeps(convId)).toHaveLength(1);

    releasePeer();
    expect(await peerTurn!).toMatchObject({ ok: true });
    await Bun.sleep(0);
    expect(completeParentNotification).toHaveBeenCalledTimes(1);
    expect(completeParentNotification).toHaveBeenCalledWith(
      convId,
      expect.objectContaining({ ok: true }),
    );
    expect((completeParentNotification.mock.calls[0]?.[1] as { error?: string }).error).toBeUndefined();
    expect(listDeferredChronoSleeps(convId)).toHaveLength(0);
    expect(loadPersisted(convId)!.messages.filter(message => message.role === "user").map(message => (
      typeof message.content === "string" ? withoutChatId(message.content) : "tool_result"
    ))).toEqual([
      "sleep for fifteen minutes",
      "tool_result",
      "implement the narrow receipt fix",
    ]);
  });

  test("does not append an interrupted suffix while a targeted unwind owns the replacement", async () => {
    const convId = id("unwind-race");
    create(convId, "openai", "gpt-5.6-sol");
    const events: Array<Record<string, unknown>> = [];
    const fakeStream = (async (_provider, _messages, _model, streamCallbacks) => {
      const active = getActiveJob(convId)!;
      expect(requestHistoryUnwind(convId, "unwind-owner", active)).toBe(true);
      streamCallbacks.onText("must not become canonical");
      active.abort("history-unwind");
      throw new Error("interrupted for unwind");
    }) as typeof streamMessage;

    const outcome = await orchestrateSendMessage(
      server(events) as never,
      null,
      undefined,
      convId,
      "turn to replace",
      30_000,
      callbacks(fakeStream),
    );

    expect(outcome.aborted).toBe(true);
    expect(loadPersisted(convId)!.messages.map(message => withoutChatId(message.content))).toEqual(["turn to replace"]);
    expect(events).toContainEqual(expect.objectContaining({ type: "streaming_stopped", reason: "unwind" }));
    expect(events).not.toContainEqual(expect.objectContaining({ type: "system_message" }));
  });
});

describe("subagent completion is owned by the turn, not its starter", () => {
  function notificationServer() {
    const completed: Array<{ childConvId: string; outcome: SubagentNotificationOutcome }> = [];
    const fake = server();
    registerSubagentNotificationRuntime(fake, {
      begin: beginPendingSubagentNotification,
      complete: (childConvId, outcome) => {
        completed.push({ childConvId, outcome });
        settlePendingSubagentNotifications(childConvId, outcome);
      },
      deliverReady: () => {},
    });
    return { fake, completed };
  }

  // After a restart the child's turn can be started by the queue pump (or any
  // other producer that has no notification callback), e.g. a queued parent
  // message admitted into an adopted Claude Code process. Its end must still
  // complete the parent notification and clear the parent's task.
  test("a turn on a child started by a producer without a callback completes its parent notification", async () => {
    const parentId = id("notify-parent");
    const childId = id("notify-child");
    create(parentId, "openai", "gpt-5.6-sol");
    create(childId, "openai", "gpt-5.6-sol");
    const pending = beginPendingSubagentNotification({ convId: parentId }, childId, "child task", 20_000, 0);
    const { fake, completed } = notificationServer();
    markSubagentNotificationsAsked(childId, parentId, 20_001);
    const fakeStream = (async () => ({
      text: "child result",
      thinking: "",
      stopReason: "stop" as const,
      blocks: [{ type: "text" as const, text: "child result" }],
      toolCalls: [],
      inputTokens: 10,
      outputTokens: 3,
    })) as typeof streamMessage;

    try {
      const outcome = await orchestrateSendMessage(
        fake as never, null, undefined, childId, "FYI from the parent", Date.now(), callbacks(fakeStream),
      );

      expect(outcome.ok).toBe(true);
      expect(completed).toEqual([{ childConvId: childId, outcome: expect.objectContaining({ ok: true }) }]);
      expect(loadPersisted(childId)!.messages.at(-1)?.metadata).toMatchObject({ subagentTaskResult: pending.id, subagentTaskQuestion: 1 });
      expect(listPendingSubagentNotifications({ childConvId: childId })).toEqual([
        expect.objectContaining({ id: pending.id, state: "ready", text: expect.stringContaining("child result") }),
      ]);
    } finally {
      removePendingSubagentNotificationsForConversation(childId);
    }
  });

  test.each(["load refused", "write uncertain", "stored", "moved", "replaced"])(
    "a sleeping child's question waits only for prompt acceptance (%s)", async mode => {
      const { createExocortexToolRuntime } = await import("./exocortex-tool-runtime");
      const { cancelRunningSubagentNotifications, markSubagentNotificationsReported, retargetSubagentNotifications,
        pendingSubagentNotificationsStored } = await import("./subagent-notifications");
      const { setSubagentActive } = await import("./conversation-activity");
      const { deferChronoSleep, chronoSaved } = await import("./chrono-service");
      const store = await import("./conversations");
      const parent = id("sleep-manager"), child = id("sleep-worker"), manager = id("new-manager");
      for (const chat of [parent, child, manager]) create(chat, "openai", "gpt-5.6-sol");
      const policy = { parentConversationId: parent, allowEdits: true, parentSystemInstructions: "", depth: 1 };
      setSubagentPolicy(child, policy);
      const old = beginPendingSubagentNotification({ convId: parent }, child, "original", 1, 1);
      markSubagentNotificationsReported(child, parent);
      appendMessages(child, [
        createStoredUserMessage("original", "gpt-5.6-sol", 1),
        { role: "assistant", content: [{ type: "tool_use", id: "sleep", name: "chrono", input: { action: "sleep", duration: "10m" } }], metadata: null },
      ]);
      deferChronoSleep({ conversationId: child, toolCallId: "sleep", startedAt: Date.now(), durationMs: 600_000 });
      await Promise.all([chronoSaved(), pendingSubagentNotificationsStored(), saved(child)]);
      const entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
      const generating = Promise.withResolvers<void>(), answer = Promise.withResolvers<void>();
      const loading = mode === "load refused" || mode === "replaced";
      const read = store.getAsync, save = store.saved;
      const stalled = spyOn(store, "getAsync").mockImplementation(async (convId, ...args) => {
        if (convId === child && loading) {
          entered.resolve();
          await gate.promise;
          if (mode === "load refused") throw new Error("Conversation loader queue is full");
        }
        return read(convId, ...args);
      });
      const writing = spyOn(store, "saved").mockImplementation(async convId => {
        await save(convId);
        if (convId === child && !loading && get(child)?.messages.at(-1)?.content === "Another question.") {
          entered.resolve();
          await gate.promise;
          if (mode === "write uncertain") throw new Error("Lost write receipt");
        }
      });
      const stream = mock(async () => {
        generating.resolve();
        await answer.promise;
        return { text: "", thinking: "", stopReason: "stop" as const, blocks: [], toolCalls: [], inputTokens: 1, outputTokens: 1 };
      });
      const s = server() as never;
      let turn: ReturnType<typeof orchestrateSendMessage> | undefined, attempts = 0;
      const exo = createExocortexToolRuntime({
        server: s, hasCredentials: () => true,
        completeParentNotification: (convId, outcome) => { settlePendingSubagentNotifications(convId, outcome); },
        runTurn: (convId, text, subagentMaxDepth, startedAt, automation, resumedQuestion, onUserMessageCommitted) => {
          attempts++;
          return turn = orchestrateSendMessage(s, null, undefined, convId, text, startedAt, callbacks(stream as typeof streamMessage),
            undefined, { subagentMaxDepth, automation, resumedQuestion, onUserMessageCommitted });
        },
      });
      const running = () => listPendingSubagentNotifications({ childConvId: child, state: "running" });
      try {
        let returned = false;
        const reply = exo.execute({ message: { conversation: child, text: "Another question." } }, parent).finally(() => { returned = true; });
        await Promise.race([entered.promise, reply]);
        await pendingSubagentNotificationsStored();
        expect(returned).toBe(false);
        expect(running()).toMatchObject([{ id: old.id, reported: true }]);
        if (mode === "moved") {
          setSubagentPolicy(child, { ...policy, parentConversationId: manager, reparented: true });
          retargetSubagentNotifications(child, parent, manager, 1);
        }
        if (mode === "replaced") {
          clearStreamHandoff(child);
          cancelRunningSubagentNotifications(child);
          beginPendingSubagentNotification({ convId: parent }, child, "replacement", 2, 1);
        }
        gate.resolve();
        if (mode === "stored" || mode === "moved") {
          await Promise.race([generating.promise, reply]);
          for (let i = 0; i < 100 && !returned; i++) await Bun.sleep(2);
          expect(returned).toBe(true);
        }
        const result = await reply;
        expect(attempts).toBe(1);
        if (mode === "stored" || mode === "moved") {
          expect(JSON.parse(result.output)).toMatchObject({ status: "delivered" });
          await Promise.race([generating.promise, turn!]);
          expect(stream).toHaveBeenCalledTimes(1);
          expect(running()).toMatchObject([{
            id: old.id, parentConvId: mode === "moved" ? manager : parent, questionNumber: 1, reported: false,
          }]);
          expect(loadPersisted(child)!.messages.at(-1)?.metadata?.subagentPromptQuestion).toEqual({ id: old.id, number: 1 });
        } else {
          expect(result.isError).toBe(true);
          expect(stream).not.toHaveBeenCalled();
          expect(running()).toMatchObject(mode === "replaced" ? [{ task: "replacement" }] : [{ id: old.id, reported: true }]);
          expect(running()[0]?.questionNumber).toBeUndefined();
          if (mode === "write uncertain") expect(result.output).toContain("Delivery is uncertain");
          if (mode === "load refused") {
            expect(result.output).toContain("Conversation loader queue is full");
            expect(listDeferredChronoSleeps(child)).toMatchObject([{ state: "sleeping" }]);
            expect(loadPersisted(child)!.messages).toHaveLength(2);
          }
        }
      } finally {
        gate.resolve();
        answer.resolve();
        await turn?.catch(() => {});
        writing.mockRestore();
        stalled.mockRestore();
        for (const id of [parent, manager]) setSubagentActive(id, child, false);
        removePendingSubagentNotificationsForConversation(child);
      }
    },
  );

  test.each([false, true])("a direct question waking a paid child counts once and survives a stale notice file (reported=%s)", async reported => {
    const { createExocortexToolRuntime } = await import("./exocortex-tool-runtime");
    const { markSubagentNotificationsReported, recoverSubagentQuestion, taskProgressFromHistory } = await import("./subagent-notifications");
    const { setSubagentActive } = await import("./conversation-activity");
    const parent = id("sleep-parent"), child = id("sleep-child");
    for (const convId of [parent, child]) create(convId, "openai", "gpt-5.6-sol");
    setSubagentPolicy(child, { parentConversationId: parent, allowEdits: true, parentSystemInstructions: "", depth: 1 });
    const started = Date.now() - 100;
    const pending = beginPendingSubagentNotification({ convId: parent }, child, "original", started, 1);
    const fake = server();
    registerSubagentNotificationRuntime(fake, {
      begin: beginPendingSubagentNotification,
      complete: (convId, outcome) => { settlePendingSubagentNotifications(convId, outcome); },
      deliverReady: () => {},
      relayFollowUp: (convId, automation, text, startedAt) => {
        if (automation.sourceId === parent) markSubagentNotificationsAsked(convId, parent, startedAt);
      },
    });
    try {
      const sleepStream = (async () => {
        markSubagentNotificationsReported(child, parent);
        return {
          text: "", thinking: "", stopReason: "tool_use", blocks: [],
          toolCalls: [{ id: "sleep-paid", name: "chrono", input: { action: "sleep", duration: "10m" } }],
          inputTokens: 10, outputTokens: 2,
        };
      }) as typeof streamMessage;
      expect(await orchestrateSendMessage(fake as never, null, undefined, child, "original", started, callbacks(sleepStream), undefined,
        { automation: { kind: "exo_send", sourceId: parent } }))
        .toMatchObject({ ok: true, suspended: true });
      const [paid] = listPendingSubagentNotifications({ childConvId: child });
      expect(paid).toMatchObject({ id: pending.id, reported: true });
      let recovered: ReturnType<typeof taskProgressFromHistory> | undefined, live: number | undefined;
      const resumeStream = (async () => {
        recovered = taskProgressFromHistory(paid);
        live = listPendingSubagentNotifications({ childConvId: child })[0]?.questionNumber;
        if (reported) {
          markSubagentNotificationsReported(child, parent);
          // Startup can observe the same prompt after its answer was sent.
          recoverSubagentQuestion(pending.id, 1);
        }
        return {
          text: "done", thinking: "", stopReason: "stop", blocks: [{ type: "text", text: "done" }],
          toolCalls: [], inputTokens: 1, outputTokens: 1,
        };
      }) as typeof streamMessage;
      let turn: ReturnType<typeof orchestrateSendMessage> | undefined;
      const runtime = createExocortexToolRuntime({
        server: fake as never, hasCredentials: () => true,
        runTurn: (convId, text, subagentMaxDepth, startedAt, automation, resumedQuestion, onUserMessageCommitted) =>
          turn = orchestrateSendMessage(fake as never, null, undefined, convId, text, startedAt, callbacks(resumeStream),
            undefined, { subagentMaxDepth, automation, resumedQuestion, onUserMessageCommitted }),
      });
      const result = await runtime.execute({ message: { conversation: child, text: "status?" } }, parent);
      expect(JSON.parse(result.output)).toMatchObject({ status: "delivered" });
      expect((await turn)?.ok).toBe(true);
      expect({ recovered, live }).toMatchObject({ recovered: { started: true, questionNumber: 1 }, live: 1 });
      expect(listPendingSubagentNotifications({ childConvId: child }).map(record => record.state)).toEqual(reported ? [] : ["ready"]);
      expect(loadPersisted(child)!.messages.at(-1)?.metadata).toMatchObject({
        subagentTaskResult: pending.id, subagentTaskQuestion: 1,
      });
    } finally {
      setSubagentActive(parent, child, false);
      removePendingSubagentNotificationsForConversation(child);
    }
  });

  test("of queued follow-ups on a paid task, only parent questions carry proof into replay", async () => {
    const { markSubagentNotificationsReported } = await import("./subagent-notifications");
    const parent = id("question-parent"), child = id("paid-child");
    for (const convId of [parent, child]) create(convId, "openai", "gpt-5.6-sol");
    setSubagentPolicy(child, { parentConversationId: parent, allowEdits: true, parentSystemInstructions: "", depth: 1 });
    const pending = beginPendingSubagentNotification({ convId: parent }, child, "earlier", 1, 1);
    markSubagentNotificationsReported(child, parent);
    const fake = server();
    registerSubagentNotificationRuntime(fake, {
      begin: beginPendingSubagentNotification,
      complete: (convId, outcome) => { settlePendingSubagentNotifications(convId, outcome); },
      deliverReady: () => {},
      relayFollowUp: (convId, automation, text, startedAt) => {
        if (automation.sourceId === parent && !text.startsWith("[exo] ")) markSubagentNotificationsAsked(convId, parent, startedAt);
      },
    });
    const queue = (text: string, sourceId = parent) => pushQueuedMessage(child, text, "next-turn",
      undefined, null, undefined, undefined, undefined, { kind: "exo_send", sourceId });
    let calls = 0;
    const stream = (async () => {
      if (++calls > 1) return {
        text: "All done", thinking: "", stopReason: "stop" as const,
        blocks: [{ type: "text" as const, text: "All done" }], toolCalls: [], inputTokens: 1, outputTokens: 1,
      };
      markSubagentNotificationsReported(child, parent);
      await queue("[exo] Moved");
      await queue("Sibling", "sibling");
      await pushQueuedMessage(child, "Owner input", "next-turn");
      await queue("Next question");
      steerActiveTurn(child);
      return {
        text: "", thinking: "", stopReason: "tool_use" as const, blocks: [],
        toolCalls: [{ id: "question-read", name: "read", input: { file_path: "/etc/hosts" } }],
      };
    }) as typeof streamMessage;
    try {
      const first = await queue("First question");
      const outcome = await orchestrateSendMessage(fake as never, null, undefined, child, first.text, 2,
        callbacks(stream), undefined, { queueEntryId: first.id, automation: first.automation });
      expect(outcome.ok, outcome.error).toBe(true);
      const prompts = loadPersisted(child)!.messages.filter(message => message.metadata?.queueEntryId);
      expect(prompts.map(prompt => prompt.metadata?.subagentPromptQuestion)).toEqual([
        { id: pending.id, number: 1 }, undefined, undefined, undefined, { id: pending.id, number: 2 },
      ]);
    } finally {
      removePendingSubagentNotificationsForConversation(child);
    }
  });

  // A grandchild finishing while its parent (a subagent) streams its final
  // answer is queued, and runs as a successor turn after that answer already
  // reported. Every turn admitted with automated input offers itself for relay,
  // so the parent's follow-up reply still reaches the top-level conversation.
  test("a queued successor admitted with a subagent's result is offered for relay", async () => {
    const childId = id("relay-child");
    create(childId, "openai", "gpt-5.6-sol");
    const fake = server();
    const relayed: Array<{ convId: string; kind: string; text: string }> = [];
    registerSubagentNotificationRuntime(fake, {
      begin: beginPendingSubagentNotification,
      complete: (childConvId, outcome) => { settlePendingSubagentNotifications(childConvId, outcome); },
      deliverReady: () => {},
      relayFollowUp: (convId, automation, text) => { relayed.push({ convId, kind: automation.kind, text }); },
    });
    let calls = 0;
    const fakeStream = (async () => {
      calls += 1;
      if (calls === 1) {
        // The grandchild's result arrives during the final answer: no tool boundary is left to take it.
        pushQueuedMessage(childId, "[notification] Subagent completed: exo:grandchild", "next-turn", undefined, null,
          "grandchild-notification", undefined, undefined, { kind: "subagent_completion", sourceId: "grandchild" });
      }
      return {
        text: `answer ${calls}`, thinking: "", stopReason: "stop" as const,
        blocks: [{ type: "text" as const, text: `answer ${calls}` }], toolCalls: [], inputTokens: 1, outputTokens: 1,
      };
    }) as typeof streamMessage;

    const outcome = await orchestrateSendMessage(fake as never, null, undefined, childId, "child task", Date.now(), callbacks(fakeStream));

    expect(outcome.ok).toBe(true);
    expect(calls).toBe(2);
    expect(relayed).toEqual([{ convId: childId, kind: "subagent_completion", text: "[notification] Subagent completed: exo:grandchild" }]);
  });

  // Oct 25 Wren gap: a sibling's message woke a child that had already
  // reported, and the parent's own messages then joined that turn at tool
  // boundaries. Input joining a turn is offered for relay like input starting
  // one, after it is durably in the transcript (restart recovery reads it).
  test("automated input joining a running turn at a tool boundary is offered for relay", async () => {
    const childId = id("relay-joined-child");
    create(childId, "openai", "gpt-5.6-sol");
    const fake = server();
    const relayed: Array<{ kind: string; sourceId?: string; text: string; persisted: boolean }> = [];
    const ownerTurns: string[] = [];
    registerSubagentNotificationRuntime(fake, {
      begin: beginPendingSubagentNotification,
      complete: (childConvId, outcome) => { settlePendingSubagentNotifications(childConvId, outcome); },
      deliverReady: () => {},
      relayFollowUp: (convId, automation, text, startedAt) => {
        const persisted = get(convId)!.messages.some(message => message.role === "user" && message.metadata?.startedAt === startedAt);
        relayed.push({ kind: automation.kind, sourceId: automation.sourceId, text, persisted });
      },
      trackOwnerTurn: (convId) => { ownerTurns.push(convId); },
    });
    let calls = 0;
    const fakeStream = (async () => {
      calls += 1;
      if (calls > 1) {
        return {
          text: "did all three", thinking: "", stopReason: "stop" as const,
          blocks: [{ type: "text" as const, text: "did all three" }], toolCalls: [], inputTokens: 1, outputTokens: 1,
        };
      }
      pushQueuedMessage(childId, "Mac steps are done", "next-turn", undefined, null, undefined, undefined, undefined,
        { kind: "exo_send", sourceId: "the-parent" });
      pushQueuedMessage(childId, "typed by the owner", "next-turn");
      steerActiveTurn(childId);
      return {
        text: "", thinking: "", stopReason: "tool_use" as const, blocks: [],
        toolCalls: [{ id: "relay-joined-read", name: "read", input: { file_path: "/etc/hosts" } }],
      };
    }) as typeof streamMessage;

    const outcome = await orchestrateSendMessage(fake as never, null, undefined, childId, "from a sibling", Date.now(),
      callbacks(fakeStream), undefined, { automation: { kind: "exo_send", sourceId: "a-sibling" } });

    expect(outcome.error).toBeUndefined();
    expect(outcome.ok).toBe(true);
    expect(relayed).toEqual([
      { kind: "exo_send", sourceId: "a-sibling", text: "from a sibling", persisted: true },
      { kind: "exo_send", sourceId: "the-parent", text: "Mac steps are done", persisted: true },
    ]);
    // The owner's prompt joining it shows the child as working, unreported.
    expect(ownerTurns).toEqual([childId]);
  });

  // An owner-typed turn in a subagent is theirs: nothing reports it, but its
  // parent's Tasks show the child working while it runs.
  test("an owner-typed turn is offered for tracking, not relay", async () => {
    const childId = id("owner-turn-child");
    create(childId, "openai", "gpt-5.6-sol");
    const fake = server();
    const relayed: string[] = [];
    const ownerTurns: Array<{ convId: string; startedAt: number }> = [];
    registerSubagentNotificationRuntime(fake, {
      begin: beginPendingSubagentNotification,
      complete: (childConvId, outcome) => { settlePendingSubagentNotifications(childConvId, outcome); },
      deliverReady: () => {},
      relayFollowUp: (convId) => { relayed.push(convId); },
      trackOwnerTurn: (convId, startedAt) => { ownerTurns.push({ convId, startedAt }); },
    });
    const fakeStream = (async () => ({
      text: "reply", thinking: "", stopReason: "stop" as const,
      blocks: [{ type: "text" as const, text: "reply" }], toolCalls: [], inputTokens: 1, outputTokens: 1,
    })) as typeof streamMessage;
    const startedAt = Date.now();
    const outcome = await orchestrateSendMessage(fake as never, null, undefined, childId, "owner asks", startedAt, callbacks(fakeStream));
    expect(outcome.ok).toBe(true);
    expect(relayed).toEqual([]);
    expect(ownerTurns).toEqual([{ convId: childId, startedAt }]);
  });

  // A foreground `exo send` waits for the reply itself: the parent must not
  // also be sent it, though the prompt is still stored as automated.
  test("a turn whose sender awaits the reply is not offered for relay", async () => {
    const childId = id("awaited-child");
    create(childId, "openai", "gpt-5.6-sol");
    const fake = server();
    const relayed: string[] = [];
    registerSubagentNotificationRuntime(fake, {
      begin: beginPendingSubagentNotification,
      complete: (childConvId, outcome) => { settlePendingSubagentNotifications(childConvId, outcome); },
      deliverReady: () => {},
      relayFollowUp: (convId) => { relayed.push(convId); },
    });
    const fakeStream = (async () => ({
      text: "reply", thinking: "", stopReason: "stop" as const,
      blocks: [{ type: "text" as const, text: "reply" }], toolCalls: [], inputTokens: 1, outputTokens: 1,
    })) as typeof streamMessage;
    const automation = { kind: "exo_send" as const, sourceId: "the-parent" };

    const awaited = await orchestrateSendMessage(fake as never, null, undefined, childId, "foreground ask", Date.now(),
      callbacks(fakeStream), undefined, { automation, replyAwaited: true });
    expect(awaited.ok).toBe(true);
    expect(relayed).toEqual([]);
    expect(get(childId)!.messages.find(message => message.role === "user")?.metadata?.automation).toEqual(automation);

    await orchestrateSendMessage(fake as never, null, undefined, childId, "queued ask", Date.now(),
      callbacks(fakeStream), undefined, { automation });
    expect(relayed).toEqual([childId]);
  });

  test("a daemon-restart abort leaves the notification running for the next daemon", async () => {
    const parentId = id("restart-parent");
    const childId = id("restart-child");
    create(parentId, "openai", "gpt-5.6-sol");
    create(childId, "openai", "gpt-5.6-sol");
    const pending = beginPendingSubagentNotification({ convId: parentId }, childId, "child task", 30_000, 0);
    const { fake, completed } = notificationServer();
    const fakeStream = (async () => {
      getActiveJob(childId)!.abort("daemon-restart");
      throw new Error("transport closed for restart");
    }) as typeof streamMessage;

    try {
      const outcome = await orchestrateSendMessage(
        fake as never, null, undefined, childId, "child task", 30_000, callbacks(fakeStream),
      );

      expect(outcome).toMatchObject({ aborted: true, daemonRestart: true });
      expect(completed).toEqual([]);
      expect(listPendingSubagentNotifications({ childConvId: childId })).toEqual([
        expect.objectContaining({ id: pending.id, state: "running" }),
      ]);
    } finally {
      removePendingSubagentNotificationsForConversation(childId);
    }
  });

  // Oct 27 Record GIF agent: a replayed turn reported, then drained the
  // parent's queued messages into a successor turn, which a daemon restart
  // interrupted. The replay's starter resolved only then, with the first turn's
  // outcome, and completed the successor's record with that old reply: the
  // parent got a false "completed" and no notice when the replay really ended.
  test("a starter resolving after a restart-interrupted queued successor leaves its record running", async () => {
    const parentId = id("successor-restart-parent");
    const childId = id("successor-restart-child");
    create(parentId, "openai", "gpt-5.6-sol");
    create(childId, "openai", "gpt-5.6-sol");
    const task = beginPendingSubagentNotification({ convId: parentId }, childId, "child task", 40_000, 0);
    const { fake, completed } = notificationServer();
    getSubagentNotificationRuntime(fake)!.relayFollowUp = (convId, _automation, text, startedAt) => {
      if (listPendingSubagentNotifications({ childConvId: convId, state: "running" }).length > 0) return;
      beginPendingSubagentNotification({ convId: parentId }, convId, text, startedAt, 0, true, "your message");
    };
    let calls = 0;
    const fakeStream = (async () => {
      calls += 1;
      if (calls === 1) {
        pushQueuedMessage(childId, "parent follow-up", "message-end", undefined, null, undefined, undefined, undefined,
          { kind: "exo_send", sourceId: parentId });
        return {
          text: "reply A", thinking: "", stopReason: "stop" as const,
          blocks: [{ type: "text" as const, text: "reply A" }], toolCalls: [], inputTokens: 1, outputTokens: 1,
        };
      }
      getActiveJob(childId)!.abort("daemon-restart");
      throw new Error("transport closed for restart");
    }) as typeof streamMessage;

    try {
      const outcome = await orchestrateSendMessage(
        fake as never, null, undefined, childId, "child task", 40_000, callbacks(fakeStream),
      );
      expect(calls).toBe(2);
      expect(outcome).toMatchObject({ ok: true, notificationsSettled: true });
      // The starter (restart recovery, a detached send) completes with what it got.
      getSubagentNotificationRuntime(fake)!.complete(childId, outcome);

      const records = listPendingSubagentNotifications({ childConvId: childId });
      expect(records).toHaveLength(2);
      expect(records.find(record => record.id === task.id)).toMatchObject({ state: "ready", text: expect.stringContaining("reply A") });
      const successor = records.find(record => record.id !== task.id)!;
      expect(successor).toMatchObject({ state: "running", task: "parent follow-up", trigger: "your message" });
      expect(successor.text).toBeUndefined();
    } finally {
      removePendingSubagentNotificationsForConversation(childId);
    }
    expect(completed.map(entry => entry.outcome.ok)).toEqual([true, true]);
  });
});

describe("a queue write failure never leaves the conversation streaming", () => {
  test.each(["prompt", "cleanup"])("a refused successor %s write settles the handoff and the predecessor's outcome", async failure => {
    const convId = id("successor-write-failure"), key = crypto.randomUUID();
    create(convId, "openai", "gpt-5.6-sol");
    const store = await import("./conversations");
    const append = store.appendMessages;
    const write = spyOn(store, "appendMessages").mockImplementation((id, messages, options) => {
      if (failure === "prompt" && messages.some(message => message.metadata?.queueEntryId === key)) throw new Error("disk full");
      return append(id, messages, options);
    });
    let calls = 0;
    const fakeStream = (async () => {
      calls += 1;
      if (calls === 1) {
        await pushQueuedMessage(convId, "queued during the turn", "message-end", undefined, undefined, undefined, key);
        if (failure === "cleanup") setMessageQueuePersistenceFailureForTest(new Error("disk full"));
      }
      return { text: "done", thinking: "", stopReason: "stop" as const, blocks: [{ type: "text" as const, text: "done" }], toolCalls: [], inputTokens: 1, outputTokens: 1 };
    }) as typeof streamMessage;
    try {
      const outcome = await orchestrateSendMessage(server() as never, null, undefined, convId, "first", Date.now(), callbacks(fakeStream));
      expect(outcome.ok).toBe(true);
      expect(isStreaming(convId)).toBe(false);
      expect(calls).toBe(failure === "cleanup" ? 2 : 1);
      expect(getQueuedMessages(convId).map(entry => entry.id)).toEqual(failure === "cleanup" ? [] : [key]);
    } finally {
      write.mockRestore();
      setMessageQueuePersistenceFailureForTest(null);
    }
  });
});

describe("queued turn admission reads the queue entry as it is at commit time", () => {
  const reply = { text: "ok", thinking: "", stopReason: "stop" as const, blocks: [{ type: "text" as const, text: "ok" }], toolCalls: [], inputTokens: 1, outputTokens: 1 };

  test.each(["stop", "restart"] as const)("a queued prompt still preparing at shutdown waits for the next daemon (%s)", async mode => {
    const convId = id("shutdown-admission");
    create(convId, "openai", "gpt-5.6-sol");
    const { id: queueEntryId } = await pushQueuedMessage(convId, "waiting", "next-turn");
    const prepare = loader.prepareArchiveHashes;
    let calls = 0;
    const hashing = spyOn(loader, "prepareArchiveHashes").mockImplementation(async (...args) => {
      await prepare(...args);
      if (++calls === 2) beginDaemonShutdown(mode);
    });
    const stream = mock(async () => reply);
    const send = () => orchestrateSendMessage(server() as never, null, undefined, convId, "waiting", Date.now(),
      callbacks(stream as typeof streamMessage), undefined, { queueEntryId });
    try {
      expect((await send()).shutdownRefused).toBe(true);
      expect(stream).not.toHaveBeenCalled();
      expect(getQueuedMessages(convId).map(entry => entry.id)).toEqual([queueEntryId]);
      expect(get(convId)!.messages.some(message => message.role === "user")).toBe(false);
      resetDaemonShutdownModeForTest();
      expect((await send()).ok).toBe(true);
      expect(stream).toHaveBeenCalledTimes(1);
      expect(getQueuedMessages(convId)).toEqual([]);
    } finally {
      hashing.mockRestore();
      resetDaemonShutdownModeForTest();
    }
  });

  test("an edit made during admission is the message that is sent", async () => {
    const convId = id("admission-edit");
    create(convId, "openai", "gpt-5.6-sol");
    pushQueuedMessage(convId, "original", "next-turn", undefined, undefined, undefined, "admission-edit-entry");
    const sent: string[] = [];
    const fakeStream = (async (_provider, messages) => {
      const last = messages.at(-1) as { content: unknown };
      sent.push(typeof last.content === "string" ? last.content : JSON.stringify(last.content));
      return reply;
    }) as typeof streamMessage;
    const turn = orchestrateSendMessage(server() as never, null, undefined, convId, "original", Date.now(), callbacks(fakeStream), undefined, { queueEntryId: "admission-edit-entry" });
    // Admission yields before committing the user message.
    updateQueuedMessage("admission-edit-entry", "edited", "next-turn");
    expect((await turn).ok).toBe(true);
    expect(sent.join("\n")).toContain("edited");
    expect(loadPersisted(convId)!.messages.filter(message => message.role === "user").map(message => withoutChatId(message.content))).toEqual(["edited"]);
  });

  for (const [name, start] of [
    ["/compact", orchestrateCompactConversation],
    ["/replay", orchestrateReplayConversation],
  ] as const) {
    test.each(["stored", "refused", "stopped", "stopped refusal", "stopped disk", "replacement", "restart"])(
      `a queued ${name} must store its removal before provider work (%s)`, async mode => {
        const queue = await import("./message-queue");
        const persistence = await import("./persistence");
        const store = await import("./conversations");
        const convId = id("command-receipt"), peer = id("command-peer");
        for (const chat of [convId, peer]) create(chat, "openai", "gpt-5.6-sol");
        appendMessages(convId, [createStoredUserMessage("earlier", "gpt-5.6-sol", 1_000)]);
        await saved(convId);
        const { id: queueEntryId } = await pushGlobalIdleQueuedMessage(convId, name, undefined, { command: { name } });
        const events: Array<Record<string, unknown>> = [];
        const writing = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
        const refused = mode === "refused" || mode === "stopped refusal" || mode === "stopped disk";
        const stopped = mode.startsWith("stopped") || mode === "replacement";
        const retry = mode === "refused" || mode === "restart";
        let calls = 0;
        const send = () => start(server(events) as never, null, undefined, convId, Date.now(),
          callbacks((async () => { calls++; return reply; }) as typeof streamMessage), { queueEntryId });
        const save = persistence.saveQueuedMessages;
        const writer = spyOn(persistence, "saveQueuedMessages").mockImplementationOnce(async entries => {
          if (!refused) await save(entries);
          writing.resolve();
          await release.promise;
          if (refused) throw new Error("command removal refused");
        });
        try {
          const turn = send();
          expect(await Promise.race([writing.promise.then(() => true), turn.then(() => false)])).toBe(true);
          // A later snapshot commits as usual while the command's receipt is pending.
          const other = await pushQueuedMessage(peer, "independent", "message-end");
          expect(calls).toBe(0);
          expect(getActiveJob(convId)).toBeUndefined();
          expect(queue.queuedMessageEdit(queueEntryId)).toBeDefined();
          if (stopped) clearStreamHandoff(convId);
          if (mode === "replacement") store.tryBeginStreamHandoff(convId, Date.now(), "newer");
          if (mode === "restart") beginDaemonShutdown("restart");
          if (mode === "stopped disk") setMessageQueuePersistenceFailureForTest(new Error("disk still unavailable"));
          release.resolve();
          const outcome = await turn;
          expect(outcome.ok).toBe(mode === "stored");
          expect(!!outcome.aborted).toBe(stopped);
          expect(!!outcome.retryableAdmission).toBe(retry);
          expect(calls > 0).toBe(mode === "stored");
          expect(isStreaming(convId)).toBe(mode === "replacement");
          if (mode === "replacement") expect(store.getStreamTurnId(convId)).toBe("newer");
          expect(queue.queuedMessageDelivered(queueEntryId, undefined) === true).toBe(!retry);
          expect(!!queue.getQueuedMessageById(queueEntryId)).toBe(retry);
          expect(events.some(event => event.type === "queue_notice" && String(event.message).includes("restart")))
            .toBe(mode === "stopped disk");
          setMessageQueuePersistenceFailureForTest(null);
          resetDaemonShutdownModeForTest();
          await queue.queuedChangesStored();
          queue.loadQueuedMessagesFromDisk();
          expect(!!queue.getQueuedMessageById(queueEntryId)).toBe(retry);
          expect(queue.getQueuedMessageById(other.id)?.text).toBe("independent");
          if (retry) {
            expect((await send()).ok).toBe(true);
            expect(calls).toBeGreaterThan(0);
            expect(queue.getQueuedMessageById(queueEntryId)).toBeUndefined();
          }
        } finally {
          release.resolve();
          writer.mockRestore();
          setMessageQueuePersistenceFailureForTest(null);
          resetDaemonShutdownModeForTest();
          clearStreamHandoff(convId);
          queue.clearAllQueuedMessages();
        }
      },
    );

    test(`a queued ${name} withdrawn during admission does not run`, async () => {
      const convId = id("withdraw-command");
      create(convId, "openai", "gpt-5.6-sol");
      appendMessages(convId, [createStoredUserMessage("earlier", "gpt-5.6-sol", 1_000)]);
      const { id: queueEntryId } = await pushGlobalIdleQueuedMessage(convId, name, undefined, { command: { name } });
      const events: Array<Record<string, unknown>> = [];
      const turn = start(server(events) as never, null, undefined, convId, Date.now(),
        callbacks((async () => reply) as typeof streamMessage), { queueEntryId });
      expect(removeQueuedMessageById(queueEntryId)).toBe(true);
      expect(await turn).toMatchObject({ ok: false, error: expect.stringContaining("withdrawn") });
      expect(events.some(event => event.type === "streaming_started")).toBe(false);
      expect(get(convId)!.messages).toHaveLength(1);
      expect(isStreaming(convId)).toBe(false);
    });
  }

  test("an entry withdrawn during admission is not sent", async () => {
    const convId = id("admission-unqueue");
    create(convId, "openai", "gpt-5.6-sol");
    pushQueuedMessage(convId, "never mind", "next-turn", undefined, undefined, undefined, "admission-unqueue-entry");
    let calls = 0;
    const fakeStream = (async () => { calls += 1; return reply; }) as typeof streamMessage;
    const turn = orchestrateSendMessage(server() as never, null, undefined, convId, "never mind", Date.now(), callbacks(fakeStream), undefined, { queueEntryId: "admission-unqueue-entry" });
    removeQueuedMessageById("admission-unqueue-entry");
    expect((await turn).ok).toBe(false);
    expect(calls).toBe(0);
    expect(isStreaming(convId)).toBe(false);
    expect((loadPersisted(convId)?.messages ?? []).some(message => message.role === "user")).toBe(false);
  });
});

describe("a deferred sleep ended by a user turn that never starts", () => {
  // A user turn ends a deferred sleep during admission. If that turn then never
  // starts (its queued message was withdrawn), the sleep waits for a 30 s retry
  // replay. The user's next turn is that resumption: chrono must not replay the
  // conversation once more afterwards, with history ending in the model's reply.
  test("a user turn after an abandoned admission owns the ended sleep, so chrono does not replay again", async () => {
    const convId = id("chrono-admission");
    create(convId, "openai", "gpt-5.6-sol");
    await startChronoService();
    const sleepStream = (async () => ({
      text: "", thinking: "", stopReason: "tool_use" as const, blocks: [],
      toolCalls: [{ id: "admission-sleep-call", name: "chrono", input: { action: "sleep", duration: "2h" } }],
      inputTokens: 1, outputTokens: 1,
    })) as typeof streamMessage;
    expect(await orchestrateSendMessage(server() as never, null, undefined, convId, "sleep 2h", Date.now(), callbacks(sleepStream)))
      .toMatchObject({ ok: true, suspended: true });

    let calls = 0;
    const reply = (async () => {
      calls += 1;
      return { text: "ok", thinking: "", stopReason: "stop" as const, blocks: [{ type: "text" as const, text: "ok" }], toolCalls: [], inputTokens: 1, outputTokens: 1 };
    }) as typeof streamMessage;
    configureChronoService(null, async (sleep) => {
      await orchestrateReplayConversation(server() as never, null, undefined, sleep.conversationId, Date.now(), callbacks(reply));
    });

    pushQueuedMessage(convId, "hello", "next-turn", undefined, undefined, undefined, "withdrawn-entry");
    const withdrawn = orchestrateSendMessage(server() as never, null, undefined, convId, "hello", Date.now(), callbacks(reply), undefined, { queueEntryId: "withdrawn-entry" });
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    removeQueuedMessageById("withdrawn-entry");
    expect((await withdrawn).ok).toBe(false);
    expect(calls).toBe(0);

    expect((await orchestrateSendMessage(server() as never, null, undefined, convId, "hello again", Date.now(), callbacks(reply))).ok).toBe(true);
    expect(calls).toBe(1);
    expect(listDeferredChronoSleeps(convId)).toEqual([]);

    await chronoInternalsForTest.processPendingAndDue(Date.now() + 31_000);
    await Bun.sleep(50);
    expect(calls).toBe(1);
  });
});

describe("/ping: the daemon marks only chains the owner is waiting on", () => {
  const reply = (text = "ok") => ({
    text, thinking: "", stopReason: "stop" as const,
    blocks: [{ type: "text" as const, text }], toolCalls: [], inputTokens: 1, outputTokens: 1,
  });
  const settled = (events: Array<Record<string, unknown>>, convId: string) => events.filter(event =>
    event.type === "conversation_updated"
    && (event.summary as { id: string; streaming: boolean }).id === convId
    && !(event.summary as { streaming: boolean }).streaming);
  const marked = (events: Array<Record<string, unknown>>, convId: string) => events.filter(event =>
    event.type === "conversation_updated"
    && (event.summary as { id: string }).id === convId
    && event.ownerTurnFinished === true);

  test("an owner's turn marks its final streaming=false update", async () => {
    const convId = id("ping-owner");
    create(convId, "openai", "gpt-5.6-sol");
    const events: Array<Record<string, unknown>> = [];
    const outcome = await orchestrateSendMessage(
      server(events) as never, null, undefined, convId, "hello", Date.now(),
      callbacks((async () => reply()) as typeof streamMessage),
    );
    expect(outcome.ok).toBe(true);
    expect(marked(events, convId)).toHaveLength(1);
    expect(settled(events, convId).at(-1)?.ownerTurnFinished).toBe(true);
  });

  for (const kind of USER_MESSAGE_AUTOMATION_KINDS) {
    test(`a ${kind} turn is not marked`, async () => {
      const convId = id(`ping-${kind}`);
      create(convId, "openai", "gpt-5.6-sol");
      const events: Array<Record<string, unknown>> = [];
      const outcome = await orchestrateSendMessage(
        server(events) as never, null, undefined, convId, "automatic prompt", Date.now(),
        callbacks((async () => reply()) as typeof streamMessage), undefined, { automation: { kind, sourceId: "ping-test" } },
      );
      expect(outcome.ok).toBe(true);
      expect(settled(events, convId).length).toBeGreaterThan(0);
      expect(marked(events, convId)).toEqual([]);
    });
  }

  test("queued turns mark only the update after the last of them, never the handoffs", async () => {
    const convId = id("ping-queued");
    create(convId, "openai", "gpt-5.6-sol");
    const events: Array<Record<string, unknown>> = [];
    let calls = 0;
    const fakeStream = (async () => {
      calls += 1;
      if (calls === 1) {
        pushQueuedMessage(convId, "and then this", "message-end", undefined, undefined, undefined, "ping-owner-follow-up");
        pushQueuedMessage(convId, "[notification] subagent done", "message-end", undefined, undefined, undefined, "ping-subagent",
          undefined, { kind: "subagent_completion", sourceId: "child" });
      }
      return reply(`answer ${calls}`);
    }) as typeof streamMessage;
    await orchestrateSendMessage(server(events) as never, null, undefined, convId, "first", Date.now(), callbacks(fakeStream));
    expect(calls).toBe(3);
    const updates = events.filter(event => event.type === "conversation_updated");
    expect(updates.filter(event => event.streamStopReason === "handoff")).toHaveLength(2);
    expect(updates.filter(event => event.streamStopReason === "handoff").some(event => event.ownerTurnFinished)).toBe(false);
    expect(marked(events, convId)).toHaveLength(1);
    expect(updates.at(-1)).toMatchObject({ ownerTurnFinished: true, summary: expect.objectContaining({ streaming: false }) });
  });

  test("an automated turn the owner joins by queueing a message is marked when it ends", async () => {
    const convId = id("ping-owner-joins");
    create(convId, "openai", "gpt-5.6-sol");
    const events: Array<Record<string, unknown>> = [];
    let calls = 0;
    const fakeStream = (async () => {
      calls += 1;
      if (calls === 1) pushQueuedMessage(convId, "what did it say?", "message-end", undefined, undefined, undefined, "ping-join");
      return reply();
    }) as typeof streamMessage;
    await orchestrateSendMessage(
      server(events) as never, null, undefined, convId, "[notification] discord", Date.now(), callbacks(fakeStream),
      undefined, { automation: { kind: "external_notification", sourceId: "discord" } },
    );
    expect(calls).toBe(2);
    expect(marked(events, convId)).toHaveLength(1);
  });

  test("an owner steer into an automated turn marks it", async () => {
    const convId = id("ping-owner-steers");
    create(convId, "openai", "gpt-5.6-sol");
    const events: Array<Record<string, unknown>> = [];
    let calls = 0;
    const fakeStream = (async () => {
      calls += 1;
      if (calls > 1) return reply("steered");
      pushQueuedMessage(convId, "stop and do this", "next-turn", undefined, undefined, undefined, "ping-steer");
      return {
        text: "", thinking: "", stopReason: "tool_use" as const, blocks: [],
        toolCalls: [{ id: "ping-steer-read", name: "read", input: { file_path: "/etc/hosts" } }],
      };
    }) as typeof streamMessage;
    await orchestrateSendMessage(
      server(events) as never, null, undefined, convId, "[chrono wake] check", Date.now(), callbacks(fakeStream),
      undefined, { automation: { kind: "chrono_wake", sourceId: "chrono:ping" } },
    );
    expect(calls).toBe(2);
    expect(loadPersisted(convId)!.messages.some(message => message.metadata?.queueEntryId === "ping-steer")).toBe(true);
    expect(marked(events, convId)).toHaveLength(1);
  });

  test("an automated chain right after an owner's chain is not marked", async () => {
    const convId = id("ping-after-owner");
    create(convId, "openai", "gpt-5.6-sol");
    const events: Array<Record<string, unknown>> = [];
    const stream = callbacks((async () => reply()) as typeof streamMessage);
    await orchestrateSendMessage(server(events) as never, null, undefined, convId, "hello", Date.now(), stream);
    expect(marked(events, convId)).toHaveLength(1);
    events.length = 0;
    await orchestrateSendMessage(
      server(events) as never, null, undefined, convId, "[notification] child finished", Date.now(), stream,
      undefined, { automation: { kind: "subagent_completion", sourceId: "child" } },
    );
    expect(settled(events, convId).length).toBeGreaterThan(0);
    expect(marked(events, convId)).toEqual([]);
  });

  test("an interrupted owner turn is not marked", async () => {
    const convId = id("ping-interrupted");
    create(convId, "openai", "gpt-5.6-sol");
    const events: Array<Record<string, unknown>> = [];
    const outcome = await orchestrateSendMessage(
      server(events) as never, null, undefined, convId, "long task", Date.now(),
      callbacks((async () => {
        getActiveJob(convId)!.abort("user");
        throw new Error("interrupted");
      }) as typeof streamMessage),
    );
    expect(outcome).toMatchObject({ ok: false, aborted: true });
    expect(settled(events, convId).length).toBeGreaterThan(0);
    expect(marked(events, convId)).toEqual([]);
  });

  test("a daemon-restart abort of an owner turn is not marked", async () => {
    const convId = id("ping-restart");
    create(convId, "openai", "gpt-5.6-sol");
    const events: Array<Record<string, unknown>> = [];
    await orchestrateSendMessage(
      server(events) as never, null, undefined, convId, "long task", Date.now(),
      callbacks((async () => {
        getActiveJob(convId)!.abort("daemon-restart");
        throw new Error("transport closed for restart");
      }) as typeof streamMessage),
    );
    expect(marked(events, convId)).toEqual([]);
  });

  test("a turn that retries a failed provider request is marked once, when it ends", async () => {
    const convId = id("ping-retry");
    create(convId, "openai", "gpt-5.6-sol");
    const events: Array<Record<string, unknown>> = [];
    let calls = 0;
    const outcome = await orchestrateSendMessage(
      server(events) as never, null, undefined, convId, "hello", Date.now(),
      callbacks((async (_provider, _messages, _model, streamCallbacks) => {
        calls += 1;
        streamCallbacks.onRetry?.(1, 3, "overloaded", 0);
        return reply();
      }) as typeof streamMessage),
    );
    expect(outcome.ok).toBe(true);
    expect(settled(events, convId)).toHaveLength(1);
    expect(marked(events, convId)).toHaveLength(1);
  });

  test("a replay is marked only when the owner wrote the prompt it resumes", async () => {
    for (const automated of [false, true]) {
      const convId = id(`ping-replay-${automated ? "automated" : "owner"}`);
      create(convId, "openai", "gpt-5.6-sol");
      appendMessages(convId, [createStoredUserMessage("resume me", "gpt-5.6-sol", 1_000,
        undefined, automated ? { automation: { kind: "chrono_wake", sourceId: "chrono:replay" } } : undefined)]);
      const events: Array<Record<string, unknown>> = [];
      const outcome = await orchestrateReplayConversation(
        server(events) as never, null, undefined, convId, Date.now(), callbacks((async () => reply()) as typeof streamMessage),
      );
      expect(outcome.ok).toBe(true);
      expect(marked(events, convId)).toHaveLength(automated ? 0 : 1);
    }
  });

  test("a manual compaction is not marked", async () => {
    const convId = id("ping-compaction");
    create(convId, "openai", "gpt-5.6-sol");
    appendMessages(convId, [createStoredUserMessage("earlier owner input", "gpt-5.6-sol", 1_000)]);
    const events: Array<Record<string, unknown>> = [];
    await orchestrateCompactConversation(
      server(events) as never, null, undefined, convId, Date.now(), callbacks((async () => reply("summary")) as typeof streamMessage),
    );
    expect(marked(events, convId)).toEqual([]);
  });
});

describe("turns the daemon starts by itself, through the real handler", () => {
  /** Prompts the scripted provider answers; `answer` overrides the plain "ok". */
  let calls = 0;
  let answer: ((call: number) => object | void) | undefined;
  const logout = () => { clearProviderAuth("openai"); invalidateCredentialsCache("openai"); };
  const login = () => {
    saveProviderAuth("openai", {
      tokens: { accessToken: "test-access", refreshToken: "test-refresh", expiresAt: Date.now() + 3_600_000, scopes: [], subscriptionType: "pro", rateLimitTier: null },
      profile: {
        accountUuid: "acct", email: "test@example.com", displayName: null, organizationUuid: null, organizationName: null,
        organizationType: null, organizationRole: null, workspaceRole: null,
      },
      updatedAt: new Date().toISOString(), source: "oauth", authMode: null, accountId: "acct", idToken: null,
    });
    invalidateCredentialsCache("openai");
  };
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 400 && !done(); i++) await Bun.sleep(5);
    expect(done()).toBe(true);
  };
  /** No clients: every send is a no-op, every "has subscribers" question is false. */
  const daemon = new Proxy({}, {
    get: (_target, name) => name === "then" ? undefined : String(name).startsWith("on") ? () => () => {} : () => false,
  });
  let restore: () => void;
  let handle: ReturnType<typeof createHandler>;

  beforeEach(async () => {
    calls = 0;
    answer = undefined;
    login();
    const adapter = getProviderAdapter("openai");
    const stream = spyOn(adapter, "streamMessage").mockImplementation((async () => ({
      text: "ok", thinking: "", stopReason: "stop", blocks: [{ type: "text", text: "ok" }], toolCalls: [],
      inputTokens: 10, outputTokens: 2, ...answer?.(++calls),
    })) as never);
    const usage = spyOn(adapter.usage, "refreshUsage").mockImplementation(() => {});
    restore = () => { stream.mockRestore(); usage.mockRestore(); };
    handle = createHandler(daemon as never);
    await startChronoService();
  });
  afterEach(async () => {
    chronoInternalsForTest.reset();
    await handle.stop();
    restore();
    logout();
  });

  const sleeps = { text: "", blocks: [], stopReason: "tool_use", toolCalls: [{ id: "long-sleep", name: "chrono", input: { action: "sleep", duration: "10m" } }] };

  test("resume while a stopped turn winds down starts exactly one continuation", async () => {
    const convId = id("resume-during-abort");
    create(convId, "openai", "gpt-5.6-sol", "goal");
    setGoal(convId, "finish the work");
    let requests = 0;
    const fakeStream: typeof streamMessage = async () => {
      if (++requests === 1) {
        await handle({} as never, { type: "abort", convId, reqId: "stop" });
        await handle({} as never, { type: "set_goal", action: "resume", convId, reqId: "resume" });
        throw new Error("interrupted");
      }
      updateGoalStatus(convId, "complete");
      return { text: "done", thinking: "", stopReason: "stop", blocks: [{ type: "text", text: "done" }], toolCalls: [], inputTokens: 10, outputTokens: 1 };
    };
    const first = await orchestrateGoalCycle(daemon as never, convId, callbacks(fakeStream));
    expect(first.aborted).toBe(true);
    await until(() => !isStreaming(convId));
    expect(get(convId)?.goal).toMatchObject({ status: "complete", turns: 2 });
    expect(requests).toBe(2);
  });

  test("an active goal goes on after the turn its long sleep resumed", async () => {
    const convId = id("goal-after-sleep");
    create(convId, "openai", "gpt-5.6-sol", "goal");
    setGoal(convId, "ship it");
    // 1: the goal's turn sleeps. 2: the sleep's end resumes it. 3: the goal's next turn.
    answer = call => {
      if (call === 1) return sleeps;
      if (call === 3) updateGoalStatus(convId, "complete");
    };
    expect(await orchestrateGoalCycle(daemon as never, convId, callbacks(streamMessage))).toMatchObject({ suspended: true });
    const [sleep] = listDeferredChronoSleeps(convId);

    await chronoInternalsForTest.processPendingAndDue(sleep!.dueAt + 1);
    await until(() => calls === 3 && !isStreaming(convId));
    expect(get(convId)!.goal?.status).toBe("complete");
    expect(listDeferredChronoSleeps(convId)).toEqual([]);
  });

  /** A conversation suspended in a ten-minute sleep. */
  const suspended = async (label: string) => {
    const convId = id(label);
    create(convId, "openai", "gpt-5.6-sol", label);
    answer = call => call === 1 ? sleeps : undefined;
    expect(await orchestrateSendMessage(daemon as never, null, undefined, convId, "watch the build", Date.now(), callbacks(streamMessage)))
      .toMatchObject({ suspended: true });
    return { convId, dueAt: listDeferredChronoSleeps(convId)[0]!.dueAt };
  };
  const refused = async (convId: string, dueAt: number) => {
    await chronoInternalsForTest.processPendingAndDue(dueAt + 1);
    await until(() => listDeferredChronoSleeps(convId)[0]?.retryAt !== undefined);
    expect(calls).toBe(1);
  };

  test("a sleep that ends while the daemon restarts resumes in the next daemon", async () => {
    const { convId, dueAt } = await suspended("sleep-ends-in-restart");
    beginDaemonShutdown("restart");
    try {
      await refused(convId, dueAt);
      stopChronoService();
    } finally {
      resetDaemonShutdownModeForTest();
    }
    await startChronoService();
    await chronoInternalsForTest.processPendingAndDue(Date.now() + 6_000);
    await until(() => calls === 2 && listDeferredChronoSleeps(convId).length === 0);
  });

  test("a sleep that ends while logged out resumes after login", async () => {
    const { convId, dueAt } = await suspended("sleep-ends-logged-out");
    logout();
    await refused(convId, dueAt);
    login();
    await chronoInternalsForTest.processPendingAndDue(Date.now() + 6_000);
    await until(() => calls === 2 && listDeferredChronoSleeps(convId).length === 0);
  });

  test("a message sent before a refused sleep's retry resumes the turn itself, once", async () => {
    const { convId, dueAt } = await suspended("sleep-refused-then-message");
    logout();
    await refused(convId, dueAt);
    login();
    await orchestrateSendMessage(daemon as never, null, undefined, convId, "how is it going?", Date.now(), callbacks(streamMessage));
    expect(listDeferredChronoSleeps(convId)).toEqual([]);
    await chronoInternalsForTest.processPendingAndDue(Date.now() + 6_000);
    await Bun.sleep(20);
    expect(calls).toBe(2);
  });
});
