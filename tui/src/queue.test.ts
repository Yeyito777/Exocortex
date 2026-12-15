import { describe, expect, test } from "bun:test";
import { createPendingAI, type ImageAttachment } from "./messages";
import {
  clearAllQueuedMessagesForConversation,
  confirmQueueMessage,
  enqueueGlobalIdleMessage,
  enqueueQueuedCommand,
  handleQueuePromptKey,
  isGlobalIdleQueuedMessage,
  noteImmediateQueuedDeliveries,
  openQueuePrompt,
  queueTimingLabel,
  removeLocalQueueEntry,
  cancelQueuePrompt,
  type QueuedCommandActions,
} from "./queue";
import type { KeyEvent } from "./input";
import { createInitialState, type QueueTiming } from "./state";
import { renderQueuePromptOverlay } from "./overlays";

function makeImage(): ImageAttachment {
  return {
    mediaType: "image/png",
    base64: "i-am-base64",
    sizeBytes: 1234,
  };
}

describe("queue prompt image handling", () => {
  test("keeps pending images visible while the queue prompt is open", () => {
    const state = createInitialState();
    const img = makeImage();

    state.pendingImages = [img];
    state.inputBuffer = "caption";
    state.cursorPos = state.inputBuffer.length;

    openQueuePrompt(state, "caption");

    expect(state.pendingImages).toEqual([img]);
    expect(state.queuePrompt).toEqual({
      text: "caption",
      selection: "steer",
      images: [img],
    });
    expect(state.queuePrompt?.images).not.toBe(state.pendingImages);
  });

  test("clears pending images when the message is actually queued", () => {
    const state = createInitialState();
    const img = makeImage();

    state.convId = "conv-1";
    state.pendingAI = createPendingAI(Date.now(), state.model);
    state.pendingImages = [img];

    openQueuePrompt(state, "caption");
    const result = confirmQueueMessage(state);

    expect(result).toEqual({
      action: "queue",
      queueId: expect.any(String),
      convId: "conv-1",
      text: "caption",
      timing: "steer",
      images: [img],
    });
    expect(state.pendingImages).toEqual([]);
    expect(state.queuePrompt).toBeNull();
    expect(state.queuedMessages).toEqual([
      expect.objectContaining({ id: expect.any(String), convId: "conv-1", text: "caption", timing: "steer", images: [img], source: "daemon" }),
    ]);
  });

  test("cancel keeps pending images in the prompt", () => {
    const state = createInitialState();
    const img = makeImage();

    state.pendingImages = [img];
    openQueuePrompt(state, "caption");

    cancelQueuePrompt(state);

    expect(state.pendingImages).toEqual([img]);
    expect(state.queuePrompt).toBeNull();
    expect(state.inputBuffer).toBe("caption");
    expect(state.cursorPos).toBe("caption".length);
  });

  test("cancel restores macro text without expanding it", () => {
    const state = createInitialState();

    openQueuePrompt(state, "/go please");
    cancelQueuePrompt(state);

    expect(state.queuePrompt).toBeNull();
    expect(state.inputBuffer).toBe("/go please");
    expect(state.cursorPos).toBe("/go please".length);
  });

  test("confirm expands macros only when queueing the message", () => {
    const state = createInitialState();

    state.convId = "conv-1";
    state.pendingAI = createPendingAI(Date.now(), state.model);

    openQueuePrompt(state, "/go please");
    const result = confirmQueueMessage(state);

    expect(result).toEqual({
      action: "queue",
      queueId: expect.any(String),
      convId: "conv-1",
      text: "Go ahead and implement that please",
      timing: "steer",
      images: undefined,
    });
    expect(state.queuedMessages).toEqual([
      expect.objectContaining({
        id: expect.any(String),
        convId: "conv-1",
        text: "Go ahead and implement that please",
        timing: "steer",
        images: undefined,
        source: "daemon",
      }),
    ]);
  });

  test("send-direct confirm clears pending images after streaming has already ended", () => {
    const state = createInitialState();
    const img = makeImage();

    state.convId = "conv-1";
    state.pendingImages = [img];
    openQueuePrompt(state, "caption");

    const result = confirmQueueMessage(state);

    expect(result).toEqual({
      action: "send_direct",
      text: "caption",
      images: [img],
    });
    expect(state.pendingImages).toEqual([]);
    expect(state.queuePrompt).toBeNull();
  });
});

describe("queue prompt timing options", () => {
  const press = (state: ReturnType<typeof createInitialState>, key: KeyEvent) => handleQueuePromptKey(key, state);
  const ch = (char: string) => ({ type: "char", char }) as KeyEvent;

  for (const provider of ["openai", "anthropic", "gemini", "deepseek", "opencode", "openrouter"] as const) {
    test(`${provider} offers supported timings in order and defaults to the first`, () => {
      const state = createInitialState();
      state.provider = provider;
      state.convId = "conv-1";
      state.pendingAI = createPendingAI(Date.now(), state.model);
      const timings: QueueTiming[] = provider === "openai" ? ["steer", "next-turn", "message-end"] : ["next-turn", "message-end"];
      const labels = provider === "openai" ? ["steer now", "next turn", "message end"] : ["next turn", "message end"];
      openQueuePrompt(state, "hi");
      for (const [i, timing] of timings.entries()) {
        const prompt = state.queuePrompt!;
        expect(prompt.selection).toBe(timing);
        const { payload } = renderQueuePromptOverlay(prompt, 80, 1, 20, provider);
        expect(Array.from(payload.matchAll(/steer now|next turn|message end/g), match => match[0])).toEqual(labels);
        expect(payload).toContain("▸ " + labels[i]);
        press(state, { type: "tab" } as KeyEvent);
      }
      expect(press(state, { type: "enter" } as KeyEvent)).toEqual({ type: "confirm" });
      expect(confirmQueueMessage(state)).toMatchObject({ action: "queue", timing: timings[0] });
    });
  }

  test("OpenAI next turn remains a distinct timing when confirmed", () => {
    const state = createInitialState();
    state.provider = "openai";
    state.convId = "conv-1";
    state.pendingAI = createPendingAI(Date.now(), state.model);
    openQueuePrompt(state, "hi");
    press(state, ch("j"));
    expect(confirmQueueMessage(state)).toMatchObject({ action: "queue", timing: "next-turn" });
    expect(queueTimingLabel(state.queuedMessages[0])).toBe("queued: next turn");
  });

  test("arrows and hjkl move by one option and stop at either end", () => {
    const state = createInitialState();
    state.provider = "openai";
    openQueuePrompt(state, "hi");
    const selection = () => state.queuePrompt!.selection;
    for (const key of [{ type: "down" }, ch("j"), ch("l"), { type: "right" }] as KeyEvent[]) {
      state.queuePrompt!.selection = "steer";
      for (const timing of ["next-turn", "message-end", "message-end"] as const) {
        press(state, key);
        expect(selection()).toBe(timing);
      }
    }
    for (const key of [{ type: "up" }, ch("k"), ch("h"), { type: "left" }] as KeyEvent[]) {
      state.queuePrompt!.selection = "message-end";
      for (const timing of ["next-turn", "steer", "steer"] as const) {
        press(state, key);
        expect(selection()).toBe(timing);
      }
    }
  });
});

describe("Chrono wait delivery", () => {
  for (const minutes of [1, 10]) {
    test(`immediate deliveries during a ${minutes}-minute wait`, () => {
      const state = createInitialState();
      const wait = { id: "chrono:wait:1", kind: "chrono", chronoMode: "wait", startedAt: 0, dueAt: minutes * 60_000 };
      state.sidebar.conversations = [{ id: "conv-1", streaming: true, tasks: [wait] } as never];
      for (const timing of ["steer", "next-turn", "message-end"] as const) {
        state.queuedMessages.push({ id: timing, convId: "conv-1", text: "hi", timing });
      }
      noteImmediateQueuedDeliveries(state);
      expect([...state.deliveringQueueIds]).toEqual(minutes === 1 ? ["steer"] : ["steer", "next-turn"]);
    });
  }
});

describe("global idle /queue optimistic display", () => {
  test("queues registered commands without knowing their individual names", () => {
    const state = createInitialState();
    state.convId = "conv-command";
    state.inputBuffer = "/compact /queue Build";
    state.cursorPos = state.inputBuffer.length;
    const calls: unknown[][] = [];
    const daemon: QueuedCommandActions = {
      queueMessage(...args) {
        calls.push(args);
      },
    };
    const waitTarget = { type: "conversation", convId: "dependency", label: "Build" } as const;

    const ok = enqueueQueuedCommand(
      state,
      daemon,
      { name: "/compact", text: "/compact" },
      waitTarget,
    );

    expect(ok).toBe(true);
    expect(state.queuedMessages).toEqual([expect.objectContaining({
      id: expect.any(String),
      convId: "conv-command",
      text: "/compact",
      command: { name: "/compact" },
      source: "global-idle",
      target: "conversation",
      waitTarget,
    })]);
    expect(calls).toEqual([[
      "conv-command",
      "/compact",
      "message-end",
      undefined,
      {
        queueId: state.queuedMessages[0].id,
        command: { name: "/compact" },
        source: "global-idle",
        target: "conversation",
        waitTarget,
      },
    ]]);
    expect(state.inputBuffer).toBe("");
  });

  test("creates a stable optimistic global-idle shadow", () => {
    const state = createInitialState();

    const queued = enqueueGlobalIdleMessage(state, "conv-1", "later");

    expect(isGlobalIdleQueuedMessage(queued)).toBe(true);
    expect(state.queuedMessages).toEqual([
      expect.objectContaining({ id: expect.any(String), convId: "conv-1", text: "later", timing: "message-end", source: "global-idle" }),
    ]);
  });

  test("captures draft settings for queued new conversations", () => {
    const state = createInitialState();

    const queued = enqueueGlobalIdleMessage(state, "reserved-conv", "start later", undefined, {
      target: "new-conversation",
      provider: "openai",
      model: "gpt-5.4",
      effort: "high",
      fastMode: true,
      folderId: "folder-1",
    });

    expect(queued).toEqual(expect.objectContaining({
      id: expect.any(String),
      convId: "reserved-conv",
      text: "start later",
      timing: "message-end",
      source: "global-idle",
      target: "new-conversation",
      provider: "openai",
      model: "gpt-5.4",
      effort: "high",
      fastMode: true,
      folderId: "folder-1",
    }));
  });

  test("stores conversation wait targets for the daemon command", () => {
    const state = createInitialState();

    const queued = enqueueGlobalIdleMessage(state, "conv-1", "later", undefined, {
      waitTarget: { type: "conversation", convId: "dependency", label: "Build" },
    });

    expect(queued).toEqual(expect.objectContaining({
      id: expect.any(String),
      convId: "conv-1",
      text: "later",
      timing: "message-end",
      source: "global-idle",
      waitTarget: { type: "conversation", convId: "dependency", label: "Build" },
    }));
    expect(queueTimingLabel(queued)).toBe("queued: after Build");
  });

  test("labels timed entries with the wall-clock time they send at", () => {
    const state = createInitialState();
    const createdAt = new Date(2026, 9, 9, 13, 0, 0).getTime();
    const short = enqueueGlobalIdleMessage(state, "conv-1", "soon", undefined, {
      waitTarget: { type: "delay", delayMs: 90_000, label: "90s" },
    });
    short.createdAt = createdAt;
    const long = enqueueGlobalIdleMessage(state, "conv-1", "tomorrow", undefined, {
      waitTarget: { type: "delay", delayMs: 12 * 3_600_000, label: "12h" },
    });
    long.createdAt = createdAt;

    expect(queueTimingLabel(short, createdAt)).toBe("queued: at 13:01:30");
    expect(queueTimingLabel(long, createdAt)).toBe("queued: at Oct 10 01:00");
  });

  test("daemon user_message cleanup does not remove a same-text global idle entry", () => {
    const state = createInitialState();
    state.queuedMessages.push({ convId: "conv-1", text: "same", timing: "next-turn" });
    const global = enqueueGlobalIdleMessage(state, "conv-1", "same");

    removeLocalQueueEntry(state, "conv-1", "same");

    expect(state.queuedMessages).toEqual([global]);
  });

  test("conversation deletion clears global idle queue entries too", () => {
    const state = createInitialState();
    enqueueGlobalIdleMessage(state, "conv-1", "global");
    enqueueGlobalIdleMessage(state, "conv-2", "keep");

    clearAllQueuedMessagesForConversation(state, "conv-1");

    expect(state.queuedMessages).toEqual([
      expect.objectContaining({ id: expect.any(String), convId: "conv-2", text: "keep", timing: "message-end", source: "global-idle" }),
    ]);
  });
});
