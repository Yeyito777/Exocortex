import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { dataDir } from "@exocortex/shared/paths";
import type { ApiMessage, ModelId } from "../../messages";
import type { StreamCallbacks, StreamOptions } from "../types";
import * as pool from "./account-pool";
import { streamMessage } from "./api";
import * as auth from "./auth";
import * as cli from "./cli";
import * as host from "./host-tools";
import * as relay from "./relay-client";
import * as sdk from "./sdk";
import { getClaudeCodeSession } from "./session";

const conv = "session-replay-test";
const cwd = "/synthetic";
const point = { sessionId: "previous", resumeAt: "last", cwd };
const messages: ApiMessage[] = [
  { role: "assistant", content: "previous answer", providerData: { anthropic: point } },
  { role: "user", content: "new request" },
];
const options: StreamOptions = {
  tools: [{ name: "Bash" }],
  workingDirectory: cwd,
  tracking: { source: "conversation", conversationId: conv },
};
const callbacks: StreamCallbacks = { onThinking() {}, onText() {} };
const failure = (result: string) => ({ type: "result", subtype: "success", is_error: true, result });
const ok = [
  { type: "assistant", uuid: "answer", message: { content: [{ type: "text", text: "done" }] } },
  { type: "result", subtype: "success", is_error: false },
];
type Attempt = { model?: string; resume?: string; at?: string; prompts: unknown[] };
let starts: Attempt[];
let replies: unknown[][];
let route: pool.ClaudeTurnRoute;
const savedDir = process.env.CLAUDE_CONFIG_DIR;

// Exercise the real prompt, process lifetime, stream and retry paths without spawning Claude.
beforeEach(() => {
  process.env.CLAUDE_CONFIG_DIR = dataDir();
  starts = [];
  replies = [];
  route = { account: "main", apiCredit: null, reason: "new", detail: "test" };
  spyOn(pool, "routeClaudeTurn").mockImplementation(async () => route);
  spyOn(pool, "multipleClaudeAccounts").mockReturnValue(false);
  spyOn(pool, "apiCreditSwitchNotice").mockReturnValue(null);
  spyOn(pool, "fableFallbackNotice").mockReturnValue(null);
  spyOn(pool, "touchConversationAccount").mockImplementation(() => {});
  spyOn(pool, "noteAccountAuthFailure").mockReturnValue(false);
  spyOn(auth, "requireSubscriptionAuth").mockResolvedValue({ loggedIn: true });
  spyOn(cli, "claudeProcessOptions").mockReturnValue({});
  spyOn(relay, "relaysEnabled").mockReturnValue(false);
  function query({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) {
    const start: Attempt = { model: options.model, resume: options.resume, at: options.resumeSessionAt, prompts: [] };
    const session_id = "fork-" + starts.push(start);
    async function* output() {
      for await (const input of prompt) {
        start.prompts.push(input.message.content);
        const reply = replies.shift();
        if (!reply) throw new Error("unexpected attempt");
        for (const message of reply) {
          if (typeof message === "function") { await message(); continue; }
          if (message instanceof Error) throw message;
          yield { session_id, ...message as object };
        }
      }
    }
    return Object.assign(output(), { close() {}, async interrupt() {} });
  }
  const fake = { claude: { query } } as unknown as sdk.ClaudeSdks;
  spyOn(sdk, "loadClaudeSdks").mockResolvedValue(fake);
  spyOn(sdk, "claudeSdks").mockReturnValue(fake);
});

afterEach(() => {
  getClaudeCodeSession(conv)?.close("test complete");
  mock.restore();
  if (savedDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedDir;
});

function resume(extra: StreamOptions = {}, events: StreamCallbacks = callbacks) {
  return streamMessage(messages, "claude-opus-5-6" as ModelId, events, { ...options, ...extra });
}

test("does not replay a committed tool action without a usage delta", async () => {
  replies = [[
    { type: "assistant", uuid: "call", message: { content: [{ type: "tool_use", id: "t", name: "Bash", input: { command: "synthetic" } }] } },
    { type: "user", uuid: "result", message: { content: [{ type: "tool_result", tool_use_id: "t", content: "done" }] } },
    failure("session failed"),
  ], ok];
  let rounds = 0;
  await expect(resume({}, { ...callbacks, onProviderRound() { rounds++; } })).rejects.toThrow("session failed");
  expect(rounds).toBe(1);
  expect(starts).toHaveLength(1);
});

test("does not replay after a partial reply was shown", async () => {
  replies = [[
    { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "partial" } } },
    failure("session failed"),
  ], ok];
  await expect(resume()).rejects.toThrow("session failed");
  expect(starts).toHaveLength(1);
});

test("cancelling during history load never opens a replacement process", async () => {
  const controller = new AbortController();
  replies = [[failure("No conversation found")], ok];
  await expect(resume({ signal: controller.signal, wholeHistory: async history => {
    controller.abort();
    return history;
  } })).rejects.toMatchObject({ name: "AbortError" });
  expect(starts).toHaveLength(1);
  expect(getClaudeCodeSession(conv)).toBeUndefined();
});

test("auth failure goes back to account routing without replay", async () => {
  replies = [[failure("401 Unauthorized")], ok];
  await expect(resume()).rejects.toMatchObject({ name: "AuthError" });
  expect(starts).toHaveLength(1);
});

test("a host tool already dispatched over MCP cannot run again if the SDK loses its output", async () => {
  let binding!: () => Promise<host.HostToolBinding>;
  spyOn(host, "createHostToolServer").mockImplementation((_, getBinding) => {
    binding = getBinding!;
    return null;
  });
  const invoke = async () => (await binding()).execute([{ id: "call", name: "exo", input: {} }]);
  replies = [[invoke, new Error("process exited")], [invoke, ...ok]];
  let executions = 0;
  const result = await resume({ toolExecutor: async () => { executions++; return []; } }).catch(error => error);
  expect(executions).toBe(1);
  expect(result).toBeInstanceOf(Error);
  expect(starts).toHaveLength(1);
});

test("an SDK cancellation without a caller abort is terminal", async () => {
  replies = [[new DOMException("Aborted", "AbortError")], ok];
  await expect(resume()).rejects.toMatchObject({ name: "AbortError" });
  expect(starts).toHaveLength(1);
});

test("an abort while choosing the route does not open a session", async () => {
  const controller = new AbortController();
  spyOn(pool, "routeClaudeTurn").mockImplementation(async () => {
    controller.abort();
    return route;
  });
  await expect(resume({ signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
  expect(starts).toHaveLength(0);
});

// The suggestion to try another session is advice for the user. It does not
// mean the session file was lost or that we should send the same prompt again.
const refusal = "API Error: Opus 5.6's safeguards flagged this message. Try rephrasing the request in a new session or change your model.";
for (const echo of [false, true]) {
  test(`a safeguard refusal is terminal (assistant error echo: ${echo})`, async () => {
    const assistant = { type: "assistant", error: "invalid_request", message: { content: [{ type: "text", text: refusal }] } };
    replies = [[...(echo ? [assistant] : []), failure(refusal)], ok];
    const load = mock(async () => messages);
    await expect(resume({ wholeHistory: load })).rejects.toMatchObject({
      name: "NonRetryableProviderError", message: "Claude Code: " + refusal,
    });
    expect(load).not.toHaveBeenCalled();
    expect(starts).toHaveLength(1);
  });
}

for (const routed of [false, true]) {
  test(`a ${routed ? "routed" : "user-selected"} model change forks the last point, then replays a missing session once`, async () => {
    replies = [ok, [failure("No conversation found with session ID: 123401ab-1278-4444-8222-123456789abc")], ok, ok];
    const fable = "claude-fable-5-2" as ModelId;
    const first = await streamMessage([{ role: "user", content: "previous request" }], fable, callbacks, options);
    const history: ApiMessage[] = [
      { role: "assistant", content: first.text, providerData: first.assistantProviderData },
      { role: "user", content: "follow-up" },
    ];
    const load = mock(async (tail: ApiMessage[]): Promise<ApiMessage[]> => [{ role: "user", content: "early history" }, ...tail]);
    if (routed) route.fableFallback = { reason: "allowance", resetAt: null };
    const model = routed ? fable : "claude-sonnet-5-6" as ModelId;
    const selected = routed ? "claude-opus-5-6" : model;
    const second = await streamMessage(history, model, callbacks, { ...options, wholeHistory: load });
    expect(load).toHaveBeenCalledTimes(1);
    expect(starts).toHaveLength(3);
    expect(starts[1]).toMatchObject({ model: selected, resume: "fork-1", at: "answer" });
    expect(JSON.stringify(starts[1].prompts)).not.toContain("early history");
    expect(starts[2].model).toBe(selected);
    expect(starts[2].resume).toBeUndefined();
    expect(JSON.stringify(starts[2].prompts)).toContain("early history");
    expect(second.assistantProviderData?.anthropic?.sessionId).toBe("fork-3");
    history.push({ role: "assistant", content: second.text, providerData: second.assistantProviderData }, { role: "user", content: "next" });
    await streamMessage(history, model, callbacks, options);
    expect(starts).toHaveLength(3);
    expect(starts[2].prompts).toHaveLength(2);
  });
}

test("a failure on the fresh attempt ends recovery", async () => {
  replies = [[failure("No conversation found")], [failure("No message found")], ok];
  await expect(resume()).rejects.toThrow("No message found");
  expect(starts).toHaveLength(2);
});

test("a connection failure is left for network recovery", async () => {
  replies = [[new Error("ECONNRESET")], ok];
  await expect(resume()).rejects.toThrow("ECONNRESET");
  expect(starts).toHaveLength(1);
});

test("a resumed model call starting a native tool is past session startup even before the full tool block", async () => {
  replies = [[
    { type: "stream_event", event: { type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } } },
    { type: "stream_event", event: { type: "content_block_start", content_block: { type: "tool_use", name: "Bash", id: "t" } } },
    new Error("process exited"),
  ], ok];
  await expect(resume()).rejects.toThrow("process exited");
  expect(starts).toHaveLength(1);
});

test("a cancelled history load cannot turn an interrupt into a provider error", async () => {
  const controller = new AbortController();
  replies = [[failure("No conversation found")], ok];
  await expect(resume({ signal: controller.signal, wholeHistory: async () => {
    controller.abort();
    throw controller.signal.reason;
  } })).rejects.toMatchObject({ name: "AbortError" });
  expect(starts).toHaveLength(1);
});

test("a different workspace starts fresh and never retries as a failed fork", async () => {
  replies = [[failure("fresh failure")], ok];
  await expect(resume({ workingDirectory: "/other" })).rejects.toThrow("fresh failure");
  expect(starts).toHaveLength(1);
  expect(starts[0].resume).toBeUndefined();
  expect(JSON.stringify(starts[0].prompts)).toContain("previous answer");
});
