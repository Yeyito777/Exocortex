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
