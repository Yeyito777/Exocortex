import { describe, expect, test } from "bun:test";
import { setCodexHarnessForTest } from "./codex/binary";
import { selectOpenAIModelsForTest } from "./models";

describe("OpenAI model selection", () => {
  test("lists GPT-6.3 Astra as the ChatGPT catalog (client 0.177.3) advertises it", () => {
    setCodexHarnessForTest(true);
    // Shape of the Pro 200 account's /backend-api/codex/models entry on 2026-12-12.
    const models = selectOpenAIModelsForTest([
      {
        slug: "gpt-6.3-astra", display_name: "GPT-6.3-Astra", context_window: 272_000,
        visibility: "list", supported_in_api: true, priority: 1, default_reasoning_level: "medium",
        supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]
          .map(effort => ({ effort, description: effort })) as never,
        service_tiers: [{ id: "priority", name: "fast" }],
        available_access_programs: { cyber: ["standard"] },
      },
      { slug: "gpt-6.2-astra", context_window: 272_000, visibility: "list", priority: 3, default_reasoning_level: "low" },
    ]);
    expect(models[0]).toMatchObject({
      id: "gpt-6.3-astra", label: "GPT-6.3-Astra", maxContext: 272_000, defaultEffort: "medium",
      supportsFastMode: true, supportsUltrafastMode: false, supportsDaybreak: false, supportsStandardCyber: true,
    });
    setCodexHarnessForTest(null);
    expect(models[0]?.supportedEfforts.map(item => item.effort)).toEqual(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
    expect(models[1]?.supportedEfforts.some(item => item.effort === "persistent")).toBe(false);
    expect(models[1]).toMatchObject({ id: "gpt-6.2-astra", defaultEffort: "low" });
  });

  test("native requests cannot select Codex persistent mode", () => {
    setCodexHarnessForTest(false);
    try {
      const [model] = selectOpenAIModelsForTest([{ slug: "gpt-6.3-astra",
        supported_reasoning_levels: [{ effort: "high" }, { effort: "persistent" }] }]);
      expect(model?.supportedEfforts.map(item => item.effort)).toEqual(["high"]);
    } finally {
      setCodexHarnessForTest(null);
    }
  });

  test("offers GPT-6.1 Sol with Codex limits, efforts, and account-gated Ultrafast", () => {
    const fallback = selectOpenAIModelsForTest([]).find(model => model.id === "gpt-6.1-sol")!;
    expect(fallback).toMatchObject({ label: "GPT-6.1-Sol", maxContext: 272_000, defaultEffort: "low" });
    expect(fallback.supportedEfforts.map(item => item.effort)).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
    expect(fallback.supportsUltrafastMode).not.toBe(true);
    for (const [tiers, fast, ultrafast] of [
      [[], false, false],
      [[{ id: "priority" }], true, false],
      [[{ id: "priority" }, { id: "ultrafast" }], true, true],
    ] as const) {
      const model = selectOpenAIModelsForTest([{
        slug: "gpt-6.1-sol", context_window: 300_000, default_reasoning_level: "high",
        service_tiers: [...tiers],
      }]).find(model => model.id === "gpt-6.1-sol")!;
      expect(model).toMatchObject({
        maxContext: 300_000, defaultEffort: "high", supportsFastMode: fast, supportsUltrafastMode: ultrafast,
      });
    }
    expect(selectOpenAIModelsForTest([{ slug: "gpt-6.1-sol", visibility: "hide" }])
      .some(model => model.id === "gpt-6.1-sol")).toBe(false);
    expect(selectOpenAIModelsForTest([{ slug: "gpt-6.1" }]).some(model => model.id === "gpt-6.1")).toBe(false);
  });
  test("keeps future size generations for dynamic delegation alias selection", () => {
    const models = selectOpenAIModelsForTest([
      { slug: "gpt-7-astra" }, { slug: "gpt-6.10-sol" }, { slug: "gpt-6-terra" },
      { slug: "gpt-7-luna", supported_in_api: false },
    ]);
    expect(models.map(model => model.id)).toEqual(expect.arrayContaining(["gpt-7-astra", "gpt-6.10-sol", "gpt-6-terra"]));
    expect(models.map(model => model.id)).not.toContain("gpt-7-luna");
  });
  test("offers GPT-6 Sol/Luna before their older tiers even before discovery", () => {
    const models = selectOpenAIModelsForTest([]);
    for (const tier of ["sol", "luna"]) {
      const id = `gpt-6-${tier}`;
      const model = models.find(model => model.id === id)!;
      expect(model).toMatchObject({
        defaultEffort: "medium", maxContext: 272_000, supportsImages: true, supportsFastMode: true,
      });
      expect(model.supportedEfforts.map(item => item.effort)).toEqual([
        "none", "low", "medium", "high", "xhigh", "max", ...(tier === "sol" ? ["ultra" as const] : []),
      ]);
      expect(models.indexOf(model)).toBeLessThan(models.findIndex(model => model.id === `gpt-5.6-${tier}`));
    }
  });

  test("honors discovered GPT-6 tier limits and explicit unavailability", () => {
    const models = selectOpenAIModelsForTest([
      { slug: "gpt-6-sol", context_window: 372_000, default_reasoning_level: "high" },
      { slug: "gpt-6-luna", supported_in_api: false },
    ]);
    expect(models.find(model => model.id === "gpt-6-sol")).toMatchObject({ maxContext: 372_000, defaultEffort: "medium" });
    expect(models.some(model => model.id === "gpt-6-luna")).toBe(false);
    expect(selectOpenAIModelsForTest([{ slug: "gpt-6-sol", visibility: "hide" }])
      .some(model => model.id === "gpt-6-sol")).toBe(false);
  });

  test("adds the GPT-6 Astra and GPT-5.6 fallbacks while keeping the currently listed older family", () => {
    const models = selectOpenAIModelsForTest([
      {
        slug: "gpt-5.4",
        display_name: "gpt-5.4",
        supported_in_api: true,
        visibility: "list",
        priority: 1,
        context_window: 272_000,
        default_reasoning_level: "medium",
        supported_reasoning_levels: [
          { effort: "low", description: "Fast" },
          { effort: "medium", description: "Balanced" },
          { effort: "high", description: "Deep" },
        ],
      },
      {
        slug: "gpt-5.4-mini",
        display_name: "GPT-5.4-Mini",
        supported_in_api: true,
        visibility: "list",
        priority: 3,
        context_window: 272_000,
        default_reasoning_level: "medium",
        supported_reasoning_levels: [
          { effort: "low", description: "Fast" },
          { effort: "medium", description: "Balanced" },
          { effort: "high", description: "Deep" },
        ],
      },
      {
        slug: "gpt-5.3-codex",
        display_name: "gpt-5.3-codex",
        supported_in_api: true,
        visibility: "list",
        priority: 5,
        context_window: 272_000,
        default_reasoning_level: "medium",
        supported_reasoning_levels: [{ effort: "medium", description: "Balanced" }],
      },
    ]);

    expect(models.map((model) => model.id)).toEqual([
      "gpt-6.3-astra",
      "gpt-6.2-astra",
      "gpt-6.2-sol",
      "gpt-6.1-terra",
      "gpt-6-astra",
      "gpt-6.1-sol",
      "gpt-6-sol",
      "gpt-6-luna",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-5.6-luna",
      "gpt-5.5",
      "gpt-5.4",
      "gpt-5.4-mini",
      "gpt-5.3-codex-spark",
    ]);
    expect(models[0]).toMatchObject({
      id: "gpt-6.3-astra",
      label: "GPT-6.3-Astra",
      maxContext: 272_000,
      defaultEffort: "medium",
      supportsImages: true,
      supportsFastMode: true,
    });
    expect(models[0]?.supportedEfforts.map((item) => item.effort)).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
    expect(models[1]).toMatchObject({ id: "gpt-6.2-astra", maxContext: 272_000, defaultEffort: "low" });
    expect(models[1]?.supportedEfforts.map((item) => item.effort)).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
    expect(models[2]).toMatchObject({ id: "gpt-6.2-sol", maxContext: 500_000, defaultEffort: "low" });
    expect(models[3]).toMatchObject({ id: "gpt-6.1-terra", maxContext: 500_000, defaultEffort: "low" });
    expect(models[4]).toMatchObject({
      id: "gpt-6-astra",
      label: "GPT-6-Astra",
      maxContext: 272_000,
      defaultEffort: "low",
      supportsImages: true,
      supportsFastMode: true,
    });
    expect(models[4]?.supportedEfforts.map((item) => item.effort)).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
    expect(models[8]).toMatchObject({
      id: "gpt-5.6-sol",
      maxContext: 372_000,
      defaultEffort: "medium",
      supportsImages: true,
    });
    expect(models[8]?.supportedEfforts.map((item) => item.effort)).toEqual(["none", "low", "medium", "high", "xhigh", "max", "ultra"]);
    expect(models[9]?.supportedEfforts.map((item) => item.effort)).toEqual(["none", "low", "medium", "high", "xhigh", "max", "ultra"]);
    expect(models[10]?.supportedEfforts.map((item) => item.effort)).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
    expect(models.every(model => !model.id.startsWith("gpt-daybreak-"))).toBe(true);
    expect(models[14]?.maxContext).toBe(128_000);
    expect(models[14]?.supportsImages).toBe(false);
  });

  test("does not re-add gpt-5.3-codex-spark when the Codex endpoint explicitly hides it", () => {
    const models = selectOpenAIModelsForTest([
      {
        slug: "gpt-5.3-codex-spark",
        display_name: "GPT-5.3-Codex-Spark",
        supported_in_api: true,
        visibility: "hide",
        priority: 4,
      },
    ]);

    expect(models.map((model) => model.id)).toEqual([
      "gpt-6.3-astra",
      "gpt-6.2-astra",
      "gpt-6.2-sol",
      "gpt-6.1-terra",
      "gpt-6-astra",
      "gpt-6.1-sol",
      "gpt-6-sol",
      "gpt-6-luna",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-5.6-luna",
      "gpt-5.5",
      "gpt-5.4",
      "gpt-5.4-mini",
    ]);
  });

  test("keeps the Codex GPT-6 Astra metadata and prefers it over older families", () => {
    const models = selectOpenAIModelsForTest([
      {
        slug: "gpt-6-astra",
        display_name: "GPT-6-Astra",
        supported_in_api: true,
        visibility: "list",
        priority: 1,
        context_window: 272_000,
        default_reasoning_level: "low",
        supported_reasoning_levels: [
          { effort: "low", description: "Fast responses with lighter reasoning" },
          { effort: "medium", description: "Balanced" },
          { effort: "high", description: "Deep" },
          { effort: "xhigh", description: "Extra deep" },
          { effort: "max", description: "Hardest problems" },
          { effort: "ultra", description: "Automatic delegation" },
        ],
      },
      {
        slug: "gpt-5.6-sol",
        display_name: "GPT-5.6-Sol",
        supported_in_api: true,
        visibility: "list",
        priority: 6,
      },
    ]);

    expect(models.find((model) => model.id === "gpt-6-astra")).toEqual({
      id: "gpt-6-astra",
      label: "GPT-6-Astra",
      maxContext: 272_000,
      supportedEfforts: [
        { effort: "low", description: "Fast responses with lighter reasoning" },
        { effort: "medium", description: "Balanced" },
        { effort: "high", description: "Deep" },
        { effort: "xhigh", description: "Extra deep" },
        { effort: "max", description: "Hardest problems" },
        { effort: "ultra", description: "Automatic delegation" },
      ],
      defaultEffort: "low",
      supportsImages: true,
      supportsFastMode: true,
      supportsUltrafastMode: false,
      supportsDaybreak: false,
      supportsStandardCyber: false,
    });
    expect(models.some((model) => model.id === "gpt-5.6-sol")).toBe(true);
  });

  test("does not re-add GPT-6 Astra when the Codex endpoint explicitly hides it", () => {
    const models = selectOpenAIModelsForTest([{
      slug: "gpt-6-astra",
      display_name: "GPT-6-Astra",
      supported_in_api: true,
      visibility: "hide",
      priority: 1,
    }]);

    expect(models.some((model) => model.id === "gpt-6-astra")).toBe(false);
  });

  test("does not expose retired hidden Daybreak models", () => {
    const models = selectOpenAIModelsForTest([
      {
        slug: "gpt-daybreak-blue-latest",
        display_name: "Daybreak Blue",
        supported_in_api: true,
        visibility: "hide",
        priority: 3,
        context_window: 271_000,
        default_reasoning_level: "low",
        supported_reasoning_levels: [
          { effort: "low", description: "Fast defensive work" },
          { effort: "max", description: "Deep defensive work" },
          { effort: "ultra", description: "Delegate defensive work" },
        ],
      },
      {
        slug: "gpt-daybreak-red-latest",
        display_name: "Daybreak Red",
        supported_in_api: true,
        visibility: "hide",
        priority: 3,
      },
    ]);

    expect(models.some((model) => model.id === "gpt-daybreak-blue-latest")).toBe(false);
    expect(models.some((model) => model.id === "gpt-daybreak-red-latest")).toBe(false);
  });

  test("only exposes the GPT-6 Sol Daybreak alias when that base model advertises Blue", () => {
    for (const slug of ["gpt-6.1-sol", "gpt-6-sol", "gpt-5.6-sol", "gpt-6-luna", "gpt-6-astra"]) {
      for (const cyber of [undefined, [], ["standard"], ["daybreak_red"], ["standard", "daybreak_blue", "future_program"]]) {
        const models = selectOpenAIModelsForTest([{
          slug, ...(cyber ? { available_access_programs: { cyber } } : {}),
        }]);
        const model = models.find(model => model.id === slug)!;
        const entitled = slug === "gpt-6-sol" && !!cyber?.includes("daybreak_blue");
        expect(model.supportsDaybreak).toBe(entitled);
        const alias = models.find(model => model.id === "gpt-6-sol-daybreak");
        expect(!!alias).toBe(entitled);
        if (alias) expect(alias).toEqual({ ...model, id: "gpt-6-sol-daybreak", label: "GPT-6-Sol-Daybreak" });
        expect(model.supportsStandardCyber).toBe(!!cyber?.includes("standard"));
      }
    }
    expect(selectOpenAIModelsForTest([]).some(model => model.supportsDaybreak)).toBe(false);
    expect(selectOpenAIModelsForTest([{
      slug: "gpt-6-sol", available_access_programs: { cyber: "daybreak_blue" as never },
    }]).find(model => model.id === "gpt-6-sol")?.supportsDaybreak).toBe(false);
    for (const hidden of [{ visibility: "hide" }, { supported_in_api: false }]) {
      expect(selectOpenAIModelsForTest([{
        slug: "gpt-6-sol", ...hidden, available_access_programs: { cyber: ["daybreak_blue"] },
      }]).some(model => model.id === "gpt-6-sol-daybreak")).toBe(false);
    }
    expect(selectOpenAIModelsForTest([{
      slug: "gpt-6-sol-daybreak", available_access_programs: { cyber: ["daybreak_blue"] },
    }]).some(model => model.id === "gpt-6-sol-daybreak")).toBe(false);
  });

  test("does not expose broad GPT family aliases even when upstream lists them", () => {
    const models = selectOpenAIModelsForTest([
      {
        slug: "gpt-6",
        display_name: "GPT-6",
        supported_in_api: true,
        visibility: "list",
        priority: 0,
      },
      {
        slug: "gpt-5.6",
        display_name: "GPT-5.6",
        supported_in_api: true,
        visibility: "list",
        priority: 1,
      },
      {
        slug: "gpt-5.6-terra",
        display_name: "GPT-5.6 Terra",
        supported_in_api: true,
        visibility: "list",
        priority: 2,
      },
    ]);

    expect(models.map((model) => model.id)).not.toContain("gpt-6");
    expect(models.map((model) => model.id)).not.toContain("gpt-5.6");
    expect(models.map((model) => model.id).slice(0, 11)).toEqual([
      "gpt-6.3-astra",
      "gpt-6.2-astra",
      "gpt-6.2-sol",
      "gpt-6.1-terra",
      "gpt-6-astra",
      "gpt-6.1-sol",
      "gpt-6-sol",
      "gpt-6-luna",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-5.6-luna",
    ]);
  });

  test("keeps Codex endpoint metadata for gpt-5.3-codex-spark when it is present", () => {
    const models = selectOpenAIModelsForTest([
      {
        slug: "gpt-5.3-codex-spark",
        display_name: "GPT-5.3-Codex-Spark",
        supported_in_api: true,
        visibility: "list",
        priority: 4,
        context_window: 123_000,
        default_reasoning_level: "high",
        supported_reasoning_levels: [{ effort: "high", description: "Deep coding" }],
      },
    ]);

    expect(models.find((model) => model.id === "gpt-5.3-codex-spark")).toEqual({
      id: "gpt-5.3-codex-spark",
      label: "GPT-5.3-Codex-Spark",
      maxContext: 123_000,
      supportedEfforts: [{ effort: "high", description: "Deep coding" }],
      defaultEffort: "high",
      supportsImages: false,
      supportsFastMode: true,
      supportsUltrafastMode: false,
      supportsDaybreak: false,
      supportsStandardCyber: false,
    });
  });

  test("prefers the GPT-5.6 family over GPT-5.5 and GPT-5.4 when it is listed", () => {
    const models = selectOpenAIModelsForTest([
      {
        slug: "gpt-5.4",
        display_name: "gpt-5.4",
        supported_in_api: true,
        visibility: "list",
        priority: 3,
      },
      {
        slug: "gpt-5.5",
        display_name: "gpt-5.5",
        supported_in_api: true,
        visibility: "list",
        priority: 2,
        default_reasoning_level: "medium",
      },
      {
        slug: "gpt-5.6-terra",
        display_name: "GPT-5.6 Terra",
        supported_in_api: true,
        visibility: "list",
        priority: 1,
        default_reasoning_level: "high",
      },
    ]);

    expect(models.map((model) => model.id)).toEqual([
      "gpt-6.3-astra",
      "gpt-6.2-astra",
      "gpt-6.2-sol",
      "gpt-6.1-terra",
      "gpt-6-astra",
      "gpt-6.1-sol",
      "gpt-6-sol",
      "gpt-6-luna",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "gpt-5.6-luna",
      "gpt-5.5",
      "gpt-5.4",
      "gpt-5.4-mini",
      "gpt-5.3-codex-spark",
    ]);
    expect(models.find((model) => model.id === "gpt-5.6-terra")?.defaultEffort).toBe("medium");
    expect(models.find((model) => model.id === "gpt-5.6-terra")?.maxContext).toBe(372_000);
    expect(models.find((model) => model.id === "gpt-5.6-terra")?.supportedEfforts.map((item) => item.effort)).toContain("max");
    expect(models.find((model) => model.id === "gpt-5.6-terra")?.supportedEfforts.map((item) => item.effort)).toContain("ultra");
  });

  test("still prefers the GPT-5.5 family over GPT-5.4 when GPT-5.6 is absent upstream", () => {
    const models = selectOpenAIModelsForTest([
      {
        slug: "gpt-5.4-pro",
        display_name: "gpt-5.4-pro",
        supported_in_api: true,
        visibility: "list",
        priority: 3,
      },
      {
        slug: "gpt-5.5-pro",
        display_name: "gpt-5.5-pro",
        supported_in_api: true,
        visibility: "list",
        priority: 1,
        default_reasoning_level: "high",
      },
    ]);

    expect(models.some((model) => model.id === "gpt-5.5-pro")).toBe(true);
    expect(models.some((model) => model.id === "gpt-5.4-pro")).toBe(false);
    expect(models.find((model) => model.id === "gpt-5.5-pro")?.defaultEffort).toBe("medium");
  });

  test("defaults every GPT-5.6-family model to medium effort", () => {
    const models = selectOpenAIModelsForTest([
      {
        slug: "gpt-5.6-sol",
        display_name: "gpt-5.6-sol",
        supported_in_api: true,
        visibility: "list",
        priority: 1,
        default_reasoning_level: "high",
      },
      {
        slug: "gpt-5.6-luna",
        display_name: "gpt-5.6-luna",
        supported_in_api: true,
        visibility: "list",
        priority: 2,
        default_reasoning_level: "high",
      },
    ]);

    expect(models.find((model) => model.id === "gpt-5.6-sol")?.defaultEffort).toBe("medium");
    expect(models.find((model) => model.id === "gpt-5.6-luna")?.defaultEffort).toBe("medium");
  });
});
