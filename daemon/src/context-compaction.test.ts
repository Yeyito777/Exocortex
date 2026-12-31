import { describe, expect, test } from "bun:test";
import {
  AUTO_COMPACTION_FRACTION,
  assertBoundedContextReplay,
  buildConversationApiContext,
  compactContextMessages,
  estimateContextTokens,
  lostSessionInput,
  isActiveContextCompatible,
  isContextWindowError,
  shouldAutoCompact,
} from "./context-compaction";
import { type MessageMetadata,
  createConversation, createStoredUserMessage, voiceMarker,
  createModelVisibleSystemNotice,
  activeContextCompactionHistoryCount,
  historyPrefixHash,
  isValidActiveContext,
  isValidActiveContextCached,
  rewindActiveContextToHistoryCount,
  type ActiveContext,
  type ApiMessage,
  type StoredMessage,
} from "./messages";
import { saveVoiceClips, saveVoiceTranscript } from "./voice-clips";
import { freezeReplayContent } from "./conversation-window";
import type { streamMessage } from "./api";
import { findStoredImage, imageIdForBytes } from "./attachments";
import { readFileSync } from "node:fs";
import { codexHistoryItems, splitCodexPending } from "./providers/openai/codex/prompt";
import { buildClaudeUserContent, planClaudePrompt } from "./providers/anthropic/prompt";
import { NonRetryableProviderError } from "./providers/errors";

test("standard and Daybreak Sol share reasoning scope without broadening model or account scope", () => {
  const conv = createConversation("daybreak-replay", "openai", "gpt-6-sol-daybreak");
  conv.messages = [
    { role: "user", content: "hello", metadata: null },
    { role: "assistant", content: [], metadata: null, providerData: { openai: {
      replayScope: { model: "gpt-6-sol", accountScope: "account-a" },
      reasoningItems: [{ id: "reasoning", encryptedContent: "opaque", summaries: ["safe summary"] }],
    } } },
  ];
  const before = structuredClone(conv);
  expect(buildConversationApiContext(conv, "account-a").messages[1].providerData).toEqual(conv.messages[1].providerData);
  expect(buildConversationApiContext(conv, "account-b").messages[1].providerData).toBeUndefined();
  conv.model = "gpt-6.1-sol";
  expect(buildConversationApiContext(conv, "account-a").messages[1].providerData).toBeUndefined();
  conv.model = before.model;
  expect(conv).toEqual(before);
});

test("the replay shares what the transcript has frozen and copies what can still change", () => {
  const conv = createConversation("replay-sharing", "anthropic", "claude-opus-5-5");
  conv.messages = [
    { role: "user", content: [{ type: "text", text: "proven" }], metadata: null },
    { role: "assistant", content: [{ type: "text", text: "new" }], metadata: { startedAt: 1, endedAt: 2, model: "claude-opus-5-5", tokens: 3 } },
  ];
  freezeReplayContent(conv.messages.slice(0, 1));
  const { messages } = buildConversationApiContext(conv);
  expect<unknown>(messages.map(({ role, content, metadata }) => ({ role, content, metadata }))).toEqual(conv.messages);
  expect(messages[0].content).toBe(conv.messages[0].content);
  (messages[1].content as Array<{ text: string }>)[0].text = "changed";
  (messages[1].metadata as MessageMetadata).tokens = 0;
  expect(conv.messages[1]).toMatchObject({ content: [{ text: "new" }], metadata: { tokens: 3 } });
});

test("a Claude Code conversation longer than twice its window still replays (its session holds the context)", () => {
  const conv = createConversation("long-claude", "anthropic", "claude-opus-5-5");
  conv.messages = [
    { role: "user", content: "x".repeat(9_000_000), metadata: null },
    { role: "assistant", content: [{ type: "text", text: "ok" }], metadata: null },
  ];
  expect(buildConversationApiContext(conv).messages).toHaveLength(2);
  const openai = createConversation("long-openai", "openai", "gpt-5.6-sol");
  openai.messages = structuredClone(conv.messages);
  expect(() => buildConversationApiContext(openai)).toThrow(/Refusing oversized/);
});

test("recognizes Claude Code's prompt-too-long as a context-window error", () => {
  expect(isContextWindowError(new Error("Claude Code: Prompt is too long: 1012345 tokens > 1000000 maximum"))).toBe(true);
  expect(isContextWindowError(new Error("Claude Code: rate limited"))).toBe(false);
});

function history(): StoredMessage[] {
  return [
    { role: "system_instructions", content: "be precise", metadata: null },
    { role: "user", content: "old question", metadata: null },
    { role: "assistant", content: "old answer", metadata: null },
    { role: "system", content: "visible retry marker", metadata: null },
    { role: "user", content: "new question", metadata: null },
  ];
}

function activeContext(messages: StoredMessage[]): ActiveContext {
  return {
    version: 1,
    kind: "openai_native",
    provider: "openai",
    model: "gpt-5.6-sol",
    accountScope: "account-a",
    messages: [
      { role: "user", content: "old question" },
      {
        role: "assistant",
        content: [],
        providerData: { openai: { compactionItems: [{ encryptedContent: "opaque" }] } },
      },
    ],
    transcriptHistoryCount: 2,
    transcriptPrefixHash: historyPrefixHash(messages, 2),
    windowId: "compact-test:1",
    windowNumber: 1,
    compactedAt: 123,
    compactionCount: 1,
  };
}

describe("automatic context compaction state", () => {
  test("replays a checkpoint plus only the history tail while preserving transcript-only entries", () => {
    const conv = createConversation("compact-test", "openai", "gpt-5.6-sol");
    conv.messages = history();
    conv.activeContext = activeContext(conv.messages);

    const replay = buildConversationApiContext(conv, "account-a");

    expect(replay.usedActiveContext).toBe(true);
    expect(replay.messages.map((message) => message.content)).toEqual([
      "old question",
      [],
      "new question",
    ]);
    expect(conv.messages).toHaveLength(5);
    expect(conv.messages[0].role).toBe("system_instructions");
    expect(conv.messages[3].role).toBe("system");
  });

  test("a retained Astra prompt resolves a late transcript after a checkpoint is reopened on Claude", () => {
    const id = crypto.randomUUID();
    const marker = voiceMarker(id);
    const base64 = Buffer.from("RIFF0000WAVEtest").toString("base64");
    saveVoiceClips(marker, [{ id, base64 }]);
    const conv = createConversation("compact-voice", "openai", "gpt-6.3-astra");
    const voice = createStoredUserMessage("use " + marker, conv.model, 1);
    conv.messages = [voice, { role: "assistant", content: "ok", metadata: null }];
    const checkpoint = createModelVisibleSystemNotice("summary", conv.model, "context_checkpoint");
    conv.activeContext = {
      ...activeContext(conv.messages), model: conv.model, kind: "plaintext",
      messages: [buildConversationApiContext(conv).messages[0], checkpoint],
    };
    const reopened = structuredClone(conv);
    reopened.provider = "anthropic";
    reopened.model = "claude-opus-5-5";
    saveVoiceTranscript(id, "the garden entrance");
    const replay = buildConversationApiContext(reopened);
    expect(replay.messages.map(m => m.content)).toEqual(["use the garden entrance", "summary"]);
    expect(reopened.activeContext).toEqual(conv.activeContext);
    expect(splitCodexPending(buildConversationApiContext(conv).messages, true).input.some(part => part.type === "audio")).toBe(true);
  });

  test("an oversized session handoff keeps the checkpoint representing the archived prefix", () => {
    const conv = createConversation("long-return", "anthropic", "claude-opus-5-5");
    const archived = 50_000;
    conv.messages = Array.from({ length: archived }, (_, i) => ({
      role: i % 2 ? "assistant" : "user", content: `archived ${i}`, metadata: null,
    }));
    const checkpoint = createModelVisibleSystemNotice("Earlier decision: keep the source files.", conv.model, "context_checkpoint");
    conv.activeContext = {
      ...activeContext(conv.messages), kind: "plaintext", messages: [checkpoint],
      transcriptHistoryCount: archived, transcriptPrefixHash: historyPrefixHash(conv.messages, archived),
    };
    // Codex has since compacted its own thread. Switching back to Claude
    // means recovering the oversized tail without reopening the archive.
    conv.messages.push(
      { role: "user", content: "first after checkpoint", metadata: null },
      { role: "assistant", content: "x".repeat(100_000), metadata: null, providerData: {
        codex: { threadId: "astra", mark: "m", cwd: "/work", fingerprint: "f" },
      } },
      { role: "user", content: "latest", metadata: null },
    );
    const { messages } = buildConversationApiContext(conv);
    expect(messages).toHaveLength(4);
    const recover = () => lostSessionInput(messages, estimateContextTokens(messages, conv.provider), 10_000, conv.provider, conv.model);
    const shortened = recover();
    expect(shortened.slice(0, 2).map(m => m.content)).toEqual([checkpoint.content, "first after checkpoint"]);
    expect(shortened.at(-1)?.content).toBe("latest");
    expect(estimateContextTokens(shortened, conv.provider)).toBeLessThan(10_000);
    // A checkpoint normally comes after the user prompts it retained.
    messages.unshift({ role: "user", content: "retained request" });
    const second = recover();
    expect(second.slice(0, 2).map(m => m.content)).toEqual(["retained request", checkpoint.content]);
    expect(second.filter(m => m.content === checkpoint.content)).toHaveLength(1);
  });

  test("history cursor remains valid when system instructions are inserted before it", () => {
    const messages = history().slice(1);
    const active = activeContext(messages);
    messages.unshift({ role: "system_instructions", content: "added later", metadata: null });

    expect(isValidActiveContext(active, messages)).toBe(true);
  });

  test("reuses validation while canonical history only appends after the immutable prefix", () => {
    const messages = history();
    const active = activeContext(messages);

    expect(isValidActiveContextCached(active, messages)).toBe(true);
    messages.push({ role: "assistant", content: "later answer", metadata: null });
    expect(isValidActiveContextCached(active, messages)).toBe(true);
  });

  test("cached validation does not hide replacement of compacted transcript content", () => {
    const messages = history();
    const active = activeContext(messages);
    expect(isValidActiveContextCached(active, messages)).toBe(true);

    messages[1] = { ...messages[1], content: "tampered old question" };
    expect(isValidActiveContextCached(active, messages)).toBe(false);
  });

  test("keeps legacy pressure notices visible but stops replaying their removed-tool instructions", () => {
    const conv = createConversation("legacy-warning", "openai", "gpt-5.6-sol");
    conv.messages = [
      { role: "user", content: "real prompt", metadata: null },
      {
        role: "user",
        content: "Use context list, stage, compact",
        metadata: { startedAt: 1, endedAt: 1, model: "gpt-5.6-sol", tokens: 0, system: true, kind: "context_warning" },
      },
    ];

    expect(buildConversationApiContext(conv, "account-a").messages.map((message) => message.content)).toEqual(["real prompt"]);
    expect(conv.messages).toHaveLength(2);
  });

  test("normalizes legacy explicit-null provider data before provider replay", () => {
    const conv = createConversation("legacy-null-provider-data", "openai", "gpt-5.6-sol");
    conv.messages = [{
      role: "user",
      content: "migrated prompt",
      metadata: null,
      providerData: null as never,
    }];

    const replay = buildConversationApiContext(conv, "account-a");

    expect(replay.messages).toHaveLength(1);
    expect(replay.messages[0].providerData).toBeUndefined();

    const represented = history();
    const active = activeContext(represented);
    active.messages.unshift({ role: "user", content: "migrated prompt", providerData: null as never });
    expect(isValidActiveContext(active, represented)).toBe(true);
  });

  test("rejects a checkpoint after represented transcript history is edited", () => {
    const messages = history();
    const active = activeContext(messages);
    messages[1] = { role: "user", content: "edited old question", metadata: null };

    expect(isValidActiveContext(active, messages)).toBe(false);
  });

  test("derives a legacy compaction boundary and rewinds only its mapped tail", () => {
    const messages: StoredMessage[] = [
      { role: "user", content: "represented", metadata: null },
      { role: "assistant", content: "represented answer", metadata: null },
      {
        role: "system",
        content: "--- Compaction finished ---",
        metadata: {
          startedAt: 123,
          endedAt: 123,
          model: "gpt-5.6-sol",
          tokens: 0,
          kind: "context_compaction_finished",
        },
      },
      { role: "user", content: "tail prompt", metadata: null },
      { role: "assistant", content: "tail answer", metadata: null },
    ];
    const active = activeContext(messages);
    active.messages.push(
      { role: "user", content: "tail prompt" },
      { role: "assistant", content: "tail answer" },
    );
    active.transcriptHistoryCount = 4;
    active.transcriptPrefixHash = historyPrefixHash(messages, 4);

    expect(activeContextCompactionHistoryCount(active, messages)).toBe(2);
    const truncated = messages.slice(0, 3);
    const rewound = rewindActiveContextToHistoryCount(active, truncated, 2);
    expect(rewound?.messages).toEqual(active.messages.slice(0, 2));
    expect(rewound?.transcriptHistoryCount).toBe(2);
    expect(isValidActiveContext(rewound, truncated)).toBe(true);
  });

  test("rejects malformed native and plaintext checkpoint payloads", () => {
    const messages = history();
    const native = activeContext(messages);
    native.messages[1].providerData = { openai: { compactionItems: [] } };
    expect(isValidActiveContext(native, messages)).toBe(false);

    native.messages[1].providerData = {
      openai: { compactionItems: [{ encryptedContent: "one" }, { encryptedContent: "two" }] },
    };
    expect(isValidActiveContext(native, messages)).toBe(false);

    const plaintext: ActiveContext = {
      ...activeContext(messages),
      kind: "plaintext",
      provider: "deepseek",
      model: "deepseek-v4-pro",
      accountScope: undefined,
      messages: [{ role: "user", content: "unmarked summary" }],
    };
    expect(isValidActiveContext(plaintext, messages)).toBe(false);
  });

  test("keeps Claude Code resume points in derived replay and rejects malformed ones", () => {
    const messages = history();
    const active = activeContext(messages);
    expect(isValidActiveContext(active, messages)).toBe(true);
    const user = active.messages[0];
    user.providerData = { anthropic: { sessionId: "s1", resumeAt: "u1", cwd: "/work" } };
    expect(isValidActiveContext(active, messages)).toBe(true);
    user.providerData = { anthropic: { sessionId: "s1" } } as never;
    expect(isValidActiveContext(active, messages)).toBe(false);
  });

  test("rejects malformed blocks and orphaned tool results in derived replay", () => {
    const messages = history();
    const native = activeContext(messages);
    native.messages.push({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "missing-call", content: "orphan" }],
    });
    expect(isValidActiveContext(native, messages)).toBe(false);

    native.messages = [{
      role: "assistant",
      content: [{ type: "tool_use", id: "call-1", name: "read", input: {} }],
      providerData: { openai: { compactionItems: [{ encryptedContent: "opaque" }] } },
    }];
    expect(isValidActiveContext(native, messages)).toBe(false);

    native.messages = [{ role: "user", content: [{ type: "text", text: 42 } as never] }];
    expect(isValidActiveContext(native, messages)).toBe(false);

    native.messages = [
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "call-1", name: "read", input: {} }],
        providerData: { openai: { compactionItems: [{ encryptedContent: "opaque" }] } },
      },
      { role: "user", content: "intervening prompt" },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call-1", content: "late" }] },
    ];
    expect(isValidActiveContext(native, messages)).toBe(false);

    native.messages = [
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "call-1", name: "read", input: {} }],
        providerData: { openai: { compactionItems: [{ encryptedContent: "opaque" }] } },
      },
      {
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: "call-1",
          content: [{ type: "bogus", payload: "silently dropped" }],
        }],
      },
    ];
    expect(isValidActiveContext(native, messages)).toBe(false);
  });

  test("native checkpoints are model-portable within one OpenAI account; plaintext crosses providers only without scoped replay", () => {
    const active = activeContext(history());
    expect(isActiveContextCompatible(active, "openai", "gpt-5.6-sol", "account-a")).toBe(true);
    expect(isActiveContextCompatible(active, "openai", "gpt-5.6-sol", "account-b")).toBe(false);
    expect(isActiveContextCompatible(active, "openai", "gpt-5.5", "account-a")).toBe(true);
    expect(isActiveContextCompatible(active, "openai", "gpt-6-astra", "account-a")).toBe(true);
    expect(isActiveContextCompatible(active, "deepseek", "deepseek-v4-pro")).toBe(false);

    active.kind = "plaintext";
    expect(isActiveContextCompatible(active, "deepseek", "deepseek-v4-pro")).toBe(false);
    active.messages = [{
      role: "user",
      content: "portable summary",
      metadata: { startedAt: 1, endedAt: 1, model: "gpt-5.6-sol", tokens: 0, system: true, kind: "context_checkpoint" },
    }];
    expect(isActiveContextCompatible(active, "deepseek", "deepseek-v4-pro")).toBe(true);

    active.messages.push({
      role: "assistant",
      content: [],
      providerData: {
        openai: {
          reasoningItems: [{ id: "reasoning-1", encryptedContent: "scoped", summaries: ["visible summary"] }],
        },
      },
    });
    expect(isActiveContextCompatible(active, "openai", "gpt-5.6-sol", "account-a")).toBe(true);
    expect(isActiveContextCompatible(active, "openai", "gpt-5.6-sol", "account-b")).toBe(false);
    expect(isActiveContextCompatible(active, "deepseek", "deepseek-v4-pro")).toBe(false);
  });

  test("sanitizes scoped reasoning in a never-compacted transcript after an account or model switch", () => {
    const conv = createConversation("ordinary-switch", "openai", "gpt-5.6-sol");
    conv.messages = [
      { role: "user", content: "question", metadata: null },
      {
        role: "assistant",
        content: [{ type: "thinking", thinking: "safe visible summary", signature: "sig" }],
        metadata: null,
        providerData: {
          openai: {
            replayScope: { model: "gpt-5.6-sol", accountScope: "account-a" },
            reasoningItems: [{ id: "reasoning-old", encryptedContent: "account-a-secret", summaries: ["safe visible summary"] }],
          },
        },
      },
    ];
    const canonicalBeforeProjection = structuredClone(conv.messages);

    const matching = buildConversationApiContext(conv, "account-a");
    expect(matching.messages[1].providerData?.openai?.reasoningItems?.[0]?.encryptedContent).toBe("account-a-secret");

    const switchedAccount = buildConversationApiContext(conv, "account-b");
    expect(switchedAccount.messages[1].providerData).toBeUndefined();
    expect(switchedAccount.messages[1].content).toEqual([
      { type: "text", text: "[Prior assistant reasoning summary]\nsafe visible summary" },
    ]);
    expect(conv.messages).toEqual(canonicalBeforeProjection);

    conv.model = "gpt-5.5";
    expect(buildConversationApiContext(conv, "account-a").messages[1].providerData).toBeUndefined();
  });

  test("conservatively sanitizes legacy unscoped reasoning without a proving checkpoint", () => {
    const conv = createConversation("legacy-unscoped", "openai", "gpt-5.6-sol");
    conv.messages = [{
      role: "assistant",
      content: [],
      metadata: null,
      providerData: {
        openai: {
          reasoningItems: [{ id: "legacy", encryptedContent: "unknown-account", summaries: ["legacy summary"] }],
        },
      },
    }];

    const replay = buildConversationApiContext(conv, "account-a");
    expect(replay.messages[0].providerData).toBeUndefined();
    expect(replay.messages[0].content).toEqual([
      { type: "text", text: "[Prior assistant reasoning summary]\nlegacy summary" },
    ]);
  });

  test("sanitizes a clean portable checkpoint tail when its response scope changed", () => {
    const conv = createConversation("portable-tail", "openai", "gpt-5.6-sol");
    conv.messages = history();
    const checkpoint: ActiveContext = {
      ...activeContext(conv.messages),
      kind: "plaintext",
      provider: "deepseek",
      model: "deepseek-v4-pro",
      accountScope: undefined,
      messages: [{
        role: "user",
        content: "portable checkpoint",
        metadata: { startedAt: 1, endedAt: 1, model: "deepseek-v4-pro", tokens: 0, system: true, kind: "context_checkpoint" },
      }],
      transcriptHistoryCount: 2,
      transcriptPrefixHash: historyPrefixHash(conv.messages, 2),
    };
    conv.activeContext = checkpoint;
    conv.messages[4] = {
      role: "assistant",
      content: [],
      metadata: null,
      providerData: {
        openai: {
          replayScope: { model: "gpt-5.6-sol", accountScope: "account-a" },
          reasoningItems: [{ id: "tail", encryptedContent: "old-account", summaries: ["tail summary"] }],
        },
      },
    };

    const replay = buildConversationApiContext(conv, "account-b");
    expect(replay.usedActiveContext).toBe(true);
    expect(replay.messages.at(-1)?.providerData).toBeUndefined();
    expect(replay.messages.at(-1)?.content).toEqual([
      { type: "text", text: "[Prior assistant reasoning summary]\ntail summary" },
    ]);
  });

  test("hard fails without discarding the checkpoint when its provider is incompatible", () => {
    const conv = createConversation("switch-provider", "openai", "gpt-5.6-sol");
    conv.messages = history();
    conv.messages[2].content = [{ type: "thinking", thinking: "visible old reasoning", signature: "sig" }];
    conv.messages[2].providerData = {
      openai: {
        reasoningItems: [{ id: "reasoning-old", encryptedContent: "account-a-secret", summaries: ["visible old reasoning"] }],
      },
    };
    conv.activeContext = activeContext(conv.messages);
    conv.provider = "deepseek";
    conv.model = "deepseek-v4-pro";

    const before = structuredClone(conv);
    expect(() => buildConversationApiContext(conv)).toThrow(/Refusing to rebuild or compact the full conversation archive/);
    expect(conv).toEqual(before);
  });

  test("reuses native checkpoints across models, retaining the tail and sanitizing old reasoning", () => {
    for (const stamped of [false, true]) {
      const conv = createConversation("portable-native", "openai", "gpt-6-astra");
      conv.messages = history();
      conv.activeContext = activeContext(conv.messages);
      if (stamped) conv.activeContext.messages[1].providerData!.openai!.replayScope = {
        model: "gpt-5.6-sol", accountScope: "account-a",
      };
      conv.messages.push({role: "assistant", content: [], metadata: null, providerData: {openai: {
        replayScope: {model: "gpt-5.6-sol", accountScope: "account-a"},
        reasoningItems: [{id: "old", encryptedContent: "old-reasoning", summaries: ["safe summary"]}],
      }}});
      const before = structuredClone(conv);
      const replay = buildConversationApiContext(conv, "account-a");
      expect(replay.usedActiveContext).toBe(true);
      expect(replay.messages[1].providerData?.openai?.compactionItems?.[0]?.encryptedContent).toBe("opaque");
      expect(replay.tailMessages[0].content).toBe("new question");
      expect(replay.tailMessages[1].providerData).toBeUndefined();
      expect(conv).toEqual(before);
      expect(() => buildConversationApiContext(conv, "account-b")).toThrow(/incompatible/);
      expect(() => buildConversationApiContext(conv)).toThrow(/incompatible/);
    }
  });

  test("invalid checkpoint hard fails repeatedly without archive reconstruction", () => {
    const conv = createConversation("invalid-native", "openai", "gpt-6-astra");
    conv.messages = history();
    conv.activeContext = activeContext(conv.messages);
    conv.activeContext.transcriptPrefixHash = "invalid";
    const before = structuredClone(conv);
    for (let i = 0; i < 2; i++) expect(() => buildConversationApiContext(conv, "account-a")).toThrow(/invalid/);
    expect(conv).toEqual(before);
  });

  test("oversized input fails before any compaction provider request or fallback", async () => {
    let requests = 0;
    const streamMessageFn = (async () => { requests++; throw new Error("must not submit"); }) as typeof streamMessage;
    await expect(compactContextMessages([{role: "user", content: "x".repeat(100_000)}], {
      provider: "openai", model: "gpt-6-astra", contextLimit: 10_000, streamMessageFn,
    })).rejects.toThrow(/Refusing oversized/);
    expect(requests).toBe(0);
    expect(() => assertBoundedContextReplay(12_474_934, 272_000)).toThrow(/Refusing oversized/);
    expect(() => assertBoundedContextReplay(Infinity, 272_000)).toThrow(/Refusing oversized/);
    expect(() => assertBoundedContextReplay(1_000_000, null)).toThrow(/Refusing oversized/);
    expect(() => assertBoundedContextReplay(280_000, 272_000)).not.toThrow();
  });

  test("a rejected checkpoint hard fails without a plaintext fallback request", async () => {
    let requests = 0;
    const streamMessageFn = (async () => { requests++; throw new NonRetryableProviderError("invalid encrypted checkpoint"); }) as typeof streamMessage;
    await expect(compactContextMessages(activeContext(history()).messages, {
      provider: "openai", model: "gpt-6-astra", contextLimit: 272_000, streamMessageFn,
    })).rejects.toThrow(/invalid encrypted checkpoint/);
    expect(requests).toBe(1);
  });

  test("returning to Claude after 25,000 Astra turns does not charge Claude for omitted reasoning", () => {
    const messages: ApiMessage[] = [{
      role: "assistant", content: "before switch",
      providerData: { anthropic: { sessionId: "session", cwd: "/work", resumeAt: "previous" } },
    }];
    const thinking = "private".repeat(50);
    for (let i = 0; i < 25_000; i++) {
      messages.push(
        { role: "user", content: "check" },
        { role: "assistant", content: [
          { type: "thinking", thinking, signature: "" },
          { type: "text", text: "ok" },
        ], providerData: { codex: { threadId: "astra", mark: String(i), cwd: "/work", fingerprint: "f" } } },
      );
    }
    messages.push({ role: "user", content: "continue" });
    const { resume, pending } = planClaudePrompt(messages, "/work");
    expect(resume?.resumeAt).toBe("previous");
    const prompt = buildClaudeUserContent(pending);
    expect(JSON.stringify(prompt)).not.toContain(thinking);
    const projected = estimateContextTokens(pending, "anthropic");
    expect(() => assertBoundedContextReplay(projected, 1_000_000)).not.toThrow();
    expect(shouldAutoCompact(projected, 1_000_000)).toBe(false);
    const sent = prompt.reduce((sum, part) => sum + (part.type === "text" ? part.text.length : 0), 0);
    expect(projected).toBe(Math.ceil(sent / 4));
    expect(estimateContextTokens(pending, "deepseek")).toBeGreaterThan(2_000_000);
  });

  function screenshot() {
    // A one-pixel frame on a 2048-square GIF canvas.
    const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
    gif.writeUInt16LE(2048, 6);
    gif.writeUInt16LE(2048, 8);
    return { type: "image" as const, source: { type: "base64" as const, media_type: "image/gif", data: gif.toString("base64") } };
  }

  test("Astra does not compact for historical Claude screenshots beyond its replay cap", () => {
    const picture = screenshot();
    const pending: ApiMessage[] = [];
    for (let i = 0; i < 800; i++) {
      const id = "toolu_" + i;
      pending.push(
        { role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [picture] }] },
      );
    }
    pending.push({ role: "user", content: Array(10).fill(picture) });
    const { history, input } = splitCodexPending(pending);
    expect(codexHistoryItems(history).filter(item => item.type === "message")).toHaveLength(5);
    expect(input).toHaveLength(10);
    const estimate = estimateContextTokens(history, "openai");
    expect(shouldAutoCompact(estimate, 272_000)).toBe(false);
    expect(estimate).toBeGreaterThanOrEqual(5 * 765);
    expect(estimateContextTokens(pending, "openai") - estimate).toBe(10 * 765);
  });

  test("Claude replay counts tool labels and caps historical images independently of new uploads", () => {
    const picture = screenshot();
    const pending: ApiMessage[] = [];
    for (let i = 0; i < 500; i++) {
      const id = "call_" + i;
      pending.push(
        { role: "assistant", content: [{ type: "tool_use", id, name: "Read", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [picture] }] },
      );
    }
    const estimate = estimateContextTokens(pending, "anthropic");
    expect(estimate).toBeLessThan(60_000); // at most eight 5k images plus labels
    expect(estimate).toBeGreaterThan(40_000);
    pending.push({ role: "user", content: [picture, picture] });
    expect(estimateContextTokens(pending, "anthropic") - estimate).toBeGreaterThanOrEqual(10_000);
  });

  test("uses the Codex-style ninety percent automatic threshold", () => {
    expect(AUTO_COMPACTION_FRACTION).toBe(0.9);
    expect(shouldAutoCompact(89_999, 100_000)).toBe(false);
    expect(shouldAutoCompact(90_000, 100_000)).toBe(true);
  });

  test("charges opaque native checkpoints in replay token estimates", () => {
    const estimated = estimateContextTokens([{
      role: "assistant",
      content: [],
      providerData: { openai: { compactionItems: [{ encryptedContent: "x".repeat(40_000) }] } },
    }], "openai");

    expect(estimated).toBeGreaterThanOrEqual(10_000);
  });

  test("installs exactly one native OpenAI checkpoint and retains original user requests", async () => {
    let sawCompactionRequest = false;
    const fakeStream: typeof streamMessage = async (_provider, _messages, _model, _callbacks, options) => {
      sawCompactionRequest = options?.compaction === true;
      return {
        text: "",
        thinking: "",
        stopReason: "stop",
        blocks: [],
        toolCalls: [],
        inputTokens: 330_000,
        outputTokens: 1,
        compactionItems: [{ id: "cmp_1", encryptedContent: "opaque" }],
        assistantProviderData: {
          openai: {
            replayScope: { model: "gpt-5.6-sol", accountScope: "verified-account" },
            compactionItems: [{ id: "cmp_1", encryptedContent: "opaque" }],
          },
        },
      };
    };

    const result = await compactContextMessages([
      { role: "user", content: "original request" },
      { role: "assistant", content: [{ type: "text", text: "old answer" }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "large output" }] },
    ], {
      provider: "openai",
      model: "gpt-5.6-sol",
      accountScope: "pre-verification-account",
      reason: "pre_turn",
      streamMessageFn: fakeStream,
    });

    expect(sawCompactionRequest).toBe(true);
    expect(result.kind).toBe("openai_native");
    expect(result.messages).toHaveLength(2);
    expect(result.messages[0].content).toBe("original request");
    expect(result.messages[1].providerData?.openai?.compactionItems).toEqual([
      { id: "cmp_1", encryptedContent: "opaque" },
    ]);
    expect(result.messages[1].providerData?.openai?.replayScope?.accountScope).toBe("verified-account");
    expect(result.accountScope).toBe("verified-account");
  });

  test("accepts one completed native checkpoint alongside ignored function-call output", async () => {
    const fakeStream: typeof streamMessage = async () => ({
      text: "",
      thinking: "",
      stopReason: "tool_use",
      blocks: [],
      toolCalls: [{ id: "ignored", name: "read", input: { file_path: "/tmp/a" } }],
      compactionItems: [{ encryptedContent: "valid-checkpoint" }],
    });

    const result = await compactContextMessages([{ role: "user", content: "compact me" }], {
      provider: "openai",
      model: "gpt-5.6-sol",
      reason: "tool_round",
      streamMessageFn: fakeStream,
    });

    expect(result.kind).toBe("openai_native");
    expect(result.messages.at(-1)?.providerData?.openai?.compactionItems).toEqual([
      { encryptedContent: "valid-checkpoint" },
    ]);
  });

  test("rejects duplicate streamed checkpoint completions even when they collapse to one map slot", async () => {
    let request = 0;
    let fallbackWarning = "";
    const fakeStream: typeof streamMessage = async (_provider, _messages, _model, _callbacks, options) => {
      request += 1;
      if (options?.compaction) {
        return {
          text: "",
          thinking: "",
          stopReason: "stop",
          blocks: [],
          toolCalls: [],
          compactionItems: [{ encryptedContent: "last-map-value" }],
          compactionDoneCount: 2,
          responseCompleted: true,
        };
      }
      // The text comes only once all of it is written, after minutes of silence.
      expect(options?.maxSilenceMs).toBeGreaterThan(10 * 60_000);
      return {
        text: "faithful plaintext fallback",
        thinking: "",
        stopReason: "stop",
        blocks: [{ type: "text", text: "faithful plaintext fallback" }],
        toolCalls: [],
      };
    };

    const result = await compactContextMessages([{ role: "user", content: "original" }], {
      provider: "openai",
      model: "gpt-5.6-sol",
      contextLimit: 400_000,
      onPlaintextFallback: (warning) => {
        fallbackWarning = warning;
      },
      streamMessageFn: fakeStream,
    });

    expect(request).toBe(5);
    expect(result.kind).toBe("plaintext");
    expect(fallbackWarning).toContain("OpenAI server-side context compaction failed");
    expect(fallbackWarning).toContain("after exhausting its retries");
    expect(fallbackWarning).toContain("falling back to a model-generated plaintext checkpoint");
    expect(fallbackWarning).toContain("expected exactly 1");
  });

  test("retries malformed native checkpoint responses three times before succeeding", async () => {
    let request = 0;
    let fallbackWarning = "";
    let resets = 0;
    const retryAttempts: number[] = [];
    const fakeStream: typeof streamMessage = async () => {
      request += 1;
      if (request < 4) {
        return {
          text: "",
          thinking: "",
          stopReason: "stop",
          blocks: [],
          toolCalls: [],
          compactionItems: [],
          compactionDoneCount: 0,
          responseCompleted: true,
        };
      }
      return {
        text: "",
        thinking: "",
        stopReason: "stop",
        blocks: [],
        toolCalls: [],
        compactionItems: [{ encryptedContent: "valid-fourth-attempt" }],
        compactionDoneCount: 1,
        responseCompleted: true,
      };
    };

    const result = await compactContextMessages([{ role: "user", content: "original" }], {
      provider: "openai",
      model: "gpt-5.6-sol",
      contextLimit: 400_000,
      turnSession: {
        close() {},
        resetAfterCompaction: async () => {
          resets += 1;
        },
      },
      onPlaintextFallback: (warning) => {
        fallbackWarning = warning;
      },
      onNativeRetry: (attempt) => {
        retryAttempts.push(attempt);
      },
      streamMessageFn: fakeStream,
    });

    expect(request).toBe(4);
    expect(resets).toBe(3);
    expect(retryAttempts).toEqual([1, 2, 3]);
    expect(result.kind).toBe("openai_native");
    expect(result.messages.at(-1)?.providerData?.openai?.compactionItems).toEqual([
      { encryptedContent: "valid-fourth-attempt" },
    ]);
    expect(fallbackWarning).toBe("");
  });

  test("shares the four-request malformed-response cap with transport attempts", async () => {
    const nativeBudgetSnapshots: number[] = [];
    const retryAttempts: number[] = [];
    let nativeCalls = 0;
    const fakeStream: typeof streamMessage = async (_provider, _messages, _model, _callbacks, options) => {
      if (!options?.compaction) {
        return {
          text: "plaintext after shared budget",
          thinking: "",
          stopReason: "stop",
          blocks: [{ type: "text", text: "plaintext after shared budget" }],
          toolCalls: [],
        };
      }

      nativeCalls += 1;
      const budget = options.requestBudget!;
      if (nativeCalls === 1) {
        // The custom stream seam represents one request itself (already charged
        // by context-compaction). Charge one additional simulated transport
        // retry before returning a malformed completed response.
        budget.attempts += 1;
      }
      nativeBudgetSnapshots.push(budget.attempts);
      return {
        text: "",
        thinking: "",
        stopReason: "stop",
        blocks: [],
        toolCalls: [],
        compactionItems: [],
        compactionDoneCount: 0,
        responseCompleted: true,
      };
    };

    const result = await compactContextMessages([{ role: "user", content: "original" }], {
      provider: "openai",
      model: "gpt-5.6-sol",
      contextLimit: 400_000,
      onNativeRetry: (attempt) => retryAttempts.push(attempt),
      streamMessageFn: fakeStream,
    });

    expect(nativeCalls).toBe(3);
    expect(nativeBudgetSnapshots).toEqual([2, 3, 4]);
    expect(retryAttempts).toEqual([2, 3]);
    expect(result.kind).toBe("plaintext");
  });

  test("creates a portable plaintext checkpoint for non-OpenAI providers", async () => {
    const fakeStream: typeof streamMessage = async () => ({
      text: "Goal, decisions, completed work, and next steps.",
      thinking: "",
      stopReason: "stop",
      blocks: [{ type: "text", text: "Goal, decisions, completed work, and next steps." }],
      toolCalls: [],
      inputTokens: 50_000,
      outputTokens: 100,
    });

    const result = await compactContextMessages([
      { role: "user", content: "portable request" },
      { role: "assistant", content: "work in progress" },
    ], {
      provider: "deepseek",
      model: "deepseek-v4-pro",
      reason: "provider_switch",
      streamMessageFn: fakeStream,
    });

    expect(result.kind).toBe("plaintext");
    expect(result.messages.at(-1)?.metadata).toMatchObject({ system: true, kind: "context_checkpoint" });
    expect(String(result.messages.at(-1)?.content)).toContain("Goal, decisions, completed work, and next steps.");
  });

  test("does not accept a nonempty but incomplete plaintext checkpoint", async () => {
    const fakeStream: typeof streamMessage = async () => ({
      text: "partial checkpoint",
      thinking: "",
      stopReason: "max_tokens",
      blocks: [{ type: "text", text: "partial checkpoint" }],
      toolCalls: [],
      inputTokens: 50_000,
      outputTokens: 12_000,
    });

    await expect(compactContextMessages([
      { role: "user", content: "do not lose this" },
    ], {
      provider: "deepseek",
      model: "deepseek-v4-pro",
      reason: "pre_turn",
      streamMessageFn: fakeStream,
    })).rejects.toThrow("Plaintext compaction did not complete");
  });

  test("hierarchically summarizes a bounded tool-round overshoot without dropping the prefix", async () => {
    let calls = 0;
    const fakeStream: typeof streamMessage = async (_provider, requestMessages) => {
      calls += 1;
      const input = requestMessages.map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content)).join("\n");
      const preserved = ["EARLY_REQUIRED_MARKER", "LATE_REQUIRED_MARKER"]
        .filter((marker) => input.includes(marker));
      return {
        text: `checkpoint call ${calls}: ${preserved.join(" ")}`,
        thinking: "",
        stopReason: "stop",
        blocks: [{ type: "text", text: `checkpoint call ${calls}: ${preserved.join(" ")}` }],
        toolCalls: [],
        inputTokens: 1_000,
        outputTokens: 20,
      };
    };

    const result = await compactContextMessages([
      { role: "user", content: `EARLY_REQUIRED_MARKER\n${"a".repeat(20_000)}` },
      { role: "assistant", content: `middle\n${"b".repeat(20_000)}` },
      { role: "user", content: `LATE_REQUIRED_MARKER\n${"c".repeat(20_000)}` },
    ], {
      provider: "deepseek",
      model: "deepseek-v4-pro",
      contextLimit: 10_000,
      reason: "pre_turn",
      streamMessageFn: fakeStream,
    });

    expect(calls).toBeGreaterThan(2);
    expect(String(result.messages.at(-1)?.content)).toContain("EARLY_REQUIRED_MARKER");
    expect(String(result.messages.at(-1)?.content)).toContain("LATE_REQUIRED_MARKER");
  });

  test("segmented compaction preserves tool data tagged as image without embedded pixels", async () => {
    const requests: string[] = [];
    const input = { type: "image", source: "diagram.svg", caption: "CURRENT_CAPTION" };
    await compactContextMessages([
      { role: "user", content: "a".repeat(40_000) },
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: "search", input }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: [
        { type: "image", image_id: "stored-diagram", path: "result.png" },
      ] }] },
    ], {
      provider: "deepseek", model: "deepseek-v4-pro", contextLimit: 10_000,
      streamMessageFn: async (_provider, messages) => {
        requests.push(String(messages[0].content));
        return { text: "checkpoint", thinking: "", stopReason: "stop", blocks: [], toolCalls: [] };
      },
    });
    expect(requests.some(text => text.includes(JSON.stringify(input)))).toBe(true);
    expect(requests.some(text => text.includes("stored-diagram"))).toBe(true);
  });

  test("segmented compaction leaves out another family's thinking and keeps the model's own", async () => {
    const requests: string[] = [];
    const fakeStream: typeof streamMessage = async (_provider, requestMessages) => {
      requests.push(JSON.stringify(requestMessages));
      return { text: "checkpoint", thinking: "", stopReason: "stop", blocks: [], toolCalls: [] };
    };
    const thought = (thinking: string, text: string, extra: Pick<StoredMessage, "providerData">) =>
      ({ role: "assistant" as const, content: [{ type: "thinking" as const, thinking, signature: "" }, { type: "text" as const, text }], ...extra });
    await compactContextMessages([
      { role: "user", content: `question ${"a".repeat(60_000)}` },
      thought("GEMINI_THOUGHT", "GEMINI_ANSWER", { providerData: { gemini: { sessionId: "s", mark: "m", cwd: "/work" } } }),
      thought("OWN_THOUGHT", "OWN_ANSWER", {}),
      { role: "user", content: "continue" },
    ], { provider: "deepseek", model: "deepseek-v4-pro", contextLimit: 10_000, reason: "pre_turn", streamMessageFn: fakeStream });
    const sent = requests.join("\n");
    expect(requests.length).toBeGreaterThan(1);
    for (const kept of ["GEMINI_ANSWER", "OWN_ANSWER", "OWN_THOUGHT"]) expect(sent).toContain(kept);
    expect(sent).not.toContain("GEMINI_THOUGHT");
  });

  test("adaptively resegments when the provider rejects a high-density summary input", async () => {
    let calls = 0;
    const fakeStream: typeof streamMessage = async (_provider, requestMessages) => {
      calls += 1;
      const input = requestMessages.map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content)).join("\n");
      if (input.length > 15_000) throw new Error("maximum context length exceeded");
      const markers = ["DENSE_EARLY", "DENSE_LATE"].filter((marker) => input.includes(marker));
      return {
        text: `adaptive summary ${markers.join(" ")}`,
        thinking: "",
        stopReason: "stop",
        blocks: [],
        toolCalls: [],
      };
    };

    const result = await compactContextMessages([{
      role: "user",
      content: `DENSE_EARLY${"界".repeat(76_000)}DENSE_LATE`,
    }], {
      provider: "deepseek",
      model: "deepseek-v4-pro",
      contextLimit: 1_000_000,
      reason: "context_error",
      streamMessageFn: fakeStream,
    });

    expect(calls).toBeGreaterThan(4);
    expect(String(result.messages.at(-1)?.content)).toContain("DENSE_EARLY");
    expect(String(result.messages.at(-1)?.content)).toContain("DENSE_LATE");
  });

  test("a single segment already merged after a context rejection needs no further summary", async () => {
    let completed = 0;
    const result = await compactContextMessages([{ role: "user", content: "界".repeat(22_000) }], {
      provider: "anthropic", model: "claude-opus-5-5", contextLimit: 32_000,
      streamMessageFn: async (_provider, messages) => {
        // The estimate fits one segment. The provider can only accept half.
        if (String(messages[0].content).length > 15_000) throw new Error("maximum context length exceeded");
        completed++;
        return {
          text: "checkpoint " + completed, thinking: "", stopReason: "stop", blocks: [], toolCalls: [],
          inputTokens: 100, outputTokens: 10,
        };
      },
    });

    expect(completed).toBe(3); // left, right, merge
    expect(String(result.messages.at(-1)?.content)).toContain("checkpoint 3");
    expect(result.inputTokens).toBe(300);
    expect(result.outputTokens).toBe(30);
  });

  test("hierarchically compacts oversized multimodal history into durable image references", async () => {
    const png = (width: number, height: number, fill: number) => {
      const bytes = Buffer.alloc(6_000, fill);
      bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
      bytes.writeUInt32BE(13, 8);
      bytes.write("IHDR", 12, "ascii");
      bytes.writeUInt32BE(width, 16);
      bytes.writeUInt32BE(height, 20);
      return bytes;
    };
    const oldImage = png(800, 600, 1);
    const newImage = png(640, 480, 2);
    const oldId = imageIdForBytes(oldImage);
    const requests: string[] = [];
    const fakeStream: typeof streamMessage = async (_provider, requestMessages) => {
      const input = requestMessages.map((message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content)).join("\n");
      requests.push(input);
      const kept = [oldId, "OLD_CAPTION", "LATE_MARKER"].filter((marker) => input.includes(marker));
      return {
        text: `summary ${kept.join(" ")}`,
        thinking: "",
        stopReason: "stop",
        blocks: [],
        toolCalls: [],
      };
    };
    const newestUser = {
      role: "user" as const,
      content: [
        { type: "image" as const, source: { type: "base64" as const, media_type: "image/png", data: newImage.toString("base64") } },
        { type: "text" as const, text: "what about this one?" },
      ],
    };

    const result = await compactContextMessages([
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: "image/png", data: oldImage.toString("base64") } },
          { type: "text", text: `OLD_CAPTION the failing dashboard\n${"a".repeat(20_000)}` },
        ],
      },
      { role: "assistant", content: `middle\n${"b".repeat(20_000)}` },
      { role: "user", content: `LATE_MARKER\n${"c".repeat(20_000)}` },
      newestUser,
    ], {
      provider: "anthropic",
      model: "claude-opus-5-5",
      contextLimit: 10_000,
      reason: "pre_turn",
      streamMessageFn: fakeStream,
    });

    // The segments carry references, never pixels.
    expect(requests.length).toBeGreaterThan(2);
    const segments = requests.join("\n");
    expect(segments).not.toContain(oldImage.toString("base64").slice(0, 200));
    const stored = findStoredImage(oldId);
    expect(stored?.mediaType).toBe("image/png");
    expect(readFileSync(stored!.path).equals(oldImage)).toBe(true);
    expect(segments).toContain(`"image_id":"${oldId}"`);
    expect(segments).toContain(`"path":"${stored!.path}"`);
    expect(segments).toContain(`"width":800,"height":600`);
    expect(segments).toContain("keep each image's path");
    const checkpoint = String(result.messages.at(-1)?.content);
    expect(checkpoint).toContain(oldId);
    expect(checkpoint).toContain("OLD_CAPTION");
    expect(checkpoint).toContain("LATE_MARKER");
    // The newest user message keeps its image verbatim for the live turn.
    expect(result.messages).toContainEqual(newestUser);
  });

  test("refuses archives past the replay safety ceiling before summarizing images", async () => {
    let calls = 0;
    const fakeStream: typeof streamMessage = async () => {
      calls += 1;
      throw new Error("should not be called");
    };

    await expect(compactContextMessages([{
      role: "user",
      content: [
        { type: "image", source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" } },
        { type: "text", text: "x".repeat(100_000) },
      ],
    }], {
      provider: "deepseek",
      model: "deepseek-v4-pro",
      contextLimit: 10_000,
      reason: "context_error",
      streamMessageFn: fakeStream,
    // The archive safety gate now rejects before hierarchical/image handling.
    })).rejects.toThrow("Refusing oversized context replay/compaction");
    expect(calls).toBe(0);
  });
});
