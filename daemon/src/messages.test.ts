import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { checkpointTailHasher, integritySha, updateCheckpointTailHash } from "./checkpoint-tail-integrity";
import {
  CONTEXT_COMPACTION_FINISHED_KIND,
  LEGACY_CALL_STATUS_KIND,
  countConversationMessages,
  createMessageMetadata,
  createModelVisibleSystemNotice,
  createStoredUserContextCheckpoint,
  currentReplayHistoryPrefix,
  historyPrefixHash,
  isReplayHistoryMessage,
  isValidActiveContextCached,
  userMessageUnwindFingerprints,
  type ActiveContext,
  type Conversation,
  type StoredMessage,
} from "./messages";

function countedContent(value: string, count: { value: number }): StoredMessage["content"] {
  return {
    toJSON() {
      count.value += 1;
      return value;
    },
  } as unknown as StoredMessage["content"];
}

function conversation(messages: StoredMessage[]): Conversation {
  return {
    id: "replay-prefix-cache",
    provider: "openai",
    model: "gpt-5.6-sol",
    effort: "high",
    fastMode: false,
    messages,
    createdAt: 1,
    updatedAt: 1,
    lastContextTokens: null,
    marked: false,
    pinned: false,
    muted: false,
    sortOrder: 0,
    folderId: null,
    title: "cache test",
    goal: null,
    subagentMaxDepth: null,
    subagentPolicy: null,
    toolPolicy: null,
  };
}

test("counting visible messages does not make a second array of them", () => {
  let copies = 0;
  class Transcript extends Array<StoredMessage> {
    static get [Symbol.species]() { copies++; return Array; }
  }
  const metadata = createMessageMetadata(1, "gpt-6.1-sol");
  const messages = new Transcript(
    { role: "system_instructions", content: "hidden", metadata: null },
    { role: "system", content: "visible", metadata: null },
    createModelVisibleSystemNotice("notice", "gpt-6.1-sol", "notice"),
    { role: "user", content: "question", metadata },
    { role: "system", content: "checkpoint", metadata: { ...metadata, kind: CONTEXT_COMPACTION_FINISHED_KIND } },
    { role: "assistant", content: "status", metadata: { ...metadata, kind: LEGACY_CALL_STATUS_KIND } },
    { role: "assistant", content: "answer", metadata },
  );
  expect(countConversationMessages(messages)).toBe(3);
  expect(copies).toBe(0);
});

test("archive checksums match existing UTF-8 payloads, including strings with unpaired surrogates", () => {
  for (const text of ["", "café\0line\n", "待つ🚦".repeat(2048), "a\ud800z", "\udc00"]) {
    expect(integritySha(text)).toBe(createHash("sha256").update(text).digest("hex"));
  }
});

test("preserves persisted replay bytes across checkpoint and unwind boundaries", () => {
  const messages: StoredMessage[] = [
    { role: "user", content: "a\nb", metadata: null },
    { role: "assistant", content: "reply", metadata: null, providerData: { openai: { compactionItems: [{ encryptedContent: "opaque" }] } } },
    { role: "system", content: "ignored", metadata: null },
    { role: "user", content: "next", metadata: null },
  ];
  // Fixed vectors keep a change to the shared encoding from moving both sides of the comparison.
  const tail = checkpointTailHasher({ historyCount: 3, hash: "0123456789abcdef01234567" });
  for (const message of messages.filter(isReplayHistoryMessage)) updateCheckpointTailHash(tail, message);
  expect(tail.digest("hex")).toBe("df08bae913545fc54d0ccdd1");
  const expected = "8a62064e7823d755b1ff2095";
  expect(historyPrefixHash(messages, 3)).toBe(expected);
  expect(currentReplayHistoryPrefix(messages)).toEqual({ historyCount: 3, hash: expected });
  expect([...userMessageUnwindFingerprints(messages.slice(1), messages.slice(0, 1))]).toEqual([[messages[3], expected]]);
});

describe("replay history prefix cache", () => {
  test("extends an append-only checkpoint without serializing the historical prefix again", () => {
    const oldCalls = { value: 0 };
    const newCalls = { value: 0 };
    const messages: StoredMessage[] = [
      { role: "user", content: countedContent("old", oldCalls), metadata: null },
    ];
    const conv = conversation(messages);

    const first = createStoredUserContextCheckpoint(conv);
    expect(oldCalls.value).toBe(1);
    expect(createStoredUserContextCheckpoint(conv)).toEqual(first);
    expect(oldCalls.value).toBe(1);

    messages.push({ role: "assistant", content: countedContent("new", newCalls), metadata: null });
    const extended = createStoredUserContextCheckpoint(conv);
    expect(oldCalls.value).toBe(1);
    expect(newCalls.value).toBe(1);
    expect(extended.transcriptHistoryCount).toBe(2);
    expect(extended.transcriptPrefixHash).toBe(historyPrefixHash(messages, 2));
  });

  test("rejects cached state after a hashed top-level field changes", () => {
    const originalCalls = { value: 0 };
    const replacementCalls = { value: 0 };
    const messages: StoredMessage[] = [
      { role: "user", content: countedContent("before", originalCalls), metadata: null },
    ];

    const before = currentReplayHistoryPrefix(messages);
    messages[0].content = countedContent("after", replacementCalls);
    const after = currentReplayHistoryPrefix(messages);

    expect(before.hash).not.toBe(after.hash);
    expect(replacementCalls.value).toBe(1);
    expect(after.hash).toBe(historyPrefixHash(messages, 1));
  });

  test("rejects cached state after metadata changes replay eligibility", () => {
    const messages: StoredMessage[] = [
      { role: "user", content: "warning", metadata: null },
    ];

    const before = currentReplayHistoryPrefix(messages);
    messages[0].metadata = {
      startedAt: 1,
      endedAt: 1,
      model: "gpt-5.6-sol",
      tokens: 0,
      kind: "context_warning",
    };
    const after = currentReplayHistoryPrefix(messages);

    expect(before.historyCount).toBe(1);
    expect(after.historyCount).toBe(0);
    expect(after.hash).toBe(historyPrefixHash(messages, 0));
  });

  test("reuses the SHA state produced by cold active-context validation", () => {
    const calls = { value: 0 };
    const messages: StoredMessage[] = [
      { role: "user", content: countedContent("represented", calls), metadata: null },
    ];
    const prefixHash = historyPrefixHash(messages, 1);
    calls.value = 0;
    const active: ActiveContext = {
      version: 1,
      kind: "openai_native",
      provider: "openai",
      model: "gpt-5.6-sol",
      messages: [{
        role: "assistant",
        content: [],
        providerData: { openai: { compactionItems: [{ encryptedContent: "opaque" }] } },
      }],
      transcriptHistoryCount: 1,
      transcriptPrefixHash: prefixHash,
      compactionHistoryCount: 1,
      compactionPrefixHash: prefixHash,
      windowId: "replay-prefix-cache:1",
      windowNumber: 1,
      compactedAt: 1,
      compactionCount: 1,
    };

    expect(isValidActiveContextCached(active, messages)).toBe(true);
    expect(calls.value).toBe(1);
    currentReplayHistoryPrefix(messages);
    expect(calls.value).toBe(1);
  });
});
