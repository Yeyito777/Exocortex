import { afterEach, describe, expect, mock, test } from "bun:test";
import { streamOpenAICompatibleWithApiKey, type OpenAICompatibleTransport } from "./api";
import { buildOpenAICompatibleMessages } from "./request";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const transport: OpenAICompatibleTransport = {
  providerLabel: "Test Provider",
  loginInstruction: "Log in.",
  buildUrl: () => "https://example.invalid/v1/chat/completions",
  buildHeaders: (apiKey) => ({ Authorization: `Bearer ${apiKey}` }),
  buildRequestBody: (_messages, model) => ({
    model,
    messages: [],
    stream: true,
    stream_options: { include_usage: true },
  }),
  parseError: (text) => {
    try {
      return (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? null;
    } catch {
      return null;
    }
  },
};

describe("OpenAI-compatible transport", () => {
  test("replays split assistant text, nonempty reasoning and tool replies before user parts", () => {
    const messages = buildOpenAICompatibleMessages([
      { role: "assistant", content: "plain" },
      { role: "assistant", content: [
        { type: "text", text: "one" },
        { type: "thinking", thinking: "first", signature: "" },
        { type: "text", text: "" },
        { type: "thinking", thinking: "", signature: "" },
        { type: "tool_use", id: "call", name: "read", input: { path: "file" } },
        { type: "thinking", thinking: "second", signature: "" },
        { type: "text", text: "two" },
      ] },
      { role: "user", content: [
        { type: "text", text: "before" },
        { type: "tool_result", tool_use_id: "call", content: "result" },
        { type: "text", text: "after" },
      ] },
    ], undefined, { providerLabel: "Test", supportsImages: true, mapEffort: () => ({}) });
    expect(messages).toEqual([
      { role: "assistant", content: "plain" },
      {
        role: "assistant", content: "one\n\ntwo", reasoning_content: "first\nsecond",
        tool_calls: [{ id: "call", type: "function", function: { name: "read", arguments: '{"path":"file"}' } }],
      },
      { role: "tool", tool_call_id: "call", content: "result" },
      { role: "user", content: [{ type: "text", text: "before" }, { type: "text", text: "after" }] },
    ]);
  });

  test("does not hammer a provider that supplies a long Retry-After", async () => {
    let requests = 0;
    globalThis.fetch = mock(() => {
      requests += 1;
      return Promise.resolve(new Response(JSON.stringify({ error: { message: "daily limit reached" } }), {
        status: 429,
        headers: { "Retry-After": "3600" },
      }));
    }) as unknown as typeof fetch;

    const result = streamOpenAICompatibleWithApiKey(
      transport,
      "public",
      [{ role: "user", content: "hi" }],
      "test-model",
      { onText: () => {}, onThinking: () => {} },
    );

    await expect(result).rejects.toThrow("daily limit reached; retry after 3600 seconds");
    expect(requests).toBe(1);
  });
});
