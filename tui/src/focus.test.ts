import { spyOn, describe, expect, test } from "bun:test";
import { continuesPromptEdit, handleFocusedKey } from "./focus";
import { parseInput, type KeyEvent } from "./input";
import { handleMouseEvent } from "./mouse";
import { buildMessageLines } from "./conversation";
import { getViewStartFor } from "./chatscroll";
import { handleEvent } from "./events";
import { requestToolOutputs } from "./events/tool-outputs";
import { buildDisplayRows, focusConversationById, renderSidebar, sidebarHitTest, SIDEBAR_WIDTH } from "./sidebar";
import { theme } from "./theme";
import { createInitialState } from "./state";
import { clearPrompt } from "./promptstate";
import { createPendingAI, type ConversationSummary, type FolderSummary, type ProviderInfo } from "./messages";
import { ClipboardJob } from "./clipboard-job";
import { layOutFoldedWork } from "./testhelpers/foldedwork";

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
  "base64",
);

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
        supportedEfforts: [{ effort: "high", description: "Deep" }],
        defaultEffort: "high",
        supportsImages: true,
      },
      {
        id: "gpt-5.3-codex-spark",
        label: "GPT-5.3-Codex-Spark",
        maxContext: 128_000,
        supportedEfforts: [{ effort: "medium", description: "Balanced" }],
        defaultEffort: "medium",
        supportsImages: false,
      },
    ],
  },
];

function conversation(id: string, sortOrder: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id,
    provider: "openai",
    model: "gpt-5.4",
    effort: "high",
    fastMode: false,
    createdAt: sortOrder,
    updatedAt: sortOrder,
    messageCount: 0,
    title: id,
    marked: false,
    pinned: false,
    streaming: false,
    unread: false,
    sortOrder,
    ...overrides,
  };
}

function folder(id: string, sortOrder: number, overrides: Partial<FolderSummary> = {}): FolderSummary {
  return {
    id,
    name: id,
    parentId: null,
    createdAt: sortOrder,
    updatedAt: sortOrder,
    pinned: false,
    sortOrder,
    ...overrides,
  };
}

test("authoritative sidebar reorder deltas update only the moved rows and preserve selection", () => {
  const state = createInitialState();
  const first = conversation("first", 1);
  const second = conversation("second", 2);
  state.sidebar.conversations = [first, second];
  state.sidebar.selectedItem = { type: "conversation", id: "second" };
  state.sidebar.selectedId = "second";
  state.sidebar.selectedIndex = 1;

  handleEvent({
    type: "sidebar_items_reordered",
    updates: [
      { item: { type: "conversation", id: "first" }, sortOrder: 2 },
      { item: { type: "conversation", id: "second" }, sortOrder: 1 },
    ],
  }, state, { unsubscribe() {}, subscribe() {}, sendMessage() {}, setSystemInstructions() {}, loadToolOutputs() {} });

  expect(state.sidebar.conversations).toEqual([second, first]);
  expect(state.sidebar.selectedItem).toEqual({ type: "conversation", id: "second" });
  expect(state.sidebar.selectedIndex).toBe(0);
});

test("structural sidebar patches upsert and remove only named entries", () => {
  const state = createInitialState();
  state.sidebar.conversations = [conversation("keep", 1), conversation("remove", 2)];
  state.sidebar.folders = [folder("old-folder", 3)];
  state.sidebar.selectedItem = { type: "conversation", id: "keep" };
  state.sidebar.selectedId = "keep";

  handleEvent({
    type: "sidebar_state_patched",
    conversations: [conversation("keep", 4, { title: "updated" })],
    folders: [folder("new-folder", 1)],
    removedConversationIds: ["remove"],
    removedFolderIds: ["old-folder"],
  }, state, { unsubscribe() {}, subscribe() {}, sendMessage() {}, setSystemInstructions() {}, loadToolOutputs() {} });

  expect(state.sidebar.conversations).toEqual([
    conversation("keep", 4, { title: "updated" }),
  ]);
  expect(state.sidebar.folders).toEqual([folder("new-folder", 1)]);
  expect(state.sidebar.selectedItem).toEqual({ type: "conversation", id: "keep" });
  expect(state.sidebar.selectedIndex).toBe(0);
});

function renderHistoryForTest(state: ReturnType<typeof createInitialState>, cols = 120): void {
  const rendered = buildMessageLines(state, cols);
  state.historyLines = rendered.lines;
  state.historyWrapContinuation = rendered.wrapContinuation;
  state.historyWrapJoiners = rendered.wrapJoiners;
  state.historyMessageBounds = rendered.messageBounds;
}

test("Ctrl-C always quits, even when the sidebar has selection or prompts", () => {
  const state = createInitialState();
  state.panelFocus = "sidebar";
  state.sidebar.open = true;
  state.sidebar.conversations = [conversation("conv-a", 0)];
  state.sidebar.selectedItem = { type: "conversation", id: "conv-a" };
  state.sidebar.visualAnchor = { type: "conversation", id: "conv-a" };
  state.sidebar.pendingDeleteItem = { type: "conversation", id: "conv-a" };

  expect(handleFocusedKey({ type: "ctrl-c" }, state)).toEqual({ type: "quit" });

  state.sidebar.prompt = { purpose: "create_folder", input: "", cursorPos: 0, items: [] };
  expect(handleFocusedKey({ type: "ctrl-c" }, state)).toEqual({ type: "quit" });
});

test("Ctrl-A backgrounds the current tool even when a modal has focus", () => {
  const state = createInitialState();
  state.queuePrompt = { text: "queued", selection: "next-turn" };

  expect(handleFocusedKey({ type: "ctrl-a" }, state)).toEqual({ type: "background_tool" });
});

test("Ctrl-R redoes a deletion when the sidebar is focused", () => {
  const state = createInitialState();
  state.panelFocus = "sidebar";
  state.sidebar.open = true;
  state.vim.mode = "normal";

  expect(handleFocusedKey({ type: "ctrl-r" }, state)).toEqual({ type: "redo_delete" });
});

test("paint same-read prompt edits at the last key of each run, before a motion or submit", () => {
  const state = createInitialState();
  state.vim.mode = "insert";
  const events = parseInput("a👩‍💻bc\x7f\x7f!\r");
  const paints: string[] = [];
  for (const [i, event] of events.entries()) {
    if (event.type === "mouse" || event.type === "modifiers" || event.type === "enter") continue;
    handleFocusedKey(event, state);
    if (!continuesPromptEdit(state, event, events[i + 1])) paints.push(state.inputBuffer);
  }
  expect(paints).toEqual(["a👩‍💻bc", "a👩‍💻", "a👩‍💻!"]);

  const ch: KeyEvent = { type: "char", char: "q" };
  expect(continuesPromptEdit(state, ch, undefined)).toBe(false);
  expect(continuesPromptEdit(state, ch, { type: "left" })).toBe(false);
  expect(continuesPromptEdit(state, ch, { ...ch, event: "release" })).toBe(false);
  state.vim.mode = "normal";
  expect(continuesPromptEdit(state, ch, ch)).toBe(false);
});

test("Ctrl-R redoes a prompt edit in normal mode", () => {
  const state = createInitialState();
  typePromptText(state, "draft");
  expect(handleFocusedKey({ type: "escape" }, state)).toEqual({ type: "handled" });
  expect(handleFocusedKey({ type: "char", char: "u" }, state)).toEqual({ type: "handled" });
  expect(state.inputBuffer).toBe("");

  expect(handleFocusedKey({ type: "ctrl-r" }, state)).toEqual({ type: "handled" });
  expect(state.inputBuffer).toBe("draft");
});

test("Ctrl-Shift-R requests a daemon restart even when a modal has focus", () => {
  const state = createInitialState();
  state.queuePrompt = { text: "queued", selection: "next-turn" };

  expect(handleFocusedKey({ type: "ctrl-shift-r" }, state)).toEqual({ type: "restart_daemon" });
});

test("a Ctrl-N history round trip preserves the prompt insert session for undo", () => {
  const state = createInitialState();
  typePromptText(state, "draft");

  expect(handleFocusedKey({ type: "ctrl-n" }, state)).toEqual({ type: "handled" });
  expect(handleFocusedKey({ type: "ctrl-n" }, state)).toEqual({ type: "handled" });
  expect(handleFocusedKey({ type: "escape" }, state)).toEqual({ type: "handled" });
  expect(handleFocusedKey({ type: "char", char: "u" }, state)).toEqual({ type: "handled" });

  expect(state.inputBuffer).toBe("");
});

function placeHistoryCursorOnText(state: ReturnType<typeof createInitialState>, text: string): void {
  const row = state.historyLines.findIndex((line) => stripAnsi(line).includes(text));
  expect(row).toBeGreaterThanOrEqual(0);
  state.historyCursor = { row, col: stripAnsi(state.historyLines[row]).indexOf(text) };
}

describe("openable file path activation", () => {
  test("Enter on a generated image path requests detached open", () => {
    const path = "/home/yeyito/Workspace/Exocortex/.worktrees/image-generation-tool/config/data/instances/image-generation-tool/generated-images/example.png";
    const state = createInitialState();
    state.chatFocus = "history";
    state.vim.mode = "normal";
    state.showToolOutput = true;
    state.messages = [{
      role: "assistant",
      blocks: [{ type: "tool_result", toolCallId: "1", toolName: "generate_image", output: path, isError: false }],
      metadata: null,
    }];

    renderHistoryForTest(state);
    placeHistoryCursorOnText(state, "/home/yeyito");

    expect(handleFocusedKey({ type: "enter" }, state)).toEqual({ type: "open_target", target: path });
  });

  test("Enter on a generic openable filepath in assistant text requests detached open", () => {
    const path = "/tmp/reference-dragon.png";
    const state = createInitialState();
    state.chatFocus = "history";
    state.vim.mode = "normal";
    state.messages = [{
      role: "assistant",
      blocks: [{ type: "text", text: `The image file is: ${path}` }],
      metadata: null,
    }];

    renderHistoryForTest(state);
    placeHistoryCursorOnText(state, path);

    expect(handleFocusedKey({ type: "enter" }, state)).toEqual({ type: "open_target", target: path });
  });

  test("Enter on a link in assistant text requests detached open", () => {
    const url = "https://example.com/reference";
    const state = createInitialState();
    state.chatFocus = "history";
    state.vim.mode = "normal";
    state.messages = [{
      role: "assistant",
      blocks: [{ type: "text", text: `Reference: ${url}` }],
      metadata: null,
    }];

    renderHistoryForTest(state);
    placeHistoryCursorOnText(state, url);

    expect(handleFocusedKey({ type: "enter" }, state)).toEqual({ type: "open_target", target: url });
  });
});

describe("image paste guard", () => {
  test("Ctrl+V reports an error instead of attaching an image for unsupported models", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    state.provider = "openai";
    state.model = "gpt-5.3-codex-spark";

    const result = handleFocusedKey({ type: "ctrl-v" }, state);

    expect(result).toEqual({ type: "handled" });
    expect(state.pendingImages).toHaveLength(0);
    expect(state.messages.at(-1)).toMatchObject({
      role: "system",
      text: expect.stringContaining("Image inputs are not supported by openai/gpt-5.3-codex-spark"),
    });
  });

  test("Ctrl+V reserves an image immediately and focuses the prompt for a caption", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    state.provider = "openai";
    state.model = "gpt-5.4";

    let job!: ClipboardJob;
    const post = spyOn(ClipboardJob.prototype, "post").mockImplementation(function(this: ClipboardJob) {
      job = this;
    });
    try {
      expect(handleFocusedKey({ type: "ctrl-v" }, state)).toEqual({ type: "handled" });
      expect(post).toHaveBeenCalledWith({ type: "system" });
      expect(state.pendingImages[0]).toHaveProperty("done");
      handleFocusedKey({ type: "char", char: "a" }, state);
      expect(state.inputBuffer).toBe("a");
      job.finish({ mediaType: "image/png", base64: PNG_BYTES.toString("base64"), sizeBytes: PNG_BYTES.length });
    } finally {
      post.mockRestore();
    }
    expect(state.pendingImages).toEqual([{
      mediaType: "image/png",
      base64: PNG_BYTES.toString("base64"),
      sizeBytes: PNG_BYTES.length,
    }]);
    expect(state.panelFocus).toBe("chat");
    expect(state.chatFocus).toBe("prompt");
    expect(state.vim.mode).toBe("insert");
  });
});

describe("bracketed paste undo", () => {
  function type(state: ReturnType<typeof createInitialState>, text: string) {
    for (const char of text) handleFocusedKey({ type: "char", char }, state);
  }

  function undoAll(state: ReturnType<typeof createInitialState>, times: number): string[] {
    handleFocusedKey({ type: "escape" }, state);
    const seen: string[] = [];
    for (let i = 0; i < times; i++) {
      handleFocusedKey({ type: "char", char: "u" }, state);
      seen.push(state.inputBuffer);
    }
    return seen;
  }

  test("a paste mid-insert undoes after the typing that follows it", () => {
    const state = createInitialState();
    state.sidebar.open = false;
    state.vim.mode = "insert";
    state.undo.insertEntry = { buffer: "", cursor: 0 };
    type(state, "abc");
    handleFocusedKey({ type: "paste", text: "XYZ" }, state);
    type(state, "d");
    expect(state.inputBuffer).toBe("abcXYZd");
    expect(undoAll(state, 3)).toEqual(["abcXYZ", "abc", ""]);
  });

  test("a paste from normal mode is its own undo step", () => {
    const state = createInitialState();
    state.sidebar.open = false;
    state.inputBuffer = "ab";
    state.cursorPos = 1;
    state.vim.mode = "normal";
    handleFocusedKey({ type: "paste", text: "X" }, state);
    type(state, "y");
    expect(state.inputBuffer).toBe("aXyb");
    expect(undoAll(state, 2)).toEqual(["aXb", "ab"]);
  });
});

describe("prompt control-character sanitization", () => {
  test("bracketed paste strips terminal controls before storing prompt text", () => {
    const state = createInitialState();

    const result = handleFocusedKey({ type: "paste", text: "E\x1b[31mred\x1b[0m\u009b32mgreen\x07\r\n\tok" }, state);

    expect(result).toEqual({ type: "handled" });
    expect(state.inputBuffer).toBe("Eredgreen\n    ok");
    expect(state.cursorPos).toBe(state.inputBuffer.length);
    expect(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/.test(state.inputBuffer)).toBe(false);
  });

  test("typed character events cannot insert hidden terminal controls", () => {
    const state = createInitialState();

    const result = handleFocusedKey({ type: "char", char: "E\x1b[31m!\u009b32m" }, state);

    expect(result).toEqual({ type: "handled" });
    expect(state.inputBuffer).toBe("E!");
    expect(state.cursorPos).toBe(2);
  });
});

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function typePromptText(state: ReturnType<typeof createInitialState>, text: string): void {
  for (const char of text) {
    expect(handleFocusedKey({ type: "char", char }, state)).toEqual({ type: "handled" });
  }
}

describe("autocomplete with vim Escape", () => {
  test("Escape after tab-completing a macro enters normal mode without undoing the completion", () => {
    const state = createInitialState();

    typePromptText(state, "/tho");
    expect(state.autocomplete?.type).toBe("command");

    expect(handleFocusedKey({ type: "tab" }, state)).toEqual({ type: "handled" });
    expect(state.inputBuffer).toBe("/thoughts");

    expect(handleFocusedKey({ type: "escape" }, state)).toEqual({ type: "handled" });

    expect(state.vim.mode).toBe("normal");
    expect(state.autocomplete).toBeNull();
    expect(state.inputBuffer).toBe("/thoughts");
    expect(state.cursorPos).toBe(8);
  });

  test("Escape after tab-completing a command enters normal mode without undoing the completion", () => {
    const state = createInitialState();

    typePromptText(state, "/m");
    expect(state.autocomplete?.type).toBe("command");

    expect(handleFocusedKey({ type: "tab" }, state)).toEqual({ type: "handled" });
    expect(state.inputBuffer).toBe("/model");

    expect(handleFocusedKey({ type: "escape" }, state)).toEqual({ type: "handled" });

    expect(state.vim.mode).toBe("normal");
    expect(state.autocomplete).toBeNull();
    expect(state.inputBuffer).toBe("/model");
    expect(state.cursorPos).toBe(5);
  });

  test("/default-model command and nested args autocomplete", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);

    typePromptText(state, "/def");
    expect(state.autocomplete?.type).toBe("command");
    expect(state.autocomplete?.matches.map(match => match.name)).toContain("/default-model");

    expect(handleFocusedKey({ type: "tab" }, state)).toEqual({ type: "handled" });
    expect(state.inputBuffer).toBe("/default-model");

    typePromptText(state, " o");
    // Direct arguments rank above deeper matches such as "openai gpt-5.4 high off".
    expect(state.autocomplete?.matches.map(match => match.name)).toEqual([
      "openai",
      "openai gpt-5.3-codex-spark",
      "openai gpt-5.4 high off",
      "openai gpt-5.3-codex-spark medium off",
    ]);
    expect(handleFocusedKey({ type: "tab" }, state)).toEqual({ type: "handled" });
    expect(state.inputBuffer).toBe("/default-model openai");

    typePromptText(state, " gpt-5.4");
    expect(state.autocomplete?.matches.map(match => match.name)).toEqual(["gpt-5.4"]);
    expect(handleFocusedKey({ type: "tab" }, state)).toEqual({ type: "handled" });
    expect(state.inputBuffer).toBe("/default-model openai gpt-5.4");

    typePromptText(state, " h");
    expect(state.autocomplete?.type).toBe("command");
    expect(state.autocomplete?.matches.map(match => match.name)).toEqual(["high"]);

    expect(handleFocusedKey({ type: "tab" }, state)).toEqual({ type: "handled" });
    expect(state.inputBuffer).toBe("/default-model openai gpt-5.4 high");

    typePromptText(state, " f");
    expect(state.autocomplete?.matches.map(match => match.name)).toEqual(["fast", "off"]);
    expect(handleFocusedKey({ type: "tab" }, state)).toEqual({ type: "handled" });
    expect(state.inputBuffer).toBe("/default-model openai gpt-5.4 high fast");
  });

  test("Escape after tab-completing a mid-message macro enters normal mode without undoing the completion", () => {
    const state = createInitialState();

    typePromptText(state, "please /g");
    expect(state.autocomplete?.type).toBe("macro");

    expect(handleFocusedKey({ type: "tab" }, state)).toEqual({ type: "handled" });
    expect(state.inputBuffer).toBe("please /go");

    expect(handleFocusedKey({ type: "escape" }, state)).toEqual({ type: "handled" });

    expect(state.vim.mode).toBe("normal");
    expect(state.autocomplete).toBeNull();
    expect(state.inputBuffer).toBe("please /go");
    expect(state.cursorPos).toBe(9);
  });

  test("mid-message autocomplete offers inline commands and their supported args", () => {
    const state = createInitialState();
    state.providerRegistry = structuredClone(providers);
    state.provider = "openai";
    state.model = "gpt-5.4";

    typePromptText(state, "please /eff");
    expect(state.autocomplete?.type).toBe("macro");
    expect(state.autocomplete?.matches.map(match => match.name)).toContain("/effort");

    expect(handleFocusedKey({ type: "tab" }, state)).toEqual({ type: "handled" });
    expect(state.inputBuffer).toBe("please /effort");

    typePromptText(state, " h");
    expect(state.autocomplete?.type).toBe("macro");
    expect(state.autocomplete?.matches.map(match => match.name)).toEqual(["high"]);

    expect(handleFocusedKey({ type: "tab" }, state)).toEqual({ type: "handled" });
    expect(state.inputBuffer).toBe("please /effort high");

    clearPrompt(state);
    typePromptText(state, "please /fa");
    expect(state.autocomplete?.type).toBe("macro");
    expect(state.autocomplete?.matches.map(match => match.name)).toContain("/fast");

    expect(handleFocusedKey({ type: "tab" }, state)).toEqual({ type: "handled" });
    expect(state.inputBuffer).toBe("please /fast");

    typePromptText(state, " o");
    expect(state.autocomplete?.type).toBe("macro");
    expect(state.autocomplete?.matches.map(match => match.name)).toEqual(["on", "off"]);
  });

  test("/queue target autocomplete sorts duplicate conversations newest first and includes folders", () => {
    const state = createInitialState();
    state.sidebar.conversations = [
      conversation("older-build", 1, { title: "Build", updatedAt: 10 }),
      conversation("newer-build", 2, { title: "Build", updatedAt: 20, folderId: "folder-build" }),
    ];
    state.sidebar.folders = [folder("folder-build", 1, { name: "Build" })];

    typePromptText(state, "/queue B");

    expect(state.autocomplete?.type).toBe("command");
    expect(state.autocomplete?.matches.map(match => match.name)).toEqual(["Build", "Build", "📁 Build"]);
    expect(state.autocomplete?.matches.map(match => match.desc)).toEqual(["in Build", "in top-level", "1 conversation"]);
  });

  test("/queue target autocomplete replaces the whole multi-word target", () => {
    const state = createInitialState();
    state.sidebar.conversations = [
      conversation("conv-build", 1, { title: "Build the Thing", updatedAt: 10 }),
    ];

    typePromptText(state, "/queue Build t");
    expect(state.autocomplete?.matches.map(match => match.name)).toEqual(["Build the Thing"]);

    expect(handleFocusedKey({ type: "tab" }, state)).toEqual({ type: "handled" });
    expect(state.inputBuffer).toBe("/queue Build the Thing");
  });

  test("/queue counts nested folder matches without walking every chat per folder", () => {
    const state = createInitialState();
    state.sidebar.folders = Array.from({ length: 48 }, (_, i) => folder("f" + i, i, {
      name: "Group " + i, parentId: i % 2 ? "f" + (i - 1) : null,
    }));
    let reads = 0;
    state.sidebar.conversations = state.sidebar.folders.map((group, i) => ({
      ...conversation("chat" + i, i),
      get folderId() { reads++; return group.id; },
    }));

    typePromptText(state, "/queue ");
    const matches = state.autocomplete!.matches;
    expect(matches.find(item => item.name === "📁 Group 0")?.desc).toBe("2 conversations");
    expect(matches.find(item => item.name === "📁 Group 0/Group 1")?.desc).toBe("1 conversation");
    expect(reads).toBeLessThan(5 * state.sidebar.conversations.length);
  });

  test("/queue resolves a shared popup location once per search, including after a rename", () => {
    const state = createInitialState();
    let reads = 0;
    let name = "Build";
    state.sidebar.folders = [{ ...folder("group", 1), get name() { reads++; return name; } }];
    state.sidebar.conversations = Array.from({ length: 200 }, (_, i) =>
      conversation(`chat-${i}`, i, { folderId: "group", title: `Job ${i}` }));
    typePromptText(state, "/queue ");
    expect(state.autocomplete?.matches[0]?.desc).toBe("in Build");
    name = "Review";
    handleFocusedKey({ type: "char", char: "J" }, state);
    expect(state.autocomplete?.matches).toHaveLength(200);
    expect(state.autocomplete?.matches[199]?.desc).toBe("in Review");
    expect(reads).toBeLessThan(20);
  });

  test("/queue target autocomplete can be picked with arrow keys", () => {
    const state = createInitialState();
    state.sidebar.conversations = [
      conversation("conv-alpha", 1, { title: "Alpha", updatedAt: 10 }),
      conversation("conv-beta", 2, { title: "Beta", updatedAt: 20 }),
    ];

    typePromptText(state, "/queue ");
    expect(state.autocomplete?.matches.map(match => match.name)).toEqual(["Beta", "Alpha"]);

    expect(handleFocusedKey({ type: "down" }, state)).toEqual({ type: "handled" });
    expect(state.inputBuffer).toBe("/queue Beta");
    expect(state.autocomplete?.selection).toBe(0);

    expect(handleFocusedKey({ type: "down" }, state)).toEqual({ type: "handled" });
    expect(state.inputBuffer).toBe("/queue Alpha");
    expect(state.autocomplete?.selection).toBe(1);

    expect(handleFocusedKey({ type: "up" }, state)).toEqual({ type: "handled" });
    expect(state.inputBuffer).toBe("/queue Beta");
    expect(state.autocomplete?.selection).toBe(0);
  });

  test("mid-message autocomplete does not offer ordinary slash commands", () => {
    const state = createInitialState();

    // /model is an inline command; /rename is only a standalone command.
    typePromptText(state, "please /ren");

    expect(state.autocomplete).toBeNull();
  });
});

describe("slash autocomplete search", () => {
  function stateWithAnthropic() {
    const state = createInitialState();
    state.providerRegistry = [
      ...structuredClone(providers),
      {
        id: "anthropic",
        label: "Anthropic",
        defaultModel: "claude-opus-5-5",
        allowsCustomModels: false,
        supportsFastMode: false,
        models: [
          {
            id: "claude-opus-5-5",
            label: "Opus 5.5",
            maxContext: 1_000_000,
            supportedEfforts: [{ effort: "high", description: "Deep" }],
            defaultEffort: "high",
            supportsImages: true,
          },
          {
            id: "claude-sonnet-5-5",
            label: "Sonnet 5.5",
            maxContext: 1_000_000,
            supportedEfforts: [{ effort: "high", description: "Deep" }],
            defaultEffort: "high",
            supportsImages: true,
          },
        ],
      },
    ];
    return state;
  }

  test("matches command names anywhere, ranking prefix matches first", () => {
    const state = createInitialState();

    typePromptText(state, "/mod");
    expect(state.autocomplete?.matches.map(match => match.name)).toEqual(["/model", "/default-model"]);

    clearPrompt(state);
    typePromptText(state, "/fault");
    expect(state.autocomplete?.matches.map(match => match.name)).toEqual(["/default-model"]);
  });

  test("searches nested subcommands below a typed command", () => {
    const state = stateWithAnthropic();

    typePromptText(state, "/model opus");
    expect(state.autocomplete?.type).toBe("command");
    expect(state.autocomplete?.matches.map(match => match.name)).toEqual(["anthropic claude-opus-5-5"]);

    expect(handleFocusedKey({ type: "tab" }, state)).toEqual({ type: "handled" });
    expect(state.inputBuffer).toBe("/model anthropic claude-opus-5-5");

    clearPrompt(state);
    typePromptText(state, "/model 5-5");
    expect(state.autocomplete?.matches.map(match => match.name)).toEqual([
      "anthropic claude-opus-5-5",
      "anthropic claude-sonnet-5-5",
    ]);
  });

  test("searches nested subcommands from a partial command name", () => {
    const state = stateWithAnthropic();

    typePromptText(state, "/mod opus");
    expect(state.autocomplete?.matches.map(match => match.name)).toEqual([
      "/model anthropic claude-opus-5-5",
      "/default-model anthropic claude-opus-5-5",
    ]);

    expect(handleFocusedKey({ type: "tab" }, state)).toEqual({ type: "handled" });
    expect(state.inputBuffer).toBe("/model anthropic claude-opus-5-5");
  });

  test("a later word can continue a multi-word argument or skip to a deeper one", () => {
    const state = stateWithAnthropic();

    typePromptText(state, "/model anth sonnet");
    expect(state.autocomplete?.matches.map(match => match.name)).toEqual(["anthropic claude-sonnet-5-5"]);

    clearPrompt(state);
    state.sidebar.conversations = [
      conversation("conv-thing", 1, { title: "Build the Thing", updatedAt: 10 }),
      conversation("conv-stuff", 2, { title: "Build stuff", updatedAt: 20 }),
    ];
    typePromptText(state, "/queue Build t");
    expect(state.autocomplete?.matches.map(match => match.name)).toEqual(["Build the Thing"]);
  });

  test("mid-message model completion offers effort and closes after the last option", () => {
    const state = stateWithAnthropic();

    typePromptText(state, "please /model opus");
    expect(state.autocomplete?.type).toBe("macro");
    expect(state.autocomplete?.matches.map(match => match.name)).toEqual(["anthropic claude-opus-5-5"]);

    expect(handleFocusedKey({ type: "tab" }, state)).toEqual({ type: "handled" });
    expect(state.inputBuffer).toBe("please /model anthropic claude-opus-5-5");

    typePromptText(state, " ");
    expect(state.autocomplete?.matches.map(match => match.name)).toEqual(["high"]);
    typePromptText(state, "high ");
    expect(state.autocomplete).toBeNull();
  });
});

function buildToolToggleState(showToolOutput: boolean) {
  const state = createInitialState();
  state.showTurnWork = true;
  state.cols = 80;
  state.layout.messageAreaHeight = 8;
  state.showToolOutput = showToolOutput;
  state.messages = [{
    role: "assistant",
    blocks: [
      { type: "text", text: "before" },
      { type: "tool_call", toolCallId: "1", toolName: "bash", input: {}, summary: "echo hi" },
      {
        type: "tool_result",
        toolCallId: "1",
        output: Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n"),
        isError: false,
      },
      {
        type: "text",
        text: Array.from({ length: 40 }, (_, i) => `after ${i + 1}`).join("\n"),
      },
    ],
    metadata: null,
  }] as any;
  state.toolRegistry = [{ name: "bash", label: "$", color: "#d19a66" }];
  return state;
}

function topVisibleLine(state: ReturnType<typeof createInitialState>): string {
  const chatWidth = state.cols - (state.sidebar.open ? SIDEBAR_WIDTH : 0);
  const rendered = buildMessageLines(state, chatWidth).lines.map(stripAnsi);
  const viewStart = getViewStartFor(rendered.length, state.layout.messageAreaHeight, state.scrollOffset);
  return rendered[viewStart] ?? "";
}

describe("sidebar toggle scroll preservation", () => {
  test("opening and closing the sidebar preserves the top visible history content", () => {
    const state = createInitialState();
    state.cols = 80;
    state.rows = 24;
    state.layout.messageAreaHeight = 8;
    state.messages = [{
      role: "assistant",
      blocks: [{
        type: "text",
        text: Array.from(
          { length: 50 },
          (_, i) => `distinct history line ${String(i + 1).padStart(2, "0")} with enough text to rewrap when the sidebar opens`,
        ).join("\n"),
      }],
      metadata: null,
    }] as any;

    const initialRender = buildMessageLines(state, state.cols);
    state.historyLines = initialRender.lines;
    state.historyLineAnchors = initialRender.lineAnchors;
    state.layout.totalLines = initialRender.lines.length;
    state.scrollOffset = 12;
    const originalTop = topVisibleLine(state);
    const logicalLine = originalTop.match(/distinct history line \d+/)?.[0];
    expect(logicalLine).toBeDefined();

    expect(handleFocusedKey({ type: "ctrl-s" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.open).toBe(true);
    // The narrower viewport rewraps the row, but its first visible content is
    // still the same logical source line.
    expect(topVisibleLine(state)).toContain(logicalLine!);

    expect(handleFocusedKey({ type: "ctrl-s" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.open).toBe(false);
    expect(topVisibleLine(state)).toBe(originalTop);
  });

  test("a bottom-pinned viewport stays pinned to the bottom", () => {
    const state = createInitialState();
    state.cols = 80;
    state.rows = 24;
    state.layout.messageAreaHeight = 8;
    state.layout.totalLines = 20;
    state.scrollOffset = 0;

    handleFocusedKey({ type: "ctrl-s" }, state);

    expect(state.sidebar.open).toBe(true);
    expect(state.scrollOffset).toBe(0);
  });
});

describe("tool output toggle scroll preservation", () => {
  test("Ctrl+Shift+I preserves the top visible line when expanding hidden tool output", () => {
    const state = buildToolToggleState(false);
    state.scrollOffset = 5;
    state.historyCursor = { row: 29, col: 0 };
    state.historyVisualAnchor = { row: 29, col: 0 };

    expect(topVisibleLine(state)).toBe("  after 28");

    const result = handleFocusedKey({ type: "ctrl-shift-i" }, state);
    layOutFoldedWork(state);

    expect(result).toEqual({ type: "handled" });
    expect(state.showToolOutput).toBe(true);
    expect(topVisibleLine(state)).toBe("  after 28");

    const rendered = buildMessageLines(state, state.cols).lines.map(stripAnsi);
    expect(rendered[state.historyCursor.row]).toBe("  after 28");
    expect(rendered[state.historyVisualAnchor.row]).toBe("  after 28");
    expect(state.layout.totalLines).toBe(rendered.length);
  });

  test("Ctrl+Shift+I preserves the top visible line when collapsing visible tool output", () => {
    const state = buildToolToggleState(true);
    state.scrollOffset = 5;
    state.historyCursor = { row: 49, col: 0 };
    state.historyVisualAnchor = { row: 49, col: 0 };

    expect(topVisibleLine(state)).toBe("  after 28");

    const result = handleFocusedKey({ type: "ctrl-shift-i" }, state);

    expect(result).toEqual({ type: "handled" });
    expect(state.showToolOutput).toBe(false);
    expect(topVisibleLine(state)).toBe("  after 28");

    const rendered = buildMessageLines(state, state.cols).lines.map(stripAnsi);
    expect(rendered[state.historyCursor.row]).toBe("  after 28");
    expect(rendered[state.historyVisualAnchor.row]).toBe("  after 28");
    expect(state.layout.totalLines).toBe(rendered.length);
  });

  test("Ctrl+Shift+I requests only omitted bodies around the viewport before expanding", () => {
    const state = createInitialState();
    state.showTurnWork = true;
    state.convId = "conv-1";
    state.cols = 80;
    state.messages.push({
      role: "assistant",
      blocks: Array.from({ length: 60 }, (_, i) => [
        { type: "tool_call" as const, toolCallId: `call-${i}`, toolName: "bash", input: {}, summary: `echo ${i}` },
        { type: "tool_result" as const, toolCallId: `call-${i}`, toolName: "bash", output: i === 58 ? "loaded" : "", isError: false },
      ]).flat(),
      metadata: null,
    });
    const rendered = buildMessageLines(state, state.cols);
    state.historyLines = rendered.lines;
    state.historyLineAnchors = rendered.lineAnchors;
    state.layout.totalLines = rendered.lines.length;
    state.layout.messageAreaHeight = 10;
    expect(rendered.lines).toHaveLength(60);

    const result = handleFocusedKey({ type: "ctrl-shift-i" }, state);

    // Bottom-pinned rows 50-59 plus one viewport of margin; call-58 is loaded.
    const expected = Array.from({ length: 20 }, (_, i) => `call-${40 + i}`).filter(id => id !== "call-58");
    expect(result).toEqual({ type: "load_tool_outputs", toolCallIds: expected });
    expect(state.showToolOutput).toBe(false);
    expect(state.showToolOutputAfterLoad).toBe(true);

    // A second press cancels the pending expansion instead of queueing another.
    expect(handleFocusedKey({ type: "ctrl-shift-i" }, state)).toEqual({ type: "handled" });
    expect(state.showToolOutputAfterLoad).toBe(false);
    expect(state.showToolOutput).toBe(false);
  });

  test("Ctrl+Shift+I expands immediately when the bodies in view are already loaded", () => {
    const state = buildToolToggleState(false);
    state.convId = "conv-1";
    const rendered = buildMessageLines(state, state.cols);
    state.historyLines = rendered.lines;
    state.historyLineAnchors = rendered.lineAnchors;
    state.layout.totalLines = rendered.lines.length;

    expect(handleFocusedKey({ type: "ctrl-shift-i" }, state)).toEqual({ type: "handled" });
    expect(state.showToolOutput).toBe(true);
  });

  test("tool_outputs_loaded fills outputs and completes the deferred expand", () => {
    const state = buildToolToggleState(false);
    state.convId = "conv-1";
    state.toolOutputsLoading = true;
    state.showToolOutputAfterLoad = true;
    const assistant = state.messages[0];
    if (assistant.role !== "assistant") throw new Error("expected assistant");
    if (assistant.blocks[2].type !== "tool_result") throw new Error("expected tool result");
    assistant.blocks[2].output = "";
    state.scrollOffset = 5;
    state.historyCursor = { row: 29, col: 0 };
    state.historyVisualAnchor = { row: 29, col: 0 };

    handleEvent({
      type: "tool_outputs_loaded",
      convId: "conv-1",
      outputs: [{ toolCallId: "1", output: Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n") }],
    }, state, { unsubscribe() {}, subscribe() {}, sendMessage() {}, setSystemInstructions() {}, loadToolOutputs() {} });

    expect(state.showToolOutput).toBe(true);
    expect(state.toolOutputsLoading).toBe(false);
    expect(state.showToolOutputAfterLoad).toBe(false);
    expect(topVisibleLine(state)).toBe("  after 28");
    if (assistant.blocks[2].type !== "tool_result") throw new Error("expected tool result");
    expect(assistant.blocks[2].output).toContain("line 20");
  });

  test("ignores a late tool-output response from a conversation that is no longer open", () => {
    const state = createInitialState();
    state.convId = "conv-2";
    state.toolOutputsLoading = true;
    state.showToolOutputAfterLoad = true;

    handleEvent({
      type: "tool_outputs_loaded",
      convId: "conv-1",
      outputs: [{ toolCallId: "old-call", output: "old output" }],
    }, state, { unsubscribe() {}, subscribe() {}, sendMessage() {}, setSystemInstructions() {}, loadToolOutputs() {} });

    expect(state.toolOutputsLoading).toBe(true);
    expect(state.showToolOutputAfterLoad).toBe(true);
    expect(state.showToolOutput).toBe(false);
  });

  test("a rejected fetch releases Ctrl+Shift+I instead of leaving it waiting forever", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.toolOutputsLoading = true;
    state.toolOutputsRequestId = "tool_outputs_7";
    state.showToolOutputAfterLoad = true;
    const pendingAI = createPendingAI(Date.now(), state.model);
    state.pendingAI = pendingAI;

    handleEvent({
      type: "error",
      reqId: "tool_outputs_7",
      convId: "conv-1",
      message: "Could not load verified archive output: blob checksum mismatch",
    }, state, { unsubscribe() {}, subscribe() {}, sendMessage() {}, setSystemInstructions() {}, loadToolOutputs() {} });

    expect(state.toolOutputsLoading).toBe(false);
    expect(state.toolOutputsRequestId).toBeNull();
    expect(state.showToolOutputAfterLoad).toBe(false);
    expect(state.showToolOutput).toBe(false);
    // The failure belongs to the fetch, not to the turn awaiting its first block.
    expect(state.pendingAI).toBe(pendingAI);
  });

  test("a superseded response fills bodies but leaves the newer request in flight", () => {
    const state = buildToolToggleState(false);
    state.convId = "conv-1";
    requestToolOutputs(state, { loadToolOutputs: () => "tool_outputs_8" }, ["1"]);
    requestToolOutputs(state, { loadToolOutputs: () => "tool_outputs_9" }, ["1"]);
    state.showToolOutputAfterLoad = true;
    const assistant = state.messages[0];
    if (assistant.role !== "assistant" || assistant.blocks[2].type !== "tool_result") throw new Error("expected tool result");
    assistant.blocks[2].output = "";

    handleEvent({
      type: "tool_outputs_loaded",
      reqId: "tool_outputs_8",
      convId: "conv-1",
      outputs: [{ toolCallId: "1", output: "stale but valid" }],
    }, state, { unsubscribe() {}, subscribe() {}, sendMessage() {}, setSystemInstructions() {}, loadToolOutputs() {} });

    expect(assistant.blocks[2].output).toBe("stale but valid");
    expect(state.toolOutputsLoading).toBe(true);
    expect(state.showToolOutputAfterLoad).toBe(true);
    expect(state.showToolOutput).toBe(false);
  });
});

describe("sidebar top shortcuts", () => {
  test("Ctrl+3 focuses and opens the third conversation from the top outside prompt typing", () => {
    const state = createInitialState();
    state.chatFocus = "history";
    state.vim.mode = "normal";
    state.sidebar.conversations = [
      conversation("conv-1", 1),
      conversation("conv-2", 2),
      conversation("conv-3", 3),
      conversation("conv-4", 4),
    ];

    const result = handleFocusedKey({ type: "f16" }, state);

    expect(result).toEqual({ type: "load_conversation", convId: "conv-3" });
    expect(state.sidebar.open).toBe(true);
    expect(state.panelFocus).toBe("sidebar");
    expect(state.sidebar.selectedIndex).toBe(2);
    expect(state.sidebar.selectedId).toBe("conv-3");
    expect(state.sidebar.previousEnteredId).toBeNull();
  });

  test("Ctrl+- focuses the previously entered conversation, not the last hovered one", () => {
    const state = createInitialState();
    state.chatFocus = "history";
    state.vim.mode = "normal";
    state.convId = "conv-1";
    state.sidebar.previousEnteredId = "conv-2";
    state.sidebar.conversations = [
      conversation("conv-1", 1),
      conversation("conv-2", 2),
      conversation("conv-3", 3),
      conversation("conv-4", 4),
    ];

    expect(handleFocusedKey({ type: "f16" }, state)).toEqual({ type: "load_conversation", convId: "conv-3" });
    const result = handleFocusedKey({ type: "f24" }, state);

    expect(result).toEqual({ type: "load_conversation", convId: "conv-2" });
    expect(state.sidebar.selectedIndex).toBe(1);
    expect(state.sidebar.selectedId).toBe("conv-2");
    expect(state.sidebar.previousEnteredId).toBe("conv-2");
  });

  test("conversation_loaded remembers the previously entered chat", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.sidebar.conversations = [
      conversation("conv-1", 1),
      conversation("conv-2", 2),
    ];

    handleEvent({
      type: "conversation_loaded",
      convId: "conv-2",
      provider: "openai",
      model: "gpt-5.4",
      effort: "high",
      fastMode: false,
      entries: [],
      contextTokens: null,
      toolOutputsIncluded: false,
    }, state, { unsubscribe() {}, subscribe() {}, sendMessage() {}, setSystemInstructions() {}, loadToolOutputs() {} } as never);

    expect(state.convId).toBe("conv-2");
    expect(state.sidebar.previousEnteredId).toBe("conv-1");
  });

  test("same-conversation reload preserves the sidebar folder being browsed", () => {
    const state = createInitialState();
    state.convId = "conv-active";
    state.sidebar.currentFolderId = null;
    state.sidebar.folders = [folder("folder-project", 1)];
    state.sidebar.conversations = [
      conversation("conv-root", 1),
      conversation("conv-active", 2, { folderId: "folder-project" }),
    ];
    state.sidebar.selectedItem = { type: "folder", id: "folder-project" };

    handleEvent({
      type: "conversation_loaded",
      convId: "conv-active",
      provider: "openai",
      model: "gpt-5.4",
      effort: "high",
      fastMode: false,
      entries: [],
      contextTokens: null,
      toolOutputsIncluded: false,
    }, state, { unsubscribe() {}, subscribe() {}, sendMessage() {}, setSystemInstructions() {}, loadToolOutputs() {} } as never);

    expect(state.convId).toBe("conv-active");
    expect(state.sidebar.currentFolderId).toBeNull();
    expect(state.sidebar.selectedItem).toEqual({ type: "folder", id: "folder-project" });
  });

  test("Ctrl+1 and Ctrl+- still insert symbols while typing in the prompt", () => {
    const state = createInitialState();

    const first = handleFocusedKey({ type: "f14" }, state);
    const second = handleFocusedKey({ type: "f24" }, state);

    expect(first).toEqual({ type: "handled" });
    expect(second).toEqual({ type: "handled" });
    expect(state.inputBuffer).toBe("←—");
    expect(state.cursorPos).toBe(2);
    expect(state.sidebar.open).toBe(false);
    expect(state.panelFocus).toBe("chat");
  });
});

describe("conversation activity shortcuts", () => {
  function activityState() {
    const state = createInitialState();
    state.vim.mode = "normal";
    state.sidebar.folders = [folder("shut", 3)];
    state.sidebar.conversations = [
      conversation("above", 1, { unread: true }),
      conversation("open", 2),
      conversation("hidden", 1, { folderId: "shut", unread: true }),
      conversation("streaming", 4, { streaming: true, unread: true }),
      conversation("below", 5, { unread: true }),
    ];
    state.convId = "open";
    return state;
  }

  test("t / Shift+T open the next finished unread conversation below / above from the history", () => {
    const state = activityState();
    state.chatFocus = "history";

    expect(handleFocusedKey({ type: "char", char: "t" }, state)).toEqual({ type: "load_conversation", convId: "below" });
    expect(state.sidebar.selectedId).toBe("below");
    expect(state.sidebar.open).toBe(false);
    expect(state.panelFocus).toBe("chat");
    expect(state.chatFocus).toBe("history");

    expect(handleFocusedKey({ type: "char", char: "T" }, state)).toEqual({ type: "load_conversation", convId: "above" });
    expect(state.sidebar.selectedId).toBe("above");

    // From the last green row, t wraps to the top.
    state.sidebar.selectedItem = { type: "conversation", id: "below" };
    state.convId = "below";
    expect(handleFocusedKey({ type: "char", char: "t" }, state)).toEqual({ type: "load_conversation", convId: "above" });
  });

  test("t / Shift+T work the same from the sidebar and keep it focused", () => {
    const state = activityState();
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.sidebar.selectedItem = { type: "conversation", id: "open" };

    expect(handleFocusedKey({ type: "char", char: "T" }, state)).toEqual({ type: "load_conversation", convId: "above" });
    expect(state.sidebar.selectedId).toBe("above");
    expect(state.panelFocus).toBe("sidebar");

    // From the first green row, Shift+T wraps to the bottom.
    state.convId = "above";
    expect(handleFocusedKey({ type: "char", char: "T" }, state)).toEqual({ type: "load_conversation", convId: "below" });
    expect(state.panelFocus).toBe("sidebar");
  });

  test("t / Shift+T count from the sidebar cursor, not the open conversation", () => {
    const state = activityState();
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.sidebar.conversations.push(conversation("last", 6, { unread: true }));
    state.sidebar.selectedItem = { type: "conversation", id: "below" };

    expect(handleFocusedKey({ type: "char", char: "t" }, state)).toEqual({ type: "load_conversation", convId: "last" });
    state.sidebar.selectedItem = { type: "conversation", id: "below" };
    expect(handleFocusedKey({ type: "char", char: "T" }, state)).toEqual({ type: "load_conversation", convId: "above" });
  });

  test("Shift+T is T both as plain text and as a kitty key report with its text", () => {
    for (const raw of ["T", "\x1b[116;2;84u"]) {
      const state = activityState();
      state.chatFocus = "history";
      const [key] = parseInput(raw) as KeyEvent[];
      expect(handleFocusedKey(key, state)).toEqual({ type: "load_conversation", convId: "above" });
    }
  });

  test("with no other green conversation, t does nothing", () => {
    const state = createInitialState();
    state.vim.mode = "normal";
    state.chatFocus = "history";
    state.sidebar.conversations = [conversation("open", 1, { unread: true }), conversation("idle", 2)];
    state.convId = "open";
    state.sidebar.selectedItem = { type: "conversation", id: "idle" };

    expect(handleFocusedKey({ type: "char", char: "t" }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "char", char: "T" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.selectedItem).toEqual({ type: "conversation", id: "idle" });
  });

  test("the prompt still takes t as a till motion after an operator", () => {
    const state = activityState();
    state.chatFocus = "prompt";
    state.inputBuffer = "abc,def";
    state.cursorPos = 0;

    for (const char of ["d", "t", ","]) {
      expect(handleFocusedKey({ type: "char", char }, state)).toEqual({ type: "handled" });
    }
    expect(state.inputBuffer).toBe(",def");
    expect(state.sidebar.selectedId).not.toBe("below");
  });

  test("t and Shift+T remain text input in insert mode", () => {
    const state = createInitialState();
    state.sidebar.conversations = [
      conversation("completed", 1, { unread: true, updatedAt: 100 }),
      conversation("streaming", 2, { streaming: true, updatedAt: 200 }),
    ];

    expect(handleFocusedKey({ type: "char", char: "t" }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "char", char: "T" }, state)).toEqual({ type: "handled" });

    expect(state.inputBuffer).toBe("tT");
    expect(state.sidebar.open).toBe(false);
    expect(state.panelFocus).toBe("chat");
  });
});

describe("sidebar folders", () => {
  test("visual f opens a create-folder prompt for the selected conversations", () => {
    const state = createInitialState();
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    state.sidebar.conversations = [
      conversation("conv-a", 1),
      conversation("conv-b", 2),
      conversation("conv-c", 3),
    ];
    state.sidebar.selectedItem = { type: "conversation", id: "conv-a" };
    state.sidebar.selectedId = "conv-a";
    state.sidebar.selectedIndex = 0;

    expect(handleFocusedKey({ type: "char", char: "v" }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "char", char: "j" }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "char", char: "f" }, state)).toEqual({ type: "handled" });
    for (const ch of "Project") expect(handleFocusedKey({ type: "char", char: ch }, state)).toEqual({ type: "handled" });

    expect(handleFocusedKey({ type: "enter" }, state)).toEqual({
      type: "create_folder",
      name: "Project",
      parentId: null,
      items: [
        { type: "conversation", id: "conv-a" },
        { type: "conversation", id: "conv-b" },
      ],
    });
    expect(state.sidebar.visualAnchor).toBeNull();
  });

  test("a folder made without a selection goes below the row under the cursor", () => {
    const state = createInitialState();
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    state.sidebar.conversations = [conversation("conv-a", 1), conversation("conv-b", 2)];
    state.sidebar.selectedItem = { type: "conversation", id: "conv-b" };
    for (const char of "fNew") handleFocusedKey({ type: "char", char }, state);
    expect(handleFocusedKey({ type: "enter" }, state)).toEqual({
      type: "create_folder", name: "New", parentId: null, items: [], after: { type: "conversation", id: "conv-b" },
    });
  });

  test("creating a folder does not move the sidebar into that new folder", () => {
    const state = createInitialState();
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    state.sidebar.conversations = [
      conversation("conv-a", 1),
      conversation("conv-b", 2),
    ];
    state.sidebar.selectedItem = { type: "conversation", id: "conv-a" };
    state.sidebar.selectedId = "conv-a";
    state.sidebar.selectedIndex = 0;

    expect(handleFocusedKey({ type: "char", char: "v" }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "char", char: "j" }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "char", char: "f" }, state)).toEqual({ type: "handled" });
    for (const ch of "Project") expect(handleFocusedKey({ type: "char", char: ch }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "enter" }, state).type).toBe("create_folder");

    // Daemon response after folder creation: selected conversations now belong
    // to the new folder, but the current sidebar folder should remain root.
    handleEvent({
      type: "conversation_moved",
      folders: [{ id: "folder-project", name: "Project", parentId: null, createdAt: 3, updatedAt: 3, pinned: false, sortOrder: 1 }],
      conversations: [
        conversation("top", 0),
        conversation("conv-a", 1, { folderId: "folder-project" }),
        conversation("conv-b", 2, { folderId: "folder-project" }),
      ],
    }, state, { unsubscribe() {}, subscribe() {}, sendMessage() {}, setSystemInstructions() {}, loadToolOutputs() {} });

    expect(state.sidebar.currentFolderId).toBeNull();
    expect(buildDisplayRows(state.sidebar).some(row => row.item?.type === "folder" && row.item.id === "folder-project")).toBe(true);
    const selected = state.sidebar.selectedItem as { type: string; id?: string } | null;
    expect(selected).toEqual({ type: "folder", id: "folder-project" });
  });

  test("removing the selected conversation keeps the cursor near the old row", () => {
    const state = createInitialState();
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    state.sidebar.conversations = [
      conversation("top", 0),
      conversation("source", 1),
      conversation("clone", 2),
      conversation("bottom", 3),
    ];
    state.sidebar.selectedItem = { type: "conversation", id: "clone" };
    state.sidebar.selectedId = "clone";
    state.sidebar.selectedIndex = 2;

    handleEvent({ type: "conversation_deleted", convId: "clone" }, state, { unsubscribe() {}, subscribe() {}, sendMessage() {}, setSystemInstructions() {}, loadToolOutputs() {} });

    expect(state.sidebar.selectedItem as { type: string; id?: string } | null).toEqual({ type: "conversation", id: "bottom" });
  });

  test("removing the selected folder moves the cursor to the row that was below it", () => {
    const state = createInitialState();
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    state.sidebar.folders = [folder("folder-project", 1)];
    state.sidebar.conversations = [conversation("top", 0), conversation("bottom", 2)];
    state.sidebar.selectedItem = { type: "folder", id: "folder-project" };

    handleEvent({
      type: "conversation_moved",
      folders: [],
      conversations: [conversation("top", 0), conversation("bottom", 2)],
    }, state, { unsubscribe() {}, subscribe() {}, sendMessage() {}, setSystemInstructions() {}, loadToolOutputs() {} });

    expect(state.sidebar.selectedItem as { type: string; id?: string } | null).toEqual({ type: "conversation", id: "bottom" });
  });

  test("pinned folders render without a separate pinned marker", () => {
    const state = createInitialState();
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    state.sidebar.folders = [{ id: "folder-work", name: "Work", parentId: null, createdAt: 1, updatedAt: 1, pinned: true, sortOrder: 1 }];
    state.sidebar.selectedItem = { type: "folder", id: "folder-work" };

    const rendered = stripAnsi(renderSidebar(state.sidebar, 8, true, null).join("\n"));
    expect(rendered).toContain("📁 Work/ 0");
    expect(rendered).not.toContain("◆");
  });

  test("folder rename prompt starts empty instead of autofilling the current name", () => {
    const state = createInitialState();
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    state.sidebar.folders = [{ id: "folder-work", name: "Work", parentId: null, createdAt: 1, updatedAt: 1, pinned: false, sortOrder: 1 }];
    state.sidebar.selectedItem = { type: "folder", id: "folder-work" };

    expect(handleFocusedKey({ type: "char", char: "r" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.prompt).toMatchObject({ purpose: "rename_folder", input: "", cursorPos: 0, folderId: "folder-work" });
    expect(stripAnsi(renderSidebar(state.sidebar, 8, true, null).join("\n"))).toContain("Rename: name");

    for (const ch of "Projects") expect(handleFocusedKey({ type: "char", char: ch }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "enter" }, state)).toEqual({ type: "rename_folder", folderId: "folder-work", name: "Projects" });
  });

  test("move prompt autocompletes folder names with the promptline-style popup", () => {
    const state = createInitialState();
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    state.sidebar.folders = [
      { id: "folder-archive", name: "Archive", parentId: null, createdAt: 1, updatedAt: 1, pinned: false, sortOrder: 1 },
      { id: "folder-work", name: "Work", parentId: null, createdAt: 2, updatedAt: 2, pinned: false, sortOrder: 2 },
    ];
    state.sidebar.conversations = [conversation("conv-a", 3)];
    state.sidebar.selectedItem = { type: "conversation", id: "conv-a" };
    state.sidebar.selectedId = "conv-a";
    state.sidebar.selectedIndex = 0;

    expect(handleFocusedKey({ type: "char", char: "F" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.prompt?.autocomplete?.matches.map(match => match.name)).toContain("Work");
    const renderedPrompt = stripAnsi(renderSidebar(state.sidebar, 10, true, null).join("\n"));
    expect(renderedPrompt).toContain("root folder");
    expect(renderedPrompt).toContain("top-level");
    expect(renderedPrompt).not.toContain("top-level folder");
    expect(renderedPrompt).toContain("Move: folder");

    expect(handleFocusedKey({ type: "char", char: "W" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.prompt?.autocomplete?.matches.map(match => match.name)).toEqual(["Work"]);
    expect(handleFocusedKey({ type: "tab" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.prompt?.input).toBe("Work");

    expect(handleFocusedKey({ type: "enter" }, state)).toEqual({
      type: "move_sidebar_items",
      reqId: expect.any(String),
      items: [{ type: "conversation", id: "conv-a" }],
      parentId: "folder-work",
      before: undefined,
    });
  });

  test("move prompt autocompletes nested folder paths and Enter resolves them", () => {
    const state = createInitialState();
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    state.sidebar.folders = [
      { id: "folder-work", name: "Work", parentId: null, createdAt: 1, updatedAt: 1, pinned: false, sortOrder: 1 },
      { id: "folder-clients", name: "Clients", parentId: "folder-work", createdAt: 2, updatedAt: 2, pinned: false, sortOrder: 2 },
    ];
    state.sidebar.conversations = [conversation("conv-a", 3)];
    state.sidebar.selectedItem = { type: "conversation", id: "conv-a" };
    state.sidebar.selectedId = "conv-a";
    state.sidebar.selectedIndex = 0;

    expect(handleFocusedKey({ type: "char", char: "F" }, state)).toEqual({ type: "handled" });
    for (const ch of "Cli") expect(handleFocusedKey({ type: "char", char: ch }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.prompt?.autocomplete?.matches.map(match => match.name)).toEqual(["Work/Clients"]);
    expect(handleFocusedKey({ type: "tab" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.prompt?.input).toBe("Work/Clients");

    expect(handleFocusedKey({ type: "enter" }, state)).toEqual({
      type: "move_sidebar_items",
      reqId: expect.any(String),
      items: [{ type: "conversation", id: "conv-a" }],
      parentId: "folder-clients",
      before: undefined,
    });
  });

  test("move prompt prioritizes the current folder's subfolders", () => {
    const state = createInitialState();
    state.sidebar.folderView = "navigate";
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    state.sidebar.currentFolderId = "folder-work";
    state.sidebar.folders = [
      { id: "folder-archive", name: "Archive", parentId: null, createdAt: 1, updatedAt: 1, pinned: false, sortOrder: 1 },
      { id: "folder-work", name: "Work", parentId: null, createdAt: 2, updatedAt: 2, pinned: false, sortOrder: 2 },
      { id: "folder-clients", name: "Clients", parentId: "folder-work", createdAt: 3, updatedAt: 3, pinned: false, sortOrder: 3 },
      { id: "folder-projects", name: "Projects", parentId: "folder-work", createdAt: 4, updatedAt: 4, pinned: false, sortOrder: 4 },
    ];
    state.sidebar.conversations = [conversation("conv-a", 5, { folderId: "folder-work" })];
    state.sidebar.selectedItem = { type: "conversation", id: "conv-a" };
    state.sidebar.selectedId = "conv-a";
    state.sidebar.selectedIndex = 0;

    expect(handleFocusedKey({ type: "char", char: "F" }, state)).toEqual({ type: "handled" });
    const matches = state.sidebar.prompt?.autocomplete?.matches.map(match => match.name) ?? [];
    expect(matches.slice(0, 4)).toEqual([
      "/",
      "..",
      "Work/Clients",
      "Work/Projects",
    ]);
    expect(matches).not.toContain("Work");

    expect(handleFocusedKey({ type: "tab" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.prompt?.input).toBe("/");
  });

  test("move prompt prioritizes top-level matches over same-named nested folders from the root", () => {
    const state = createInitialState();
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    state.sidebar.folders = [
      { id: "folder-alpha", name: "Alpha", parentId: null, createdAt: 1, updatedAt: 1, pinned: false, sortOrder: 1 },
      { id: "folder-alpha-done", name: "Done", parentId: "folder-alpha", createdAt: 2, updatedAt: 2, pinned: false, sortOrder: 2 },
      { id: "folder-beta", name: "Beta", parentId: null, createdAt: 3, updatedAt: 3, pinned: false, sortOrder: 3 },
      { id: "folder-beta-done", name: "Done", parentId: "folder-beta", createdAt: 4, updatedAt: 4, pinned: false, sortOrder: 4 },
      { id: "folder-done", name: "Done", parentId: null, createdAt: 5, updatedAt: 5, pinned: false, sortOrder: 5 },
    ];
    state.sidebar.conversations = [conversation("conv-a", 6)];
    state.sidebar.selectedItem = { type: "conversation", id: "conv-a" };
    state.sidebar.selectedId = "conv-a";
    state.sidebar.selectedIndex = 0;

    expect(handleFocusedKey({ type: "char", char: "F" }, state)).toEqual({ type: "handled" });
    for (const ch of "Done") expect(handleFocusedKey({ type: "char", char: ch }, state)).toEqual({ type: "handled" });

    expect(state.sidebar.prompt?.autocomplete?.matches.map(match => match.name)).toEqual([
      "Done",
      "Alpha/Done",
      "Beta/Done",
    ]);
  });

  test("moving a conversation with F updates its folder and nearby focus optimistically", () => {
    const state = createInitialState();
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    state.sidebar.folders = [{ id: "folder-work", name: "Work", parentId: null, createdAt: 3, updatedAt: 3, pinned: false, sortOrder: 3 }];
    state.sidebar.conversations = [conversation("top", 0), conversation("conv-a", 1), conversation("conv-b", 2)];
    state.sidebar.selectedItem = { type: "conversation", id: "conv-a" };
    state.sidebar.selectedId = "conv-a";
    state.sidebar.selectedIndex = 1;

    expect(handleFocusedKey({ type: "char", char: "F" }, state)).toEqual({ type: "handled" });
    for (const ch of "Work") expect(handleFocusedKey({ type: "char", char: ch }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "enter" }, state)).toEqual({
      type: "move_sidebar_items",
      reqId: expect.any(String),
      items: [{ type: "conversation", id: "conv-a" }],
      parentId: "folder-work",
    });
    expect(state.sidebar.conversations.find(conversation => conversation.id === "conv-a")?.folderId).toBe("folder-work");
    expect(state.sidebar.pendingFocusItem).toBeNull();
    expect(state.sidebar.selectedItem as { type: string; id?: string } | null).toEqual({ type: "conversation", id: "conv-b" });

    handleEvent({
      type: "sidebar_state_patched",
      conversations: [conversation("conv-a", 1, { folderId: "folder-work" })],
    }, state, { unsubscribe() {}, subscribe() {}, sendMessage() {}, setSystemInstructions() {}, loadToolOutputs() {} });

    expect(state.sidebar.currentFolderId).toBeNull();
    expect(state.sidebar.conversations.find(conversation => conversation.id === "conv-a")?.sortOrder).toBe(1);
    expect(state.sidebar.selectedItem as { type: string; id?: string } | null).toEqual({ type: "conversation", id: "conv-b" });
  });

  test("moving a folder with F updates its parent before the daemon responds", () => {
    const state = createInitialState();
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    state.sidebar.folders = [
      { id: "folder-archive", name: "Archive", parentId: null, createdAt: 1, updatedAt: 1, pinned: false, sortOrder: 0 },
      { id: "folder-project", name: "Project", parentId: null, createdAt: 2, updatedAt: 2, pinned: true, sortOrder: 1 },
    ];
    state.sidebar.conversations = [conversation("below", 2)];
    state.sidebar.selectedItem = { type: "folder", id: "folder-project" };

    expect(handleFocusedKey({ type: "char", char: "F" }, state)).toEqual({ type: "handled" });
    for (const ch of "Archive") expect(handleFocusedKey({ type: "char", char: ch }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "enter" }, state)).toEqual({
      type: "move_sidebar_items",
      reqId: expect.any(String),
      items: [{ type: "folder", id: "folder-project" }],
      parentId: "folder-archive",
      before: undefined,
    });

    expect(state.sidebar.folders.find(folder => folder.id === "folder-project")).toMatchObject({
      parentId: "folder-archive",
      pinned: false,
    });
    expect(state.sidebar.selectedItem).toEqual({ type: "folder", id: "folder-archive" });
  });

  test("an authoritative list rolls back an optimistic F move that the daemon could not apply", () => {
    const state = createInitialState();
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    const archive = folder("folder-archive", 0, { name: "Archive", createdAt: 1, updatedAt: 1 });
    const project = folder("folder-project", 1, { name: "Project", createdAt: 2, updatedAt: 2 });
    state.sidebar.folders = [archive, project];
    state.sidebar.selectedItem = { type: "folder", id: "folder-project" };

    handleFocusedKey({ type: "char", char: "F" }, state);
    for (const ch of "Archive") handleFocusedKey({ type: "char", char: ch }, state);
    const moved = handleFocusedKey({ type: "enter" }, state);
    expect(project.parentId).toBe("folder-archive");

    handleEvent({
      type: "conversations_list",
      reqId: moved.type === "move_sidebar_items" ? moved.reqId : undefined,
      conversations: [],
      folders: [
        { ...archive },
        { ...project, parentId: null, sortOrder: 1, updatedAt: 2 },
      ],
    }, state, { unsubscribe() {}, subscribe() {}, sendMessage() {}, setSystemInstructions() {}, loadToolOutputs() {} });

    expect(state.sidebar.folders.find(folder => folder.id === "folder-project")?.parentId).toBeNull();
  });

  test("moving a conversation out requests insertion immediately before the source folder", () => {
    const state = createInitialState();
    state.sidebar.folderView = "navigate";
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    state.sidebar.currentFolderId = "folder-work";
    state.sidebar.folders = [{ id: "folder-work", name: "Work", parentId: null, createdAt: 1, updatedAt: 1, pinned: false, sortOrder: 2 }];
    state.sidebar.conversations = [conversation("conv-a", 1, { folderId: "folder-work" })];
    state.sidebar.selectedItem = { type: "conversation", id: "conv-a" };
    state.sidebar.selectedId = "conv-a";
    state.sidebar.selectedIndex = 0;

    expect(handleFocusedKey({ type: "char", char: "o" }, state)).toEqual({
      type: "move_sidebar_items",
      reqId: expect.any(String),
      items: [{ type: "conversation", id: "conv-a" }],
      parentId: null,
      before: { type: "folder", id: "folder-work" },
    });
  });

  test("move prompt .. inserts immediately before the folder being moved out of", () => {
    const state = createInitialState();
    state.sidebar.folderView = "navigate";
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    state.sidebar.currentFolderId = "folder-clients";
    state.sidebar.folders = [
      { id: "folder-work", name: "Work", parentId: null, createdAt: 1, updatedAt: 1, pinned: false, sortOrder: 1 },
      { id: "folder-clients", name: "Clients", parentId: "folder-work", createdAt: 2, updatedAt: 2, pinned: false, sortOrder: 2 },
    ];
    state.sidebar.conversations = [conversation("conv-a", 1, { folderId: "folder-clients" })];
    state.sidebar.selectedItem = { type: "conversation", id: "conv-a" };
    state.sidebar.selectedId = "conv-a";
    state.sidebar.selectedIndex = 0;

    expect(handleFocusedKey({ type: "char", char: "F" }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "char", char: "." }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "char", char: "." }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "enter" }, state)).toEqual({
      type: "move_sidebar_items",
      reqId: expect.any(String),
      items: [{ type: "conversation", id: "conv-a" }],
      parentId: "folder-work",
      before: { type: "folder", id: "folder-clients" },
    });
  });

  test("move prompt / inserts immediately before the top-level source folder", () => {
    const state = createInitialState();
    state.sidebar.folderView = "navigate";
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    state.sidebar.currentFolderId = "folder-clients";
    state.sidebar.folders = [
      { id: "folder-work", name: "Work", parentId: null, createdAt: 1, updatedAt: 1, pinned: false, sortOrder: 1 },
      { id: "folder-clients", name: "Clients", parentId: "folder-work", createdAt: 2, updatedAt: 2, pinned: false, sortOrder: 2 },
    ];
    state.sidebar.conversations = [conversation("conv-a", 1, { folderId: "folder-clients" })];
    state.sidebar.selectedItem = { type: "conversation", id: "conv-a" };
    state.sidebar.selectedId = "conv-a";
    state.sidebar.selectedIndex = 0;

    expect(handleFocusedKey({ type: "char", char: "F" }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "char", char: "/" }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "enter" }, state)).toEqual({
      type: "move_sidebar_items",
      reqId: expect.any(String),
      items: [{ type: "conversation", id: "conv-a" }],
      parentId: null,
      before: { type: "folder", id: "folder-work" },
    });
  });

  test("visual e moves the selected sidebar block up", () => {
    const state = createInitialState();
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    state.sidebar.conversations = [
      conversation("conv-a", 1),
      conversation("conv-b", 2),
      conversation("conv-c", 3),
      conversation("conv-d", 4),
    ];
    state.sidebar.selectedItem = { type: "conversation", id: "conv-b" };
    state.sidebar.selectedId = "conv-b";
    state.sidebar.selectedIndex = 1;

    expect(handleFocusedKey({ type: "char", char: "v" }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "char", char: "j" }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "char", char: "e" }, state)).toEqual({
      type: "move_sidebar_items",
      reqId: expect.any(String),
      items: [
        { type: "conversation", id: "conv-b" },
        { type: "conversation", id: "conv-c" },
      ],
      parentId: null,
      before: { type: "conversation", id: "conv-a" },
      preservePinned: true,
    });
    expect(state.sidebar.visualAnchor).toEqual({ type: "conversation", id: "conv-b" });
  });

  test("visual Shift+E moves the selected sidebar block down", () => {
    const state = createInitialState();
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    state.sidebar.conversations = [
      conversation("conv-a", 1),
      conversation("conv-b", 2),
      conversation("conv-c", 3),
      conversation("conv-d", 4),
      conversation("conv-e", 5),
    ];
    state.sidebar.selectedItem = { type: "conversation", id: "conv-b" };
    state.sidebar.selectedId = "conv-b";
    state.sidebar.selectedIndex = 1;

    expect(handleFocusedKey({ type: "char", char: "v" }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "char", char: "j" }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "char", char: "E" }, state)).toEqual({
      type: "move_sidebar_items",
      reqId: expect.any(String),
      items: [
        { type: "conversation", id: "conv-b" },
        { type: "conversation", id: "conv-c" },
      ],
      parentId: null,
      before: { type: "conversation", id: "conv-e" },
      preservePinned: true,
      placement: undefined,
    });
  });

  test("visual Shift+E can move the selected sidebar block to the bottom", () => {
    const state = createInitialState();
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    state.sidebar.conversations = [
      conversation("conv-a", 1),
      conversation("conv-b", 2),
      conversation("conv-c", 3),
      conversation("conv-d", 4),
      conversation("conv-e", 5),
    ];
    state.sidebar.selectedItem = { type: "conversation", id: "conv-c" };
    state.sidebar.selectedId = "conv-c";
    state.sidebar.selectedIndex = 2;

    expect(handleFocusedKey({ type: "char", char: "v" }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "char", char: "j" }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "char", char: "E" }, state)).toEqual({
      type: "move_sidebar_items",
      reqId: expect.any(String),
      items: [
        { type: "conversation", id: "conv-c" },
        { type: "conversation", id: "conv-d" },
      ],
      parentId: null,
      before: undefined,
      preservePinned: true,
      placement: "bottom",
    });
  });

  test("pending visual dd renders all selected conversations as delete-pending", () => {
    const state = createInitialState();
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    state.sidebar.conversations = [
      conversation("conv-a", 1),
      conversation("conv-b", 2),
      conversation("conv-c", 3),
    ];
    state.sidebar.selectedItem = { type: "conversation", id: "conv-a" };
    state.sidebar.selectedId = "conv-a";
    state.sidebar.selectedIndex = 0;

    expect(handleFocusedKey({ type: "char", char: "v" }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "char", char: "j" }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "char", char: "d" }, state)).toEqual({ type: "handled" });

    const rows = renderSidebar(state.sidebar, 8, true, null);
    const deleteRows = rows.filter(row => row.includes(theme.error));
    expect(deleteRows).toHaveLength(2);
    expect(stripAnsi(deleteRows[0])).toContain("conv-a");
    expect(stripAnsi(deleteRows[1])).toContain("conv-b");
  });

  test("visual dd deletes all selected conversations", () => {
    const state = createInitialState();
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    state.sidebar.conversations = [
      conversation("conv-a", 1),
      conversation("conv-b", 2),
      conversation("conv-c", 3),
    ];
    state.sidebar.selectedItem = { type: "conversation", id: "conv-a" };
    state.sidebar.selectedId = "conv-a";
    state.sidebar.selectedIndex = 0;

    expect(handleFocusedKey({ type: "char", char: "v" }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "char", char: "j" }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "char", char: "d" }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "char", char: "d" }, state)).toEqual({
      type: "delete_conversations",
      convIds: ["conv-a", "conv-b"],
    });
    expect(state.sidebar.conversations.map(c => c.id)).toEqual(["conv-c"]);
    expect(state.sidebar.visualAnchor).toBeNull();
  });

  test("dd on a folder waits for the server update before moving the cursor to the row below", () => {
    const state = createInitialState();
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    state.sidebar.folders = [
      { id: "folder-a", name: "A", parentId: null, createdAt: 1, updatedAt: 1, pinned: false, sortOrder: 1 },
      { id: "folder-b", name: "B", parentId: null, createdAt: 2, updatedAt: 2, pinned: false, sortOrder: 2 },
      { id: "folder-c", name: "C", parentId: null, createdAt: 3, updatedAt: 3, pinned: false, sortOrder: 3 },
    ];
    state.sidebar.selectedItem = { type: "folder", id: "folder-b" };

    expect(handleFocusedKey({ type: "char", char: "d" }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "char", char: "d" }, state)).toEqual({ type: "delete_folder", folderId: "folder-b", mode: "recursive" });
    expect(state.sidebar.selectedItem).toEqual({ type: "folder", id: "folder-b" });

    handleEvent({
      type: "conversation_moved",
      folders: [
        { id: "folder-a", name: "A", parentId: null, createdAt: 1, updatedAt: 1, pinned: false, sortOrder: 1 },
        { id: "folder-c", name: "C", parentId: null, createdAt: 3, updatedAt: 3, pinned: false, sortOrder: 3 },
      ],
      conversations: [],
    }, state, { unsubscribe() {}, subscribe() {}, sendMessage() {}, setSystemInstructions() {}, loadToolOutputs() {} });

    expect(state.sidebar.selectedItem).toEqual({ type: "folder", id: "folder-c" });
  });

  test("dd on a folder recursively deletes children and focuses the next nearby item", () => {
    const state = createInitialState();
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    state.sidebar.folders = [
      { id: "folder-b", name: "B", parentId: null, createdAt: 2, updatedAt: 2, pinned: false, sortOrder: 2 },
      { id: "folder-c", name: "C", parentId: null, createdAt: 3, updatedAt: 3, pinned: false, sortOrder: 3 },
    ];
    state.sidebar.conversations = [conversation("conv-child", 1, { folderId: "folder-b" })];
    state.sidebar.selectedItem = { type: "folder", id: "folder-b" };

    expect(handleFocusedKey({ type: "char", char: "d" }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "char", char: "d" }, state)).toEqual({ type: "delete_folder", folderId: "folder-b", mode: "recursive" });
    expect(state.sidebar.selectedItem).toEqual({ type: "folder", id: "folder-b" });
    expect(state.sidebar.pendingFocusItem).toEqual({ type: "folder", id: "folder-c" });

    handleEvent({
      type: "conversation_moved",
      folders: [{ id: "folder-c", name: "C", parentId: null, createdAt: 3, updatedAt: 3, pinned: false, sortOrder: 3 }],
      conversations: [],
    }, state, { unsubscribe() {}, subscribe() {}, sendMessage() {}, setSystemInstructions() {}, loadToolOutputs() {} });

    expect(state.sidebar.selectedItem as { type: string; id?: string } | null).toEqual({ type: "folder", id: "folder-c" });
    expect(state.sidebar.pendingFocusItem).toBeNull();
  });

  test("x unwraps a folder and focuses the first unwrapped child after the server update", () => {
    const state = createInitialState();
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    state.sidebar.folders = [
      { id: "folder-b", name: "B", parentId: null, createdAt: 2, updatedAt: 2, pinned: false, sortOrder: 2 },
      { id: "folder-c", name: "C", parentId: null, createdAt: 3, updatedAt: 3, pinned: false, sortOrder: 3 },
    ];
    state.sidebar.conversations = [conversation("conv-child", 1, { folderId: "folder-b" })];
    state.sidebar.selectedItem = { type: "folder", id: "folder-b" };

    expect(handleFocusedKey({ type: "char", char: "x" }, state)).toEqual({ type: "delete_folder", folderId: "folder-b", mode: "unwrap" });
    expect(state.sidebar.selectedItem).toEqual({ type: "folder", id: "folder-b" });
    expect(state.sidebar.pendingFocusItem).toEqual({ type: "conversation", id: "conv-child" });

    handleEvent({
      type: "conversation_moved",
      folders: [{ id: "folder-c", name: "C", parentId: null, createdAt: 3, updatedAt: 3, pinned: false, sortOrder: 3 }],
      conversations: [conversation("conv-child", 1)],
    }, state, { unsubscribe() {}, subscribe() {}, sendMessage() {}, setSystemInstructions() {}, loadToolOutputs() {} });

    expect(state.sidebar.selectedItem as { type: string; id?: string } | null).toEqual({ type: "conversation", id: "conv-child" });
    expect(state.sidebar.pendingFocusItem).toBeNull();
  });

  test("sidebar hit testing returns folders as sidebar items", () => {
    const state = createInitialState();
    state.sidebar.folders = [
      { id: "folder-a", name: "A", parentId: null, createdAt: 1, updatedAt: 1, pinned: false, sortOrder: 1 },
    ];
    state.sidebar.conversations = [conversation("conv-a", 2)];

    expect(sidebarHitTest(3, 10, state.sidebar)).toEqual({ type: "folder", id: "folder-a" });
    expect(sidebarHitTest(4, 10, state.sidebar)).toEqual({ type: "conversation", id: "conv-a" });
  });

  test("a durable sleep occupies a single clickable sidebar row", () => {
    const state = createInitialState();
    state.sidebar.conversations = [conversation("sleeping", 1, {
      tasks: [{
        id: "chrono:sleep:long",
        kind: "chrono",
        title: "Sleeping",
        startedAt: 1,
        dueAt: Date.now() + 10 * 60_000,
        chronoMode: "sleep",
      }],
    })];

    expect(sidebarHitTest(3, 10, state.sidebar)).toEqual({ type: "conversation", id: "sleeping" });
    expect(sidebarHitTest(4, 10, state.sidebar)).toBeNull();
  });

  test("l enters a folder and h leaves back to the parent", () => {
    const state = createInitialState();
    state.sidebar.folderView = "navigate";
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    state.sidebar.folders = [{
      id: "folder-1",
      name: "Work",
      parentId: null,
      createdAt: 1,
      updatedAt: 1,
      pinned: false,
      sortOrder: 1,
    }];
    state.sidebar.conversations = [conversation("inside", 1, { folderId: "folder-1" })];
    state.sidebar.selectedItem = { type: "folder", id: "folder-1" };

    expect(handleFocusedKey({ type: "char", char: "l" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.currentFolderId).toBe("folder-1");
    expect(buildDisplayRows(state.sidebar).some(row => row.item?.type === "up")).toBe(true);

    expect(handleFocusedKey({ type: "char", char: "h" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.currentFolderId).toBeNull();
    expect(state.sidebar.selectedItem).toEqual({ type: "folder", id: "folder-1" });
  });
});

describe("sidebar [ ] { } jumps", () => {
  function sidebarFocused(): ReturnType<typeof createInitialState> {
    const state = createInitialState();
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.chatFocus = "history";
    state.vim.mode = "normal";
    return state;
  }

  function selectConversation(state: ReturnType<typeof createInitialState>, id: string): void {
    state.sidebar.selectedItem = { type: "conversation", id };
    state.sidebar.selectedId = id;
    state.sidebar.selectedIndex = state.sidebar.conversations.findIndex(conv => conv.id === id);
  }

  test("] and [ move the cursor between folders, wrapping, and star marks no longer matter", () => {
    const state = sidebarFocused();
    state.sidebar.folders = [folder("alpha", 1), folder("beta", 2)];
    state.sidebar.conversations = [
      { ...conversation("starred", 1), marked: true },
      conversation("plain", 2),
    ];
    selectConversation(state, "plain");
    const folderOrder = buildDisplayRows(state.sidebar)
      .flatMap(row => row.type === "entry" && row.item?.type === "folder" ? [row.item.id] : []);
    expect(folderOrder).toEqual(["alpha", "beta"]);

    expect(handleFocusedKey({ type: "char", char: "]" }, state)).toEqual({ type: "handled" });
    const first = state.sidebar.selectedItem;
    expect(first?.type).toBe("folder");
    expect(handleFocusedKey({ type: "char", char: "]" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.selectedItem?.type).toBe("folder");
    expect(state.sidebar.selectedItem).not.toEqual(first);
    expect(handleFocusedKey({ type: "char", char: "]" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.selectedItem).toEqual(first);
    expect(handleFocusedKey({ type: "char", char: "[" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.selectedItem?.type).toBe("folder");
    expect(state.sidebar.selectedItem).not.toEqual(first);
    expect(state.sidebar.expandedFolderIds.size).toBe(0);
  });

  test("Shift+L and Shift+H move between streaming and waiting conversations without opening them", () => {
    const state = sidebarFocused();
    state.convId = "open";
    state.sidebar.conversations = [
      conversation("open", 1),
      conversation("streaming", 2, { streaming: true }),
      conversation("unread", 3, { unread: true }),
      conversation("gated", 4),
      conversation("idle", 5),
    ];
    state.queuedMessages = [{ convId: "gated", text: "later", timing: "next-turn", source: "global-idle" }];
    selectConversation(state, "open");

    const visited = new Set<string>();
    for (let i = 0; i < 3; i++) {
      expect(handleFocusedKey({ type: "char", char: "L" }, state)).toEqual({ type: "handled" });
      visited.add(state.sidebar.selectedId ?? "");
    }
    expect([...visited].sort()).toEqual(["gated", "streaming"]);
    expect(state.convId).toBe("open");

    const before = state.sidebar.selectedId;
    expect(handleFocusedKey({ type: "char", char: "H" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.selectedId).not.toBe(before);
    expect(["gated", "streaming"]).toContain(state.sidebar.selectedId ?? "");
  });

  test("{ and } leave the sidebar cursor alone", () => {
    const state = sidebarFocused();
    state.sidebar.conversations = [conversation("a", 1), conversation("b", 2, { streaming: true })];
    selectConversation(state, "a");
    handleFocusedKey({ type: "char", char: "}" }, state);
    handleFocusedKey({ type: "char", char: "{" }, state);
    expect(state.sidebar.selectedId).toBe("a");
    expect(state.panelFocus).toBe("sidebar");
  });

  test("Shift+L does nothing when no other conversation streams or waits", () => {
    const state = sidebarFocused();
    state.sidebar.conversations = [conversation("a", 1), conversation("b", 2, { unread: true })];
    selectConversation(state, "a");
    expect(handleFocusedKey({ type: "char", char: "L" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.selectedId).toBe("a");
    expect(handleFocusedKey({ type: "char", char: "H" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.selectedId).toBe("a");
  });
});

function selectedSidebarScreenPosition(state: ReturnType<typeof createInitialState>): number {
  const rows = buildDisplayRows(state.sidebar);
  const selectedDisplayRow = rows.findIndex((row) => row.type === "entry" && row.convIdx === state.sidebar.selectedIndex);
  return selectedDisplayRow - state.sidebar.scrollOffset;
}

describe("sidebar Ctrl scrolling", () => {
  function setupSidebarScrollState() {
    const state = createInitialState();
    state.rows = 8;
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.chatFocus = "history";
    state.vim.mode = "normal";
    state.layout.totalLines = 100;
    state.layout.messageAreaHeight = 10;
    state.scrollOffset = 7;
    state.sidebar.conversations = Array.from({ length: 12 }, (_, i) => conversation(`conv-${i + 1}`, i + 1));
    state.sidebar.selectedIndex = 4;
    state.sidebar.selectedId = "conv-5";
    return state;
  }

  test("the sidebar wheel scrolls past either selection edge without opening a chat", () => {
    const state = setupSidebarScrollState();
    state.convId = "conv-1";
    state.mouseCursor = "hand";
    const sidebar = state.sidebar;
    sidebar.selectedItem = { type: "conversation", id: "conv-5" };
    sidebar.pendingDeleteId = sidebar.selectedId;
    sidebar.pendingDeleteItem = sidebar.selectedItem;
    const press = (button: number) => handleMouseEvent({
      type: "mouse", action: "press", button, col: 5, row: 5, shift: false, ctrl: false, meta: false,
    }, state);
    const wheel = (button: number, count: number) => {
      for (let i = 0; i < count; i++) {
        expect(press(button)).toEqual({ type: "handled" });
        renderSidebar(sidebar, state.rows, true, state.convId);
      }
    };
    wheel(65, 4);
    expect(sidebar.selectedId).toBe("conv-5");
    wheel(65, 4);
    expect(sidebar.scrollOffset).toBe(6);
    expect(sidebar.selectedId).toBe("conv-7");
    expect(sidebar.pendingDeleteItem).toBeNull();
    expect(sidebar.pendingDeleteId).toBeNull();
    expect(sidebarHitTest(5, state.rows, sidebar)).toEqual({ type: "conversation", id: "conv-9" });
    wheel(64, 8);
    expect(sidebar.scrollOffset).toBe(0);
    expect(sidebar.selectedId).toBe("conv-6");
    expect(state.scrollOffset).toBe(7);
    expect(state.convId).toBe("conv-1");
    expect(press(0)).toEqual({ type: "load_conversation", convId: "conv-3" });
  });

  test("scrolling near the bottom locates the selected row without scanning the hidden prefix", () => {
    const state = setupSidebarScrollState();
    const sidebar = state.sidebar;
    sidebar.conversations = Array.from({ length: 500 }, (_, i) => conversation(`conv-${i}`, i));
    sidebar.scrollOffset = 490;
    sidebar.selectedIndex = 490;
    sidebar.selectedId = "conv-490";
    let reads = 0;
    sidebar.selectedItem = { type: "conversation", get id() { reads++; return "conv-490"; } };
    renderSidebar(sidebar, state.rows, true, state.convId);
    expect(sidebar.scrollOffset).toBe(490);
    handleFocusedKey({ type: "ctrl-e" }, state);
    expect(sidebar.selectedId).toBe("conv-491");
    expect(reads).toBeLessThan(20);
    // A jump or a newly shortened list can leave the selection before the old viewport.
    focusConversationById(sidebar, "conv-10");
    renderSidebar(sidebar, state.rows, true, state.convId);
    expect(sidebar.scrollOffset).toBe(10);
  });

  test("the last sidebar row is reachable when its full viewport starts on the pinned divider", () => {
    const state = setupSidebarScrollState();
    // Six slots, so the only full view of the last five chats has
    // the divider above them. Snapping back hides the final chat.
    state.sidebar.conversations = Array.from({ length: 12 }, (_, i) =>
      conversation(`conv-${i + 1}`, i + 1, { pinned: i < 7 }));
    state.sidebar.scrollOffset = 7;
    focusConversationById(state.sidebar, "conv-7");
    handleFocusedKey({ type: "ctrl-e" }, state);
    renderSidebar(state.sidebar, state.rows, true, state.convId);
    expect(sidebarHitTest(state.rows, state.rows, state.sidebar)).toEqual({ type: "conversation", id: "conv-12" });
    expect(state.sidebar.selectedId).toBe("conv-8");
    handleFocusedKey({ type: "ctrl-y" }, state);
    expect(state.sidebar.scrollOffset).toBe(7);
  });

  test("Ctrl+Y uses chat-history sticky-cursor scrolling on the sidebar", () => {
    const state = setupSidebarScrollState();
    state.sidebar.scrollOffset = 1;
    state.sidebar.selectedIndex = 1;
    state.sidebar.selectedId = "conv-2";

    expect(handleFocusedKey({ type: "ctrl-y" }, state)).toEqual({ type: "handled" });

    // Ctrl+Y scrolls up one row while the selected row sticks to the same
    // buffer row because it remains visible.
    expect(state.sidebar.scrollOffset).toBe(0);
    expect(state.sidebar.selectedId).toBe("conv-2");
    expect(state.scrollOffset).toBe(7);
  });

  test("Ctrl+D/U move the sidebar selection by the same amount as the viewport", () => {
    const state = setupSidebarScrollState();
    state.sidebar.scrollOffset = 0;
    state.sidebar.selectedIndex = 4;
    state.sidebar.selectedId = "conv-5";

    expect(handleFocusedKey({ type: "ctrl-d" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.scrollOffset).toBe(3);
    expect(state.sidebar.selectedId).toBe("conv-8");
    expect(state.scrollOffset).toBe(7);

    expect(handleFocusedKey({ type: "ctrl-u" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.scrollOffset).toBe(0);
    expect(state.sidebar.selectedId).toBe("conv-5");
  });

  test("Ctrl+F/B use Vim page edge placement", () => {
    const state = setupSidebarScrollState();
    state.sidebar.scrollOffset = 0;
    state.sidebar.selectedIndex = 4;
    state.sidebar.selectedId = "conv-5";

    expect(handleFocusedKey({ type: "ctrl-f" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.scrollOffset).toBe(4);
    expect(state.sidebar.selectedId).toBe("conv-5");
    expect(selectedSidebarScreenPosition(state)).toBe(0);

    expect(handleFocusedKey({ type: "ctrl-b" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.scrollOffset).toBe(0);
    expect(state.sidebar.selectedId).toBe("conv-6");
    expect(selectedSidebarScreenPosition(state)).toBe(5);
  });

  test("Ctrl+D/U keep section labels visible at the viewport edge", () => {
    const state = setupSidebarScrollState();
    state.sidebar.conversations = Array.from({ length: 12 }, (_, i) =>
      conversation(`conv-${i + 1}`, i + 1, { pinned: i < 2 }),
    );
    state.sidebar.scrollOffset = 0;
    state.sidebar.selectedIndex = 0;
    state.sidebar.selectedId = "conv-1";

    expect(handleFocusedKey({ type: "ctrl-d" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.selectedId).toBe("conv-3");
    expect(state.sidebar.scrollOffset).toBe(4);
    expect(selectedSidebarScreenPosition(state)).toBe(0);

    expect(handleFocusedKey({ type: "ctrl-d" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.selectedId).toBe("conv-6");
    expect(state.sidebar.scrollOffset).toBe(7);
    expect(selectedSidebarScreenPosition(state)).toBe(0);

    expect(handleFocusedKey({ type: "ctrl-u" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.selectedId).toBe("conv-3");
    expect(state.sidebar.scrollOffset).toBe(4);
    expect(selectedSidebarScreenPosition(state)).toBe(0);

    expect(handleFocusedKey({ type: "ctrl-u" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.selectedId).toBe("conv-1");
    expect(state.sidebar.scrollOffset).toBe(0);
    expect(selectedSidebarScreenPosition(state)).toBe(1);
  });

  test("Ctrl+D scrolling down from the Pinned label preserves the selectable entry position", () => {
    const state = setupSidebarScrollState();
    state.rows = 4;
    state.sidebar.conversations = Array.from({ length: 12 }, (_, i) =>
      conversation(`conv-${i + 1}`, i + 1, { pinned: i < 2 }),
    );
    state.sidebar.scrollOffset = 0;
    state.sidebar.selectedIndex = 0;
    state.sidebar.selectedId = "conv-1";

    expect(selectedSidebarScreenPosition(state)).toBe(1);
    expect(handleFocusedKey({ type: "ctrl-d" }, state)).toEqual({ type: "handled" });
    renderSidebar(state.sidebar, state.rows, true, null);

    expect(state.sidebar.selectedId).toBe("conv-2");
    expect(state.sidebar.scrollOffset).toBe(2);
    expect(selectedSidebarScreenPosition(state)).toBe(0);
  });

  test("gg shows the Pinned section label at the top of the sidebar", () => {
    const state = setupSidebarScrollState();
    state.sidebar.conversations = Array.from({ length: 12 }, (_, i) =>
      conversation(`conv-${i + 1}`, i + 1, { pinned: i < 2 }),
    );
    state.sidebar.scrollOffset = 7;
    state.sidebar.selectedIndex = 5;
    state.sidebar.selectedId = "conv-6";

    expect(handleFocusedKey({ type: "char", char: "g" }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "char", char: "g" }, state)).toEqual({ type: "handled" });

    expect(state.sidebar.selectedId).toBe("conv-1");
    expect(state.sidebar.scrollOffset).toBe(0);
    expect(buildDisplayRows(state.sidebar)[state.sidebar.scrollOffset]?.text).toBe(" Pinned");
    expect(selectedSidebarScreenPosition(state)).toBe(1);
  });
});

describe("sidebar Ctrl+Shift+E move to top", () => {
  function setupSidebar(conversations: ConversationSummary[], selectedId: string) {
    const state = createInitialState();
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    state.sidebar.conversations = conversations;
    focusConversationById(state.sidebar, selectedId);
    return state;
  }

  function order(state: ReturnType<typeof createInitialState>): string[] {
    return buildDisplayRows(state.sidebar).flatMap(row => row.type === "entry" && row.item && row.item.type !== "up" ? [row.item.id] : []);
  }

  test("moves an unpinned conversation just below the pinned ones and keeps it selected", () => {
    const state = setupSidebar([
      conversation("pinned", 0, { pinned: true }),
      conversation("conv-a", 1),
      conversation("conv-b", 2),
      conversation("conv-c", 3),
    ], "conv-c");

    expect(handleFocusedKey({ type: "ctrl-shift-e" }, state)).toEqual({
      type: "move_sidebar_items",
      reqId: expect.any(String),
      items: [{ type: "conversation", id: "conv-c" }],
      parentId: null,
      before: { type: "conversation", id: "conv-a" },
      preservePinned: true,
    });
    expect(order(state)).toEqual(["pinned", "conv-c", "conv-a", "conv-b"]);
    expect(state.sidebar.selectedItem).toEqual({ type: "conversation", id: "conv-c" });
    expect(state.sidebar.conversations.find(conv => conv.id === "conv-c")?.pinned).toBe(false);
  });

  test("moves a pinned conversation to the top of the pinned ones", () => {
    const state = setupSidebar([
      conversation("pinned-a", 0, { pinned: true }),
      conversation("pinned-b", 1, { pinned: true }),
      conversation("conv-a", 2),
    ], "pinned-b");

    expect(handleFocusedKey({ type: "ctrl-shift-e" }, state)).toMatchObject({
      type: "move_sidebar_items",
      items: [{ type: "conversation", id: "pinned-b" }],
      before: { type: "conversation", id: "pinned-a" },
    });
    expect(order(state)).toEqual(["pinned-b", "pinned-a", "conv-a"]);
    expect(state.sidebar.conversations.find(conv => conv.id === "pinned-b")?.pinned).toBe(true);
  });

  test("does nothing for an item already at the top", () => {
    const state = setupSidebar([conversation("conv-a", 1), conversation("conv-b", 2)], "conv-a");

    expect(handleFocusedKey({ type: "ctrl-shift-e" }, state)).toEqual({ type: "handled" });
    expect(order(state)).toEqual(["conv-a", "conv-b"]);
  });

  test("moves a visual block to the top in its order", () => {
    const state = setupSidebar([
      conversation("conv-a", 1),
      conversation("conv-b", 2),
      conversation("conv-c", 3),
      conversation("conv-d", 4),
    ], "conv-b");

    handleFocusedKey({ type: "char", char: "v" }, state);
    handleFocusedKey({ type: "char", char: "j" }, state);
    expect(handleFocusedKey({ type: "ctrl-shift-e" }, state)).toMatchObject({
      type: "move_sidebar_items",
      items: [{ type: "conversation", id: "conv-b" }, { type: "conversation", id: "conv-c" }],
      before: { type: "conversation", id: "conv-a" },
    });
    expect(order(state)).toEqual(["conv-b", "conv-c", "conv-a", "conv-d"]);
  });

  test("moves a conversation to the top of its own folder", () => {
    const state = setupSidebar([
      conversation("root", 0),
      conversation("work-a", 1, { folderId: "work" }),
      conversation("work-b", 2, { folderId: "work" }),
    ], "work-b");
    state.sidebar.folders = [folder("work", -1)];

    expect(handleFocusedKey({ type: "ctrl-shift-e" }, state)).toMatchObject({
      type: "move_sidebar_items",
      items: [{ type: "conversation", id: "work-b" }],
      parentId: "work",
      before: { type: "conversation", id: "work-a" },
    });
    const sortOrder = (id: string) => state.sidebar.conversations.find(conv => conv.id === id)!.sortOrder;
    expect(sortOrder("work-b")).toBeLessThan(sortOrder("work-a"));
    expect(sortOrder("root")).toBe(0);
    expect(state.sidebar.conversations.find(conv => conv.id === "work-b")?.folderId).toBe("work");
  });

  test("still scrolls the chat a line when the sidebar is not focused", () => {
    const state = setupSidebar([conversation("conv-a", 1), conversation("conv-b", 2)], "conv-b");
    state.panelFocus = "chat";

    expect(handleFocusedKey({ type: "ctrl-shift-e" }, state)).toEqual({ type: "handled" });
    expect(order(state)).toEqual(["conv-a", "conv-b"]);
  });
  test("plain Ctrl+E scrolls the sidebar instead of moving the selection", () => {
    const state = setupSidebar([conversation("conv-a", 1), conversation("conv-b", 2)], "conv-b");

    expect(handleFocusedKey({ type: "ctrl-e" }, state)).not.toMatchObject({ type: "move_sidebar_items" });
    expect(order(state)).toEqual(["conv-a", "conv-b"]);
  });
});

describe("sidebar visible jumps", () => {
  function setupSidebarJumpState() {
    const state = createInitialState();
    state.rows = 8;
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.chatFocus = "history";
    state.vim.mode = "normal";
    state.sidebar.conversations = [
      conversation("conv-1", 1),
      conversation("conv-2", 2),
      conversation("conv-3", 3),
      conversation("conv-4", 4),
      conversation("conv-5", 5),
      conversation("conv-6", 6),
      conversation("conv-7", 7),
      conversation("conv-8", 8),
    ];
    return state;
  }

  test("Shift+M marks the selected conversation unread without moving the view", () => {
    const state = setupSidebarJumpState();
    state.sidebar.scrollOffset = 1;
    state.sidebar.selectedIndex = 0;
    state.sidebar.selectedId = "conv-1";
    state.sidebar.selectedItem = { type: "conversation", id: "conv-1" };

    expect(handleFocusedKey({ type: "char", char: "M" }, state)).toEqual({
      type: "set_conversation_unread",
      convId: "conv-1",
      unread: true,
    });
    expect(state.sidebar.selectedId).toBe("conv-1");
    expect(state.sidebar.conversations[0]?.unread).toBe(true);
    expect(state.sidebar.conversations[0]?.notificationsMuted).not.toBe(true);
    expect(state.sidebar.scrollOffset).toBe(1);
  });
});
