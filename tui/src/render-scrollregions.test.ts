import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { freeMessageBand, render } from "./render";
import { createInitialState, type RenderState } from "./state";
import { flushFrame, invalidateFrame, resolveScrollRegionsSetting, setScrollRegionsEnabled } from "./frame";
import { configureInlineImages, inlineImagesInternalsForTest, setInlineImageMode } from "./inlineimages";
import { receiveAttachedDrawing, resetAttachedDrawingsForTest } from "./attacheddrawings";
import { invalidateHistoryImagePlacements } from "./historyimages";
import { SIDEBAR_WIDTH } from "./sidebar";
import { TerminalScreen } from "./testhelpers/terminalscreen";

function capture(state: RenderState): string {
  let out = "";
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stdout.write;
  try {
    render(state);
  } finally {
    process.stdout.write = write as typeof process.stdout.write;
  }
  return out;
}

/** What a terminal that just got a full repaint of the current frame shows. */
function fullRepaint(state: RenderState): TerminalScreen {
  const screen = new TerminalScreen(state.rows, state.cols);
  invalidateFrame(state);
  invalidateHistoryImagePlacements(state);
  screen.feed(capture(state));
  return screen;
}

function historyState(options: { sidebar: boolean; cols?: number; rows?: number }): RenderState {
  const state = createInitialState();
  state.cols = options.cols ?? 100;
  state.rows = options.rows ?? 24;
  state.convId = "c0";
  state.sidebar.open = options.sidebar;
  // Distinct sidebar rows, so a scroll that dragged them along would show.
  state.sidebar.conversations = Array.from({ length: 30 }, (_, i) => ({
    id: `c${i}`,
    provider: state.provider,
    model: state.model,
    effort: state.effort,
    fastMode: state.fastMode,
    createdAt: 1,
    updatedAt: 1000 - i,
    messageCount: 1,
    title: `Conversation ${String(i).padStart(2, "0")}`,
    marked: false,
    pinned: false,
    streaming: false,
    unread: false,
    sortOrder: i,
    tasks: [],
  }));
  state.messages = Array.from({ length: 60 }, (_, index) => ({
    role: "assistant" as const,
    blocks: [{ type: "text" as const, text: `history row ${String(index).padStart(2, "0")}` }],
    metadata: null,
  }));
  return state;
}

/** Rows (1-based) a payload clears and repaints in full. */
function repaintedRows(out: string): number[] {
  return [...out.matchAll(/\x1b\[(\d+);1H(?:\x1b\[[0-9;]*m)*\x1b\[2K/g)].map(match => Number(match[1]));
}

function region(state: RenderState): { start: number; end: number } {
  return { start: 3, end: 2 + state.layout.messageAreaHeight };
}

beforeEach(() => setScrollRegionsEnabled(true));
afterEach(() => {
  setScrollRegionsEnabled(null);
  inlineImagesInternalsForTest.reset();
});

describe("message-area region scrolls", () => {
  for (const sidebar of [false, true]) {
    test(`1–3 row scrolls emit DECSTBM + SU/SD and repaint only the exposed rows (sidebar ${sidebar ? "open" : "closed"})`, () => {
      const state = historyState({ sidebar });
      capture(state);
      state.scrollOffset = 10;
      capture(state);
      const { start, end } = region(state);

      for (const delta of [1, 2, 3, -1, -2, -3]) {
        state.scrollOffset += delta;
        const out = capture(state);
        const rows = Math.abs(delta);
        // scrollOffset grows toward older history: the content moves down (SD).
        const verb = delta > 0 ? "T" : "S";
        expect(out).toContain(`\x1b[${start};${end}r\x1b[${rows}${verb}\x1b[r`);
        expect(out.startsWith("\x1b[?2026h")).toBe(true);
        expect(out.endsWith("\x1b[?2026l")).toBe(true);

        const exposed = Array.from({ length: rows }, (_, i) => delta > 0 ? start + i : end - rows + 1 + i);
        expect(repaintedRows(out).filter(row => row >= start && row <= end)).toEqual(exposed);
      }
    });
  }

  test("switching between a chat and its clone never scrolls one into the other", () => {
    const state = historyState({ sidebar: true });
    state.scrollOffset = 8;
    const screen = new TerminalScreen(state.rows, state.cols);
    screen.feed(capture(state));
    state.convId = "c1";
    state.messages = state.messages.slice();
    state.scrollOffset = 3;
    const switched = capture(state);
    expect(switched).not.toMatch(/\x1b\[\d+;\d+r/);
    screen.feed(switched);
    state.scrollOffset++;
    const scrolled = capture(state);
    expect(scrolled).toMatch(/\x1b\[\d+;\d+r/);
    screen.feed(scrolled);
    expect(screen.plainRows()).toEqual(fullRepaint(state).plainRows());
  });

  test("scrolling just the sidebar leaves stationary history cells untouched", () => {
    const state = historyState({ sidebar: true });
    const screen = new TerminalScreen(state.rows, state.cols);
    screen.feed(capture(state));
    const { start, end } = region(state);
    for (const index of [23, 29, 22, 0]) {
      state.sidebar.selectedItem = { type: "conversation", id: `c${index}` };
      state.sidebar.selectedId = state.sidebar.selectedItem.id;
      state.sidebar.selectedIndex = index;
      const out = capture(state);
      expect(out).toContain("Conversation ");
      expect(out).not.toContain("history row");
      expect(repaintedRows(out).filter(row => row >= start && row <= end)).toEqual([]);
      screen.feed(out);
      expect(screen.plainRows()).toEqual(fullRepaint(state).plainRows());
    }
  });

  test("the sidebar is repainted beside the scrolled rows, and nothing else in them", () => {
    const state = historyState({ sidebar: true });
    capture(state);
    state.scrollOffset = 10;
    capture(state);
    const { start, end } = region(state);

    state.scrollOffset -= 2;
    const out = capture(state);
    const repainted = new Set(repaintedRows(out));
    const sidebarWrites = [...out.matchAll(/\x1b\[(\d+);1H/g)].map(match => Number(match[1]))
      .filter(row => row >= start && row <= end && !repainted.has(row));
    const chatWrites = [...out.matchAll(/\x1b\[(\d+);(\d+)H/g)]
      .filter(match => Number(match[2]) === SIDEBAR_WIDTH + 1 && Number(match[1]) >= start && Number(match[1]) <= end - 2);
    // Rows the scroll supplied get their sidebar columns back...
    expect(sidebarWrites.length).toBeGreaterThan(0);
    expect(sidebarWrites.every(row => row <= end - 2)).toBe(true);
    // ...but their history text is not sent again.
    expect(chatWrites).toEqual([]);
  });

  for (const sidebar of [false, true]) {
    test(`after any sequence of scrolls the screen equals a full repaint (sidebar ${sidebar ? "open" : "closed"})`, () => {
      const state = historyState({ sidebar });
      const screen = new TerminalScreen(state.rows, state.cols);
      screen.feed(capture(state));
      state.scrollOffset = 25;
      screen.feed(capture(state));

      for (const delta of [1, 3, -2, 1, -1, 4, -3, 9, -9, 2, -18, 18, 40, -40]) {
        state.scrollOffset = Math.max(0, state.scrollOffset + delta);
        screen.feed(capture(state));
        expect(screen.plainRows()).toEqual(fullRepaint(state).plainRows());
      }
    });
  }

  test("following streamed output with the sidebar open scrolls the region and matches a full repaint", () => {
    const state = historyState({ sidebar: true });
    const screen = new TerminalScreen(state.rows, state.cols);
    screen.feed(capture(state));

    for (let i = 0; i < 6; i++) {
      state.messages.push({
        role: "assistant",
        blocks: [{ type: "text", text: `streamed line ${i}` }],
        metadata: null,
      });
      const out = capture(state);
      expect(out).toMatch(/\x1b\[3;\d+r\x1b\[\d+S\x1b\[r/);
      screen.feed(out);
      expect(screen.plainRows()).toEqual(fullRepaint(state).plainRows());
    }
  });

  test("typing into a shorter prompt clears old text without repainting the sidebar", () => {
    const state = historyState({ sidebar: true, cols: 110, rows: 24 });
    state.vim.mode = "insert";
    state.inputBuffer = "old text with a longer ending";
    state.cursorPos = state.inputBuffer.length;
    const screen = new TerminalScreen(state.rows, state.cols);
    screen.feed(capture(state));
    state.inputBuffer = "new text";
    state.cursorPos = state.inputBuffer.length;
    const typed = capture(state);
    expect(typed).toContain("new text");
    expect(typed).not.toContain("Conversation ");
    screen.feed(typed);
    expect(screen.plainRows()).toEqual(fullRepaint(state).plainRows());

    // A moved sidebar and a visual selection must both show up.
    state.sidebar.selectedId = "c28";
    state.sidebar.selectedItem = { type: "conversation", id: "c28" };
    state.sidebar.selectedIndex = 28;
    state.vim.mode = "visual";
    state.vim.visualAnchor = 0;
    state.cursorPos = 2;
    const changed = capture(state);
    expect(changed).toContain("Conversation ");
    screen.feed(changed);
    expect(screen.plainRows()).toEqual(fullRepaint(state).plainRows());
  });

  test("scrolling a task card leaves stationary history and sidebar columns untouched", () => {
    const state = historyState({ sidebar: true, cols: 140, rows: 30 });
    state.sidebar.conversations[0].tasks = Array.from({ length: 60 }, (_, i) => ({
      id: "child-" + i, kind: "subagent" as const, title: "Inspect build " + i,
      startedAt: Date.now() - 15_000,
    }));
    state.taskPanelExpansion = { convId: state.convId!, scroll: 0 };
    const screen = new TerminalScreen(state.rows, state.cols);
    screen.feed(capture(state));
    state.taskPanelExpansion.scroll = 6;
    const out = capture(state);
    expect(out).toContain("Inspect build 6");
    expect(out).not.toContain("history row");
    expect(out).not.toContain("Conversation ");
    expect(repaintedRows(out).filter(row => row >= 3 && row <= region(state).end)).toEqual([]);
    screen.feed(out);
    expect(screen.plainRows()).toEqual(fullRepaint(state).plainRows());

    // When the chat and the card change together, both must be drawn.
    state.taskPanelExpansion.scroll++;
    state.messages.push({ role: "assistant", blocks: [{ type: "text", text: "live addition" }], metadata: null });
    const live = capture(state);
    expect(live).toContain("live addition");
    screen.feed(live);
    expect(screen.plainRows()).toEqual(fullRepaint(state).plainRows());
    state.taskPanelExpansion.scroll++;
    state.scrollOffset += 3;
    screen.feed(capture(state));
    expect(screen.plainRows()).toEqual(fullRepaint(state).plainRows());
  });

  test("the task panel beside scrolled history stays correct", () => {
    const state = historyState({ sidebar: true, cols: 140, rows: 30 });
    state.sidebar.conversations[0].tasks = [{
      id: "child",
      kind: "subagent",
      title: "Inspect renderer flow",
      startedAt: Date.now() - 2_000,
    }];
    state.messages = Array.from({ length: 60 }, (_, index) => ({
      role: "assistant" as const,
      blocks: [{ type: "text" as const, text: `L${String(index).padStart(2, "0")} ${"history words ".repeat(8)}` }],
      metadata: null,
    }));
    const screen = new TerminalScreen(state.rows, state.cols);
    screen.feed(capture(state));
    expect(state.layout.taskPanelRect).not.toBeNull();
    state.scrollOffset = 20;
    screen.feed(capture(state));

    // The band starts below the panel and the row it reflows: a terminal
    // that animates region scrolls must not move the panel with the history.
    const panel = state.layout.taskPanelRect!;
    let scrolled = 0;
    for (const delta of [1, 2, -1, 3, -3, 1]) {
      state.scrollOffset += delta;
      const out = capture(state);
      const band = /\x1b\[(\d+);(\d+)r\x1b\[\d+[ST]/.exec(out);
      if (band) {
        scrolled++;
        expect(Number(band[1])).toBe(panel.bottom + 2);
        expect(Number(band[2])).toBe(region(state).end);
      }
      screen.feed(out);
      expect(screen.plainRows()).toEqual(fullRepaint(state).plainRows());
    }
    expect(scrolled).toBeGreaterThan(0);
  });

  test("content that moved is region-scrolled even when the first visible line's index jumped", () => {
    // Over /ssh older pages arrive while scrolling up: the first visible
    // line's index jumps by the prepended lines (and by rows laid out above),
    // while the content on screen moved by the scroll step.
    const owner = {};
    const rows = 20;
    const frame = (offset: number, viewStart: number) => ({
      rows: Array.from({ length: rows }, (_, i) => `\x1b[${i + 1};1H\x1b[2Kline ${i + offset}`),
      cursor: "",
      scrollRegion: { start: 3, end: 18 },
      viewStart,
    });
    const flushed = (next: ReturnType<typeof frame>) => {
      let out = "";
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk: string) => { out += chunk; return true; }) as typeof process.stdout.write;
      try { flushFrame(owner, next); } finally { process.stdout.write = write as typeof process.stdout.write; }
      return out;
    };
    flushed(frame(100, 500));
    // Scrolled back 4 rows; the index moved by 700 (a page was prepended).
    expect(flushed(frame(96, 1196))).toContain("\x1b[3;18r\x1b[4T\x1b[r");
    // Forward 3 rows while the index moved the other way.
    expect(flushed(frame(99, 1100))).toContain("\x1b[3;18r\x1b[3S\x1b[r");
    // Nothing on screen moved: no scroll, nothing redrawn.
    expect(flushed(frame(99, 400))).toBe("");
    // Different content altogether (another conversation): repainted, not scrolled.
    const other = frame(0, 1100);
    other.rows = other.rows.map((row, i) => `${row} other ${i * 7}`);
    expect(flushed(other)).not.toMatch(/\x1b\[\d+;\d+r/);
    invalidateFrame(owner);
  });

  test("the band is the longest run of rows no floating element touches", () => {
    const rect = (top: number, bottom: number) => ({ top, bottom, left: 30, right: 60 });
    expect(freeMessageBand(3, 40, [])).toEqual({ start: 3, end: 40 });
    expect(freeMessageBand(3, 40, [rect(3, 8)])).toEqual({ start: 9, end: 40 });
    expect(freeMessageBand(3, 40, [rect(35, 40)])).toEqual({ start: 3, end: 34 });
    expect(freeMessageBand(3, 40, [rect(3, 8), rect(20, 22)])).toEqual({ start: 23, end: 40 });
    expect(freeMessageBand(3, 9, [rect(5, 7)])).toBeNull();
    expect(freeMessageBand(3, 40, [rect(1, 50)])).toBeNull();
  });

  test("jumps of a page or more repaint the region without scrolling it", () => {
    const state = historyState({ sidebar: true });
    capture(state);
    const height = state.layout.messageAreaHeight;
    state.scrollOffset = height;
    const out = capture(state);
    expect(out).not.toMatch(/\x1b\[\d+;\d+r/);
    const { start, end } = region(state);
    expect(repaintedRows(out).filter(row => row >= start && row <= end)).toHaveLength(height);
  });

  test("resizes still repaint everything", () => {
    const state = historyState({ sidebar: true });
    capture(state);
    state.scrollOffset = 10;
    capture(state);
    state.rows = 26;
    invalidateFrame(state);
    state.scrollOffset = 11;
    const out = capture(state);
    expect(out).not.toMatch(/\x1b\[\d+;\d+r/);
    expect(repaintedRows(out)).toHaveLength(state.rows);
  });

  test("images are placed again after a region scroll and match a full repaint", async () => {
    configureInlineImages({
      fetch: async request => ({ format: "png", width: request.width, height: Math.round(request.width / 2), base64: "UE5H" }),
      onChange: () => {},
    });
    setInlineImageMode("kitty");
    const state = historyState({ sidebar: true, rows: 40 });
    const ref = { id: "e".repeat(64), mediaType: "image/png" as const, width: 400, height: 200, sizeBytes: 5000, name: "chart.png" };
    state.messages.splice(20, 0, {
      role: "assistant",
      blocks: [
        { type: "tool_call", toolCallId: "c1", toolName: "attach", input: { paths: ["chart.png"] }, summary: "chart.png" },
        { type: "tool_result", toolCallId: "c1", toolName: "attach", output: "Attached 1 image", isError: false, images: [ref] },
        { type: "text", text: "Here is the chart." },
      ],
      metadata: null,
    });
    const screen = new TerminalScreen(state.rows, state.cols);
    screen.feed(capture(state));
    const imageLine = state.historyLineAnchors.findIndex(anchor => anchor.images);
    // Image top on viewport row 6.
    state.scrollOffset = state.layout.totalLines - state.layout.messageAreaHeight - (imageLine - 6);
    screen.feed(capture(state));
    await Bun.sleep(0);
    screen.feed(capture(state));
    expect(screen.placements()).toHaveLength(1);

    // Scroll so the image slides partly out of the top, then back, then away.
    let scrolled = 0;
    for (const delta of [-2, -3, -3, 2, 3, 3, 1, -12, 12, 30]) {
      state.scrollOffset += delta;
      const out = capture(state);
      if (/\x1b\[3;\d+r/.test(out)) scrolled++;
      screen.feed(out);
      const full = fullRepaint(state);
      expect(screen.plainRows()).toEqual(full.plainRows());
      expect(screen.placements()).toEqual(full.placements());
      // No image data is sent again for a scroll.
      expect(out).not.toContain("a=t,");
    }
    expect(scrolled).toBeGreaterThanOrEqual(6);
  });
});

describe("flushFrame", () => {
  for (const sidebar of [false, true]) {
    test(`a drawing redrawn while the history scrolls still scrolls the region (sidebar ${sidebar ? "open" : "closed"})`, () => {
      const state = historyState({ sidebar, rows: 30 });
      const ref = { id: "1".repeat(64), sizeBytes: 1, width: 20, height: 24, path: "/w/a.ansi", attachedAt: 1 };
      state.messages.splice(50, 0, {
        role: "assistant", metadata: null,
        blocks: [{ type: "tool_result", toolCallId: "t", toolName: "attach", output: "", isError: false,
          images: [{ id: "a".repeat(64), mediaType: "image/png", width: 10, height: 10, sizeBytes: 1, name: "a.ansi", drawing: ref }] }],
      });
      const draw = (frame: number) => receiveAttachedDrawing({
        type: "attached_drawing", key: `/w/a.ansi#${ref.id}`, hash: String(frame),
        content: Array.from({ length: 24 }, (_, row) => `\x1b[38;5;${16 + frame}m${frame}-${row}`).join("\n"),
      });
      setInlineImageMode("kitty");
      try {
        draw(0);
        state.scrollOffset = 10;
        capture(state);
        const screen = fullRepaint(state);
        for (const [frame, step] of [1, 1, -1, 2, 0, -3, 1].entries()) {
          draw(frame + 1);
          state.scrollOffset += step;
          const out = capture(state);
          expect(/\x1b\[3;\d+r/.test(out)).toBe(step !== 0);
          screen.feed(out);
          expect(screen.plainRows()).toEqual(fullRepaint(state).plainRows());
        }
      } finally {
        inlineImagesInternalsForTest.reset();
        resetAttachedDrawingsForTest();
      }
    });
  }

  test("a changed style, later overlay, resize or chat switch rules out a card-only update", () => {
    const owner = {};
    const frame = (title: string, style = 31, left = 10, overlay = "", convId = "a") => {
      const prefix = `\x1b[1;1H\x1b[2K\x1b[${style}mhistory\x1b[0m`;
      const row = prefix + `\x1b[1;${left}H${title}`;
      return {
        rows: [row + overlay], convId, cursor: "", scrollRegion: null, viewStart: 0,
        tails: [{ start: prefix.length, end: row.length, left, right: left + title.length - 1 }],
      };
    };
    const write = process.stdout.write;
    let out = "";
    process.stdout.write = ((chunk: string) => { out += chunk; return true; }) as typeof process.stdout.write;
    try {
      flushFrame(owner, frame("A"));
      out = "";
      flushFrame(owner, frame("B"));
      expect(out).toContain("\x1b[1;10HB");
      expect(out).not.toContain("history");
      for (const next of [
        frame("C", 32), frame("D", 32, 10, "\x1b[1;10Hoverlay"), frame("E", 32),
        frame("F", 32, 11), frame("GG", 32, 11), frame("HH", 32, 11, "", "b"),
      ]) {
        out = "";
        flushFrame(owner, next);
        expect(out).toContain(next.rows[0]);
      }
    } finally {
      process.stdout.write = write;
    }
  });

  test("the pinned segment moves back to its own column without resending the chat row", () => {
    const owner = {};
    const frame = (first: number) => {
      const pinned = Array.from({ length: 12 }, (_, i) => {
        const move = "\x1b[" + (i + 1) + ";1H";
        const body = i === 9 || i === 10 ? "same" : "side " + i;
        const start = (move + "\x1b[2K").length;
        return { start, end: start + move.length + body.length, body };
      });
      const rows = pinned.map(({ body }, i) => {
        const move = "\x1b[" + (i + 1) + ";";
        return move + "1H\x1b[2K" + move + "1H" + body + move + "9Hchat " + (first + i);
      });
      return { rows, pinned, cursor: "", scrollRegion: { start: 2, end: 11 }, viewStart: first };
    };
    const write = process.stdout.write;
    let out = "";
    process.stdout.write = ((chunk: string) => { out += chunk; return true; }) as typeof process.stdout.write;
    try {
      flushFrame(owner, frame(0));
      out = "";
      flushFrame(owner, frame(1));
    } finally {
      process.stdout.write = write;
    }
    expect(out).toContain("\x1b[2;11r\x1b[1S\x1b[r");
    expect(out).toContain("\x1b[9;1Hside 8");
    expect(out).not.toContain("\x1b[10;1Hsame");
    expect(out).not.toContain("\x1b[9;9H");
    expect(out).toContain("\x1b[11;9Hchat 11");
  });

  test("tells the graphics callback whether the region scrolled", () => {
    const owner = {};
    const rowsFor = (first: number) => Array.from({ length: 12 }, (_, i) => `\x1b[${i + 1};1H\x1b[2Kline ${first + i}`);
    const seen: boolean[] = [];
    const frame = (first: number) => ({
      rows: rowsFor(first),
      cursor: "",
      scrollRegion: { start: 2, end: 11 },
      viewStart: first,
      graphics: (scrolled: boolean) => {
        seen.push(scrolled);
        return "";
      },
    });
    const write = process.stdout.write;
    let out = "";
    process.stdout.write = ((chunk: string) => { out += chunk; return true; }) as typeof process.stdout.write;
    try {
      flushFrame(owner, frame(0));
      flushFrame(owner, frame(0));
      out = "";
      flushFrame(owner, frame(1));
    } finally {
      process.stdout.write = write;
    }
    expect(seen).toEqual([false, false, true]);
    expect(out).toContain("\x1b[2;11r\x1b[1S\x1b[r");
  });
});

describe("tui.scrollRegions: false", () => {
  test("keeps the older optimization: LF/RI region scrolls, full width only", () => {
    setScrollRegionsEnabled(false);
    const closed = historyState({ sidebar: false });
    capture(closed);
    closed.scrollOffset = 20;
    capture(closed);
    closed.scrollOffset -= 2;
    const up = capture(closed);
    const { start, end } = region(closed);
    expect(up).toContain(`\x1b[${start};${end}r\x1b[${end};1H\n\n\x1b[r`);
    expect(up).not.toMatch(/\x1b\[\d+S/);

    const open = historyState({ sidebar: true });
    capture(open);
    open.scrollOffset = 20;
    capture(open);
    open.scrollOffset -= 2;
    const repaint = capture(open);
    expect(repaint).not.toMatch(/\x1b\[\d+;\d+r/);
    expect(repaintedRows(repaint).filter(row => row >= start && row <= end)).toHaveLength(open.layout.messageAreaHeight);
  });

  test("config.json tui.scrollRegions defaults to on", () => {
    expect(resolveScrollRegionsSetting(() => ({}))).toBe(true);
    expect(resolveScrollRegionsSetting(() => ({ tui: { scrollRegions: true } }))).toBe(true);
    expect(resolveScrollRegionsSetting(() => ({ tui: { scrollRegions: false } }))).toBe(false);
    expect(resolveScrollRegionsSetting(() => { throw new Error("unreadable"); })).toBe(true);
  });
});
