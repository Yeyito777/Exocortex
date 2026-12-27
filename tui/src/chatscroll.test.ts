import { describe, expect, test } from "bun:test";
import { createStartingBtw } from "./btw/state";
import { captureRender } from "./testhelpers/smoothframes";
import { buildMessageLines } from "./conversation";
import { computeBottomLayout } from "./chatlayout";
import { toggleSidebar } from "./focus";
import { advanceDeferredHistoryRender } from "./historylayout";
import { SIDEBAR_WIDTH } from "./sidebar";
import {
  preserveViewportAcrossHistoryMutation,
  preserveViewportAcrossHistoryPrepend,
  preserveViewportAcrossViewChange,
  preserveViewportAcrossResize,
  toggleSidebarPreservingViewport,
  getViewStart,
  getScrollOffsetForViewStart,
  getViewStartFor,
} from "./chatscroll";
import { stripAnsi } from "./historycursor";
import { handleSearchBarKey, openSearchBar } from "./search";
import { createInitialState } from "./state";
import type { RenderState } from "./state";

function lineLabel(line: string): string | null {
  return stripAnsi(line).match(/L\d+/)?.[0] ?? null;
}

function buildWrappedState(cols: number, rows: number): RenderState {
  const state = createInitialState();
  state.cols = cols;
  state.rows = rows;
  state.messages = [{
    role: "assistant",
    blocks: [{
      type: "text",
      text: Array.from({ length: 40 }, (_, i) =>
        `L${String(i).padStart(2, "0")} alpha beta gamma delta epsilon zeta eta theta iota kappa lambda`,
      ).join("\n"),
    }],
    metadata: null,
  }] as any;

  const render = buildMessageLines(state, cols);
  state.historyLines = render.lines;
  state.historyWrapContinuation = render.wrapContinuation;
  state.historyMessageBounds = render.messageBounds;
  state.layout.totalLines = render.lines.length;
  state.layout.messageAreaHeight = computeBottomLayout(state, cols, rows).messageAreaHeight;
  return state;
}

function firstRowForLabel(lines: string[], label: string): number {
  const row = lines.findIndex(line => lineLabel(line) === label);
  if (row === -1) throw new Error(`label not found: ${label}`);
  return row;
}

describe("resize scroll preservation", () => {
  test("width changes keep the same top logical line visible when scrolled up", () => {
    const state = buildWrappedState(28, 20);
    const oldRender = buildMessageLines(state, state.cols);
    const targetRow = firstRowForLabel(oldRender.lines, "L18");
    state.scrollOffset = getScrollOffsetForViewStart(
      oldRender.lines.length,
      state.layout.messageAreaHeight,
      targetRow,
    );

    preserveViewportAcrossResize(state, 44, 20);

    const newRender = buildMessageLines(state, state.cols);
    const newViewStart = getViewStartFor(
      newRender.lines.length,
      state.layout.messageAreaHeight,
      state.scrollOffset,
    );

    expect(lineLabel(newRender.lines[newViewStart])).toBe("L18");
  });

  test("height changes keep the same top logical line visible when scrolled up", () => {
    const state = buildWrappedState(28, 22);
    const oldRender = buildMessageLines(state, state.cols);
    const targetRow = firstRowForLabel(oldRender.lines, "L12");
    state.scrollOffset = getScrollOffsetForViewStart(
      oldRender.lines.length,
      state.layout.messageAreaHeight,
      targetRow,
    );

    preserveViewportAcrossResize(state, 28, 16);

    const newRender = buildMessageLines(state, state.cols);
    const newViewStart = getViewStartFor(
      newRender.lines.length,
      state.layout.messageAreaHeight,
      state.scrollOffset,
    );

    expect(lineLabel(newRender.lines[newViewStart])).toBe("L12");
  });

  for (const change of ["resize", "toggle sidebar"] as const) {
    test(`${change} preserves the top message when a BTW panel takes up chat rows`, () => {
      const state = buildWrappedState(120, 32);
      state.sidebar.open = false;
      state.btw = createStartingBtw("conv", "aside", "Question", state.provider, state.model, 1);
      state.btw.blocks = [{ type: "text", text: "one\ntwo\nthree" }];
      captureRender(state);
      const target = firstRowForLabel(state.historyLines, "L10");
      state.scrollOffset = getScrollOffsetForViewStart(state.layout.totalLines, state.layout.messageAreaHeight, target);
      captureRender(state);
      expect(lineLabel(state.historyLines[getViewStart(state)])).toBe("L10");

      if (change === "resize") preserveViewportAcrossResize(state, 120, 27);
      else toggleSidebarPreservingViewport(state);
      captureRender(state);
      expect(lineLabel(state.historyLines[getViewStart(state)])).toBe("L10");
    });
  }

  test("pinned-bottom scroll stays pinned on resize", () => {
    const state = buildWrappedState(28, 20);
    state.scrollOffset = 0;

    preserveViewportAcrossResize(state, 44, 16);

    expect(state.scrollOffset).toBe(0);
  });
});

describe("history changing during a search", () => {
  function searchForNextLabel() {
    const state = buildWrappedState(80, 20);
    state.sidebar.open = false;
    state.panelFocus = "chat";
    state.chatFocus = "history";
    state.vim.mode = "normal";
    captureRender(state);
    state.historyCursor = { row: firstRowForLabel(state.historyLines, "L14"), col: 6 };
    state.scrollOffset = getScrollOffsetForViewStart(state.layout.totalLines, state.layout.messageAreaHeight,
      firstRowForLabel(state.historyLines, "L10"));
    openSearchBar(state, "forward");
    handleSearchBarKey(state, { type: "paste", text: "L1" });
    captureRender(state);
    expect(lineLabel(state.historyLines[state.historyCursor.row])).toBe("L15");
    return state;
  }

  test("Enter starts at the original message after older history arrives", () => {
    const state = searchForNextLabel();
    preserveViewportAcrossHistoryPrepend(state, () => {
      state.messages = [{ role: "user", text: "older text", metadata: null }, ...state.messages];
    });
    handleSearchBarKey(state, { type: "enter" });
    expect(lineLabel(state.historyLines[state.historyCursor.row])).toBe("L15");
  });

  test.each(["resize", "sidebar", "append", "stream update"])("Escape restores the original message and viewport after %s", change => {
    const state = searchForNextLabel();
    if (change === "resize") preserveViewportAcrossResize(state, 40, 17);
    else if (change === "sidebar") toggleSidebarPreservingViewport(state);
    else {
      const append = () => {
        state.messages = [...state.messages, { role: "user", text: "newer text", metadata: null }];
      };
      if (change === "append") preserveViewportAcrossHistoryMutation(state, append);
      else {
        append();
        captureRender(state);
      }
    }
    handleSearchBarKey(state, { type: "escape" });
    captureRender(state);
    expect(lineLabel(state.historyLines[state.historyCursor.row])).toBe("L14");
    expect(lineLabel(state.historyLines[getViewStart(state)])).toBe("L10");
  });
});

describe("history replacement scroll preservation", () => {
  test("keeps the same top line when canonical history replaces message identities", () => {
    const state = createInitialState();
    state.cols = 60;
    state.rows = 20;
    state.messages = Array.from({ length: 20 }, (_, i) => ([
      { role: "user" as const, text: `user-${i}`, metadata: null },
      {
        role: "assistant" as const,
        blocks: [{ type: "text" as const, text: `answer-${i}` }],
        metadata: null,
      },
    ])).flat();

    const oldRender = buildMessageLines(state, state.cols);
    const targetRow = oldRender.lines.findIndex(line => stripAnsi(line).includes("user-10"));
    expect(targetRow).toBeGreaterThanOrEqual(0);
    state.layout.totalLines = oldRender.lines.length;
    state.layout.messageAreaHeight = 10;
    state.scrollOffset = getScrollOffsetForViewStart(oldRender.lines.length, 10, targetRow);

    preserveViewportAcrossHistoryMutation(state, () => {
      state.messages = structuredClone(state.messages);
    });

    const newRender = buildMessageLines(state, state.cols);
    const newViewStart = getViewStartFor(newRender.lines.length, 10, state.scrollOffset);
    expect(stripAnsi(newRender.lines[newViewStart])).toContain("user-10");
  });
});

describe("a view change at the bottom", () => {
  const longChat = () => {
    const state = createInitialState();
    state.cols = 60;
    state.rows = 20;
    state.convId = "conv-1";
    state.layout.messageAreaHeight = 10;
    state.messages = Array.from({ length: 200 }, (_, i) => ([
      { role: "user" as const, text: `user-${i}`, metadata: null },
      { role: "assistant" as const, blocks: [{ type: "text" as const, text: `answer-${i}` }], metadata: null },
    ])).flat();
    return state;
  };

  test("lays out only the newest rows, and enough of them to scroll", () => {
    const state = longChat();
    preserveViewportAcrossViewChange(state, () => { state.showTurnWork = true; });
    expect(state.scrollOffset).toBe(0);
    expect(state.deferredHistoryRender?.complete).toBe(false);
    expect(state.layout.totalLines).toBe(state.historyLines.length);
    expect(state.layout.totalLines).toBeGreaterThanOrEqual(20);
    expect(state.layout.totalLines).toBeLessThan(200);
    expect(state.historyLines.map(stripAnsi).join("\n")).toContain("answer-199");
  });

  for (const change of ["resize", "toggle sidebar"] as const) {
    test(`${change} reflows only the visible end when typing at the bottom`, () => {
      const state = longChat();
      state.sidebar.open = false;
      state.chatFocus = "history";
      captureRender(state);
      expect(state.historyLines.length).toBeGreaterThan(200);
      state.chatFocus = "prompt";
      state.inputBuffer = "writing a prompt ".repeat(6);
      if (change === "resize") preserveViewportAcrossResize(state, 44, 28);
      else toggleSidebar(state);
      const width = change === "resize" ? 44 : state.cols - SIDEBAR_WIDTH;
      expect(state.deferredHistoryRender?.width).toBe(width);
      expect(state.deferredHistoryRender?.complete).toBe(false);
      expect(state.layout.totalLines).toBeLessThan(200);
      expect(state.layout.messageAreaHeight).toBe(computeBottomLayout(state, width, state.rows).messageAreaHeight);
      const last = state.historyLines.slice(-state.layout.messageAreaHeight);
      expect(last.map(stripAnsi).join("\n")).toContain("answer-199");
      captureRender(state);
      expect(state.scrollOffset).toBe(0);
      expect(state.historyLines.slice(-state.layout.messageAreaHeight)).toEqual(last);
    });
  }

  test("Ctrl+S keeps the history cursor on its reply while the sidebar has focus", () => {
    const state = longChat();
    state.sidebar.open = false;
    state.chatFocus = "history";
    captureRender(state);
    state.historyCursor.row = state.historyLines.findIndex(line => stripAnsi(line).includes("answer-198"));
    expect(state.historyCursor.row).toBeGreaterThan(0);
    for (let step = 0; step < 2; step++) {
      toggleSidebar(state);
      captureRender(state);
      expect(stripAnsi(state.historyLines[state.historyCursor.row]!)).toContain("answer-198");
    }
  });

  test("Ctrl+S reuses both completed widths, even after laying out a partial first frame", () => {
    const state = longChat();
    state.sidebar.open = false;
    state.messages.push({ role: "assistant", blocks: [{ type: "text", text: "wide or narrow ".repeat(12) }], metadata: null });
    const settle = () => {
      captureRender(state);
      for (let step = 0; step < 10 && advanceDeferredHistoryRender(state); step++) captureRender(state);
      expect(state.deferredHistoryRender?.complete).toBe(true);
      return state.historyLines.length;
    };
    const wide = settle();
    toggleSidebar(state);
    expect(state.deferredHistoryRender?.complete).toBe(false);
    const narrow = settle();
    expect(narrow).toBeGreaterThan(wide);
    for (const expected of [wide, narrow]) {
      toggleSidebar(state);
      expect(state.historyLines.length).toBe(expected);
      expect(advanceDeferredHistoryRender(state)).toBe(false);
    }
    // An edit while the other width was off screen invalidates its rows.
    const first = state.messages[0]!;
    if (first.role === "user") first.text = "edited earlier prompt";
    toggleSidebar(state);
    expect(state.deferredHistoryRender?.complete).toBe(false);
    settle();
    expect(state.historyLines.map(stripAnsi).join("\n")).toContain("edited earlier prompt");
  });

  test("resizing before an opening suffix grows maps the cursor from the rows on screen", () => {
    const state = longChat();
    state.sidebar.open = false;
    captureRender(state);
    expect(state.deferredHistoryRender?.complete).toBe(false);
    state.chatFocus = "history";
    state.historyCursor.row = state.historyLines.findIndex(line => stripAnsi(line).includes("answer-198"));
    expect(state.historyCursor.row).toBeGreaterThan(0);
    preserveViewportAcrossResize(state, 44, 28);
    captureRender(state);
    expect(stripAnsi(state.historyLines[state.historyCursor.row]!)).toContain("answer-198");
  });

  test("keeps the history cursor's row when the cursor is in the history", () => {
    const state = longChat();
    state.panelFocus = "chat";
    state.chatFocus = "history";
    const before = buildMessageLines(state, state.cols);
    state.layout.totalLines = before.lines.length;
    state.historyCursor = { row: before.lines.findIndex(line => stripAnsi(line).includes("answer-150")), col: 0 };
    preserveViewportAcrossViewChange(state, () => { state.showTurnWork = true; });
    expect(stripAnsi(state.historyLines[state.historyCursor.row]!)).toContain("answer-150");
  });
});

describe("older history prepend scroll preservation", () => {
  test("keeps the oldest existing message at the same screen row below instructions and the loading barrier", () => {
    const state = createInitialState();
    state.cols = 80;
    state.rows = 20;
    state.historyLoadingOlder = true;
    state.historyLoadingStartedAt = 1_000;
    const firstExisting = { role: "user" as const, text: "first-existing", metadata: null };
    state.messages = [
      { role: "system_instructions", text: "Follow the repository rules.", metadata: null },
      firstExisting,
      { role: "assistant", blocks: [{ type: "text", text: "existing answer\nline two\nline three" }], metadata: null },
      { role: "user", text: "newest", metadata: null },
      { role: "assistant", blocks: [{ type: "text", text: "newest answer\nline two\nline three" }], metadata: null },
    ];

    const oldRender = buildMessageLines(state, state.cols);
    state.layout.totalLines = oldRender.lines.length;
    state.layout.messageAreaHeight = 10;
    state.scrollOffset = getScrollOffsetForViewStart(oldRender.lines.length, 10, 0);
    const oldViewStart = getViewStartFor(oldRender.lines.length, 10, state.scrollOffset);
    const oldMessageRow = oldRender.lineAnchors.findIndex(anchor =>
      anchor.owner === firstExisting && anchor.segment === "user_content"
    );
    const oldScreenRow = oldMessageRow - oldViewStart;
    expect(oldScreenRow).toBeGreaterThan(0);
    expect(oldScreenRow).toBeLessThan(10);

    preserveViewportAcrossHistoryPrepend(state, () => {
      state.historyLoadingOlder = false;
      state.historyLoadingStartedAt = null;
      state.messages = [
        state.messages[0]!,
        { role: "user", text: "newly-loaded", metadata: null },
        { role: "assistant", blocks: [{ type: "text", text: "older answer\nline two\nline three" }], metadata: null },
        ...state.messages.slice(1),
      ];
    });

    const newRender = buildMessageLines(state, state.cols);
    const newViewStart = getViewStartFor(newRender.lines.length, 10, state.scrollOffset);
    const newMessageRow = newRender.lineAnchors.findIndex(anchor =>
      anchor.owner === firstExisting && anchor.segment === "user_content"
    );
    expect(newMessageRow - newViewStart).toBe(oldScreenRow);
    expect(newViewStart).toBeGreaterThan(0);
  });
});
