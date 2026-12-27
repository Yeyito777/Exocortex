import { describe, expect, test } from "bun:test";
import { tryCommand } from "./commands";
import { applyInlineCommands, previewInlineCommands } from "./inlineeffort";
import { createInitialState } from "./state";
import type { ProviderInfo } from "./messages";

const providers: ProviderInfo[] = [
  {
    id: "deepseek",
    label: "DeepSeek",
    defaultModel: "deepseek-v4-pro",
    allowsCustomModels: false,
    supportsFastMode: false,
    models: [
      {
        id: "deepseek-v4-pro",
        label: "DeepSeek V4 Pro",
        maxContext: 1_000_000,
        supportedEfforts: [
          { effort: "max", description: "Deep" },
        ],
        defaultEffort: "max",
      },
    ],
  },
  {
    id: "openai",
    label: "OpenAI",
    defaultModel: "gpt-5.4",
    allowsCustomModels: true,
    supportsFastMode: true,
    models: [
      {
        id: "gpt-5.4",
        label: "GPT-5.4",
        maxContext: 272_000,
        supportedEfforts: [
          { effort: "low", description: "Fast" },
          { effort: "medium", description: "Balanced" },
          { effort: "high", description: "Deep" },
        ],
        defaultEffort: "medium",
      },
    ],
  },
];

function stateWithEfforts() {
  const state = createInitialState();
  state.providerRegistry = structuredClone(providers);
  state.provider = "openai";
  state.model = "gpt-5.4";
  state.effort = "low";
  return state;
}

describe("inline /effort command", () => {
  test("sets effort and removes the command from the message text", () => {
    const state = stateWithEfforts();

    const result = applyInlineCommands("please /effort high answer this", state);

    expect(result).toEqual({ text: "please answer this", efforts: ["high"], fastModes: [] });
    expect(state.effort).toBe("high");
    expect((state.messages.at(-1) as { text?: string } | undefined)?.text).toBe("Effort set to high");
  });

  test("honors the last valid inline effort while preserving message boundaries", () => {
    const state = stateWithEfforts();

    const result = applyInlineCommands("first\n/effort medium\nsecond /effort high third", state);

    expect(result).toEqual({ text: "first\nsecond third", efforts: ["medium", "high"], fastModes: [] });
    expect(state.effort).toBe("high");
  });

  test("leaves unsupported inline effort tokens as message text", () => {
    const state = stateWithEfforts();

    const result = applyInlineCommands("please /effort max answer", state);

    expect(result).toEqual({ text: "please /effort max answer", efforts: [], fastModes: [] });
    expect(state.effort).toBe("low");
    expect(state.messages).toEqual([]);
  });

  test("does not let multiline /effort prompts get swallowed by standalone command handling", () => {
    const state = stateWithEfforts();

    expect(tryCommand("/effort high\nanswer this", state)).toBeNull();
  });

  test("skips ordinary paste text, paths, and URLs while finding whole command words", () => {
    const state = stateWithEfforts();
    const code = "From https://example.org/effort high, see /fast/on or src/queue in a/b. ".repeat(600);
    const text = code + "OK.\n/effort\nmedium\n/fast on\nEnd";
    expect(previewInlineCommands(text, state)).toEqual({
      text: code + "OK.\nEnd", efforts: ["medium"], fastModes: [true],
    });
    expect(previewInlineCommands("  /model openai", state)).not.toHaveProperty("error");
    expect(previewInlineCommands(code + "/model openai", state).error).toContain("Usage: /model");
  });
});

describe("inline /fast command", () => {
  test("sets fast mode and removes the command from the message text", () => {
    const state = stateWithEfforts();
    state.fastMode = false;

    const result = applyInlineCommands("please /fast on answer this", state);

    expect(result).toEqual({ text: "please answer this", efforts: [], fastModes: [true] });
    expect(state.fastMode).toBe(true);
    expect((state.messages.at(-1) as { text?: string } | undefined)?.text).toBe("Fast mode enabled.");
  });

  test("toggles fast mode without an inline argument", () => {
    const state = stateWithEfforts();
    state.fastMode = false;

    const result = applyInlineCommands("please /fast answer this", state);

    expect(result).toEqual({ text: "please answer this", efforts: [], fastModes: [true] });
    expect(state.fastMode).toBe(true);
  });

  test("honors the last inline fast mode while preserving message boundaries", () => {
    const state = stateWithEfforts();
    state.fastMode = false;

    const result = applyInlineCommands("first\n/fast on\nsecond /fast off third", state);

    expect(result).toEqual({ text: "first\nsecond third", efforts: [], fastModes: [true, false] });
    expect(state.fastMode).toBe(false);
  });

  test("leaves inline fast tokens as message text when the provider does not support fast mode", () => {
    const state = stateWithEfforts();
    state.provider = "deepseek";
    state.model = "deepseek-v4-pro";
    state.fastMode = false;

    const result = applyInlineCommands("please /fast on answer", state);

    expect(result).toEqual({ text: "please /fast on answer", efforts: [], fastModes: [] });
    expect(state.fastMode).toBe(false);
    expect(state.messages).toEqual([]);
  });

  test("does not let multiline /fast prompts get swallowed by standalone command handling", () => {
    const state = stateWithEfforts();

    expect(tryCommand("/fast on\nanswer this", state)).toBeNull();
  });
});

describe("inline /queue command", () => {
  test("can preview a command chain without applying its setting changes", () => {
    const state = stateWithEfforts();

    const result = previewInlineCommands("/replay /effort high /queue", state);

    expect(result).toEqual({
      text: "/replay",
      efforts: ["high"],
      fastModes: [],
      queue: { type: "global" },
    });
    expect(state.effort).toBe("low");
    expect(state.messages).toEqual([]);
  });

  test("marks the message for the global idle queue and removes the command token", () => {
    const state = stateWithEfforts();

    const result = applyInlineCommands("please /queue answer this", state);

    expect(result).toEqual({ text: "please answer this", efforts: [], fastModes: [], queue: { type: "global" } });
    expect(state.messages).toEqual([]);
  });

  test("preserves message boundaries when /queue appears on its own line", () => {
    const state = stateWithEfforts();

    const result = applyInlineCommands("first\n/queue\nsecond", state);

    expect(result).toEqual({ text: "first\nsecond", efforts: [], fastModes: [], queue: { type: "global" } });
  });

  test("removing adjacent modifiers preserves pasted paragraph and whitespace boundaries", () => {
    const state = stateWithEfforts();
    for (const [input, stripped] of [
      ["a   /queue\t /effort high   /fast on   b", "a b"],
      ["a\n  /queue  \t /queue \n\nb", "a\n\nb"],
      ["  /queue\t\n/queue\nend", "\nend"],
      ["a\n /queue\n /queue\n", "a\n\n\n"],
      ["a\n/queue\n/queue\nend", "a\nend"],
      ["a\r\n /queue\r\n /queue\r\nb", "a\r\n\r\n\r\nb"],
      ["a\u00a0/queue\u00a0 /queue b", "a\u00a0 \u00a0 b"],
      ["a  /queue\n\n /queue \n b", "a\n\n b"],
      ["/queue  /queue  \n \t/queue", "\n"],
    ]) expect(previewInlineCommands(input, state).text).toBe(stripped);
    const line = "First /effort medium /fast on part\n/queue 1h 20m\nsecond part.\n";
    const preview = previewInlineCommands(line.repeat(500), state);
    expect(preview.text).toBe("First part\nsecond part.\n".repeat(500));
    expect(preview.efforts).toHaveLength(500);
    expect(preview.fastModes).toHaveLength(500);
    expect(preview.queue).toEqual({ type: "delay", delayMs: 4_800_000, label: "1h 20m" });
    expect(state.messages).toEqual([]);
  });

  test("uses the most recently updated matching conversation as the wait target", () => {
    const state = stateWithEfforts();
    state.sidebar.conversations = [
      { id: "older", provider: "openai", model: "gpt-5.4", effort: "medium", fastMode: false, createdAt: 1, updatedAt: 10, messageCount: 1, title: "Build", marked: false, pinned: false, streaming: false, unread: false, sortOrder: 1 },
      { id: "newer", provider: "openai", model: "gpt-5.4", effort: "medium", fastMode: false, createdAt: 2, updatedAt: 20, messageCount: 1, title: "Build", marked: false, pinned: false, streaming: false, unread: false, sortOrder: 2 },
    ];

    const result = applyInlineCommands("please /queue Build answer this", state);

    expect(result).toEqual({
      text: "please answer this",
      efforts: [],
      fastModes: [],
      queue: { type: "conversation", convId: "newer", label: "Build" },
    });
  });

  test("accepts multi-word conversation names", () => {
    const state = stateWithEfforts();
    state.sidebar.conversations = [
      { id: "conv", provider: "openai", model: "gpt-5.4", effort: "medium", fastMode: false, createdAt: 1, updatedAt: 10, messageCount: 1, title: "Build the Thing", marked: false, pinned: false, streaming: false, unread: false, sortOrder: 1 },
    ];

    const result = applyInlineCommands("please /queue Build the Thing answer this", state);

    expect(result).toEqual({
      text: "please answer this",
      efforts: [],
      fastModes: [],
      queue: { type: "conversation", convId: "conv", label: "Build the Thing" },
    });
  });

  test("accepts folder targets selected with the folder icon", () => {
    const state = stateWithEfforts();
    state.sidebar.folders = [
      { id: "folder-work", name: "Work", parentId: null, createdAt: 1, updatedAt: 1, pinned: false, sortOrder: 1 },
    ];

    const result = applyInlineCommands("please /queue 📁 Work answer this", state);

    expect(result).toEqual({
      text: "please answer this",
      efforts: [],
      fastModes: [],
      queue: { type: "folder", folderId: "folder-work", label: "Work" },
    });
  });

  test("parses compact and space-separated durations as a send delay", () => {
    const state = stateWithEfforts();

    expect(applyInlineCommands("/queue 8h3m1s check the build", state)).toEqual({
      text: "check the build",
      efforts: [],
      fastModes: [],
      queue: { type: "delay", delayMs: 28_981_000, label: "8h3m1s" },
    });
    expect(applyInlineCommands("please /queue 2h 30m answer this", state).queue)
      .toEqual({ type: "delay", delayMs: 9_000_000, label: "2h 30m" });
    expect(applyInlineCommands("/queue 9d", state).queue).toEqual({ type: "delay", delayMs: 777_600_000, label: "9d" });
  });

  test("stops the delay at message text that only starts like a duration", () => {
    const state = stateWithEfforts();

    expect(applyInlineCommands("/queue 5h 3 things to check", state)).toEqual({
      text: "3 things to check",
      efforts: [],
      fastModes: [],
      queue: { type: "delay", delayMs: 18_000_000, label: "5h" },
    });
    expect(applyInlineCommands("/queue 5m\n10s later", state).text.trim()).toBe("10s later");
  });

  test("prefers a duration over a conversation titled like one", () => {
    const state = stateWithEfforts();
    state.sidebar.conversations = [
      { id: "conv-5m", provider: "openai", model: "gpt-5.4", effort: "medium", fastMode: false, createdAt: 1, updatedAt: 10, messageCount: 1, title: "5m", marked: false, pinned: false, streaming: false, unread: false, sortOrder: 1 },
    ];

    expect(applyInlineCommands("/queue 5m go", state).queue).toEqual({ type: "delay", delayMs: 300_000, label: "5m" });
  });

  test("lets a delay wrap a queueable command", () => {
    const state = stateWithEfforts();

    expect(previewInlineCommands("/replay /queue 1h30m", state)).toEqual({
      text: "/replay",
      efforts: [],
      fastModes: [],
      queue: { type: "delay", delayMs: 5_400_000, label: "1h30m" },
    });
  });

  test("does not let message-leading /queue prompts get swallowed by standalone command handling", () => {
    const state = stateWithEfforts();

    expect(tryCommand("/queue hello", state)).toBeNull();
  });

  test("distinguishes trailing whitespace from pasted text after leading modifiers", () => {
    const body = "The latest results are available for review. ".repeat(2_000);
    for (const command of ["/queue", "/effort high", "/model openai gpt-5.4"]) {
      const state = stateWithEfforts();
      expect(tryCommand(command + "\t \n " + body, state)).toBeNull();
      expect(state.messages).toEqual([]);
      expect(tryCommand(command + "\t \n ", state)).not.toBeNull();
    }
  });
});
