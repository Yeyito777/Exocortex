// Each scenario owns a fresh chat and provider stub in the compaction test process.
import type { streamMessage } from "./api";
import { appendMessages, create, get, remove } from "./conversations";
import { createStoredUserMessage, type StoredMessage } from "./messages";
import { estimateContextTokens } from "./context-compaction";
import { ContextWindowProviderError } from "./providers/errors";
import { orchestrateSendMessage } from "./orchestrator";
import { ensureConversationWorkspace } from "./workspace-service";

type Scenario = "resumed" | "fresh" | "elsewhere" | "lost" | "switched";

export async function runCheck(scenario: Scenario) {
  /** The canonical history is several windows long; only the session held it compacted. */
  const long = scenario === "elsewhere" || scenario === "lost" || scenario === "switched";
  const SWITCH_NOTICE = 'Claude account switched from "main" to "max2": "main" is at a usage limit.';
  const convId = `claude-code-compaction-check-${scenario}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let compactionCalls = 0;
  let conversationCalls = 0;
  let sentMessages = 0;
  let largestRequest = 0;
  let summarized = "";
  let handoff: string[] = [];
  const subscriberEvents: Array<Record<string, unknown>> = [];

  create(convId, "anthropic", "claude-opus-5-5", "claude code compaction test");
  const conversation = get(convId)!;
  const cwd = ensureConversationWorkspace(convId);
  // About 1M estimated tokens of history: past Exocortex's 90% trigger.
  const bulk = "x".repeat(4_000_000);
  const history: StoredMessage[] = [
    createStoredUserMessage(`earlier request ${bulk}`, conversation.model, 100),
    ...(long ? [
      { role: "assistant" as const, content: [{ type: "text" as const, text: "early finding" }, { type: "tool_use" as const, id: "old", name: "Bash", input: { command: bulk } }], metadata: null },
      { role: "user" as const, content: [{ type: "tool_result" as const, tool_use_id: "old", content: `old output ${bulk}` }], metadata: null },
    ] : []),
    {
      role: "assistant",
      content: "earlier answer",
      metadata: null,
      ...(scenario === "fresh" ? {} : scenario === "switched"
        // Written by Astra, whose Codex thread held it compacted; then /model moved the chat to Claude.
        ? { providerData: { codex: { threadId: "thread-1", mark: "m", cwd, fingerprint: "f" } } }
        : { providerData: { anthropic: { sessionId: "session-1", resumeAt: "entry-1", cwd: scenario === "elsewhere" ? "/another/folder" : cwd } } }),
    },
  ];
  appendMessages(convId, history);
  // Claude Code's real usage: over 90% of the window, under its own 967k trigger.
  conversation.lastContextTokens = 950_000;

  const providerStream = (async (_provider, messages, _model, callbacks, options) => {
    if (options?.tracking?.source === "context_compaction") {
      compactionCalls += 1;
      largestRequest = Math.max(largestRequest, estimateContextTokens(messages, "anthropic"));
      summarized += JSON.stringify(messages.map(message => message.content));
      return { text: "checkpoint summary", thinking: "", stopReason: "stop" as const, blocks: [], toolCalls: [] };
    }
    conversationCalls += 1;
    if (scenario === "lost" && conversationCalls === 1) throw new ContextWindowProviderError("Claude Code session session-1 is gone, and the whole conversation exceeds the model's context window.");
    largestRequest = Math.max(largestRequest, estimateContextTokens(messages, "anthropic"));
    sentMessages = messages.length;
    if (scenario === "switched") {
      const sent = JSON.stringify(messages.map(m => m.content));
      handoff = ["earlier request", "early finding", "old output", "earlier answer", "new request"].filter(text => sent.includes(text));
    }
    if (scenario === "resumed") callbacks.onProviderNotice?.(SWITCH_NOTICE);
    callbacks.onProviderCompaction?.({ trigger: "auto", preTokens: 968_000, postTokens: 41_000 });
    return {
      text: "answered",
      thinking: "",
      stopReason: "stop" as const,
      blocks: [{ type: "text" as const, text: "answered" }],
      toolCalls: [],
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
    return {
      outcome: { ok: outcome.ok, error: outcome.error ?? null },
      compactionCalls,
      conversationCalls,
      sentMessages,
      handoff,
      largestRequest,
      summarized: ["earlier request", "early finding", "old output", "earlier answer", "new request", "Claude Code session could not supply", "Codex thread could not supply"].filter(text => summarized.includes(text)),
      stored: conversation.messages.length,
      activeContextKind: conversation.activeContext?.kind ?? null,
      notices: subscriberEvents.filter((event) => event.type === "system_message").map((event) => event.text),
      transcriptNotices: conversation.messages.filter((message) => message.role === "system").map((message) => message.content),
      contextUpdates: subscriberEvents.filter((event) => event.type === "context_update").map((event) => event.contextTokens),
      lastAssistant: conversation.messages.filter((message) => message.role === "assistant").at(-1)?.content ?? null,
    };
  } finally {
    remove(convId);
  }
}

if (import.meta.main) console.log(JSON.stringify(await runCheck(process.argv[2] as Scenario)));
