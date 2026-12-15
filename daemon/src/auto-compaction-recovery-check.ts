import type { streamMessage } from "./api";
import { invalidateCredentialsCache } from "./auth";
import { appendMessages, create, get, isStreaming, remove } from "./conversations";
import { createStoredUserMessage } from "./messages";
import { orchestrateSendMessage } from "./orchestrator";
import { setCodexHarnessForTest } from "./providers/openai/codex/binary";
import { getMaxContext } from "./providers/registry";

// "pre_turn": a pre-emptive compaction fails. "context_error": the provider
// rejects the context and the reactive compaction fails too.
const scenario = (process.argv[2] ?? "pre_turn") as "pre_turn" | "context_error" | "lost_codex";
const codex = scenario === "lost_codex";
const provider = codex ? "openai" : "deepseek";
if (codex) setCodexHarnessForTest(true);
const convId = `auto-compact-recovery-check-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
let compactionCalls = 0;
let conversationCalls = 0;
const subscriberEvents: Array<Record<string, unknown>> = [];

invalidateCredentialsCache(provider);
create(convId, provider, codex ? "gpt-6.3-astra" : "deepseek-v4-pro", "auto compact recovery test");
const conversation = get(convId)!;
appendMessages(convId, [
  createStoredUserMessage("earlier request", conversation.model, 100),
  { role: "assistant", content: "earlier answer", metadata: null },
]);
const limit = getMaxContext(provider, conversation.model)!;
if (codex) {
  appendMessages(convId, [
    { role: "assistant", metadata: null, content: [{ type: "tool_use", name: "read", id: "call", input: {} }] },
    { role: "user", metadata: null, content: [{ type: "tool_result", tool_use_id: "call", content: "x".repeat(limit * 9) }],
      providerData: { codex: { cwd: "/lost", fingerprint: "old", threadId: "lost", mark: "m" } } },
  ]);
}
// Past the automatic threshold, under the real window.
conversation.lastContextTokens = scenario === "pre_turn" ? Math.floor(limit * 0.95) : 1_000;

const providerStream = (async (_provider, _messages, _model, _callbacks, options) => {
  if (options?.tracking?.source === "context_compaction") {
    compactionCalls += 1;
    if (codex) {
      if (JSON.stringify(_messages).length > limit) throw new Error("oversized archive submitted");
      return { text: "bounded checkpoint", thinking: "", stopReason: "stop" as const, blocks: [], toolCalls: [] };
    }
    return { text: "partial", thinking: "", stopReason: "max_tokens" as const, blocks: [], toolCalls: [] };
  }
  conversationCalls += 1;
  if (codex && !JSON.stringify(_messages).includes("bounded checkpoint")) throw new Error("missing checkpoint");
  if (scenario === "context_error") throw new Error("maximum context length exceeded");
  return {
    text: "answered anyway",
    thinking: "",
    stopReason: "stop" as const,
    blocks: [{ type: "text" as const, text: "answered anyway" }],
    toolCalls: [],
    inputTokens: 200,
    outputTokens: 10,
  };
}) as typeof streamMessage;

const server = {
  sendTo() {},
  broadcast() {},
  sendToSubscribers(_id: string, event: Record<string, unknown>) {
    subscriberEvents.push(event);
  },
  sendToSubscribersExcept() {},
  sendHistoryUpdatedToSubscribers() {},
  hasSubscribers() {
    return true;
  },
};

try {
  const outcome = await orchestrateSendMessage(
    server as never,
    {} as never,
    "req-send",
    convId,
    "new request",
    400,
    { onHeaders: () => {}, onComplete: () => {}, streamMessageFn: providerStream },
  );
  console.log(JSON.stringify({
    outcome: { ok: outcome.ok, error: outcome.error ?? null },
    compactionCalls,
    conversationCalls,
    errors: subscriberEvents
      .filter((event) => event.type === "system_message" && event.color === "error")
      .map((event) => event.text),
    warnings: subscriberEvents
      .filter((event) => event.type === "system_message" && event.color === "warning")
      .map((event) => event.text),
    transcriptWarning: conversation.messages.some((message) =>
      message.role === "system" && String(message.content).includes("Automatic context compaction failed")),
    lastUser: conversation.messages.filter((message) => message.role === "user").at(-1)?.content ?? null,
    lastAssistant: conversation.messages.filter((message) => message.role === "assistant").at(-1)?.content ?? null,
    activeContext: conversation.activeContext ?? null,
    streaming: isStreaming(convId),
  }));
} finally {
  remove(convId);
  invalidateCredentialsCache(provider);
}
