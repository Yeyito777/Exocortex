import { beforeEach, describe, expect, test } from "bun:test";
import { configuredConversationDefaults, defaultExocortexConfig, readExocortexConfig, saveConversationDefaults, writeExocortexConfig } from "@exocortex/shared/config";
import { cycleAutocomplete, updateAutocomplete } from "./autocomplete";
import { commandList, getCommandArgs, tryCommand, type CommandResult } from "./commands";
import { clearPreferredProvider } from "./preferences";
import { createInitialState } from "./state";
import { createTokenStatsBucket, DEFAULT_MODEL_BY_PROVIDER, DEFAULT_PROVIDER_ID, defaultEffortForModelId, type ProviderInfo, type TokenStatsSnapshot, type TokenUsageTotals } from "./messages";
import { theme, themes } from "./theme";
import { handleEvent, type DaemonActions } from "./events";
import { commandCompletions, resolveSlashShorthands } from "./slashsearch";

const providers: ProviderInfo[] = [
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
      {
        id: "no-fast-test-model",
        label: "No Fast test model",
        maxContext: 272_000,
        supportedEfforts: [
          { effort: "low", description: "Fast" },
          { effort: "ultra", description: "Delegating" },
        ],
        defaultEffort: "low",
        supportsFastMode: false,
      },
    ],
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    defaultModel: "deepseek-v4-pro",
    allowsCustomModels: true,
    supportsFastMode: false,
    models: [
      {
        id: "deepseek-v4-pro",
        label: "DeepSeek V4 Pro",
        maxContext: 1_000_000,
        supportedEfforts: [
          { effort: "none", description: "Off" },
          { effort: "high", description: "Deep" },
          { effort: "max", description: "Max" },
        ],
        defaultEffort: "high",
        supportsImages: false,
      },
    ],
  },
];

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function localDayKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

const todayDate = new Date();
todayDate.setHours(0, 0, 0, 0);
const yesterdayDate = new Date(todayDate);
yesterdayDate.setDate(yesterdayDate.getDate() - 1);
const todayKey = localDayKey(todayDate);
const yesterdayKey = localDayKey(yesterdayDate);

function totals(inputTokens: number, outputTokens: number, requests: number, cachedInputTokens = 0, uncachedInputTokens = 0): TokenUsageTotals {
  return {
    inputTokens,
    cachedInputTokens,
    cacheMissInputTokens: 0,
    uncachedInputTokens,
    unmeasuredInputTokens: Math.max(0, inputTokens - cachedInputTokens - uncachedInputTokens),
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    requests,
    estimatedInputCostUsd: 0,
    estimatedOutputCostUsd: 0,
    pricedInputTokens: 0,
    pricedOutputTokens: 0,
  };
}

function withCapturedCost(
  usage: TokenUsageTotals,
  estimatedInputCostUsd: number,
  estimatedOutputCostUsd: number,
  pricedInputTokens = usage.inputTokens,
  pricedOutputTokens = usage.outputTokens,
): TokenUsageTotals {
  return {
    ...usage,
    estimatedInputCostUsd,
    estimatedOutputCostUsd,
    pricedInputTokens,
    pricedOutputTokens,
  };
}

const ANSI_RE = /\x1b\[[0-9;]*m/g;

function plainText(state: ReturnType<typeof createInitialState>): string {
  return ((state.messages.at(-1) as { text?: string } | undefined)?.text ?? "").replace(ANSI_RE, "");
}

function daysAgoKey(days: number): string {
  const date = new Date(todayDate);
  date.setDate(date.getDate() - days);
  return localDayKey(date);
}

function usageWith(fields: Partial<TokenUsageTotals>): TokenUsageTotals {
  const usage = { ...totals(0, 0, 1), ...fields };
  usage.totalTokens = usage.inputTokens + usage.outputTokens;
  return usage;
}

/** Today's Claude turn was priced when it ran; yesterday's and last month's totals predate capture. */
function costStats(): TokenStatsSnapshot {
  const days: Array<{ day: string; byModel: Record<string, TokenUsageTotals> }> = [
    { day: todayKey, byModel: { "claude-opus-5-5": withCapturedCost(usageWith({ inputTokens: 1_000_000, cachedInputTokens: 1_000_000, outputTokens: 10_000 }), 0.2, 0.2) } },
    { day: yesterdayKey, byModel: { "claude-opus-5-5": usageWith({ inputTokens: 11_000_000, cachedInputTokens: 10_000_000, cacheMissInputTokens: 1_000_000, outputTokens: 100_000 }) } },
    { day: daysAgoKey(30), byModel: {
      "gpt-5.5": usageWith({ inputTokens: 3_000_000, cachedInputTokens: 2_000_000, unmeasuredInputTokens: 1_000_000, outputTokens: 1_000_000 }),
      "unknown-model": totals(123, 45, 1),
    } },
  ];
  const snapshotDays = days.map(({ day, byModel }) => ({ day, ...createTokenStatsBucket(), byModel }));
  return { updatedAt: Date.now(), today: snapshotDays[0], lifetime: { ...totals(15_000_123, 1_110_045, 4), byProvider: {}, byModel: {}, bySource: {} }, days: snapshotDays };
}

const tokenStats: TokenStatsSnapshot = {
  updatedAt: Date.now(),
  today: {
    day: todayKey,
    ...totals(1_500, 500, 3, 1_000, 500),
    byProvider: {
      openai: totals(1_500, 500, 3, 1_000, 500),
    },
    byModel: {
      "gpt-5.4": withCapturedCost(totals(1_200, 400, 2, 1_000, 200), 0.00075, 0.006),
      "deepseek-v4-pro": withCapturedCost(totals(300, 100, 1), 0, 0.000198, 0, 100),
    },
    bySource: {
      conversation: totals(1_200, 400, 2, 1_000, 200),
      title_generation: totals(300, 100, 1),
    },
  },
  lifetime: {
    ...totals(2_200, 800, 5, 1_200, 700),
    byProvider: {
      openai: totals(1_900, 700, 4, 1_200, 700),
      deepseek: totals(300, 100, 1),
    },
    byModel: {
      "gpt-5.4": withCapturedCost(totals(1_600, 600, 3, 1_200, 400), 0.0013, 0.009),
      "deepseek-v4-pro": withCapturedCost(totals(600, 200, 2), 0, 0.000396, 0, 200),
    },
    bySource: {
      conversation: totals(1_900, 700, 4, 1_200, 700),
      title_generation: totals(300, 100, 1),
    },
  },
  days: [
    {
      day: todayKey,
      ...totals(1_500, 500, 3, 1_000, 500),
      byProvider: {
        openai: totals(1_500, 500, 3, 1_000, 500),
      },
      byModel: {
        "gpt-5.4": withCapturedCost(totals(1_200, 400, 2, 1_000, 200), 0.00075, 0.006),
        "deepseek-v4-pro": withCapturedCost(totals(300, 100, 1), 0, 0.000198, 0, 100),
      },
      bySource: {
        conversation: totals(1_200, 400, 2, 1_000, 200),
        title_generation: totals(300, 100, 1),
      },
    },
    {
      day: yesterdayKey,
      ...totals(700, 300, 2, 200, 200),
      byProvider: {
        openai: totals(400, 200, 1, 200, 200),
        deepseek: totals(300, 100, 1),
      },
      byModel: {
        "gpt-5.4": withCapturedCost(totals(400, 200, 1, 200, 200), 0.00055, 0.003),
        "deepseek-v4-pro": withCapturedCost(totals(300, 100, 1), 0, 0.000198, 0, 100),
      },
      bySource: {
        conversation: totals(700, 300, 2, 200, 200),
      },
    },
  ],
};

beforeEach(() => {
  clearPreferredProvider();
  writeExocortexConfig(defaultExocortexConfig());
});

test("/audio defaults on, preserves opt-outs across sessions and rejects invalid settings", () => {
  const state = createInitialState();
  expect(state.nativeAudio).toBe(true);
  expect(tryCommand("/audio off", state)).toEqual({ type: "handled" });
  const reopened = createInitialState();
  expect(reopened.nativeAudio).toBe(false);
  tryCommand("/audio on extra", reopened);
  expect(reopened.nativeAudio).toBe(false);
  tryCommand("/audio on", reopened);
  expect(createInitialState().nativeAudio).toBe(true);
  tryCommand("/audio", reopened);
  expect(createInitialState().nativeAudio).toBe(false);
});

describe("/diagnostics", () => {
  test("toggles locally, clears the prompt, and persists across TUI sessions", () => {
    const state = createInitialState();
    expect(state.showDiagnostics).toBe(false);
    state.inputBuffer = "/diagnostics";
    state.cursorPos = state.inputBuffer.length;

    expect(tryCommand("/diagnostics", state)).toEqual({ type: "handled" });
    expect(state.showDiagnostics).toBe(true);
    expect(state.inputBuffer).toBe("");
    expect(state.cursorPos).toBe(0);
    expect(readExocortexConfig().tui?.diagnostics).toBe(true);
    expect(createInitialState().showDiagnostics).toBe(true);
    expect(state.messages.at(-1)).toMatchObject({ text: "Diagnostics enabled." });

    expect(tryCommand("/new", state)).toEqual({ type: "new_conversation" });
    expect(state.showDiagnostics).toBe(true);
    expect(tryCommand("/diagnostics", state)).toEqual({ type: "handled" });
    expect(state.showDiagnostics).toBe(false);
    expect(createInitialState().showDiagnostics).toBe(false);
    expect(state.messages.at(-1)).toMatchObject({ text: "Diagnostics disabled." });
  });

  test("supports explicit on/off and preserves unrelated UI and runtime config", () => {
    const original = {
      ...defaultExocortexConfig(),
      diagnostics: { performanceProfiling: true },
      tui: { hideSensitiveInfo: true },
    };
    writeExocortexConfig(original);
    const state = createInitialState();

    for (const text of ["/diagnostics on", "/diagnostics ON"]) {
      expect(tryCommand(text, state)).toEqual({ type: "handled" });
      expect(state.showDiagnostics).toBe(true);
    }
    expect(readExocortexConfig()).toEqual({
      ...original, tui: { ...original.tui, diagnostics: true },
    });
    expect(tryCommand("/diagnostics off", state)).toEqual({ type: "handled" });
    expect(readExocortexConfig()).toEqual({
      ...original, tui: { ...original.tui, diagnostics: false },
    });
    expect(state.hideSensitiveInfo).toBe(true);
  });

  test("rejects invalid arguments without changing the preference", () => {
    const state = createInitialState();
    const original = readExocortexConfig();
    for (const text of ["/diagnostics maybe", "/diagnostics on extra"]) {
      expect(tryCommand(text, state)).toEqual({ type: "handled" });
      expect(state.showDiagnostics).toBe(false);
      expect(readExocortexConfig()).toEqual(original);
      expect(state.messages.at(-1)).toMatchObject({ text: "Usage: /diagnostics [on|off]" });
    }
  });

  test("can toggle while streaming without altering token statistics", () => {
    const state = createInitialState();
    state.pendingAI = {
      role: "assistant", blocks: [],
      metadata: { startedAt: 1_000, endedAt: null, model: state.model, tokens: 123 },
    };
    expect(tryCommand("/diagnostics", state)).toEqual({ type: "handled" });
    expect(state.pendingAI.metadata?.tokens).toBe(123);
    expect(state.streamingTailMessages.at(-1)).toMatchObject({ text: "Diagnostics enabled." });
  });

  test("appears in help and command/argument completions", () => {
    const state = createInitialState();
    expect(commandList().some(item => item.name === "/diagnostics")).toBe(true);
    expect(getCommandArgs(state, "/diagnostics")["/diagnostics"].map(item => item.name))
      .toEqual(["on", "off"]);
    tryCommand("/help", state);
    expect(state.messages.at(-1)).toMatchObject({ text: expect.stringContaining("/diagnostics") });
  });
});

describe("/chat-bubbles", () => {
  test("defaults to right, switches explicitly, persists, and keeps other config", () => {
    const original = { ...defaultExocortexConfig(), tui: { hideSensitiveInfo: true, clock: "24h" as const } };
    writeExocortexConfig(original);
    const state = createInitialState();
    expect(state.chatBubbles).toBe("right");

    state.inputBuffer = "/chat-bubbles left";
    state.cursorPos = state.inputBuffer.length;
    expect(tryCommand("/chat-bubbles left", state)).toEqual({ type: "handled" });
    expect(state.chatBubbles).toBe("left");
    expect(state.inputBuffer).toBe("");
    expect(state.messages.at(-1)).toMatchObject({ text: "Your messages: left." });
    expect(readExocortexConfig()).toEqual({ ...original, tui: { ...original.tui, chatBubbles: "left" } });
    expect(createInitialState().chatBubbles).toBe("left");

    expect(tryCommand("/chat-bubbles RIGHT", state)).toEqual({ type: "handled" });
    expect(state.chatBubbles).toBe("right");
    expect(readExocortexConfig().tui?.chatBubbles).toBe("right");
    expect(createInitialState().chatBubbles).toBe("right");
  });

  test("bare /chat-bubbles shows the value; anything else shows the usage", () => {
    writeExocortexConfig(defaultExocortexConfig());
    const state = createInitialState();
    const before = readExocortexConfig();
    expect(tryCommand("/chat-bubbles", state)).toEqual({ type: "handled" });
    expect(state.messages.at(-1)).toMatchObject({ text: "Your messages: right." });
    expect(tryCommand("/chat-bubbles middle", state)).toEqual({ type: "handled" });
    expect(state.messages.at(-1)).toMatchObject({ text: "Usage: /chat-bubbles [left|right]" });
    expect(state.chatBubbles).toBe("right");
    expect(readExocortexConfig()).toEqual(before);
  });

  test("completes left and right", () => {
    expect(commandList().some(entry => entry.name === "/chat-bubbles")).toBe(true);
    expect(getCommandArgs(createInitialState(), "/chat-bubbles")["/chat-bubbles"].map(item => item.name)).toEqual(["right", "left"]);
  });
});

describe("/clock", () => {
  test("defaults to 12h, switches explicitly, persists, and keeps other config", () => {
    const original = { ...defaultExocortexConfig(), tui: { hideSensitiveInfo: true } };
    writeExocortexConfig(original);
    const state = createInitialState();
    expect(state.clock).toBe("12h");

    state.inputBuffer = "/clock 24h";
    state.cursorPos = state.inputBuffer.length;
    expect(tryCommand("/clock 24h", state)).toEqual({ type: "handled" });
    expect(state.clock).toBe("24h");
    expect(state.inputBuffer).toBe("");
    expect(state.messages.at(-1)).toMatchObject({ text: "Clock set to 24h." });
    expect(readExocortexConfig()).toEqual({ ...original, tui: { ...original.tui, clock: "24h" } });
    expect(createInitialState().clock).toBe("24h");

    expect(tryCommand("/clock 12H", state)).toEqual({ type: "handled" });
    expect(state.clock).toBe("12h");
    expect(readExocortexConfig().tui?.clock).toBe("12h");
    expect(createInitialState().clock).toBe("12h");
  });

  test("bare /clock shows the value without changing it", () => {
    const state = createInitialState();
    const before = readExocortexConfig();
    expect(tryCommand("/clock", state)).toEqual({ type: "handled" });
    expect(state.messages.at(-1)).toMatchObject({ text: "Clock: 12h." });
    expect(state.clock).toBe("12h");
    expect(readExocortexConfig()).toEqual(before);
    tryCommand("/clock 24h", state);
    tryCommand("/clock", state);
    expect(state.messages.at(-1)).toMatchObject({ text: "Clock: 24h." });
  });

  test("rejects invalid arguments without changing the preference", () => {
    const state = createInitialState();
    const before = readExocortexConfig();
    for (const text of ["/clock 13h", "/clock 24h extra"]) {
      expect(tryCommand(text, state)).toEqual({ type: "handled" });
      expect(state.clock).toBe("12h");
      expect(readExocortexConfig()).toEqual(before);
      expect(state.messages.at(-1)).toMatchObject({ text: "Usage: /clock [12h|24h]" });
    }
  });

  test("appears in help and command/argument completions", () => {
    const state = createInitialState();
    expect(commandList().some(item => item.name === "/clock")).toBe(true);
    expect(getCommandArgs(state, "/clock")["/clock"].map(item => item.name)).toEqual(["12h", "24h"]);
    tryCommand("/help", state);
    expect(state.messages.at(-1)).toMatchObject({ text: expect.stringContaining("/clock") });
  });
});

describe("/new", () => {
  test("resets pending conversation settings to product defaults", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    state.provider = "deepseek";
    state.model = "deepseek-v4-pro";
    state.effort = "max";
    state.fastMode = true;
    state.hasChosenProvider = true;
    state.contextTokens = 42_000;
    state.messages.push({ role: "user", text: "old chat", metadata: null });

    const result = tryCommand("/new", state);

    expect(result).toEqual({ type: "new_conversation" });
    expect(state.messages).toEqual([]);
    expect(state.contextTokens).toBe(0);
    expect(String(state.provider)).toBe(DEFAULT_PROVIDER_ID);
    expect(String(state.model)).toBe(DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    expect(String(state.effort)).toBe(defaultEffortForModelId(DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]));
    expect(state.fastMode).toBe(false);
    expect(state.hasChosenProvider).toBe(false);
  });
});

describe("/default-model command", () => {
  test("requests a daemon mutation without writing config or optimistically changing the draft", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);

    const result = tryCommand("/default-model openai gpt-5.4 high fast", state);

    expect(result).toEqual({ type: "conversation_defaults_changed", defaults: {
      provider: "openai",
      model: "gpt-5.4",
      effort: "high",
      fastMode: true,
    } });
    expect(configuredConversationDefaults()).toBeNull();
    expect(String(state.provider)).toBe("openai");
    expect(state.model).toBe(DEFAULT_MODEL_BY_PROVIDER.openai);
    expect(state.fastMode).toBe(false);
    expect(state.messages).toEqual([]);
  });

  test("saves the current selection", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    state.provider = "deepseek";
    state.model = "deepseek-v4-pro";
    state.effort = "max";
    state.fastMode = false;

    const result = tryCommand("/default-model current", state);

    expect(result).toEqual({ type: "conversation_defaults_changed", defaults: {
      provider: "deepseek",
      model: "deepseek-v4-pro",
      effort: "max",
      fastMode: false,
    } });
    expect(configuredConversationDefaults()).toBeNull();
  });

  test("requests a reset on the daemon without clearing TUI-host config", () => {
    saveConversationDefaults({ provider: "openai", model: "gpt-5.4", effort: "high", fastMode: true });
    const state = createInitialState();

    const result = tryCommand("/default-model reset", state);

    expect(result).toEqual({ type: "conversation_defaults_reset" });
    expect(configuredConversationDefaults()?.model).toBe("gpt-5.4");
    expect(String(state.provider)).toBe(DEFAULT_PROVIDER_ID);
    expect(String(state.model)).toBe(DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]);
    expect(String(state.effort)).toBe(defaultEffortForModelId(DEFAULT_PROVIDER_ID, DEFAULT_MODEL_BY_PROVIDER[DEFAULT_PROVIDER_ID]));
    expect(state.fastMode).toBe(false);
  });

  test("rejects unsupported fast mode", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);

    const result = tryCommand("/default-model deepseek/pro max fast", state);

    expect(result).toEqual({ type: "handled" });
    expect(configuredConversationDefaults()).toBeNull();
    expect((state.messages.at(-1) as { text?: string } | undefined)?.text).toBe("Fast mode is only available for deepseek conversations that support it.");
  });

  test("accepts na for providers without fast mode", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);

    const result = tryCommand("/default-model deepseek deepseek-v4-pro max na", state);

    expect(result).toEqual({ type: "conversation_defaults_changed", defaults: {
      provider: "deepseek",
      model: "deepseek-v4-pro",
      effort: "max",
      fastMode: false,
    } });
    expect(configuredConversationDefaults()).toBeNull();
  });

  test("shows the connected daemon's cached defaults rather than local config", () => {
    saveConversationDefaults({ provider: "openai", model: "local-only", effort: "high", fastMode: true });
    const state = createInitialState();
    state.conversationDefaults = {
      configured: true,
      defaults: { provider: "deepseek", model: "deepseek-v4-pro", effort: "max", fastMode: false },
    };
    expect(tryCommand("/default-model", state)).toEqual({ type: "handled" });
    expect(JSON.stringify(state.messages)).toContain("deepseek-v4-pro");
    expect(JSON.stringify(state.messages)).not.toContain("local-only");
  });

  test("does not claim to know defaults before connection bootstrap", () => {
    const state = createInitialState();
    tryCommand("/default-model", state);
    expect(JSON.stringify(state.messages)).toContain("Waiting for conversation defaults");
  });

  test("registers nested autocomplete entries", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);

    const args = getCommandArgs(state);

    expect(args["/default-model"].map((item) => item.name)).toEqual(["openai", "deepseek"]);
    expect(args["/default-model openai"].map((item) => item.name)).toContain("gpt-5.4");
    expect(args["/default-model openai gpt-5.4"].map((item) => item.name)).toEqual(["low", "medium", "high"]);
    expect(args["/default-model openai gpt-5.4 high"].map((item) => item.name)).toEqual(["fast", "off"]);
    expect(args["/default-model deepseek deepseek-v4-pro max"].map((item) => item.name)).toEqual(["na"]);
  });
});

test("/effort persistent requires a model advertising it", () => {
  const state = createInitialState();
  state.providerRegistry = structuredClone(providers);
  state.provider = "openai";
  const astra = state.providerRegistry[0]!.models[0]!;
  state.model = astra.id = "gpt-6.3-astra";
  astra.supportedEfforts.push({ effort: "persistent", description: "Keep working" });
  const menu = () => getCommandArgs(state, "/effort")["/effort"].map(item => item.name);
  expect(menu()).toContain("persistent");
  expect(tryCommand("/effort persistent", state)).toEqual({ type: "effort_changed", effort: "persistent" });
  state.provider = "deepseek";
  state.model = "deepseek-v4-pro";
  state.effort = "high";
  expect(menu()).not.toContain("persistent");
  expect(tryCommand("/effort persistent", state)).toEqual({ type: "handled" });
  expect(state.effort).toBe("high");
  state.model = "custom";
  expect(menu()).not.toContain("persistent");
});

describe("/fast command", () => {
  test("enables fast mode for supported providers", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    state.provider = "openai";
    state.model = "gpt-5.4";
    state.convId = "conv-openai";

    const result = tryCommand("/fast on", state);

    expect(result).toEqual({ type: "fast_mode_changed", enabled: true });
    expect(state.fastMode).toBe(true);
    expect(state.messages.at(-1)?.role).toBe("system");
    expect((state.messages.at(-1) as { text?: string } | undefined)?.text).toContain("Fast mode enabled");
  });

  test("reports unsupported providers without mutating fast mode", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    state.provider = "deepseek";
    state.model = "deepseek-v4-pro";
    state.fastMode = false;

    const result = tryCommand("/fast on", state);

    expect(result).toEqual({ type: "handled" });
    expect(state.fastMode).toBe(false);
    expect((state.messages.at(-1) as { text?: string } | undefined)?.text).toBe("Fast mode is only available for deepseek conversations that support it.");
  });

  test("reports models without a fast service tier", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    state.provider = "openai";
    state.model = "no-fast-test-model";
    state.fastMode = false;

    const result = tryCommand("/fast on", state);

    expect(result).toEqual({ type: "handled" });
    expect(state.fastMode).toBe(false);
    expect((state.messages.at(-1) as { text?: string } | undefined)?.text).toBe("Fast mode is only available for openai conversations that support it.");
  });

  test("toggles fast mode when called without arguments", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    state.provider = "openai";
    state.model = "gpt-5.4";
    state.fastMode = true;
    state.convId = "conv-openai";

    const result = tryCommand("/fast", state);

    expect(result).toEqual({ type: "fast_mode_changed", enabled: false });
    expect(state.fastMode).toBe(false);
    expect((state.messages.at(-1) as { text?: string } | undefined)?.text).toBe("Fast mode disabled.");
  });

  test("treats a non-argument word after /fast as prompt text", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    state.provider = "openai";
    state.model = "gpt-5.4";
    state.fastMode = false;

    const result = tryCommand("/fast toggle", state);

    expect(result).toBeNull();
    expect(state.fastMode).toBe(false);
    expect(state.messages).toEqual([]);
  });
});

describe("/replay", () => {
  test("returns a replay request for the active conversation", () => {
    const state = createInitialState();
    state.convId = "conv-replay";
    state.messages.push(
      { role: "user", text: "hello", metadata: { startedAt: 1, endedAt: 1, model: "gpt-5.4", tokens: 0 } },
      { role: "assistant", blocks: [{ type: "text", text: "partial" }], metadata: { startedAt: 2, endedAt: 3, model: "gpt-5.4", tokens: 12 } },
    );

    const result = tryCommand("/replay", state);

    expect(result).toEqual({ type: "replay_requested" });
    expect(state.messages).toHaveLength(2);
  });

  test("requires an active conversation", () => {
    const state = createInitialState();

    const result = tryCommand("/replay", state);

    expect(result).toEqual({ type: "handled" });
    expect((state.messages.at(-1) as { text?: string } | undefined)?.text).toBe("No active conversation to replay.");
  });

  test("rejects replay while streaming", () => {
    const state = createInitialState();
    state.convId = "conv-replay";
    state.messages.push({ role: "user", text: "hello", metadata: { startedAt: 1, endedAt: 1, model: "gpt-5.4", tokens: 0 } });
    state.pendingAI = { role: "assistant", blocks: [], metadata: null };

    const result = tryCommand("/replay", state);

    expect(result).toEqual({ type: "handled" });
    expect((state.streamingTailMessages.at(-1) as { text?: string } | undefined)?.text).toBe("Cannot replay the conversation while it is streaming.");
  });

  test("requires existing conversation history", () => {
    const state = createInitialState();
    state.convId = "conv-replay";

    const result = tryCommand("/replay", state);

    expect(result).toEqual({ type: "handled" });
    expect((state.messages.at(-1) as { text?: string } | undefined)?.text).toBe("No conversation history to replay.");
  });

  test("shows usage when extra arguments are provided", () => {
    const state = createInitialState();
    state.convId = "conv-replay";
    state.messages.push({ role: "user", text: "hello", metadata: { startedAt: 1, endedAt: 1, model: "gpt-5.4", tokens: 0 } });

    const result = tryCommand("/replay now", state);

    expect(result).toEqual({ type: "handled" });
    expect((state.messages.at(-1) as { text?: string } | undefined)?.text).toBe("Usage: /replay");
  });

  test("chains with /queue and can be scheduled while the conversation is streaming", () => {
    const state = createInitialState();
    state.convId = "conv-replay";
    state.inputBuffer = "/replay /queue";
    state.cursorPos = state.inputBuffer.length;
    state.messages.push({ role: "user", text: "hello", metadata: null });
    state.pendingAI = { role: "assistant", blocks: [], metadata: null };

    const result = tryCommand("/replay /queue", state);

    expect(result).toEqual({
      type: "replay_requested",
      queue: { type: "global" },
      queuedCommand: { name: "/replay", text: "/replay" },
      efforts: [],
      fastModes: [],
    });
    expect(state.inputBuffer).toBe("");
  });

  test("chains with a targeted /queue in either order", () => {
    const state = createInitialState();
    state.convId = "conv-replay";
    state.messages.push({ role: "user", text: "hello", metadata: null });
    state.sidebar.conversations = [
      {
        id: "dependency",
        provider: "openai",
        model: "gpt-5.4",
        effort: "medium",
        fastMode: false,
        createdAt: 1,
        updatedAt: 2,
        messageCount: 1,
        title: "Build the Thing",
        marked: false,
        pinned: false,
        streaming: true,
        unread: false,
        sortOrder: 1,
      },
    ];

    const expected: CommandResult = {
      type: "replay_requested",
      queue: { type: "conversation", convId: "dependency", label: "Build the Thing" },
      queuedCommand: { name: "/replay", text: "/replay" },
      efforts: [],
      fastModes: [],
    };
    expect(tryCommand("/replay /queue Build the Thing", state)).toEqual(expected);
    expect(tryCommand("/queue Build the Thing /replay", state)).toEqual(expected);
  });

  test("autocompletes a /queue target after /replay", () => {
    const state = createInitialState();
    state.sidebar.conversations = [
      {
        id: "dependency",
        provider: "openai",
        model: "gpt-5.4",
        effort: "medium",
        fastMode: false,
        createdAt: 1,
        updatedAt: 2,
        messageCount: 1,
        title: "Build the Thing",
        marked: false,
        pinned: false,
        streaming: true,
        unread: false,
        sortOrder: 1,
      },
    ];
    state.inputBuffer = "/replay /queue Bui";
    state.cursorPos = state.inputBuffer.length;

    updateAutocomplete(state);
    cycleAutocomplete(state, 1);

    expect(state.inputBuffer).toBe("/replay /queue Build the Thing");
  });

  test("applies other inline modifiers only after a queued replay validates", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    state.provider = "openai";
    state.model = "gpt-5.4";
    state.effort = "low";
    state.convId = "conv-replay";
    state.messages.push({ role: "user", text: "hello", metadata: null });

    const result = tryCommand("/replay /effort high /queue", state);

    expect(result).toEqual({
      type: "replay_requested",
      queue: { type: "global" },
      queuedCommand: { name: "/replay", text: "/replay" },
      efforts: ["high"],
      fastModes: [],
    });
    expect(String(state.effort)).toBe("high");
  });

  test("does not partially apply modifiers from an invalid replay chain", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    state.provider = "openai";
    state.model = "gpt-5.4";
    state.effort = "low";

    const result = tryCommand("/replay /effort high /queue", state);

    expect(result).toEqual({ type: "handled" });
    expect(state.effort).toBe("low");
    expect((state.messages.at(-1) as { text?: string } | undefined)?.text).toBe("No active conversation to replay.");
  });
});

describe("/compact", () => {
  test("returns a compaction request for the active conversation", () => {
    const state = createInitialState();
    state.convId = "conv-compact";
    state.messages.push(
      { role: "user", text: "hello", metadata: { startedAt: 1, endedAt: 1, model: "gpt-5.4", tokens: 0 } },
      { role: "assistant", blocks: [{ type: "text", text: "answer" }], metadata: { startedAt: 2, endedAt: 3, model: "gpt-5.4", tokens: 12 } },
    );

    const result = tryCommand("/compact", state);

    expect(result).toEqual({ type: "compact_requested" });
    expect(state.messages).toHaveLength(2);
  });

  test("requires an active conversation", () => {
    const state = createInitialState();

    const result = tryCommand("/compact", state);

    expect(result).toEqual({ type: "handled" });
    expect((state.messages.at(-1) as { text?: string } | undefined)?.text).toBe("No active conversation to compact.");
  });

  test("rejects compaction while streaming", () => {
    const state = createInitialState();
    state.convId = "conv-compact";
    state.messages.push({ role: "user", text: "hello", metadata: { startedAt: 1, endedAt: 1, model: "gpt-5.4", tokens: 0 } });
    state.pendingAI = { role: "assistant", blocks: [], metadata: null };

    const result = tryCommand("/compact", state);

    expect(result).toEqual({ type: "handled" });
    expect((state.streamingTailMessages.at(-1) as { text?: string } | undefined)?.text).toBe("Cannot compact the conversation while it is streaming.");
  });

  test("uses the same command composition path to queue compaction while streaming", () => {
    const state = createInitialState();
    state.convId = "conv-compact";
    state.messages.push({ role: "user", text: "hello", metadata: null });
    state.pendingAI = { role: "assistant", blocks: [], metadata: null };

    const result = tryCommand("/compact /queue", state);

    expect(result).toEqual({
      type: "compact_requested",
      queue: { type: "global" },
      queuedCommand: { name: "/compact", text: "/compact" },
      efforts: [],
      fastModes: [],
    });
  });

  test("requires existing conversation history", () => {
    const state = createInitialState();
    state.convId = "conv-compact";

    const result = tryCommand("/compact", state);

    expect(result).toEqual({ type: "handled" });
    expect((state.messages.at(-1) as { text?: string } | undefined)?.text).toBe("No conversation history to compact.");
  });

  test("shows usage when arguments are provided", () => {
    const state = createInitialState();
    state.convId = "conv-compact";
    state.messages.push({ role: "user", text: "hello", metadata: null });

    const result = tryCommand("/compact now", state);

    expect(result).toEqual({ type: "handled" });
    expect((state.messages.at(-1) as { text?: string } | undefined)?.text).toBe("Usage: /compact");
  });
});

describe("/model", () => {
  test("a bare model name finds its provider", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    state.provider = "openai";
    state.model = "gpt-5.4";
    state.convId = "conv-switch";

    expect(tryCommand("/model deepseek-v4-pro", state)).toEqual({ type: "model_changed", provider: "deepseek", model: "deepseek-v4-pro" });
    expect(tryCommand("/model openai/gpt-5.4", state)).toEqual({ type: "model_changed", provider: "openai", model: "gpt-5.4" });
    expect(tryCommand("/model v4", state)).toEqual({ type: "model_changed", provider: "deepseek", model: "deepseek-v4-pro" });
    expect(tryCommand("/model nonsense", state)).toEqual({ type: "handled" });
    expect((state.messages.at(-1) as { text?: string } | undefined)?.text).toStartWith("Unknown provider or model: nonsense");
  });

  test("keeps the context figure within one provider; another provider's is unknown", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    state.provider = "openai";
    state.model = "gpt-5.4";
    state.contextTokens = 12_345;
    state.convId = "conv-openai";

    tryCommand("/model openai no-fast-test-model", state);
    expect(String(state.model)).toBe("no-fast-test-model");
    expect(state.contextTokens).toBe(12_345);

    tryCommand("/model deepseek deepseek-v4-pro", state);
    expect(state.contextTokens).toBeNull();
  });

  test("switches an active conversation across providers and normalizes effort/fast mode", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    state.provider = "openai";
    state.model = "gpt-5.4";
    state.effort = "low";
    state.fastMode = true;
    state.contextTokens = 12_345;
    state.convId = "conv-openai";

    const result = tryCommand("/model deepseek deepseek-v4-pro", state);

    expect(result).toEqual({ type: "model_changed", provider: "deepseek", model: "deepseek-v4-pro" });
    expect(String(state.provider)).toBe("deepseek");
    expect(String(state.model)).toBe("deepseek-v4-pro");
    expect(String(state.effort)).toBe("high");
    expect(state.fastMode).toBe(false);
    expect(state.contextTokens).toBeNull();
    expect((state.messages.at(-1) as { text?: string } | undefined)?.text).toBe("Model set to deepseek/deepseek-v4-pro (effort high) (fast off)");
  });

  test("switching to a model without Fast disables an existing fast selection", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    state.provider = "openai";
    state.model = "gpt-5.4";
    state.effort = "medium";
    state.fastMode = true;
    state.convId = "conv-openai";

    const result = tryCommand("/model openai no-fast-test-model", state);

    expect(result).toEqual({ type: "model_changed", provider: "openai", model: "no-fast-test-model" });
    expect(state.fastMode).toBe(false);
    expect((state.messages.at(-1) as { text?: string } | undefined)?.text).toBe("Model set to openai/no-fast-test-model (effort low) (fast off)");
  });

  test("warns when switching to a model with a smaller known context window", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    state.provider = "deepseek";
    state.model = "deepseek-v4-pro";
    state.contextTokens = 500_000;
    state.convId = "conv-deepseek";

    const result = tryCommand("/model openai gpt-5.4", state);

    expect(result).toEqual({ type: "model_changed", provider: "openai", model: "gpt-5.4" });
    const warning = state.messages.at(-1) as { text?: string; color?: string } | undefined;
    expect(warning?.text ?? "").toContain("last known context (500,000 tokens) exceeds openai/gpt-5.4's max context (272,000)");
    expect(warning?.color).toBe(theme.warning);
    expect(state.contextTokens).toBeNull();
  });

  test("queues provider/model changes while streaming for the next turn", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    state.provider = "openai";
    state.model = "gpt-5.4";
    state.convId = "conv-openai";
    state.pendingAI = { role: "assistant", blocks: [], metadata: null };

    const result = tryCommand("/model deepseek deepseek-v4-pro", state);

    // Sent to the daemon, which holds it until the turn ends; the running turn keeps its model.
    expect(result).toEqual({ type: "model_changed", provider: "deepseek", model: "deepseek-v4-pro" });
    expect(state.provider).toBe("openai");
    expect(state.model).toBe("gpt-5.4");
    expect((state.streamingTailMessages.at(-1) as { text?: string } | undefined)?.text).toBe("Model set to deepseek/deepseek-v4-pro from the next turn");
  });
});

describe("/trim", () => {
  test("shows help when called without arguments", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    state.provider = "openai";
    state.model = "gpt-5.4";
    state.contextTokens = 42_000;

    const result = tryCommand("/trim", state);

    expect(result).toEqual({ type: "handled" });
    const text = (state.messages.at(-1) as { text?: string } | undefined)?.text ?? "";
    expect(text).toContain("Current context: 42,000 / 272,000 tokens");
    expect(text).toContain("/trim messages <n>");
    expect(text).toContain("/trim thinking <n>");
    expect(text).toContain("/trim toolresults <n>");
    expect(text).not.toContain("/compact");
  });

  test("tells Claude Code conversations that /compact is what shrinks their context", () => {
    const state = createInitialState();
    state.provider = "anthropic";
    tryCommand("/trim", state);
    const text = (state.messages.at(-1) as { text?: string } | undefined)?.text ?? "";
    expect(text).toEndWith("Claude Code resumes its own session, which keeps trimmed content; /compact shrinks its context.");
  });

  test("returns a trim request for valid input", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    state.convId = "conv-openai";

    const result = tryCommand("/trim thinking 5", state);

    expect(result).toEqual({ type: "trim_requested", mode: "thinking", count: 5 });
  });

  test("requires an active conversation", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);

    const result = tryCommand("/trim messages 3", state);

    expect(result).toEqual({ type: "handled" });
    expect((state.messages.at(-1) as { text?: string } | undefined)?.text).toBe("No active conversation to trim.");
  });

  test("rejects trimming while streaming", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    state.convId = "conv-openai";
    state.pendingAI = { role: "assistant", blocks: [], metadata: null };

    const result = tryCommand("/trim toolresults 2", state);

    expect(result).toEqual({ type: "handled" });
    expect((state.streamingTailMessages.at(-1) as { text?: string } | undefined)?.text).toBe("Cannot trim the conversation while it is streaming.");
  });

  test("rejects non-positive counts", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    state.convId = "conv-openai";

    const result = tryCommand("/trim messages 0", state);

    expect(result).toEqual({ type: "handled" });
    const text = (state.messages.at(-1) as { text?: string } | undefined)?.text ?? "";
    expect(text).toContain("Trim count must be a positive integer.");
  });
});

describe("/usage", () => {
  test("requests an OpenAI usage reset", () => {
    const state = createInitialState();
    state.provider = "openai";
    state.authByProvider.openai = true;
    state.inputBuffer = "/usage reset";

    expect(tryCommand("/usage reset", state)).toEqual({
      type: "usage_reset_requested",
      provider: "openai",
    });
    expect(state.inputBuffer).toBe("");
  });

  test("advertises the reset subcommand for completion", () => {
    const state = createInitialState();
    expect(getCommandArgs(state, "/usage")["/usage"]).toContainEqual(expect.objectContaining({
      name: "reset",
    }));
  });

  test("shows command usage for missing or unknown arguments", () => {
    const state = createInitialState();
    expect(tryCommand("/usage", state)).toEqual({ type: "handled" });
    expect(state.messages.at(-1)).toMatchObject({ role: "system", text: "Usage: /usage reset" });
  });

  test("rejects usage resets for a non-OpenAI provider", () => {
    const state = createInitialState();
    state.provider = "deepseek";
    state.authByProvider.deepseek = true;
    expect(tryCommand("/usage reset", state)).toEqual({ type: "handled" });
    expect(state.messages.at(-1)).toMatchObject({
      role: "system",
      text: "Usage resets are only supported for OpenAI.",
    });
  });
});

/** Run /tokens through its request and the daemon's get_token_stats reply. */
function runTokens(text: string, state: ReturnType<typeof createInitialState>): CommandResult | null {
  const result = tryCommand(text, state);
  if (result?.type !== "token_stats_requested") return result;
  const stats = state.tokenStats!;
  state.tokenStats = null;
  state.pendingTokenStatsView = { ...result.view, reqId: "token_stats_test" };
  handleEvent({ type: "token_stats", reqId: "token_stats_test", stats }, state, tokensDaemon);
  expect(state.pendingTokenStatsView).toBeNull();
  expect(state.tokenStats as TokenStatsSnapshot | null).toBe(stats);
  return { type: "handled" };
}

const tokensDaemon: DaemonActions = {
  subscribe() {},
  unsubscribe() {},
  sendMessage() {},
  setSystemInstructions() {},
  loadToolOutputs() {},
};

describe("/tokens", () => {
  test("shows a github-style heatmap and bottom summary stats from cached stats", () => {
    const state = createInitialState();
    state.tokenStats = structuredClone(tokenStats);

    const result = runTokens("/tokens 2", state);

    expect(result).toEqual({ type: "handled" });
    const text = (state.messages.at(-1) as { text?: string } | undefined)?.text ?? "";
    expect(text).not.toContain("Top models today:");
    expect(text).not.toContain("Top models lifetime:");
    expect(text).not.toContain("Sources today:");
    expect(text).toContain("Heatmap (");
    expect(text).not.toContain("max ");
    expect(text).toContain("Less");
    expect(text).toContain("More");
    expect(text).toContain("■");
    expect(text).toContain(`Tokens today: ${theme.accent}`);
    expect(text).toContain("2,000");
    expect(text).toContain("Maximum tokens:");
    expect(text).toContain("Average tokens:");
    expect(text).toContain("1,500");
    expect(text).toContain("Lifetime tokens:");
    expect(text).toContain("3,000");
  });

  test("leads with the open conversation's context meter and its provider's usage windows", () => {
    const state = createInitialState();
    state.providerRegistry = [...structuredClone(providers), {
      id: "anthropic",
      label: "Anthropic",
      defaultModel: "claude-opus-5-5",
      allowsCustomModels: true,
      supportsFastMode: false,
      models: [{ id: "claude-opus-5-5", label: "Opus 5.5", maxContext: 1_000_000, supportedEfforts: [], defaultEffort: "high" }],
    }];
    state.provider = "anthropic";
    state.model = "claude-opus-5-5";
    state.convId = "conv-claude";
    state.contextTokens = 70_309;
    state.authByProvider.anthropic = true;
    const now = Date.now();
    state.usageByProvider.anthropic = {
      fiveHour: { utilization: 84, resetsAt: now + (3 * 60 + 11) * 60_000 + 30_000 },
      sevenDay: { utilization: 98, resetsAt: now + ((24 + 13) * 60 + 51) * 60_000 + 30_000 },
    };
    const stats = structuredClone(tokenStats);
    stats.today.byProvider.anthropic = totals(46_000, 1_200, 5, 45_000);
    state.tokenStats = stats;

    expect(runTokens("/tokens", state)).toEqual({ type: "handled" });
    const text = stripAnsi((state.messages.at(-1) as { text?: string } | undefined)?.text ?? "");
    expect(text).toStartWith("This conversation: Anthropic · Opus-5.5\n  Context: 70,309 / 1,000,000 tokens (7%)\n  Anthropic usage: 5-hour 84% (resets in 3h:11m) · weekly 98% (resets in 1d:13h:51m)\n");
    expect(text).toContain("Today by provider (input/output): Anthropic 46,000/1,200 · OpenAI 1,500/500");
    expect(text).toContain("Tokens today: 2,000 • 3 req");
  });

  test("shows an OpenAI draft's context meter without usage it has no data for", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    state.provider = "openai";
    state.model = "gpt-5.4";
    state.contextTokens = 0;
    state.tokenStats = structuredClone(tokenStats);

    runTokens("/tokens", state);
    const text = stripAnsi((state.messages.at(-1) as { text?: string } | undefined)?.text ?? "");
    expect(text).toStartWith("New conversation: OpenAI · GPT-5.4\n  Context: 0 / 272,000 tokens (0%)\n\nHeatmap (");
  });

  test("averages only across active days in the displayed range", () => {
    const state = createInitialState();
    const sparseStats = structuredClone(tokenStats);
    sparseStats.lifetime = structuredClone(tokenStats.today);
    sparseStats.days = [structuredClone(tokenStats.today)];
    state.tokenStats = sparseStats;

    const result = runTokens("/tokens 3", state);

    expect(result).toEqual({ type: "handled" });
    const text = (state.messages.at(-1) as { text?: string } | undefined)?.text ?? "";
    expect(text).toContain("Average tokens:");
    expect(text).toContain("2,000");
    expect(text).not.toContain("667");
  });

  test("shows per-model token breakdowns when using the models view", () => {
    const state = createInitialState();
    state.tokenStats = structuredClone(tokenStats);

    const result = runTokens("/tokens models 2", state);

    expect(result).toEqual({ type: "handled" });
    const text = (state.messages.at(-1) as { text?: string } | undefined)?.text ?? "";
    expect(text).toContain("Models (");
    expect(text).not.toContain("Heatmap (");
    expect(text).toContain("GPT-5.4:");
    expect(text).toContain("1,600");
    expect(text).toContain("600");
    expect(text).toContain("req");
    expect(text).not.toContain("— all");
    expect(text).toContain("DeepSeek V4 Pro:");
    expect(text).toContain(`Top model: ${theme.accent}`);
    expect(text).toContain(`Top model tokens: ${theme.accent}`);
    expect(text).not.toContain("Total tokens:");
    expect(text).not.toContain("Models used:");
  });

  test("shows simplified per-provider token breakdowns when using the providers view", () => {
    const state = createInitialState();
    state.tokenStats = structuredClone(tokenStats);

    const result = runTokens("/tokens providers 2", state);

    expect(result).toEqual({ type: "handled" });
    const text = (state.messages.at(-1) as { text?: string } | undefined)?.text ?? "";
    expect(text).toContain("Providers (");
    expect(text).toContain("OpenAI:");
    expect(text).toContain("1,900");
    expect(text).toContain("700");
    expect(text).toContain("DeepSeek:");
    expect(text).not.toContain("req — all");
    expect(text).not.toContain("Top provider:");
    expect(text).not.toContain("Top provider tokens:");
  });

  test("shows simplified per-source token breakdowns when using the sources view", () => {
    const state = createInitialState();
    state.tokenStats = structuredClone(tokenStats);

    const result = runTokens("/tokens sources 2", state);

    expect(result).toEqual({ type: "handled" });
    const text = (state.messages.at(-1) as { text?: string } | undefined)?.text ?? "";
    expect(text).toContain("Sources (");
    expect(text).toContain("conversation:");
    expect(text).toContain("1,900");
    expect(text).toContain("700");
    expect(text).toContain("4");
    expect(text).toContain("req");
    expect(text).toContain("title generation:");
    expect(text).not.toContain("Top source:");
    expect(text).not.toContain("Top source tokens:");
  });

  test("prices every period by provider and model: measured per request plus estimates for older totals", () => {
    const state = createInitialState();
    state.tokenStats = costStats();

    const result = runTokens("/tokens cost", state);

    expect(result).toEqual({ type: "handled" });
    const lines = plainText(state).split("\n");
    const row = (label: string) => lines.find((line) => line.trimStart().startsWith(label)) ?? "";
    // Today: one Claude turn priced when it ran.
    expect(row("Today").split(/\s{2,}/)).toEqual(["", "Today", "$0.40", "—", "$0.40", "100% / 0% / 0%"]);
    // Yesterday's Claude totals predate capture: 10M reads at $0.20, 1M misses
    // at $4 (fresh input) to $8 (1-hour cache write), 100K output at $20.
    expect(row("Week").split(/\s{2,}/)).toEqual(["", "Week", "$0.40", "$8.00–$12.00", "~$8.40–$12.40", "8.3% / 91.7% / 0%"]);
    // Old GPT-5.5 totals are exact at its standard rates; the unknown model stays out.
    expect(row("Lifetime")).toContain("~$44.40–$48.40");
    expect(row("Lifetime")).toContain("<0.1%");
    expect(row("Anthropic").split(/\s{2,}/)).toEqual(["", "Anthropic", "$0.40", "~$8.40–$12.40", "~$8.40–$12.40"]);
    expect(row("Claude Opus 5.5")).toContain("12.0M/110.0K");
    expect(row("OpenAI").split(/\s{2,}/)).toEqual(["", "OpenAI", "—", "—", "~$36.00"]);
    expect(row("GPT-5.5")).toContain("~$36.00");
    expect(lines.indexOf("Unpriced (left out of every total):")).toBeGreaterThan(lines.findIndex((line) => line.includes("GPT-5.5")));
    expect(row("Unknown-model").split(/\s{2,}/)).toEqual(["", "Unknown-model", "168", "no published API price"]);
    expect(plainText(state)).toContain("~: includes usage recorded without a per-request cost");
  });

  test("never assigns family rates to a model no price list names", () => {
    const state = createInitialState();
    const stats = costStats();
    stats.days = [{
      day: todayKey,
      ...createTokenStatsBucket(),
      byModel: {
        "gpt-5.6-sol": withCapturedCost(totals(1_000_000, 1_000_000, 1, 0, 1_000_000), 8, 30),
        "codex-next": totals(1_000_000, 1_000_000, 1),
      },
    }];
    state.tokenStats = stats;

    runTokens("/tokens cost", state);

    const text = plainText(state);
    expect(text).toMatch(/GPT-5\.6 Sol\s+\$38\.00/);
    expect(text).toMatch(/Codex-next\s+2\.0M\s+not on OpenAI's API price list/);
    expect(text).not.toContain("~:");
  });

  test("reports when an older daemon has not pushed stats yet", () => {
    const state = createInitialState();
    state.pendingTokenStatsView = { days: 2, reqId: "old" };

    handleEvent({ type: "error", reqId: "old", message: "Unknown command: get_token_stats" }, state, tokensDaemon);

    expect((state.messages.at(-1) as { text?: string } | undefined)?.text).toBe("Token stats are still loading. Try again in a moment.");
  });

  test("asks the daemon for fresh stats instead of rendering a cached snapshot", () => {
    const state = createInitialState();
    expect(tryCommand("/tokens models 7", state)).toEqual({ type: "token_stats_requested", view: { subcommand: "models", days: 7 } });
    expect(state.messages).toHaveLength(0);
  });

  test("ignores unrelated snapshots while a request is pending", () => {
    const state = createInitialState();
    state.pendingTokenStatsView = { days: 2, reqId: "mine" };
    handleEvent({ type: "token_stats", stats: structuredClone(tokenStats) }, state, tokensDaemon);
    expect(state.messages).toHaveLength(0);
    expect(state.pendingTokenStatsView?.reqId).toBe("mine");
  });

  test("falls back to the pushed snapshot when an older daemon rejects get_token_stats", () => {
    const state = createInitialState();
    state.tokenStats = structuredClone(tokenStats);
    state.pendingTokenStatsView = { days: 2, reqId: "old" };
    handleEvent({ type: "error", reqId: "old", message: "Unknown command: get_token_stats" }, state, tokensDaemon);
    const text = (state.messages.at(-1) as { text?: string } | undefined)?.text ?? "";
    expect(text).toContain("Heatmap (");
    expect(text).not.toContain("Unknown command");
    expect(state.pendingTokenStatsView).toBeNull();
  });
});

describe("/time", () => {
  test("shows the timestamp of the most recent chat message", () => {
    const state = createInitialState();
    const ts = Date.UTC(2026, 3, 13, 15, 30, 45);
    state.messages.push(
      { role: "user", text: "hello", metadata: { startedAt: ts, endedAt: ts, model: "gpt-5.4", tokens: 0 } },
    );

    const result = tryCommand("/time", state);

    expect(result).toEqual({ type: "handled" });
    expect((state.messages.at(-1) as { text?: string } | undefined)?.text).toBe(new Date(ts).toLocaleString("en-US"));
  });

  test("supports indexing messages from the end starting at zero", () => {
    const state = createInitialState();
    const first = Date.UTC(2026, 3, 13, 15, 0, 0);
    const second = Date.UTC(2026, 3, 13, 15, 5, 0);
    state.messages.push(
      { role: "user", text: "hello", metadata: { startedAt: first, endedAt: first, model: "gpt-5.4", tokens: 0 } },
      { role: "assistant", blocks: [{ type: "text", text: "hi" }], metadata: { startedAt: second, endedAt: second + 1_000, model: "gpt-5.4", tokens: 12 } },
    );

    const result = tryCommand("/time 1", state);

    expect(result).toEqual({ type: "handled" });
    expect((state.messages.at(-1) as { text?: string } | undefined)?.text).toBe(new Date(first).toLocaleString("en-US"));
  });

  test("counts a streaming assistant message as the latest message", () => {
    const state = createInitialState();
    const userTs = Date.UTC(2026, 3, 13, 15, 0, 0);
    const aiTs = Date.UTC(2026, 3, 13, 15, 1, 0);
    state.messages.push({ role: "user", text: "hello", metadata: { startedAt: userTs, endedAt: userTs, model: "gpt-5.4", tokens: 0 } });
    state.pendingAI = { role: "assistant", blocks: [], metadata: { startedAt: aiTs, endedAt: null, model: "gpt-5.4", tokens: 0 } };

    const result = tryCommand("/time", state);

    expect(result).toEqual({ type: "handled" });
    expect((state.streamingTailMessages.at(-1) as { text?: string } | undefined)?.text).toBe(new Date(aiTs).toLocaleString("en-US"));
  });

  test("reports when there are no chat messages", () => {
    const state = createInitialState();

    const result = tryCommand("/time", state);

    expect(result).toEqual({ type: "handled" });
    expect((state.messages.at(-1) as { text?: string } | undefined)?.text).toBe("No chat messages yet.");
  });
});

describe("/login", () => {
  test("selects a provider and returns a provider-scoped login command", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);

    const result = tryCommand("/login openai", state);

    expect(result).toEqual({ type: "login", provider: "openai" });
    expect(state.hasChosenProvider).toBe(true);
    expect(state.provider).toBe("openai");
    expect(state.model).toBe("gpt-5.4");
  });

  test("returns an API-key login command for DeepSeek", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);

    const result = tryCommand("/login deepseek sk-test123", state);

    expect(result).toEqual({ type: "login", provider: "deepseek", apiKey: "sk-test123" });
    expect(state.hasChosenProvider).toBe(true);
    expect(state.provider).toBe("deepseek");
    expect(state.model).toBe("deepseek-v4-pro");
  });

  test("returns OpenAI account-management login commands", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);

    expect(tryCommand("/login openai add", state)).toEqual({ type: "login", provider: "openai", action: "add" });
    expect(tryCommand("/login openai remove user@example.com", state)).toEqual({
      type: "login",
      provider: "openai",
      action: "remove",
      target: "user@example.com",
    });
    expect(tryCommand("/login openai add code", state)).toEqual({
      type: "login",
      provider: "openai",
      action: "add",
      method: "code",
    });
  });

  test("returns explicit browser and headless code login methods with no aliases", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);

    expect(tryCommand("/login openai browser", state)).toEqual({ type: "login", provider: "openai", method: "browser" });
    expect(tryCommand("/login openai code", state)).toEqual({ type: "login", provider: "openai", method: "code" });
    expect(tryCommand("/login openai device", state)).toEqual({ type: "handled" });
  });

  test("returns OpenAI API-key login, and explains it when the key is missing", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);

    expect(tryCommand("/login openai key sk-proj-abc", state)).toEqual({ type: "login", provider: "openai", apiKey: "sk-proj-abc" });
    expect(tryCommand("/login openai key", state)).toEqual({ type: "handled" });
    expect((state.messages.at(-1) as { text?: string } | undefined)?.text).toContain("/login openai key <api-key>");
  });

  test("autocompletes OpenAI login lifecycle subcommands", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);

    const args = getCommandArgs(state);
    expect(args["/login openai"].map((item) => item.name)).toEqual(["browser", "code", "key", "add", "remove"]);
    expect(args["/login openai add"].map((item) => item.name)).toEqual(["browser", "code"]);
  });

  test("returns OpenAI account commands", () => {
    const state = createInitialState();

    expect(tryCommand("/account", state)).toEqual({ type: "account", provider: "openai" });
    expect(tryCommand("/account user@example.com", state)).toEqual({
      type: "account",
      provider: "openai",
      target: "user@example.com",
    });
  });

  test("returns Claude account commands", () => {
    const state = createInitialState();

    expect(tryCommand("/account claude", state)).toEqual({ type: "account", provider: "anthropic" });
    expect(tryCommand("/account anthropic", state)).toEqual({ type: "account", provider: "anthropic" });
    expect(tryCommand("/account claude add max2", state)).toEqual({ type: "account", provider: "anthropic", action: "add", target: "max2" });
    expect(tryCommand("/account claude add max2 ~/claude-two", state)).toEqual({
      type: "account", provider: "anthropic", action: "add", target: "max2", configDir: "~/claude-two",
    });
    expect(tryCommand("/account claude remove max2", state)).toEqual({ type: "account", provider: "anthropic", action: "remove", target: "max2" });
    expect(tryCommand("/account claude switch max2", state)).toEqual({ type: "handled" });
    expect((state.messages.at(-1) as { text?: string } | undefined)?.text).toContain("/account claude [add");
    expect(getCommandArgs(state)["/account claude"].map((item) => item.name)).toEqual(["add", "remove", "route", "ends", "pause", "resume"]);
    expect(tryCommand("/account claude route prefer max2", state)).toEqual({ type: "account", provider: "anthropic", action: "route", mode: "prefer", target: "max2" });
    expect(tryCommand("/account claude route pace", state)).toEqual({ type: "account", provider: "anthropic", action: "route", mode: "pace" });
    expect(tryCommand("/account claude route order", state)).toEqual({ type: "account", provider: "anthropic", action: "route", mode: "order" });
    expect(tryCommand("/account claude route prefer", state)).toEqual({ type: "handled" });
    expect(tryCommand("/account claude ends max2 2026-12-15", state)).toEqual({ type: "account", provider: "anthropic", action: "ends", target: "max2", endsAt: "2026-12-15" });
    expect(tryCommand("/account claude ends max2 clear", state)).toEqual({ type: "account", provider: "anthropic", action: "ends", target: "max2", endsAt: null });
    expect(tryCommand("/account claude pause max2", state)).toEqual({ type: "account", provider: "anthropic", action: "pause", target: "max2" });
    expect(tryCommand("/account claude resume max2", state)).toEqual({ type: "account", provider: "anthropic", action: "resume", target: "max2" });
  });

  test("autocompletes OpenAI account switching and censors emails when hide mode is enabled", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    state.hideSensitiveInfo = true;
    state.authInfoByProvider.openai = {
      ...state.authInfoByProvider.openai,
      accounts: [
        { email: "one@example.com", displayName: null, subscriptionType: "plus", accountId: "acct_one", current: false },
        { email: "two@example.com", displayName: null, subscriptionType: "pro", accountId: "acct_two", current: true },
      ],
      currentAccount: { email: "two@example.com", displayName: null, subscriptionType: "pro", accountId: "acct_two", current: true },
    };

    const args = getCommandArgs(state);
    expect(args["/account"].map((item) => item.name)).toEqual(["claude", "o**@example.com", "t**@example.com"]);
    expect(args["/account"].map((item) => item.desc).join("\n")).toContain("current");
  });

  test("instructs DeepSeek users to supply an API key", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);

    const result = tryCommand("/login deepseek", state);

    expect(result).toEqual({ type: "handled" });
    const text = (state.messages.at(-1) as { text?: string } | undefined)?.text ?? "";
    expect(text).toContain("/login deepseek <api-key>");
    expect(text).toContain("platform.deepseek.com/api_keys");
  });

  test("shows simplified login status when called without a provider", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    state.authByProvider.openai = true;
    state.authInfoByProvider.openai = {
      configured: true,
      authenticated: true,
      status: "logged_in",
      email: "user@example.com",
      displayName: "Example User",
      organizationName: null,
      organizationType: null,
      organizationRole: null,
      workspaceRole: null,
      subscriptionType: "pro",
      rateLimitTier: null,
      scopes: ["openid", "profile"],
      expiresAt: Date.now() + 3_600_000,
      updatedAt: new Date().toISOString(),
      source: "oauth",
    };
    state.authInfoByProvider.deepseek = {
      configured: false,
      authenticated: false,
      status: "not_logged_in",
      email: null,
      displayName: null,
      organizationName: null,
      organizationType: null,
      organizationRole: null,
      workspaceRole: null,
      subscriptionType: null,
      rateLimitTier: null,
      scopes: [],
      expiresAt: null,
      updatedAt: null,
      source: null,
    };

    const result = tryCommand("/login", state);

    expect(result).toEqual({ type: "handled" });
    const text = (state.messages.at(-1) as { text?: string } | undefined)?.text ?? "";
    expect(text).toContain("Login status:");
    expect(text).toContain("✓ OpenAI — user@example.com");
    expect(text).toContain("✗ DeepSeek");
    expect(text).toContain("Use /login <provider> to authenticate.");
  });

  test("censors emails in login status when hide mode is enabled", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    state.hideSensitiveInfo = true;
    state.authInfoByProvider.openai = {
      ...state.authInfoByProvider.openai,
      configured: true,
      authenticated: true,
      status: "logged_in",
      email: "user@example.com",
      displayName: "Example User",
    };

    const result = tryCommand("/login", state);

    expect(result).toEqual({ type: "handled" });
    const text = (state.messages.at(-1) as { text?: string } | undefined)?.text ?? "";
    expect(text).toContain("✓ OpenAI — u***@example.com");
    expect(text).not.toContain("user@example.com");
  });
});

describe("/hide", () => {
  test("toggles email hiding", () => {
    const state = createInitialState();

    expect(tryCommand("/hide", state)).toEqual({ type: "handled" });
    expect(state.hideSensitiveInfo).toBe(true);
    expect((state.messages.at(-1) as { text?: string } | undefined)?.text).toBe("Email hiding enabled.");

    expect(tryCommand("/hide", state)).toEqual({ type: "handled" });
    expect(state.hideSensitiveInfo).toBe(false);
    expect((state.messages.at(-1) as { text?: string } | undefined)?.text).toBe("Email hiding disabled.");
  });

  test("supports explicit on/off", () => {
    const state = createInitialState();

    expect(tryCommand("/hide on", state)).toEqual({ type: "handled" });
    expect(state.hideSensitiveInfo).toBe(true);
    expect(readExocortexConfig().tui?.hideSensitiveInfo).toBe(true);

    expect(tryCommand("/hide off", state)).toEqual({ type: "handled" });
    expect(state.hideSensitiveInfo).toBe(false);
    expect(readExocortexConfig().tui?.hideSensitiveInfo).toBe(false);
  });

  test("loads the hide preference from config.json", () => {
    writeExocortexConfig({ ...defaultExocortexConfig(), tui: { hideSensitiveInfo: true } });

    const state = createInitialState();

    expect(state.hideSensitiveInfo).toBe(true);
  });
});

describe("/logout", () => {
  test("returns a provider-scoped logout command when given a provider", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    state.provider = "openai";
    state.hasChosenProvider = true;

    const result = tryCommand("/logout deepseek", state);

    expect(result).toEqual({ type: "logout", provider: "deepseek" });
    expect(state.provider).toBe("openai");
  });

  test("requires an explicit provider even when one is currently selected", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    state.provider = "deepseek";
    state.hasChosenProvider = true;

    const result = tryCommand("/logout", state);

    expect(result).toEqual({ type: "handled" });
    const text = (state.messages.at(-1) as { text?: string } | undefined)?.text ?? "";
    expect(text).toContain("/logout openai");
    expect(text).toContain("/logout deepseek");
  });

  test("requires an explicit provider when none has been chosen yet", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);

    const result = tryCommand("/logout", state);

    expect(result).toEqual({ type: "handled" });
    const text = (state.messages.at(-1) as { text?: string } | undefined)?.text ?? "";
    expect(text).toContain("/logout openai");
    expect(text).toContain("/logout deepseek");
  });
});

describe("/instructions", () => {
  test("on a new chat with text, requests conversation creation for instructions", () => {
    const state = createInitialState();

    const result = tryCommand("/instructions be concise", state);

    expect(result).toEqual({ type: "create_conversation_for_instructions", text: "be concise" });
    expect(state.pendingSystemInstructions).toBeNull();
    expect(state.pendingGenerateTitleOnCreate).toBe(false);
    expect(state.messages).toHaveLength(0);
  });

  test("with no text, opens the instructions picker in a draft or a conversation", () => {
    const draft = createInitialState();
    draft.inputBuffer = "/instructions";
    expect(tryCommand("/instructions", draft)).toEqual({ type: "open_instructions" });
    expect(draft.inputBuffer).toBe("");
    expect(draft.messages).toHaveLength(0);

    const open = createInitialState();
    open.convId = "conv-1";
    expect(tryCommand("/instructions   ", open)).toEqual({ type: "open_instructions" });
  });

  test("with text in a conversation, sets them and says how to see them", () => {
    const state = createInitialState();
    state.convId = "conv-1";

    const result = tryCommand("/instructions be concise", state);

    expect(result).toEqual({ type: "set_system_instructions", text: "be concise" });
    expect(state.messages.at(-1)).toMatchObject({ role: "system", text: "Conversation instructions set. /instructions shows them." });
  });

  test("on a new chat with clear, does not create a conversation", () => {
    const state = createInitialState();

    const result = tryCommand("/instructions clear", state);

    expect(result).toEqual({ type: "handled" });
    expect(state.pendingSystemInstructions).toBeNull();
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]).toMatchObject({
      role: "system",
      text: "This conversation has no instructions to clear yet.",
    });
  });

  test("clear in a conversation clears them", () => {
    const state = createInitialState();
    state.convId = "conv-1";

    expect(tryCommand("/instructions clear", state)).toEqual({ type: "set_system_instructions", text: "" });
    expect(state.messages.at(-1)).toMatchObject({ role: "system", text: "Conversation instructions cleared." });
  });

  test("a sole scope or tools word opens that view, in full or short form, in a draft or a conversation", () => {
    for (const convId of [null, "conv-1"]) {
      const cases: Array<[string, string]> = [
        ["conversation", "conversation"], ["convo", "conversation"], ["c", "conversation"],
        ["folder", "folder"], ["f", "folder"], ["global", "global"], ["G", "global"], ["tools", "tools"], ["t", "tools"],
      ];
      for (const [arg, view] of cases) {
        const state = createInitialState();
        state.convId = convId;
        expect(tryCommand(`/instructions ${arg}`, state)).toEqual({ type: "open_instructions", view: view as never });
        expect(state.messages).toHaveLength(0);
        expect(state.pendingSystemInstructions).toBeNull();
      }
    }
  });

  test("an argument only counts as the sole word: anything longer is instructions text", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    expect(tryCommand("/instructions global rules apply", state)).toEqual({ type: "set_system_instructions", text: "global rules apply" });
    expect(tryCommand("/instructions use the tools wisely", state)).toEqual({ type: "set_system_instructions", text: "use the tools wisely" });
    expect(tryCommand("/instructions folder", state)).toEqual({ type: "open_instructions", view: "folder" });
    expect(tryCommand("/instructions concise", state)).toEqual({ type: "set_system_instructions", text: "concise" });
  });

  test("submission never rewrites multi-word instructions into an argument", () => {
    const state = createInitialState();
    for (const text of ["/instructions be concise", "/instructions global rules apply", "/instructions use the tools wisely", "/instructions folder stuff"]) {
      expect(resolveSlashShorthands(state, text)).toBe(text);
    }
    expect(resolveSlashShorthands(state, "/instructions g")).toBe("/instructions global");
    expect(resolveSlashShorthands(state, "/instructions convo")).toBe("/instructions conversation");
  });

  test("autocomplete lists the views and clear with one-line descriptions", () => {
    const state = createInitialState();
    const args = getCommandArgs(state, "/instructions")["/instructions"];
    expect(args.map(item => item.name)).toEqual(["conversation", "folder", "global", "tools", "clear"]);
    for (const item of args) {
      expect(item.desc.length).toBeGreaterThan(0);
      expect(item.desc).not.toContain("\n");
    }
    expect(commandCompletions(state, "/instructions ").map(item => item.name)).toEqual(["conversation", "folder", "global", "tools", "clear"]);
    expect(commandCompletions(state, "/instructions to")[0].name).toBe("tools");
    expect(commandCompletions(state, "/instructions g")[0].name).toBe("global");
  });
});

describe("/theme", () => {
  test("uses accent, subaccent, and app background swatches for each autocomplete description", () => {
    const args = getCommandArgs(createInitialState(), "/theme")["/theme"];

    expect(args.map((item) => item.name)).toEqual(Object.keys(themes));
    for (const item of args) {
      expect(item.desc).toBe("███");
      expect(item.colorSwatches).toEqual(themes[item.name].previewColors);
      expect(item.colorSwatches).toHaveLength(3);
    }
  });
});

describe("/tools", () => {
  test("retired tool selection is neither advertised nor parsed", () => {
    const state = createInitialState();
    state.convId = "conversation-1";
    expect(tryCommand("/tools", state)).toBeNull();
    expect(tryCommand("/tools enable write", state)).toBeNull();
    expect(getCommandArgs(state, "/tools")).toEqual({});
  });
});
