import { describe, expect, test } from "bun:test";
import { createMessageMetadata, type UserMessage } from "./messages";
import { removePendingVoiceEchoes, pendingVoiceSubmissionsMatch, editItemLooksLikePendingVoiceSubmission } from "./pendingvoice";
import { createInitialState } from "./state";
import type { SubmittedVoiceTranscription } from "./voiceinput";

function submissionFor(state: ReturnType<typeof createInitialState>, message: UserMessage): SubmittedVoiceTranscription {
  return {
    message,
    startedAt: message.metadata?.startedAt ?? 42,
    convId: state.convId,
    provider: state.provider,
    model: state.model,
    effort: state.effort,
    fastMode: state.fastMode,
    folderId: state.sidebar.currentFolderId,
    wasStreaming: false,
  };
}

describe("pending voice helpers", () => {
  test("removes stale rendered echoes when Ctrl-W canonicalizes to the live voice message", () => {
    const state = createInitialState();
    state.convId = "conv-voice";
    const liveMessage: UserMessage = {
      role: "user",
      text: "draft ⠙ Transcribing…",
      metadata: createMessageMetadata(42, state.model),
    };
    const staleEcho: UserMessage = {
      role: "user",
      text: "draft ⠋ Transcribing…",
      metadata: createMessageMetadata(42, state.model),
    };
    const unrelated: UserMessage = {
      role: "user",
      text: "older message",
      metadata: createMessageMetadata(1, state.model, { endedAt: 1 }),
    };
    state.messages.push(unrelated, staleEcho);
    state.voiceMessage = { message: liveMessage, phase: "transcribing", frameIndex: 1 };

    removePendingVoiceEchoes(state, submissionFor(state, liveMessage), { sourceMessage: staleEcho });

    expect(state.messages).toEqual([unrelated]);
    expect(state.voiceMessage).toBeNull();
  });

  test("matches duplicate pending submissions by stable timestamp, not only object identity", () => {
    const state = createInitialState();
    const first: UserMessage = {
      role: "user",
      text: "⠋ Transcribing…",
      metadata: createMessageMetadata(99, state.model),
    };
    const second: UserMessage = {
      role: "user",
      text: "⠹ Transcribing…",
      metadata: createMessageMetadata(99, state.model),
    };

    expect(pendingVoiceSubmissionsMatch(submissionFor(state, first), submissionFor(state, second))).toBe(true);
  });
});

test("an ordinary edit item cannot establish itself as an alias of the microphone job", () => {
  const state = createInitialState();
  const spoken: UserMessage = { role: "user", text: "⠋ Transcribing…", metadata: createMessageMetadata(99, state.model) };
  const earlier: UserMessage = { role: "user", text: "ordinary", metadata: createMessageMetadata(2, state.model) };
  expect(editItemLooksLikePendingVoiceSubmission(
    { message: earlier, sourceMessage: earlier, text: earlier.text }, submissionFor(state, spoken))).toBe(false);
});

test("removing a voice echo leaves same-clock history and a canonical queue entry untouched", () => {
  const state = createInitialState();
  state.convId = "voice";
  const live: UserMessage = { role: "user", text: "⠋ Transcribing…", metadata: createMessageMetadata(99, state.model) };
  const peer: UserMessage = { role: "user", text: "another message", metadata: createMessageMetadata(99, state.model) };
  const queue = { convId: "voice", text: live.text, timing: "message-end" as const };
  const canonical = { ...queue, id: "real" };
  state.messages = [live, peer];
  state.queuedMessages = [queue, canonical];
  removePendingVoiceEchoes(state, { ...submissionFor(state, live), queuedMessage: queue });
  expect({ messages: state.messages, queue: state.queuedMessages }).toEqual({ messages: [peer], queue: [canonical] });
});

test("identical placeholder text in a different chat never aliases another voice job", () => {
  const state = createInitialState();
  const voice: UserMessage = { role: "user", text: "⠋ Transcribing…", metadata: createMessageMetadata(99, state.model) };
  const pending = submissionFor(state, voice);
  expect(pendingVoiceSubmissionsMatch(pending, { ...pending, convId: "other", message: { ...voice } })).toBe(false);
});
