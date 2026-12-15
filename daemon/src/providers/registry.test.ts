import { describe, expect, test } from "bun:test";
import { DEFAULT_MODEL_BY_PROVIDER, DEFAULT_PROVIDER_ID } from "@exocortex/shared/messages";
import { effortMenuModels, canonicalizeModel, getDefaultModel, getDefaultProvider, getModelInfo, getProvider, hasProvider, isKnownModel, normalizeEffort, supportsImageInputs } from "./registry";

describe("provider registry defaults", () => {
  test("labels Max on Claude and OpenAI, with Persistent directly above Max", () => {
    const max = { effort: "max" as const, description: "not recommended" };
    expect(getModelInfo("anthropic", "claude-opus-5-5")?.supportedEfforts).toContainEqual(max);
    const astra = getModelInfo("openai", "gpt-6.3-astra")!;
    expect(astra.supportedEfforts).toContainEqual(max);
    const model = { ...astra, supportedEfforts: [
      { effort: "max" as const, description: "Maximum" },
      { effort: "ultra" as const, description: "Ultra" },
      { effort: "persistent" as const, description: "Long tasks" },
    ] };
    expect(effortMenuModels("openai", [model])[0].supportedEfforts).toEqual([
      model.supportedEfforts[2], max, model.supportedEfforts[1],
    ]);
    expect(effortMenuModels("deepseek", [model])[0].supportedEfforts[0].description).toBe("Maximum");
  });

  test("prefers the shared default provider", () => {
    expect(getDefaultProvider().id).toBe(DEFAULT_PROVIDER_ID);
  });

  test("uses the shared default models", () => {
    expect(getDefaultModel("openai")).toBe(DEFAULT_MODEL_BY_PROVIDER.openai);
    expect(getDefaultModel("deepseek")).toBe(DEFAULT_MODEL_BY_PROVIDER.deepseek);
    expect(getDefaultModel("opencode")).toBe(DEFAULT_MODEL_BY_PROVIDER.opencode);
  });

  test("tracks per-model image input support", () => {
    expect(supportsImageInputs("openai", "gpt-6-astra")).toBe(true);
    expect(supportsImageInputs("openai", "gpt-5.5")).toBe(true);
    expect(supportsImageInputs("openai", "gpt-5.3-codex-spark")).toBe(false);
    expect(supportsImageInputs("deepseek", "deepseek-v4-pro")).toBe(false);
    expect(supportsImageInputs("opencode", "ox-alpha")).toBe(true);
  });

  test("keeps OpenCode's upstream preview id behind the provider boundary", () => {
    expect(canonicalizeModel("opencode", "ox")).toBe("ox-alpha");
    expect(canonicalizeModel("opencode", "ox-alpha")).toBe("ox-alpha");
    expect(isKnownModel("opencode", "x-preview-f-free")).toBe(false);
  });
});

describe("provider registry lookups", () => {
  test("hands out copies, so callers cannot corrupt the shared catalog", () => {
    const provider = getProvider("openai")!;
    const model = getModelInfo("openai", DEFAULT_MODEL_BY_PROVIDER.openai)!;
    provider.models.length = 0;
    provider.defaultModel = "mutated";
    model.supportedEfforts = [];
    model.defaultEffort = "mutated" as never;

    expect(getProvider("openai")!.models.length).toBeGreaterThan(0);
    expect(getDefaultModel("openai")).toBe(DEFAULT_MODEL_BY_PROVIDER.openai);
    expect(getModelInfo("openai", DEFAULT_MODEL_BY_PROVIDER.openai)!.defaultEffort).not.toBe("mutated");
    expect(normalizeEffort("openai", DEFAULT_MODEL_BY_PROVIDER.openai, undefined)).not.toBe("mutated");
  });

  test("answers existence checks without a catalog copy", () => {
    expect(hasProvider("openai")).toBe(true);
    expect(hasProvider("not-a-provider" as never)).toBe(false);
  });
});
