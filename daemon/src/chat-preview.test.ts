import { expect, test } from "bun:test";
import { chatPreview } from "./chat-preview";
import type { ConversationLoadedEvent } from "./protocol";

test("a preview keeps relays, split replies and live status without transmitting hidden input", () => {
  const relay = "[Discord]\n→ Alice [owner]: hello\n[msg:1]";
  const paragraph = "The first part of the answer. ".repeat(25);
  const meta = { model: "gpt-5.4", startedAt: 1, endedAt: 2, tokens: 5 };
  const page: ConversationLoadedEvent = {
    type: "conversation_loaded", reqId: "open", convId: "chat", provider: "openai", model: meta.model,
    effort: "high", fastMode: false, toolOutputsIncluded: false, contextTokens: null,
    pendingAI: { metadata: null, blocks: [{ type: "text", text: "live work" }] },
    entries: [
      { type: "user", text: "background".repeat(7000), metadata: { ...meta, automation: { kind: "chrono_wake" } } },
      { type: "user", text: relay, metadata: { ...meta, automation: { kind: "external_notification" } } },
      { type: "ai", metadata: null, blocks: [
        { type: "thinking", text: "hidden" },
        { type: "text", text: paragraph },
      ] },
      { type: "ai", metadata: { ...meta, ownerReply: true }, blocks: [
        { type: "tool_call", toolName: "exo", toolCallId: "1", input: {}, summary: "visible call" },
        { type: "text", text: "Done." },
      ] },
    ],
  };
  const preview = chatPreview(page);
  expect(preview?.pendingMetadata).toBeNull();
  expect(preview?.entries).toMatchObject([
    { text: "" }, { text: relay }, { blocks: [{ text: paragraph }] },
    { blocks: [{ summary: "visible call" }, { text: "Done." }] },
  ]);
  expect(JSON.stringify(preview)).not.toContain("live work");
  expect(chatPreview({ ...page, entries: page.entries.slice(1) })).toBeNull();
  expect(chatPreview({ ...page, entries: [{ type: "user", text: "visible".repeat(9000) }] })).toBeNull();
});
