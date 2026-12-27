import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import * as chatrefs from "./chatrefs";
import { createPendingAI } from "./messages";
import { advanceDeferredHistoryRender, hasDeferredHistoryRenderWork, invalidateHistoryRenderCache } from "./historylayout";
import { render } from "./render";
import { createInitialState, type RenderState } from "./state";
import { invalidateFrame } from "./frame";
import { hexToAnsi, theme } from "./theme";
import { termWidth } from "./textwidth";
import { cursor_block, cursor_underline, hide_cursor, show_cursor } from "./terminal";
import { handleFocusedKey } from "./focus";
import { SIDEBAR_WIDTH } from "./sidebar";
import { renderUserMessage } from "./blockrenderer";
import { scrollToTop } from "./chat";
import { handleUserMessage } from "./events/streaming";
import { TerminalScreen } from "./testhelpers/terminalscreen";

function captureRenderOutput(state: RenderState): string {
  let out = "";
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stdout.write;
  try {
    render(state);
  } finally {
    process.stdout.write = origWrite as typeof process.stdout.write;
  }
  return out;
}

function renderSilently(state: RenderState): void {
  void captureRenderOutput(state);
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function stripCsi(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
}

function positionedWrites(output: string): Array<{ row: number; col: number; text: string }> {
  const moveRe = /\x1b\[(\d+);(\d+)H/g;
  const writes: Array<{ row: number; col: number; start: number; text: string }> = [];
  let current: { row: number; col: number; start: number; text: string } | null = null;
  for (let match = moveRe.exec(output); match !== null; match = moveRe.exec(output)) {
    if (current) {
      current.text = output.slice(current.start, match.index);
      writes.push(current);
    }
    current = { row: Number(match[1]), col: Number(match[2]), start: moveRe.lastIndex, text: "" };
  }
  if (current) {
    current.text = output.slice(current.start);
    writes.push(current);
  }
  return writes;
}

function makeState(): RenderState {
  const state = createInitialState();
  state.cols = 120;
  state.rows = 40;
  state.messages = [
    { role: "user", text: "hello", metadata: null },
    {
      role: "assistant",
      blocks: [{ type: "text", text: "# Heading\n\nSome **markdown** content that wraps across lines." }],
      metadata: null,
    },
  ];
  return state;
}

describe("render caching and frame diffing", () => {
  test("the open sidebar survives a one-row terminal during resize", () => {
    const state = makeState();
    state.sidebar.open = true;
    renderSilently(state);
    state.rows = 1;
    renderSilently(state);
    state.rows = 40;
    expect(captureRenderOutput(state)).toContain("Heading");
  });

  for (const mode of ["normal", "visual", "visual-line"] as const) {
    for (const key of ["<", ">"]) {
      test(`${mode} ${key}${key} uses an underline cursor only while pending`, () => {
        const state = makeState();
        state.inputBuffer = "text";
        state.vim.mode = mode;
        expect(captureRenderOutput(state)).toContain(cursor_block);
        handleFocusedKey({ type: "char", char: key }, state);
        expect(captureRenderOutput(state)).toContain(cursor_underline);
        handleFocusedKey({ type: "char", char: key }, state);
        expect(captureRenderOutput(state)).toContain(cursor_block);
        expect(state.vim.pendingKeys).toBe("");
      });
    }
  }

  for (const automated of [false, true]) {
    test(`incremental ${automated ? "automated" : "regular"} queue labels cannot autowrap into the sidebar`, () => {
      const state = makeState();
      // Automated queued messages only show with every turn's work (Ctrl+O).
      state.showTurnWork = true;
      state.convId = "conv-1";
      state.sidebar.open = true;
      state.messages = [];
      state.rows = 20;
      for (const chatWidth of [24, 12, 60]) {
        state.cols = SIDEBAR_WIDTH + chatWidth;
        state.queuedMessages = [];
        invalidateHistoryRenderCache(state);
        captureRenderOutput(state);
        state.queuedMessages.push({
          convId: state.convId, text: "Queued", timing: "next-turn",
          ...(automated ? { automation: { kind: "background_task_completion" as const } } : {}),
        });
        invalidateHistoryRenderCache(state);
        const output = captureRenderOutput(state);
        const label = state.historyLines[state.historyLineAnchors.findIndex(a => a.segment === "queued_label")];
        expect(label).toBeDefined();
        const labelWrite = positionedWrites(output).find(write => write.text.includes(label));
        expect(labelWrite).toBeDefined();
        expect(labelWrite!.col).toBe(SIDEBAR_WIDTH + 1);
        expect(labelWrite!.col - 1 + termWidth(stripCsi(labelWrite!.text))).toBeLessThanOrEqual(state.cols);
        // The subsequent identical frame does not repair any accidental wrap.
        expect(captureRenderOutput(state)).toBe("");
      }
    });
  }

  for (const sidebarOpen of [false, true]) {
    for (const phase of ["probing", "loading"] as const) {
      test(`SSH ${phase} keeps the top bar without a prompt (sidebar ${sidebarOpen})`, () => {
        const state = makeState();
        state.sidebar.open = sidebarOpen;
        state.vim.mode = "insert";
        const chatCol = sidebarOpen ? SIDEBAR_WIDTH + 1 : 1;
        const chatW = state.cols - chatCol + 1;
        state.inputBuffer = "Private local draft\nwith another line";
        state.cursorPos = state.inputBuffer.length;
        state.hasChosenProvider = true;
        state.sshConnecting = { phase, message: "Connecting through SSH alias whale…" };

        const output = captureRenderOutput(state);
        const writes = positionedWrites(output);
        expect(writes.some(w => w.row === 1 && w.col === chatCol && w.text.includes("Exocortex"))).toBe(true);
        const separators = writes.filter(w => w.col === chatCol
          && w.text.includes(`${theme.dim}${"─".repeat(chatW)}${theme.reset}`));
        expect(separators.map(w => w.row)).toEqual([2]);
        expect(stripCsi(output)).not.toMatch(/[INV] > /);
        expect(output).toContain("Connecting through SSH alias whale");
        expect(output).not.toContain("Private local draft");
        expect(output).not.toContain(state.model);
        expect(output).not.toContain("Context:");
        expect(output).not.toContain(show_cursor);
        expect(state.inputBuffer).toBe("Private local draft\nwith another line");

        state.sshConnecting = null;
        const restored = captureRenderOutput(state);
        expect(restored).toContain("Private local draft");
        expect(restored).toContain(show_cursor);
      });
    }
  }

  test("SSH progress uses the full area below the top bar on short terminals", () => {
    const state = makeState();
    state.cols = 24;
    state.rows = 9;
    state.vim.mode = "normal";
    state.sshConnecting = { phase: "probing", message: "Connecting through SSH alias whale… ".repeat(30) };
    const writes = positionedWrites(captureRenderOutput(state));
    expect(writes.some(w => stripCsi(w.text).includes("N > "))).toBe(false);
    const progress = writes.filter(w => w.text.includes(theme.warning));
    expect(progress.length).toBe(state.rows - 2);
    for (const write of progress) {
      expect(write.row).toBeGreaterThanOrEqual(3);
      expect(write.row).toBeLessThanOrEqual(state.rows);
      expect(termWidth(stripCsi(write.text))).toBeLessThanOrEqual(state.cols);
    }
  });

  test("SSH progress hides old content, survives transcript replacement, and restores it on cancellation", () => {
    const state = makeState();
    state.sidebar.open = true;
    state.sidebar.conversations = [{
      id: "local", provider: state.provider, model: state.model,
      effort: state.effort, fastMode: state.fastMode, createdAt: 1, updatedAt: 2,
      messageCount: 1, title: "Old local conversation", marked: false,
      pinned: false, streaming: false, unread: false, sortOrder: 0,
    }];
    const before = captureRenderOutput(state);
    expect(before).toContain("Old local conversation");
    state.convId = "local";
    state.sshConnecting = { phase: "probing", message: "Connecting through SSH alias whale…" };
    const progress = captureRenderOutput(state);
    expect(progress).toContain("Connecting through SSH alias whale");
    expect(progress).not.toContain("Esc to cancel");
    expect(progress).not.toContain("Ctrl+C to quit");
    expect(progress).not.toContain("Old local conversation");
    expect(progress).not.toContain("hello");
    expect(progress).toContain(hide_cursor);
    // Even saved-scroll backfill must not suppress the connecting frame.
    state.convId = "local";
    state.conversationScroll.pendingRestore = {
      convId: "local", mode: "percentage", percentage: 0.25, waitForInitialBackfill: true,
    };
    state.messages = [{ role: "user", text: "Startup transcript", metadata: null }];
    invalidateFrame(state);
    expect(captureRenderOutput(state)).toContain("Connecting through SSH alias whale");
    state.conversationScroll.pendingRestore = null;
    state.sshConnecting = null;
    const restored = captureRenderOutput(state);
    expect(restored).toContain("Old local conversation");
    expect(restored).toContain("Startup transcript");
    expect(restored).not.toContain("Connecting through SSH alias whale");
  });

  test("does not present the partial opening window before restoring a saved position", () => {
    const state = makeState();
    state.convId = "source";
    expect(captureRenderOutput(state)).not.toBe("");
    const previouslyPresentedLines = state.historyLines;

    state.convId = "target";
    state.messages = [{ role: "user", text: "target opening-window bottom", metadata: null }];
    state.scrollOffset = 0;
    state.conversationScroll.pendingRestore = {
      convId: "target",
      mode: "percentage",
      percentage: 0.25,
      waitForInitialBackfill: true,
    };

    expect(captureRenderOutput(state)).toBe("");
    expect(state.historyLines).toBe(previouslyPresentedLines);
    expect(state.conversationScroll.pendingRestore?.waitForInitialBackfill).toBe(true);

    state.conversationScroll.pendingRestore.waitForInitialBackfill = false;
    const restoredOutput = captureRenderOutput(state);
    expect(stripCsi(restoredOutput)).toContain("target opening-window bottom");
    expect(state.conversationScroll.pendingRestore).toBeNull();
  });

  test("preserves the sidebar background and border beside an expanded BTW panel", () => {
    const state = makeState();
    state.sidebar.open = true;
    state.btw = {
      sessionId: "btw-1",
      sourceConvId: "conv-1",
      query: "Summarize this conversation",
      provider: "openai",
      model: "gpt-5.4",
      startedAt: 100,
      endedAt: 200,
      phase: "complete",
      blocks: [{ type: "text", text: ["one", "two", "three", "four", "five"].join("\n") }],
      turns: [{
        id: "btw-1",
        query: "Summarize this conversation",
        startedAt: 100,
        endedAt: 200,
        phase: "complete",
        blocks: [{ type: "text", text: ["one", "two", "three", "four", "five"].join("\n") }],
        text: ["one", "two", "three", "four", "five"].join("\n"),
        status: "complete",
      }],
      text: ["one", "two", "three", "four", "five"].join("\n"),
      status: "complete",
      scrollOffset: 0,
      streamingResponseAutoscroll: null,
      maxScroll: 0,
      viewportRows: 1,
      historyCursor: { row: 0, col: 0 },
      historyCurswant: null,
      historyVisualAnchor: { row: 0, col: 0 },
      historyLines: [],
      historyWrapContinuation: [],
      historyWrapJoiners: [],
      historyCopyLines: [],
      historyMessageBounds: [],
      historyLineAnchors: [],
    };

    const writes = positionedWrites(captureRenderOutput(state));
    const panelTop = writes.find(write => (
      write.col === SIDEBAR_WIDTH + 1
      && stripAnsi(write.text).includes("Summarize this conversation")
    ));
    expect(panelTop).toBeDefined();

    for (let row = panelTop!.row; row < panelTop!.row + 7; row++) {
      const sidebarRow = writes.find(write => (
        write.row === row
        && write.col === 1
        && stripAnsi(write.text).endsWith("│")
      ));
      expect(sidebarRow).toBeDefined();
      expect(termWidth(stripAnsi(sidebarRow!.text))).toBe(SIDEBAR_WIDTH);
    }
  });

  test("reuses cached history lines when only the prompt changes", () => {
    const state = makeState();

    renderSilently(state);
    const firstLines = state.historyLines;
    const firstBounds = state.historyMessageBounds;

    state.inputBuffer = "/help";
    state.cursorPos = state.inputBuffer.length;
    renderSilently(state);

    expect(state.historyLines).toBe(firstLines);
    expect(state.historyMessageBounds).toBe(firstBounds);
  });

  test("invalidates cached history when the older-history loading row appears", () => {
    const state = makeState();
    renderSilently(state);
    expect(state.historyLines.some((line) => stripAnsi(line).includes("Loading..."))).toBe(false);

    state.historyLoadingOlder = true;
    state.historyLoadingStartedAt = Date.now();
    renderSilently(state);

    expect(state.historyLines.some((line) => stripAnsi(line).includes("Loading..."))).toBe(true);
  });

  test("invalidates cached history when the clock or the local day changes", () => {
    try {
      setSystemTime(new Date(2026, 9, 23, 23, 50));
      const state = makeState();
      state.messages[1].metadata = {
        startedAt: new Date(2026, 9, 23, 22, 39).getTime(), endedAt: new Date(2026, 9, 23, 22, 41).getTime(),
        model: state.model, tokens: 1,
      };
      renderSilently(state);
      const text = () => stripAnsi(state.historyLines.join("\n"));
      expect(text()).toContain("| 10:41pm");

      state.clock = "24h";
      renderSilently(state);
      expect(text()).toContain("| 22:41");

      setSystemTime(new Date(2026, 9, 24, 0, 5));
      renderSilently(state);
      expect(text()).toContain("| yesterday 22:41");
    } finally {
      setSystemTime();
    }
  });

  test("invalidates cached history when diagnostics changes without replacing messages", () => {
    const state = makeState();
    state.showDiagnostics = false;
    state.messages[1].metadata = {
      startedAt: 1_000, endedAt: 3_000, model: state.model, tokens: 1234,
      generationThroughput: { provider: state.provider, model: state.model, rates: [617] },
    };
    renderSilently(state);
    const firstLines = state.historyLines;
    expect(stripAnsi(firstLines.join("\n"))).toContain("617.0 tokens/s | ");
    expect(stripAnsi(firstLines.join("\n"))).not.toContain("1,234 tokens");

    state.showDiagnostics = true;
    renderSilently(state);
    const diagnosticLines = state.historyLines;
    expect(diagnosticLines).not.toBe(firstLines);
    expect(stripAnsi(diagnosticLines.join("\n"))).toMatch(/617\.0 tokens\/s \| .* \| 1,234 tokens/);

    state.showDiagnostics = false;
    renderSilently(state);
    expect(state.historyLines).not.toBe(diagnosticLines);
    expect(stripAnsi(state.historyLines.join("\n"))).not.toContain("1,234 tokens");
  });

  test("does not reuse the static history cache while streaming", () => {
    const state = makeState();
    state.pendingAI = createPendingAI(Date.now(), state.model);
    state.pendingAI.blocks.push({ type: "text", text: "partial reply" });

    renderSilently(state);
    expect(stripAnsi(state.historyLines.join("\n"))).toContain("partial reply");

    state.inputBuffer = "typed while streaming";
    state.cursorPos = state.inputBuffer.length;
    const block = state.pendingAI.blocks[0];
    if (block.type === "text") block.text += " keeps growing";
    renderSilently(state);

    expect(stripAnsi(state.historyLines.join("\n"))).toContain("partial reply keeps growing");
  });

  test("invalidates cached history on each durable-sleep metadata second", () => {
    const now = Date.now();
    const state = makeState();
    state.convId = "conv-sleep";
    const assistant = state.messages[1];
    if (assistant.role !== "assistant") throw new Error("expected assistant message");
    assistant.blocks.push({
      type: "tool_call",
      toolCallId: "sleep-call",
      toolName: "chrono",
      input: { action: "sleep", duration: "10m" },
      summary: "sleep: 10m",
    });
    assistant.metadata = {
      startedAt: now - 10_250,
      endedAt: now - 9_250,
      model: state.model,
      tokens: 12,
    };
    state.sidebar.conversations = [{
      id: state.convId,
      provider: state.provider,
      model: state.model,
      effort: state.effort,
      fastMode: state.fastMode,
      createdAt: 1,
      updatedAt: 2,
      messageCount: 2,
      title: "Durable sleep",
      marked: false,
      pinned: false,
      streaming: false,
      unread: false,
      sortOrder: 0,
      tasks: [{
        id: "chrono:sleep:sleep-call",
        kind: "chrono",
        title: "Sleeping",
        startedAt: now - 9_000,
        dueAt: now + 10 * 60_000,
        chronoMode: "sleep",
      }],
    }];

    renderSilently(state);
    expect(stripAnsi(state.historyLines.join("\n"))).toContain("tokens/s | 10s");

    // Advance the elapsed frame without replacing any cache-tracked references.
    assistant.metadata.startedAt -= 1_000;
    renderSilently(state);

    expect(stripAnsi(state.historyLines.join("\n"))).toContain("tokens/s | 11s");
  });

  test("manual invalidation rebuilds cached history after in-place message edits", () => {
    const state = makeState();

    renderSilently(state);

    const assistant = state.messages[1];
    if (assistant.role !== "assistant") throw new Error("expected assistant message");
    assistant.blocks[0] = { type: "text", text: "updated body" };
    invalidateHistoryRenderCache(state);
    renderSilently(state);

    expect(stripAnsi(state.historyLines.join("\n"))).toContain("updated body");
  });

  test("renders the focused history cursor on an empty source line", () => {
    const state = createInitialState();
    state.cols = 100;
    state.rows = 20;
    state.panelFocus = "chat";
    state.chatFocus = "history";
    state.messages = [{
      role: "assistant",
      blocks: [{ type: "text", text: "before\n\nafter" }],
      metadata: null,
    }];

    captureRenderOutput(state);
    const blankRow = state.historyLines.findIndex(line => stripAnsi(line).trim().length === 0);
    expect(blankRow).toBeGreaterThanOrEqual(0);
    state.historyCursor = { row: blankRow, col: stripAnsi(state.historyLines[blankRow]).length };

    const output = captureRenderOutput(state);
    const viewportIndex = state.layout.historyViewportRows.findIndex(row => row?.lineIndex === blankRow);

    expect(viewportIndex).toBeGreaterThanOrEqual(0);
    expect(output).toContain(theme.cursorBg);
  });

  test("prompt typing flushes only the changed bottom row instead of the whole screen", () => {
    const state = makeState();
    captureRenderOutput(state); // prime previous-frame cache

    state.inputBuffer = "typed";
    state.cursorPos = state.inputBuffer.length;
    const out = captureRenderOutput(state);

    const clearCount = (out.match(/\x1b\[2K/g) || []).length;
    const col1Rows = Array.from(out.matchAll(/\x1b\[(\d+);1H/g), (match) => Number(match[1]));

    expect(clearCount).toBe(1);
    expect(new Set(col1Rows)).toEqual(new Set([37]));
    expect(out.startsWith(`\x1b[?2026h${hide_cursor}`)).toBe(true);
    expect(out.endsWith("\x1b[?2026l")).toBe(true);
    expect(out).toContain(show_cursor);
  });

  test("unchanged frames emit no redraw bytes", () => {
    const state = makeState();
    captureRenderOutput(state); // initial full frame

    const out = captureRenderOutput(state);

    expect(out).toBe("");
  });

  test("invalidating the retained frame forces a full-row repaint", () => {
    const state = makeState();
    captureRenderOutput(state); // initial full frame
    expect(captureRenderOutput(state)).toBe(""); // unchanged frame is otherwise retained

    invalidateFrame(state);
    const out = captureRenderOutput(state);

    const clearCount = (out.match(/\x1b\[2K/g) || []).length;
    expect(clearCount).toBe(state.rows);
  });

  test("streaming viewport shifts use a scroll region instead of redrawing the full message area", () => {
    const state = createInitialState();
    state.cols = 80;
    state.rows = 20;
    state.pendingAI = createPendingAI(Date.now(), state.model);
    state.pendingAI.blocks.push({
      type: "text",
      text: ("Initial streaming text with enough words to wrap across terminal columns. ").repeat(40),
    });
    state.goal = {
      objective: "Keep following autonomous output",
      status: "active",
      createdAt: 1,
      updatedAt: 1,
      turns: 0,
    };
    captureRenderOutput(state); // prime previous-frame cache with an overflowing viewport

    (state.pendingAI.blocks[0] as { type: "text"; text: string }).text += (
      " More streaming text appended at the bottom of the same paragraph. "
    ).repeat(3);
    const out = captureRenderOutput(state);

    const clearCount = (out.match(/\x1b\[2K/g) || []).length;
    expect(out).toMatch(/\x1b\[3;\d+r/);
    expect(clearCount).toBeLessThan(state.layout.messageAreaHeight);
  });

  test("history scrolling in either direction uses the scroll region and matches a full repaint", () => {
    const state = createInitialState();
    state.cols = 60;
    state.rows = 24;
    state.sidebar.open = false;
    state.messages = Array.from({ length: 40 }, (_, index) => ({
      role: "assistant" as const,
      blocks: [{ type: "text" as const, text: `history row ${String(index).padStart(2, "0")}` }],
      metadata: null,
    }));
    const screen = new TerminalScreen(state.rows, state.cols);
    invalidateFrame(state);
    screen.feed(captureRenderOutput(state));
    state.scrollOffset = 12;
    screen.feed(captureRenderOutput(state));

    for (const delta of [1, 3, -2, 1, -1, 4, -3, 9, -9]) {
      state.scrollOffset += delta;
      const out = captureRenderOutput(state);
      expect(out).toMatch(/\x1b\[3;\d+r/);
      expect((out.match(/\x1b\[2K/g) ?? []).length).toBeLessThan(state.layout.messageAreaHeight / 2);
      screen.feed(out);

      const repainted = new TerminalScreen(state.rows, state.cols);
      invalidateFrame(state);
      repainted.feed(captureRenderOutput(state));
      expect(screen.plainRows()).toEqual(repainted.plainRows());
    }
  });

  test("follows a non-goal final response, then holds its beginning when it overflows", () => {
    const state = createInitialState();
    state.cols = 80;
    state.rows = 16;
    state.messages = [{
      role: "assistant",
      blocks: [{
        type: "text",
        text: Array.from({ length: 30 }, (_, index) => `older ${String(index + 1).padStart(2, "0")}`).join("\n"),
      }],
      metadata: null,
    }];
    state.pendingAI = createPendingAI(123, state.model);
    const response = { type: "text" as const, text: "answer 01\nanswer 02" };
    state.pendingAI.blocks.push(response);
    state.scrollOffset = 0;

    renderSilently(state);
    expect(state.scrollOffset).toBe(0);
    expect(state.conversationScroll.streamingResponse?.mode).toBe("following");

    response.text = Array.from(
      { length: state.layout.messageAreaHeight + 2 },
      (_, index) => `answer ${String(index + 1).padStart(2, "0")}`,
    ).join("\n");
    renderSilently(state);

    const responseStart = state.historyLineAnchors.findIndex(anchor => anchor.owner === response);
    const viewStart = state.layout.totalLines - state.layout.messageAreaHeight - state.scrollOffset;
    expect(responseStart).toBeGreaterThanOrEqual(0);
    expect(state.conversationScroll.streamingResponse?.mode).toBe("anchored");
    expect(viewStart).toBe(responseStart);

    response.text += "\nanswer later 1\nanswer later 2";
    renderSilently(state);
    const grownViewStart = state.layout.totalLines - state.layout.messageAreaHeight - state.scrollOffset;
    expect(grownViewStart).toBe(responseStart);
  });

  test("keeps the history viewport through sending, response streaming, and completion", () => {
    const state = createInitialState();
    state.cols = 80;
    state.rows = 16;
    state.messages = [{
      role: "assistant",
      blocks: [{
        type: "text",
        text: Array.from({ length: 40 }, (_, index) => `older ${index + 1}`).join("\n"),
      }],
      metadata: null,
    }];
    renderSilently(state);
    state.scrollOffset = 20;
    renderSilently(state);
    const viewStart = () => state.layout.totalLines - state.layout.messageAreaHeight - state.scrollOffset;
    const originalStart = viewStart();
    const originalLine = state.historyLines[originalStart];

    state.messages.push({ role: "user", text: "New question", metadata: null });
    state.pendingAI = createPendingAI(123, state.model);
    renderSilently(state);
    expect(viewStart()).toBe(originalStart);

    const response = { type: "text" as const, text: "answer 01\nanswer 02" };
    state.pendingAI.blocks.push(response);
    renderSilently(state);
    expect(viewStart()).toBe(originalStart);
    expect(state.conversationScroll.streamingResponse?.mode).toBe("dismissed");

    response.text += "\n" + Array.from({ length: 30 }, (_, index) => `answer ${index + 3}`).join("\n");
    renderSilently(state);
    expect(viewStart()).toBe(originalStart);
    expect(state.conversationScroll.finalResponseViewport).toBeNull();

    // Completion replaces streaming block identities with canonical history.
    state.messages.push({ role: "assistant", blocks: [{ ...response }], metadata: null });
    state.pendingAI = null;
    renderSilently(state);
    expect(viewStart()).toBe(originalStart);
    expect(state.historyLines[viewStart()]).toBe(originalLine);
    expect(state.conversationScroll.finalResponseViewport).toBeNull();
  });

  for (const remote of [false, true]) {
    test(`preserves history across background completion and resumed output (${remote ? "SSH" : "local"})`, () => {
      const state = createInitialState();
      state.cols = 80;
      state.rows = 16;
      state.convId = "background";
      state.sshRemote = remote ? { alias: "test-remote", connected: true } : null;
      state.messages = [{
        role: "assistant",
        blocks: [{
          type: "text",
          text: Array.from({ length: 40 }, (_, index) => `older ${index + 1}`).join("\n"),
        }],
        metadata: null,
      }, { role: "user", text: "wait for the task", metadata: null }];
      state.pendingAI = createPendingAI(123, state.model);
      state.pendingAI.blocks.push({ type: "thinking", text: "Waiting for a task" });
      renderSilently(state);
      state.scrollOffset = 20;
      renderSilently(state);
      const viewStart = () => state.layout.totalLines - state.layout.messageAreaHeight - state.scrollOffset;
      const originalStart = viewStart();
      const originalLine = state.historyLines[originalStart];

      const completion = {
        type: "user_message" as const,
        convId: state.convId,
        text: "[notification] Background task completed: exec:test\nStatus: exited successfully",
        startedAt: 456,
        queueId: "completion-1",
        automation: { kind: "background_task_completion" as const, sourceId: "exec:test" },
      };
      handleUserMessage(completion, state);
      renderSilently(state);
      expect(viewStart()).toBe(originalStart);
      expect(state.historyLines[viewStart()]).toBe(originalLine);

      // Reconciliation of an already-canonical notification must not jump either.
      handleUserMessage(completion, state);
      renderSilently(state);
      expect(viewStart()).toBe(originalStart);

      state.pendingAI!.blocks.push({ type: "text", text: "The background task finished." });
      renderSilently(state);
      expect(viewStart()).toBe(originalStart);
      expect(state.conversationScroll.streamingResponse?.mode).toBe("dismissed");
    });
  }

  test("keeps ordinary bottom following for active goals", () => {
    const state = createInitialState();
    state.cols = 80;
    state.rows = 16;
    state.goal = {
      objective: "Run autonomously",
      status: "active",
      createdAt: 1,
      updatedAt: 1,
      turns: 0,
    };
    state.pendingAI = createPendingAI(123, state.model);
    state.pendingAI.blocks.push({
      type: "text",
      text: Array.from({ length: 30 }, (_, index) => `goal row ${index + 1}`).join("\n"),
    });

    renderSilently(state);

    expect(state.scrollOffset).toBe(0);
    expect(state.conversationScroll.streamingResponse).toBeNull();
  });

  test("opens a completed unread conversation with an overflowing final response at its prompt", () => {
    const state = createInitialState();
    state.convId = "background-complete";
    state.cols = 80;
    state.rows = 16;
    const finalResponse = {
      type: "text" as const,
      text: Array.from({ length: 30 }, (_, index) => `unread answer ${String(index + 1).padStart(2, "0")}`).join("\n"),
    };
    state.messages = [
      { role: "user", text: "Work in the background", metadata: null },
      {
        role: "assistant",
        blocks: [
          { type: "thinking", text: "Background work completed" },
          finalResponse,
        ],
        metadata: null,
      },
    ];
    state.conversationScroll.pendingRestore = {
      convId: "background-complete",
      mode: "unread-response",
      waitForInitialBackfill: false,
    };

    renderSilently(state);

    const promptStart = state.historyLineAnchors.findIndex(anchor => anchor.segment === "user_content");
    const viewStart = state.layout.totalLines - state.layout.messageAreaHeight - state.scrollOffset;
    expect(promptStart).toBeGreaterThanOrEqual(0);
    expect(viewStart).toBe(promptStart);
    expect(state.pendingAI).toBeNull();
    expect(state.conversationScroll.pendingRestore).toBeNull();
  });

  test("anchors the first visual response row when task-panel reflow is what makes it overflow", () => {
    const state = createInitialState();
    state.convId = "background-reflow";
    state.cols = 120;
    state.rows = 20;
    const thinking = {
      type: "thinking" as const,
      text: Array.from({ length: 8 }, (_, index) => `thinking ${index + 1}`).join("\n"),
    };
    const finalResponse = {
      type: "text" as const,
      text: [
        `# ${"Title words ".repeat(18)}`,
        ...Array.from({ length: 10 }, (_, index) => `answer ${index + 2}`),
      ].join("\n"),
    };
    state.messages = [{
      role: "assistant",
      blocks: [thinking, finalResponse],
      metadata: null,
    }];
    state.sidebar.conversations = [{
      id: state.convId,
      provider: state.provider,
      model: state.model,
      effort: state.effort,
      fastMode: state.fastMode,
      createdAt: 1,
      updatedAt: 2,
      messageCount: 1,
      title: "Background reflow",
      marked: false,
      pinned: false,
      streaming: false,
      unread: true,
      sortOrder: 0,
      tasks: [],
    }];
    state.conversationScroll.pendingRestore = {
      convId: state.convId,
      mode: "unread-response",
      waitForInitialBackfill: false,
    };

    renderSilently(state);

    expect(state.conversationScroll.finalResponseViewport).toMatchObject({
      owner: finalResponse,
      mode: "following",
    });

    // Focused policy/task data can arrive after the conversation itself. The
    // one-shot unread intent must survive that first full-width render.
    state.sidebar.conversations[0].tasks = [{
      id: "child",
      kind: "subagent",
      title: "Inspect renderer flow",
      startedAt: Date.now() - 2_000,
    }];
    renderSilently(state);

    const responseStart = state.historyLineAnchors.findIndex(anchor => anchor.owner === finalResponse);
    const responseEnd = state.historyLineAnchors.findLastIndex(anchor => anchor.owner === finalResponse) + 1;
    expect(responseEnd - responseStart).toBeLessThanOrEqual(state.layout.messageAreaHeight);
    expect(state.layout.historyViewportRows[0]).toMatchObject({
      lineIndex: responseStart,
      startCol: 0,
    });
    expect(state.conversationScroll.finalResponseViewport).toMatchObject({
      owner: finalResponse,
      mode: "anchored",
    });

    // Timer-driven task-panel renders must not revert to the bottom-anchored
    // composition and clip the heading.
    renderSilently(state);
    expect(state.layout.historyViewportRows[0]).toMatchObject({
      lineIndex: responseStart,
      startCol: 0,
    });
  });

  for (const streaming of [false, true]) {
    test(`counts the response footer when tasks reflow a ${streaming ? "streaming" : "completed unread"} response`, () => {
      const state = createInitialState();
      state.convId = "footer-reflow";
      state.cols = 120;
      state.rows = 20;
      const assistant = createPendingAI(Date.now() - 2_000, state.model);
      const thinking = {
        type: "thinking" as const,
        text: Array.from({ length: 25 }, (_, index) => `thinking ${index + 1}`).join("\n"),
      };
      const response = {
        type: "text" as const,
        text: [
          `answer 01 ${"word ".repeat(15)}`,
          ...Array.from({ length: 11 }, (_, index) => `answer ${index + 2}`),
        ].join("\n"),
      };
      assistant.blocks = [thinking, response];
      if (streaming) {
        state.pendingAI = assistant;
      } else {
        assistant.metadata!.endedAt = Date.now();
        state.messages = [assistant];
        state.conversationScroll.pendingRestore = {
          convId: state.convId,
          mode: "unread-response",
          waitForInitialBackfill: false,
        };
      }
      state.sidebar.conversations = [{
        id: state.convId,
        provider: state.provider,
        model: state.model,
        effort: state.effort,
        fastMode: state.fastMode,
        createdAt: 1,
        updatedAt: 2,
        messageCount: 1,
        title: "Footer reflow",
        marked: false,
        pinned: false,
        streaming,
        unread: !streaming,
        sortOrder: 0,
        tasks: [],
      }];

      renderSilently(state);
      expect(state.layout.messageAreaHeight).toBe(13);
      expect(state.conversationScroll.finalResponseViewport?.mode).toBe("following");

      // Twelve canonical response rows + one metadata row fit exactly. The
      // task card adds one wrap: the text alone still fits, but its footer
      // pushes the first visual chunk out of the bottom-following viewport.
      state.sidebar.conversations[0].tasks = [{
        id: "child", kind: "subagent", title: "Task", startedAt: Date.now() - 2_000,
      }];
      renderSilently(state);

      const responseStart = state.historyLineAnchors.findIndex(anchor => anchor.owner === response);
      const responseEnd = state.historyLineAnchors.findLastIndex(anchor => anchor.owner === response) + 1;
      expect(responseEnd - responseStart).toBe(12);
      expect(state.layout.totalLines - responseEnd).toBe(1);
      expect(state.conversationScroll.finalResponseViewport?.mode).toBe("anchored");
      expect(state.layout.historyViewportRows[0]).toMatchObject({ lineIndex: responseStart, startCol: 0 });

      renderSilently(state);
      expect(state.layout.historyViewportRows[0]).toMatchObject({ lineIndex: responseStart, startCol: 0 });
    });
  }

  test("follows an exactly fitting wrapped response and footer, then holds its top across growth and completion", () => {
    const state = createInitialState();
    state.showTurnWork = true;
    state.convId = "footer-growth";
    state.cols = 120;
    state.rows = 20;
    state.sidebar.conversations = [{
      id: state.convId,
      provider: state.provider,
      model: state.model,
      effort: state.effort,
      fastMode: state.fastMode,
      createdAt: 1,
      updatedAt: 2,
      messageCount: 0,
      title: "Footer growth",
      marked: false,
      pinned: false,
      streaming: true,
      unread: false,
      sortOrder: 0,
      tasks: [{ id: "child", kind: "subagent", title: "Task", startedAt: Date.now() - 2_000 }],
    }];
    state.pendingAI = createPendingAI(Date.now() - 2_000, state.model);
    state.pendingAI.blocks.push({
      type: "thinking",
      text: Array.from({ length: 25 }, (_, index) => `thinking ${index + 1}`).join("\n"),
    });
    const response = {
      type: "text" as const,
      text: [
        `answer 01 ${"word ".repeat(15)}`,
        ...Array.from({ length: 10 }, (_, index) => `answer ${index + 2}`),
      ].join("\n"),
    };
    state.pendingAI.blocks.push(response);

    renderSilently(state);
    let responseStart = state.historyLineAnchors.findIndex(anchor => anchor.owner === response);
    expect(state.conversationScroll.streamingResponse?.mode).toBe("following");
    expect(state.scrollOffset).toBe(0);
    expect(state.layout.historyViewportRows[0]).toMatchObject({ lineIndex: responseStart, startCol: 0 });

    response.text += "\nanswer 12";
    renderSilently(state);
    expect(state.conversationScroll.streamingResponse?.mode).toBe("anchored");
    expect(state.layout.historyViewportRows[0]).toMatchObject({ lineIndex: responseStart, startCol: 0 });

    response.text += "\nanswer 13";
    renderSilently(state);
    expect(state.layout.historyViewportRows[0]).toMatchObject({ lineIndex: responseStart, startCol: 0 });

    const completed = structuredClone(state.pendingAI);
    completed.metadata!.endedAt = Date.now();
    state.messages = [completed];
    state.pendingAI = null;
    renderSilently(state);
    responseStart = state.historyLineAnchors.findIndex(anchor => anchor.owner === completed.blocks[1]);
    expect(state.conversationScroll.finalResponseViewport?.mode).toBe("anchored");
    expect(state.layout.historyViewportRows[0]).toMatchObject({ lineIndex: responseStart, startCol: 0 });
  });

  test("keeps a reflowed streaming response top-anchored across canonical completion", () => {
    const state = createInitialState();
    state.convId = "streaming-reflow";
    state.cols = 120;
    state.rows = 20;
    state.sidebar.conversations = [{
      id: state.convId,
      provider: state.provider,
      model: state.model,
      effort: state.effort,
      fastMode: state.fastMode,
      createdAt: 1,
      updatedAt: 2,
      messageCount: 0,
      title: "Streaming reflow",
      marked: false,
      pinned: false,
      streaming: true,
      unread: false,
      sortOrder: 0,
      tasks: [{ id: "child", kind: "subagent", title: "Inspect renderer flow", startedAt: Date.now() - 2_000 }],
    }];
    state.pendingAI = createPendingAI(123, state.model);
    state.pendingAI.blocks.push({
      type: "thinking",
      text: Array.from({ length: 8 }, (_, index) => `thinking ${index + 1}`).join("\n"),
    });
    const streamingResponse = {
      type: "text" as const,
      text: [
        `# ${"Title words ".repeat(18)}`,
        ...Array.from({ length: 10 }, (_, index) => `answer ${index + 2}`),
      ].join("\n"),
    };
    state.pendingAI.blocks.push(streamingResponse);

    renderSilently(state);

    let responseStart = state.historyLineAnchors.findIndex(anchor => anchor.owner === streamingResponse);
    expect(state.conversationScroll.streamingResponse?.mode).toBe("anchored");
    expect(state.layout.historyViewportRows[0]).toMatchObject({ lineIndex: responseStart, startCol: 0 });

    // message_complete canonicalizes block objects before the next render.
    const completedResponse = structuredClone(streamingResponse);
    state.messages = [{
      role: "assistant",
      blocks: [structuredClone(state.pendingAI.blocks[0]), completedResponse],
      metadata: structuredClone(state.pendingAI.metadata),
    }];
    state.pendingAI = null;
    renderSilently(state);

    responseStart = state.historyLineAnchors.findIndex(anchor => anchor.owner === completedResponse);
    expect(state.layout.historyViewportRows[0]).toMatchObject({ lineIndex: responseStart, startCol: 0 });
    expect(state.conversationScroll.finalResponseViewport).toMatchObject({
      owner: completedResponse,
      mode: "anchored",
    });

    state.scrollOffset = 1;
    renderSilently(state);
    expect(state.conversationScroll.finalResponseViewport).toBeNull();
  });

  test("positions focused conversation tasks at the message area's top-right", () => {
    const state = makeState();
    state.convId = "parent";
    state.toolRegistry = [
      { name: "exo", label: "Exocortex", color: "#1d9bf0" },
      { name: "bash", label: "$", color: "#d19a66" },
    ];
    state.sidebar.conversations = [{
      id: "parent",
      provider: state.provider,
      model: state.model,
      effort: state.effort,
      fastMode: state.fastMode,
      createdAt: 1,
      updatedAt: 2,
      messageCount: 2,
      title: "Parent",
      marked: false,
      pinned: false,
      streaming: false,
      unread: false,
      sortOrder: 0,
      tasks: [{ id: "child", kind: "subagent", title: "Inspect renderer flow", startedAt: Date.now() - 2_000 }],
    }];

    const writes = positionedWrites(captureRenderOutput(state));
    const header = writes.find(write => write.row === 3 && write.col === 71 && stripAnsi(write.text).includes("Tasks"));
    const task = writes.find(write => write.row === 4 && write.col === 71 && stripAnsi(write.text).includes("Inspect renderer flow"));

    expect(header).toBeDefined();
    expect(task).toBeDefined();
  });

  test("keeps the first user-message row visible at the top of task-panel history", () => {
    const state = createInitialState();
    state.cols = 120;
    state.rows = 20;
    state.convId = "parent";
    const firstMessage = [
      `FIRST ROW ${"alpha ".repeat(15)}`,
      `SECOND ROW ${"beta ".repeat(15)}`,
      `THIRD ROW ${"gamma ".repeat(15)}`,
    ].join("\n");
    state.messages = [
      { role: "user", text: firstMessage, metadata: null },
      {
        role: "assistant",
        blocks: Array.from({ length: 30 }, (_, index) => ({
          type: "text" as const,
          text: `L${String(index).padStart(2, "0")} ${"history words ".repeat(6)}`,
        })),
        metadata: null,
      },
    ];
    state.sidebar.conversations = [{
      id: "parent",
      provider: state.provider,
      model: state.model,
      effort: state.effort,
      fastMode: state.fastMode,
      createdAt: 1,
      updatedAt: 2,
      messageCount: 2,
      title: "Parent",
      marked: false,
      pinned: false,
      streaming: false,
      unread: false,
      sortOrder: 0,
      tasks: [{ id: "child", kind: "subagent", title: "Task", startedAt: Date.now() - 2_000 }],
    }];

    renderSilently(state);
    scrollToTop(state);
    invalidateFrame(state);
    const writes = positionedWrites(captureRenderOutput(state));
    const firstUserRow = state.layout.historyViewportRows.findIndex(viewportRow => (
      viewportRow && state.historyLineAnchors[viewportRow.lineIndex]?.segment === "user_content"
    ));
    const firstUserWrite = writes.filter(write => (
      write.row === 3 + firstUserRow && write.col === 1
    )).at(-1);

    expect(firstUserRow).toBe(0);
    expect(state.layout.historyViewportRows[0]).toMatchObject({ lineIndex: 0, startCol: 0 });
    expect(stripCsi(stripAnsi(firstUserWrite?.text ?? ""))).toContain("FIRST ROW");
  });

  test("pinned system instructions take no rows: tasks float from the top and history wraps beside them", () => {
    const state = createInitialState();
    state.cols = 120;
    state.rows = 40;
    state.convId = "parent";
    state.messages = [
      { role: "system_instructions", text: "Keep this full-width instruction box visible.", metadata: null },
      {
        role: "assistant",
        blocks: [
          { type: "text", text: `OVERLAP ${"history words ".repeat(6)}` },
          { type: "text", text: "filler" },
          { type: "text", text: `BELOW ${"full width words ".repeat(6)}` },
          { type: "text", text: `AFTER ${"full width again ".repeat(6)}` },
        ],
        metadata: null,
      },
    ];
    state.sidebar.conversations = [{
      id: "parent",
      provider: state.provider,
      model: state.model,
      effort: state.effort,
      fastMode: state.fastMode,
      createdAt: 1,
      updatedAt: 2,
      messageCount: 2,
      title: "Parent",
      marked: false,
      pinned: false,
      streaming: false,
      unread: false,
      sortOrder: 0,
      tasks: [{ id: "child", kind: "subagent", title: "Inspect renderer flow", startedAt: Date.now() - 2_000 }],
    }];

    const writes = positionedWrites(captureRenderOutput(state));
    const taskHeader = writes.find(write => (
      write.row === 3
      && write.col === 71
      && stripAnsi(write.text).includes("Tasks")
    ));
    const instructionLines = state.historyLines.filter((_, index) => (
      state.historyLineAnchors[index]?.segment.startsWith("system_instructions")
    ));
    const assistantLines = state.historyLines.filter((_, index) => (
      state.historyLineAnchors[index]?.segment === "assistant_block"
    ));
    const overlappingHistoryWrites = writes.filter(write => (
      write.col === 1
      && write.row >= 3
      && write.row <= 5
      && /OVERLAP|history words|filler/.test(stripAnsi(write.text))
    ));
    const belowPanel = writes.find(write => (
      write.col === 1
      && write.row === 8
      && stripAnsi(write.text).includes("AFTER")
    ));
    const bufferRow = writes.find(write => (
      write.col === 1
      && write.row === 6
      && stripAnsi(write.text).includes("BELOW")
    ));

    expect(taskHeader).toBeDefined();
    expect(state.layout.historyWidth).toBe(69);
    expect(instructionLines).toHaveLength(0);
    expect(state.historyLines.join("\n")).not.toContain("full-width instruction box");
    expect(assistantLines).toHaveLength(4);
    expect(overlappingHistoryWrites.length).toBeGreaterThan(0);
    expect(overlappingHistoryWrites.every(write => termWidth(stripCsi(stripAnsi(write.text))) <= state.layout.historyWidth)).toBe(true);
    expect(bufferRow).toBeDefined();
    expect(termWidth(stripCsi(stripAnsi(bufferRow!.text)))).toBeLessThanOrEqual(state.layout.historyWidth);
    expect(belowPanel).toBeDefined();
    expect(termWidth(stripCsi(stripAnsi(belowPanel!.text)))).toBeGreaterThan(state.layout.historyWidth);
  });

  test("preserves assistant indentation on task-panel reflow continuations", () => {
    const state = createInitialState();
    state.cols = 180;
    state.rows = 30;
    state.convId = "parent";
    const text = ("Your instinct is exactly right—you are already enumerating the rows of a truth table, while standard notation puts the truth values into columns instead of writing each case as a sentence. ").repeat(3).trim();
    state.messages = [{
      role: "assistant",
      blocks: [{ type: "text", text }],
      metadata: null,
    }];
    state.sidebar.conversations = [{
      id: "parent",
      provider: state.provider,
      model: state.model,
      effort: state.effort,
      fastMode: state.fastMode,
      createdAt: 1,
      updatedAt: 2,
      messageCount: 1,
      title: "Parent",
      marked: false,
      pinned: false,
      streaming: false,
      unread: false,
      sortOrder: 0,
      tasks: Array.from({ length: 7 }, (_, index) => ({
        id: `child-${index}`,
        kind: "subagent" as const,
        title: `Task ${index}`,
        startedAt: Date.now() - 2_000,
      })),
    }];

    const writes = positionedWrites(captureRenderOutput(state));
    const assistantRows = state.layout.historyViewportRows.flatMap((viewportRow, index) => {
      if (!viewportRow || state.historyLineAnchors[viewportRow.lineIndex]?.segment !== "assistant_block") return [];
      const write = writes.filter(candidate => candidate.row === 3 + index && candidate.col === 1).at(-1);
      return [{ viewportRow, line: stripCsi(stripAnsi(write?.text ?? "")) }];
    });

    expect(assistantRows.some(row => row.viewportRow.displayPrefixWidth === 2)).toBe(true);
    expect(assistantRows.every(row => row.line.startsWith("  "))).toBe(true);
    expect(assistantRows.map(row => row.line.trim()).join(" ")).toBe(text);
  });

  test("rewraps user bubbles as one continuous message beside the task panel", () => {
    const state = createInitialState();
    state.cols = 180;
    state.rows = 30;
    state.convId = "parent";
    const text = "And for the nametag I sometimes put preferred name as Yeyito for the funsies it is kind of like a nickname of mine that people refer to me as sometimes and I find it cool but idk you can put whichever lol";
    state.messages = [{ role: "user", text, metadata: null }];
    state.sidebar.conversations = [{
      id: "parent",
      provider: state.provider,
      model: state.model,
      effort: state.effort,
      fastMode: state.fastMode,
      createdAt: 1,
      updatedAt: 2,
      messageCount: 1,
      title: "Parent",
      marked: false,
      pinned: false,
      streaming: false,
      unread: false,
      sortOrder: 0,
      tasks: Array.from({ length: 7 }, (_, index) => ({
        id: `child-${index}`,
        kind: "subagent" as const,
        title: `Task ${index}`,
        startedAt: Date.now() - 2_000,
      })),
    }];

    const writes = positionedWrites(captureRenderOutput(state));
    const expected = renderUserMessage(text, state.layout.historyWidth).lines.map(line => stripAnsi(line));
    const actual = expected.map((_, index) => {
      const write = writes.filter(candidate => candidate.row === 3 + index && candidate.col === 1).at(-1);
      return stripCsi(stripAnsi(write?.text ?? ""));
    });

    expect(actual).toEqual(expected);
    expect(actual.every(line => termWidth(line) <= state.layout.historyWidth)).toBe(true);
    expect(actual.map(line => line.trim()).join(" ")).toBe(text);
  });

  test("preserves hard breaks and empty lines while rewrapping a user bubble", () => {
    const state = createInitialState();
    state.cols = 180;
    state.rows = 30;
    state.convId = "parent";
    const text = "And for the nametag I sometimes put preferred name as Yeyito for the funsies it is kind of like a nickname of mine that people refer to me as sometimes and I find it cool\n\nbut idk you can put whichever lol";
    state.messages = [{ role: "user", text, metadata: null }];
    state.sidebar.conversations = [{
      id: "parent",
      provider: state.provider,
      model: state.model,
      effort: state.effort,
      fastMode: state.fastMode,
      createdAt: 1,
      updatedAt: 2,
      messageCount: 1,
      title: "Parent",
      marked: false,
      pinned: false,
      streaming: false,
      unread: false,
      sortOrder: 0,
      tasks: Array.from({ length: 7 }, (_, index) => ({
        id: `child-${index}`,
        kind: "subagent" as const,
        title: `Task ${index}`,
        startedAt: Date.now() - 2_000,
      })),
    }];

    const writes = positionedWrites(captureRenderOutput(state));
    const expected = renderUserMessage(text, state.layout.historyWidth).lines.map(line => stripAnsi(line));
    const actual = expected.map((_, index) => {
      const write = writes.filter(candidate => candidate.row === 3 + index && candidate.col === 1).at(-1);
      return stripCsi(stripAnsi(write?.text ?? ""));
    });

    expect(actual).toEqual(expected);
    expect(actual.filter(line => line.trim() === "")).toHaveLength(1);
    expect(actual.every(line => termWidth(line) <= state.layout.historyWidth)).toBe(true);
  });

  test("expands a user bubble after the panel buffer without losing text", () => {
    const state = createInitialState();
    state.cols = 120;
    state.rows = 30;
    state.convId = "parent";
    const text = Array.from({ length: 60 }, (_, index) => `word${index}`).join(" ");
    state.messages = [{ role: "user", text, metadata: null }];
    state.sidebar.conversations = [{
      id: "parent",
      provider: state.provider,
      model: state.model,
      effort: state.effort,
      fastMode: state.fastMode,
      createdAt: 1,
      updatedAt: 2,
      messageCount: 1,
      title: "Parent",
      marked: false,
      pinned: false,
      streaming: false,
      unread: false,
      sortOrder: 0,
      tasks: [{ id: "child", kind: "subagent", title: "Task", startedAt: Date.now() - 2_000 }],
    }];

    const writes = positionedWrites(captureRenderOutput(state));
    const userRows = state.layout.historyViewportRows.flatMap((viewportRow, index) => {
      if (!viewportRow || state.historyLineAnchors[viewportRow.lineIndex]?.segment !== "user_content") return [];
      const write = writes.filter(candidate => candidate.row === 3 + index && candidate.col === 1).at(-1);
      const line = stripCsi(stripAnsi(write?.text ?? ""));
      return [{ screenRow: 3 + index, line }];
    });
    const bufferBottom = (state.layout.taskPanelRect?.bottom ?? 0) + 1;

    expect(userRows.map(row => row.line.trim()).join(" ")).toBe(text);
    expect(userRows.filter(row => row.screenRow <= bufferBottom)
      .every(row => termWidth(row.line) <= state.layout.historyWidth)).toBe(true);
    expect(userRows.some(row => row.screenRow > bufferBottom && termWidth(row.line) > state.layout.historyWidth)).toBe(true);
  });

  describe("user bubbles beside the task panel", () => {
    const ownerText = 'I think the problem is mainly like: "message" for discord notifs is fucked up and I think it should show the actual message? and subagent completion should just get folded into tool calls aswell as the daemon restart I think. that makes the TUI good no need to over do it idk you can be the arbiter and tell the subagent if not sure you can always send me multiple designs';
    const attachments = [
      { mediaType: "image/png" as const, base64: "", sizeBytes: 19_150 },
      { mediaType: "image/png" as const, base64: "", sizeBytes: 37_068 },
    ];

    function bubbleState(cols: number, taskCount: number, images: boolean, expanded: boolean): RenderState {
      const state = createInitialState();
      state.cols = cols;
      state.rows = 30;
      state.convId = "parent";
      state.messages = [{ role: "user", text: ownerText, metadata: null, ...(images ? { images: attachments } : {}) }];
      state.sidebar.conversations = [{
        id: "parent",
        provider: state.provider,
        model: state.model,
        effort: state.effort,
        fastMode: state.fastMode,
        createdAt: 1,
        updatedAt: 2,
        messageCount: 1,
        title: "Parent",
        marked: false,
        pinned: false,
        streaming: false,
        unread: false,
        sortOrder: 0,
        tasks: Array.from({ length: taskCount }, (_, index) => ({
          id: `child-${index}`,
          kind: "subagent" as const,
          title: `Task ${index} with a fairly long title`,
          startedAt: Date.now() - 2_000,
        })),
      }];
      if (expanded) state.taskPanelExpansion = { convId: "parent", scroll: 0 };
      return state;
    }

    /** Visible text and the screen columns painted with the user-bubble background. */
    function paintedRow(text: string): { plain: string; bgCols: number[] } {
      let plain = "";
      const bgCols: number[] = [];
      let bg = false;
      for (let index = 0; index < text.length;) {
        const escape = /^\x1b\[[0-9;?]*[A-Za-z]/.exec(text.slice(index))?.[0];
        if (escape) {
          if (escape === theme.userBg) bg = true;
          else if (escape === theme.reset) bg = false;
          index += escape.length;
          continue;
        }
        const char = String.fromCodePoint(text.codePointAt(index)!);
        if (bg) for (let cell = 0; cell < termWidth(char); cell++) bgCols.push(termWidth(plain) + cell);
        plain += char;
        index += char.length;
      }
      return { plain, bgCols };
    }

    function bubbleRows(state: RenderState) {
      const writes = positionedWrites(captureRenderOutput(state));
      const bufferBottom = (state.layout.taskPanelRect?.bottom ?? 0) + 1;
      return state.layout.historyViewportRows.flatMap((viewportRow, index) => {
        if (!viewportRow || state.historyLineAnchors[viewportRow.lineIndex]?.segment !== "user_content") return [];
        const screenRow = 3 + index;
        const write = writes.filter(candidate => candidate.row === screenRow && candidate.col === 1).at(-1);
        return [{ narrow: screenRow <= bufferBottom, ...paintedRow(write?.text ?? "") }];
      });
    }

    function expectConsistentBubble(rows: ReturnType<typeof bubbleRows>, width: number, label: string): void {
      if (rows.length === 0) return;
      const left = rows[0].bgCols[0];
      for (const row of rows) {
        const lastText = row.plain.trimEnd().length - 1;
        const detail = `${label}: ${JSON.stringify(row.plain)}`;
        // One contiguous background span, ending at the history's right margin,
        expect(row.bgCols.length, detail).toBeGreaterThan(0);
        expect(row.bgCols.at(-1)! - row.bgCols[0] + 1, detail).toBe(row.bgCols.length);
        expect(row.bgCols.at(-1), detail).toBe(width - 3);
        // shared by every row of the run, with the text right-aligned inside it.
        expect(row.bgCols[0], detail).toBe(left);
        expect(lastText, detail).toBe(width - 4);
      }
    }

    test("keeps one bubble edge, alignment and background for long messages with attachments", () => {
      for (const images of [true, false]) {
        for (const expanded of [false, true]) {
          for (let cols = 110; cols <= 190; cols += 7) {
            const state = bubbleState(cols, 12, images, expanded);
            const rows = bubbleRows(state);
            const label = `cols=${cols} images=${images} expanded=${expanded}`;
            expect(rows.length, label).toBeGreaterThan(0);
            expect(rows[0].narrow, label).toBe(true);
            expectConsistentBubble(rows.filter(row => row.narrow), state.layout.historyWidth, label);
            expectConsistentBubble(rows.filter(row => !row.narrow), cols, label);
            expect(rows.slice(0, images ? -2 : undefined).map(row => row.plain.trim()).join(" "), label).toBe(ownerText);
            if (images) expect(rows.slice(-2).map(row => row.plain.trim()), label).toEqual(["📎 PNG (18.7 KB)", "📎 PNG (36.2 KB)"]);
          }
        }
      }
    });

    test("keeps the owner's background for their words only: relayed yes, a parent conversation's prompt no", () => {
      const saved = { userBg: theme.userBg, automatedUserBg: theme.automatedUserBg };
      // A terminal without truecolor maps both backgrounds to one colour: pin them apart.
      Object.assign(theme, { userBg: "\x1b[48;2;9;13;53m", automatedUserBg: "\x1b[48;2;14;31;44m" });
      try {
        const relay = `[notification] Discord/paramount · DM\nYeyito [ch:1]\n\n→ Yeyito <@3> [owner]:\n${ownerText}\n[msg:5]`;
        const cases = [
          { automation: { kind: "external_notification" as const }, text: relay, background: theme.userBg },
          { automation: { kind: "exo_send" as const, sourceId: "parent" }, text: ownerText, background: theme.automatedUserBg },
        ];
        for (const { automation, text, background } of cases) {
          const state = bubbleState(150, 12, false, false);
          state.messages = [{ role: "user", text, metadata: { startedAt: 1, endedAt: 1, model: state.model, tokens: 0, automation } }];
          const writes = positionedWrites(captureRenderOutput(state));
          const bufferBottom = (state.layout.taskPanelRect?.bottom ?? 0) + 1;
          const narrow = state.layout.historyViewportRows.flatMap((viewportRow, index) => {
            if (!viewportRow || state.historyLineAnchors[viewportRow.lineIndex]?.segment !== "user_content" || 3 + index > bufferBottom) return [];
            return [writes.filter(candidate => candidate.row === 3 + index && candidate.col === 1).at(-1)?.text ?? ""];
          });
          expect(narrow.length, automation.kind).toBeGreaterThan(0);
          const other = background === theme.userBg ? theme.automatedUserBg : theme.userBg;
          for (const row of narrow) {
            expect(row.includes(background), automation.kind).toBe(true);
            expect(row.includes(other), automation.kind).toBe(false);
          }
        }
      } finally {
        Object.assign(theme, saved);
      }
    });

    test("his bubbles on the left (/chat-bubbles left) stay at the left margin beside the panel and below it", () => {
      const saved = theme.userBg;
      // A terminal without truecolor draws the bubble in the default background: pin it apart.
      theme.userBg = "\x1b[48;2;9;13;53m";
      try {
        for (const images of [true, false]) {
          for (let cols = 110; cols <= 190; cols += 7) {
            const state = bubbleState(cols, images ? 1 : 12, images, false);
            state.chatBubbles = "left";
            const rows = bubbleRows(state);
            const label = `cols=${cols} images=${images}`;
            expect(rows.filter(row => row.narrow).length, label).toBeGreaterThan(0);
            for (const [run, width] of [[rows.filter(row => row.narrow), state.layout.historyWidth], [rows.filter(row => !row.narrow), cols]] as const) {
              for (const row of run) {
                const detail = `${label}: ${JSON.stringify(row.plain)}`;
                // One contiguous background span from the history's left margin, the text one cell in,
                expect(row.bgCols[0], detail).toBe(2);
                expect(row.bgCols.at(-1)! - row.bgCols[0] + 1, detail).toBe(row.bgCols.length);
                expect(row.plain.length - row.plain.trimStart().length, detail).toBe(3);
                // never past the narrow history's edge, one width per run.
                expect(row.bgCols.at(-1)!, detail).toBeLessThanOrEqual(width - 3);
                expect(row.bgCols.length, detail).toBe(run[0]!.bgCols.length);
              }
            }
            expect(rows.slice(0, images ? -2 : undefined).map(row => row.plain.trim()).join(" "), label).toBe(ownerText);
          }
        }
      } finally {
        theme.userBg = saved;
      }
    });

    test("realigns each side of a bubble that straddles the panel's bottom edge", () => {
      for (let cols = 120; cols <= 180; cols += 10) {
        const state = bubbleState(cols, 1, true, false);
        const rows = bubbleRows(state);
        const label = `cols=${cols}`;
        const narrow = rows.filter(row => row.narrow);
        const full = rows.filter(row => !row.narrow);
        expect(narrow.length, label).toBeGreaterThan(0);
        expect(full.length, label).toBeGreaterThan(0);
        expectConsistentBubble(narrow, state.layout.historyWidth, label);
        expectConsistentBubble(full, cols, label);
        expect(rows.slice(0, -2).map(row => row.plain.trim()).join(" "), label).toBe(ownerText);
        expect(rows.slice(-2).map(row => row.plain.trim()), label).toEqual(["📎 PNG (18.7 KB)", "📎 PNG (36.2 KB)"]);
      }
    });
  });

  test("keeps the newest full-width tail fixed when task-panel reflow overflows", () => {
    const state = createInitialState();
    state.cols = 120;
    state.rows = 30;
    state.convId = "parent";
    state.messages = [{
      role: "assistant",
      blocks: Array.from({ length: 30 }, (_, index) => ({
        type: "text" as const,
        text: `L${String(index).padStart(2, "0")} ${"history words ".repeat(6)}`,
      })),
      metadata: null,
    }];
    state.sidebar.conversations = [{
      id: "parent",
      provider: state.provider,
      model: state.model,
      effort: state.effort,
      fastMode: state.fastMode,
      createdAt: 1,
      updatedAt: 2,
      messageCount: 1,
      title: "Parent",
      marked: false,
      pinned: false,
      streaming: false,
      unread: false,
      sortOrder: 0,
      tasks: Array.from({ length: 27 }, (_, index) => ({
        id: `child-${index}`,
        kind: "subagent" as const,
        title: `Task ${index}`,
        startedAt: Date.now() - 2_000,
      })),
    }];

    const writes = positionedWrites(captureRenderOutput(state));
    const panelBufferBottom = (state.layout.taskPanelRect?.bottom ?? 0) + 1;
    const historyRows = state.layout.historyViewportRows.map((viewportRow, index) => {
      const screenRow = 3 + index;
      const write = writes.filter(candidate => candidate.row === screenRow && candidate.col === 1).at(-1);
      return {
        screenRow,
        viewportRow,
        line: stripCsi(stripAnsi(write?.text ?? "")),
      };
    });
    const narrowRows = historyRows.filter(row => row.screenRow <= panelBufferBottom);
    const fullRows = historyRows.filter(row => row.screenRow > panelBufferBottom);

    expect(state.layout.messageAreaHeight).toBe(23);
    expect(narrowRows).toHaveLength(13);
    expect(narrowRows[0].viewportRow?.startCol).toBeGreaterThan(0);
    expect(narrowRows[0].viewportRow?.displayPrefixWidth).toBe(2);
    expect(narrowRows[0].line.startsWith("  ")).toBe(true);
    expect(narrowRows.every(row => termWidth(row.line) <= state.layout.historyWidth)).toBe(true);
    expect(Math.max(...narrowRows.map(row => row.viewportRow?.lineIndex ?? -1))).toBe(19);
    expect(fullRows.map(row => row.viewportRow?.lineIndex)).toEqual(
      Array.from({ length: 10 }, (_, index) => 20 + index),
    );
    expect(fullRows.map(row => row.line.trim().slice(0, 3))).toEqual(
      Array.from({ length: 10 }, (_, index) => `L${20 + index}`),
    );
    expect(fullRows.every(row => termWidth(row.line) > state.layout.historyWidth)).toBe(true);
  });

  test("keeps an overflowing user bubble continuous across the fixed-width boundary", () => {
    const state = createInitialState();
    state.cols = 120;
    state.rows = 30;
    state.convId = "parent";
    const words = Array.from({ length: 500 }, (_, index) => `word${String(index).padStart(3, "0")}`);
    state.messages = [{ role: "user", text: words.join(" "), metadata: null }];
    state.sidebar.conversations = [{
      id: "parent",
      provider: state.provider,
      model: state.model,
      effort: state.effort,
      fastMode: state.fastMode,
      createdAt: 1,
      updatedAt: 2,
      messageCount: 1,
      title: "Parent",
      marked: false,
      pinned: false,
      streaming: false,
      unread: false,
      sortOrder: 0,
      tasks: Array.from({ length: 27 }, (_, index) => ({
        id: `child-${index}`,
        kind: "subagent" as const,
        title: `Task ${index}`,
        startedAt: Date.now() - 2_000,
      })),
    }];

    const writes = positionedWrites(captureRenderOutput(state));
    const panelBufferBottom = (state.layout.taskPanelRect?.bottom ?? 0) + 1;
    const userRows = state.layout.historyViewportRows.flatMap((viewportRow, index) => {
      if (!viewportRow || state.historyLineAnchors[viewportRow.lineIndex]?.segment !== "user_content") return [];
      const screenRow = 3 + index;
      const write = writes.filter(candidate => candidate.row === screenRow && candidate.col === 1).at(-1);
      return [{ screenRow, line: stripCsi(stripAnsi(write?.text ?? "")) }];
    });
    const visibleWords = userRows.flatMap(row => row.line.trim().split(/\s+/).filter(Boolean));
    const sourceStart = words.indexOf(visibleWords[0]);

    expect(sourceStart).toBeGreaterThan(0); // the top of the overflowing bubble is clipped
    expect(visibleWords).toEqual(words.slice(sourceStart));
    expect(userRows.filter(row => row.screenRow <= panelBufferBottom)
      .every(row => termWidth(row.line) <= state.layout.historyWidth)).toBe(true);
    expect(userRows.some(row => row.screenRow > panelBufferBottom
      && termWidth(row.line) > state.layout.historyWidth)).toBe(true);
  });

  test("keeps an open notification visible while its label passes the task panel", () => {
    const state = createInitialState();
    state.showTurnWork = true;
    state.cols = 120;
    state.rows = 30;
    state.convId = "parent";
    const automated = {
      role: "user" as const,
      text: Array.from({ length: 500 }, (_, index) => `word${String(index).padStart(3, "0")}`).join(" "),
      metadata: {
        startedAt: 1,
        endedAt: 1,
        model: state.model,
        tokens: 0,
        automation: {
          kind: "background_task_completion" as const,
          sourceId: "bash:test",
        },
      },
    };
    state.messages = [
      automated,
      {
        role: "assistant",
        blocks: [{
          type: "text",
          text: Array.from({ length: 35 }, (_, index) => `NEW-${String(index).padStart(2, "0")}`).join("\n"),
        }],
        metadata: null,
      },
    ];
    state.sidebar.conversations = [{
      id: "parent",
      provider: state.provider,
      model: state.model,
      effort: state.effort,
      fastMode: state.fastMode,
      createdAt: 1,
      updatedAt: 2,
      messageCount: 2,
      title: "Parent",
      marked: false,
      pinned: false,
      streaming: false,
      unread: false,
      sortOrder: 0,
      tasks: Array.from({ length: 27 }, (_, index) => ({
        id: `child-${index}`,
        kind: "subagent" as const,
        title: `Task ${index}`,
        startedAt: Date.now() - 2_000,
      })),
    }];

    captureRenderOutput(state);
    const labelLineIndex = state.historyLineAnchors.findIndex(
      anchor => anchor.owner === automated && anchor.segment === "automation_label",
    );
    const panelRect = state.layout.taskPanelRect!;
    const panelHeight = panelRect.bottom - panelRect.top + 1;
    const targetViewStart = labelLineIndex - panelHeight;
    state.scrollOffset = state.layout.totalLines - state.layout.messageAreaHeight - targetViewStart;
    invalidateFrame(state);
    const writes = positionedWrites(captureRenderOutput(state));

    const automatedRows = state.layout.historyViewportRows.flatMap((viewportRow, index) => {
      if (!viewportRow || state.historyLineAnchors[viewportRow.lineIndex]?.owner !== automated) return [];
      return [{ index, segment: state.historyLineAnchors[viewportRow.lineIndex].segment }];
    });
    const contentRows = automatedRows.filter(row => row.segment === "user_content");
    const labelRows = automatedRows.filter(row => row.segment === "automation_label");

    expect(contentRows.length).toBeGreaterThan(0);
    expect(labelRows).toHaveLength(1);

    const labelWrite = writes
      .filter(write => write.row === 3 + labelRows[0]!.index && write.col === 1)
      .at(-1);
    const labelLine = stripCsi(stripAnsi(labelWrite?.text ?? ""));
    expect(labelLine.trim()).toBe("⚙ Background completion");
    expect(termWidth(labelLine)).toBeLessThanOrEqual(state.layout.historyWidth);
  });

  test("keeps canonical scroll state stable when task-panel wrapping appears and disappears", () => {
    const state = createInitialState();
    state.cols = 120;
    state.rows = 20;
    state.convId = "parent";
    state.panelFocus = "chat";
    state.chatFocus = "history";
    state.messages = [{
      role: "assistant",
      blocks: Array.from({ length: 30 }, (_, index) => ({
        type: "text" as const,
        text: `L${String(index).padStart(2, "0")} ${"history words ".repeat(6)}`,
      })),
      metadata: null,
    }];
    state.sidebar.conversations = [{
      id: "parent",
      provider: state.provider,
      model: state.model,
      effort: state.effort,
      fastMode: state.fastMode,
      createdAt: 1,
      updatedAt: 2,
      messageCount: 1,
      title: "Parent",
      marked: false,
      pinned: false,
      streaming: false,
      unread: false,
      sortOrder: 0,
      tasks: [],
    }];

    captureRenderOutput(state);
    const targetRow = state.historyLines.findIndex(line => stripAnsi(line).includes("L08"));
    state.scrollOffset = state.layout.totalLines - state.layout.messageAreaHeight - targetRow;
    state.historyCursor = { row: targetRow, col: 2 };
    state.historyVisualAnchor = { row: targetRow, col: 2 };
    captureRenderOutput(state);

    state.sidebar.conversations[0].tasks = [{
      id: "child",
      kind: "subagent",
      title: "Inspect renderer flow",
      startedAt: Date.now() - 2_000,
    }];
    captureRenderOutput(state);

    const viewStart = state.layout.totalLines - state.layout.messageAreaHeight - state.scrollOffset;
    expect(stripAnsi(state.historyLines[viewStart])).toContain("L08");
    expect(stripAnsi(state.historyLines[state.historyCursor.row])).toContain("L08");
    expect(stripAnsi(state.historyLines[state.historyVisualAnchor.row])).toContain("L08");

    state.sidebar.conversations[0].tasks = [];
    captureRenderOutput(state);

    expect(stripAnsi(state.historyLines[viewStart])).toContain("L08");
  });

  test("only projects decorations in view across a paste of titled chat IDs", () => {
    const state = makeState();
    state.sidebar.open = false;
    state.vim.mode = "insert";
    const id = "1700000000000-madeup";
    state.sidebar.conversations = [{
      id, provider: state.provider, model: state.model,
      effort: state.effort, fastMode: state.fastMode, createdAt: 1, updatedAt: 2,
      messageCount: 1, title: "Before lunch", marked: false,
      pinned: false, streaming: false, unread: false, sortOrder: 0,
    }];
    state.inputBuffer = (id + " /go\n").repeat(200) + "last";
    state.cursorPos = state.inputBuffer.length;
    const offsets = spyOn(chatrefs, "chatOffset");
    try {
      const out = captureRenderOutput(state);
      expect(out).toContain(theme.command + "/go" + theme.reset);
      expect(out).toContain(theme.accent + "[Before lunch]" + theme.reset);
      expect(out).toContain("last");
      expect(offsets.mock.calls.length).toBeLessThan(30);
    } finally {
      offsets.mockRestore();
    }
  });

  test("keeps macro highlighting active while voice placeholders are rendered", () => {
    const state = createInitialState();
    state.cols = 100;
    state.rows = 30;
    state.panelFocus = "chat";
    state.chatFocus = "prompt";
    state.vim.mode = "normal";
    state.inputBuffer = "/go";
    state.cursorPos = state.inputBuffer.length;
    state.voicePromptJobs = [{
      id: 1,
      phase: "transcribing",
      frameIndex: 0,
      insertionPos: 0,
      suffixText: " ",
    }];

    const out = captureRenderOutput(state);

    expect(out).toContain(theme.command + "/go" + theme.reset);
    expect(stripAnsi(out)).toContain("Transcribing… /go");
  });

  test("autocomplete popup is capped instead of covering the whole message area", () => {
    const state = createInitialState();
    state.cols = 100;
    state.rows = 40;
    state.panelFocus = "chat";
    state.chatFocus = "prompt";
    state.vim.mode = "insert";
    state.inputBuffer = "/queue ";
    state.cursorPos = state.inputBuffer.length;
    state.autocomplete = {
      type: "command",
      selection: -1,
      prefix: state.inputBuffer,
      tokenStart: 0,
      matches: Array.from({ length: 25 }, (_, i) => ({
        name: `queue-target-${String(i).padStart(2, "0")}`,
        desc: "conversation",
      })),
    };

    const plain = stripAnsi(captureRenderOutput(state));
    const renderedTargets = plain.match(/queue-target-\d\d/g) ?? [];

    expect(renderedTargets).toHaveLength(10);
    expect(renderedTargets).toContain("queue-target-00");
    expect(renderedTargets).toContain("queue-target-09");
    expect(renderedTargets).not.toContain("queue-target-10");
  });

  test("autocomplete popup accents the matched part of each name", () => {
    const state = createInitialState();
    state.cols = 100;
    state.rows = 30;
    state.panelFocus = "chat";
    state.chatFocus = "prompt";
    state.vim.mode = "insert";
    state.inputBuffer = "/model opus";
    state.cursorPos = state.inputBuffer.length;
    state.autocomplete = {
      type: "command",
      selection: -1,
      prefix: state.inputBuffer,
      tokenStart: 0,
      matches: [{ name: "anthropic claude-opus-5-5", desc: "Opus", matchRanges: [{ start: 17, end: 21 }] }],
    };

    const output = captureRenderOutput(state);

    expect(output).toContain(`anthropic claude-${theme.accent}${theme.bold}opus${theme.boldOff}${theme.text}-5-5`);
  });

  test("autocomplete popup dynamically sizes to visible content", () => {
    const state = createInitialState();
    state.cols = 120;
    state.rows = 30;
    state.panelFocus = "chat";
    state.chatFocus = "prompt";
    state.vim.mode = "insert";
    state.inputBuffer = "/queue ";
    state.cursorPos = state.inputBuffer.length;
    state.autocomplete = {
      type: "command",
      selection: -1,
      prefix: state.inputBuffer,
      tokenStart: 0,
      matches: [
        { name: "alpha", desc: "desc" },
        { name: "beta", desc: "desc" },
      ],
    };

    const writes = positionedWrites(captureRenderOutput(state));
    const autocompleteRows = writes
      .map(write => ({ ...write, plain: stripCsi(stripAnsi(write.text)) }))
      .filter(write => write.plain.includes("alpha") || write.plain.includes("beta"));

    expect(autocompleteRows).toHaveLength(2);
    for (const row of autocompleteRows) {
      expect(termWidth(row.plain)).toBe(12);
      expect(termWidth(row.plain)).toBeLessThan(state.cols - 2);
    }
  });

  test("autocomplete descriptions render color swatches as full blocks", () => {
    const state = createInitialState();
    state.cols = 120;
    state.rows = 30;
    state.panelFocus = "chat";
    state.chatFocus = "prompt";
    state.vim.mode = "insert";
    state.inputBuffer = "/theme ";
    state.cursorPos = state.inputBuffer.length;
    const colors = ["#1d9bf0", "#48cae4", "#00050f"];
    state.autocomplete = {
      type: "command",
      selection: -1,
      prefix: state.inputBuffer,
      tokenStart: 0,
      matches: [{ name: "whale", desc: "███", colorSwatches: colors }],
    };

    const output = captureRenderOutput(state);

    expect(stripCsi(stripAnsi(output))).toContain("whale ███");
    for (const color of colors) {
      expect(output).toContain(`${hexToAnsi(color)}█`);
    }
  });

  test("autocomplete rows never exceed the chat width even with long offscreen matches", () => {
    const state = createInitialState();
    state.cols = 80;
    state.rows = 30;
    state.panelFocus = "chat";
    state.chatFocus = "prompt";
    state.vim.mode = "insert";
    state.inputBuffer = "/queue ";
    state.cursorPos = state.inputBuffer.length;
    state.autocomplete = {
      type: "command",
      selection: -1,
      prefix: state.inputBuffer,
      tokenStart: 0,
      matches: [
        ...Array.from({ length: 10 }, (_, i) => ({
          name: `queue-target-${String(i).padStart(2, "0")}`,
          desc: "conversation",
        })),
        { name: `long-offscreen-${"x".repeat(500)}`, desc: "conversation" },
      ],
    };

    const writes = positionedWrites(captureRenderOutput(state));
    const autocompleteRows = writes
      .map(write => ({ ...write, plain: stripCsi(stripAnsi(write.text)) }))
      .filter(write => write.plain.includes("queue-target") || write.plain.includes("long-offscreen"));

    expect(autocompleteRows).toHaveLength(10);
    for (const row of autocompleteRows) {
      expect(row.col).toBe(1);
      expect(termWidth(row.plain)).toBeLessThanOrEqual(state.cols - 2);
    }
  });

  test("defers older chat-history rendering for first paint, then fills it in", () => {
    const state = createInitialState();
    state.cols = 100;
    state.rows = 30;
    state.convId = "big-conversation";
    state.panelFocus = "sidebar";
    state.messages = Array.from({ length: 40 }, (_, i) => ({
      role: "assistant" as const,
      blocks: [{ type: "text" as const, text: `${i === 0 ? "oldest" : i === 39 ? "newest" : "middle"}-${i} ${"word ".repeat(260)}` }],
      metadata: null,
    }));

    renderSilently(state);

    expect(state.deferredHistoryRender).not.toBeNull();
    expect(state.deferredHistoryRender!.complete).toBe(false);
    expect(stripAnsi(state.historyLines.join("\n"))).not.toContain("oldest-0");
    expect(stripAnsi(state.historyLines.join("\n"))).toContain("newest-39");

    while (hasDeferredHistoryRenderWork(state)) {
      expect(advanceDeferredHistoryRender(state)).toBe(true);
      renderSilently(state);
    }

    expect(state.deferredHistoryRender?.complete).toBe(true);
    expect(stripAnsi(state.historyLines.join("\n"))).toContain("oldest-0");
    expect(stripAnsi(state.historyLines.join("\n"))).toContain("newest-39");
  });

  test("fills first paint with complete newest turns up to one viewport of buffer", () => {
    const state = createInitialState();
    state.cols = 212;
    state.rows = 57;
    state.convId = "turn-sized-conversation";
    state.panelFocus = "sidebar";
    state.messages = [
      { role: "user", text: "oldest-user", metadata: null },
      { role: "assistant", blocks: [{ type: "text", text: `oldest-hidden ${"word ".repeat(4000)}` }], metadata: null },
      { role: "user", text: "older-user", metadata: null },
      { role: "assistant", blocks: [{ type: "text", text: `older-hidden ${"word ".repeat(4000)}` }], metadata: null },
      { role: "user", text: "fill-user", metadata: null },
      { role: "assistant", blocks: [{ type: "text", text: `fill-visible ${"word ".repeat(4000)}` }], metadata: null },
      { role: "user", text: "recent-user", metadata: null },
      { role: "assistant", blocks: [{ type: "text", text: "recent-answer" }], metadata: null },
      { role: "user", text: "newest-user", metadata: null },
      { role: "assistant", blocks: [{ type: "text", text: "newest-answer" }], metadata: null },
    ];

    renderSilently(state);

    const firstPaint = stripAnsi(state.historyLines.join("\n"));
    expect(state.deferredHistoryRender).toMatchObject({ startMessageIndex: 4, complete: false });
    expect(state.historyLines.length).toBeGreaterThanOrEqual(state.layout.messageAreaHeight * 2);
    expect(firstPaint).toContain("fill-visible");
    expect(firstPaint).toContain("newest-answer");
    expect(firstPaint).not.toContain("older-hidden");
    expect(firstPaint).not.toContain("oldest-hidden");

    // Each step adds as many turns as are already shown: the three shown here
    // cover the two that remain.
    expect(advanceDeferredHistoryRender(state)).toBe(true);
    renderSilently(state);
    expect(state.deferredHistoryRender).toMatchObject({ startMessageIndex: 0, complete: true });
    expect(stripAnsi(state.historyLines.join("\n"))).toContain("older-hidden");
    expect(stripAnsi(state.historyLines.join("\n"))).toContain("oldest-hidden");
    expect(advanceDeferredHistoryRender(state)).toBe(false);
  });

  test("deferred history grows geometrically and stays complete after full renders", () => {
    const state = createInitialState();
    state.cols = 120;
    state.rows = 30;
    state.convId = "long-conversation";
    state.panelFocus = "sidebar";
    for (let turn = 0; turn < 64; turn++) {
      state.messages.push(
        { role: "user", text: `question ${turn}`, metadata: null },
        { role: "assistant", blocks: [{ type: "text", text: `answer ${turn}` }], metadata: null },
      );
    }

    renderSilently(state);
    let steps = 0;
    while (advanceDeferredHistoryRender(state)) {
      renderSilently(state);
      steps++;
    }
    expect(state.deferredHistoryRender).toMatchObject({ startMessageIndex: 0, complete: true });
    expect(steps).toBeLessThanOrEqual(7);

    // A streamed turn renders everything; finishing it must not restart the walk.
    state.pendingAI = createPendingAI(Date.now(), state.model);
    state.pendingAI.blocks.push({ type: "text", text: "streaming" });
    renderSilently(state);
    state.messages.push(state.pendingAI);
    state.pendingAI = null;
    renderSilently(state);
    expect(state.deferredHistoryRender).toMatchObject({ startMessageIndex: 0, complete: true });
    expect(stripAnsi(state.historyLines.join("\n"))).toContain("question 0");
  });

  test("remembered bottom restoration does not force wrapping offscreen history", () => {
    const state = createInitialState();
    state.cols = 100;
    state.rows = 20;
    state.convId = "bottom-restore";
    state.panelFocus = "sidebar";
    state.conversationScroll.pendingRestore = {
      convId: state.convId, mode: "percentage", percentage: 1, waitForInitialBackfill: false,
    };
    state.messages = [
      { role: "user", text: "oldest prompt", metadata: null },
      { role: "assistant", blocks: [{ type: "text", text: "oldest offscreen" }], metadata: null },
      { role: "user", text: "newest prompt", metadata: null },
      { role: "assistant", blocks: [{ type: "text", text: "newest response\n".repeat(100) }], metadata: null },
    ];
    renderSilently(state);
    expect(state.conversationScroll.pendingRestore).toBeNull();
    expect(state.scrollOffset).toBe(0);
    expect(state.deferredHistoryRender).toMatchObject({ startMessageIndex: 2, complete: false });
    expect(state.historyLines.join("\n")).not.toContain("oldest offscreen");
  });

  test("abandoned deferred history work does not advance after conversation switch", () => {
    const state = createInitialState();
    state.cols = 100;
    state.rows = 30;
    state.convId = "first-conversation";
    state.panelFocus = "sidebar";
    state.messages = Array.from({ length: 40 }, (_, i) => ({
      role: "assistant" as const,
      blocks: [{ type: "text" as const, text: `${i} ${"word ".repeat(260)}` }],
      metadata: null,
    }));

    renderSilently(state);
    expect(hasDeferredHistoryRenderWork(state)).toBe(true);

    state.convId = "second-conversation";

    expect(hasDeferredHistoryRenderWork(state)).toBe(false);
    expect(advanceDeferredHistoryRender(state)).toBe(false);
  });
});
