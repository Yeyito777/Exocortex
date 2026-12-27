import { afterEach, describe, expect, test } from "bun:test";
import { createInitialState } from "./state";
import { clearPreferredProvider } from "./preferences";
import { tryCommand } from "./commands";
import { applyInlineCommands, previewInlineCommands } from "./inlineeffort";
import { cycleAutocomplete, updateAutocomplete } from "./autocomplete";
import { expandMacros } from "./macros";
import { getPromptHighlightRanges } from "./prompthighlight";
import { commandCompletions, inlineSlashCompletions, resolveSlashShorthands, resolveSubmittedPrompt } from "./slashsearch";

afterEach(clearPreferredProvider);

function fixture() {
  const state = createInitialState();
  state.provider = "openai";
  state.model = "gpt-5.4";
  state.effort = "high";
  state.fastMode = false;
  state.providerRegistry = [
    {
      id: "openai", label: "OpenAI", defaultModel: "gpt-5.4",
      allowsCustomModels: true, supportsFastMode: true,
      models: [
        {
          id: "gpt-5.4", label: "GPT-5.4", maxContext: 272_000,
          supportedEfforts: ["low", "medium", "high", "xhigh"].map(effort => ({ effort: effort as "high", description: effort })),
          defaultEffort: "high",
        },
        {
          id: "gpt-5.4-mini", label: "GPT-5.4-Mini", maxContext: 272_000,
          supportedEfforts: [{ effort: "high", description: "high" }], defaultEffort: "high",
        },
      ],
    },
    {
      id: "anthropic", label: "Anthropic", defaultModel: "claude-opus-5-5",
      allowsCustomModels: false, supportsFastMode: false,
      models: [
        {
          id: "claude-opus-5-5", label: "Opus-5.5", maxContext: 1_000_000,
          supportedEfforts: [{ effort: "high", description: "high" }], defaultEffort: "high",
        },
        {
          id: "claude-sonnet-5-5", label: "Sonnet-5.5", maxContext: 1_000_000,
          supportedEfforts: [{ effort: "high", description: "high" }], defaultEffort: "high",
        },
      ],
    },
  ];
  return state;
}

describe("slash shorthand resolution", () => {
  test("resolves a unique nested argument", () => {
    const state = fixture();
    expect(resolveSlashShorthands(state, "/model opus")).toBe("/model anthropic claude-opus-5-5");
    expect(resolveSlashShorthands(state, "/model anthropic son")).toBe("/model anthropic claude-sonnet-5-5");
    expect(resolveSlashShorthands(state, "/default-model opus")).toBe("/default-model anthropic claude-opus-5-5");
  });

  test("a query that outgrows the root can still fit a deeper path, but pasted prose ends it", () => {
    const state = fixture();
    const fullPath = "/model openai gpt-5.4-mini";
    expect(commandCompletions(state, "/mod\top  mini")[0]?.insertText).toBe(fullPath);
    expect(commandCompletions(state, "/mo openai gpt-5.4-mini")[0]?.insertText).toBe(fullPath);
    expect(commandCompletions(state, "/mo\t openai ")[1]?.insertText).toBe(fullPath);
    const prompt = "/effort high " + "read the full notes ".repeat(5_000);
    expect(commandCompletions(state, prompt)).toEqual([]);
    expect(inlineSlashCompletions(state, prompt)).toEqual([]);
    expect(getPromptHighlightRanges(state, prompt)).toEqual([{ start: 0, end: 12 }]);
  });

  test("sends the popup's first option when several match", () => {
    const state = fixture();
    expect(resolveSlashShorthands(state, "/model claude")).toBe("/model anthropic claude-opus-5-5");
    expect(resolveSlashShorthands(state, "/model pus")).toBe("/model anthropic claude-opus-5-5");
    expect(resolveSlashShorthands(state, "/mod opus")).toBe("/model anthropic claude-opus-5-5");
    expect(resolveSlashShorthands(state, "/mod")).toBe("/model");
    expect(resolveSlashShorthands(state, "/model op")).toBe("/model openai");
  });

  test("leaves unmatched and custom arguments unchanged", () => {
    const state = fixture();
    expect(resolveSlashShorthands(state, "/model openai my-custom-model")).toBe("/model openai my-custom-model");
    expect(resolveSlashShorthands(state, "/login deepseek sk-test")).toBe("/login deepseek sk-test");
    expect(resolveSlashShorthands(state, "/home/me/notes.txt what is this")).toBe("/home/me/notes.txt what is this");
  });

  test("a trailing space does not pick a child of the typed command", () => {
    const state = fixture();
    // Submission trims, and the popup's first child of "/model " is a provider.
    expect(resolveSlashShorthands(state, "/model")).toBe("/model");
    expect(resolveSlashShorthands(state, "/model anthropic")).toBe("/model anthropic");
  });

  test("prefers an exactly typed argument over longer matches", () => {
    const state = fixture();
    expect(resolveSlashShorthands(state, "/model openai gpt-5.4")).toBe("/model openai gpt-5.4");
    expect(resolveSlashShorthands(state, "/model mini")).toBe("/model openai gpt-5.4-mini");
    expect(resolveSlashShorthands(state, "/effort h")).toBe("/effort high");
  });

  test("prompt-start commands and macros resolve only when the whole input does", () => {
    const state = fixture();
    expect(resolveSlashShorthands(state, "/goal pa")).toBe("/goal pause");
    expect(resolveSlashShorthands(state, "/goal use the new parser")).toBe("/goal use the new parser");
    expect(resolveSlashShorthands(state, "/exocortex tui")).toBe("/exocortex tui-quality");
    expect(resolveSlashShorthands(state, "/exocortex tui is slow")).toBe("/exocortex tui is slow");
  });

  test("inline commands resolve up to the prose that follows", () => {
    const state = fixture();
    expect(resolveSlashShorthands(state, "please /model opus fix this")).toBe("please /model anthropic claude-opus-5-5 fix this");
    expect(resolveSlashShorthands(state, "please /model claude fix this")).toBe("please /model anthropic claude-opus-5-5 fix this");
    // A provider alone is incomplete inline, so the following prose is never read as a model id.
    expect(resolveSlashShorthands(state, "please /model op fix it")).toBe("please /model anthropic claude-opus-5-5 fix it");
    expect(resolveSlashShorthands(state, "please /model anthropic fix it")).toBe("please /model anthropic fix it");
    expect(resolveSlashShorthands(state, "/model opus /effort h go")).toBe("/model anthropic claude-opus-5-5 /effort high go");
    expect(resolveSlashShorthands(state, "explain /effort levels")).toBe("explain /effort levels");
  });

  test("repeated inline commands read the model catalog once per prompt and keep their own offsets", () => {
    const state = fixture();
    const providers = state.providerRegistry;
    let reads = 0;
    Object.defineProperty(state, "providerRegistry", { get() { reads++; return providers; } });
    const line = "try /model opus then /effort med and /model son\n";
    const expected = "try /model anthropic claude-opus-5-5 then /effort medium and /model anthropic claude-sonnet-5-5\n";
    expect(resolveSlashShorthands(state, line)).toBe(expected);
    const perPrompt = reads;
    reads = 0;
    expect(resolveSlashShorthands(state, line.repeat(32))).toBe(expected.repeat(32));
    expect(reads).toBe(perPrompt);
    providers.pop();
    expect(resolveSlashShorthands(state, "try /model opus")).toBe("try /model opus");
  });

  test("never rewrites /queue targets", () => {
    const state = fixture();
    let reads = 0;
    state.sidebar.conversations = [{
      id: "conv-fix", provider: "openai", model: "gpt-5.4", effort: "high", fastMode: false,
      createdAt: 1, updatedAt: 1, messageCount: 0, get title() { reads++; return "Fix login bug"; },
      marked: false, pinned: false, streaming: false, unread: false, sortOrder: 1,
    }];
    expect(resolveSlashShorthands(state, "/queue fix")).toBe("/queue fix");
    expect(resolveSlashShorthands(state, "/que fix")).toBe("/que fix");
    expect(resolveSlashShorthands(state, "do it /queue fix")).toBe("do it /queue fix");
    expect(getPromptHighlightRanges(state, "/q fix")).toEqual([]);
    expect(reads).toBe(0);

    // A competing command still needs the popup's actual winner.
    expect(resolveSlashShorthands(state, "/e edium")).toBe("/effort medium");
    state.sidebar.conversations[0] = { ...state.sidebar.conversations[0]!, title: "Edium" };
    expect(commandCompletions(state, "/e edium")[0]?.name).toBe("/queue Edium");
    expect(resolveSlashShorthands(state, "/e edium")).toBe("/e edium");
    expect(resolveSlashShorthands(state, "/e high")).toBe("/effort high");
  });

  test("a shorthand inside a /queue title cannot redirect the wait to a different chat", () => {
    const state = fixture();
    state.sidebar.conversations = ["Review /effort lo", "Review /effort low", "Review"].map((title, i) => ({
      id: "review-" + i, title, provider: "openai", model: "gpt-5.4", effort: "high", fastMode: false,
      createdAt: i, updatedAt: i, messageCount: 0, marked: false, pinned: false, streaming: false, unread: false, sortOrder: i,
    }));
    for (const prefix of ["", "please "]) {
      const text = prefix + "/queue Review /effort lo after /effort med";
      const resolved = resolveSlashShorthands(state, text);
      expect(previewInlineCommands(resolved, state)).toMatchObject({
        queue: { type: "conversation", convId: "review-0", label: "Review /effort lo" }, efforts: ["medium"],
      });
      expect(resolved).toBe(prefix + "/queue Review /effort lo after /effort medium");
    }
  });

  test("an inline /queue target owns its slash words in the popup and leaves message macros alone", () => {
    const state = fixture();
    state.sidebar.conversations = [{
      id: "review", title: "Review /go", provider: "openai", model: "gpt-5.4", effort: "high", fastMode: false,
      createdAt: 1, updatedAt: 1, messageCount: 0, marked: false, pinned: false, streaming: false, unread: false, sortOrder: 1,
    }];
    const prefix = "please /queue Review /go";
    state.inputBuffer = prefix + " after /go";
    state.cursorPos = prefix.length;
    updateAutocomplete(state);
    expect(state.autocomplete?.tokenStart).toBe("please ".length);
    expect(state.autocomplete?.matches[0]?.name).toBe("Review /go");
    cycleAutocomplete(state, 1);
    expect(state.inputBuffer).toBe(prefix + " after /go");
    state.cursorPos = state.inputBuffer.length;
    updateAutocomplete(state);
    expect(state.autocomplete?.matches[0]?.name).toBe("/go");
    const parsed = previewInlineCommands(resolveSlashShorthands(state, state.inputBuffer), state);
    expect(parsed.queue).toEqual({ type: "conversation", convId: "review", label: "Review /go" });
    expect(expandMacros(parsed.text)).toBe("please after Go ahead and implement that");
  });

  test("expanding a real modifier after /queue cannot make it part of a longer target", () => {
    const state = fixture();
    state.sidebar.conversations = ["Ask", "Ask /effort low", "/effort low"].map((title, i) => ({
      id: "ask-" + i, title, provider: "openai", model: "gpt-5.4", effort: "high", fastMode: false,
      createdAt: i, updatedAt: i, messageCount: 0, marked: false, pinned: false, streaming: false, unread: false, sortOrder: i,
    }));
    const submit = (text: string) => resolveSubmittedPrompt(state, text);
    const target = { type: "conversation", convId: "ask-0", label: "Ask" };
    expect(previewInlineCommands(submit("please /effort med /queue Ask /effort lo answer"), state)).toMatchObject({
      text: "please answer", efforts: ["medium", "low"], queue: target,
    });
    expect(previewInlineCommands(submit("please /queue /effort lo answer"), state)).toMatchObject({
      text: "please answer", efforts: ["low"], queue: { type: "global" },
    });
    state.convId = "current";
    state.messages.push({ role: "user", text: "hello", metadata: null });
    expect(tryCommand(submit("/replay /queue Ask /effort lo"), state)).toMatchObject({
      queue: target, efforts: ["low"], queuedCommand: { text: "/replay" },
    });
  });

  test("both /queue popups rank only possible matches, including chat IDs", () => {
    const state = fixture();
    let reads = 0;
    state.sidebar.conversations = Array.from({ length: 100 }, (_, i) => ({
      id: "job-" + i, title: "Build task " + i, provider: "openai", model: "gpt-5.4", effort: "high", fastMode: false,
      createdAt: i, get updatedAt() { reads++; return i; }, messageCount: 0,
      marked: false, pinned: false, streaming: false, unread: false, sortOrder: i,
    }));
    for (const completions of [commandCompletions, inlineSlashCompletions]) {
      expect(completions(state, "/queue sk   81").map(item => item.name)).toEqual(["Build task 81"]);
      expect(completions(state, "/queue JOB-24").map(item => item.name)).toEqual(["Build task 24"]);
      expect(completions(state, "/que sk   81")).toEqual([expect.objectContaining({
        name: "/queue Build task 81", insertText: "/queue Build task 81",
        matchRanges: [{ start: 1, end: 4 }, { start: 15, end: 17 }, { start: 18, end: 20 }],
      })]);
      const byId = completions(state, "/q JOB-24");
      expect(byId.map(item => item.name)).toEqual(["/queue Build task 24"]);
      expect(byId[0]?.matchRanges).toBeUndefined();
      // A final space rules out partial words before sorting the sidebar.
      expect(completions(state, "/queue bui ")).toEqual([]);
      expect(completions(state, "/q build ta  ")).toEqual([]);
      expect(completions(state, "/q ").some(item => item.name.startsWith("/queue "))).toBe(false);
    }
    expect(reads).toBe(0);
    expect(commandCompletions(state, "/q build  task ")[0]?.name).toBe("/queue Build task 99");
    // A suffix ending at the root's space can still introduce every target.
    expect(commandCompletions(state, "/ue ").filter(item => item.name.startsWith("/queue "))).toHaveLength(100);
  });

  test("an unmatched /queue prompt searches titles once but still completes a shorter token at the cursor", () => {
    const state = fixture();
    let reads = 0;
    state.sidebar.conversations = [{
      id: "job", get title() { reads++; return "Build task"; }, provider: "openai", model: "gpt-5.4", effort: "high", fastMode: false,
      createdAt: 1, updatedAt: 1, messageCount: 0, marked: false, pinned: false, streaming: false, unread: false, sortOrder: 1,
    }];
    state.inputBuffer = "  /queue Build please check this";
    state.cursorPos = state.inputBuffer.length;
    updateAutocomplete(state);
    expect(state.autocomplete).toBeNull();
    expect(reads).toBe(1);

    state.cursorPos = "  /queue Build".length;
    updateAutocomplete(state);
    expect(state.autocomplete?.matches[0]?.name).toBe("Build task");

    state.inputBuffer += " /queue Bui";
    state.cursorPos = state.inputBuffer.length;
    updateAutocomplete(state);
    expect(state.autocomplete?.matches[0]?.name).toBe("Build task");
  });

  test("a later, longer /queue name can fit the whole phrase even after case folding", () => {
    const state = fixture();
    state.sidebar.conversations = ["İ", "İ tipi", "İ tipi roadmap", "İ tipi roadmap status"].map((title, i) => ({
      id: String(i), title, provider: "openai", model: "gpt-5.4", effort: "high", fastMode: false,
      createdAt: i, updatedAt: i, messageCount: 0, marked: false, pinned: false, streaming: false, unread: false, sortOrder: i,
    }));
    for (const completions of [commandCompletions, inlineSlashCompletions]) {
      const prefix = "/queue i\u0307\t tipi   roadMAP";
      expect(completions(state, prefix).map(item => item.name)).toEqual(["İ tipi roadmap status", "İ tipi roadmap"]);
      expect(completions(state, prefix + "\t ").map(item => item.name)).toEqual(["İ tipi roadmap status"]);
      expect(completions(state, prefix + " status" + " prose".repeat(20_000))).toEqual([]);
    }
  });

  test("a pasted /queue title matches as one phrase, even with thousands of words", () => {
    const state = fixture();
    const title = "build ".repeat(20_000) + "done";
    state.sidebar.conversations = [{
      id: "job", title, provider: "openai", model: "gpt-5.4", effort: "high", fastMode: false,
      createdAt: 1, updatedAt: 1, messageCount: 0, marked: false, pinned: false, streaming: false, unread: false, sortOrder: 1,
    }];
    for (const root of ["/queue", "/q"]) {
      const [item] = commandCompletions(state, root + " " + title);
      expect(item.insertText).toBe("/queue " + title);
      expect(item.matchRanges).toHaveLength(root === "/queue" ? 20_001 : 20_002);
      expect(item.matchRanges?.at(-1)?.end).toBe(item.name.length);
    }
  });

  test("resolved text runs as the full command or inline modifier", () => {
    const state = fixture();
    expect(tryCommand(resolveSlashShorthands(state, "/mod opus"), state)).toEqual({ type: "handled" });
    expect(state.provider).toBe("anthropic");
    expect(state.model).toBe("claude-opus-5-5");

    const inline = applyInlineCommands(resolveSlashShorthands(state, "please /model mini fix this"), state);
    expect(inline.error).toBeUndefined();
    expect(inline.text).toBe("please fix this");
    expect(inline.modelSelection).toMatchObject({ provider: "openai", model: "gpt-5.4-mini" });
  });
});

describe("slash shorthand highlighting", () => {
  test("highlights sendable shorthand arguments", () => {
    const state = fixture();
    expect(getPromptHighlightRanges(state, "/model opus")).toEqual([{ start: 0, end: 11 }]);
    expect(getPromptHighlightRanges(state, "/model opus ")).toEqual([{ start: 0, end: 11 }]);
    expect(getPromptHighlightRanges(state, "please /model opus fix")).toEqual([{ start: 7, end: 18 }]);
    expect(getPromptHighlightRanges(state, "/model claude")).toEqual([{ start: 0, end: 13 }]);
    expect(getPromptHighlightRanges(state, "/mod opus")).toEqual([{ start: 0, end: 9 }]);
  });

  test("does not highlight arguments Enter would not resolve", () => {
    const state = fixture();
    expect(getPromptHighlightRanges(state, "/model openai my-custom-model")).toEqual([{ start: 0, end: 29 }]);
    expect(getPromptHighlightRanges(state, "/goal use the new parser")).toEqual([{ start: 0, end: 5 }]);
    expect(getPromptHighlightRanges(state, "/notacommand at all")).toEqual([]);
  });
});

describe("slash argument discovery", () => {
  test("paths and unrelated commands skip the tool catalog, but mixed-case macros still use it", () => {
    const state = fixture();
    let reads = 0;
    state.macroEnvironment = {
      repoRoot: "/fixture", storageDir: "/fixture/storage", pathStyle: "posix",
      externalToolsDir: "/fixture/tools", externalToolsTrashDir: "/fixture/trash",
      get installedToolDirs() { reads++; return ["sample-cli"]; },
    };
    expect(commandCompletions(state, "/src/lib " + "notes ".repeat(5000))).toEqual([]);
    expect(inlineSlashCompletions(state, "/tmp/input.txt review this")).toEqual([]);
    expect(commandCompletions(state, "/model opus")[0]?.name).toContain("opus");
    expect(inlineSlashCompletions(state, "/effort h")[0]?.name).toBe("high");
    expect(reads).toBe(0);

    expect(commandCompletions(state, "/ToOl uninstall sam")[0]?.name).toBe("sample");
    expect(reads).toBe(1);
  });
});

describe("slash completion match ranges", () => {
  test("mark matched words in nested completion names", () => {
    const state = fixture();
    const [anchored] = commandCompletions(state, "/model opus");
    expect(anchored.name).toBe("anthropic claude-opus-5-5");
    expect(anchored.matchRanges).toEqual([{ start: 17, end: 21 }]);

    const [rooted] = commandCompletions(state, "/mod opus");
    expect(rooted.name).toBe("/model anthropic claude-opus-5-5");
    expect(rooted.matchRanges).toEqual([{ start: 1, end: 4 }, { start: 24, end: 28 }]);

    const [inline] = inlineSlashCompletions(state, "/model son");
    expect(inline.name).toBe("anthropic claude-sonnet-5-5");
    expect(inline.matchRanges).toEqual([{ start: 17, end: 20 }]);
  });

  test("listing direct arguments has no match ranges", () => {
    const state = fixture();
    expect(commandCompletions(state, "/model ").every(item => item.matchRanges === undefined)).toBe(true);
  });
});

describe("destructive arguments are never guessed on submit", () => {
  test("a fragment of a destructive argument is sent as typed; the full word still works", () => {
    const state = fixture();
    for (const text of [
      "/instructions lear", "/instructions cle", "/goal clea", "/usage res", "/usage rese",
      "/login openai rem", "/account claude rem", "/account anthropic emo", "/chrono canc",
      "/worktree cle", "/worktree lean", "/tool uninst",
    ]) {
      expect(resolveSlashShorthands(state, text)).toBe(text);
    }
    expect(resolveSlashShorthands(state, "/instructions clear")).toBe("/instructions clear");
    expect(resolveSlashShorthands(state, "/instr clear")).toBe("/instructions clear");
    expect(resolveSlashShorthands(state, "/goal CLEAR")).toBe("/goal clear");
    expect(resolveSlashShorthands(state, "/usa reset")).toBe("/usage reset");
    expect(resolveSlashShorthands(state, "/acc claude remove")).toBe("/account claude remove");
  });

  test("/instructions lear sets text instead of clearing", () => {
    const state = fixture();
    state.convId = "conv-1";
    expect(tryCommand(resolveSlashShorthands(state, "/instructions lear"), state)).toEqual({ type: "set_system_instructions", text: "lear" });
  });

  test("the popup still offers them, and non-destructive arguments stay fuzzy", () => {
    const state = fixture();
    expect(commandCompletions(state, "/instructions lear")[0].name).toBe("clear");
    expect(commandCompletions(state, "/worktree cle")[0].name).toBe("clean");
    expect(resolveSlashShorthands(state, "/instructions to")).toBe("/instructions tools");
    expect(resolveSlashShorthands(state, "/goal pau")).toBe("/goal pause");
    expect(resolveSlashShorthands(state, "/worktree mer")).toBe("/worktree merge");
    expect(resolveSlashShorthands(state, "/chrono lis")).toBe("/chrono list");
  });

  test("below a destructive argument every word must be typed out too", () => {
    const state = fixture();
    state.convId = "conv-1";
    state.sidebar.conversations = [{
      id: "conv-1", provider: state.provider, model: state.model, effort: state.effort, fastMode: state.fastMode,
      createdAt: 1, updatedAt: 2, messageCount: 2, title: "Chrono", marked: false, pinned: false,
      streaming: false, unread: false, sortOrder: 0, folderId: null,
      tasks: [{ id: "chrono:standup-0123456789", kind: "chrono", title: "Standup", startedAt: 1, dueAt: 60_000, chronoMode: "wake" }],
    } as never];
    const ids = commandCompletions(state, "/chrono cancel ").map(item => item.name);
    expect(ids).toContain("all");
    const id = ids.find(name => name !== "all")!;
    expect(resolveSlashShorthands(state, `/chrono cancel ${id.slice(0, 3)}`)).toBe(`/chrono cancel ${id.slice(0, 3)}`);
    expect(resolveSlashShorthands(state, "/chrono cancel al")).toBe("/chrono cancel al");
    expect(resolveSlashShorthands(state, `/chrono cancel ${id}`)).toBe(`/chrono cancel ${id}`);
    expect(resolveSlashShorthands(state, "/chrono cancel all")).toBe("/chrono cancel all");
  });
});
