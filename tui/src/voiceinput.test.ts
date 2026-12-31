import { describe, expect, test } from "bun:test";
import { voiceIds, voiceMarker, type VoiceClip } from "@exocortex/shared/messages";
import { createInitialState } from "./state";
import { createVoiceInputController } from "./voiceinput";
import type { UserMessage } from "./messages";
import { openQueuePrompt } from "./queue";
import { expandMacros } from "./macros";

describe("voice input controller", () => {
  test("only arms hold-to-talk in prompt normal mode", () => {
    const state = createInitialState();
    state.panelFocus = "chat";
    state.chatFocus = "prompt";
    state.vim.mode = "insert";

    let recorderStarts = 0;
    const controller = createVoiceInputController(
      state,
      { transcribeAudio() {} },
      () => {},
      {
        startRecorder: () => {
          recorderStarts++;
          return {
            stop: async () => ({ bytes: Buffer.from([1]), mimeType: "audio/wav" }),
            abort() {},
          };
        },
      },
    );

    try {
      expect(controller.handleKey({ type: "char", char: " " })).toBe(false);
      expect(recorderStarts).toBe(0);
      expect(state.voicePrompt).toBeNull();
    } finally {
      controller.cleanup();
    }
  });

  test("records then inserts the transcript back into the prompt", async () => {
    const state = createInitialState();
    state.panelFocus = "chat";
    state.chatFocus = "prompt";
    state.vim.mode = "normal";
    state.inputBuffer = "hey";
    state.cursorPos = 3;

    let clock = 1_000;
    let transcribeCalls = 0;
    const controller = createVoiceInputController(
      state,
      {
        transcribeAudio(_audioBase64, _mimeType, onSuccess) {
          transcribeCalls++;
          onSuccess("there");
        },
      },
      () => {},
      {
        startRecorder: () => ({
          stop: async () => ({ bytes: Buffer.from([1, 2, 3]), mimeType: "audio/wav" }),
          abort() {},
        }),
        now: () => clock,
      },
    );

    try {
      expect(controller.handleKey({ type: "char", char: " " })).toBe(true);
      expect(state.voicePrompt?.phase).toBe("recording");

      clock += 1_500;
      expect(controller.handleKey({ type: "char", char: "x" })).toBe(true);
      await Promise.resolve();

      expect(transcribeCalls).toBe(1);
      expect(state.inputBuffer).toBe("hey there");
      expect(state.cursorPos).toBe("hey there".length);
      expect(state.voicePrompt).toBeNull();
    } finally {
      controller.cleanup();
    }
  });

  test("inserts after a non-space final line character with a leading separator", async () => {
    const state = createInitialState();
    state.panelFocus = "chat";
    state.chatFocus = "prompt";
    state.vim.mode = "normal";
    state.inputBuffer = "End of line";
    state.cursorPos = state.inputBuffer.length - 1;

    let clock = 2_000;
    const controller = createVoiceInputController(
      state,
      {
        transcribeAudio(_audioBase64, _mimeType, onSuccess) {
          onSuccess("transcription");
        },
      },
      () => {},
      {
        startRecorder: () => ({
          stop: async () => ({ bytes: Buffer.from([1, 2, 3]), mimeType: "audio/wav" }),
          abort() {},
        }),
        now: () => clock,
      },
    );

    try {
      expect(controller.handleKey({ type: "char", char: " ", event: "press" })).toBe(true);
      clock += 600;
      expect(controller.handleKey({ type: "char", char: " ", event: "release" })).toBe(true);
      await Promise.resolve();

      expect(state.inputBuffer).toBe("End of line transcription");
    } finally {
      controller.cleanup();
    }
  });

  test("separates a transcript from surrounding non-space prompt text", async () => {
    const state = createInitialState();
    state.panelFocus = "chat";
    state.chatFocus = "prompt";
    state.vim.mode = "normal";
    state.inputBuffer = "helloworld";
    state.cursorPos = "hello".length;

    let clock = 2_500;
    const controller = createVoiceInputController(
      state,
      {
        transcribeAudio(_audioBase64, _mimeType, onSuccess) {
          onSuccess("there");
        },
      },
      () => {},
      {
        startRecorder: () => ({
          stop: async () => ({ bytes: Buffer.from([1, 2, 3]), mimeType: "audio/wav" }),
          abort() {},
        }),
        now: () => clock,
      },
    );

    try {
      expect(controller.handleKey({ type: "char", char: " ", event: "press" })).toBe(true);
      clock += 600;
      expect(controller.handleKey({ type: "char", char: " ", event: "release" })).toBe(true);
      await Promise.resolve();

      expect(state.inputBuffer).toBe("hello there world");
    } finally {
      controller.cleanup();
    }
  });

  test("space release immediately switches from recording to transcribing", async () => {
    const state = createInitialState();
    state.panelFocus = "chat";
    state.chatFocus = "prompt";
    state.vim.mode = "normal";

    let clock = 30_000;
    let stopCalls = 0;
    const controller = createVoiceInputController(
      state,
      { transcribeAudio() {} },
      () => {},
      {
        startRecorder: () => ({
          stop: async () => {
            stopCalls++;
            return { bytes: Buffer.from([1, 2, 3]), mimeType: "audio/wav" };
          },
          abort() {},
        }),
        now: () => clock,
      },
    );

    try {
      expect(controller.handleKey({ type: "char", char: " ", event: "press" })).toBe(true);
      expect(state.voicePrompt?.phase).toBe("recording");

      clock += 1_500;
      expect(controller.handleKey({ type: "char", char: " ", event: "release" })).toBe(true);

      expect(state.voicePromptJobs[0]?.phase).toBe("transcribing");
      await Promise.resolve();
      expect(stopCalls).toBe(1);
    } finally {
      controller.cleanup();
    }
  });

  test("drops recordings that are too short to be useful", async () => {
    const state = createInitialState();
    state.panelFocus = "chat";
    state.chatFocus = "prompt";
    state.vim.mode = "normal";

    let clock = 5_000;
    let transcribeCalls = 0;
    let stopCalls = 0;
    let abortCalls = 0;
    const controller = createVoiceInputController(
      state,
      {
        transcribeAudio() {
          transcribeCalls++;
        },
      },
      () => {},
      {
        startRecorder: () => ({
          stop: async () => {
            stopCalls++;
            return { bytes: Buffer.from([1]), mimeType: "audio/wav" };
          },
          abort() {
            abortCalls++;
          },
        }),
        now: () => clock,
      },
    );

    try {
      expect(controller.handleKey({ type: "char", char: " " })).toBe(true);
      clock += 499;
      expect(controller.handleKey({ type: "escape" })).toBe(true);
      await Promise.resolve();

      expect(transcribeCalls).toBe(0);
      expect(stopCalls).toBe(0);
      expect(abortCalls).toBe(1);
      expect(state.inputBuffer).toBe("");
      expect(state.voicePrompt).toBeNull();
    } finally {
      controller.cleanup();
    }
  });

  test("enter submits an in-flight recording as a pending user message", async () => {
    const state = createInitialState();
    state.panelFocus = "chat";
    state.chatFocus = "prompt";
    state.vim.mode = "normal";
    state.inputBuffer = "hey";
    state.cursorPos = 3;

    let clock = 10_000;
    let transcriptSuccess: ((text: string) => void) | null = null;
    let completedText = "";
    const controller = createVoiceInputController(
      state,
      {
        transcribeAudio(_audioBase64, _mimeType, onSuccess) {
          transcriptSuccess = onSuccess;
        },
      },
      () => {},
      {
        startRecorder: () => ({
          stop: async () => ({ bytes: Buffer.from([1, 2, 3]), mimeType: "audio/wav" }),
          abort() {},
        }),
        now: () => clock,
        submitPendingTranscription: (placeholderText) => {
          const message: UserMessage = { role: "user", text: placeholderText, metadata: null };
          state.messages.push(message);
          return {
            message,
            startedAt: 123,
            convId: state.convId,
            provider: state.provider,
            model: state.model,
            effort: state.effort,
            fastMode: state.fastMode,
            folderId: state.sidebar.currentFolderId,
            wasStreaming: false,
          };
        },
        completePendingTranscription: (submission, finalText) => {
          completedText = finalText;
          submission.message.text = finalText;
          if (state.voiceMessage?.message === submission.message) state.voiceMessage = null;
        },
      },
    );

    try {
      expect(controller.handleKey({ type: "char", char: " " })).toBe(true);
      clock += 1_500;

      expect(controller.handleKey({ type: "enter" })).toBe(true);
      expect(state.voicePrompt).toBeNull();
      expect(state.voiceMessage?.phase).toBe("transcribing");
      expect(state.messages[0]?.role).toBe("user");
      expect((state.messages[0] as UserMessage).text).toContain("hey ");
      expect((state.messages[0] as UserMessage).text).toContain("Transcribing…");
      expect(state.inputBuffer).toBe("hey");

      await Promise.resolve();
      expect(transcriptSuccess).not.toBeNull();
      transcriptSuccess!("there");

      expect(completedText).toBe("hey there");
      expect((state.messages[0] as UserMessage).text).toBe("hey there");
      expect(state.voiceMessage).toBeNull();
    } finally {
      controller.cleanup();
    }
  });

  test("enter expands macros immediately in a pending voice message preview", async () => {
    const state = createInitialState();
    state.panelFocus = "chat";
    state.chatFocus = "prompt";
    state.vim.mode = "normal";
    state.inputBuffer = "/go";
    state.cursorPos = 0;

    let clock = 12_000;
    let transcriptSuccess: ((text: string) => void) | null = null;
    let completedText = "";
    const controller = createVoiceInputController(
      state,
      {
        transcribeAudio(_audioBase64, _mimeType, onSuccess) {
          transcriptSuccess = onSuccess;
        },
      },
      () => {},
      {
        startRecorder: () => ({
          stop: async () => ({ bytes: Buffer.from([1, 2, 3]), mimeType: "audio/wav" }),
          abort() {},
        }),
        now: () => clock,
        submitPendingTranscription: (placeholderText) => {
          const message: UserMessage = { role: "user", text: placeholderText, metadata: null };
          state.messages.push(message);
          return {
            message,
            startedAt: 124,
            convId: state.convId,
            provider: state.provider,
            model: state.model,
            effort: state.effort,
            fastMode: state.fastMode,
            folderId: state.sidebar.currentFolderId,
            wasStreaming: false,
          };
        },
        completePendingTranscription: (submission, finalText) => {
          const expandedText = expandMacros(finalText);
          completedText = expandedText;
          submission.message.text = expandedText;
          if (state.voiceMessage?.message === submission.message) state.voiceMessage = null;
        },
      },
    );

    try {
      expect(controller.handleKey({ type: "char", char: " ", event: "press" })).toBe(true);
      clock += 600;
      expect(controller.handleKey({ type: "char", char: " ", event: "release" })).toBe(true);
      await Promise.resolve();

      expect(controller.handleKey({ type: "enter" })).toBe(true);
      expect((state.messages[0] as UserMessage).text).toContain("Transcribing…");
      expect((state.messages[0] as UserMessage).text).toContain("Go ahead and implement that");
      expect((state.messages[0] as UserMessage).text).not.toContain("/go");

      expect(transcriptSuccess).not.toBeNull();
      transcriptSuccess!("context");

      expect(completedText).toBe("context Go ahead and implement that");
      expect((state.messages[0] as UserMessage).text).toBe("context Go ahead and implement that");
    } finally {
      controller.cleanup();
    }
  });

  test("recalling a pending voice message restores its transcribing job to the prompt", async () => {
    const state = createInitialState();
    state.panelFocus = "chat";
    state.chatFocus = "prompt";
    state.vim.mode = "normal";
    state.inputBuffer = "hey";
    state.cursorPos = 3;

    let clock = 13_000;
    let transcriptSuccess: ((text: string) => void) | null = null;
    const controller = createVoiceInputController(
      state,
      {
        transcribeAudio(_audioBase64, _mimeType, onSuccess) {
          transcriptSuccess = onSuccess;
        },
      },
      () => {},
      {
        startRecorder: () => ({
          stop: async () => ({ bytes: Buffer.from([1, 2, 3]), mimeType: "audio/wav" }),
          abort() {},
        }),
        now: () => clock,
        submitPendingTranscription: (placeholderText) => {
          const message: UserMessage = { role: "user", text: placeholderText, metadata: null };
          state.messages.push(message);
          return {
            message,
            startedAt: 125,
            convId: state.convId,
            provider: state.provider,
            model: state.model,
            effort: state.effort,
            fastMode: state.fastMode,
            folderId: state.sidebar.currentFolderId,
            wasStreaming: false,
          };
        },
      },
    );

    try {
      expect(controller.handleKey({ type: "char", char: " ", event: "press" })).toBe(true);
      clock += 600;
      expect(controller.handleKey({ type: "enter" })).toBe(true);
      const pendingMessage = state.messages[0] as UserMessage;
      expect(pendingMessage.text).toContain("Transcribing…");

      const recalled = controller.recallSubmittedTranscription(pendingMessage);
      expect(recalled?.message).toBe(pendingMessage);
      expect(state.inputBuffer).toBe("hey");
      expect(state.voiceMessage).toBeNull();
      expect(state.voicePromptJobs).toHaveLength(1);
      expect(state.voicePromptJobs[0]?.phase).toBe("transcribing");

      await Promise.resolve();
      expect(transcriptSuccess).not.toBeNull();
      transcriptSuccess!("there");

      expect(state.inputBuffer).toBe("hey there");
      expect(state.voicePromptJobs).toHaveLength(0);
    } finally {
      controller.cleanup();
    }
  });

  test("recalls a pending voice message selected from a stale Ctrl-W snapshot", async () => {
    const state = createInitialState();
    state.panelFocus = "chat";
    state.chatFocus = "prompt";
    state.vim.mode = "normal";
    state.inputBuffer = "hey";
    state.cursorPos = 3;

    let clock = 13_500;
    let transcriptSuccess: ((text: string) => void) | null = null;
    const controller = createVoiceInputController(
      state,
      {
        transcribeAudio(_audioBase64, _mimeType, onSuccess) {
          transcriptSuccess = onSuccess;
        },
      },
      () => {},
      {
        startRecorder: () => ({
          stop: async () => ({ bytes: Buffer.from([1, 2, 3]), mimeType: "audio/wav" }),
          abort() {},
        }),
        now: () => clock,
        submitPendingTranscription: (placeholderText) => {
          const message: UserMessage = {
            role: "user",
            text: placeholderText,
            metadata: { startedAt: 777, endedAt: null, tokens: 0, model: state.model },
          };
          state.messages.push(message);
          return {
            message,
            startedAt: 777,
            convId: state.convId,
            provider: state.provider,
            model: state.model,
            effort: state.effort,
            fastMode: state.fastMode,
            folderId: state.sidebar.currentFolderId,
            wasStreaming: false,
          };
        },
      },
    );

    try {
      expect(controller.handleKey({ type: "char", char: " ", event: "press" })).toBe(true);
      clock += 600;
      expect(controller.handleKey({ type: "enter" })).toBe(true);
      const pendingMessage = state.messages[0] as UserMessage;
      expect(pendingMessage.text).toContain("Transcribing…");

      const staleSnapshot: UserMessage = {
        ...pendingMessage,
        text: pendingMessage.text.replace("⠋", "⠙"),
      };
      // A matching clock, or the word "Transcribing…" in an unrelated
      // queue entry, cannot move this job or erase its chosen target.
      expect(controller.recallSubmittedTranscription({ ...staleSnapshot, text: "different" })).toBeNull();
      expect(controller.recallSubmittedTranscription({ id: "other", convId: "other", text: staleSnapshot.text, timing: "message-end" })).toBeNull();
      const recalled = controller.recallSubmittedTranscription(staleSnapshot, staleSnapshot.text);
      expect(recalled?.message).toBe(pendingMessage);
      expect(state.inputBuffer).toBe("hey");
      expect(state.voiceMessage).toBeNull();
      expect(state.voicePromptJobs).toHaveLength(1);

      await Promise.resolve();
      expect(transcriptSuccess).not.toBeNull();
      transcriptSuccess!("there");
      expect(state.inputBuffer).toBe("hey there");
    } finally {
      controller.cleanup();
    }
  });

  test("recalling a submitted voice transcription atomically removes its chat-history echo", async () => {
    const state = createInitialState();
    state.panelFocus = "chat";
    state.chatFocus = "prompt";
    state.vim.mode = "normal";
    state.inputBuffer = "draft";
    state.cursorPos = state.inputBuffer.length;

    let clock = 13_750;
    let transcriptSuccess: ((text: string) => void) | null = null;
    const controller = createVoiceInputController(
      state,
      {
        transcribeAudio(_audioBase64, _mimeType, onSuccess) {
          transcriptSuccess = onSuccess;
        },
      },
      () => {},
      {
        startRecorder: () => ({
          stop: async () => ({ bytes: Buffer.from([1, 2, 3]), mimeType: "audio/wav" }),
          abort() {},
        }),
        now: () => clock,
        submitPendingTranscription: (placeholderText) => {
          const message: UserMessage = {
            role: "user",
            text: placeholderText,
            metadata: { startedAt: 778, endedAt: null, tokens: 0, model: state.model },
          };
          state.messages.push(message);
          state.voiceMessage = { message, phase: "transcribing", frameIndex: 0 };
          state.inputBuffer = "";
          state.cursorPos = 0;
          return {
            message,
            startedAt: 778,
            convId: state.convId,
            provider: state.provider,
            model: state.model,
            effort: state.effort,
            fastMode: state.fastMode,
            folderId: state.sidebar.currentFolderId,
            wasStreaming: false,
          };
        },
      },
    );

    try {
      expect(controller.handleKey({ type: "char", char: " ", event: "press" })).toBe(true);
      clock += 600;
      expect(controller.handleKey({ type: "enter" })).toBe(true);
      const pendingMessage = state.messages[0] as UserMessage;
      expect(pendingMessage.text).toContain("Transcribing…");

      const staleCtrlWItem: UserMessage = {
        ...pendingMessage,
        text: pendingMessage.text.replace("⠋", "⠙"),
      };
      const recalled = controller.recallSubmittedTranscription(staleCtrlWItem, staleCtrlWItem.text);
      expect(recalled?.message).toBe(pendingMessage);

      // A recall is a move from chat history back into the prompt.  The pending
      // echo must be gone before the transcription completes; otherwise the next
      // animation/render can make the job appear to jump back into history.
      expect(state.inputBuffer).toBe("draft");
      expect(state.voicePromptJobs).toHaveLength(1);

      // Ctrl-W + Enter on terminals with kitty keyboard reporting produces an
      // Enter press followed by an Enter release.  The press performs the recall;
      // the release must not immediately submit the recalled transcribing job.
      expect(controller.handleKey({ type: "enter", event: "release" })).toBe(false);

      expect(state.messages).not.toContain(pendingMessage);
      expect(state.messages.some(message => message.role === "user" && message.text.includes("Transcribing…"))).toBe(false);

      await Promise.resolve();
      expect(transcriptSuccess).not.toBeNull();
      transcriptSuccess!("completed transcript");

      expect(state.inputBuffer).toBe("draft completed transcript");
      expect(state.messages.some(message => message.role === "user" && message.text.includes("completed transcript"))).toBe(false);
    } finally {
      controller.cleanup();
    }
  });

  test("recalling a queued pending voice message restores it to the prompt instead of orphaning the job", async () => {
    const state = createInitialState();
    state.convId = "conv-voice";
    state.panelFocus = "chat";
    state.chatFocus = "prompt";
    state.vim.mode = "normal";
    state.inputBuffer = "queue";
    state.cursorPos = state.inputBuffer.length;

    let clock = 14_000;
    let transcriptSuccess: ((text: string) => void) | null = null;
    const controller = createVoiceInputController(
      state,
      {
        transcribeAudio(_audioBase64, _mimeType, onSuccess) {
          transcriptSuccess = onSuccess;
        },
      },
      () => {},
      {
        startRecorder: () => ({
          stop: async () => ({ bytes: Buffer.from([1, 2, 3]), mimeType: "audio/wav" }),
          abort() {},
        }),
        now: () => clock,
        submitPendingTranscription: (placeholderText, options) => {
          const message: UserMessage = { role: "user", text: placeholderText, metadata: null };
          const queuedMessage = { convId: state.convId!, text: placeholderText, timing: options?.queueTiming ?? "message-end" as const };
          state.queuedMessages.push(queuedMessage);
          state.inputBuffer = "";
          state.cursorPos = 0;
          return {
            message,
            queuedMessage,
            startedAt: 126,
            convId: state.convId,
            provider: state.provider,
            model: state.model,
            effort: state.effort,
            fastMode: state.fastMode,
            folderId: state.sidebar.currentFolderId,
            wasStreaming: true,
          };
        },
      },
    );

    try {
      expect(controller.handleKey({ type: "char", char: " ", event: "press" })).toBe(true);
      clock += 600;
      expect(controller.handleKey({ type: "char", char: " ", event: "release" })).toBe(true);
      await Promise.resolve();

      expect(controller.submitActiveTranscription({ queueTiming: "next-turn" })).toBe(true);
      const queued = state.queuedMessages[0]!;
      expect(queued.text).toContain("Transcribing…");

      const recalled = controller.recallSubmittedTranscription(queued);
      expect(recalled?.queuedMessage).toBe(queued);
      expect(state.inputBuffer).toBe("queue");
      expect(state.voicePromptJobs).toHaveLength(1);

      expect(transcriptSuccess).not.toBeNull();
      transcriptSuccess!("later");
      expect(state.inputBuffer).toBe("queue later");
      expect(state.voicePromptJobs).toHaveLength(0);
    } finally {
      controller.cleanup();
    }
  });

  test("prompt stays editable while inline transcription is pending", async () => {
    const state = createInitialState();
    state.panelFocus = "chat";
    state.chatFocus = "prompt";
    state.vim.mode = "normal";
    state.inputBuffer = "say";
    state.cursorPos = 3;

    let clock = 20_000;
    let transcriptSuccess: ((text: string) => void) | null = null;
    const controller = createVoiceInputController(
      state,
      {
        transcribeAudio(_audioBase64, _mimeType, onSuccess) {
          transcriptSuccess = onSuccess;
        },
      },
      () => {},
      {
        startRecorder: () => ({
          stop: async () => ({ bytes: Buffer.from([1, 2, 3]), mimeType: "audio/wav" }),
          abort() {},
        }),
        now: () => clock,
      },
    );

    try {
      expect(controller.handleKey({ type: "char", char: " " })).toBe(true);
      clock += 1_500;
      expect(controller.handleKey({ type: "escape" })).toBe(true);
      await Promise.resolve();

      expect(state.voicePromptJobs[0]?.phase).toBe("transcribing");
      const mode: string = state.vim.mode;
      expect(mode).toBe("normal");

      state.vim.mode = "insert";
      expect(controller.handleKey({ type: "char", char: "!" })).toBe(false);

      const previousBuffer = state.inputBuffer;
      state.inputBuffer = `${state.inputBuffer}!`;
      state.cursorPos = state.inputBuffer.length;
      controller.syncPromptEdit(previousBuffer);

      expect(transcriptSuccess).not.toBeNull();
      transcriptSuccess!("there");

      expect(state.inputBuffer).toBe("say there!");
      expect(state.cursorPos).toBe("say there!".length);
      expect(state.voicePrompt).toBeNull();
    } finally {
      controller.cleanup();
    }
  });

  test("keeps slash macros typed after a pending transcription at a word boundary", async () => {
    const state = createInitialState();
    state.panelFocus = "chat";
    state.chatFocus = "prompt";
    state.vim.mode = "normal";

    let clock = 25_000;
    let transcriptSuccess: ((text: string) => void) | null = null;
    const controller = createVoiceInputController(
      state,
      {
        transcribeAudio(_audioBase64, _mimeType, onSuccess) {
          transcriptSuccess = onSuccess;
        },
      },
      () => {},
      {
        startRecorder: () => ({
          stop: async () => ({ bytes: Buffer.from([1, 2, 3]), mimeType: "audio/wav" }),
          abort() {},
        }),
        now: () => clock,
      },
    );

    try {
      expect(controller.handleKey({ type: "char", char: " ", event: "press" })).toBe(true);
      clock += 600;
      expect(controller.handleKey({ type: "char", char: " ", event: "release" })).toBe(true);
      await Promise.resolve();

      const previousBuffer = state.inputBuffer;
      state.inputBuffer = "/go";
      state.cursorPos = state.inputBuffer.length;
      controller.syncPromptEdit(previousBuffer);

      expect(state.voicePromptJobs[0]?.suffixText).toBe(" ");
      expect(transcriptSuccess).not.toBeNull();
      transcriptSuccess!("context");

      expect(state.inputBuffer).toBe("context /go");
      expect(expandMacros(state.inputBuffer)).toBe("context Go ahead and implement that");
    } finally {
      controller.cleanup();
    }
  });

  for (const outcome of ["finished", "failed", "recalled failure"] as const) {
    test(`a late recorder stop follows the job's current owner (${outcome})`, async () => {
      const state = createInitialState();
      state.panelFocus = "chat";
      state.chatFocus = "prompt";
      state.vim.mode = "normal";
      let clock = 0;
      let uploads = 0;
      let failures = 0;
      const capture = Promise.withResolvers<{ bytes: Buffer; mimeType: string }>();
      const second = Promise.withResolvers<{ bytes: Buffer; mimeType: string }>();
      let starts = 0;
      const controller = createVoiceInputController(state, {
        transcribeAudio() { uploads++; },
      }, () => {}, {
        startRecorder: () => ({ stop: () => starts++ === 0 ? capture.promise : second.promise, abort() {} }),
        now: () => clock,
        submitPendingTranscription: text => ({
          message: { role: "user", text, metadata: null },
          startedAt: clock,
          convId: state.convId,
          provider: state.provider,
          model: state.model,
          effort: state.effort,
          fastMode: state.fastMode,
          folderId: null,
          wasStreaming: false,
        }),
        failPendingTranscription() { failures++; },
      });
      const submit = () => {
        controller.handleKey({ type: "char", char: " ", event: "press" });
        clock += 600;
        controller.handleKey({ type: "enter" });
        expect(state.voiceMessage).not.toBeNull();
      };
      try {
        submit();
        if (outcome === "recalled failure") {
          controller.recallSubmittedTranscription(state.voiceMessage!.message);
          expect(state.voicePromptJobs).toHaveLength(1);
        } else {
          controller.cleanup(); // Same controller, new daemon route.
          if (outcome === "failed") submit();
        }
        if (outcome === "finished") capture.resolve({ bytes: Buffer.from([1]), mimeType: "audio/wav" });
        else capture.reject(new Error("Device busy"));
        await Promise.resolve();
        expect(uploads).toBe(0);
        expect(failures).toBe(0);
        expect(state.voicePromptJobs).toHaveLength(0);
        if (outcome === "failed") expect(state.voiceMessage).not.toBeNull();
      } finally {
        controller.cleanup();
      }
    });
  }

  test("backspace deletes a pending prompt transcription at the cursor", async () => {
    const state = createInitialState();
    state.panelFocus = "chat";
    state.chatFocus = "prompt";
    state.vim.mode = "normal";
    state.inputBuffer = "hello";
    state.cursorPos = state.inputBuffer.length;

    let clock = 26_000;
    let transcriptSuccess: ((text: string) => void) | null = null;
    const controller = createVoiceInputController(
      state,
      {
        transcribeAudio(_audioBase64, _mimeType, onSuccess) {
          transcriptSuccess = onSuccess;
        },
      },
      () => {},
      {
        startRecorder: () => ({
          stop: async () => ({ bytes: Buffer.from([1, 2, 3]), mimeType: "audio/wav" }),
          abort() {},
        }),
        now: () => clock,
      },
    );

    try {
      expect(controller.handleKey({ type: "char", char: " ", event: "press" })).toBe(true);
      clock += 600;
      expect(controller.handleKey({ type: "char", char: " ", event: "release" })).toBe(true);
      await Promise.resolve();
      expect(state.voicePromptJobs).toHaveLength(1);

      state.vim.mode = "insert";
      expect(controller.handleKey({ type: "backspace" })).toBe(true);
      expect(state.voicePromptJobs).toHaveLength(0);

      expect(transcriptSuccess).not.toBeNull();
      transcriptSuccess!("ignored");
      expect(state.inputBuffer).toBe("hello");
    } finally {
      controller.cleanup();
    }
  });

  test("supports multiple simultaneous prompt transcription jobs", async () => {
    const state = createInitialState();
    state.panelFocus = "chat";
    state.chatFocus = "prompt";
    state.vim.mode = "normal";
    state.inputBuffer = "say";
    state.cursorPos = 3;

    let clock = 40_000;
    const transcriptSuccesses: Array<(text: string) => void> = [];
    let recorderStarts = 0;
    const controller = createVoiceInputController(
      state,
      {
        transcribeAudio(_audioBase64, _mimeType, onSuccess) {
          transcriptSuccesses.push(onSuccess);
        },
      },
      () => {},
      {
        startRecorder: () => {
          recorderStarts++;
          return {
            stop: async () => ({ bytes: Buffer.from([recorderStarts]), mimeType: "audio/wav" }),
            abort() {},
          };
        },
        now: () => clock,
      },
    );

    try {
      expect(controller.handleKey({ type: "char", char: " ", event: "press" })).toBe(true);
      clock += 600;
      expect(controller.handleKey({ type: "char", char: " ", event: "release" })).toBe(true);
      await Promise.resolve();
      expect(state.voicePromptJobs).toHaveLength(1);

      expect(controller.handleKey({ type: "char", char: " ", event: "press" })).toBe(true);
      expect(state.voicePrompt?.phase).toBe("recording");
      clock += 600;
      expect(controller.handleKey({ type: "char", char: " ", event: "release" })).toBe(true);
      await Promise.resolve();
      expect(state.voicePromptJobs).toHaveLength(2);
      expect(transcriptSuccesses).toHaveLength(2);

      transcriptSuccesses[1]!("two");
      expect(state.inputBuffer).toBe("say");
      expect(state.voicePromptJobs).toHaveLength(2);

      transcriptSuccesses[0]!("one");
      expect(state.inputBuffer).toBe("say one two");
      expect(state.voicePromptJobs).toHaveLength(0);
    } finally {
      controller.cleanup();
    }
  });

  test("an upload error for a deleted clip cannot fail a later submitted recording", async () => {
    const state = createInitialState();
    state.panelFocus = "chat";
    state.chatFocus = "prompt";
    state.vim.mode = "normal";
    let clock = 0;
    const uploads: Array<{ succeed: (text: string) => void; fail: (error: string) => void }> = [];
    const results: string[] = [];
    const controller = createVoiceInputController(state, {
      transcribeAudio(_audio, _mime, succeed, fail) { uploads.push({ succeed, fail: fail! }); },
    }, () => {}, {
      startRecorder: () => ({ stop: async () => ({ bytes: Buffer.from([1]), mimeType: "audio/wav" }), abort() {} }),
      now: () => clock,
      submitPendingTranscription: text => ({
        message: { role: "user", text, metadata: null }, startedAt: clock, convId: state.convId,
        provider: state.provider, model: state.model, effort: state.effort, fastMode: state.fastMode,
        folderId: null, wasStreaming: false,
      }),
      completePendingTranscription(_submission, text) { results.push(text); },
      failPendingTranscription(_submission, error) { results.push(error); },
    });
    try {
      controller.handleKey({ type: "char", char: " ", event: "press" });
      clock += 600;
      controller.handleKey({ type: "char", char: " ", event: "release" });
      await Promise.resolve();
      expect(controller.handleKey({ type: "backspace" })).toBe(true);
      controller.handleKey({ type: "char", char: " ", event: "press" });
      clock += 600;
      controller.handleKey({ type: "enter" });
      await Promise.resolve();
      uploads[0]!.fail("old clip failed");
      uploads[1]!.succeed("new recording");
      expect(results).toEqual(["new recording"]);
    } finally {
      controller.cleanup();
    }
  });

  for (const outcome of ["error", "no speech", "capture", "short", "upload"] as const) {
    test(`a submitted ${outcome} keeps the typed text, photo and later clip without sending a partial prompt`, async () => {
      const state = createInitialState();
      state.panelFocus = "chat";
      state.chatFocus = "prompt";
      state.vim.mode = "normal";
      state.inputBuffer = "  please continue  ";
      state.cursorPos = 9;
      const images = [{ mediaType: "image/png" as const, base64: "aQ==", sizeBytes: 1 }];
      let clock = 0;
      let index = 0;
      let uploads = 0;
      const delivered: string[] = [], recovered: string[] = [];
      const answers: Array<{ succeed: (text: string) => void; fail: (message: string) => void }> = [];
      const first = Promise.withResolvers<{ bytes: Buffer; mimeType: string }>();
      const clip = { bytes: Buffer.from([1]), mimeType: "audio/wav" };
      const controller = createVoiceInputController(state, {
        transcribeAudio(_audio, _mime, succeed, fail) {
          if (!uploads++ && outcome === "upload") throw new Error("offline");
          answers.push({ succeed, fail: fail! });
        },
      }, () => {}, {
        startRecorder: () => ({ stop: () => index++ === 0 ? first.promise : Promise.resolve(clip), abort() {} }),
        now: () => clock,
        submitPendingTranscription: text => ({
          message: { role: "user", text, metadata: null, images }, images, startedAt: clock,
          convId: state.convId, provider: state.provider, model: state.model,
          effort: state.effort, fastMode: state.fastMode, folderId: null, wasStreaming: false,
        }),
        completePendingTranscription(_submission, text) { delivered.push(text); },
        failPendingTranscription(submission, _error, text) {
          expect(submission.images).toEqual(images);
          recovered.push(text);
        },
      });
      try {
        controller.handleKey({ type: "char", char: " ", event: "press" });
        clock += 600;
        controller.handleKey({ type: "char", char: " ", event: "release" });
        controller.handleKey({ type: "char", char: " ", event: "press" });
        clock += outcome === "short" ? 100 : 600;
        controller.handleKey({ type: "enter" });
        if (outcome === "capture") first.reject(new Error("device busy"));
        else first.resolve(clip);
        await Promise.resolve();
        if (outcome === "error") answers[1]!.fail("upload failed");
        if (outcome === "no speech") answers[1]!.succeed("  ");
        expect(recovered).toEqual([]);
        answers[0]!.succeed("the working part");
        expect(delivered).toEqual([]);
        const gap = outcome === "short" || outcome === "upload" ? "the working part [dictation failed]" : "[dictation failed] the working part";
        expect(recovered).toEqual([`  please ${gap} continue  `]);
        expect(state.voiceMessage).toBeNull();
      } finally { controller.cleanup(); }
    });
  }

  for (const failure of ["transcription", "start", "stop"] as const) {
    test(`a recorder or ASR failure keeps the other clip intact (${failure})`, async () => {
      const state = createInitialState();
      state.panelFocus = "chat";
      state.chatFocus = "prompt";
      state.vim.mode = "normal";
      let clock = 0;
      let starts = 0;
      let rejectStop!: (error: Error) => void;
      const requests: Array<{ succeed: (text: string) => void; fail: (message: string) => void }> = [];
      const controller = createVoiceInputController(state, {
        transcribeAudio(_audio, _mime, succeed, fail) {
          requests.push({ succeed, fail: fail! });
        },
      }, () => {}, {
        startRecorder() {
          const index = starts++;
          if (failure === "start" && index === 1) throw new Error("Device busy");
          return {
            stop: () => {
              if (failure === "stop" && index === 0) return new Promise<never>((_, reject) => { rejectStop = reject; });
              return Promise.resolve({ bytes: Buffer.from([1]), mimeType: "audio/wav" });
            },
            abort() {},
          };
        },
        now: () => clock,
      });
      try {
        for (let i = 0; i < 2; i++) {
          controller.handleKey({ type: "char", char: " ", event: "press" });
          clock += 600;
          controller.handleKey({ type: "char", char: " ", event: "release" });
          await Promise.resolve();
        }
        requests.at(-1)!.succeed("keep me");
        if (failure === "transcription") requests[0]!.fail("Voice transcription failed (500)");
        if (failure === "stop") {
          rejectStop(new Error("Capture interrupted"));
          await Promise.resolve();
        }
        expect(state.inputBuffer).toBe("keep me");
        expect(state.voicePromptJobs).toHaveLength(0);
      } finally {
        controller.cleanup();
      }
    });
  }

  test("separates adjacent prompt transcription jobs with no surrounding text", async () => {
    const state = createInitialState();
    state.panelFocus = "chat";
    state.chatFocus = "prompt";
    state.vim.mode = "normal";

    let clock = 45_000;
    const transcriptSuccesses: Array<(text: string) => void> = [];
    const controller = createVoiceInputController(
      state,
      {
        transcribeAudio(_audioBase64, _mimeType, onSuccess) {
          transcriptSuccesses.push(onSuccess);
        },
      },
      () => {},
      {
        startRecorder: () => ({
          stop: async () => ({ bytes: Buffer.from([1, 2, 3]), mimeType: "audio/wav" }),
          abort() {},
        }),
        now: () => clock,
      },
    );

    try {
      expect(controller.handleKey({ type: "char", char: " ", event: "press" })).toBe(true);
      clock += 600;
      expect(controller.handleKey({ type: "char", char: " ", event: "release" })).toBe(true);
      await Promise.resolve();

      expect(controller.handleKey({ type: "char", char: " ", event: "press" })).toBe(true);
      expect(state.voicePrompt?.prefixText).toBe(" ");
      clock += 600;
      expect(controller.handleKey({ type: "char", char: " ", event: "release" })).toBe(true);
      await Promise.resolve();

      transcriptSuccesses[0]!("one");
      transcriptSuccesses[1]!("two");

      expect(state.inputBuffer).toBe("one two");
    } finally {
      controller.cleanup();
    }
  });

  test("enter moves multiple prompt transcription jobs into a pending chat message", async () => {
    const state = createInitialState();
    state.panelFocus = "chat";
    state.chatFocus = "prompt";
    state.vim.mode = "normal";
    state.inputBuffer = "say";
    state.cursorPos = 3;

    let clock = 50_000;
    const transcriptSuccesses: Array<(text: string) => void> = [];
    let completedText = "";
    const controller = createVoiceInputController(
      state,
      {
        transcribeAudio(_audioBase64, _mimeType, onSuccess) {
          transcriptSuccesses.push(onSuccess);
        },
      },
      () => {},
      {
        startRecorder: () => ({
          stop: async () => ({ bytes: Buffer.from([1, 2, 3]), mimeType: "audio/wav" }),
          abort() {},
        }),
        now: () => clock,
        submitPendingTranscription: (placeholderText) => {
          const message: UserMessage = { role: "user", text: placeholderText, metadata: null };
          state.messages.push(message);
          state.inputBuffer = "";
          state.cursorPos = 0;
          return {
            message,
            startedAt: 456,
            convId: state.convId,
            provider: state.provider,
            model: state.model,
            effort: state.effort,
            fastMode: state.fastMode,
            folderId: state.sidebar.currentFolderId,
            wasStreaming: false,
          };
        },
        completePendingTranscription: (submission, finalText) => {
          completedText = finalText;
          submission.message.text = finalText;
          if (state.voiceMessage?.message === submission.message) state.voiceMessage = null;
        },
      },
    );

    try {
      expect(controller.handleKey({ type: "char", char: " ", event: "press" })).toBe(true);
      clock += 600;
      expect(controller.handleKey({ type: "char", char: " ", event: "release" })).toBe(true);
      await Promise.resolve();
      expect(controller.handleKey({ type: "char", char: " ", event: "press" })).toBe(true);
      clock += 600;
      expect(controller.handleKey({ type: "char", char: " ", event: "release" })).toBe(true);
      await Promise.resolve();

      state.autocomplete = {
        type: "macro",
        selection: -1,
        prefix: "/go",
        tokenStart: 0,
        matches: [{ name: "/go", desc: "Go ahead and implement" }],
      };
      expect(controller.handleKey({ type: "enter" })).toBe(true);
      expect(state.autocomplete).toBeNull();
      expect(state.voicePromptJobs).toHaveLength(0);
      expect(state.messages[0]?.role).toBe("user");
      expect((state.messages[0] as UserMessage).text).toContain("Transcribing…");

      transcriptSuccesses[1]!("two");
      expect(completedText).toBe("");
      expect((state.messages[0] as UserMessage).text).toContain("Transcribing…");

      transcriptSuccesses[0]!("one");
      expect(completedText).toBe("say one two");
      expect((state.messages[0] as UserMessage).text).toBe("say one two");
    } finally {
      controller.cleanup();
    }
  });

  test("enter opens the queue prompt instead of submitting while streaming", async () => {
    const state = createInitialState();
    state.panelFocus = "chat";
    state.chatFocus = "prompt";
    state.vim.mode = "normal";
    state.inputBuffer = "while streaming";
    state.cursorPos = state.inputBuffer.length;

    let clock = 60_000;
    let submitCalls = 0;
    let submittedTiming: string | undefined;
    const controller = createVoiceInputController(
      state,
      { transcribeAudio() {} },
      () => {},
      {
        startRecorder: () => ({
          stop: async () => ({ bytes: Buffer.from([1, 2, 3]), mimeType: "audio/wav" }),
          abort() {},
        }),
        now: () => clock,
        shouldQueuePendingTranscription: () => true,
        openPendingTranscriptionQueuePrompt: (previewText) => {
          openQueuePrompt(state, previewText);
        },
        submitPendingTranscription: (placeholderText, options) => {
          submitCalls++;
          submittedTiming = options?.queueTiming;
          const message: UserMessage = { role: "user", text: placeholderText, metadata: null };
          return {
            message,
            startedAt: 789,
            convId: "conv-streaming",
            provider: state.provider,
            model: state.model,
            effort: state.effort,
            fastMode: state.fastMode,
            folderId: state.sidebar.currentFolderId,
            wasStreaming: true,
          };
        },
      },
    );

    try {
      expect(controller.handleKey({ type: "char", char: " ", event: "press" })).toBe(true);
      clock += 600;
      expect(controller.handleKey({ type: "char", char: " ", event: "release" })).toBe(true);
      await Promise.resolve();

      expect(controller.handleKey({ type: "enter" })).toBe(true);
      expect(submitCalls).toBe(0);
      expect(state.queuePrompt?.text).toContain("Transcribing…");
      expect(state.voicePromptJobs).toHaveLength(1);

      const queueTiming = state.queuePrompt!.selection;
      state.queuePrompt = null;
      expect(controller.submitActiveTranscription({ queueTiming })).toBe(true);
      expect(submitCalls).toBe(1);
      expect(submittedTiming).toBe("steer");
      expect(state.voicePromptJobs).toHaveLength(0);
    } finally {
      controller.cleanup();
    }
  });

  test("enter while actively recording submits a queued placeholder during streaming", async () => {
    const state = createInitialState();
    state.panelFocus = "chat";
    state.chatFocus = "prompt";
    state.vim.mode = "normal";
    state.convId = "conv-streaming";

    let clock = 61_000;
    let submittedTiming: string | undefined;
    let submittedPlaceholder = "";
    let transcriptSuccess: ((text: string) => void) | null = null;
    const controller = createVoiceInputController(
      state,
      {
        transcribeAudio(_audioBase64, _mimeType, onSuccess) {
          transcriptSuccess = onSuccess;
        },
      },
      () => {},
      {
        startRecorder: () => ({
          stop: async () => ({ bytes: Buffer.from([1, 2, 3]), mimeType: "audio/wav" }),
          abort() {},
        }),
        now: () => clock,
        shouldQueuePendingTranscription: () => true,
        submitPendingTranscription: (placeholderText, options) => {
          submittedPlaceholder = placeholderText;
          submittedTiming = options?.queueTiming;
          const message: UserMessage = { role: "user", text: placeholderText, metadata: null };
          const queuedMessage = { convId: state.convId!, text: placeholderText, timing: options?.queueTiming ?? "message-end" as const };
          state.queuedMessages.push(queuedMessage);
          return {
            message,
            queuedMessage,
            startedAt: 790,
            convId: state.convId,
            provider: state.provider,
            model: state.model,
            effort: state.effort,
            fastMode: state.fastMode,
            folderId: state.sidebar.currentFolderId,
            wasStreaming: true,
          };
        },
      },
    );

    try {
      expect(controller.handleKey({ type: "char", char: " ", event: "press" })).toBe(true);
      clock += 600;
      expect(controller.handleKey({ type: "enter" })).toBe(true);
      await Promise.resolve();

      expect(submittedTiming).toBe("message-end");
      expect(submittedPlaceholder).toContain("Transcribing…");
      expect(state.queuedMessages[0]?.text).toContain("Transcribing…");
      expect(state.messages.some(message => message.role === "user" && message.text.includes("Transcribing…"))).toBe(false);

      expect(transcriptSuccess).not.toBeNull();
      transcriptSuccess!("queued text");
    } finally {
      controller.cleanup();
    }
  });
});

test.each(["still recording", "failed", "deleted", "too short", "empty"] as const)(
  "two clips before a slash macro preserve its word boundary when the second is %s", async outcome => {
    const state = createInitialState();
    state.panelFocus = "chat";
    state.chatFocus = "prompt";
    state.vim.mode = "normal";
    state.inputBuffer = "/go";
    state.cursorPos = 0;
    let clock = 0;
    const requests: Array<{ succeed: (text: string) => void; fail: (message: string) => void }> = [];
    const controller = createVoiceInputController(state, {
      transcribeAudio(_audio, _mime, succeed, fail) {
        requests.push({ succeed, fail: fail! });
      },
    }, () => {}, {
      startRecorder: () => ({
        stop: async () => ({ bytes: Buffer.from([1]), mimeType: "audio/wav" }),
        abort() {},
      }),
      now: () => clock,
    });
    try {
      const press = () => controller.handleKey({ type: "char", char: " ", event: "press" });
      const release = () => controller.handleKey({ type: "char", char: " ", event: "release" });
      press();
      clock += 600;
      release();
      await Promise.resolve();
      press();
      const recording = outcome === "still recording" || outcome === "too short";
      if (recording) requests[0]!.succeed("context");
      clock += outcome === "too short" ? 50 : 600;
      release();
      await Promise.resolve();
      if (!recording) requests[0]!.succeed("context");
      if (outcome === "deleted") expect(controller.handleKey({ type: "backspace" })).toBe(true);
      if (outcome === "failed") requests[1]!.fail("transcription failed");
      if (outcome === "empty") requests[1]!.succeed("");
      if (outcome === "still recording") requests[1]!.succeed("details");
      expect(state.voicePromptJobs).toHaveLength(0);
      expect(state.inputBuffer).toBe(outcome === "still recording" ? "context details /go" : "context /go");
      expect(expandMacros(state.inputBuffer)).toContain("Go ahead and implement that");
    } finally { controller.cleanup(); }
  },
);

describe("native voice input", () => {
  function setup(nativeAudioEnabled: (buffer: string) => boolean = () => true) {
    const state = createInitialState();
    state.panelFocus = "chat";
    state.chatFocus = "prompt";
    state.vim.mode = "normal";
    let clock = 0;
    const requests: Array<{ id?: string; succeed: (text: string) => void; fail: (message: string) => void }> = [];
    const sent: Array<{ text: string; clips?: VoiceClip[] }> = [];
    const failures: string[] = [];
    const captures: PromiseWithResolvers<{ bytes: Buffer; mimeType: string }>[] = [];
    const controller = createVoiceInputController(state, {
      transcribeAudio(_audio, _mime, succeed, fail, id) {
        requests.push({ id, succeed, fail: fail! });
      },
    }, () => {}, {
      now: () => clock,
      nativeAudioEnabled,
      startRecorder() {
        const capture = Promise.withResolvers<{ bytes: Buffer; mimeType: string }>();
        captures.push(capture);
        return { stop: () => capture.promise, abort() {} };
      },
      submitPendingTranscription(text) {
        state.inputBuffer = "";
        state.cursorPos = 0;
        return {
          message: { role: "user", text, metadata: null }, startedAt: clock, convId: state.convId,
          provider: state.provider, model: state.model, effort: state.effort, fastMode: state.fastMode,
          folderId: null, wasStreaming: false,
        };
      },
      completePendingTranscription(submission, text) { sent.push({ text, clips: submission.voiceClips }); },
      failPendingTranscription(_submission, message) { failures.push(message); },
    });
    function record(submit = false) {
      expect(controller.handleKey({ type: "char", char: " ", event: "press" })).toBe(true);
      clock += 600;
      expect(controller.handleKey(submit ? { type: "enter" } : { type: "char", char: " ", event: "release" })).toBe(true);
      const index = captures.length - 1;
      return async (error?: string) => {
        if (error) captures[index]!.reject(new Error(error));
        else captures[index]!.resolve({ bytes: Buffer.from([index + 1]), mimeType: "audio/wav" });
        await Promise.resolve();
      };
    }
    function edit(text: string, cursor = text.length) {
      const previous = state.inputBuffer;
      state.inputBuffer = text;
      state.cursorPos = cursor;
      controller.syncPromptEdit(previous);
    }
    return { state, controller, requests, sent, failures, record, edit };
  }

  test("Enter while recording sends once on capture, and late ASR cannot touch the next draft", async () => {
    const { state, controller, requests, sent, failures, record, edit } = setup();
    try {
      edit("hello!");
      const finish = record(true);
      expect(sent).toHaveLength(0);
      await finish();
      expect(requests).toHaveLength(0);
      const id = sent[0]!.clips![0]!.id;
      expect(voiceIds(sent[0]!.text)).toEqual([id]);
      expect(sent).toEqual([{ text: `hello! ${voiceMarker(id)}`, clips: [{ id, base64: "AQ==" }] }]);
      expect(state.voiceMessage).toBeNull();
      edit("next");
      await record()();
      expect(controller.handleKey({ type: "enter" })).toBe(true);
      expect(sent[1]?.text).toBe(`next ${voiceMarker(requests[0]!.id!)}`);
      edit("another draft");
      requests[0]!.succeed("old");
      requests[0]!.fail("old error");
      expect(sent).toHaveLength(2);
      expect(state.inputBuffer).toBe("another draft");
      expect(failures).toEqual([]);
    } finally { controller.cleanup(); }
  });

  test("Enter during ASR preserves slot order when the earlier capture is still closing", async () => {
    const { controller, requests, sent, record, edit } = setup();
    try {
      edit("leftright", 4);
      const first = record();
      await record()();
      requests[0]!.succeed("second");
      expect(controller.handleKey({ type: "enter" })).toBe(true);
      expect(sent).toHaveLength(0);
      await first();
      const secondId = requests[0]!.id!, firstId = sent[0]!.clips![0]!.id;
      expect(sent).toEqual([{
        text: `left ${voiceMarker(firstId)} ${voiceMarker(secondId)} right`,
        clips: [{ id: firstId, base64: "AQ==" }, { id: secondId, base64: "Ag==", transcript: "second" }],
      }]);
    } finally { controller.cleanup(); }
  });

  test("normal Enter preserves unedited dictation and surrounding typed changes", async () => {
    const { state, controller, requests, sent, record, edit } = setup();
    try {
      await record()();
      requests[0]!.succeed("  one  ");
      edit("before one");
      edit("before one after");
      expect(state.voicePromptJobs).toHaveLength(0);
      expect(controller.handleKey({ type: "enter" })).toBe(true);
      const id = requests[0]!.id!;
      expect(sent).toEqual([{
        text: `before ${voiceMarker(id)} after`, clips: [{ id, base64: "AQ==", transcript: "one" }],
      }]);
    } finally { controller.cleanup(); }
  });

  test("editing one transcript sends the correction as text alongside completed and pending clips", async () => {
    const { controller, requests, sent, record, edit } = setup();
    try {
      await record()();
      requests[0]!.succeed("one");
      await record()();
      requests[1]!.succeed("two");
      edit("corrected two");
      await record()();
      expect(controller.handleKey({ type: "enter" })).toBe(true);
      const two = requests[1]!.id!, three = requests[2]!.id!;
      expect(sent).toEqual([{
        text: `corrected ${voiceMarker(two)} ${voiceMarker(three)}`,
        clips: [{ id: two, base64: "Ag==", transcript: "two" }, { id: three, base64: "Aw==" }],
      }]);
    } finally { controller.cleanup(); }
  });

  test("edited dictation falls through to text submission", async () => {
    const { controller, requests, sent, record, edit } = setup();
    try {
      await record()();
      requests[0]!.succeed("do it");
      edit("do not do it");
      expect(controller.handleKey({ type: "enter" })).toBe(false);
      expect(sent).toHaveLength(0);
    } finally { controller.cleanup(); }
  });

  test("model eligibility is checked again on submit using the updated buffer", async () => {
    const { controller, requests, sent, record, edit } = setup(buffer => !buffer.includes("/model other"));
    try {
      await record()();
      edit("/model other");
      expect(controller.handleKey({ type: "enter" })).toBe(true);
      expect(sent).toHaveLength(0);
      requests[0]!.succeed("spoken");
      expect(sent).toEqual([{ text: "spoken /model other", clips: undefined }]);
      await record(true)();
      expect(sent[1]?.clips?.[0]?.base64).toBe("Ag==");
    } finally { controller.cleanup(); }
  });

  test("an off-mode capture can be submitted natively after a model change", async () => {
    let enabled = false;
    const { controller, requests, sent, record } = setup(() => enabled);
    try {
      await record()();
      expect(requests[0]!.id).toBeUndefined();
      requests[0]!.succeed("draft");
      enabled = true;
      expect(controller.submitActiveTranscription({ queueTiming: "message-end" })).toBe(true);
      const clip = sent[0]!.clips![0]!;
      expect(clip).toMatchObject({ base64: "AQ==", transcript: "draft" });
      expect(voiceIds(sent[0]!.text)).toEqual([clip.id]);
    } finally { controller.cleanup(); }
  });

  test("inserting a clip inside earlier dictation keeps the split words as text", async () => {
    const { state, controller, requests, sent, record } = setup();
    try {
      await record()();
      requests[0]!.succeed("red blue");
      state.cursorPos = 3;
      await record(true)();
      const id = sent[0]!.clips![0]!.id;
      expect(sent).toEqual([{ text: `red ${voiceMarker(id)} blue`, clips: [{ id, base64: "Ag==" }] }]);
    } finally { controller.cleanup(); }
  });

  test("a transcription error while awaiting another WAV still delivers both clips", async () => {
    const { controller, requests, sent, failures, record } = setup();
    try {
      await record()();
      const next = record(true);
      requests[0]!.fail("unavailable");
      await next();
      expect(sent[0]?.clips?.map(clip => clip.base64)).toEqual(["AQ==", "Ag=="]);
      expect(failures).toEqual([]);
    } finally { controller.cleanup(); }
  });

  test.each(["empty", "error"])("keeps native audio after %s ASR and blocks text-only sends", async outcome => {
    let enabled = true;
    const { state, controller, requests, sent, record } = setup(() => enabled);
    try {
      await record()();
      if (outcome === "empty") requests[0]!.succeed(" ");
      else requests[0]!.fail("unavailable");
      expect(state.inputBuffer).toBe("[voice]");
      enabled = false;
      expect(controller.handleKey({ type: "enter" })).toBe(true);
      expect(sent).toHaveLength(0);
      expect(state.messages.at(-1)).toMatchObject({ role: "system", text: expect.stringContaining("replace [voice]") });
      enabled = true;
      expect(controller.handleKey({ type: "enter" })).toBe(true);
      const id = requests[0]!.id!;
      expect(sent).toEqual([{ text: voiceMarker(id), clips: [{ id, base64: "AQ==" }] }]);
    } finally { controller.cleanup(); }
  });

  test("failed capture cannot send a partial native message", async () => {
    const { controller, sent, failures, record, edit } = setup();
    try {
      edit("typed");
      await record(true)("microphone lost");
      expect(sent).toHaveLength(0);
      expect(failures).toEqual(["Voice capture failed: microphone lost"]);
    } finally { controller.cleanup(); }
  });
});
