import { afterAll, afterEach, beforeAll, describe, expect, jest, mock, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import { defaultExocortexConfig, writeExocortexConfig } from "@exocortex/shared/config";
import { createMessageMetadata, voiceMarker, type ApiMessage } from "../../messages";
import { saveVoiceClips, saveVoiceTranscript } from "../../voice-clips";
import {
  buildOpenAIInputForTest,
  buildRequestBodyForTest,
  clearOpenAIWebSocketSessionCacheForTest,
  createOpenAITurnSession,
  isRetriableOpenAIStatusForTest,
  mergeReasoningSummariesForTest,
  parseOpenAIUsageLimitErrorForTest,
  prewarmOpenAIConversation,
  readOpenAIEventsForTest,
  setOpenAIWaitsForTest,
  setOpenAIWebSocketIdleTimeoutMsForTest,
  shouldRetryOpenAIUsageLimitResetForTest,
  streamMessageHttpWithSessionForTest,
  streamMessage,
  streamMessageWithSession,
} from "./api";
import { clearProviderAuth, saveProviderAuth } from "../../store";
import { OPENAI_CODEX_RESPONSES_URL, OPENAI_CODEX_RESPONSES_WS_URL, OPENAI_RESPONSES_LITE_HEADER, OPENAI_TOKEN_URL } from "./constants";
import { clearCloudflareCookiesForTest } from "./cookies";
import { accountScopeForKey } from "./auth";
import type { StoredOpenAIAuth } from "./session";
import { OpenAIWebSocketHttpError, setOpenAIWebSocketConnectorForTest, OpenAIWebSocketConnection } from "./websocket";

const originalFetch = globalThis.fetch;
// Real backoff and prewarm waits, shrunk: retries still wait on a timer, just a short one.
const PREWARM_WAIT_MS = 250;
beforeAll(() => setOpenAIWaitsForTest({ backoffScale: 0.01, prewarmWaitMs: PREWARM_WAIT_MS }));
afterAll(() => setOpenAIWaitsForTest(null));

function corruptFirstPngIdatByte(base64: string): string {
  const bytes = Buffer.from(base64, "base64");
  let offset = 8; // PNG signature
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString("ascii");
    if (type === "IDAT") {
      const dataStart = offset + 8;
      bytes[dataStart + Math.min(2, Math.max(0, length - 1))] ^= 0xff;
      return bytes.toString("base64");
    }
    offset += 12 + length;
  }
  throw new Error("fixture PNG has no IDAT chunk");
}

interface MockWebSocketCall {
  url: string;
  headers: Record<string, string>;
  sent: string[];
  isClosed: () => boolean;
}

type MockWebSocketMessage =
  | { type: "text"; text: string }
  | { type: "close"; code?: number; reason?: string };

function mockOpenAIWebSocket(
  connections: Array<{
    events?: Array<Record<string, unknown>>;
    error?: Error;
    headers?: HeadersInit;
    nextMessage?: (signal?: AbortSignal, timeoutMs?: number) => Promise<MockWebSocketMessage>;
  }>,
): MockWebSocketCall[] {
  const calls: MockWebSocketCall[] = [];
  setOpenAIWebSocketConnectorForTest(mock(async (url, headers, signal) => {
    const config = connections.shift();
    if (!config) throw new Error("unexpected websocket connection");
    let closed = false;
    const call: MockWebSocketCall = { url, headers, sent: [], isClosed: () => closed };
    calls.push(call);
    if (config.error) throw config.error;
    const queued = [...(config.events ?? []).map((event) => ({ type: "text" as const, text: JSON.stringify(event) }))];
    const socket = {
      async sendText(text: string) {
        call.sent.push(text);
      },
      async nextMessage(timeoutMs: number, nextSignal?: AbortSignal) {
        if (config.nextMessage) return config.nextMessage(nextSignal ?? signal, timeoutMs);
        return queued.shift() ?? { type: "close" as const };
      },
      close() { closed = true; },
      destroy() { closed = true; },
      isClosed() { return closed; },
    } as unknown as OpenAIWebSocketConnection;
    return { socket, headers: new Headers(config.headers) };
  }));
  return calls;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  setOpenAIWebSocketConnectorForTest(null);
  clearOpenAIWebSocketSessionCacheForTest();
  setOpenAIWebSocketIdleTimeoutMsForTest(null);
  clearCloudflareCookiesForTest();
  clearProviderAuth("openai");
  writeExocortexConfig(defaultExocortexConfig());
});

function httpCompletion(output: unknown[] = [{ type: "message", id: "msg_http", content: [{ type: "output_text", text: "OK" }] }], headers?: HeadersInit): Response {
  const events = [
    { type: "response.created", response: { id: "resp_http" } },
    { type: "response.completed", response: { id: "resp_http", output, usage: { input_tokens: 3, output_tokens: 1 } } },
  ];
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers });
}

describe("OpenAI HTTP/SSE tool-input activity", () => {
  for (const [itemType, eventType, name, chunks] of [
    ["function_call", "response.function_call_arguments.delta", "exec_command", ['{"cmd":', '"true"}']],
    ["custom_tool_call", "response.custom_tool_call_input.delta", "apply_patch", ["*** Begin Patch\n", "*** End Patch\n"]],
  ] as const) {
    test(`${itemType} shares the hidden progress hook without publishing an incomplete call`, async () => {
      const completedItem = {
        type: itemType, call_id: "call_http", name,
        ...(itemType === "function_call" ? { arguments: chunks.join("") } : { input: chunks.join("") }),
      };
      const events = [
        { type: "response.created", response: { id: "resp_http" } },
        { type: "response.output_item.added", output_index: 0,
          item: { type: itemType, call_id: "call_http", name } },
        ...[chunks[0], "", " \n\t", chunks[1]].map(delta => ({ type: eventType, output_index: 0, delta })),
        { type: "response.output_item.done", output_index: 0, item: completedItem },
        { type: "response.completed", response: { id: "resp_http", output: [completedItem] } },
      ];
      globalThis.fetch = mock(async (url: string | URL | Request) => {
        expect(String(url)).toBe(OPENAI_CODEX_RESPONSES_URL);
        return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
      }) as unknown as typeof fetch;
      const onActivity = mock(() => {});
      const onToolCall = mock(() => {});
      const result = await streamMessageHttpWithSessionForTest(
        { accessToken: "test-token", accountId: null, accountKey: "test-account" },
        [{ role: "user", content: "test" }], "gpt-5.4",
        { onText: () => {}, onThinking: () => {}, onActivity, onToolCall },
      );
      expect(onActivity).toHaveBeenCalledTimes(2);
      expect(onToolCall).not.toHaveBeenCalled();
      expect(result.toolCalls).toHaveLength(1);
      expect(result.toolCalls[0].input).toEqual(
        itemType === "function_call" ? { cmd: "true" } : { input: chunks.join("") },
      );
    });
  }
});

test("a request may allow a longer silence, and then tries only three times", async () => {
  const waited: number[] = [];
  const silent = { nextMessage: async (_signal?: AbortSignal, ms?: number) => { waited.push(ms!); throw new Error("No websocket data"); } };
  mockOpenAIWebSocket([silent, silent, silent]);
  await expect(streamMessageWithSession({ accessToken: "test-token", accountId: "acct" }, [{ role: "user", content: "summarize" }], "gpt-6-astra",
    { onText: () => {}, onThinking: () => {} }, { maxSilenceMs: 900_000 })).rejects.toThrow("No websocket data");
  expect(waited).toEqual([900_000, 900_000, 900_000]);
});

describe("OpenAI automatic HTTPS fallback", () => {
  const session = { accessToken: "test-token", accountId: "acct" };
  const messages: ApiMessage[] = [{ role: "user", content: "hello" }];
  const callbacks = { onText: () => {}, onThinking: () => {} };

  for (const status of [502, 503, 504, 426]) {
    test(`falls back on handshake ${status} for one-shot calls and shares the cooldown`, async () => {
      const calls = mockOpenAIWebSocket([{ error: new OpenAIWebSocketHttpError(status, new Headers(), "upstream unavailable") }]);
      const requests: RequestInit[] = [];
      globalThis.fetch = mock(async (_input, init) => {
        requests.push(init!);
        return httpCompletion();
      }) as unknown as typeof fetch;
      const onRetry = mock(() => {});
      const result = await streamMessageWithSession(session, messages, "gpt-6-astra", { ...callbacks, onRetry });
      expect(result.text).toBe("OK");
      expect(result.requestDiagnostics?.fallbackReason).toBe("http_sse");
      expect(calls).toHaveLength(1);
      expect(calls[0].sent).toHaveLength(0);
      expect(onRetry).toHaveBeenCalledTimes(1);
      const headers = new Headers(requests[0].headers);
      expect(headers.get("OpenAI-Beta")).toBeNull();
      expect(headers.get(OPENAI_RESPONSES_LITE_HEADER)).toBe("true");
      expect(headers.get("Authorization")).toBe("Bearer test-token");
      expect(headers.get("ChatGPT-Account-ID")).toBe("acct");
      // Titlegen/inner completions use another model and no turn-session.
      expect((await streamMessageWithSession(session, messages, "gpt-5.6-luna", callbacks)).text).toBe("OK");
      await prewarmOpenAIConversation("no-ws-during-cooldown");
      expect(calls).toHaveLength(1);
      expect(requests).toHaveLength(2);
    });
  }

  test("tool follow-ups full-replay on HTTPS, preserve turn routing, and WS recovers after cooldown", async () => {
    const now = spyOn(Date, "now").mockReturnValue(1_000_000);
    const turnSession = createOpenAITurnSession();
    try {
      const calls = mockOpenAIWebSocket([
        { error: new OpenAIWebSocketHttpError(503, new Headers(), "unavailable") },
        { events: [{ type: "response.completed", response: { id: "recovered", output: [] } }] },
      ]);
      const requests: RequestInit[] = [];
      globalThis.fetch = mock(async (_input, init) => {
        requests.push(init!);
        return requests.length === 1
          ? httpCompletion([{ type: "function_call", call_id: "call_1", name: "bash", arguments: '{"cmd":"echo hi"}' }], { "x-codex-turn-state": "http-turn" })
          : httpCompletion(undefined, { "x-codex-turn-state": "ignored-later-route" });
      }) as unknown as typeof fetch;
      const options = { turnSession, promptCacheKey: "http-tool-conv", tools: [{ name: "bash", description: "Run command", input_schema: { type: "object", properties: { cmd: { type: "string" } } } }] };
      const first = await streamMessageWithSession(session, messages, "gpt-5.6-sol", callbacks, options);
      expect(first.toolCalls).toEqual([{ id: "call_1", name: "bash", input: { cmd: "echo hi" } }]);
      now.mockReturnValue(1_000_000 + 6 * 60_000);
      const followUp: ApiMessage[] = [
        ...messages,
        { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "bash", input: { cmd: "echo hi" } }], providerData: first.assistantProviderData },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "hi", is_error: false }] },
      ];
      expect((await streamMessageWithSession(session, followUp, "gpt-5.6-sol", callbacks, options)).text).toBe("OK");
      expect(calls).toHaveLength(1); // Same turn stays on HTTPS after cooldown.
      const body = JSON.parse(String(requests[1].body));
      expect(body.previous_response_id).toBeUndefined();
      expect(body.input).toContainEqual({ type: "function_call_output", call_id: "call_1", output: "hi" });
      expect(body.input[0]).toMatchObject({ role: "user" });
      expect(body.tools.length).toBeGreaterThan(0);
      expect(new Headers(requests[1].headers).get("x-codex-turn-state")).toBe("http-turn");
      expect(turnSession.getTurnState()).toBe("http-turn");
      turnSession.close();
      expect(turnSession.getTurnState()).toBeNull();
      await streamMessageWithSession(session, messages, "gpt-5.6-luna", callbacks);
      expect(calls).toHaveLength(2); // New calls probe WebSockets again.
      expect(requests).toHaveLength(2);
    } finally {
      now.mockRestore();
      turnSession.destroy();
    }
  });

  test("HTTPS fallback preserves a summary's longer silence allowance only for that request", async () => {
    mockOpenAIWebSocket([{ error: new OpenAIWebSocketHttpError(503, new Headers(), "unavailable") }]);
    const timeouts: BunFetchRequestInit["timeout"][] = [];
    globalThis.fetch = mock(async (_input: string | URL | Request, init?: BunFetchRequestInit) => {
      timeouts.push(init?.timeout);
      return httpCompletion();
    }) as unknown as typeof fetch;

    await streamMessageWithSession(session, messages, "gpt-6-astra", callbacks, { maxSilenceMs: 900_000 });
    // The cooldown sends ordinary requests over the same HTTP path.
    await streamMessageWithSession(session, messages, "gpt-6-astra", callbacks);
    expect(timeouts).toEqual([900_000, undefined]);
  });

  test("HTTPS failures retain normal transient retries", async () => {
    mockOpenAIWebSocket([{ error: new OpenAIWebSocketHttpError(503, new Headers(), "unavailable") }]);
    let httpCalls = 0;
    globalThis.fetch = mock(async () => ++httpCalls === 1
      ? new Response("temporary", { status: 503 }) : httpCompletion()) as unknown as typeof fetch;
    const retries: string[] = [];
    const result = await streamMessageWithSession(session, messages, "gpt-5.6-luna", {
      ...callbacks, onRetry: (_n, _max, message) => retries.push(message),
    });
    expect(result.text).toBe("OK");
    expect(httpCalls).toBe(2);
    expect(retries[1]).toBe("HTTP 503");
  });

  test("abort during fallback notification does not issue an HTTPS request", async () => {
    mockOpenAIWebSocket([{ error: new OpenAIWebSocketHttpError(503, new Headers(), "unavailable") }]);
    const fetchMock = mock(async () => httpCompletion());
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const ac = new AbortController();
    await expect(streamMessageWithSession(session, messages, "gpt-5.6-luna", {
      ...callbacks, onRetry: () => ac.abort(),
    }, { signal: ac.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  for (const status of [400, 401, 403, 429]) {
    test(`does not bypass auth/policy/rate-limit HTTP ${status} with fallback`, async () => {
      mockOpenAIWebSocket([{ error: new OpenAIWebSocketHttpError(status, new Headers(), "rejected") }]);
      const fetchMock = mock(async () => httpCompletion());
      globalThis.fetch = fetchMock as unknown as typeof fetch;
      const ac = new AbortController();
      await expect(streamMessageWithSession(session, messages, "gpt-5.6-luna", {
        ...callbacks, onRetry: () => ac.abort(),
      }, { signal: ac.signal })).rejects.toThrow();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  }

  test("does not cross-transport replay a failure after the websocket request was sent", async () => {
    const calls = mockOpenAIWebSocket([{ nextMessage: async () => { throw new OpenAIWebSocketHttpError(503, new Headers(), "mid-response"); } }]);
    const fetchMock = mock(async () => httpCompletion());
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const ac = new AbortController();
    jest.useFakeTimers();
    try {
      const aborted = Promise.withResolvers<void>();
      const result = streamMessageWithSession(session, messages, "gpt-5.6-luna", {
        ...callbacks, onRetry: () => { ac.abort(); aborted.resolve(); },
      }, { signal: ac.signal });
      await Promise.race([aborted.promise, result]);
      const pendingTimers = jest.getTimerCount();
      jest.runAllTimers();
      await expect(result).rejects.toMatchObject({ name: "AbortError" });
      expect(pendingTimers).toBe(0);
    } finally {
      jest.useRealTimers();
    }
    expect(calls[0].sent).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("OpenAI standby connection handoff", () => {
  const callbacks = { onText() {}, onThinking() {} };
  function seedAuth() {
    const auth: StoredOpenAIAuth = {
      tokens: { accessToken: "prewarm-test-token", refreshToken: "test-refresh", expiresAt: Date.now() + 3_600_000,
        scopes: [], subscriptionType: null, rateLimitTier: null },
      profile: null, updatedAt: new Date().toISOString(), source: "oauth",
      authMode: null, accountId: null, idToken: null,
    };
    saveProviderAuth("openai", auth);
    globalThis.fetch = mock(async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
  }

  function delayedConnector() {
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let connections = 0;
    let closed = false;
    const socket = { isClosed: () => closed, close() { closed = true; }, destroy() { closed = true; } } as unknown as OpenAIWebSocketConnection;
    setOpenAIWebSocketConnectorForTest(async () => {
      connections++;
      entered();
      await gate;
      return { socket, headers: new Headers() };
    });
    return { started, release, socket, connections: () => connections };
  }

  test("deduplicates prewarm and hands its in-flight socket to submit instead of opening another", async () => {
    seedAuth();
    const connector = delayedConnector();
    const prewarm = prewarmOpenAIConversation("draft-reserved");
    await connector.started;
    const duplicate = prewarmOpenAIConversation("draft-reserved");
    const turn = createOpenAITurnSession();
    const session = await turn.getVerifiedRequestSession(callbacks);
    const lease = turn.getSocketLease(session, callbacks, { promptCacheKey: "draft-reserved" });
    expect(connector.connections()).toBe(1);
    connector.release();
    await Promise.all([prewarm, duplicate]);
    expect((await lease).socket).toBe(connector.socket);
    expect((await lease).reused).toBe(true);
    expect(connector.connections()).toBe(1);
    // Prewarming the active turn must not steal/displace its connection.
    await prewarmOpenAIConversation("draft-reserved");
    expect(connector.connections()).toBe(1);
    turn.destroy();
  });

  test("Ctrl+Q cancels the handoff wait without cancelling another owner's prewarm", async () => {
    seedAuth();
    const connector = delayedConnector();
    const prewarm = prewarmOpenAIConversation("abort-prewarm");
    await connector.started;
    const turn = createOpenAITurnSession();
    const session = await turn.getVerifiedRequestSession(callbacks);
    const abort = new AbortController();
    const lease = turn.getSocketLease(session, callbacks, { promptCacheKey: "abort-prewarm", signal: abort.signal });
    abort.abort();
    await expect(lease).rejects.toThrow(/abort/i);
    connector.release();
    await prewarm;
    turn.destroy();
  });

  test("a failed speculative connection does not prevent a normal submit", async () => {
    seedAuth();
    const calls = mockOpenAIWebSocket([
      { error: new Error("speculative connect failed") }, { events: [] },
    ]);
    const prewarm = prewarmOpenAIConversation("failed-standby");
    const rejected = expect(prewarm).rejects.toThrow("speculative connect failed");
    const turn = createOpenAITurnSession();
    await turn.joinPrewarm({ promptCacheKey: "failed-standby" });
    await rejected;
    const session = await turn.getVerifiedRequestSession(callbacks);
    const lease = await turn.getSocketLease(session, callbacks, { promptCacheKey: "failed-standby" });
    expect(lease.reused).toBe(false);
    expect(calls).toHaveLength(2);
    expect(calls.every(call => call.sent.length === 0)).toBe(true);
    turn.destroy();
  });

  test("a stalled prewarm waits at most once and its late socket cannot replace the real turn", async () => {
    seedAuth();
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const sockets: OpenAIWebSocketConnection[] = [];
    setOpenAIWebSocketConnectorForTest(async () => {
      let closed = false;
      const socket = { isClosed: () => closed, close() { closed = true; }, destroy() { closed = true; } } as unknown as OpenAIWebSocketConnection;
      sockets.push(socket);
      if (sockets.length === 1) { entered(); await gate; }
      return { socket, headers: new Headers() };
    });
    const prewarm = prewarmOpenAIConversation("stalled-standby");
    await started;
    const turn = createOpenAITurnSession();
    const before = performance.now();
    await turn.joinPrewarm({ promptCacheKey: "stalled-standby" });
    expect(performance.now() - before).toBeGreaterThanOrEqual(PREWARM_WAIT_MS * 0.9);
    const session = await turn.getVerifiedRequestSession(callbacks);
    const lease = await turn.getSocketLease(session, callbacks, { promptCacheKey: "stalled-standby" });
    expect(performance.now() - before).toBeLessThan(PREWARM_WAIT_MS * 1.8); // no second prewarm wait
    expect(lease.socket).toBe(sockets[1]);
    expect(lease.reused).toBe(false);
    release();
    await prewarm;
    expect(sockets[0].isClosed()).toBe(true);
    expect(sockets[1].isClosed()).toBe(false);
    const reused = await turn.getSocketLease(session, callbacks, { promptCacheKey: "stalled-standby" });
    expect(reused.socket).toBe(sockets[1]);
    expect(sockets).toHaveLength(2);
    turn.destroy();
  });

  test("background connection attempts are capped while pending", async () => {
    seedAuth();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let connections = 0;
    setOpenAIWebSocketConnectorForTest(async () => {
      connections++;
      await gate;
      let closed = false;
      return {
        socket: { isClosed: () => closed, close() { closed = true; }, destroy() { closed = true; } } as unknown as OpenAIWebSocketConnection,
        headers: new Headers(),
      };
    });
    const pending = Array.from({ length: 8 }, (_, i) => prewarmOpenAIConversation(`bounded-${i}`));
    release();
    await Promise.all(pending);
    expect(connections).toBe(4);
  });

  test("a parked websocket disconnect releases the idle timer immediately", async () => {
    jest.useFakeTimers();
    try {
      for (const event of ["close", "error", "data"]) {
        const raw = Object.assign(new EventEmitter(), { write() {}, end() {} });
        const socket = new OpenAIWebSocketConnection(raw as unknown as Socket);
        setOpenAIWebSocketConnectorForTest(async () => ({ socket, headers: new Headers() }));
        const turn = createOpenAITurnSession();
        await turn.getSocketLease({ accessToken: "", accountId: null }, callbacks, { promptCacheKey: "parked" });
        const before = jest.getTimerCount();
        turn.close();
        expect(jest.getTimerCount()).toBe(before + 1);
        if (event === "data") raw.emit("data", Buffer.from([0x88, 0]));
        else if (event === "error") raw.emit("error", new Error("socket reset"));
        else raw.emit("close");
        expect(jest.getTimerCount()).toBe(before);
      }
    } finally {
      clearOpenAIWebSocketSessionCacheForTest();
      jest.useRealTimers();
    }
  });

  test("idle cache is bounded and does not evict an active turn", async () => {
    const calls = mockOpenAIWebSocket(Array.from({ length: 10 }, () => ({ events: [] })));
    const active = createOpenAITurnSession();
    const session = { accessToken: "test-token", accountId: null };
    await active.getSocketLease(session, callbacks, { promptCacheKey: "active" });
    for (let i = 0; i < 9; i++) {
      const turn = createOpenAITurnSession();
      await turn.getSocketLease(session, callbacks, { promptCacheKey: `idle-${i}` });
      turn.close();
    }
    expect(calls[0].isClosed()).toBe(false);
    expect(calls[1].isClosed()).toBe(true);
    expect(calls.slice(2).every(call => !call.isClosed())).toBe(true);
    active.destroy();
  });
});

describe("OpenAI replay input", () => {
  test("sends an unchanged Sol checkpoint to Astra on the same account, but rejects another account", async () => {
    const accountScope = accountScopeForKey("checkpoint-account")!;
    const messages: ApiMessage[] = [{role: "assistant", content: [], providerData: {openai: {
      replayScope: {model: "gpt-5.6-sol", accountScope},
      compactionItems: [{encryptedContent: "original-opaque-checkpoint"}],
    }}}, {role: "user", content: "continue"}];
    const before = structuredClone(messages);
    const calls = mockOpenAIWebSocket([{events: [
      {type: "response.created", response: {id: "portable-response"}},
      {type: "response.completed", response: {id: "portable-response", output: []}},
    ]}]);
    const callbacks = {onText: () => {}, onThinking: () => {}};
    await streamMessageWithSession(
      {accessToken: "token", accountId: "acct", accountKey: "checkpoint-account"},
      messages, "gpt-6-astra", callbacks, {accountScope},
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].sent.join("\n")).toContain("original-opaque-checkpoint");
    expect(messages).toEqual(before);
    await expect(streamMessageWithSession(
      {accessToken: "other-token", accountId: "other", accountKey: "other-account"},
      messages, "gpt-6-astra", callbacks, {accountScope},
    )).rejects.toThrow(/different account/i);
    expect(calls).toHaveLength(1);
  });

  test("refuses encrypted replay when the verified request account or model scope changed", async () => {
    const accountA = accountScopeForKey("stable-account-a")!;
    const accountB = accountScopeForKey("stable-account-b")!;
    const scopedMessages: ApiMessage[] = [{
      role: "assistant",
      content: [],
      providerData: {
        openai: {
          replayScope: { model: "gpt-5.6-sol", accountScope: accountA },
          reasoningItems: [{ id: "reasoning-a", encryptedContent: "opaque-a", summaries: [] }],
        },
      },
    }];
    const callbacks = { onText: () => {}, onThinking: () => {} };

    await expect(streamMessageWithSession(
      { accessToken: "token-b", accountId: "acct-b", accountKey: "stable-account-b" },
      scopedMessages,
      "gpt-5.6-sol",
      callbacks,
      { accountScope: accountB },
    )).rejects.toThrow(/different account/i);

    await expect(streamMessageWithSession(
      { accessToken: "token-b", accountId: "acct-b", accountKey: "stable-account-b" },
      [{
        role: "assistant",
        content: [],
        providerData: {
          openai: {
            reasoningItems: [{ id: "legacy-unscoped", encryptedContent: "opaque", summaries: [] }],
          },
        },
      }],
      "gpt-5.6-sol",
      callbacks,
      { accountScope: accountA },
    )).rejects.toThrow(/account changed while preparing/i);
  });

  test("does not reuse response ids as assistant item ids", () => {
    const messages: ApiMessage[] = [
      {
        role: "user",
        content: "first prompt",
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "first answer" }],
        providerData: {
          openai: {
            responseId: "resp_abc123",
            reasoningItems: [],
          },
        },
      },
      {
        role: "user",
        content: "follow-up",
      },
    ];

    const input = buildOpenAIInputForTest(messages) as Array<Record<string, unknown>>;
    const assistantItem = input.find((item) => item.role === "assistant");

    expect(assistantItem).toBeDefined();
    expect(assistantItem?.id).toBeUndefined();
  });

  test("request body omits max_output_tokens on the codex backend", () => {
    const body = buildRequestBodyForTest([
      { role: "user", content: "hello" },
    ], "gpt-5.4", 1234, {});

    expect(body.max_output_tokens).toBeUndefined();
  });

  test("native compaction appends a trigger and replays opaque payloads without stored response IDs", () => {
    const body = buildRequestBodyForTest([
      { role: "user", content: "keep this request" },
      {
        role: "assistant",
        content: [],
        providerData: {
          openai: {
            compactionItems: [{
              id: "cmp-local-only",
              encryptedContent: "opaque-checkpoint",
              internalChatMessageMetadataPassthrough: { turn_id: "turn_checkpoint" },
            }],
          },
        },
      },
    ], "gpt-5.6-sol", 1234, { compaction: true });

    expect(body.input).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "keep this request" }] },
      {
        type: "compaction",
        encrypted_content: "opaque-checkpoint",
        internal_chat_message_metadata_passthrough: { turn_id: "turn_checkpoint" },
      },
      { type: "compaction_trigger" },
    ]);
  });

  test("fast mode maps to the priority service tier", () => {
    const body = buildRequestBodyForTest([
      { role: "user", content: "hello" },
    ], "gpt-5.4", 1234, { serviceTier: "fast" });

    expect(body.service_tier).toBe("priority");
  });

  test("GPT-6.1 Sol uses Responses Lite and Codex's ultra effort override", () => {
    const body = buildRequestBodyForTest([{ role: "user", content: "hello" }], "gpt-6.1-sol", 1234, {
      effort: "ultra", system: "test instructions", serviceTier: "fast",
    });
    expect(body.model).toBe("gpt-6.1-sol");
    expect(body.reasoning).toMatchObject({ effort: "xhigh" });
    expect(body.text).toEqual({ verbosity: "low" });
    expect(body.service_tier).toBe("priority");
    expect(body.instructions).toBeUndefined();
    expect(body.input).toEqual(expect.arrayContaining([
      { type: "message", role: "developer", content: [{ type: "input_text", text: expect.stringContaining("test instructions") }] },
    ]));
  });

  test("GPT-6.3 Astra uses Responses Lite, low verbosity, and plain max for ultra", () => {
    const body = buildRequestBodyForTest([{ role: "user", content: "hello" }], "gpt-6.3-astra", 1234, {
      effort: "ultra", system: "test instructions", serviceTier: "fast",
    });
    expect(body.model).toBe("gpt-6.3-astra");
    expect(body.reasoning).toMatchObject({ effort: "max" });
    expect(body.text).toEqual({ verbosity: "low" });
    expect(body.service_tier).toBe("priority");
    expect(body.instructions).toBeUndefined();
  });

  test("Ultrafast remains distinct on the wire and in reported billing", () => {
    const body = buildRequestBodyForTest([{ role: "user", content: "hello" }], "gpt-6-astra", 1234, {
      serviceTier: "ultrafast",
    });
    expect(body.service_tier).toBe("ultrafast");
    const result = readOpenAIEventsForTest([{
      type: "response.completed",
      response: { id: "resp_ultrafast", output: [], service_tier: "ultrafast" },
    }]);
    expect(result.billingServiceTier).toBe("ultrafast");
  });

  test("one-shot HTTP resolves the Daybreak alias without forcing Responses Lite", async () => {
    globalThis.fetch = mock((input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe(OPENAI_CODEX_RESPONSES_URL);
      const headers = init?.headers as Record<string, string>;
      expect(headers["OpenAI-Beta"]).toBeUndefined();
      expect(headers[OPENAI_RESPONSES_LITE_HEADER]).toBeUndefined();
      expect(headers.Accept).toBe("text/event-stream");
      expect(JSON.parse(String(init?.body))).toMatchObject({
        model: "gpt-6-sol", access_programs: { cyber: "daybreak_blue" },
      });
      const body = [
        `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_1" } })}`,
        `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1" } })}`,
        `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "OK" })}`,
        `event: response.output_text.done\ndata: ${JSON.stringify({ type: "response.output_text.done", output_index: 0, content_index: 0, text: "OK" })}`,
        `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_1", usage: { input_tokens: 3, output_tokens: 1 }, output: [{ type: "message", id: "msg_1", content: [{ type: "output_text", text: "OK" }] }] } })}`,
        "",
      ].join("\n\n");
      return Promise.resolve(new Response(body, { status: 200 }));
    }) as unknown as typeof fetch;

    const result = await streamMessageHttpWithSessionForTest(
      { accessToken: "test-token", accountId: null },
      [{ role: "user", content: "hello" }],
      "gpt-6-sol-daybreak",
      { onText: () => {}, onThinking: () => {} },
      { effort: "none", preferHttp: true },
    );

    expect(result.text).toBe("OK");
    expect(result.inputTokens).toBe(3);
    expect(result.outputTokens).toBe(1);
    expect(result.requestDiagnostics?.fallbackReason).toBe("http_sse");
  });

  test("reasoning summary defaults to detailed for models that support it", () => {
    const body = buildRequestBodyForTest([
      { role: "user", content: "hello" },
    ], "gpt-5.4", 1234, {});

    expect((body.reasoning as { summary?: string }).summary).toBe("detailed");
  });

  test("none effort disables reasoning summaries", () => {
    const body = buildRequestBodyForTest([
      { role: "user", content: "hello" },
    ], "gpt-5.4-mini", 1234, { effort: "none" });

    expect((body.reasoning as { effort?: string; summary?: string }).effort).toBe("none");
    expect((body.reasoning as { summary?: string }).summary).toBeUndefined();
    expect(body.include).toEqual([]);
  });

  test("max effort is sent through for GPT-5.6 models", () => {
    const body = buildRequestBodyForTest([
      { role: "user", content: "hello" },
    ], "gpt-5.6-sol", 1234, { effort: "max" });

    expect((body.reasoning as { effort?: string }).effort).toBe("max");
  });

  test("builds the Codex Responses Lite contract for GPT-6 Astra", () => {
    const body = buildRequestBodyForTest([
      { role: "user", content: "solve this" },
    ], "gpt-6-astra", 1234, {
      system: "Work through the task completely.",
      effort: "ultra",
      serviceTier: "fast",
      tools: [{
        name: "inspect",
        description: "Inspect a target",
        input_schema: {
          type: "object",
          properties: { target: { type: "string" } },
          required: ["target"],
        },
      }],
    });

    expect(body.instructions).toBeUndefined();
    expect(body.tools).toBeUndefined();
    expect(body.parallel_tool_calls).toBe(false);
    expect(body.service_tier).toBe("priority");
    expect(body.text).toEqual({ verbosity: "low" });
    expect(body.reasoning).toMatchObject({
      effort: "xhigh",
      summary: "detailed",
      context: "all_turns",
    });
    expect(body.client_metadata).toMatchObject({
      ws_request_header_x_openai_internal_codex_responses_lite: "true",
    });
    expect(body.input).toEqual([
      {
        type: "additional_tools",
        role: "developer",
        tools: [{
          type: "namespace",
          name: "functions",
          description: "",
          tools: [{
            type: "function",
            name: "inspect",
            description: "Inspect a target",
            parameters: {
              type: "object",
              properties: { target: { type: "string" } },
              required: ["target"],
            },
            strict: false,
          }],
        }],
      },
      {
        type: "message",
        role: "developer",
        content: [{
          type: "input_text",
          text: "Work through the task completely.\n\n<multi_agent_mode>Proactive multi-agent delegation is active.</multi_agent_mode>",
        }],
      },
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "solve this" }],
      },
    ]);
  });

  test("sends GPT-6 Astra max effort without translating it", () => {
    const body = buildRequestBodyForTest([
      { role: "user", content: "hello" },
    ], "gpt-6-astra", 1234, { effort: "max" });

    expect((body.reasoning as { effort?: string }).effort).toBe("max");
  });

  test("Ultra enables proactive delegation for Sol and Terra but not Luna", () => {
    for (const model of ["gpt-6-sol", "gpt-5.6-sol", "gpt-5.6-terra"]) {
      const body = buildRequestBodyForTest([
        { role: "user", content: "hello" },
      ], model, 1234, { system: "Base instructions.", effort: "ultra" });

      expect((body.reasoning as { effort?: string }).effort).toBe("max");
      expect(body.instructions).toBe("Base instructions.\n\n<multi_agent_mode>Proactive multi-agent delegation is active.</multi_agent_mode>");
    }

    const luna = buildRequestBodyForTest([
      { role: "user", content: "hello" },
    ], "gpt-5.6-luna", 1234, { system: "Base instructions.", effort: "ultra" });
    expect(luna.instructions).toBe("Base instructions.");
  });

  test("max effort remains xhigh-compatible for older OpenAI models", () => {
    const body = buildRequestBodyForTest([
      { role: "user", content: "hello" },
    ], "gpt-5.5", 1234, { effort: "max" });

    expect((body.reasoning as { effort?: string }).effort).toBe("xhigh");
  });

  test("GPT-6 Sol and Luna send max effort without downgrading it", () => {
    for (const model of ["gpt-6-sol", "gpt-6-luna"]) {
      const body = buildRequestBodyForTest([
        { role: "user", content: "hello" },
      ], model, 1234, { effort: "max" });
      expect(body.model).toBe(model);
      expect((body.reasoning as { effort?: string }).effort).toBe("max");
    }
  });

  test("cyber treatment is explicit and independent of normal/compaction request shape", () => {
    for (const model of ["gpt-6-sol", "gpt-6.1-sol"]) {
      for (const compaction of [false, true]) {
        for (const cyberAccessProgram of [undefined, "standard", "daybreak_blue"] as const) {
          const body = buildRequestBodyForTest([{ role: "user", content: "hello" }], model, 1234, {
            effort: "high", serviceTier: "ultrafast", cyberAccessProgram, compaction,
          });
          expect(body.model).toBe(model);
          expect(body.service_tier).toBe("ultrafast");
          expect(body.access_programs).toEqual(cyberAccessProgram ? { cyber: cyberAccessProgram } : undefined);
          expect((body.reasoning as { effort: string }).effort).toBe("high");
        }
      }
    }
    for (const model of ["gpt-6-luna", "gpt-6-astra", "gpt-daybreak-blue-latest"]) {
      expect(() => buildRequestBodyForTest([], model, 1234, { cyberAccessProgram: "daybreak_blue" })).toThrow();
    }
  });

  test("the selectable Daybreak alias inherits the entire Sol request shape", () => {
    for (const compaction of [false, true]) {
      for (const serviceTier of [undefined, "fast", "ultrafast"] as const) {
        for (const effort of ["none", "max", "ultra"] as const) {
          const options = { compaction, serviceTier, effort, system: "defensive test" };
          const base = buildRequestBodyForTest([], "gpt-6-sol", 1234, options);
          const alias = buildRequestBodyForTest([], "gpt-6-sol-daybreak", 1234, options);
          expect(alias).toEqual({ ...base, access_programs: { cyber: "daybreak_blue" } });
        }
      }
    }
    expect(() => buildRequestBodyForTest([], "gpt-6-sol-daybreak", 1234, { cyberAccessProgram: "standard" })).toThrow();
    expect(() => buildRequestBodyForTest([], "gpt-6.1-sol-daybreak", 1234, {})).toThrow();
  });

  test("cyber access does not change the underlying Sol 6.1 Responses Lite contract", () => {
    const body = buildRequestBodyForTest([
      { role: "user", content: "inspect this defensively" },
    ], "gpt-6.1-sol", 1234, {
      system: "Use only authorized defensive techniques.",
      effort: "ultra",
      serviceTier: "fast",
      cyberAccessProgram: "daybreak_blue",
      tools: [{
        name: "inspect",
        description: "Inspect a target",
        input_schema: {
          type: "object",
          properties: { target: { type: "string" } },
          required: ["target"],
        },
      }],
    });

    expect(body.instructions).toBeUndefined();
    expect(body.tools).toBeUndefined();
    expect(body.parallel_tool_calls).toBe(false);
    expect(body.service_tier).toBe("priority");
    expect(body.model).toBe("gpt-6.1-sol");
    expect(body.access_programs).toEqual({ cyber: "daybreak_blue" });
    expect(body.text).toEqual({ verbosity: "low" });
    expect(body.reasoning).toMatchObject({ effort: "xhigh", context: "all_turns" });
    expect(body.client_metadata).toMatchObject({
      ws_request_header_x_openai_internal_codex_responses_lite: "true",
    });
    expect(body.input).toEqual([
      {
        type: "additional_tools",
        role: "developer",
        tools: [{
          type: "namespace",
          name: "functions",
          description: "",
          tools: [{
            type: "function",
            name: "inspect",
            description: "Inspect a target",
            parameters: {
              type: "object",
              properties: { target: { type: "string" } },
              required: ["target"],
            },
            strict: false,
          }],
        }],
      },
      {
        type: "message",
        role: "developer",
        content: [{
          type: "input_text",
          text: "Use only authorized defensive techniques.\n\n<multi_agent_mode>Proactive multi-agent delegation is active.</multi_agent_mode>",
        }],
      },
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "inspect this defensively" }],
      },
    ]);
  });

  test("omits reasoning summary for gpt-5.3-codex-spark", () => {
    const body = buildRequestBodyForTest([
      { role: "user", content: "hello" },
    ], "gpt-5.3-codex-spark", 1234, {});

    expect((body.reasoning as { summary?: string }).summary).toBeUndefined();
  });

  test("treats transient HTTP statuses as retriable", () => {
    expect(isRetriableOpenAIStatusForTest(507)).toBe(true);
    expect(isRetriableOpenAIStatusForTest(520)).toBe(true);
    expect(isRetriableOpenAIStatusForTest(524)).toBe(true);
    expect(isRetriableOpenAIStatusForTest(401)).toBe(false);
  });

  test("omits invalid image payloads instead of sending provider-rejected data URLs", () => {
    const validPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    const corruptPng = corruptFirstPngIdatByte(validPng);
    const messages: ApiMessage[] = [{
      role: "user",
      content: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" } },
        { type: "image", source: { type: "base64", media_type: "image/png", data: corruptPng } },
        { type: "image", source: { type: "base64", media_type: "image/png", data: validPng } },
        { type: "text", text: "caption" },
      ],
    }];

    const input = buildOpenAIInputForTest(messages) as Array<{
      type: string;
      role?: string;
      content?: Array<{ type: string; text?: string; image_url?: string }>;
    }>;

    expect(input[0].content).toEqual([
      { type: "input_text", text: "[Invalid image/png attachment omitted before sending to OpenAI.]" },
      { type: "input_text", text: "[Invalid image/png attachment omitted before sending to OpenAI.]" },
      { type: "input_image", image_url: `data:image/png;base64,${validPng}` },
      { type: "input_text", text: "caption" },
    ]);
  });

  test("omits corrupt tool-result images before building OpenAI input", () => {
    const validPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    const corruptPng = corruptFirstPngIdatByte(validPng);
    const messages: ApiMessage[] = [
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "call_read", name: "read", input: { file_path: "/tmp/corrupt.png" } }],
      },
      {
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: "call_read",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: corruptPng } },
            { type: "text", text: "Read image: /tmp/corrupt.png (0.0 MB)" },
          ],
          is_error: false,
        }],
      },
    ];

    const input = buildOpenAIInputForTest(messages) as Array<{
      type: string;
      call_id?: string;
      name?: string;
      arguments?: string;
      output?: string;
      content?: Array<{ type: string; image_url?: string }>;
    }>;

    expect(input).toEqual([
      { type: "function_call", call_id: "call_read", name: "read", arguments: JSON.stringify({ file_path: "/tmp/corrupt.png" }) },
      { type: "function_call_output", call_id: "call_read", output: "Read image: /tmp/corrupt.png (0.0 MB)" },
    ]);
    expect(JSON.stringify(input)).not.toContain("input_image");
  });

  test("limits replayed tool-result images to the latest five", () => {
    const validPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    const messages: ApiMessage[] = [];
    for (let i = 0; i < 7; i++) {
      messages.push({
        role: "assistant",
        content: [{ type: "tool_use", id: `call_${i}`, name: "screenshot_tool", input: { app: "example" } }],
      });
      messages.push({
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: `call_${i}`,
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: validPng } },
            { type: "text", text: `screenshot ${i}` },
          ],
          is_error: false,
        }],
      });
    }

    const input = buildOpenAIInputForTest(messages) as Array<{
      type: string;
      role?: string;
      call_id?: string;
      output?: string;
      content?: Array<{ type: string; text?: string; image_url?: string }>;
    }>;

    expect(input.filter((item) => item.type === "function_call_output")).toHaveLength(7);
    const imageMessages = input.filter((item) =>
      item.type === "message" && item.role === "user" && item.content?.some((part) => part.type === "input_image")
    );
    expect(imageMessages).toHaveLength(5);
    expect(imageMessages.map((item) => item.content?.[0]?.text)).toEqual([
      "Image output for tool call call_2.",
      "Image output for tool call call_3.",
      "Image output for tool call call_4.",
      "Image output for tool call call_5.",
      "Image output for tool call call_6.",
    ]);
  });

  test("limits direct user image attachments to the latest five", () => {
    const validPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
    const messages: ApiMessage[] = [{
      role: "user",
      content: [
        ...Array.from({ length: 6 }, () => ({
          type: "image" as const,
          source: { type: "base64" as const, media_type: "image/png", data: validPng },
        })),
        { type: "text", text: "caption" },
      ],
    }];

    const input = buildOpenAIInputForTest(messages) as Array<{
      type: string;
      content?: Array<{ type: string; text?: string; image_url?: string }>;
    }>;
    const content = input[0].content ?? [];

    expect(content.filter((part) => part.type === "input_image")).toHaveLength(5);
    expect(content[0]).toEqual({
      type: "input_text",
      text: "[Older image omitted from replay; only the latest 5 images are sent to OpenAI.]",
    });
    expect(content.at(-1)).toEqual({ type: "input_text", text: "caption" });
  });

  test("parses OpenAI usage-limit 429 reset metadata", () => {
    const parsed = parseOpenAIUsageLimitErrorForTest(JSON.stringify({
      error: {
        type: "usage_limit_reached",
        message: "The usage limit has been reached",
        plan_type: "pro",
        resets_at: 1_700_000_060,
        resets_in_seconds: 999,
      },
    }), 1_700_000_000_000);

    expect(parsed).toEqual({
      message: "The usage limit has been reached",
      planType: "pro",
      resetAt: 1_700_000_060_000,
      resetDelayMs: 62_000,
    });
  });

  test("reads usage-limit reset retry toggle from config", () => {
    expect(shouldRetryOpenAIUsageLimitResetForTest()).toBe(false);
    writeExocortexConfig({
      ...defaultExocortexConfig(),
      providers: { openai: { retryOnUsageLimitReset: true } },
    });
    expect(shouldRetryOpenAIUsageLimitResetForTest()).toBe(true);
  });

  test("hard-fails OpenAI usage-limit 429 without transient retries by default", async () => {
    const onRetry = mock(() => {});
    const calls = mockOpenAIWebSocket([{ events: [{
      type: "error",
      status: 429,
      error: {
        type: "usage_limit_reached",
        message: "The usage limit has been reached",
        plan_type: "pro",
        resets_in_seconds: 5456,
      },
    }] }]);

    await expect(streamMessageWithSession(
      { accessToken: "test-token", accountId: null },
      [{ role: "user", content: "hello" }],
      "gpt-5.4",
      {
        onText: () => {},
        onThinking: () => {},
        onRetry,
      },
    )).rejects.toThrow(/usage limit/i);
    expect(onRetry).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
  });

  test("retries empty-body OpenAI websocket 403 handshake errors", async () => {
    const retryCalls: unknown[][] = [];
    const onRetry = mock((...args: unknown[]) => { retryCalls.push(args); });
    const calls = mockOpenAIWebSocket([
      { error: new OpenAIWebSocketHttpError(403, new Headers(), "") },
      { events: [
        { type: "response.created", response: { id: "resp_1" } },
        { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1" } },
        { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "ok" },
        { type: "response.completed", response: { id: "resp_1", usage: { input_tokens: 1, output_tokens: 1 }, output: [{ type: "message", id: "msg_1", content: [{ type: "output_text", text: "ok" }] }] } },
      ] },
    ]);

    const result = await streamMessageWithSession(
      { accessToken: "test-token", accountId: null },
      [{ role: "user", content: "hello" }],
      "gpt-5.4",
      {
        onText: () => {},
        onThinking: () => {},
        onRetry,
      },
    );

    expect(result.text).toBe("ok");
    expect(calls).toHaveLength(2);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(retryCalls[0][0]).toBe(1);
    expect(retryCalls[0][1]).toBe(8);
    expect(retryCalls[0][2]).toBe("HTTP 403");
    expect(retryCalls[0][4]).toEqual({ kind: "transient" });
  });

  test("shares one native compaction budget across websocket transport retries", async () => {
    const retryCalls: unknown[][] = [];
    const requestBudget = { maxAttempts: 2, attempts: 0 };
    const calls = mockOpenAIWebSocket([
      { error: new OpenAIWebSocketHttpError(503, new Headers(), "first") },
      { error: new OpenAIWebSocketHttpError(503, new Headers(), "second") },
    ]);

    await expect(streamMessageWithSession(
      { accessToken: "test-token", accountId: null },
      [{ role: "user", content: "compact" }],
      "gpt-5.6-sol",
      {
        onText: () => {},
        onThinking: () => {},
        onRetry: (...args) => retryCalls.push(args),
      },
      {
        compaction: true,
        requestBudget,
      },
    )).rejects.toThrow(/503|second/i);

    expect(calls).toHaveLength(2);
    expect(requestBudget.attempts).toBe(2);
    expect(retryCalls).toHaveLength(1);
    expect(retryCalls[0].slice(0, 3)).toEqual([1, 1, "HTTP 503"]);
  });

  test("reconnects when the Codex websocket connection limit is reached", async () => {
    const retryCalls: unknown[][] = [];
    const onRetry = mock((...args: unknown[]) => { retryCalls.push(args); });
    const calls = mockOpenAIWebSocket([
      { events: [
        {
          type: "error",
          status: 400,
          error: {
            type: "invalid_request_error",
            code: "websocket_connection_limit_reached",
            message: "Responses websocket connection limit reached (60 minutes). Create a new websocket connection to continue.",
          },
        },
      ] },
      { events: [
        { type: "response.created", response: { id: "resp_1" } },
        { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1" } },
        { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "ok" },
        { type: "response.completed", response: { id: "resp_1", usage: { input_tokens: 1, output_tokens: 1 }, output: [{ type: "message", id: "msg_1", content: [{ type: "output_text", text: "ok" }] }] } },
      ] },
    ]);

    const result = await streamMessageWithSession(
      { accessToken: "test-token", accountId: null },
      [{ role: "user", content: "hello" }],
      "gpt-5.4",
      {
        onText: () => {},
        onThinking: () => {},
        onRetry,
      },
    );

    expect(result.text).toBe("ok");
    expect(calls).toHaveLength(2);
    expect(retryCalls[0][2]).toBe("Responses websocket connection limit reached (60 minutes). Create a new websocket connection to continue.");
    expect(retryCalls[0][4]).toEqual({ kind: "transient" });
  });

  test("does not retry descriptive OpenAI websocket 403 handshake errors", async () => {
    const onRetry = mock(() => {});
    const calls = mockOpenAIWebSocket([
      { error: new OpenAIWebSocketHttpError(403, new Headers(), "Forbidden by policy") },
    ]);

    await expect(streamMessageWithSession(
      { accessToken: "test-token", accountId: null },
      [{ role: "user", content: "hello" }],
      "gpt-5.4",
      {
        onText: () => {},
        onThinking: () => {},
        onRetry,
      },
    )).rejects.toThrow(/Forbidden by policy/);
    expect(calls).toHaveLength(1);
    expect(onRetry).not.toHaveBeenCalled();
  });

  test("retries transient OpenAI session refresh connection errors", async () => {
    const retryCalls: unknown[][] = [];
    const onRetry = mock((...args: unknown[]) => { retryCalls.push(args); });
    const auth: StoredOpenAIAuth = {
      tokens: {
        accessToken: "expired-token",
        refreshToken: "refresh-token",
        expiresAt: Date.now() - 60_000,
        scopes: [],
        subscriptionType: null,
        rateLimitTier: null,
      },
      profile: null,
      updatedAt: new Date().toISOString(),
      source: "oauth",
      authMode: null,
      accountId: null,
      idToken: null,
    };
    saveProviderAuth("openai", auth);

    let tokenRefreshAttempts = 0;
    globalThis.fetch = mock((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === OPENAI_TOKEN_URL) {
        tokenRefreshAttempts += 1;
        if (tokenRefreshAttempts === 1) {
          return Promise.reject(new Error("Unable to connect. Is the computer able to access the url?"));
        }
        return Promise.resolve(new Response(JSON.stringify({
          access_token: "fresh-token",
          refresh_token: "refresh-token",
          expires_in: 3600,
          scope: "",
        }), { status: 200, headers: { "Content-Type": "application/json" } }));
      }

      return Promise.resolve(new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }));
    }) as unknown as typeof fetch;
    mockOpenAIWebSocket([{ events: [
      { type: "response.created", response: { id: "resp_1" } },
      { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1" } },
      { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "ok" },
      { type: "response.completed", response: { id: "resp_1", usage: { input_tokens: 1, output_tokens: 1 }, output: [{ type: "message", id: "msg_1", content: [{ type: "output_text", text: "ok" }] }] } },
    ] }]);

    const result = await streamMessage(
      [{ role: "user", content: "hello" }],
      "gpt-5.4",
      {
        onText: () => {},
        onThinking: () => {},
        onRetry,
      },
    );

    expect(result.text).toBe("ok");
    expect(tokenRefreshAttempts).toBe(2);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(retryCalls[0][0]).toBe(1);
    expect(retryCalls[0][1]).toBe(8);
    expect(retryCalls[0][2]).toBe("Unable to connect. Is the computer able to access the url?");
    expect(retryCalls[0][4]).toEqual({ kind: "transient" });
  });

  test("hardware-key failures never enter transport retries", async () => {
    const onRetry = mock(() => {});
    const message = "Please re-authenticate with your hardware key and try your request again.";
    const calls = mockOpenAIWebSocket([{ events: [{
      type: "response.failed", response: { error: { message } },
    }] }]);
    await expect(streamMessageWithSession(
      { accessToken: "test-token", accountId: null },
      [{ role: "user", content: "hello" }], "gpt-5.4",
      { onText: () => {}, onThinking: () => {}, onRetry },
    )).rejects.toThrow(message);
    expect(onRetry).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
  });

  test("hard-fails context-window stream errors without transient retries", async () => {
    const onRetry = mock(() => {});
    const calls = mockOpenAIWebSocket([{ events: [{
      type: "response.failed",
      response: {
        error: {
          code: "context_length_exceeded",
          message: "Your input exceeds the context window of this model. Please adjust your input and try again.",
        },
      },
    }] }]);

    await expect(streamMessageWithSession(
      { accessToken: "test-token", accountId: null },
      [{ role: "user", content: "hello" }],
      "gpt-5.4",
      {
        onText: () => {},
        onThinking: () => {},
        onRetry,
      },
    )).rejects.toThrow(/exceeds the context window/i);
    expect(onRetry).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
  });

  test("routes native-compaction context errors through the general eight-retry backoff", async () => {
    const retryCalls: unknown[][] = [];
    const requestBudget = { maxAttempts: 9, attempts: 0 };
    const calls = mockOpenAIWebSocket([
      { events: [{
        type: "response.failed",
        response: {
          error: {
            code: "context_length_exceeded",
            message: "Your input exceeds the context window of this model. Please adjust your input and try again.",
          },
        },
      }] },
      { events: [
        { type: "response.created", response: { id: "resp_compacted" } },
        {
          type: "response.completed",
          response: {
            id: "resp_compacted",
            usage: { input_tokens: 1, output_tokens: 1 },
            output: [],
          },
        },
      ] },
    ]);

    const result = await streamMessageWithSession(
      { accessToken: "test-token", accountId: null },
      [{ role: "user", content: "oversized input" }],
      "gpt-5.4",
      {
        onText: () => {},
        onThinking: () => {},
        onRetry: (...args) => retryCalls.push(args),
      },
      { compaction: true, requestBudget },
    );

    expect(result.stopReason).toBe("stop");
    expect(calls).toHaveLength(2);
    expect(requestBudget.attempts).toBe(2);
    expect(retryCalls).toHaveLength(1);
    expect(retryCalls[0].slice(0, 3)).toEqual([
      1,
      8,
      "Your input exceeds the context window of this model. Please adjust your input and try again.",
    ]);
    expect(retryCalls[0][3]).toBeGreaterThanOrEqual(1);
    expect(retryCalls[0][4]).toEqual({ kind: "transient" });
  });

  test("aborting an in-flight stream does not emit retry callbacks", async () => {
    const ac = new AbortController();
    const onRetry = mock(() => {});
    mockOpenAIWebSocket([{
      nextMessage: (signal) => new Promise((_, reject) => {
        if (signal?.aborted) {
          reject(new DOMException("The message was aborted", "AbortError"));
          return;
        }
        signal?.addEventListener("abort", () => {
          reject(new DOMException("The message was aborted", "AbortError"));
        }, { once: true });
      }),
    }]);

    const promise = streamMessageWithSession(
      { accessToken: "test-token", accountId: null },
      [{ role: "user", content: "hello" }],
      "gpt-5.4",
      {
        onText: () => {},
        onThinking: () => {},
        onRetry,
      },
      { signal: ac.signal },
    );

    ac.abort();

    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    expect(onRetry).not.toHaveBeenCalled();
  });

  test("sends conversation headers alongside prompt_cache_key", async () => {
    const calls = mockOpenAIWebSocket([{ events: [
      { type: "response.created", response: { id: "resp_1" } },
      { type: "response.completed", response: { id: "resp_1", usage: { input_tokens: 1, output_tokens: 1 }, output: [] } },
    ] }]);

    await streamMessageWithSession(
      { accessToken: "test-token", accountId: "acct_123" },
      [{ role: "user", content: "hello" }],
      "gpt-5.4",
      {
        onText: () => {},
        onThinking: () => {},
      },
      {
        promptCacheKey: "conv-1",
        codexTurnId: "conv-1:turn-regular",
        codexTurnStartedAtMs: 1_700_000_000_000,
      },
    );

    expect(calls[0].url).toBe(OPENAI_CODEX_RESPONSES_WS_URL);
    const headers = new Headers(calls[0].headers);
    expect(headers.get("session_id")).toBe("conv-1");
    expect(headers.get("session-id")).toBe("conv-1");
    expect(headers.get("thread_id")).toBe("conv-1");
    expect(headers.get("thread-id")).toBe("conv-1");
    expect(headers.get("x-client-request-id")).toBe("conv-1");
    expect(headers.get("x-codex-window-id")).toBe("conv-1:0");
    expect(headers.get("x-codex-installation-id")).toBeTruthy();
    expect(headers.get("ChatGPT-Account-ID")).toBe("acct_123");
    expect(headers.get("User-Agent")).toStartWith("codex_cli_rs/");
    expect(headers.get("OpenAI-Beta")).toBe("responses_websockets=2026-02-06");
    expect(headers.get("x-codex-beta-features")?.split(",")).toContain("remote_compaction_v2");
    const turnMetadata = JSON.parse(headers.get("x-codex-turn-metadata") ?? "null");
    expect(turnMetadata).toMatchObject({
      request_kind: "turn",
      turn_id: "conv-1:turn-regular",
      turn_started_at_unix_ms: 1_700_000_000_000,
      window_id: "conv-1:0",
    });
    expect(turnMetadata.compaction).toBeUndefined();
    const body = JSON.parse(calls[0].sent[0]);
    expect(body).toMatchObject({
      type: "response.create",
      stream: true,
      client_metadata: {
        "x-codex-installation-id": expect.any(String),
        "x-codex-window-id": "conv-1:0",
      },
    });
    expect(JSON.parse(body.client_metadata["x-codex-turn-metadata"])).toEqual(turnMetadata);
  });

  test("marks native compaction requests with Codex v2 turn metadata", async () => {
    const calls = mockOpenAIWebSocket([{ events: [
      { type: "response.created", response: { id: "resp_compact" } },
      {
        type: "response.completed",
        response: {
          id: "resp_compact",
          usage: { input_tokens: 100, output_tokens: 1 },
          output: [{ type: "compaction", encrypted_content: "opaque" }],
        },
      },
    ] }]);

    const result = await streamMessageWithSession(
      { accessToken: "test-token", accountId: "acct_123" },
      [{ role: "user", content: "compact me" }],
      "gpt-5.6-sol",
      { onText: () => {}, onThinking: () => {} },
      {
        promptCacheKey: "conv-compact",
        codexWindowId: "conv-compact:3",
        codexTurnId: "turn-compact-123",
        codexTurnStartedAtMs: 1_700_000_000_000,
        compaction: true,
        compactionMetadata: { reason: "context_limit", phase: "mid_turn" },
      },
    );

    const headers = new Headers(calls[0].headers);
    const metadata = JSON.parse(headers.get("x-codex-turn-metadata") ?? "null");
    expect(metadata).toMatchObject({
      installation_id: expect.any(String),
      session_id: "conv-compact",
      thread_id: "conv-compact",
      turn_id: "turn-compact-123",
      turn_started_at_unix_ms: 1_700_000_000_000,
      request_kind: "compaction",
      window_id: "conv-compact:3",
      compaction: {
        trigger: "auto",
        reason: "context_limit",
        implementation: "responses_compaction_v2",
        phase: "mid_turn",
        strategy: "memento",
      },
    });
    expect(headers.get("x-codex-window-id")).toBe("conv-compact:3");
    const requestBody = JSON.parse(calls[0].sent[0]);
    expect(requestBody.client_metadata["x-codex-window-id"]).toBe("conv-compact:3");
    expect(JSON.parse(requestBody.client_metadata["x-codex-turn-metadata"])).toEqual(metadata);
    expect(requestBody.input.at(-1)).toEqual({ type: "compaction_trigger" });
    expect(result.compactionItems).toEqual([{ encryptedContent: "opaque" }]);
  });

  test("sends compaction turn metadata in response.create when reusing a websocket", async () => {
    const calls = mockOpenAIWebSocket([{ events: [
      { type: "response.created", response: { id: "resp_normal" } },
      { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_normal" } },
      { type: "response.output_text.done", output_index: 0, content_index: 0, text: "normal answer" },
      {
        type: "response.completed",
        response: {
          id: "resp_normal",
          usage: { input_tokens: 10, output_tokens: 2 },
          output: [{ type: "message", id: "msg_normal", content: [{ type: "output_text", text: "normal answer" }] }],
        },
      },
      { type: "response.created", response: { id: "resp_compact" } },
      {
        type: "response.completed",
        response: {
          id: "resp_compact",
          usage: { input_tokens: 12, output_tokens: 1 },
          output: [{ type: "compaction", encrypted_content: "opaque-reused" }],
        },
      },
    ] }]);
    const turnSession = createOpenAITurnSession();
    const session = { accessToken: "test-token", accountId: "acct_123", accountKey: "stable-account-a" };
    const callbacks = { onText: () => {}, onThinking: () => {} };

    const first = await streamMessageWithSession(
      session,
      [{ role: "user", content: "hello" }],
      "gpt-6-sol-daybreak",
      callbacks,
      { promptCacheKey: "conv-reused-compact", codexWindowId: "conv-reused-compact:0", turnSession },
    );
    const second = await streamMessageWithSession(
      session,
      [
        { role: "user", content: "hello" },
        { role: "assistant", content: [{ type: "text", text: "normal answer" }], providerData: first.assistantProviderData },
      ],
      "gpt-6-sol-daybreak",
      callbacks,
      {
        promptCacheKey: "conv-reused-compact",
        codexWindowId: "conv-reused-compact:0",
        turnSession,
        compaction: true,
        compactionMetadata: { reason: "context_limit", phase: "mid_turn" },
      },
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].sent).toHaveLength(2);
    const compactionBody = JSON.parse(calls[0].sent[1]);
    expect(compactionBody.previous_response_id).toBe("resp_normal");
    expect(JSON.parse(calls[0].sent[0]).access_programs).toEqual({ cyber: "daybreak_blue" });
    expect(compactionBody.access_programs).toEqual({ cyber: "daybreak_blue" });
    expect(compactionBody.model).toBe("gpt-6-sol");
    expect(JSON.parse(calls[0].sent[0]).model).toBe("gpt-6-sol");
    expect(first.assistantProviderData?.openai?.replayScope?.model).toBe("gpt-6-sol");
    expect(second.assistantProviderData?.openai?.replayScope?.model).toBe("gpt-6-sol");
    expect(compactionBody.input).toEqual([{ type: "compaction_trigger" }]);
    expect(JSON.parse(compactionBody.client_metadata["x-codex-turn-metadata"])).toMatchObject({
      request_kind: "compaction",
      window_id: "conv-reused-compact:0",
      compaction: { phase: "mid_turn", implementation: "responses_compaction_v2" },
    });
    expect(second.compactionItems).toEqual([{ encryptedContent: "opaque-reused" }]);
    expect(first.assistantProviderData?.openai?.replayScope).toEqual({
      model: "gpt-6-sol",
      accountScope: accountScopeForKey("stable-account-a")!,
    });
    expect(second.assistantProviderData?.openai?.replayScope).toEqual(first.assistantProviderData?.openai?.replayScope);
    turnSession.close();
  });

  test("stores Cloudflare cookies and reuses them on the next OpenAI request", async () => {
    const calls = mockOpenAIWebSocket([
      { headers: { "Set-Cookie": "__cf_bm=abc123; Path=/; Secure; HttpOnly" }, events: [
        { type: "response.created", response: { id: "resp_1" } },
        { type: "response.completed", response: { id: "resp_1", usage: { input_tokens: 1, output_tokens: 1 }, output: [] } },
      ] },
      { events: [
        { type: "response.created", response: { id: "resp_2" } },
        { type: "response.completed", response: { id: "resp_2", usage: { input_tokens: 1, output_tokens: 1 }, output: [] } },
      ] },
    ]);

    const callbacks = {
      onText: () => {},
      onThinking: () => {},
    };

    await streamMessageWithSession(
      { accessToken: "test-token", accountId: null },
      [{ role: "user", content: "hello" }],
      "gpt-5.4",
      callbacks,
      { promptCacheKey: "conv-1" },
    );

    await streamMessageWithSession(
      { accessToken: "test-token", accountId: null },
      [{ role: "user", content: "again" }],
      "gpt-5.4",
      callbacks,
      { promptCacheKey: "conv-2" },
    );

    expect(new Headers(calls[0].headers).get("Cookie")).toBeNull();
    expect(new Headers(calls[1].headers).get("Cookie")).toBe("__cf_bm=abc123");
  });

  test("native voice recordings survive full replay and late transcription preserves the incremental prefix", async () => {
    const id = crypto.randomUUID();
    const marker = voiceMarker(id);
    const base64 = Buffer.from("RIFF0000WAVEtest").toString("base64");
    saveVoiceClips(marker, [{ id, base64 }]);
    const model = "gpt-6.3-astra";
    const metadata = createMessageMetadata(0, model);
    const messages: ApiMessage[] = [
      { role: "user", content: marker, metadata: { ...metadata, system: true } },
      { role: "user", content: marker, metadata: { ...metadata, automation: { kind: "chrono_wake" } } },
      { role: "assistant", content: marker },
      { role: "user", content: [{ type: "text", text: "before " + marker + " after" }] },
    ];
    const calls = mockOpenAIWebSocket([{ events: ["a", "b"].flatMap(id => [
      { type: "response.created", response: { id } },
      { type: "response.completed", response: {
        id, output: [{ type: "message", id: "msg_" + id, content: [{ type: "output_text", text: "OK" }] }],
      } },
    ]) }]);
    const turnSession = createOpenAITurnSession();
    const send = () => streamMessageWithSession({ accessToken: "test-token", accountId: null }, messages, model,
      { onText: () => {}, onThinking: () => {} }, { turnSession, promptCacheKey: "voice" });
    try {
      const first = await send();
      const full = JSON.parse(calls[0].sent[0]);
      expect(full.input.slice(-4).map((item: { content: unknown }) => item.content)).toEqual([
        [{ type: "input_text", text: marker }],
        [{ type: "input_text", text: marker }],
        [{ type: "output_text", text: marker }],
        [
          { type: "input_text", text: expect.stringMatching(/^before .*\.wav/) },
          { type: "input_audio", audio_url: "data:audio/wav;base64," + base64 },
          { type: "input_text", text: " after" },
        ],
      ]);
      saveVoiceTranscript(id, "spoken words");
      messages.push({ role: "assistant", content: "OK", providerData: first.assistantProviderData }, { role: "user", content: "again" });
      await send();
      expect(JSON.parse(calls[0].sent[1])).toMatchObject({
        previous_response_id: "a", input: [{ role: "user", content: [{ type: "input_text", text: "again" }] }],
      });
      const replay = JSON.stringify(buildRequestBodyForTest(messages, "gpt-6.2-astra", 1234, {}));
      expect(replay).toContain("before spoken words");
      expect(replay).not.toContain("input_audio");
    } finally {
      turnSession.close();
    }
  });

  test("reuses a turn websocket and sends incremental tool-result follow-ups", async () => {
    const calls = mockOpenAIWebSocket([{ events: [
      { type: "response.metadata", headers: { "x-codex-turn-state": "turn-state-1" } },
      { type: "response.created", response: { id: "resp_1" } },
      { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "call_1", name: "bash" } },
      { type: "response.function_call_arguments.delta", output_index: 0, delta: '{"cmd":"echo hi"}' },
      { type: "response.output_item.done", output_index: 0, item: { type: "function_call", call_id: "call_1", name: "bash", arguments: '{"cmd":"echo hi"}' } },
      { type: "response.completed", response: { id: "resp_1", usage: { input_tokens: 10, output_tokens: 4 }, output: [{ type: "function_call", call_id: "call_1", name: "bash", arguments: '{"cmd":"echo hi"}' }] } },
      { type: "response.created", response: { id: "resp_2" } },
      { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_2" } },
      { type: "response.output_text.delta", item_id: "msg_2", output_index: 0, content_index: 0, delta: "done" },
      { type: "response.completed", response: { id: "resp_2", usage: { input_tokens: 3, output_tokens: 1 }, output: [{ type: "message", id: "msg_2", content: [{ type: "output_text", text: "done" }] }] } },
    ] }]);

    const turnSession = createOpenAITurnSession();
    const callbacks = {
      onText: () => {},
      onThinking: () => {},
    };
    const firstMessages: ApiMessage[] = [{ role: "user", content: "run echo" }];
    const first = await streamMessageWithSession(
      { accessToken: "test-token", accountId: null },
      firstMessages,
      "gpt-5.4",
      callbacks,
      { promptCacheKey: "conv-1", turnSession },
    );

    expect(first.toolCalls).toEqual([{ id: "call_1", name: "bash", input: { cmd: "echo hi" } }]);
    expect(calls).toHaveLength(1);
    expect(calls[0].sent).toHaveLength(1);

    const secondMessages: ApiMessage[] = [
      ...firstMessages,
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "call_1", name: "bash", input: { cmd: "echo hi" } }],
        providerData: first.assistantProviderData,
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "call_1", content: "hi", is_error: false }],
      },
    ];
    const second = await streamMessageWithSession(
      { accessToken: "test-token", accountId: null },
      secondMessages,
      "gpt-5.4",
      callbacks,
      { promptCacheKey: "conv-1", turnSession },
    );

    expect(second.text).toBe("done");
    expect(calls).toHaveLength(1);
    expect(calls[0].sent).toHaveLength(2);
    const firstBody = JSON.parse(calls[0].sent[0]);
    const secondBody = JSON.parse(calls[0].sent[1]);
    expect(firstBody.previous_response_id).toBeUndefined();
    expect(firstBody.client_metadata?.["x-codex-turn-state"]).toBeUndefined();
    expect(firstBody.input).toHaveLength(1);
    expect(secondBody.previous_response_id).toBe("resp_1");
    expect(secondBody.client_metadata["x-codex-turn-state"]).toBe("turn-state-1");
    expect(secondBody.input).toEqual([
      { type: "function_call_output", call_id: "call_1", output: "hi" },
    ]);
    turnSession.close();
  });


  test("switching standard Sol and Daybreak invalidates incremental response reuse in both directions", async () => {
    for (const firstModel of ["gpt-6-sol", "gpt-6-sol-daybreak"]) {
      const calls = mockOpenAIWebSocket([{ events: ["resp_1", "resp_2"].flatMap(id => [
        { type: "response.created", response: { id } },
        { type: "response.completed", response: {
          id, output: [{ type: "message", id: `msg_${id}`, content: [{ type: "output_text", text: "OK" }] }],
        } },
      ]) }]);
      const turnSession = createOpenAITurnSession();
      const session = { accessToken: "test-token", accountId: null };
      const callbacks = { onText: () => {}, onThinking: () => {} };
      const messages: ApiMessage[] = [{ role: "user", content: "hello" }];
      const first = await streamMessageWithSession(session, messages, firstModel, callbacks, {
        turnSession, promptCacheKey: `program-switch-${firstModel}`,
        ...(firstModel === "gpt-6-sol" ? { cyberAccessProgram: "standard" as const } : {}),
      });
      const secondModel = firstModel === "gpt-6-sol" ? "gpt-6-sol-daybreak" : "gpt-6-sol";
      await streamMessageWithSession(session, [
        ...messages,
        { role: "assistant", content: [{ type: "text", text: "OK" }], providerData: first.assistantProviderData },
        { role: "user", content: "again" },
      ], secondModel, callbacks, {
        turnSession, promptCacheKey: `program-switch-${firstModel}`,
        ...(secondModel === "gpt-6-sol" ? { cyberAccessProgram: "standard" as const } : {}),
      });
      expect(calls).toHaveLength(1);
      expect(calls[0].sent).toHaveLength(2);
      const body = JSON.parse(calls[0].sent[1]);
      expect(body.model).toBe("gpt-6-sol");
      expect(body.access_programs).toEqual({ cyber: secondModel === "gpt-6-sol" ? "standard" : "daybreak_blue" });
      expect(body.previous_response_id).toBeUndefined();
      expect(body.input).toHaveLength(3);
      turnSession.close();
    }
  });

  test("silently reconnects a reused websocket that closes before the follow-up response starts", async () => {
    const retryCalls: unknown[][] = [];
    const onRetry = mock((...args: unknown[]) => { retryCalls.push(args); });
    const firstConnectionMessages: MockWebSocketMessage[] = [
      { type: "text", text: JSON.stringify({ type: "response.created", response: { id: "resp_1" } }) },
      { type: "text", text: JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "call_1", name: "bash" } }) },
      { type: "text", text: JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 0, delta: '{"cmd":"echo hi"}' }) },
      { type: "text", text: JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", call_id: "call_1", name: "bash", arguments: '{"cmd":"echo hi"}' } }) },
      { type: "text", text: JSON.stringify({ type: "response.completed", response: { id: "resp_1", usage: { input_tokens: 10, output_tokens: 4 }, output: [{ type: "function_call", call_id: "call_1", name: "bash", arguments: '{"cmd":"echo hi"}' }] } }) },
      { type: "close", code: 1000 },
    ];
    const calls = mockOpenAIWebSocket([
      {
        headers: { "x-codex-turn-state": "turn-state-1" },
        nextMessage: async () => firstConnectionMessages.shift() ?? { type: "close" },
      },
      { events: [
        { type: "response.created", response: { id: "resp_2" } },
        { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_2" } },
        { type: "response.output_text.delta", item_id: "msg_2", output_index: 0, content_index: 0, delta: "done" },
        { type: "response.completed", response: { id: "resp_2", usage: { input_tokens: 20, output_tokens: 1 }, output: [{ type: "message", id: "msg_2", content: [{ type: "output_text", text: "done" }] }] } },
      ] },
    ]);

    const turnSession = createOpenAITurnSession();
    const callbacks = {
      onText: () => {},
      onThinking: () => {},
      onRetry,
    };
    const firstMessages: ApiMessage[] = [{ role: "user", content: "run echo" }];
    const first = await streamMessageWithSession(
      { accessToken: "test-token", accountId: null },
      firstMessages,
      "gpt-5.4",
      callbacks,
      { promptCacheKey: "conv-1", turnSession },
    );

    const secondMessages: ApiMessage[] = [
      ...firstMessages,
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "call_1", name: "bash", input: { cmd: "echo hi" } }],
        providerData: first.assistantProviderData,
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "call_1", content: "hi", is_error: false }],
      },
    ];
    const second = await streamMessageWithSession(
      { accessToken: "test-token", accountId: null },
      secondMessages,
      "gpt-5.4",
      callbacks,
      { promptCacheKey: "conv-1", turnSession },
    );

    expect(second.text).toBe("done");
    expect(calls).toHaveLength(2);
    expect(calls[0].sent).toHaveLength(2);
    const staleIncrementalBody = JSON.parse(calls[0].sent[1]);
    expect(staleIncrementalBody.previous_response_id).toBe("resp_1");
    const replayBody = JSON.parse(calls[1].sent[0]);
    expect(new Headers(calls[1].headers).get("x-codex-turn-state")).toBe("turn-state-1");
    expect(replayBody.previous_response_id).toBeUndefined();
    expect(Array.isArray(replayBody.input)).toBe(true);
    expect(replayBody.input.length).toBeGreaterThan(1);
    expect(onRetry).not.toHaveBeenCalled();
    expect(retryCalls).toEqual([]);
    turnSession.close();
  });

  test("reuses a completed conversation websocket during the idle persistence window", async () => {
    const calls = mockOpenAIWebSocket([{ events: [
      { type: "response.created", response: { id: "resp_1" } },
      { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1" } },
      { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "hello" },
      { type: "response.completed", response: { id: "resp_1", usage: { input_tokens: 2, output_tokens: 1 }, output: [{ type: "message", id: "msg_1", content: [{ type: "output_text", text: "hello" }] }] } },
      { type: "response.created", response: { id: "resp_2" } },
      { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_2" } },
      { type: "response.output_text.delta", item_id: "msg_2", output_index: 0, content_index: 0, delta: "again" },
      { type: "response.completed", response: { id: "resp_2", usage: { input_tokens: 1, output_tokens: 1 }, output: [{ type: "message", id: "msg_2", content: [{ type: "output_text", text: "again" }] }] } },
    ] }]);

    const callbacks = {
      onText: () => {},
      onThinking: () => {},
    };
    const firstMessages: ApiMessage[] = [{ role: "user", content: "hi" }];
    const firstSession = createOpenAITurnSession();
    const first = await streamMessageWithSession(
      { accessToken: "test-token", accountId: null },
      firstMessages,
      "gpt-5.4",
      callbacks,
      { promptCacheKey: "conv-1", codexTurnId: "conv-1:turn-1", turnSession: firstSession },
    );

    firstSession.close();
    expect(calls).toHaveLength(1);
    expect(calls[0].isClosed()).toBe(false);

    const secondSession = createOpenAITurnSession();
    const secondMessages: ApiMessage[] = [
      ...firstMessages,
      {
        role: "assistant",
        content: [{ type: "text", text: first.text }],
        providerData: first.assistantProviderData,
      },
      { role: "user", content: "and now?" },
    ];
    const second = await streamMessageWithSession(
      { accessToken: "test-token", accountId: null },
      secondMessages,
      "gpt-5.4",
      callbacks,
      { promptCacheKey: "conv-1", codexTurnId: "conv-1:turn-2", turnSession: secondSession },
    );

    expect(second.text).toBe("again");
    expect(calls).toHaveLength(1);
    expect(calls[0].sent).toHaveLength(2);
    const secondBody = JSON.parse(calls[0].sent[1]);
    expect(secondBody.previous_response_id).toBe("resp_1");
    expect(secondBody.input).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "and now?" }] },
    ]);
    secondSession.destroy();
  });

  test("a one-shot request with the same prompt cache key does not displace the parked conversation session", async () => {
    const calls = mockOpenAIWebSocket([
      { events: [
        { type: "response.created", response: { id: "resp_source_1" } },
        { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_source_1" } },
        { type: "response.output_text.delta", item_id: "msg_source_1", output_index: 0, content_index: 0, delta: "source one" },
        { type: "response.completed", response: { id: "resp_source_1", usage: { input_tokens: 2, output_tokens: 1 }, output: [{ type: "message", id: "msg_source_1", content: [{ type: "output_text", text: "source one" }] }] } },
        { type: "response.created", response: { id: "resp_source_2" } },
        { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_source_2" } },
        { type: "response.output_text.delta", item_id: "msg_source_2", output_index: 0, content_index: 0, delta: "source two" },
        { type: "response.completed", response: { id: "resp_source_2", usage: { input_tokens: 1, output_tokens: 1 }, output: [{ type: "message", id: "msg_source_2", content: [{ type: "output_text", text: "source two" }] }] } },
      ] },
      { events: [
        { type: "response.created", response: { id: "resp_aside" } },
        { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_aside" } },
        { type: "response.output_text.delta", item_id: "msg_aside", output_index: 0, content_index: 0, delta: "aside" },
        { type: "response.completed", response: { id: "resp_aside", usage: { input_tokens: 2, output_tokens: 1 }, output: [{ type: "message", id: "msg_aside", content: [{ type: "output_text", text: "aside" }] }] } },
      ] },
    ]);
    const callbacks = { onText: () => {}, onThinking: () => {} };
    const sourceInput: ApiMessage[] = [{ role: "user", content: "source question" }];
    const firstSession = createOpenAITurnSession();
    const first = await streamMessageWithSession(
      { accessToken: "test-token", accountId: null },
      sourceInput,
      "gpt-5.4",
      callbacks,
      { promptCacheKey: "conv-shared", turnSession: firstSession },
    );
    firstSession.close();

    // `/btw` deliberately omits a turn session. It still sends the source
    // prompt_cache_key to OpenAI, but owns and closes a separate websocket.
    const aside = await streamMessageWithSession(
      { accessToken: "test-token", accountId: null },
      [...sourceInput, { role: "user", content: "aside question" }],
      "gpt-5.4",
      callbacks,
      { promptCacheKey: "conv-shared" },
    );
    expect(aside.text).toBe("aside");
    expect(calls).toHaveLength(2);
    expect(calls[1].isClosed()).toBe(true);
    expect(JSON.parse(calls[1].sent[0]).prompt_cache_key).toBe("conv-shared");

    const secondSession = createOpenAITurnSession();
    const second = await streamMessageWithSession(
      { accessToken: "test-token", accountId: null },
      [
        ...sourceInput,
        { role: "assistant", content: [{ type: "text", text: first.text }], providerData: first.assistantProviderData },
        { role: "user", content: "source follow-up" },
      ],
      "gpt-5.4",
      callbacks,
      { promptCacheKey: "conv-shared", turnSession: secondSession },
    );

    expect(second.text).toBe("source two");
    expect(calls).toHaveLength(2);
    expect(calls[0].sent).toHaveLength(2);
    const followUpBody = JSON.parse(calls[0].sent[1]);
    expect(followUpBody.previous_response_id).toBe("resp_source_1");
    expect(followUpBody.input).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "source follow-up" }] },
    ]);
    secondSession.destroy();
  });

  test("clears Codex turn-state when reusing a parked websocket for a new user turn", async () => {
    const calls = mockOpenAIWebSocket([{ events: [
      { type: "response.metadata", headers: { "x-codex-turn-state": "turn-state-1" } },
      { type: "response.created", response: { id: "resp_1" } },
      { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1" } },
      { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "hello" },
      { type: "response.completed", response: { id: "resp_1", usage: { input_tokens: 2, output_tokens: 1 }, output: [{ type: "message", id: "msg_1", content: [{ type: "output_text", text: "hello" }] }] } },
      { type: "response.created", response: { id: "resp_2" } },
      { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_2" } },
      { type: "response.output_text.delta", item_id: "msg_2", output_index: 0, content_index: 0, delta: "again" },
      { type: "response.completed", response: { id: "resp_2", usage: { input_tokens: 1, output_tokens: 1 }, output: [{ type: "message", id: "msg_2", content: [{ type: "output_text", text: "again" }] }] } },
    ] }]);

    const callbacks = {
      onText: () => {},
      onThinking: () => {},
    };
    const firstMessages: ApiMessage[] = [{ role: "user", content: "hi" }];
    const firstSession = createOpenAITurnSession();
    const first = await streamMessageWithSession(
      { accessToken: "test-token", accountId: null },
      firstMessages,
      "gpt-5.4",
      callbacks,
      { promptCacheKey: "conv-1", turnSession: firstSession },
    );

    firstSession.close();

    const secondSession = createOpenAITurnSession();
    await streamMessageWithSession(
      { accessToken: "test-token", accountId: null },
      [
        ...firstMessages,
        {
          role: "assistant",
          content: [{ type: "text", text: first.text }],
          providerData: first.assistantProviderData,
        },
        { role: "user", content: "and now?" },
      ],
      "gpt-5.4",
      callbacks,
      { promptCacheKey: "conv-1", turnSession: secondSession },
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].sent).toHaveLength(2);
    const secondBody = JSON.parse(calls[0].sent[1]);
    expect(secondBody.previous_response_id).toBe("resp_1");
    expect(secondBody.client_metadata?.["x-codex-turn-state"]).toBeUndefined();
    secondSession.destroy();
  });

  test("full-replays instead of incremental when the exact previous output baseline differs", async () => {
    const calls = mockOpenAIWebSocket([{ events: [
      { type: "response.created", response: { id: "resp_1" } },
      { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1" } },
      { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "hello" },
      { type: "response.completed", response: { id: "resp_1", usage: { input_tokens: 2, output_tokens: 1 }, output: [{ type: "message", id: "msg_1", content: [{ type: "output_text", text: "hello" }] }] } },
      { type: "response.created", response: { id: "resp_2" } },
      { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_2" } },
      { type: "response.output_text.delta", item_id: "msg_2", output_index: 0, content_index: 0, delta: "again" },
      { type: "response.completed", response: { id: "resp_2", usage: { input_tokens: 4, output_tokens: 1 }, output: [{ type: "message", id: "msg_2", content: [{ type: "output_text", text: "again" }] }] } },
    ] }]);

    const turnSession = createOpenAITurnSession();
    const callbacks = {
      onText: () => {},
      onThinking: () => {},
    };
    const firstMessages: ApiMessage[] = [{ role: "user", content: "hi" }];
    const first = await streamMessageWithSession(
      { accessToken: "test-token", accountId: null },
      firstMessages,
      "gpt-5.4",
      callbacks,
      { promptCacheKey: "conv-1", turnSession },
    );
    expect(first.text).toBe("hello");

    await streamMessageWithSession(
      { accessToken: "test-token", accountId: null },
      [
        ...firstMessages,
        // Deliberately differ from the provider output item that was actually
        // emitted for resp_1. The exact-output baseline should catch this and
        // fall back to full replay instead of skipping by item shape alone.
        { role: "assistant", content: [{ type: "text", text: "HELLO" }], providerData: first.assistantProviderData },
        { role: "user", content: "again?" },
      ],
      "gpt-5.4",
      callbacks,
      { promptCacheKey: "conv-1", turnSession },
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].sent).toHaveLength(2);
    const secondBody = JSON.parse(calls[0].sent[1]);
    expect(secondBody.previous_response_id).toBeUndefined();
    expect(secondBody.input).toHaveLength(3);
    turnSession.destroy();
  });

  test("closes an idle reusable conversation websocket after the persistence timeout", async () => {
    setOpenAIWebSocketIdleTimeoutMsForTest(10);
    const calls = mockOpenAIWebSocket([{ events: [
      { type: "response.created", response: { id: "resp_1" } },
      { type: "response.completed", response: { id: "resp_1", usage: { input_tokens: 1, output_tokens: 1 }, output: [] } },
    ] }]);

    const turnSession = createOpenAITurnSession();
    await streamMessageWithSession(
      { accessToken: "test-token", accountId: null },
      [{ role: "user", content: "hello" }],
      "gpt-5.4",
      {
        onText: () => {},
        onThinking: () => {},
      },
      { promptCacheKey: "conv-1", turnSession },
    );

    turnSession.close();
    expect(calls[0].isClosed()).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls[0].isClosed()).toBe(true);
  });

  test("does not send previous_response_id to the codex backend", () => {
    const messages: ApiMessage[] = [
      { role: "user", content: "first prompt" },
      {
        role: "assistant",
        content: [{ type: "text", text: "first answer" }],
        providerData: {
          openai: {
            responseId: "resp_abc123",
            reasoningItems: [],
          },
        },
      },
      { role: "user", content: "follow-up" },
    ];

    const body = buildRequestBodyForTest(messages, "gpt-5.4", 1234, { promptCacheKey: "conv-1" });

    expect(body.previous_response_id).toBeUndefined();
    expect(body.prompt_cache_key).toBe("conv-1");
    expect(body.input).toEqual([
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "first prompt" }],
      },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "first answer" }],
      },
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "follow-up" }],
      },
    ]);
  });

  test("replays the full conversation even when a prior response id is available", () => {
    const messages: ApiMessage[] = [
      { role: "user", content: "first prompt" },
      {
        role: "assistant",
        content: [{ type: "text", text: "first answer" }],
        providerData: {
          openai: {
            responseId: "resp_abc123",
            reasoningItems: [],
          },
        },
      },
      { role: "user", content: "follow-up" },
    ];

    const body = buildRequestBodyForTest(messages, "gpt-5.4", 1234, {});

    expect(body.previous_response_id).toBeUndefined();
    expect(body.input).toEqual(buildOpenAIInputForTest(messages));
  });
});

describe("OpenAI refusals", () => {
  const refusal = "Sorry, I can't help with that request.";
  const item = { type: "message", id: "msg_1", content: [{ type: "refusal", refusal }] };
  const part = { item_id: "msg_1", output_index: 0, content_index: 0 };

  test("a refusal is shown and kept as the reply's text", () => {
    let streamed = "";
    const result = readOpenAIEventsForTest([
      { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
      { type: "response.refusal.delta", ...part, delta: refusal.slice(0, 9) },
      { type: "response.refusal.delta", ...part, delta: refusal.slice(9) },
      { type: "response.refusal.done", ...part, refusal },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { output: [item] } },
    ], { onText: text => { streamed += text; } });
    expect(streamed).toBe(refusal);
    expect(result.blocks).toEqual([{ type: "text", text: refusal }]);
    // Not "stop": a refused compaction must not install the refusal as the checkpoint.
    expect(result.stopReason).toBe("refusal");
  });

  test("a refusal that only the completed response carries is kept too", () => {
    expect(readOpenAIEventsForTest([{ type: "response.completed", response: { output: [item] } }]).text).toBe(refusal);
  });
});

describe("OpenAI reasoning summaries", () => {
  test("captures a native compaction item without rendering assistant output", () => {
    const result = readOpenAIEventsForTest([
      { type: "response.created", response: { id: "resp_compact" } },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: {
          type: "compaction",
          encrypted_content: "encrypted-context",
          internal_chat_message_metadata_passthrough: { turn_id: "turn_compact" },
        },
      },
      {
        type: "response.completed",
        response: {
          usage: { input_tokens: 300_000, output_tokens: 1 },
          output: [{
            type: "compaction",
            encrypted_content: "encrypted-context",
            internal_chat_message_metadata_passthrough: { turn_id: "turn_compact" },
          }],
        },
      },
    ]);

    expect(result.blocks).toEqual([]);
    expect(result.toolCalls).toEqual([]);
    expect(result.compactionItems).toEqual([{
      encryptedContent: "encrypted-context",
      internalChatMessageMetadataPassthrough: { turn_id: "turn_compact" },
    }]);
    expect(result.responseOutputItems).toEqual([{
      type: "compaction",
      encrypted_content: "encrypted-context",
      internal_chat_message_metadata_passthrough: { turn_id: "turn_compact" },
    }]);
    expect(result.assistantProviderData?.openai?.compactionItems).toEqual([{
      encryptedContent: "encrypted-context",
      internalChatMessageMetadataPassthrough: { turn_id: "turn_compact" },
    }]);
  });

  test("captures a compaction-only done item without output_index or duplicated completed output", () => {
    const result = readOpenAIEventsForTest([
      { type: "response.created", response: { id: "resp_compact_sparse" } },
      {
        type: "response.output_item.done",
        item: { type: "compaction", encrypted_content: "sparse-encrypted-context" },
      },
      {
        type: "response.completed",
        response: { id: "resp_compact_sparse", usage: { input_tokens: 300_000, output_tokens: 1 } },
      },
    ]);

    expect(result.stopReason).toBe("stop");
    expect(result.compactionItems).toEqual([{ encryptedContent: "sparse-encrypted-context" }]);
    expect(result.compactionDoneCount).toBe(1);
    expect(result.responseCompleted).toBe(true);
    expect(result.blocks).toEqual([]);
  });

  test("does not duplicate a compaction item when done omits the added item's output_index", () => {
    const result = readOpenAIEventsForTest([
      { type: "response.created", response: { id: "resp_compact_added" } },
      {
        type: "response.output_item.added",
        output_index: 3,
        item: { type: "compaction", id: "cmp-added", encrypted_content: "opaque-added" },
      },
      {
        type: "response.output_item.done",
        item: { type: "compaction", id: "cmp-added", encrypted_content: "opaque-added" },
      },
      {
        type: "response.completed",
        response: { id: "resp_compact_added", usage: { input_tokens: 10, output_tokens: 1 } },
      },
    ]);

    expect(result.compactionItems).toEqual([{
      id: "cmp-added",
      encryptedContent: "opaque-added",
    }]);
    expect(result.compactionDoneCount).toBe(1);
  });

  test("counts duplicate compaction done events even when they reuse one output slot", () => {
    const result = readOpenAIEventsForTest([
      { type: "response.created", response: { id: "resp_compact_duplicate" } },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: { type: "compaction", encrypted_content: "first" },
      },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: { type: "compaction", encrypted_content: "second" },
      },
      { type: "response.completed", response: { id: "resp_compact_duplicate", output: [] } },
    ]);

    expect(result.compactionDoneCount).toBe(2);
    expect(result.compactionItems).toEqual([{ encryptedContent: "second" }]);
  });

  test("reads cached input token counts and exact replay output items", () => {
    const result = readOpenAIEventsForTest([
      { type: "response.created", response: { id: "resp_1" } },
      { type: "response.output_item.added", output_index: 0, item: { type: "function_call", call_id: "call_1", name: "bash" } },
      { type: "response.function_call_arguments.delta", output_index: 0, delta: '{"cmd":"echo hi"}' },
      { type: "response.output_item.done", output_index: 0, item: { type: "function_call", call_id: "call_1", name: "bash", arguments: '{"cmd":"echo hi"}' } },
      {
        type: "response.completed",
        response: {
          id: "resp_1",
          usage: {
            input_tokens: 123,
            input_tokens_details: { cached_tokens: 100, cache_write_tokens: 20 },
            output_tokens: 7,
          },
          service_tier: "priority",
          output: [
            { type: "function_call", call_id: "call_1", name: "bash", arguments: '{"cmd":"echo hi"}' },
          ],
        },
      },
    ]);

    expect(result.inputTokens).toBe(123);
    expect(result.cachedInputTokens).toBe(100);
    expect(result.cacheMissInputTokens).toBe(20);
    expect(result.outputTokens).toBe(7);
    expect(result.billingServiceTier).toBe("fast");
    expect(result.responseOutputItems).toEqual([
      { type: "function_call", call_id: "call_1", name: "bash", arguments: '{"cmd":"echo hi"}' },
    ]);
  });

  test("merges completed summaries over partial streamed summaries", () => {
    expect(mergeReasoningSummariesForTest(
      ["first section"],
      ["first section", "second section", "third section"],
    )).toEqual(["first section", "second section", "third section"]);
  });

  test("prefers completed summary text for overlapping sections", () => {
    expect(mergeReasoningSummariesForTest(
      ["partial first", "partial second"],
      ["final first", "final second"],
    )).toEqual(["final first", "final second"]);
  });

  test("streams reasoning summaries into thinking blocks and backfills missing final sections", () => {
    const blockStarts: Array<"text" | "thinking"> = [];
    const thinkingChunks: string[] = [];
    const result = readOpenAIEventsForTest([
      {
        type: "response.created",
        response: { id: "resp_1" },
      },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "reasoning", id: "rs_1" },
      },
      {
        type: "response.reasoning_summary_part.added",
        output_index: 0,
        summary_index: 0,
      },
      {
        type: "response.reasoning_summary_text.delta",
        output_index: 0,
        summary_index: 0,
        delta: "first section",
      },
      {
        type: "response.completed",
        response: {
          id: "resp_1",
          usage: { input_tokens: 11, output_tokens: 7 },
          output: [
            {
              type: "reasoning",
              id: "rs_1",
              encrypted_content: "opaque",
              summary: [
                { type: "summary_text", text: "first section" },
                { type: "summary_text", text: "second section" },
              ],
            },
          ],
        },
      },
    ], {
      onBlockStart(type) { blockStarts.push(type); },
      onThinking(chunk) { thinkingChunks.push(chunk); },
    });

    expect(blockStarts).toEqual(["thinking", "thinking"]);
    expect(thinkingChunks).toEqual(["first section", "second section"]);
    expect(result.thinking).toBe("first sectionsecond section");
    expect(result.blocks).toEqual([
      { type: "thinking", text: "first section", signature: "" },
      { type: "thinking", text: "second section", signature: "" },
    ]);
    expect(result.assistantProviderData).toEqual({
      openai: {
        responseId: "resp_1",
        reasoningItems: [
          {
            id: "rs_1",
            encryptedContent: "opaque",
            summaries: ["first section", "second section"],
          },
        ],
      },
    });
  });

  test("backfills assistant text that only appears in the completed payload", () => {
    const blockStarts: Array<"text" | "thinking"> = [];
    const textChunks: string[] = [];
    const result = readOpenAIEventsForTest([
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "message", id: "msg_1" },
      },
      {
        type: "response.output_text.delta",
        item_id: "msg_1",
        delta: "hello",
      },
      {
        type: "response.completed",
        response: {
          output: [
            {
              type: "message",
              id: "msg_1",
              content: [{ type: "output_text", text: "hello world" }],
            },
          ],
        },
      },
    ], {
      onBlockStart(type) { blockStarts.push(type); },
      onText(chunk) { textChunks.push(chunk); },
    });

    expect(blockStarts).toEqual(["text"]);
    expect(textChunks).toEqual(["hello", " world"]);
    expect(result.blocks).toEqual([
      { type: "text", text: "hello world" },
    ]);
  });

  test("uses output_text.done to backfill finalized text before response.completed", () => {
    const blockStarts: Array<"text" | "thinking"> = [];
    const textChunks: string[] = [];
    const result = readOpenAIEventsForTest([
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "message", id: "msg_1" },
      },
      {
        type: "response.output_text.delta",
        item_id: "msg_1",
        output_index: 0,
        content_index: 0,
        delta: "hello",
      },
      {
        type: "response.output_text.done",
        item_id: "msg_1",
        output_index: 0,
        content_index: 0,
        text: "hello world",
      },
    ], {
      onBlockStart(type) { blockStarts.push(type); },
      onText(chunk) { textChunks.push(chunk); },
    });

    expect(blockStarts).toEqual(["text"]);
    expect(textChunks).toEqual(["hello", " world"]);
    expect(result.blocks).toEqual([
      { type: "text", text: "hello world" },
    ]);
  });

  test("syncs canonical blocks when a later event patches an earlier text block", () => {
    const syncedBlocks: Array<Array<{ type: string; text: string }>> = [];
    const result = readOpenAIEventsForTest([
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "message", id: "msg_1" },
      },
      {
        type: "response.output_text.delta",
        item_id: "msg_1",
        output_index: 0,
        content_index: 0,
        delta: "First paragraph.\n\n",
      },
      {
        type: "response.output_item.added",
        output_index: 1,
        item: { type: "reasoning", id: "rs_1" },
      },
      {
        type: "response.reasoning_summary_part.added",
        output_index: 1,
        summary_index: 0,
      },
      {
        type: "response.reasoning_summary_text.delta",
        output_index: 1,
        summary_index: 0,
        delta: "Thinking...",
      },
      {
        type: "response.output_text.delta",
        item_id: "msg_1",
        output_index: 0,
        content_index: 0,
        delta: "Second paragraph.",
      },
    ], {
      onBlocksUpdate(blocks) {
        syncedBlocks.push(blocks.flatMap((block) =>
          block.type === "text" || block.type === "thinking"
            ? [{ type: block.type, text: block.text }]
            : []));
      },
    });

    expect(syncedBlocks).toEqual([
      [
        { type: "text", text: "First paragraph.\n\nSecond paragraph." },
        { type: "thinking", text: "Thinking..." },
      ],
    ]);
    expect(result.blocks).toEqual([
      { type: "text", text: "First paragraph.\n\nSecond paragraph." },
      { type: "thinking", text: "Thinking...", signature: "" },
    ]);
  });

  test("does not emit a synthetic suffix when the completed payload rewrites existing reasoning text", () => {
    const blockStarts: Array<"text" | "thinking"> = [];
    const thinkingChunks: string[] = [];
    const result = readOpenAIEventsForTest([
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "reasoning", id: "rs_1" },
      },
      {
        type: "response.reasoning_summary_part.added",
        output_index: 0,
        summary_index: 0,
      },
      {
        type: "response.reasoning_summary_text.delta",
        output_index: 0,
        summary_index: 0,
        delta: "partial",
      },
      {
        type: "response.completed",
        response: {
          output: [
            {
              type: "reasoning",
              id: "rs_1",
              summary: [{ type: "summary_text", text: "final" }],
            },
          ],
        },
      },
    ], {
      onBlockStart(type) { blockStarts.push(type); },
      onThinking(chunk) { thinkingChunks.push(chunk); },
    });

    expect(blockStarts).toEqual(["thinking"]);
    expect(thinkingChunks).toEqual(["partial"]);
    expect(result.blocks).toEqual([
      { type: "thinking", text: "final", signature: "" },
    ]);
  });

  test("starts a new thinking block when a new reasoning summary part begins", () => {
    const blockStarts: Array<"text" | "thinking"> = [];
    const result = readOpenAIEventsForTest([
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "reasoning", id: "rs_1" },
      },
      {
        type: "response.reasoning_summary_part.added",
        output_index: 0,
        summary_index: 0,
      },
      {
        type: "response.reasoning_summary_text.delta",
        output_index: 0,
        summary_index: 0,
        delta: "first",
      },
      {
        type: "response.reasoning_summary_part.added",
        output_index: 0,
        summary_index: 1,
      },
      {
        type: "response.reasoning_summary_text.delta",
        output_index: 0,
        summary_index: 1,
        delta: "second",
      },
      {
        type: "response.completed",
        response: {
          id: "resp_1",
          output: [
            {
              type: "reasoning",
              id: "rs_1",
              summary: [
                { type: "summary_text", text: "first" },
                { type: "summary_text", text: "second" },
              ],
            },
          ],
        },
      },
    ], {
      onBlockStart(type) { blockStarts.push(type); },
    });

    expect(blockStarts).toEqual(["thinking", "thinking"]);
    expect(result.blocks).toEqual([
      { type: "thinking", text: "first", signature: "" },
      { type: "thinking", text: "second", signature: "" },
    ]);
  });

  test("keeps generated summary headings while hiding placeholders and preserving exact replay data", () => {
    const result = readOpenAIEventsForTest([
      {
        type: "response.completed",
        response: {
          id: "resp_1",
          output: [
            {
              type: "reasoning",
              id: "rs_1",
              encrypted_content: "opaque",
              summary: [
                { type: "summary_text", text: "**Checking tests**\n\n<!-- -->" },
                { type: "summary_text", text: "  <!-- -->\n" },
              ],
            },
          ],
        },
      },
    ]);

    expect(result.thinking).toBe("**Checking tests**");
    expect(result.blocks).toEqual([
      { type: "thinking", text: "**Checking tests**", signature: "" },
    ]);
    expect(result.responseOutputItems).toEqual([
      {
        type: "reasoning",
        id: "rs_1",
        encrypted_content: "opaque",
        summary: [
          { type: "summary_text", text: "**Checking tests**\n\n<!-- -->" },
          { type: "summary_text", text: "  <!-- -->\n" },
        ],
      },
    ]);
    expect(result.assistantProviderData).toEqual({
      openai: {
        responseId: "resp_1",
        reasoningItems: [
          {
            id: "rs_1",
            encryptedContent: "opaque",
            summaries: ["**Checking tests**\n\n<!-- -->", "  <!-- -->\n"],
          },
        ],
      },
    });
  });

  test("projects empty summary parts without hiding bold content or literal HTML comments", () => {
    const result = readOpenAIEventsForTest([
      {
        type: "response.completed",
        response: {
          output: [
            {
              type: "reasoning",
              id: "rs_1",
              summary: [
                { type: "summary_text", text: "**Plan**\n\nInspect the parser." },
                { type: "summary_text", text: "**Checking tests**\n\n<!-- -->" },
                { type: "summary_text", text: "**Important conclusion**" },
                { type: "summary_text", text: "Use `<!-- -->` in JSX." },
              ],
            },
          ],
        },
      },
    ]);

    expect(result.blocks).toEqual([
      { type: "thinking", text: "**Plan**\n\nInspect the parser.", signature: "" },
      { type: "thinking", text: "**Checking tests**", signature: "" },
      { type: "thinking", text: "**Important conclusion**", signature: "" },
      { type: "thinking", text: "Use `<!-- -->` in JSX.", signature: "" },
    ]);
    expect(result.assistantProviderData?.openai?.reasoningItems?.[0]?.summaries).toEqual([
      "**Plan**\n\nInspect the parser.",
      "**Checking tests**\n\n<!-- -->",
      "**Important conclusion**",
      "Use `<!-- -->` in JSX.",
    ]);
  });

  test("keeps a streamed heading when the part resolves to an empty placeholder", () => {
    const thinkingChunks: string[] = [];
    const syncedBlocks: Array<Array<{ type: string; text: string }>> = [];
    const result = readOpenAIEventsForTest([
      { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1" } },
      { type: "response.reasoning_summary_part.added", output_index: 0, summary_index: 0 },
      {
        type: "response.reasoning_summary_text.delta",
        output_index: 0,
        summary_index: 0,
        delta: "**Checking tests**",
      },
      {
        type: "response.reasoning_summary_text.delta",
        output_index: 0,
        summary_index: 0,
        delta: "\n\n<!-- -->",
      },
    ], {
      onThinking(chunk) { thinkingChunks.push(chunk); },
      onBlocksUpdate(blocks) {
        syncedBlocks.push(blocks.flatMap((block) =>
          block.type === "text" || block.type === "thinking"
            ? [{ type: block.type, text: block.text }]
            : []));
      },
    });

    expect(thinkingChunks).toEqual(["**Checking tests**"]);
    expect(syncedBlocks).toEqual([]);
    expect(result.thinking).toBe("**Checking tests**");
    expect(result.blocks).toEqual([
      { type: "thinking", text: "**Checking tests**", signature: "" },
    ]);
  });
});

  test("preserves output item ordering between reasoning and text blocks", () => {
    const result = readOpenAIEventsForTest([
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "reasoning", id: "rs_1" },
      },
      {
        type: "response.reasoning_summary_part.added",
        output_index: 0,
        summary_index: 0,
      },
      {
        type: "response.reasoning_summary_text.delta",
        output_index: 0,
        summary_index: 0,
        delta: "first think",
      },
      {
        type: "response.output_item.added",
        output_index: 1,
        item: { type: "message", id: "msg_1" },
      },
      {
        type: "response.output_text.delta",
        item_id: "msg_1",
        delta: "then speak",
      },
      {
        type: "response.completed",
        response: {
          output: [
            {
              type: "reasoning",
              id: "rs_1",
              summary: [{ type: "summary_text", text: "first think" }],
            },
            {
              type: "message",
              id: "msg_1",
              content: [{ type: "output_text", text: "then speak" }],
            },
          ],
        },
      },
    ]);

    expect(result.blocks).toEqual([
      { type: "thinking", text: "first think", signature: "" },
      { type: "text", text: "then speak" },
    ]);
  });


describe("OpenAI raw reasoning", () => {
  test("uses raw reasoning content when available", () => {
    const result = readOpenAIEventsForTest([
      { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1" } },
      { type: "response.reasoning_text.delta", output_index: 0, content_index: 0, delta: "raw detail" },
      {
        type: "response.completed",
        response: {
          output: [
            {
              type: "reasoning",
              id: "rs_1",
              summary: [{ type: "summary_text", text: "summary detail" }],
              content: [{ type: "reasoning_text", text: "raw detail" }],
            },
          ],
        },
      },
    ]);

    expect(result.blocks).toEqual([
      { type: "thinking", text: "raw detail", signature: "" },
    ]);
    expect(result.assistantProviderData).toEqual({
      openai: {
        reasoningItems: [
          {
            id: "rs_1",
            encryptedContent: null,
            summaries: ["summary detail"],
            rawContent: ["raw detail"],
          },
        ],
      },
    });
  });

});
