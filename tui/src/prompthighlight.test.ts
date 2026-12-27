import { beforeEach, describe, expect, test } from "bun:test";
import type { ConversationSummary, FolderSummary, ProviderInfo } from "./messages";
import { clearPreferredProvider } from "./preferences";
import { highlightPromptInput } from "./prompthighlight";
import { previewInlineCommands } from "./inlineeffort";
import { matchQueueTargetAfterCommand } from "./queuetargets";
import { createInitialState } from "./state";
import { theme } from "./theme";

function conversation(id: string, title: string, overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id,
    provider: "openai",
    model: "gpt-5.4",
    effort: "high",
    fastMode: false,
    createdAt: 1,
    updatedAt: 1,
    messageCount: 0,
    title,
    marked: false,
    pinned: false,
    streaming: false,
    unread: false,
    sortOrder: 1,
    ...overrides,
  };
}

function folder(id: string, name: string, overrides: Partial<FolderSummary> = {}): FolderSummary {
  return {
    id,
    name,
    parentId: null,
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    sortOrder: 1,
    ...overrides,
  };
}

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
        supportedEfforts: [{ effort: "high", description: "default" }],
        defaultEffort: "high",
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
        supportedEfforts: [{ effort: "high", description: "default" }],
        defaultEffort: "high",
      },
      {
        id: "gpt-5.3-codex-spark",
        label: "GPT-5.3-Codex-Spark",
        maxContext: 128_000,
        supportedEfforts: [{ effort: "medium", description: "default" }],
        defaultEffort: "medium",
      },
    ],
  },
];

describe("prompt highlighting", () => {
  beforeEach(() => {
    clearPreferredProvider();
  });

  test("highlights the full /model command when the model id contains dots", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);

    const input = "/model openai gpt-5.3-codex-spark";
    const [line] = highlightPromptInput(state, [input], input, [0]);

    expect(line).toBe(`${theme.command}${input}${theme.reset}`);
  });

  test("highlights custom dotted model ids for providers that allow custom models", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);

    const input = "/model openai my.custom-model";
    const [line] = highlightPromptInput(state, [input], input, [0]);

    expect(line).toBe(`${theme.command}${input}${theme.reset}`);
  });

  test("an incomplete custom model leaves the next command separate and visible exactly once", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    const input = "please /model openai /queue 5m after /go";
    expect(highlightPromptInput(state, [input], input, [0])).toEqual([
      `please ${theme.command}/model openai${theme.reset} ${theme.command}/queue 5m${theme.reset} after ${theme.command}/go${theme.reset}`,
    ]);
  });

  test("does not highlight an unknown model for providers that disallow custom models", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);

    const input = "/model deepseek deepseek.future-preview";
    const [line] = highlightPromptInput(state, [input], input, [0]);

    expect(line).toBe(`${theme.command}/model deepseek${theme.reset} deepseek.future-preview`);
  });

  test("does not highlight removed macros but still highlights subsequent macros", () => {
    const state = createInitialState();

    const input = "Use /xenv then /tool install linkedin please";
    const [line] = highlightPromptInput(state, [input], input, [0]);

    expect(line).toBe(`Use /xenv then ${theme.command}/tool install linkedin${theme.reset} please`);
  });

  test("highlights inline commands but not other mid-message slash commands", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    state.provider = "openai";
    state.model = "gpt-5.4";

    const input = "Use /convo and /model openai gpt-5.4 and /effort high with /fast on please";
    const [line] = highlightPromptInput(state, [input], input, [0]);

    expect(line).toBe(`Use /convo and ${theme.command}/model openai gpt-5.4${theme.reset} and ${theme.command}/effort high${theme.reset} with ${theme.command}/fast on${theme.reset} please`);
  });

  test("highlights multi-word /queue conversation targets without swallowing message text", () => {
    const state = createInitialState();
    state.sidebar.conversations = [conversation("conv-build", "Build the Thing")];

    const input = "please /queue Build the Thing answer this";
    const [line] = highlightPromptInput(state, [input], input, [0]);

    expect(line).toBe(`please ${theme.command}/queue Build the Thing${theme.reset} answer this`);
  });

  test("slash words within conversation and folder targets appear exactly once", () => {
    const state = createInitialState();
    state.sidebar.conversations = [conversation("review", "Review /go")];
    state.sidebar.folders = [folder("logs", "Logs /queue /go")];
    for (const label of ["Review /go", "📁 Logs /queue /go"]) {
      const input = `please /queue ${label} after /go`;
      expect(highlightPromptInput(state, [input], input, [0])).toEqual([
        `please ${theme.command}/queue ${label}${theme.reset} after ${theme.command}/go${theme.reset}`,
      ]);
    }
  });

  test("case-insensitive /queue matches end at word boundaries in the original input", () => {
    const state = createInitialState();
    state.sidebar.conversations = [conversation("team", "İstanbul"), conversation("short", "i")];
    state.sidebar.folders = [folder("logs", "i\u0307")];
    const resolve = (text: string) => matchQueueTargetAfterCommand(state, "/queue " + text, 6);
    expect(resolve("i\u0307stanbul after")).toEqual({
      target: { type: "conversation", convId: "team", label: "İstanbul" }, end: "/queue i\u0307stanbul".length,
    });
    expect(resolve("İ after")).toEqual({
      target: { type: "folder", folderId: "logs", label: "i\u0307" }, end: "/queue İ".length,
    });
    expect(resolve("İx after")).toBeNull();
    const input = "/queue 📁 İ\nask /go";
    expect(highlightPromptInput(state, [input], input, [0])).toEqual([
      theme.command + "/queue 📁 İ" + theme.reset + "\nask " + theme.command + "/go" + theme.reset,
    ]);
    state.sidebar.folders = [];
    expect(resolve("İ after")).toBeNull();
  });

  test("highlighting /queue avoids sorting unrelated conversations or counting their folders", () => {
    const state = createInitialState();
    let reads = 0;
    state.sidebar.conversations = Array.from({ length: 100 }, (_, i) => ({
      ...conversation(String(i), "Other chat"),
      get updatedAt() { reads++; return i; },
      get folderId() { reads++; return "folder"; },
    }));
    state.sidebar.folders = [folder("folder", "Inbox")];
    state.sidebar.conversations.push(conversation("target", "Build logs"));
    const input = "/queue Build logs read these /fast on";
    expect(highlightPromptInput(state, [input], input, [0])).toEqual([
      `${theme.command}/queue Build logs${theme.reset} read these ${theme.command}/fast on${theme.reset}`,
    ]);
    expect(reads).toBe(0);
  });

  test("resolving duplicate /queue titles and longer folder names skips popup descriptions", () => {
    const state = createInitialState();
    let folderReads = 0;
    state.sidebar.conversations = Array.from({ length: 200 }, (_, i) => ({
      ...conversation(String(i), "Build", { updatedAt: i % 127 }),
      get folderId() { folderReads++; return "folder"; },
    }));
    state.sidebar.folders = [folder("folder", "Build"), folder("logs", "Build logs")];
    const resolve = (text: string) => matchQueueTargetAfterCommand(state, "/queue " + text, 6);
    expect(resolve("Build reply")).toEqual({
      target: { type: "conversation", convId: "126", label: "Build" }, end: 12,
    });
    expect(resolve("Build logs reply")).toEqual({
      target: { type: "folder", folderId: "logs", label: "Build logs" }, end: 17,
    });
    expect(resolve("📁 Build reply")?.target).toEqual({ type: "folder", folderId: "folder", label: "Build" });
    expect(folderReads).toBe(0);
  });

  test("a prompt with many /queue targets reads unrelated titles once per scan", () => {
    const state = createInitialState();
    let reads = 0;
    state.sidebar.conversations = [
      { ...conversation("idle", ""), get title() { reads++; return "Unrelated"; } },
      conversation("a", "Build"), conversation("b", "Build", { updatedAt: 2 }),
      conversation("unicode", "İstanbul /go"),
    ];
    state.sidebar.folders = [folder("f", "Build"), folder("more", "Build logs")];
    const targets = ["Build", "i\u0307stanbul /go", "Build logs", "📁 Build", "3h", "f", "Build"];
    const text = targets.map(label => `/queue ${label} after`).join("\n");
    const expected = targets.map(label => `${theme.command}/queue ${label}${theme.reset} after`).join("\n");
    expect(highlightPromptInput(state, [text], text, [0])).toEqual([expected]);
    expect(reads).toBe(1);
    reads = 0;
    expect(previewInlineCommands(text, state)).toMatchObject({
      queue: { type: "conversation", convId: "b", label: "Build" }, text: targets.map(() => "after").join("\n"),
    });
    expect(reads).toBe(1);
    state.sidebar.conversations[1]!.updatedAt = 3;
    expect(previewInlineCommands(text, state).queue).toMatchObject({ type: "conversation", convId: "a" });
  });

  test("highlights /queue folder targets selected with the folder icon", () => {
    const state = createInitialState();
    state.sidebar.folders = [folder("folder-work", "Work Projects")];

    const input = "/queue 📁 Work Projects do it";
    const [line] = highlightPromptInput(state, [input], input, [0]);

    expect(line).toBe(`${theme.command}/queue 📁 Work Projects${theme.reset} do it`);
  });

  test("highlights a /queue delay but not the message after it", () => {
    const state = createInitialState();

    const input = "/queue 2h 30m 3 things";
    const [line] = highlightPromptInput(state, [input], input, [0]);

    expect(line).toBe(`${theme.command}/queue 2h 30m${theme.reset} 3 things`);
  });

  test("highlights /replay and its chained multi-word /queue target", () => {
    const state = createInitialState();
    state.sidebar.conversations = [conversation("conv-build", "Build the Thing")];

    const input = "/replay /queue Build the Thing";
    const [line] = highlightPromptInput(state, [input], input, [0]);

    expect(line).toBe(`${theme.command}/replay${theme.reset} ${theme.command}/queue Build the Thing${theme.reset}`);
  });
});
