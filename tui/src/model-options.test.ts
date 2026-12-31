import { expect, test } from "bun:test";
import { cycleAutocomplete, updateAutocomplete } from "./autocomplete";
import { tryCommand } from "./commands";
import { applyInlineCommands, previewInlineCommands } from "./inlineeffort";
import type { EffortLevel, ModelInfo } from "./messages";
import { getPromptHighlightRanges } from "./prompthighlight";
import { commandCompletions, inlineSlashCompletions, resolveSubmittedPrompt } from "./slashsearch";
import { createInitialState, newConversationSelection } from "./state";

function model(id: string, ...efforts: EffortLevel[]): ModelInfo {
  return {
    id, label: id, maxContext: 272_000, defaultEffort: efforts[0] ?? "none",
    supportedEfforts: efforts.map(effort => ({ effort, description: effort })),
  };
}

function fixture() {
  const state = createInitialState();
  state.providerRegistry = [
    {
      id: "openai", label: "OpenAI", defaultModel: "gpt-6.3-astra",
      allowsCustomModels: true, supportsFastMode: true,
      models: [
        model("gpt-6.3-astra", "medium", "high", "xhigh", "persistent", "ultra"),
        { ...model("gpt-6.2-astra", "low", "xhigh"), supportsUltrafastMode: true },
        { ...model("gpt-6.2-sol", "low", "max", "ultra"), supportsUltrafastMode: true },
        { ...model("no-speed", "none"), supportsFastMode: false },
      ],
    },
    {
      id: "anthropic", label: "Claude", defaultModel: "claude-opus-5-6",
      allowsCustomModels: false, supportsFastMode: false,
      models: [model("claude-opus-5-6", "medium", "high", "max")],
    },
    {
      id: "gemini", label: "Gemini", defaultModel: "gemini-4-neon",
      allowsCustomModels: false, supportsFastMode: false,
      models: [model("gemini-4-neon", "low", "high", "xhigh")],
    },
    {
      id: "deepseek", label: "DeepSeek", defaultModel: "deepseek-v4-pro",
      allowsCustomModels: false, supportsFastMode: false,
      models: [model("deepseek-v4-pro", "high", "none", "max")],
    },
    {
      id: "openrouter", label: "OpenRouter", defaultModel: "org/model-id",
      allowsCustomModels: false, supportsFastMode: false,
      models: [model("org/model-id")],
    },
  ];
  state.provider = "gemini";
  state.model = "gemini-4-neon";
  state.effort = "low";
  state.fastMode = false;
  return state;
}

const astra = { provider: "openai", model: "gpt-6.3-astra", effort: "xhigh" } as const;

test("one /model command selects a draft or updates an existing conversation without sending prose", () => {
  const state = fixture();
  const submit = (input: string) => tryCommand(resolveSubmittedPrompt(state, input), state);
  expect(submit("/model astra xhigh")).toEqual({ type: "handled" });
  expect(newConversationSelection(state)).toEqual({ ...astra, fastMode: false });
  state.convId = "existing";
  for (const text of ["/model astra xhigh fast", "/model openai gpt-6.3-astra xhigh fast", "/model openai/astra fast xhigh", "/mod astra xhigh fast"]) {
    expect(submit(text)).toEqual({ type: "model_changed", ...astra, fastMode: true });
    expect(state).toMatchObject({ ...astra, fastMode: true });
  }
  expect(submit("/model astra persistent")).toMatchObject({ type: "model_changed", effort: "persistent" });
  expect(state.fastMode).toBe(true);
  expect(submit("/model astra off")).toMatchObject({ type: "model_changed", fastMode: false });
  expect(state).toMatchObject({ effort: "persistent", fastMode: false });
  expect(submit("/model sol ultra ultrafast")).toMatchObject({ type: "model_changed", effort: "ultra", fastMode: "ultrafast" });
});

test("effort and speed follow the target model across providers and custom ids", () => {
  const state = fixture();
  state.convId = "existing";
  for (const [text, provider, model, effort] of [
    ["/model opus max", "anthropic", "claude-opus-5-6", "max"],
    ["/model gemini neon xhigh", "gemini", "gemini-4-neon", "xhigh"],
    ["/model deepseek/deepseek-v4-pro none", "deepseek", "deepseek-v4-pro", "none"],
    ["/model openai custom.model minimal", "openai", "custom.model", "minimal"],
  ] as const) {
    expect(tryCommand(resolveSubmittedPrompt(state, text), state)).toEqual({ type: "model_changed", provider, model, effort });
    expect(state).toMatchObject({ provider, model, effort });
  }
});

test("unsupported or duplicate options reject the whole selection, even with an earlier inline command", () => {
  for (const args of ["astra ultrafast", "opus xhigh", "opus fast", "no-speed fast", "neon max", "org/model-id high", "astra high low", "astra off fast"]) {
    const state = fixture();
    state.convId = "existing";
    expect(tryCommand(resolveSubmittedPrompt(state, "/model " + args), state)).toEqual({ type: "handled" });
    const text = resolveSubmittedPrompt(state, "please /effort high /model " + args + " answer");
    expect(applyInlineCommands(text, state).error).toBeTruthy();
    expect(state).toMatchObject({ provider: "gemini", model: "gemini-4-neon", effort: "low", fastMode: false });
  }
});

test("model options work inline in order, stop before prose or a new line, and compose with queue", () => {
  for (const input of [
    "/model astra xhigh fast explain this", "explain /model astra xhigh fast this",
    "explain this /model astra xhigh fast", "/model astra fast /effort xhigh explain this",
  ]) {
    const state = fixture();
    const prompt = resolveSubmittedPrompt(state, input);
    expect(tryCommand(prompt, state)).toBeNull();
    const preview = previewInlineCommands(prompt, state);
    expect(preview).toMatchObject({ text: "explain this", modelSelection: { ...astra, fastMode: true } });
    expect(state.provider).toBe("gemini");
    expect(applyInlineCommands(prompt, state)).toEqual(preview);
    expect(state).toMatchObject({ ...astra, fastMode: true });
  }
  const state = fixture();
  expect(previewInlineCommands(resolveSubmittedPrompt(state, "/model astra\nhigh priority /queue"), state))
    .toMatchObject({ text: "\nhigh priority", queue: { type: "global" }, modelSelection: { effort: "medium" } });
  expect(previewInlineCommands("/model astra xhigh fast /fast off /effort high answer", state))
    .toMatchObject({ text: "answer", modelSelection: { ...astra, effort: "high", fastMode: false } });
});

test("standalone options can wait mid-turn while inline model switches remain blocked", () => {
  const state = fixture();
  state.convId = "streaming";
  state.pendingAI = { role: "assistant", blocks: [], metadata: null };
  expect(tryCommand(resolveSubmittedPrompt(state, "/model astra xhigh fast"), state))
    .toEqual({ type: "model_changed", ...astra, fastMode: true });
  expect(previewInlineCommands("/model astra xhigh fast explain", state).error).toContain("streaming");
  expect(state).toMatchObject({ provider: "gemini", effort: "low", fastMode: false });
});

test("completion and highlighting follow the target model and omit already specified options", () => {
  const state = fixture();
  for (const complete of [commandCompletions, inlineSlashCompletions]) {
    expect(complete(state, "/model astra ").map(item => item.name)).toEqual(["medium", "high", "xhigh", "persistent", "ultra", "fast", "off"]);
    expect(complete(state, "/model astra xhigh ").map(item => item.name)).toEqual(["fast", "off"]);
    expect(complete(state, "/model openai gpt-6.2-sol fast ").map(item => item.name)).toEqual(["low", "max", "ultra"]);
    expect(complete(state, "/model opus ").map(item => item.name)).toEqual(["medium", "high", "max"]);
  }
  state.inputBuffer = "use /model astra xhigh fa";
  state.cursorPos = state.inputBuffer.length;
  updateAutocomplete(state);
  cycleAutocomplete(state, 1);
  expect(state.inputBuffer).toBe("use /model astra xhigh fast");
  expect(getPromptHighlightRanges(state, state.inputBuffer + " please")).toEqual([{ start: 4, end: state.inputBuffer.length }]);
});
