import { describe, expect, test } from "bun:test";
import { buildConversationApiContext, needsPortableCheckpoint, portableCheckpoint } from "../context-compaction";
import { createConversation, historyPrefixHash, isValidActiveContext, type ActiveContext, type ApiMessage, type StoredMessage } from "../messages";
import type { streamMessage } from "../api";
import { createClaudeStreamState, pushClaudeMessage } from "./anthropic/stream";
import { buildClaudeUserContent, planClaudePrompt } from "./anthropic/prompt";
import { buildGeminiPromptContent } from "./gemini/prompt";
import { buildOpenAIInput, type OpenAIInputItem } from "./openai/request";
import { buildOpenCodeMessages } from "./opencode/request";
import { buildOpenAICompatibleMessages } from "./openai-compatible/request";
import { MAX_HANDOFF_IMAGES, MISSING_TOOL_RESULT, assistantProvider, hasOtherProviderTurns, pairToolCalls, renderHandoffParts } from "./handoff";

// A real 1x1 PNG, so image validation keeps it.
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const image = { type: "image" as const, source: { type: "base64" as const, media_type: "image/png", data: PNG } };

function meta(model: string, provider?: string) {
  return { startedAt: 1, endedAt: 2, model, tokens: 0, ...(provider ? { generationThroughput: { provider, model, rates: [] } } : {}) } as never;
}

/** Claude Code, then GPT with a tool call and an image, then a new user message. */
function mixedHistory(): ApiMessage[] {
  return [
    { role: "user", content: [{ type: "text", text: "look at this" }, image] },
    {
      role: "assistant",
      content: [{ type: "thinking", thinking: "claude private reasoning", signature: "sig" }, { type: "text", text: "A small square." }],
      metadata: meta("claude-opus-5-5", "anthropic"),
      providerData: { anthropic: { sessionId: "s1", resumeAt: "a1", cwd: "/work" } },
    },
    { role: "user", content: "read the note", metadata: meta("gpt-6-sol") },
    { role: "assistant", content: [{ type: "tool_use", id: "call_1", name: "bash", input: { command: "cat note" } }], metadata: meta("gpt-6-sol", "openai") },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: [{ type: "text", text: "NOTE-42" }, image] }] },
    { role: "assistant", content: [{ type: "text", text: "The note says NOTE-42." }], metadata: meta("gpt-6-sol", "openai") },
    { role: "user", content: "what did the note say?" },
  ];
}

describe("who wrote an assistant message", () => {
  test("replay data first, then the turn's metadata", () => {
    const history = mixedHistory();
    expect(assistantProvider(history[1])).toBe("anthropic");
    expect(assistantProvider(history[3])).toBe("openai");
    expect(assistantProvider({ role: "assistant", content: "x", metadata: meta("gemini-4-neon") })).toBe("gemini");
    expect(assistantProvider({ role: "assistant", content: "x" })).toBeNull();
    expect(hasOtherProviderTurns(history.slice(2), "anthropic")).toBe(true);
    expect(hasOtherProviderTurns(history.slice(0, 2), "anthropic")).toBe(false);
  });
});

describe("handoff transcripts", () => {
  test("keep tool calls, results and images in order and leave out reasoning", () => {
    const { parts, omittedImages } = renderHandoffParts(mixedHistory().slice(0, -1));
    expect(omittedImages).toBe(0);
    expect(parts.map(part => part.type)).toEqual(["text", "image", "text", "image", "text"]);
    const text = parts.flatMap(part => part.type === "text" ? [part.text] : []).join("");
    expect(text).toStartWith("User:\nlook at this");
    expect(text).toContain("[tool call bash call_1]\n{\"command\":\"cat note\"}");
    expect(text).toContain("[tool result call_1]\nNOTE-42");
    expect(text).toContain("Assistant:\nThe note says NOTE-42.");
    expect(text).not.toContain("claude private reasoning");
  });

  test("image replay checks both the media type and the current payload in each request", () => {
    const photo = { ...image, source: { ...image.source } };
    const wrongType = { ...photo, source: { ...photo.source, media_type: "image/jpeg" as const } };
    const history: ApiMessage[] = [{ role: "user", content: [photo, wrongType, photo] }];
    const types = () => {
      const [message] = buildOpenAIInput(history);
      if (message.type !== "message" || message.role !== "user") throw new Error("Missing user image message");
      return message.content.map(part => part.type);
    };
    expect(types()).toEqual(["input_image", "input_text", "input_image"]);
    expect(renderHandoffParts(history, 1).omittedImages).toBe(1);
    photo.source.data = "aGVsbG8=";
    expect(types()).toEqual(["input_text", "input_text", "input_text"]);
    expect(renderHandoffParts(history).parts.some(part => part.type === "image")).toBe(false);
  });

  test("carry only the newest images", () => {
    const many: ApiMessage[] = Array.from({ length: MAX_HANDOFF_IMAGES + 3 }, (_, i) => ({ role: "user", content: [{ type: "text", text: `image ${i}` }, image] }));
    const { parts, omittedImages } = renderHandoffParts(many);
    expect(omittedImages).toBe(3);
    expect(parts.filter(part => part.type === "image")).toHaveLength(MAX_HANDOFF_IMAGES);
    const text = parts.flatMap(part => part.type === "text" ? [part.text] : []).join("");
    expect(text.match(/\[image omitted\]/g)).toHaveLength(3);
    expect(text.indexOf("[image omitted]")).toBeLessThan(text.indexOf("image 3"));
  });

  test("reach Claude Code with the images as image blocks before the new message", () => {
    const content = buildClaudeUserContent(mixedHistory());
    expect(content.filter(block => block.type === "image")).toHaveLength(2);
    const first = content[0];
    expect(first.type === "text" && first.text).toStartWith("<conversation_history>");
    const last = content.at(-1)!;
    expect(last.type === "text" && last.text).toBe("what did the note say?");
    expect(JSON.stringify(content)).toContain("NOTE-42");
  });

  test("reach the Antigravity CLI the same way", () => {
    const content = buildGeminiPromptContent(mixedHistory());
    expect(content.filter(block => block.type === "image")).toHaveLength(2);
    expect(JSON.stringify(content)).toContain("[tool result call_1]\\nNOTE-42");
    expect(content.at(-1)).toEqual({ type: "text", text: "what did the note say?" });
  });
});

describe("switching between Claude Code and Astra", () => {
  test("OpenAI skips old tool image bytes once five newer valid images fill the request", () => {
    let reads = 0;
    const old = { ...image, source: { ...image.source, get data() { reads++; return PNG; } } };
    const corrupt = { ...image, source: { ...image.source, data: "aGVsbG8=" } };
    const history: ApiMessage[] = [
      { role: "assistant", content: [{ type: "tool_use", id: "old", name: "Read", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "old", content: [old] }] },
      { role: "user", content: [image, image] },
      { role: "assistant", content: [{ type: "tool_use", id: "new", name: "Read", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "new", content: [image, corrupt, image] }] },
      { role: "user", content: [image, corrupt, image] },
    ];
    const input = buildOpenAIInput(history);
    expect(JSON.stringify(input).match(/input_image/g)).toHaveLength(5);
    expect(input[2]).toMatchObject({ content: [{ type: "input_text" }, { type: "input_image" }] });
    expect(input.at(-1)).toMatchObject({ content: [{ type: "input_image" }, { type: "input_text" }, { type: "input_image" }] });
    expect(reads).toBe(0);
  });

  test("an interrupted Claude call cannot swallow the next prompt's image during repair", () => {
    const history: ApiMessage[] = [
      ...mixedHistory(),
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_open", name: "Read", input: {} }] },
      { role: "user", content: [{ type: "text", text: "compare this" }, image, { type: "text", text: "to the note" }] },
    ];
    expect(buildOpenAIInput(history).slice(-2)).toEqual([
      { type: "function_call_output", call_id: "toolu_open", output: MISSING_TOOL_RESULT },
      { type: "message", role: "user", content: [
        { type: "input_text", text: "compare this" },
        { type: "input_image", image_url: `data:image/png;base64,${PNG}` },
        { type: "input_text", text: "to the note" },
      ] },
    ]);
  });

  test("a Read image stays available across switches without replaying Claude's own rounds on resume", () => {
    const conv = createConversation("switch-read", "openai", "gpt-6-astra");
    const shown: string[] = [];
    const state = createClaudeStreamState({
      onText() {}, onThinking() {},
      onToolResult: block => shown.push(block.output),
      onProviderRound: round => {
        for (const message of round.messages) conv.messages.push({ ...message, metadata: null });
      },
    }, "/work");
    for (let i = 0; i < 40; i++) {
      const id = `toolu_${i}`;
      const content = i === 39 ? [{ type: "text", text: "latest" }, image] : "earlier";
      pushClaudeMessage(state, { type: "assistant", uuid: `a-${i}`, session_id: "session", message: {
        content: [{ type: "tool_use", id, name: "Read", input: { file_path: `/work/${i}` } }],
      } });
      pushClaudeMessage(state, { type: "user", uuid: `u-${i}`, session_id: "session", message: {
        content: [{ type: "tool_result", tool_use_id: id, content }],
      } });
    }
    expect(shown.at(-1)).toBe("latest\n[image]");
    conv.messages.push({ role: "user", content: "describe the image", metadata: null });
    const replay = () => buildOpenAIInput(buildConversationApiContext(conv).messages);
    const picture: OpenAIInputItem = {
      type: "message", role: "user", content: [
        { type: "input_text", text: "Image output for tool call toolu_39." },
        { type: "input_image", image_url: `data:image/png;base64,${PNG}` },
      ],
    };
    expect(replay().at(-2)).toEqual(picture);
    conv.messages.push(
      { role: "assistant", content: "a square", metadata: meta("gpt-6-astra", "openai") },
      { role: "user", content: "your turn", metadata: null },
    );
    conv.provider = "anthropic";
    conv.model = "claude-opus-5-5";
    const plan = planClaudePrompt(buildConversationApiContext(conv).messages, "/work");
    expect(plan.resume?.resumeAt).toBe("u-39");
    const prompt = JSON.stringify(buildClaudeUserContent(plan.pending));
    expect(prompt).toContain("a square");
    expect(prompt).not.toContain(PNG);
    conv.messages.push(
      { role: "assistant", content: "agreed", metadata: meta(conv.model, "anthropic") },
      { role: "user", content: "check again", metadata: null },
    );
    conv.provider = "openai";
    conv.model = "gpt-6-astra";
    expect(replay().filter(item => item.type === "message" && item.role === "user" && item.content.some(p => p.type === "input_image"))).toEqual([picture]);
  });
});

describe("tool calls paired for strict APIs", () => {
  test("history that already pairs up is returned as is", () => {
    const history = mixedHistory();
    expect(pairToolCalls(history)).toBe(history);
  });

  test("parallel calls may answer out of order without changing the messages", () => {
    const history: ApiMessage[] = [
      { role: "assistant", content: ["a", "b"].map(id => ({ type: "tool_use", id, name: "bash", input: {} })) },
      { role: "user", content: [
        { type: "tool_result", tool_use_id: "b", content: "ok" }, image,
        { type: "tool_result", tool_use_id: "a", content: "ok" },
      ] },
    ];
    expect(pairToolCalls(history)).toBe(history);
    expect(pairToolCalls(history, true)).toBe(history);
  });

  const upload = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
  const parallel: ApiMessage[] = [
    { role: "assistant", content: ["a", "b"].map(id => ({ type: "tool_use", id, name: "Read", input: {} })) },
    { role: "user", content: [
      { type: "tool_result", tool_use_id: "a", content: [image, { type: "text", text: "photo" }] },
      { type: "text", text: "compare" }, { ...image, source: { ...image.source, data: upload } },
      { type: "tool_result", tool_use_id: "b", content: "note",
        attachments: [{ id: "display-only", mediaType: "image/png", width: 1, height: 1, sizeBytes: 1 }] },
    ] },
    { role: "assistant", content: [{ type: "tool_use", id: "c", name: "Read", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c", content: "done" }] },
  ];

  test("OpenCode gets every parallel response before tool images and the mixed prompt", () => {
    const messages = buildOpenCodeMessages(parallel);
    expect(JSON.stringify(messages)).not.toContain("display-only");
    expect(messages.slice(1)).toMatchObject([
      { role: "tool", tool_call_id: "a", content: "photo" },
      { role: "tool", tool_call_id: "b", content: "note" },
      { role: "user", content: [
        { type: "text", text: "Image output for tool call a." },
        { type: "image_url", image_url: { url: `data:image/png;base64,${PNG}` } },
      ] },
      { role: "user", content: [
        { type: "text", text: "compare" },
        { type: "image_url", image_url: { url: `data:image/png;base64,${upload}` } },
      ] },
      { role: "assistant" },
      { role: "tool", tool_call_id: "c", content: "done" },
    ]);
    const textOnly = buildOpenAICompatibleMessages(parallel, undefined, { providerLabel: "Text", supportsImages: false, mapEffort: () => ({}) });
    expect(JSON.stringify(textOnly)).not.toMatch(/base64|display-only|Image output/);
  });

  test("Responses gets every parallel output before the corresponding images", () => {
    const input = buildOpenAIInput(parallel);
    expect(JSON.stringify(input)).not.toContain("display-only");
    expect(input.slice(2)).toMatchObject([
      { type: "function_call_output", call_id: "a", output: "photo" },
      { type: "function_call_output", call_id: "b", output: "note" },
      { type: "message", role: "user", content: [
        { type: "input_text", text: "Image output for tool call a." },
        { type: "input_image", image_url: `data:image/png;base64,${PNG}` },
      ] },
      { type: "message", role: "user", content: [
        { type: "input_text", text: "compare" },
        { type: "input_image", image_url: `data:image/png;base64,${upload}` },
      ] },
      { type: "function_call", call_id: "c" },
      { type: "function_call_output", call_id: "c", output: "done" },
    ]);
  });

  test("interleaved Claude calls keep their late answers and images exactly once", () => {
    const history: ApiMessage[] = [];
    const state = createClaudeStreamState({
      onText() {}, onThinking() {},
      onProviderRound: round => history.push(...round.messages),
    }, "/work");
    const call = (id: string) => pushClaudeMessage(state, {
      type: "assistant", uuid: `a-${id}`,
      message: { id: "parallel", content: [{ type: "tool_use", id, name: "Read", input: { file_path: id } }] },
    });
    const answer = (id: string, content: unknown = id) => pushClaudeMessage(state, {
      type: "user", uuid: `u-${id}`, message: { content: [{ type: "tool_result", tool_use_id: id, content }] },
    });
    // Claude can finish a fast tool while it is still generating more calls.
    call("fast");
    call("slow");
    answer("fast");
    call("last");
    answer("slow", [{ type: "text", text: "found it" }, image]);
    answer("last");
    expect(history.map(message => message.role)).toEqual(["assistant", "user", "assistant", "user"]);
    const original = structuredClone(history);
    const paired = pairToolCalls(history);
    expect(paired[1].content).toMatchObject([
      { tool_use_id: "fast", content: "fast" }, { tool_use_id: "slow", is_error: false },
    ]);
    expect(paired[3].content).toMatchObject([{ tool_use_id: "last" }]);
    expect(pairToolCalls(history, true)).toEqual(paired);
    const input = buildOpenAIInput(history);
    expect(input.filter(i => i.type === "function_call_output").map(i => i.output)).toEqual(["fast", "found it\n[image]", "last"]);
    expect(JSON.stringify(input).split(PNG)).toHaveLength(2);
    expect(history).toEqual(original);
  });

  test("repeated repairs preserve the source and isolate placeholders between requests", () => {
    const history: ApiMessage[] = [
      ...["a", "b", "c"].map((id): ApiMessage => ({ role: "assistant", content: [{ type: "tool_use", id, name: "bash", input: {} }] })),
      { role: "user", content: "next" },
      { role: "assistant", content: [{ type: "tool_use", id: "d", name: "bash", input: {} }] },
    ];
    const original = structuredClone(history);
    const paired = pairToolCalls(history);
    const missing = (id: string) => ({ type: "tool_result" as const, tool_use_id: id, content: MISSING_TOOL_RESULT, is_error: true });
    expect(paired).toEqual([
      history[0], { role: "user", content: [missing("a")] }, history[1], { role: "user", content: [missing("b")] },
      history[2], { role: "user", content: [missing("c"), { type: "text", text: "next" }] }, history[4], { role: "user", content: [missing("d")] },
    ]);
    expect(pairToolCalls(history)[1].content).not.toBe(paired[1].content);
    expect(history).toEqual(original);
  });

  test("an unanswered call gets a placeholder and a stray result is dropped", () => {
    const history: ApiMessage[] = [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_A", name: "Bash", input: {} }, { type: "tool_use", id: "toolu_B", name: "Read", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_A", content: "ok" }, { type: "tool_result", tool_use_id: "ghost", content: "?" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_C", name: "Bash", input: {} }] },
      { role: "assistant", content: "interrupted, then a new turn" },
      { role: "user", content: "next" },
    ];
    const paired = pairToolCalls(history);
    expect(paired).toHaveLength(7);
    expect(paired[2].content).toEqual([
      { type: "tool_result", tool_use_id: "toolu_A", content: "ok" },
      { type: "tool_result", tool_use_id: "toolu_B", content: MISSING_TOOL_RESULT, is_error: true },
    ]);
    expect(paired[4]).toEqual({ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_C", content: MISSING_TOOL_RESULT, is_error: true }] });
    expect(history).toHaveLength(6);

    const input = buildOpenAIInput(history) as Array<{ type: string; call_id?: string }>;
    const calls = input.filter(item => item.type === "function_call").map(item => item.call_id);
    const outputs = input.filter(item => item.type === "function_call_output").map(item => item.call_id);
    expect(outputs.sort()).toEqual(calls.sort());

    const chat = buildOpenAICompatibleMessages(history, undefined, { providerLabel: "Test", supportsImages: true } as never);
    const toolIds = chat.flatMap(message => message.role === "tool" ? [(message as { tool_call_id: string }).tool_call_id] : []);
    expect(toolIds.sort()).toEqual(["toolu_A", "toolu_B", "toolu_C"]);
  });

  test("results whose call an OpenAI compaction may hold are kept", () => {
    const history: ApiMessage[] = [
      { role: "assistant", content: [], providerData: { openai: { compactionItems: [{ encryptedContent: "opaque" }] } } },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_hidden", content: "ok" }] },
    ];
    const input = buildOpenAIInput(history) as Array<{ type: string; call_id?: string }>;
    expect(input.some(item => item.type === "function_call_output" && item.call_id === "call_hidden")).toBe(true);
  });
});

describe("leaving an OpenAI-native checkpoint", () => {
  function transcript(): StoredMessage[] {
    return [
      { role: "user", content: "old question", metadata: null },
      { role: "assistant", content: "old answer", metadata: null },
      { role: "user", content: "new question", metadata: null },
    ];
  }
  function native(messages: StoredMessage[]): ActiveContext {
    return {
      version: 1,
      kind: "openai_native",
      provider: "openai",
      model: "gpt-6-sol",
      accountScope: "account-a",
      messages: [
        { role: "user", content: "old question" },
        { role: "assistant", content: [], providerData: { openai: { compactionItems: [{ encryptedContent: "opaque" }] } } },
      ],
      transcriptHistoryCount: 2,
      transcriptPrefixHash: historyPrefixHash(messages, 2),
      compactionHistoryCount: 2,
      compactionPrefixHash: historyPrefixHash(messages, 2),
      windowId: "switch-test:1",
      windowNumber: 1,
      compactedAt: 123,
      compactionCount: 1,
    };
  }

  test("is needed only for another provider or account", () => {
    const active = native(transcript());
    expect(needsPortableCheckpoint(active, "anthropic", "claude-opus-5-5")).toBe(true);
    expect(needsPortableCheckpoint(active, "gemini", "gemini-4-neon")).toBe(true);
    expect(needsPortableCheckpoint(active, "openai", "gpt-6-luna", "account-b")).toBe(true);
    expect(needsPortableCheckpoint(active, "openai", "gpt-6-luna", "account-a")).toBe(false);
  });

  test("the checkpoint's own model rewrites it as plaintext any provider can replay", async () => {
    const conv = createConversation("switch-test", "anthropic", "claude-opus-5-5");
    conv.messages = transcript();
    conv.activeContext = native(conv.messages);
    expect(() => buildConversationApiContext(conv)).toThrow(/incompatible/);

    const requests: Array<{ provider: string; model: string; sawOpaque: boolean }> = [];
    const fakeStream: typeof streamMessage = async (provider, messages, model) => {
      requests.push({ provider, model, sawOpaque: messages.some(message => !!message.providerData?.openai?.compactionItems?.length) });
      return { text: "The user asked an old question; it was answered.", thinking: "", stopReason: "stop", blocks: [], toolCalls: [] };
    };
    const portable = await portableCheckpoint(conv.activeContext, { accountScope: "account-a", streamMessageFn: fakeStream });
    expect(requests).toEqual([{ provider: "openai", model: "gpt-6-sol", sawOpaque: true }]);
    expect(portable.kind).toBe("plaintext");
    expect(portable.accountScope).toBeUndefined();
    expect(portable.windowId).toBe("switch-test:1");
    expect(isValidActiveContext(portable, conv.messages)).toBe(true);

    conv.activeContext = portable;
    const replay = buildConversationApiContext(conv).messages;
    expect(JSON.stringify(replay)).toContain("The user asked an old question; it was answered.");
    expect(replay.at(-1)).toMatchObject({ role: "user", content: "new question" });
    expect(replay.some(message => message.providerData?.openai)).toBe(false);
  });
});
