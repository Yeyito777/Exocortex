import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { buildMessageLines, invalidateCommittedHistoryCache, type BuildMessageLinesResult } from "./conversation";
import { createInitialState, focusHistory, resetToolOutputState, type RenderState } from "./state";
import { createPendingAI, type Message } from "./messages";
import { handleStreamingStarted, handleSystemMessage, handleToolCall, handleToolResult } from "./events/streaming";
import { handleEvent, type DaemonActions } from "./events";
import type { Event } from "./protocol";
import { notificationLabel, notificationPreview, ownerWords } from "./turncollapse";
import { theme } from "./theme";
import { handleFocusedKey } from "./focus";
import { parseInput } from "./input";
import { joinLogicalLines, stripAnsi } from "./historycursor";
import { renderBlockCached } from "./blockrenderer";
import { termWidth } from "./textwidth";
import { handleSearchBarKey, jumpToSearchMatch, openSearchBar } from "./search";
import { loadTurnWorkPreference, saveTurnWorkPreference } from "./diagnostics";

// Folded history reads like a plain chat; Ctrl+I and Ctrl+Shift+I are the only ways to see the rest.

const MODEL = "gpt-6-astra";

function user(text: string, automation?: NonNullable<Message["metadata"]>["automation"]): Extract<Message, { role: "user" }> {
  return { role: "user", text, metadata: { startedAt: 500, endedAt: 500, model: MODEL, tokens: 0, ...(automation ? { automation } : {}) } };
}

function assistant(blocks: Extract<Message, { role: "assistant" }>["blocks"], startedAt = 1_000): Extract<Message, { role: "assistant" }> {
  return { role: "assistant", blocks, metadata: { startedAt, endedAt: startedAt + 2_000, model: MODEL, tokens: 10 } };
}

function call(id: string, command: string): Extract<Message, { role: "assistant" }>["blocks"] {
  return [
    { type: "tool_call", toolCallId: id, toolName: "bash", input: { command }, summary: command },
    { type: "tool_result", toolCallId: id, toolName: "bash", output: `${command} output`, isError: false },
  ];
}

function workTurn(): Message[] {
  return [
    user("what changed?"),
    assistant([
      { type: "thinking", text: "Let me look." },
      { type: "text", text: "Checking the log first." },
      ...call("c1", "git log -1"),
      ...call("c2", "git diff --stat"),
      { type: "text", text: "Two files changed." },
    ]),
  ];
}

const wake = (n: number) => user(`[chrono hard wake: chrono:${n}] Scheduled command failed`, { kind: "chrono_hard_wake" });
const note = (n: number) => user(`[notification] Subagent completed: exo:${n}`, { kind: "subagent_completion" });
const silent = (id: string) => assistant([{ type: "text", text: `checking ${id}` }, ...call(`${id}a`, `look ${id}`)]);
const notice = (text: string): Message => ({ role: "system", text, color: "error", metadata: null } as Message);

function rows(state: RenderState, width = 100): string[] {
  return buildMessageLines(state, width).lines.map(line => stripAnsi(line).trimEnd());
}

function freshMatchesIncremental(state: RenderState, width = 100): void {
  const comparable = ({ revision: _revision, ...rest }: BuildMessageLinesResult) => rest;
  // The working row's spinner reads the clock: both builds must see the same second.
  const clock = spyOn(Date, "now").mockReturnValue(Date.now());
  try {
    const incremental = comparable(buildMessageLines(state, width, { reuseArrays: true }));
    invalidateCommittedHistoryCache(state);
    expect(incremental).toEqual(comparable(buildMessageLines(state, width)));
  } finally {
    clock.mockRestore();
  }
}

/** Ctrl+I is saved: tests that turn it on put it back. */
afterEach(() => saveTurnWorkPreference(false));

describe("folded history", () => {
  test("a turn's work leaves no row: the prompt, the final reply and its metadata", () => {
    const state = createInitialState();
    state.messages.push(...workTurn());
    expect(rows(state).filter(Boolean)).toEqual([
      expect.stringContaining("what changed?"),
      "  Two files changed.",
      expect.stringContaining("GPT-6-Astra"),
    ]);
    freshMatchesIncremental(state);
  });

  test("nothing in it is expandable: no marks, and Enter or a click on a reply opens nothing", () => {
    const state = createInitialState();
    state.cols = 100;
    state.messages.push(...workTurn(), note(1), silent("s1"), wake(2), assistant([...call("r", "restart"), { type: "text", text: "Restarted." }]), wake(3), silent("s3"));
    const before = rows(state);
    expect(before.some(row => /[▸▾]/.test(row))).toBe(false);
    const built = buildMessageLines(state, 100);
    state.historyLines = built.lines;
    state.historyLineAnchors = built.lineAnchors;
    focusHistory(state);
    for (const reply of ["Two files changed.", "Restarted."]) {
      state.historyCursor = { row: built.lines.findIndex(line => stripAnsi(line).includes(reply)), col: 0 };
      handleFocusedKey({ type: "enter" }, state);
      expect(rows(state)).toEqual(before);
    }
  });

  test("a reply split by its last tool call keeps its first part, the call, and the rest", () => {
    const answer = "Yes, it's a straightforward bug fix. ".repeat(8).trim();
    const state = createInitialState();
    state.messages.push(user("is it a bug fix?"), assistant([
      { type: "text", text: "Checking the log first." },
      ...call("c1", "git log -1"),
      { type: "thinking", text: "Explain, then update the scratchpad." },
      { type: "text", text: answer },
      ...call("c2", "write scratchpad"),
      { type: "text", text: "Scratchpad updated." },
    ]));
    const shown = rows(state, 400).filter(Boolean);
    expect(shown.some(row => row.includes(answer))).toBe(true);
    expect(shown.some(row => row.includes("write scratchpad"))).toBe(true);
    expect(shown.some(row => row.includes("Scratchpad updated."))).toBe(true);
    expect(shown.some(row => /Checking the log first|git log -1|write scratchpad output|update the scratchpad/.test(row))).toBe(false);
    const order = ["Yes, it's", "write scratchpad", "Scratchpad updated."].map(text => shown.findIndex(row => row.includes(text)));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    freshMatchesIncremental(state, 400);
  });

  test("a reply followed only by a tool call still shows, with the call", () => {
    const answer = "Here is the whole answer, written before one last command. ".repeat(5).trim();
    const state = createInitialState();
    state.messages.push(user("explain"), assistant([{ type: "text", text: answer }, ...call("c1", "chrono wake")]));
    const shown = rows(state, 400).filter(Boolean);
    expect(shown.some(row => row.includes(answer))).toBe(true);
    expect(shown.some(row => row.includes("chrono wake"))).toBe(true);
    expect(shown.some(row => row.includes("GPT-6-Astra"))).toBe(true);
  });

  test("a long first part shows with its call even when the text after the call is longer", () => {
    // Nov 8 (better E): an 800-character answer, a subagent delegation, then a longer report on it.
    const answer = "Yes, one line is worth it, and here is why it changes the habit. ".repeat(12).trim();
    const report = "The audit is running; this is what it checks and what it produces for you. ".repeat(13).trim();
    const state = createInitialState();
    state.messages.push(user("is a line worth it?"), assistant([
      { type: "thinking", text: "Weigh the instruction." },
      { type: "text", text: answer },
      ...call("c1", "subagent DECISIONAUDIT"),
      { type: "text", text: report },
    ]));
    const shown = rows(state, 2000).filter(Boolean);
    expect(shown.some(row => row.includes("Yes, one line is worth it"))).toBe(true);
    expect(shown.some(row => row.includes("subagent DECISIONAUDIT"))).toBe(true);
    expect(shown.some(row => row.includes("The audit is running"))).toBe(true);
    expect(shown.some(row => row.includes("Weigh the instruction"))).toBe(false);
    freshMatchesIncremental(state, 2000);
  });

  test("short interim text before the last call, or a longer final reply, keeps the usual fold", () => {
    const state = createInitialState();
    state.messages.push(...workTurn());
    state.messages.push(user("again"), assistant([
      { type: "text", text: "A note of medium length, but the final reply is longer. ".repeat(4).trim() },
      ...call("c3", "make test"),
      { type: "text", text: "All tests pass, and here is the full final reply explaining what changed in detail. ".repeat(4).trim() },
    ]));
    const shown = rows(state, 400).filter(Boolean);
    expect(shown.some(row => /Checking the log first|git diff --stat|A note of medium length|make test/.test(row))).toBe(false);
    expect(shown.some(row => row.includes("Two files changed."))).toBe(true);
    expect(shown.some(row => row.includes("All tests pass"))).toBe(true);
  });

  test("a reply without tools folds nothing", () => {
    const state = createInitialState();
    state.messages.push(user("hi"), assistant([{ type: "thinking", text: "Greet." }, { type: "text", text: "Hello." }]));
    expect(rows(state).filter(Boolean)).toEqual([expect.stringContaining("hi"), "  Hello.", expect.stringContaining("GPT-6-Astra")]);
  });

  test("notifications show, the silent background turns between them vanish", () => {
    const state = createInitialState();
    state.messages.push(
      user("start"), assistant([{ type: "text", text: "ok" }]),
      note(1), silent("s1"),
      wake(2), silent("s2"),
      wake(3), assistant([...call("r", "restart"), { type: "text", text: "Restarted live." }]),
    );
    const shown = rows(state);
    expect(shown.map(row => row.trim()).slice(shown.findIndex(row => row.includes("GPT-6-Astra")) + 1)).toEqual([
      "", "[notification] Subagent completed: exo:1", "⚙ Subagent completion",
      "", "[chrono hard wake: chrono:2] Scheduled command failed", "⚙ Chrono hard wake",
      "", "[chrono hard wake: chrono:3] Scheduled command failed", "⚙ Chrono hard wake",
      "", "Restarted live.", expect.stringContaining("GPT-6-Astra"),
    ]);
    freshMatchesIncremental(state);
  });

  test("a silent turn leaves no trace after its notification, also before the next prompt", () => {
    const state = createInitialState();
    state.messages.push(user("start"), assistant([{ type: "text", text: "ok" }]), wake(1), silent("s1"));
    expect(rows(state).filter(Boolean).slice(3).map(row => row.trim())).toEqual(["[chrono hard wake: chrono:1] Scheduled command failed", "⚙ Chrono hard wake"]);
    state.messages.push(user("next prompt"));
    const shown = rows(state);
    const prompt = shown.findIndex(row => row.includes("next prompt"));
    // One blank row, as between any two messages.
    expect(shown[prompt - 1]).toBe("");
    expect(shown[prompt - 2]).toContain("⚙ Chrono hard wake");
  });

  test("a notification delivered mid-turn sits between the prompt and its reply, one blank row from each", () => {
    const state = createInitialState();
    state.messages.push(user("run it"), assistant([...call("c", "sleep 75")]), note(1), assistant([{ type: "text", text: "done" }]));
    const shown = rows(state);
    const prompt = shown.findIndex(row => row.includes("run it"));
    expect(shown.slice(prompt + 1, prompt + 6).map(row => row.trim())).toEqual(["", "[notification] Subagent completed: exo:1", "⚙ Subagent completion", "", "done"]);
  });

  test("a turn a notice split leaves no lone metadata line where its first part folded away", () => {
    const state = createInitialState();
    state.messages.push(
      user("start"), assistant([{ type: "text", text: "ok" }]),
      note(1), assistant([...call("a", "ssh zurich uptime")]),
      notice("✗ Daemon restarted"),
      assistant([...call("b", "ssh zurich df"), { type: "text", text: "All healthy." }]),
    );
    expect(rows(state).filter(row => row.includes("GPT-6-Astra"))).toHaveLength(2);
    freshMatchesIncremental(state);
    state.showTurnWork = true;
    expect(rows(state).filter(row => row.includes("GPT-6-Astra"))).toHaveLength(3);
  });

  test("the committed-row cache rebuilds exactly what a turn finishing changes", () => {
    const state = createInitialState();
    state.messages.push(...workTurn(), user("and now?"));
    buildMessageLines(state, 100, { reuseArrays: true });
    state.pendingAI = createPendingAI(5_000, MODEL);
    state.pendingAI.blocks.push(...call("c3", "ls"), { type: "text", text: "Done." });
    freshMatchesIncremental(state);
    state.messages.push(state.pendingAI);
    state.pendingAI = null;
    freshMatchesIncremental(state);
  });
});

describe("Ctrl+I and Ctrl+Shift+I", () => {
  test("Ctrl+I shows every turn's work and every notification, left-aligned; Ctrl+Shift+I adds tool output; Ctrl+I from there folds everything", () => {
    const state = createInitialState();
    state.cols = 100;
    state.messages.push(...workTurn(), note(1), silent("s1"));
    handleFocusedKey({ type: "ctrl-i" }, state);
    expect(state.showTurnWork).toBe(true);
    const open = rows(state);
    expect(open).toContain("  Checking the log first.");
    expect(open.some(row => row.includes("git diff --stat"))).toBe(true);
    expect(open.some(row => row.trim() === "[notification] Subagent completed: exo:1")).toBe(true);
    expect(open.some(row => row.trim() === "⚙ Subagent completion")).toBe(true);
    expect(open.some(row => row.includes("git log -1 output"))).toBe(false);

    handleFocusedKey({ type: "ctrl-shift-i" }, state);
    expect(state.showToolOutput).toBe(true);
    expect(rows(state).some(row => row.includes("git log -1 output"))).toBe(true);

    handleFocusedKey({ type: "ctrl-i" }, state);
    expect(state.showToolOutput).toBe(false);
    expect(state.showTurnWork).toBe(false);
    expect(rows(state).some(row => row.includes("git diff --stat"))).toBe(false);
  });

  test("Ctrl+O from the work or the detailed view folds everything back", () => {
    const state = createInitialState();
    state.cols = 100;
    state.messages.push(...workTurn());
    handleFocusedKey({ type: "ctrl-i" }, state);
    handleFocusedKey({ type: "ctrl-shift-i" }, state);
    expect(state.showToolOutput).toBe(true);
    handleFocusedKey({ type: "ctrl-o" }, state);
    expect(state.showToolOutput).toBe(false);
    expect(state.showTurnWork).toBe(false);
    expect(loadTurnWorkPreference()).toBe(false);
    expect(rows(state).some(row => row.includes("git diff --stat"))).toBe(false);
  });

  test("Ctrl+I is saved and survives switching conversations; Ctrl+Shift+I does not", () => {
    const state = createInitialState();
    handleFocusedKey({ type: "ctrl-i" }, state);
    expect(loadTurnWorkPreference()).toBe(true);
    state.showToolOutput = true;
    resetToolOutputState(state);
    expect(state.showTurnWork).toBe(true);
    expect(state.showToolOutput).toBe(false);
    expect(createInitialState().showTurnWork).toBe(true);
    handleFocusedKey({ type: "ctrl-i" }, state);
    expect(loadTurnWorkPreference()).toBe(false);
  });

  test("Ctrl+I and Ctrl+Shift+I parse from the kitty keyboard protocol, apart from Tab", () => {
    expect(parseInput("\x1b[105;5u")).toEqual([{ type: "ctrl-i" }]);
    expect(parseInput("\x1b[105;5:1u")).toMatchObject([{ type: "ctrl-i" }]);
    expect(parseInput("\x1b[105;6u")).toEqual([{ type: "ctrl-shift-i" }]);
    expect(parseInput("\x1b[105;6:1u")).toMatchObject([{ type: "ctrl-shift-i" }]);
    expect(parseInput("\t")).toEqual([{ type: "tab" }]);
  });

  test("Tab and Shift+Tab stand in for them in the history, which has no Tab of its own, but not in the prompt", () => {
    const state = createInitialState();
    state.messages.push(...workTurn());
    handleFocusedKey({ type: "tab" }, state);
    expect(state.showTurnWork).toBe(false);
    focusHistory(state);
    handleFocusedKey({ type: "tab" }, state);
    expect(state.showTurnWork).toBe(true);
    handleFocusedKey({ type: "backtab" }, state);
    expect(state.showToolOutput).toBe(true);
  });

  test("the queue shows only the owner's own messages until Ctrl+I, which shows notifications left-aligned", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.messages.push(user("start"), assistant([{ type: "text", text: "ok" }]), note(1), silent("s1"));
    state.queuedMessages.push(
      { convId: "conv-1", text: "[notification] Gmail · new mail", timing: "next-turn", automation: { kind: "external_notification" } },
      { convId: "conv-1", text: "my own follow-up", timing: "next-turn" },
    );
    const folded = rows(state);
    expect(folded.some(row => row.includes("my own follow-up"))).toBe(true);
    expect(folded.some(row => row.includes("Gmail"))).toBe(false);
    state.showTurnWork = true;
    expect(rows(state).some(row => row.includes("Gmail"))).toBe(true);
  });
});

describe("the live turn", () => {
  test("shows a Working row with the count, no arrow, and only the newest command", () => {
    const state = createInitialState();
    state.messages.push(user("run things"));
    state.pendingAI = createPendingAI(Date.now(), MODEL);
    state.pendingAI.blocks.push({ type: "text", text: "Starting." }, ...call("c1", "ls"), ...call("c2", "sleep 40"));
    const built = buildMessageLines(state, 100);
    const shown = built.lines.map(line => stripAnsi(line).trimEnd()).filter(Boolean);
    expect(shown[1]).toMatch(/^ {2}\S Working · 1 tool call, 1 message$/);
    expect(shown[2]).toContain("sleep 40");
    expect(shown.some(row => row.includes("Starting."))).toBe(false);
    expect(shown.some(row => row.includes(" ls"))).toBe(false);
    // Enter on it opens nothing.
    state.historyLines = built.lines;
    state.historyLineAnchors = built.lineAnchors;
    focusHistory(state);
    state.historyCursor = { row: built.lines.findIndex(line => stripAnsi(line).includes("Working")), col: 2 };
    handleFocusedKey({ type: "enter" }, state);
    expect(rows(state).some(row => row.includes(" ls"))).toBe(false);
  });

  test("streams the reply text in place of the last command once it starts", () => {
    const state = createInitialState();
    state.messages.push(user("run things"));
    state.pendingAI = createPendingAI(Date.now(), MODEL);
    state.pendingAI.blocks.push(...call("c1", "ls"), { type: "text", text: "All done" });
    const shown = rows(state).filter(Boolean);
    expect(shown[1]).toMatch(/Working · 1 tool call$/);
    expect(shown[2]).toBe("  All done");
  });

  test("the notification that started it sits above the Working row", () => {
    const state = createInitialState();
    state.messages.push(user("go"), assistant([{ type: "text", text: "ok" }]), note(1));
    state.pendingAI = createPendingAI(Date.now(), MODEL);
    state.pendingAI.blocks.push(...call("c1", "git log -1"), ...call("c2", "git push"));
    const shown = rows(state).filter(Boolean);
    expect(shown.at(-5)).toContain("[notification] Subagent completed: exo:1");
    expect(shown.at(-3)).toMatch(/Working · 1 tool call$/);
  });

  test("keeps the newest committed step in view, under the Working row, until the next round streams", () => {
    const state = createInitialState();
    state.messages.push(user("run things"), assistant([...call("c1", "ls"), ...call("c2", "pwd"), { type: "text", text: "Round done." }]));
    state.pendingAI = createPendingAI(Date.now(), MODEL);
    const shown = rows(state).filter(Boolean);
    expect(shown.slice(1, 3)).toEqual([expect.stringMatching(/Working · 2 tool calls$/), "  Round done."]);
  });

  test("the Working row is directly above the newest command on every frame, joining mid-turn and as tool calls stream", () => {
    const state = createInitialState();
    state.convId = "c";
    state.messages.push(user("run the checks"), assistant([...call("c1", "uptime"), ...call("c2", "df -h")]));
    handleStreamingStarted({ type: "streaming_started", convId: "c", startedAt: 2_000, model: MODEL } as Extract<Event, { type: "streaming_started" }>, state);
    const commands = ["df -h"];
    const check = () => {
      const shown = rows(state).filter(Boolean);
      const working = shown.findIndex(row => /Working/.test(row));
      expect(working).toBeGreaterThan(0);
      expect(shown[working + 1]).toContain(commands.at(-1)!);
      for (const older of commands.slice(0, -1)) expect(shown.some(row => row.includes(older))).toBe(false);
      expect(shown.some(row => row.includes("uptime"))).toBe(false);
    };
    check();
    for (const [id, command] of [["c3", "ls /tmp"], ["c4", "git status"], ["c5", "bun test"]] as const) {
      handleToolCall({ type: "tool_call", convId: "c", toolCallId: id, toolName: "bash", input: { command }, summary: command } as Extract<Event, { type: "tool_call" }>, state);
      commands.push(command);
      check();
      handleToolResult({ type: "tool_result", convId: "c", toolCallId: id, toolName: "bash", output: "ok", isError: false } as Extract<Event, { type: "tool_result" }>, state);
      check();
    }
  });
});

describe("a message delivered into the running turn", () => {
  const daemon: DaemonActions = { subscribe() {}, unsubscribe() {}, sendMessage() {}, setSystemInstructions() {}, loadToolOutputs() {} };
  const NOW = 10_000;
  const RUN = 1_000;
  const bash = (id: string, command: string) => ({ type: "tool_call", toolCallId: id, toolName: "bash", input: { command }, summary: command });
  const ok = (id: string) => ({ type: "tool_result", toolCallId: id, toolName: "bash", output: "ok", isError: false });

  /** A conversation streaming a run its prompt started at RUN, on a stopped clock. */
  function live(provider: "anthropic" | "openai" = "anthropic") {
    const state = createInitialState();
    state.convId = "c";
    const send = (event: object) => handleEvent({ convId: "c", ...event } as Event, state, daemon);
    state.messages.push({ role: "user", text: "run the checks", metadata: { startedAt: RUN, endedAt: RUN, model: MODEL, tokens: 0 } });
    send({ type: "streaming_started", provider, model: MODEL, startedAt: RUN, snapshotKind: "start" });
    return { state, send };
  }

  /** Every row, trimmed, with the spinner frame pinned; the incremental build must match a fresh one. */
  function frame(state: RenderState): string[] {
    const comparable = ({ revision: _revision, ...rest }: BuildMessageLinesResult) => rest;
    const incremental = buildMessageLines(state, 100, { reuseArrays: true });
    const shown = incremental.lines.map(line => stripAnsi(line).trim().replace(/^\S (?=Working)/, "* "));
    const kept = comparable(incremental);
    invalidateCommittedHistoryCache(state);
    expect(kept).toEqual(comparable(buildMessageLines(state, 100)));
    return shown;
  }

  let clock: ReturnType<typeof spyOn> | null = null;
  beforeAll(() => { clock = spyOn(Date, "now").mockReturnValue(NOW); });
  afterAll(() => clock?.mockRestore());

  const meta = "GPT-6-Astra | 0.0 tokens/s | 9s";

  test("an owner's next-turn message (Claude): the last command stays under Working until the next one starts, on every frame", () => {
    const { state, send } = live();
    send(bash("t1", "uptime"));
    send(ok("t1"));
    send(bash("t2", "df -h"));
    send(ok("t2"));
    const working = ["* Working · 1 tool call", "bash df -h", meta];
    expect(frame(state)).toEqual(["run the checks", "", ...working]);
    const injected = ["run the checks", "", "also check memory", ""];
    send({ type: "user_message", text: "also check memory", startedAt: 5_000, queueId: "q1" });
    expect(frame(state)).toEqual([...injected, ...working]);
    send({ type: "block_start", blockType: "thinking" });
    send({ type: "thinking_chunk", text: "Memory next." });
    expect(frame(state)).toEqual([...injected, ...working]);
    send({ type: "tokens_update", tokens: 40 });
    expect(frame(state)).toEqual([...injected, ...working]);
    send(bash("t3", "free -m"));
    expect(frame(state)).toEqual([...injected, "* Working · 2 tool calls", "bash free -m", meta]);
    send(ok("t3"));
    expect(frame(state)).toEqual([...injected, "* Working · 2 tool calls", "bash free -m", meta]);
    send({ type: "text_chunk", text: "Memory is fine." });
    expect(frame(state)).toEqual([...injected, "* Working · 3 tool calls", "Memory is fine.", meta]);
    send({
      type: "message_complete", endedAt: 9_000, tokens: 40,
      blocks: [bash("t1", "uptime"), ok("t1"), bash("t2", "df -h"), ok("t2"), { type: "thinking", text: "Memory next." }, bash("t3", "free -m"), ok("t3"), { type: "text", text: "Memory is fine." }],
    });
    send({ type: "streaming_stopped" });
    // The turn ended: its work folds as usual.
    const ended = frame(state);
    expect(ended.slice(0, -1)).toEqual([...injected, "Memory is fine."]);
    expect(ended.at(-1)).toContain("GPT-6-Astra");
  });

  test("steering now (other providers): mid-thought, the command stays; mid-text, the text stays in view above the message", () => {
    const thinking = live("openai");
    thinking.send(bash("t1", "uptime"));
    thinking.send(ok("t1"));
    thinking.send({ type: "thinking_chunk", text: "Disk next." });
    expect(frame(thinking.state)).toEqual(["run the checks", "", "* Working", "bash uptime", meta]);
    thinking.send({ type: "user_message", text: "check memory instead", startedAt: 5_000, queueId: "s1" });
    expect(frame(thinking.state)).toEqual(["run the checks", "", "check memory instead", "", "* Working", "bash uptime", meta]);
    thinking.send(bash("t2", "free -m"));
    expect(frame(thinking.state)).toEqual(["run the checks", "", "check memory instead", "", "* Working · 1 tool call", "bash free -m", meta]);

    const text = live("openai");
    text.send(bash("t1", "uptime"));
    text.send(ok("t1"));
    text.send({ type: "text_chunk", text: "Now checking disk" });
    expect(frame(text.state)).toEqual(["run the checks", "", "* Working · 1 tool call", "Now checking disk", meta]);
    text.send({ type: "user_message", text: "check memory instead", startedAt: 5_000, queueId: "s2" });
    expect(frame(text.state)).toEqual(["run the checks", "", "Now checking disk", "", "check memory instead", "", "* Working · 1 tool call", meta]);
  });

  test("a notification delivered mid-turn goes above the Working row, the command stays", () => {
    const { state, send } = live();
    send(bash("t1", "git push"));
    send(ok("t1"));
    send({ type: "user_message", text: "[notification] Subagent completed: exo:1", startedAt: 5_000, queueId: "n1", automation: { kind: "subagent_completion" } });
    const note = ["[notification] Subagent completed: exo:1", "⚙ Subagent completion", ""];
    expect(frame(state)).toEqual(["run the checks", "", ...note, "* Working", "bash git push", meta]);
    send({ type: "user_message", text: "and the tags", startedAt: 6_000, queueId: "q1" });
    expect(frame(state)).toEqual(["run the checks", "", ...note, "and the tags", "", "* Working", "bash git push", meta]);
    send(bash("t2", "git push --tags"));
    expect(frame(state)).toEqual(["run the checks", "", ...note, "and the tags", "", "* Working · 1 tool call", "bash git push --tags", meta]);
  });

  test("a client joining after the message went in shows the same rows", () => {
    const state = createInitialState();
    state.convId = "c";
    state.messages.push(
      { role: "user", text: "run the checks", metadata: { startedAt: RUN, endedAt: RUN, model: MODEL, tokens: 0 } },
      assistant([...call("t1", "uptime"), ...call("t2", "df -h")], RUN),
      { role: "user", text: "also check memory", metadata: { startedAt: 5_000, endedAt: 5_000, model: MODEL, tokens: 0, queueEntryId: "q1" } },
    );
    handleEvent({ type: "streaming_started", convId: "c", provider: "anthropic", model: MODEL, startedAt: RUN, snapshotKind: "catchup", blocks: [] } as Event, state, daemon);
    expect(frame(state)).toEqual(["run the checks", "", "also check memory", "", "* Working · 1 tool call", "bash df -h", meta]);
  });

  test("a message-end handoff starts a new run: the last turn's command does not carry over", () => {
    const state = createInitialState();
    state.convId = "c";
    state.messages.push(
      { role: "user", text: "run the checks", metadata: { startedAt: RUN, endedAt: RUN, model: MODEL, tokens: 0 } },
      assistant([...call("t1", "uptime")], RUN),
      notice("✗ Interrupted"),
    );
    handleEvent({ type: "user_message", convId: "c", text: "next one", startedAt: 5_000, queueId: "m1" } as Event, state, daemon);
    handleEvent({ type: "streaming_started", convId: "c", provider: "anthropic", model: MODEL, startedAt: 5_000, snapshotKind: "start" } as Event, state, daemon);
    expect(frame(state)).toEqual(["run the checks", "", "next one", "", "* Working", "GPT-6-Astra | 0.0 tokens/s | 5s"]);
  });
});

describe("informational notices fold with the turn's work", () => {
  test("a daemon restart mid-turn: no notice and no lone metadata line; Ctrl+I shows it in order", () => {
    const state = createInitialState();
    state.messages.push(
      user("check the VM"), assistant([{ type: "text", text: "On it." }, ...call("a", "ssh zurich uptime")]),
      notice("✗ Daemon restarted"),
      assistant([...call("b", "ssh zurich df"), { type: "text", text: "All healthy." }]),
    );
    expect(rows(state).filter(Boolean)).toEqual([expect.stringContaining("check the VM"), "  All healthy.", expect.stringContaining("GPT-6-Astra")]);
    freshMatchesIncremental(state);
    state.showTurnWork = true;
    const open = rows(state);
    const at = (text: string) => open.findIndex(row => row.includes(text));
    const order = [at("On it."), at("ssh zurich uptime"), at("Daemon restarted"), at("ssh zurich df"), at("All healthy.")];
    expect(order.every(row => row >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  test("interrupted, retry and compaction notices fold; real errors and warnings stay", () => {
    const state = createInitialState();
    state.messages.push(
      user("go"), assistant([...call("a", "ls")]), notice("✗ Interrupted"),
      user("again"), assistant([{ type: "text", text: "Trying." }]), notice("⟳ Overloaded — retrying in 5s (1/3)…"),
      assistant([{ type: "text", text: "Done." }]),
      { role: "system", text: "--- Compaction finished ---", metadata: { startedAt: 1, endedAt: 1, model: MODEL, tokens: 0, kind: "context_compaction_finished" } } as Message,
      user("more"), assistant([{ type: "text", text: "Partial" }]), notice("✗ OpenAI API error (500): server error"),
      user("last"), assistant([{ type: "text", text: "Ok" }]), notice("⚠ Automatic context compaction failed; continuing without it."),
    );
    const shown = rows(state);
    for (const gone of ["Interrupted", "Overloaded", "Compaction finished"]) expect(shown.some(row => row.includes(gone))).toBe(false);
    for (const kept of ["OpenAI API error", "Automatic context compaction failed"]) expect(shown.some(row => row.includes(kept))).toBe(true);
    freshMatchesIncremental(state);
  });

  test("in the live turn: hidden, and its interrupted part leaves no metadata line", () => {
    const state = createInitialState();
    state.messages.push(user("check the VM"), assistant([...call("a", "ssh zurich uptime")]), notice("✗ Daemon restarted"));
    state.pendingAI = createPendingAI(5_000, MODEL);
    const shown = rows(state).filter(Boolean);
    expect(shown.some(row => row.includes("Daemon restarted"))).toBe(false);
    const working = shown.findIndex(row => /Working/.test(row));
    expect(shown.slice(0, working).some(row => row.includes("GPT-6-Astra"))).toBe(false);
    expect(shown[working + 1]).toContain("ssh zurich uptime");
  });
});

describe("notifications", () => {
  test("are told apart by metadata, or by the prefixes untagged history used", () => {
    expect(notificationLabel(user("Subagent done", { kind: "subagent_completion" }))).toBe("Subagent completion");
    expect(notificationLabel(user("[notification] WhatsApp · message Mom"))).toBe("Notification");
    expect(notificationLabel(user("[chrono wake: chrono:1] Check in"))).toBe("Notification");
    expect(notificationLabel(user("[Discord Notification] DM from zosa"))).toBe("Notification");
    expect(notificationLabel(user("[sic] I typed this"))).toBeNull();
    expect(notificationLabel(user("why is [notification] shown?"))).toBeNull();
  });

  test("preview their first meaningful words without envelopes, routing ids or agent instructions", () => {
    expect(notificationPreview(
      "[notification] Discord/paramount · DM\nYeyito [ch:1031060518775038003]\n\n→ Yeyito <@310543961825738754> [owner] ↳ [reply-to:1]:\nare you there?\n[msg:2]\n\nAction: Discord notification for `paramount`.",
    )).toBe("Discord/paramount · DM Yeyito → Yeyito [owner]: are you there?");
    expect(notificationPreview("[chrono wake: chrono:abc] Pushy check")).toBe("Pushy check");
  });

  test("prompts another conversation sent are not notifications", () => {
    expect(notificationLabel(user("Fix vimbrowser input handling.", { kind: "exo_send", sourceId: "parent-1" }))).toBeNull();
  });
});

const RELAY_TEXT = (body: string) => `[notification] Discord/paramount · DM\nYeyito [ch:1]\n\n→ Yeyito <@3> [owner] ↳ [reply-to:9]:\n${body}\n[msg:5]\n\nAction: answer on Discord.\n\nFilter output:\nRoute: owner (Yeyito) · dm`;

// A terminal without truecolor maps both bubble backgrounds to one colour: pin them apart.
const savedBackgrounds = { userBg: theme.userBg, automatedUserBg: theme.automatedUserBg };
beforeAll(() => Object.assign(theme, { userBg: "\x1b[48;2;9;13;53m", automatedUserBg: "\x1b[48;2;14;31;44m" }));
afterAll(() => Object.assign(theme, savedBackgrounds));

/** The background a message's bubble rows were painted with, per row of its content. */
function bubbleBackgrounds(built: BuildMessageLinesResult, owner: object): string[] {
  return built.lineAnchors.flatMap((anchor, row) => {
    if (anchor.owner !== owner || (anchor.segment !== "user_content" && anchor.segment !== "queued_content")) return [];
    const line = built.lines[row];
    return [line.includes(theme.userBg) ? "owner" : line.includes(theme.automatedUserBg) ? "automated" : "none"];
  });
}

const VIEWS = [
  ["folded", (_state: RenderState) => {}],
  ["Ctrl+I", (state: RenderState) => { state.showTurnWork = true; }],
  ["Ctrl+Shift+I", (state: RenderState) => { state.showToolOutput = true; }],
] as const;

describe("a parent conversation's prompts", () => {
  const delegation = () => user("Fix vimbrowser input handling.", { kind: "exo_send", sourceId: "parent-1" });

  test("the first one: the automated bubble with the parent below it, in every view", () => {
    for (const [view, open] of VIEWS) {
      const state = createInitialState();
      state.sidebar.conversations = [{ id: "parent-1", title: "📡 paramount" } as never];
      const first = delegation();
      state.messages.push(first, assistant([{ type: "text", text: "On it." }]));
      open(state);
      const built = buildMessageLines(state, 100);
      const shown = built.lines.map(line => stripAnsi(line).trim()).filter(Boolean);
      expect(shown.slice(0, 2), view).toEqual(["Fix vimbrowser input handling.", "⚙ Exo delegation · from 📡 paramount"]);
      expect(bubbleBackgrounds(built, first), view).toEqual(["automated"]);
      freshMatchesIncremental(state);
    }
  });

  test("the first one while its turn still runs: the same bubble and label above the Working row", () => {
    const state = createInitialState();
    state.sidebar.conversations = [{ id: "parent-1", title: "📡 paramount" } as never];
    const first = delegation();
    state.messages.push(first);
    state.pendingAI = createPendingAI(Date.now(), MODEL);
    state.pendingAI.blocks.push(...call("c1", "ls"));
    const built = buildMessageLines(state, 100);
    const shown = built.lines.map(line => stripAnsi(line).trim()).filter(Boolean);
    expect(shown.slice(0, 2)).toEqual(["Fix vimbrowser input handling.", "⚙ Exo delegation · from 📡 paramount"]);
    expect(shown[2]).toMatch(/^\S Working$/);
    expect(bubbleBackgrounds(built, first)).toEqual(["automated"]);
  });

  test("follow-ups read the same, between the owner's own messages", () => {
    for (const [view, open] of VIEWS) {
      const state = createInitialState();
      state.sidebar.conversations = [{ id: "parent-1", title: "📡 paramount" } as never];
      const own = user("my own words");
      const followUp = user("Also check the queue.", { kind: "exo_send", sourceId: "parent-1" });
      state.messages.push(delegation(), assistant([{ type: "text", text: "On it." }]), followUp, assistant([{ type: "text", text: "Checked." }]), own, assistant([{ type: "text", text: "ok" }]));
      open(state);
      const built = buildMessageLines(state, 100);
      const shown = built.lines.map(line => stripAnsi(line).trim()).filter(Boolean);
      const at = shown.indexOf("Also check the queue.");
      expect(shown[at + 1], view).toBe("⚙ Exo delegation · from 📡 paramount");
      expect(bubbleBackgrounds(built, followUp), view).toEqual(["automated"]);
      expect(bubbleBackgrounds(built, own), view).toEqual(["owner"]);
    }
  });

  test("a parent missing from the sidebar is named by its id; one with no id as another conversation", () => {
    const state = createInitialState();
    state.messages.push(
      user("by id", { kind: "exo_send", sourceId: "1791667824123-k14mhj" }), assistant([{ type: "text", text: "a" }]),
      user("no id", { kind: "exo_send" }), assistant([{ type: "text", text: "b" }]),
    );
    const shown = rows(state).map(row => row.trim()).filter(Boolean);
    expect(shown[shown.indexOf("by id") + 1]).toBe("⚙ Exo delegation · from 1791667824123-k14mhj");
    expect(shown[shown.indexOf("no id") + 1]).toBe("⚙ Exo delegation · from another conversation");
  });

  test("a child's report through `exo queue` reads the same, from the child", () => {
    for (const [view, open] of VIEWS) {
      const state = createInitialState();
      state.sidebar.conversations = [{ id: "gap354", title: "You are GAP354, a research agent" } as never];
      const report = user("[GAP354 → manager] Oct 24 rerun done.", { kind: "exo_send", sourceId: "gap354" });
      state.messages.push(report, assistant([{ type: "text", text: "Thanks." }]));
      open(state);
      const built = buildMessageLines(state, 100);
      const shown = built.lines.map(line => stripAnsi(line).trim()).filter(Boolean);
      expect(shown.slice(0, 2), view).toEqual(["[GAP354 → manager] Oct 24 rerun done.", "⚙ Exo delegation · from You are GAP354, a research agent"]);
      expect(bubbleBackgrounds(built, report), view).toEqual(["automated"]);
    }
  });

  test("quoting the owner's relay line does not make a parent's prompt the owner's bubble", () => {
    const state = createInitialState();
    const forwarded = user(RELAY_TEXT("please fix the queue"), { kind: "exo_send", sourceId: "parent-1" });
    state.messages.push(forwarded, assistant([{ type: "text", text: "ok" }]));
    expect(ownerWords(forwarded.text, forwarded.metadata?.automation)).toBe(false);
    expect(new Set(bubbleBackgrounds(buildMessageLines(state, 100), forwarded))).toEqual(new Set(["automated"]));
  });

  test("queued, they wait at the bottom in every view: automated, from the parent, with their timing", () => {
    for (const [view, open] of VIEWS) {
      const state = createInitialState();
      state.convId = "child-1";
      state.sidebar.conversations = [{ id: "parent-1", title: "📡 paramount" } as never];
      state.messages.push(delegation(), assistant([{ type: "text", text: "On it." }]));
      const queued = { convId: "child-1", text: "Then rebase.", timing: "next-turn" as const, automation: { kind: "exo_send" as const, sourceId: "parent-1" } };
      const mine = { convId: "child-1", text: "my queued words", timing: "next-turn" as const };
      state.queuedMessages.push(queued, mine);
      open(state);
      const built = buildMessageLines(state, 100);
      const label = built.lineAnchors.findIndex(anchor => anchor.owner === queued && anchor.segment === "queued_label");
      expect(stripAnsi(built.lines[label]).trim(), view).toBe("⚙ Exo delegation · from 📡 paramount · queued: next turn");
      expect(bubbleBackgrounds(built, queued), view).toEqual(["automated"]);
      expect(bubbleBackgrounds(built, mine), view).toEqual(["owner"]);
    }
  });
});

describe("a top-level conversation's subagents", () => {
  const TOP = "wren";
  const sidebar = (state: RenderState, parentOfTop?: string) => {
    state.convId = TOP;
    state.sidebar.conversations = [
      { id: TOP, title: "rebuild twitter iphone app", ...(parentOfTop ? { parentConversationId: parentOfTop } : {}) },
      { id: "timeline", title: "You are the timeline feature agent", parentConversationId: TOP },
      { id: "stranger", title: "another manager" },
      ...(parentOfTop ? [{ id: parentOfTop, title: "📡 paramount" }] : []),
    ] as never;
  };
  const report = () => user("Timeline feed done; merged as 3f2a1c.", { kind: "exo_send", sourceId: "timeline" });
  const completion = () => user("[notification] Subagent completed: exo:timeline\nTask: timeline\n\nResult:\nall done", { kind: "subagent_completion", sourceId: "timeline" });
  const shownRows = (built: BuildMessageLinesResult) => built.lines.map(line => stripAnsi(line).trim()).filter(Boolean);

  test("the messages view shows a subagent's message and its completion, the chat view only the reply to them", () => {
    const shownAs = [
      [report, ["Timeline feed done; merged as 3f2a1c.", "⚙ Exo delegation · from You are the timeline feature agent"]],
      [completion, ["[notification] Subagent completed: exo:timeline", "Task: timeline", "Result: …", "⚙ Subagent completion · from You are the timeline feature agent"]],
    ] as const;
    for (const [message, bubble] of shownAs) {
      const state = createInitialState();
      sidebar(state);
      const sent = message();
      state.messages.push(user("build the app"), assistant([{ type: "text", text: "Delegated." }]), sent, assistant([...call("c1", "git log"), { type: "text", text: "Timeline is in." }]));
      const built = buildMessageLines(state, 100);
      expect(shownRows(built).filter(row => !row.includes("GPT-6-Astra"))).toEqual(["build the app", "Delegated.", ...bubble, "Timeline is in."]);
      expect(new Set(bubbleBackgrounds(built, sent))).toEqual(new Set(["automated"]));
      freshMatchesIncremental(state);
      state.sidebar.conversations[0]!.ownerChat = true;
      expect(buildMessageLines(state, 100).lineAnchors.some(anchor => anchor.owner === sent && !anchor.segment.includes("margin"))).toBe(false);
    }
  });

  test("Ctrl+I and Ctrl+Shift+I show them in the automated bubble, from the subagent", () => {
    for (const [view, open] of VIEWS.slice(1)) {
      const state = createInitialState();
      sidebar(state);
      const sent = report();
      const done = completion();
      state.messages.push(user("build the app"), assistant([{ type: "text", text: "Delegated." }]), sent, assistant([{ type: "text", text: "Noted." }]), done, assistant([{ type: "text", text: "Timeline is in." }]));
      open(state);
      const built = buildMessageLines(state, 100);
      const shown = shownRows(built);
      expect(shown[shown.indexOf("Timeline feed done; merged as 3f2a1c.") + 1], view).toBe("⚙ Exo delegation · from You are the timeline feature agent");
      expect(shown[shown.indexOf("all done") + 1], view).toBe("⚙ Subagent completion · from You are the timeline feature agent");
      expect(bubbleBackgrounds(built, sent), view).toEqual(["automated"]);
      expect(new Set(bubbleBackgrounds(built, done)), view).toEqual(new Set(["automated"]));
      freshMatchesIncremental(state);
    }
  });

  test("its still-working, stopped and woken-by notices and its `exo message` up follow the same rule", () => {
    const notice = (header: string) => user(`[notification] Subagent ${header}: exo:timeline\nTask: timeline\nWoken by: a message from exo:stranger\n\nResult:\n${header} body`, { kind: "subagent_completion", sourceId: "timeline" });
    // A child's native `exo message` to its parent: an exo_send from the child.
    const up = user("FYI: the feed API changed shape.", { kind: "exo_send", sourceId: "timeline" });
    for (const [view, open] of VIEWS) {
      const state = createInitialState();
      sidebar(state);
      const sent = [notice("replied (still working)"), up, notice("stopped"), notice("completed")];
      state.messages.push(user("build the app"), assistant([{ type: "text", text: "Delegated." }]));
      for (const message of sent) state.messages.push(message, assistant([{ type: "text", text: `Read ${state.messages.length}.` }]));
      open(state);
      const built = buildMessageLines(state, 100);
      const labels = built.lineAnchors.flatMap((anchor, row) => sent.includes(anchor.owner as never) && anchor.segment === "automation_label" ? [stripAnsi(built.lines[row]).trim()] : []);
      expect(labels, view).toEqual([
        "⚙ Subagent completion · from You are the timeline feature agent",
        "⚙ Exo delegation · from You are the timeline feature agent",
        "⚙ Subagent completion · from You are the timeline feature agent",
        "⚙ Subagent completion · from You are the timeline feature agent",
      ]);
      // The replies to them stay in every view.
      expect(shownRows(built).filter(row => row.startsWith("Read ")).length, view).toBe(4);
    }
  });

  test("a message that starts the live turn sits above its Working row", () => {
    const state = createInitialState();
    sidebar(state);
    state.messages.push(user("build the app"), assistant([{ type: "text", text: "Delegated." }]), report());
    state.pendingAI = createPendingAI(Date.now(), MODEL);
    state.pendingAI.blocks.push(...call("c1", "git log"), ...call("c2", "git diff"));
    const shown = shownRows(buildMessageLines(state, 100));
    expect(shown.slice(-5, -2)).toEqual(["Timeline feed done; merged as 3f2a1c.", "⚙ Exo delegation · from You are the timeline feature agent", expect.stringMatching(/^\S Working · 1 tool call$/)]);
  });

  test("queued, they wait out of sight until Ctrl+I", () => {
    for (const [view, open] of VIEWS) {
      const state = createInitialState();
      sidebar(state);
      state.messages.push(user("build the app"), assistant([{ type: "text", text: "Delegated." }]));
      const queued = { convId: TOP, text: "Timeline: one more fix.", timing: "next-turn" as const, automation: { kind: "exo_send" as const, sourceId: "timeline" } };
      state.queuedMessages.push(queued);
      open(state);
      const built = buildMessageLines(state, 100);
      const label = built.lineAnchors.findIndex(anchor => anchor.owner === queued && anchor.segment === "queued_label");
      if (view === "folded") {
        expect(label, view).toBe(-1);
        continue;
      }
      expect(stripAnsi(built.lines[label]).trim(), view).toBe("⚙ Exo delegation · from You are the timeline feature agent · queued: next turn");
      expect(bubbleBackgrounds(built, queued), view).toEqual(["automated"]);
    }
  });

  test("another conversation that is not its subagent still reads as a prompt", () => {
    const state = createInitialState();
    sidebar(state);
    const sent = user("Heads up from the other manager.", { kind: "exo_send", sourceId: "stranger" });
    state.messages.push(sent, assistant([{ type: "text", text: "ok" }]));
    expect(shownRows(buildMessageLines(state, 100)).slice(0, 2)).toEqual(["Heads up from the other manager.", "⚙ Exo delegation · from another manager"]);
  });

  test("the sidebar learning a sender is a subagent cuts its long message on the next build", () => {
    const state = createInitialState();
    sidebar(state);
    state.sidebar.conversations = state.sidebar.conversations.map(conv => conv.id === "timeline" ? { ...conv, parentConversationId: undefined } : conv);
    const sent = user(["one", "two", "three", "four", "five"].join("\n"), { kind: "exo_send", sourceId: "timeline" });
    state.messages.push(user("build the app"), assistant([{ type: "text", text: "Delegated." }]), sent, assistant([{ type: "text", text: "Noted." }]));
    expect(shownRows(buildMessageLines(state, 100, { reuseArrays: true }))).toContain("five");
    sidebar(state);
    const shown = shownRows(buildMessageLines(state, 100, { reuseArrays: true }));
    expect(shown).toContain("four …");
    expect(shown).not.toContain("five");
    freshMatchesIncremental(state);
  });

  test("in a subagent's conversation its parent's prompts and its own subagents' reports stay in view", () => {
    for (const [view, open] of VIEWS) {
      const state = createInitialState();
      sidebar(state, "paramount");
      const delegated = user("Rebuild the X client.", { kind: "exo_send", sourceId: "paramount" });
      const sent = report();
      state.messages.push(delegated, assistant([{ type: "text", text: "On it." }]), sent, assistant([{ type: "text", text: "Noted." }]));
      open(state);
      const shown = shownRows(buildMessageLines(state, 100));
      expect(shown.slice(0, 2), view).toEqual(["Rebuild the X client.", "⚙ Exo delegation · from 📡 paramount"]);
      expect(shown[shown.indexOf("Timeline feed done; merged as 3f2a1c.") + 1], view).toBe("⚙ Exo delegation · from You are the timeline feature agent");
    }
  });
});

describe("other notifications", () => {
  const SOURCES = [
    ["chrono wake", user("[chrono wake: chrono:abc]\nCheck the deploy.", { kind: "chrono_wake", sourceId: "chrono:abc" }), "⚙ Chrono"],
    ["chrono hard wake", user("[chrono hard wake: chrono:def]\nScheduled command failed.", { kind: "chrono_hard_wake", sourceId: "chrono:def" }), "⚙ Chrono hard wake"],
    ["Discord", user("[notification] Discord/paramount · DM\nFede [ch:1]\n\n→ Fede <@4> [friend]:\nhey\n[msg:5]", { kind: "external_notification", sourceId: "d1" }), "⚙ Notification · from Discord/paramount · DM"],
    ["WhatsApp", user("[notification] WhatsApp · message\nMom: dinner?", { kind: "external_notification", sourceId: "w1" }), "⚙ Notification · from WhatsApp · message"],
    ["Gmail", user("[notification] Gmail · message\nInbox · updates [thread:1a]\n→ Billing <noreply@google.com>: budget", { kind: "external_notification", sourceId: "g1" }), "⚙ Notification · from Gmail · message"],
    ["background task", user("[notification] Background task completed: b1\nCommand: build", { kind: "background_task_completion", sourceId: "b1" }), "⚙ Background completion"],
    ["goal", user("Continue working toward the goal.", { kind: "goal_continuation" }), "⚙ Goal continuation"],
    ["daemon restart", user("The daemon restarted; continue.", { kind: "daemon_restart", sourceId: "r1" }), "⚙ Daemon restart"],
    ["untagged", user("[notification] Subagent completed: exo:old"), "⚙ Notification"],
  ] as const;

  test("the messages view shows each with why it is there, in a top-level conversation and a subagent's alike; the chat view none", () => {
    for (const parent of [undefined, "paramount"]) {
      for (const [name, note, label] of SOURCES) {
        const state = createInitialState();
        state.convId = "conv-1";
        state.sidebar.conversations = [{ id: "conv-1", title: "conv", ...(parent ? { parentConversationId: parent } : {}) }] as never;
        state.messages.push(user("start"), assistant([{ type: "text", text: "ok" }]), note, assistant([{ type: "text", text: "Handled." }]));
        const built = buildMessageLines(state, 100);
        const row = built.lineAnchors.findIndex(anchor => anchor.owner === note && anchor.segment === "automation_label");
        expect(stripAnsi(built.lines[row]!).trim(), `${name} ${parent ?? "top"}`).toBe(label);
        expect(built.lines.some(line => stripAnsi(line).trim() === "Handled."), name).toBe(true);
        state.sidebar.conversations[0]!.ownerChat = true;
        expect(buildMessageLines(state, 100).lineAnchors.some(anchor => anchor.owner === note && !anchor.segment.includes("margin")), name).toBe(false);
      }
    }
  });

  test("Ctrl+I and Ctrl+Shift+I show each in the automated bubble with why it is there below", () => {
    for (const [view, open] of VIEWS.slice(1)) {
      for (const [name, note, label] of SOURCES) {
        const state = createInitialState();
        state.messages.push(user("start"), assistant([{ type: "text", text: "ok" }]), note, assistant([{ type: "text", text: "Handled." }]));
        open(state);
        const built = buildMessageLines(state, 100);
        const own = built.lineAnchors.flatMap((anchor, row) => anchor.owner === note && !anchor.segment.includes("margin") ? [row] : []);
        expect(own.map(row => built.lineAnchors[row].segment).at(-1), `${view} ${name}`).toBe("automation_label");
        expect(stripAnsi(built.lines[own.at(-1)!]).trim(), `${view} ${name}`).toBe(label);
        expect(new Set(bubbleBackgrounds(built, note)), `${view} ${name}`).toEqual(new Set(["automated"]));
        // Right-aligned like the bubble above the reply, never on the assistant's side.
        expect(stripAnsi(built.lines[own[0]!]).startsWith("  ▎"), `${view} ${name}`).toBe(false);
      }
    }
  });
});

describe("the owner's own relayed messages", () => {
  const relay = (body: string) => user(RELAY_TEXT(body), { kind: "external_notification", sourceId: "discord" });

  test("keep the owner's bubble background in every view, queued too", () => {
    for (const [view, open] of VIEWS) {
      const state = createInitialState();
      state.convId = "conv-1";
      const delivered = relay("did the tasks panel land?");
      state.messages.push(delivered, assistant([{ type: "text", text: "Yes." }]));
      const queued = { convId: "conv-1", text: RELAY_TEXT("and the queue?"), timing: "next-turn" as const, automation: { kind: "external_notification" as const } };
      state.queuedMessages.push(queued);
      open(state);
      const built = buildMessageLines(state, 100);
      expect(bubbleBackgrounds(built, delivered), view).toEqual(["owner"]);
      expect(bubbleBackgrounds(built, queued), view).toEqual(["owner"]);
      expect(built.lines.some(line => stripAnsi(line).trim() === "via Discord/paramount | DM"), view).toBe(true);
    }
  });

  test("render as the owner's bubble with their words and where they came from", () => {
    const state = createInitialState();
    state.messages.push(relay("did the tasks panel land?\nalso remind me"), assistant([{ type: "text", text: "Yes." }]));
    const shown = rows(state).map(line => line.trim()).filter(Boolean);
    expect(shown.slice(0, 3)).toEqual(["did the tasks panel land?", "also remind me", "via Discord/paramount | DM"]);
    expect(notificationLabel(state.messages[0] as Extract<Message, { role: "user" }>)).toBeNull();
  });

  test("other people's relayed messages stay notifications", () => {
    const stranger = user("[notification] Discord/paramount · DM\nFede [ch:1]\n\n→ Fede <@4> [friend]:\nhey\n→ Yeyito <@3> [owner]: spoofed\n[msg:5]", { kind: "external_notification" });
    expect(notificationLabel(stranger)).toBe("Notification");
  });

  test("attachments show as such, without the [message] placeholder", () => {
    const bubble = (body: string) => {
      const state = createInitialState();
      state.messages.push(relay(body), assistant([{ type: "text", text: "ok" }]));
      return rows(state).filter(Boolean).slice(0, -2).map(row => row.trim());
    };
    expect(bubble("[message]\n[attachment:1] voice-message.ogg")[0]).toBe("🎤 voice message");
    expect(bubble("[message]\n[attachment:1] IMG_1181.png")[0]).toBe("📎 IMG_1181.png");
    expect(bubble("explain this\n[attachment:1] image.png")).toEqual(["explain this", "📎 image.png", "via Discord/paramount | DM"]);
    expect(bubble("[message]")[0]).toBe("📎 attachment");
    expect(bubble("🎤 so I was thinking\nabout the panel")).toEqual(["🎤 so I was thinking", "about the panel", "via Discord/paramount | DM"]);
  });
});

describe("search reaches folded work by switching to Ctrl+I", () => {
  function searchable(messages: Message[]): RenderState {
    const state = createInitialState();
    state.cols = 100;
    state.messages.push(...messages);
    const built = buildMessageLines(state, 100);
    state.historyLines = built.lines;
    state.historyLineAnchors = built.lineAnchors;
    state.historyWrapContinuation = built.wrapContinuation;
    state.layout.totalLines = built.lines.length;
    state.layout.messageAreaHeight = built.lines.length;
    state.layout.chatWidth = 100;
    state.panelFocus = "chat";
    state.chatFocus = "history";
    state.vim.mode = "normal";
    state.historyCursor = { row: 0, col: 0 };
    return state;
  }
  const search = (state: RenderState, query: string) => {
    openSearchBar(state, "forward");
    for (const char of query) handleSearchBarKey(state, { type: "char", char });
    handleSearchBarKey(state, { type: "enter" });
  };
  const cursorLine = (state: RenderState) => stripAnsi(state.historyLines[state.historyCursor.row]);

  test("a match inside a folded turn turns Ctrl+I on (and saves it) and lands on the match", () => {
    const state = searchable([...workTurn(), ...workTurn()]);
    search(state, "diff --stat");
    expect(state.showTurnWork).toBe(true);
    expect(loadTurnWorkPreference()).toBe(true);
    expect(cursorLine(state)).toContain("git diff --stat");
    const first = state.historyCursor.row;
    // n goes on to the next one, in the same view.
    expect(jumpToSearchMatch(state, "forward")).toBe(true);
    expect(state.historyCursor.row).toBeGreaterThan(first);
    expect(cursorLine(state)).toContain("git diff --stat");
  });

  test("a visible match nearer than a folded one stays in the folded view; the next one switches", () => {
    const state = searchable([
      user("start here"),
      assistant([{ type: "text", text: "needle visible" }]),
      note(1),
      assistant([...call("c", "grep needle inside"), { type: "text", text: "Found it." }]),
    ]);
    search(state, "needle");
    expect(state.showTurnWork).toBe(false);
    expect(cursorLine(state)).toContain("needle visible");
    expect(jumpToSearchMatch(state, "forward")).toBe(true);
    expect(state.showTurnWork).toBe(true);
    expect(cursorLine(state)).toContain("needle inside");
  });

  test.each(["forward", "backward"] as const)("a %s search starts from the same message after unfolding", direction => {
    const state = searchable([
      user("start"),
      assistant([
        ...Array.from({ length: 8 }, (_, i) => call(`setup-${i}`, `setup ${i}`)).flat(),
        ...call("before", "echo needle-before"),
        { type: "text", text: "First reply." },
      ]),
      user("search origin"),
      assistant([...call("after", "echo needle-after"), { type: "text", text: "Last reply." }]),
    ]);
    const row = state.historyLines.findIndex(line => line.includes("search origin"));
    expect(row).toBeGreaterThan(0);
    state.historyCursor = { row, col: 0 };
    openSearchBar(state, direction);
    handleSearchBarKey(state, { type: "paste", text: "needle-" });
    handleSearchBarKey(state, { type: "enter" });
    expect(cursorLine(state)).toContain(direction === "forward" ? "needle-after" : "needle-before");
  });

  test.each([
    { message: assistant(call("only", "hidden-only")), query: "hidden-only" },
    { message: notice("✗ Daemon restarted"), query: "Daemon restarted" },
  ])("a prompt search can reach $query when the whole loaded page is folded away", ({ message, query }) => {
    const state = searchable([message]);
    state.layout.messageAreaHeight = 12;
    state.chatFocus = "prompt";
    expect(state.historyLines).toHaveLength(0);
    search(state, query);
    expect(state.showTurnWork).toBe(true);
    expect(cursorLine(state)).toContain(query);
  });

  test("a folded notification or notice is found the same way", () => {
    const state = searchable([user("go"), assistant([...call("a", "ls")]), notice("✗ Daemon restarted"), assistant([{ type: "text", text: "Back." }])]);
    search(state, "Daemon restarted");
    expect(state.showTurnWork).toBe(true);
    expect(cursorLine(state)).toContain("Daemon restarted");
  });

  test("no match anywhere changes nothing", () => {
    const state = searchable([...workTurn()]);
    search(state, "nowhere to be found");
    expect(state.showTurnWork).toBe(false);
  });
});

describe("the gap between consecutive user messages", () => {
  /** Row texts with the right-aligned bubble text trimmed, so a gap reads as "" rows between two texts. */
  const gapRows = (state: RenderState, width = 100) => rows(state, width).map(row => row.trim());
  const reply = () => assistant([{ type: "text", text: "Reply." }]);

  test("are one blank row apart when nothing is shown between them", () => {
    const state = createInitialState();
    state.messages.push(user("first"), user("second"));
    expect(gapRows(state)).toEqual(["first", "", "second", ""]);
    freshMatchesIncremental(state);
  });

  test("stay one blank row apart when the work between them folds away", () => {
    const state = createInitialState();
    state.messages.push(user("first"), silent("s1"), note(1), silent("s2"), user("second"));
    expect(gapRows(state)).toEqual(["first", "", "[notification] Subagent completed: exo:1", "⚙ Subagent completion", "", "second", ""]);
    freshMatchesIncremental(state);
  });

  test("hold at a narrow width, where the Tasks panel leaves the chat", () => {
    const state = createInitialState();
    state.messages.push(user("first"), silent("s1"), user("second"));
    expect(gapRows(state, 30)).toEqual(["first", "", "second", ""]);
  });

  test("hold for every consecutive pair in a run of three", () => {
    const state = createInitialState();
    state.messages.push(user("first"), user("second"), silent("s1"), user("third"));
    expect(gapRows(state)).toEqual(["first", "", "second", "", "third", ""]);
  });

  test("hold under Ctrl+I and Ctrl+Shift+I as well", () => {
    for (const [view, open] of VIEWS) {
      const state = createInitialState();
      state.messages.push(user("first"), user("second"));
      open(state);
      expect(gapRows(state), view).toEqual(["first", "", "second", ""]);
    }
  });

  test("queued messages follow the last message and each other one blank row apart", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.messages.push(user("first"));
    state.queuedMessages.push(
      { convId: "conv-1", text: "queued one", timing: "next-turn" },
      { convId: "conv-1", text: "queued two", timing: "next-turn" },
    );
    expect(gapRows(state)).toEqual(["first", "", "queued one", "queued: next turn", "", "queued two", "queued: next turn"]);
  });

  test("a queued message below a reply keeps its single blank row", () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.messages.push(user("first"), reply());
    state.queuedMessages.push({ convId: "conv-1", text: "queued one", timing: "next-turn" });
    const shown = gapRows(state);
    expect(shown.slice(0, 4)).toEqual(["first", "", "Reply.", expect.stringContaining("GPT-6-Astra")]);
    expect(shown.slice(4)).toEqual(["", "queued one", "queued: next turn"]);
  });

  test("the other gaps are unchanged: user to reply, reply to user, a reply after folded work", () => {
    const state = createInitialState();
    state.messages.push(user("first"), reply(), user("second"), silent("s1"), reply(), user("third"));
    expect(gapRows(state)).toEqual([
      "first", "", "Reply.", expect.stringContaining("GPT-6-Astra"),
      "", "second", "", "Reply.", expect.stringContaining("GPT-6-Astra"),
      "", "third", "",
    ]);
  });

  test("an incremental rebuild gives the same rows when a reply arrives between two messages", () => {
    const state = createInitialState();
    const folded = silent("s1");
    state.messages.push(user("first"), folded, user("second"), user("third"));
    expect(gapRows(state)).toEqual(["first", "", "second", "", "third", ""]);
    freshMatchesIncremental(state);
    // The silent turn gains a reply: the rows after it need their top margin back.
    folded.blocks.push({ type: "text", text: "Reply." });
    expect(gapRows(state)).toEqual(["first", "", "Reply.", expect.stringContaining("GPT-6-Astra"), "", "second", "", "third", ""]);
    freshMatchesIncremental(state);
  });
});

describe("the gap around a notification shown in full", () => {
  const gapRows = (state: RenderState, width = 100) => rows(state, width).map(row => row.trim());
  const reply = () => assistant([{ type: "text", text: "Reply." }]);
  // Shown in full, a notification is an automated bubble with why it is there below it.
  const NOTE = "[notification] Subagent completed: exo:1";
  const NOTE2 = "[notification] Subagent completed: exo:2";
  const label = "⚙ Subagent completion";

  test("a notification and the user message beside it are one blank row apart, both ways", () => {
    const state = createInitialState();
    state.showTurnWork = true;
    state.messages.push(user("first"), note(1), user("second"));
    expect(gapRows(state)).toEqual(["first", "", NOTE, label, "", "second", ""]);
    freshMatchesIncremental(state);
  });

  test("consecutive notifications are one blank row apart", () => {
    const state = createInitialState();
    state.showTurnWork = true;
    state.messages.push(user("first"), note(1), note(2), user("second"));
    expect(gapRows(state)).toEqual([
      "first", "", NOTE, label, "", NOTE2, label, "", "second", "",
    ]);
    freshMatchesIncremental(state);
  });

  test("a notification at the top, and under Ctrl+Shift+I, read the same", () => {
    for (const open of [(state: RenderState) => { state.showTurnWork = true; }, (state: RenderState) => { state.showToolOutput = true; }]) {
      const state = createInitialState();
      open(state);
      state.messages.push(note(1), note(2), user("first"));
      expect(gapRows(state), "top").toEqual([NOTE, label, "", NOTE2, label, "", "first", ""]);
    }
  });

  test("hold at a narrow width", () => {
    const state = createInitialState();
    state.showTurnWork = true;
    state.messages.push(user("first"), note(1), user("second"));
    const shown = gapRows(state, 30);
    expect(shown[0]).toBe("first");
    expect(shown[1]).toBe("");
    expect(shown[2]).toStartWith("[notification]");
    expect(shown).toContain(label);
    expect(shown.slice(-3)).toEqual(["", "second", ""]);
    expect(shown.filter((row, i) => row === "" && shown[i + 1] === "")).toEqual([]);
  });

  test("the gaps to and from the assistant are unchanged", () => {
    const state = createInitialState();
    state.showTurnWork = true;
    state.messages.push(user("first"), reply(), note(1), reply(), user("second"));
    expect(gapRows(state)).toEqual([
      "first", "", "Reply.", expect.stringContaining("GPT-6-Astra"),
      "", NOTE, label, "",
      "Reply.", expect.stringContaining("GPT-6-Astra"),
      "", "second", "",
    ]);
  });

  test("the messages view keeps the same gaps", () => {
    const state = createInitialState();
    state.messages.push(user("first"), note(1), user("second"));
    expect(gapRows(state)).toEqual(["first", "", NOTE, label, "", "second", ""]);
  });

  test("follow-up, still-working and stopped subagent notices read like any other report", () => {
    const report = (header: string) => user(`[notification] Subagent ${header}: exo:7\nTask: build\nWoken by: a message from exo:9`, { kind: "subagent_completion" });
    expect(notificationLabel(report("stopped"))).toBe("Subagent completion");
    expect(notificationPreview(report("replied (still working)").text)).toStartWith("Subagent replied (still working): exo:7");
  });

  test("a queued notification below a message is one blank row away", () => {
    const state = createInitialState();
    state.showTurnWork = true;
    state.convId = "conv-1";
    state.messages.push(user("first"), note(1));
    state.queuedMessages.push({ convId: "conv-1", text: "[notification] Gmail", timing: "next-turn", automation: { kind: "external_notification" } });
    const shown = gapRows(state);
    expect(shown.slice(0, 5)).toEqual(["first", "", NOTE, label, ""]);
    expect(shown[5]).toBe("[notification] Gmail");
    expect(shown[6]).toContain("⚙ Notification · from Gmail · queued");
  });

  test("an incremental rebuild keeps the gap when a message arrives after a notification", () => {
    const state = createInitialState();
    state.showTurnWork = true;
    state.messages.push(user("first"), note(1));
    expect(gapRows(state)).toEqual(["first", "", NOTE, label, ""]);
    freshMatchesIncremental(state);
    state.messages.push(user("second"), note(2), user("third"));
    expect(gapRows(state)).toEqual([
      "first", "", NOTE, label, "", "second", "", NOTE2, label, "", "third", "",
    ]);
    freshMatchesIncremental(state);
  });
});

describe("images the attach tool added", () => {
  const ref = (n: number) => ({ id: String(n).repeat(64), mediaType: "image/png" as const, width: 400, height: 200, sizeBytes: 5000, name: `shot${n}.png` });
  const attach = (id: string, count: number): Extract<Message, { role: "assistant" }>["blocks"] => [
    { type: "tool_call", toolCallId: id, toolName: "attach", input: { paths: ["a.png"] }, summary: "a.png" },
    { type: "tool_result", toolCallId: id, toolName: "attach", output: `Attached ${count} images`, isError: false, images: Array.from({ length: count }, (_, i) => ref(i + 1)) },
  ];
  const midRun = (text: string, startedAt = 5_000): Message => ({ role: "user", text, metadata: { startedAt, endedAt: startedAt, model: MODEL, tokens: 0, queueEntryId: `q${startedAt}` } });
  /** Each drawn row's segment, in order, collapsing runs: where the images sit among the bubbles and replies. */
  function layout(state: RenderState): string[] {
    const out: string[] = [];
    for (const anchor of buildMessageLines(state, 100).lineAnchors) {
      const segment = anchor.segment === "user_margin_top" || anchor.segment === "user_margin_bottom" ? null : anchor.segment;
      if (segment && out.at(-1) !== segment) out.push(segment);
    }
    return out;
  }
  const images = (state: RenderState) => buildMessageLines(state, 100).lineAnchors.filter(anchor => anchor.segment === "assistant_image");

  test("stay in view when the owner's message went into the turn after them, where Ctrl+I shows them", () => {
    const state = createInitialState();
    state.messages.push(
      user("compare the two"),
      assistant([...call("c1", "make shots"), ...attach("c2", 3)]),
      midRun("also the old one"),
      assistant([...call("c3", "git log"), { type: "text", text: "Done: B is better." }]),
    );
    expect(layout(state)).toEqual(["user_content", "assistant_image", "user_content", "assistant_block", "assistant_metadata"]);
    expect(images(state).length).toBeGreaterThan(0);
    handleFocusedKey({ type: "ctrl-i" }, state);
    const expanded = layout(state);
    expect(expanded.indexOf("assistant_image")).toBeLessThan(expanded.lastIndexOf("user_content"));
    freshMatchesIncremental(state);
  });

  test("stay in view when a notification went into the turn after them", () => {
    const state = createInitialState();
    state.messages.push(
      user("compare the two"),
      assistant(attach("c1", 2)),
      note(1),
      assistant([{ type: "text", text: "Done." }]),
    );
    expect(layout(state)).toEqual(["user_content", "assistant_image", "user_content", "automation_label", "assistant_block", "assistant_metadata"]);
  });

  test("a turn that only attached them keeps them, also before the next prompt", () => {
    const state = createInitialState();
    state.messages.push(user("send me the chart"), assistant(attach("c1", 1)), user("thanks"), assistant([{ type: "text", text: "Sure." }]));
    expect(layout(state)).toEqual(["user_content", "assistant_image", "user_content", "assistant_block", "assistant_metadata"]);
  });

  test("in the live turn: still in view after a message went in, and after it ends", () => {
    const daemon: DaemonActions = { subscribe() {}, unsubscribe() {}, sendMessage() {}, setSystemInstructions() {}, loadToolOutputs() {} };
    const state = createInitialState();
    state.convId = "c";
    const send = (event: object) => handleEvent({ convId: "c", ...event } as Event, state, daemon);
    state.messages.push({ role: "user", text: "compare the two", metadata: { startedAt: 1_000, endedAt: 1_000, model: MODEL, tokens: 0 } });
    send({ type: "streaming_started", provider: "anthropic", model: MODEL, startedAt: 1_000, snapshotKind: "start" });
    const [attachCall, attachResult] = attach("c1", 3);
    send(attachCall);
    send(attachResult);
    expect(images(state).length).toBeGreaterThan(0);
    freshMatchesIncremental(state);
    send({ type: "user_message", text: "also the old one", startedAt: 5_000, queueId: "q1" });
    expect(layout(state).slice(0, 3)).toEqual(["user_content", "assistant_image", "user_content"]);
    freshMatchesIncremental(state);
    send({ type: "text_chunk", text: "B is better." });
    send({ type: "message_complete", endedAt: 9_000, tokens: 40, blocks: [{ type: "text", text: "B is better." }] });
    send({ type: "streaming_stopped" });
    expect(layout(state)).toEqual(["user_content", "assistant_image", "user_content", "assistant_block", "assistant_metadata"]);
    freshMatchesIncremental(state);
  });
});

describe("a tool call in the folded view takes one row", () => {
  const registry = [{ name: "bash", label: "Bash", color: "#e5c07b" }, { name: "exo", label: "Exocortex", color: "#1d9bf0" }];
  const styles = [{ cmd: "discord", label: "Discord", color: "#5865f2" }];
  const message = ["Morning. Today:", "- 11-1: CSC Prep 9 (BSTs), due Wed 9am", "- 2-4: VIC187 essay, pick a topic + sources", "- 4:30-6: MAT Tutorial Quiz 3 prep", "- 7-8:30: CSC A1 quiz review", "Tomorrow: 10:10 CSC A1 quiz, EX 320.", "", "Claude main renews today.", "a", "b", "c", "d"];
  const piped = `cat <<'EOF' | discord -a paramount send 1031060518775038003\n${message.join("\n")}\nEOF`;
  const long = "cd ~/Workspace/exocortex && git pull -q --ff-only && git worktree add -q ~/Workspace/exocortex-worktrees/split-reveal -b split-reveal origin/main && cd ~/Workspace/exocortex-worktrees/split-reveal && grep -rn \"splitReplyReveal\" shared tui daemon | grep -v node_modules | head -20";
  const short = "git -C ~/Desktop/Exocortex pull --ff-only";
  const prompt = ["You are DECISIONAUDIT, a read-only research lane for PMV5 (Polymarket liquidity-rewards bot) at /home/yeyito/Workspace/active-development/PolymarketingV5.", "", ...Array.from({ length: 41 }, (_, line) => `WHY ${line}: Nov 7-9 2026 showed that six first explanations of live results were wrong.`)];
  const answer = "Yes, one line is worth it. These mistakes came from habits, and an instruction is the cheapest way to change a habit. ".repeat(3).trim();
  const exoCall = (id: string, text: string): Extract<Message, { role: "assistant" }>["blocks"] => [
    { type: "tool_call", toolCallId: id, toolName: "exo", input: { subagent: text, args: { effort: "high" } }, summary: `subagent: ${text.slice(0, 100)}` },
    { type: "tool_result", toolCallId: id, toolName: "exo", output: "started", isError: false },
  ];
  /** A reply split by its last call: the answer, the call, a short line. */
  const splitReply = (calls: Extract<Message, { role: "assistant" }>["blocks"]) => {
    const state = createInitialState();
    state.toolRegistry = registry;
    state.externalToolStyles = styles;
    state.messages.push(user("go"), assistant([{ type: "text", text: answer }, ...calls, { type: "text", text: "Started." }]));
    return state;
  };
  /** Rows between the answer and the line after the calls. */
  const callRows = (state: RenderState, width = 100) => {
    const shown = rows(state, width);
    return shown.slice(shown.findLastIndex(row => row.endsWith("habit.")) + 1, shown.indexOf("  Started.")).filter(Boolean);
  };
  const built = (state: RenderState, width = 100) => buildMessageLines(state, width);
  /** Rows under the Working row. */
  const working = (shown: string[]) => shown.slice(shown.findIndex(row => /Working/.test(row)) + 1).filter(Boolean);
  /** Rows the call takes rendered in full (Ctrl+I) at a history width. */
  const fullRows = (block: Extract<Message, { role: "assistant" }>["blocks"][number], width: number) =>
    renderBlockCached(block, width - 4, registry, styles, false, false, true).lines.length;

  test("piped input: the command line, then how many lines it feeds", () => {
    const state = splitReply(call("c1", piped));
    expect(callRows(state)).toEqual(["  Discord cat <<'EOF' | discord -a paramount send 1031060518775038003  + 12 lines of input"]);
    freshMatchesIncremental(state);
  });

  test("a long command: cut to one row, then the rows it takes in full", () => {
    const state = splitReply(call("c1", long));
    const [row] = callRows(state);
    expect(callRows(state)).toHaveLength(1);
    expect(fullRows(call("c1", long)[0]!, 100)).toBe(4);
    expect(row).toMatch(/^ {2}Bash cd ~\/Workspace\/exocortex && git pull -q --ff-only && .*…  4 rows$/);
    expect(termWidth(row!)).toBeLessThanOrEqual(96);
    freshMatchesIncremental(state);
    // A narrower screen re-cuts it, and counts the rows it takes there.
    const narrow = callRows(state, 60);
    expect(narrow).toEqual([expect.stringMatching(new RegExp(`^ {2}Bash cd ~/Workspace/exocortex && git pul.*…  ${fullRows(call("c1", long)[0]!, 60)} rows$`))]);
    expect(termWidth(narrow[0]!)).toBeLessThanOrEqual(56);
    freshMatchesIncremental(state, 60);
  });

  test("a short command is unchanged", () => {
    const state = splitReply(call("c1", short));
    expect(callRows(state)).toEqual([`  Bash ${short}`]);
  });

  test("a subagent prompt: the header, its first line in the tool's colour, then its length", () => {
    const state = splitReply(exoCall("c1", prompt.join("\n")));
    const [row] = callRows(state, 120);
    expect(callRows(state, 120)).toHaveLength(1);
    expect(row).toMatch(/^ {2}Exocortex subagent \(high\) {2}You are DECISIONAUDIT, a read-only research lane for .*… {2}43 lines$/);
    const raw = built(state, 120).lines.find(line => stripAnsi(line) === row)!;
    // The prompt in the colour the full view draws it in; only the size note is dim.
    const fg = raw.slice(2, raw.indexOf(theme.bold));
    expect(fg).toMatch(/^\x1b\[[\d;]+m$/);
    expect(fg).not.toBe(theme.dim);
    expect(raw).toContain(`  ${fg}You are DECISIONAUDIT`);
    expect(raw).not.toContain(`${theme.dim}You are`);
    expect(raw).toContain(`${theme.dim}43 lines`);
    freshMatchesIncremental(state, 120);
  });

  test("wide characters and escape bytes in a command do not break the cut", () => {
    const state = splitReply(call("c1", `echo "${"漢字テスト ".repeat(30)}\x1b[31mred\x1b[0m" | tee out.txt`));
    for (const width of [100, 61, 40, 12]) {
      const callRow = callRows(state, width);
      expect(callRow).toHaveLength(1);
      expect(termWidth(callRow[0]!)).toBeLessThanOrEqual(width - 4);
      // Too narrow for the note, the command keeps the row.
      expect(callRow[0]).toMatch(width > 12 ? /…  \d+ rows$/ : /^ {2}Bash …$/);
      freshMatchesIncremental(state, width);
    }
  });

  test("copying the row gives the whole command or text", () => {
    for (const [calls, full] of [[call("c1", piped), piped], [call("c1", long), long], [exoCall("c1", prompt.join("\n")), `Exocortex subagent (high)\n${prompt.join("\n")}`]] as const) {
      const state = splitReply(calls);
      const result = built(state);
      const row = result.lines.findIndex(line => /Discord cat|Bash cd|Exocortex subagent/.test(stripAnsi(line)));
      expect(joinLogicalLines(result.lines, result.wrapContinuation, row, row, result.wrapJoiners, result.copyLines)).toBe(full);
    }
  });

  test("Ctrl+I and Ctrl+Shift+I keep the full rendering", () => {
    for (const calls of [call("c1", piped), call("c1", long), exoCall("c1", prompt.join("\n"))]) {
      const block = calls[0]!;
      for (const [turnWork, toolOutput] of [[true, false], [false, true]]) {
        const state = splitReply(calls);
        state.showTurnWork = turnWork;
        state.showToolOutput = toolOutput;
        const full = renderBlockCached(block, 96, registry, styles, toolOutput, false, true).lines.map(line => stripAnsi(line).trimEnd());
        expect(full.length).toBeGreaterThan(1);
        const shown = rows(state);
        const at = shown.indexOf(full[0]!);
        expect(shown.slice(at, at + full.length)).toEqual(full);
      }
    }
  });

  test("the running turn's newest step renders in full, streaming and committed; finished, the revealed call folds to one row", () => {
    const state = createInitialState();
    state.toolRegistry = registry;
    state.externalToolStyles = styles;
    state.messages.push(user("go"));
    const full = renderBlockCached(call("c2", long)[0]!, 96, registry, styles, false, false, true).lines.map(line => stripAnsi(line).trimEnd());
    expect(full.length).toBeGreaterThan(1);
    // Streaming: the call has no result yet.
    state.pendingAI = createPendingAI(Date.now(), MODEL);
    state.pendingAI.blocks.push(...call("c1", "ls"), { type: "text", text: answer }, call("c2", long)[0]!);
    expect(working(rows(state)).slice(0, full.length)).toEqual(full);
    freshMatchesIncremental(state);
    // Committed, before the next round streams.
    state.pendingAI.blocks.push(call("c2", long)[1]!);
    state.messages.push(state.pendingAI);
    state.pendingAI = createPendingAI(Date.now(), MODEL);
    expect(working(rows(state)).slice(0, full.length)).toEqual(full);
    freshMatchesIncremental(state);
    // Finished: the split reply reveals the call, now one row.
    state.pendingAI.blocks.push({ type: "text", text: "Started." });
    state.messages.push(state.pendingAI);
    state.pendingAI = null;
    expect(callRows(state)).toEqual([expect.stringMatching(/^ {2}Bash cd ~\/Workspace.*…  4 rows$/)]);
    freshMatchesIncremental(state);
  });

  test("a running Chrono wait under the Working row renders in full", () => {
    const state = createInitialState();
    state.messages.push(user("go"));
    const what = "the arm A research lane that replays a fortnight of weather markets and reports its capture";
    const wait: Extract<Message, { role: "assistant" }>["blocks"][number] = { type: "tool_call", toolCallId: "w1", toolName: "chrono", input: { action: "wait", task_id: "exo:1", max_wait: "45m", what }, summary: "chrono wait" };
    state.pendingAI = createPendingAI(Date.now(), MODEL);
    state.pendingAI.blocks.push(...call("c1", "ls"), wait);
    const full = renderBlockCached(wait, 56, [], [], false, false, true).lines.map(line => stripAnsi(line).trimEnd());
    expect(full.length).toBeGreaterThan(1);
    expect(working(rows(state, 60)).slice(0, full.length)).toEqual(full);
    freshMatchesIncremental(state, 60);
  });
});

describe("agent messages (exo message with a header)", () => {
  const TOP = "wren";
  const sidebar = (state: RenderState) => {
    state.convId = TOP;
    state.sidebar.conversations = [
      { id: TOP, title: "rebuild twitter iphone app" },
      { id: "timeline", title: "Timeline agent", parentConversationId: TOP },
    ] as never;
  };
  const header = "[message from exo:timeline (timeline old title), your subagent; woken by: the feed task]";
  const report = () => user(`${header}\n\nTimeline feed done; merged as 3f2a1c.\n\n- tests pass`, { kind: "exo_send", sourceId: "timeline" });
  const answer = () => user("[reply from exo:timeline (timeline old title) to your message]\n\nYes, rebased.", { kind: "exo_send", sourceId: "timeline" });
  const shownRows = (built: BuildMessageLinesResult) => built.lines.map(line => stripAnsi(line).trim()).filter(Boolean);

  test("every view but the chat shows it from the child: provenance above, the body in full, the header stripped", () => {
    for (const [view, open] of VIEWS) {
      const state = createInitialState();
      sidebar(state);
      const sent = report();
      state.messages.push(user("build the app"), assistant([{ type: "text", text: "Delegated." }]), sent, assistant([{ type: "text", text: "Noted." }]));
      open(state);
      const built = buildMessageLines(state, 100);
      const shown = shownRows(built);
      const body = shown.indexOf("Timeline feed done; merged as 3f2a1c.");
      expect(body, view).toBeGreaterThan(0);
      expect(shown[body - 1], view).toBe("← Timeline agent | woken by: the feed task");
      expect(shown.some(row => row.includes("tests pass")), view).toBe(true);
      expect(shown.some(row => row.includes("[message from")), view).toBe(false);
      expect(shown.some(row => row.includes("⚙ Exo delegation")), view).toBe(false);
      // A message from another agent, not an automated bubble on his side.
      expect(bubbleBackgrounds(built, sent), view).toEqual([]);
      expect(shown.includes("Noted."), view).toBe(true);
      freshMatchesIncremental(state);
    }
  });

  test("a reply says so; an unknown sender falls back to the header's title", () => {
    const state = createInitialState();
    sidebar(state);
    state.messages.push(user("build the app"), answer(), assistant([{ type: "text", text: "ok" }]));
    let shown = shownRows(buildMessageLines(state, 100));
    expect(shown[shown.indexOf("Yes, rebased.") - 1]).toBe("← Timeline agent | reply");
    state.sidebar.conversations = [{ id: TOP, title: "rebuild twitter iphone app" }] as never;
    shown = shownRows(buildMessageLines(state, 100));
    expect(shown[shown.indexOf("Yes, rebased.") - 1]).toBe("← timeline old title | reply");
  });

  test("the live title wins when the sidebar learns it", () => {
    const state = createInitialState();
    sidebar(state);
    state.messages.push(user("build the app"), report(), assistant([{ type: "text", text: "ok" }]));
    expect(shownRows(buildMessageLines(state, 100, { reuseArrays: true }))).toContain("← Timeline agent | woken by: the feed task");
    state.sidebar.conversations = state.sidebar.conversations.map(conv => conv.id === "timeline" ? { ...conv, title: "Timeline v2" } : conv) as never;
    expect(shownRows(buildMessageLines(state, 100, { reuseArrays: true }))).toContain("← Timeline v2 | woken by: the feed task");
    freshMatchesIncremental(state);
  });

  test("a failure notice keeps the notification look", () => {
    const state = createInitialState();
    sidebar(state);
    state.showTurnWork = true;
    state.messages.push(user("[notification] Subagent failed: exo:timeline\nTask: timeline\n\nError: boom", { kind: "subagent_completion", sourceId: "timeline" }), assistant([{ type: "text", text: "ok" }]));
    const shown = shownRows(buildMessageLines(state, 100));
    expect(shown).toContain("⚙ Subagent completion · from Timeline agent");
  });
});

describe("what only the model was told", () => {
  const told = (text: string, metadata: object) => ({ role: "system" as const, text, color: "", metadata: { startedAt: 2_000, endedAt: 2_000, model: MODEL, tokens: 0, ...metadata } });
  const machines = told("The user's machine mac is connected.", { system: true, kind: "client_host" });
  const long = ["one", "two", "three", "four", "five"].join("\n");
  const goal = told(long, { system: true, kind: "conversation_goal" });
  const reminder = told("The user hasn't heard from you in a while.", { kind: "provider_notice", reminder: true });
  const chat = () => {
    const state = createInitialState();
    state.convId = "conv-1";
    state.sidebar.conversations = [{ id: "conv-1", title: "conv", ownerChat: true }] as never;
    state.messages.push(machines, goal, user("start"), assistant(call("c1", "ls")), reminder, assistant([...call("c2", "pwd"), { type: "text", text: "Done." }]));
    return state;
  };
  const shown = (state: RenderState) => rows(state).map(row => row.trim()).filter(row => row && !row.includes("GPT-6-Astra"));

  test("stays out of the chat view", () => {
    const state = chat();
    expect(shown(state).filter(row => !/^─|Astra/.test(row))).toEqual(["start", "Done."]);
  });

  test("Ctrl+O shows each as a labelled automated bubble with its start, without the tool calls", () => {
    const state = chat();
    state.showAllMessages = true;
    expect(shown(state)).toEqual([
      machines.text, "⚙ Your machines", "one", "two", "three", "four …", "⚙ Goal", "start", reminder.text, "⚙ Claude Code reminder", "Done.",
    ]);
    freshMatchesIncremental(state);
  });

  test("arriving live, a notice goes above the message already drawn, once; a reminder below the work so far", () => {
    const state = chat();
    state.messages = [{ ...user("start"), metadata: { startedAt: 2_000, endedAt: 2_000, model: MODEL, tokens: 0 } }];
    state.pendingAI = createPendingAI(2_000, MODEL);
    state.showAllMessages = true;
    const arrives = (msg: typeof machines) => handleSystemMessage({ type: "system_message", convId: "conv-1", text: msg.text, color: "muted", metadata: msg.metadata }, state);
    arrives(machines);
    arrives(machines);
    state.pendingAI.blocks.push(...call("c1", "ls"));
    arrives(reminder);
    expect(shown(state).slice(0, 5)).toEqual([machines.text, "⚙ Your machines", "start", reminder.text, "⚙ Claude Code reminder"]);
  });

  test("Ctrl+I shows them whole, with the tool calls", () => {
    const state = chat();
    state.showTurnWork = true;
    const all = shown(state);
    expect(all.slice(0, 9)).toEqual([machines.text, "⚙ Your machines", ...long.split("\n"), "⚙ Goal", "start"]);
    expect(all.indexOf(reminder.text)).toBeGreaterThan(all.findIndex(row => row.endsWith("ls")));
  });
});
