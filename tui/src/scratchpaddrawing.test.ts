import { describe, expect, test } from "bun:test";
import { drawingHash, DRAWING_MAX_BYTES, scratchpadHash } from "@exocortex/shared/scratchpad";
import { handleEvent } from "./events";
import { stripAnsi } from "./historycursor";
import { handleMouseEvent } from "./mouse";
import { render as renderToTerminal } from "./render";
import { drawingRow, parseDrawing } from "./scratchpaddrawing";
import { layoutSidePanels } from "./scratchpadpanel";
import { applyFoldedCards, captureFoldedCards, parseFoldedCards } from "./sidecards";
import { createInitialState, type RenderState } from "./state";
import { termWidth, visibleLength } from "./textwidth";
import { adaptAnsiTruecolor } from "./terminalcolors";
import { terminalColorLevel, theme } from "./theme";

const BG = theme.appBg!;
const rgb = (r: number, g: number, b: number) => adaptAnsiTruecolor(`\x1b[38;2;${r};${g};${b}m`, terminalColorLevel);

function draw(content: string): { rows: string[]; plain: string[]; width: number } {
  const drawing = parseDrawing(content);
  const rows = Array.from({ length: drawing.height }, (_, row) => drawingRow(drawing, row, drawing.width));
  return { rows, plain: rows.map(stripAnsi), width: drawing.width };
}

describe("reading a scratchpad.ansi", () => {
  test("every space and blank row stays, and every row fills the widest one's width", () => {
    const { plain, width } = draw("\n  /\\_/\\\n ( o.o )\n\n   x  \n\n");
    expect(plain).toEqual(["        ", "  /\\_/\\ ", " ( o.o )", "        ", "   x    ", "        "]);
    expect(width).toBe(8);
  });

  test("markdown is text like any other", () => {
    expect(draw("# a\n- [ ] **b**").plain).toEqual(["# a        ", "- [ ] **b**"]);
  });

  test("text left alone has the app's colors; any other color or style is the drawing's", () => {
    expect(draw("a").rows).toEqual([`${theme.reset}${theme.text}${BG}a${theme.reset}`]);
    const [row] = draw("\x1b[1;38;2;1;2;3;48;5;200mb\x1b[39mc\x1b[49md\x1b[0me\x1b[31;100mf").rows;
    expect(row).toBe(
      `${theme.reset}\x1b[1m${rgb(1, 2, 3)}\x1b[48;5;200mb${theme.text}c${BG}d`
      + `${theme.reset}${theme.text}${BG}e\x1b[31m\x1b[100mf${theme.reset}`,
    );
  });

  test("colors written with colons, and each style's own off", () => {
    const [row] = draw("\x1b[38:2::9:8:7;4:3ma\x1b[24mb\x1b[3;9mc\x1b[23md").rows;
    expect(row).toBe(
      `${theme.reset}\x1b[4m${rgb(9, 8, 7)}${BG}a${theme.reset}${rgb(9, 8, 7)}${BG}b`
      + `${theme.reset}\x1b[3;9m${rgb(9, 8, 7)}${BG}c${theme.reset}\x1b[9m${rgb(9, 8, 7)}${BG}d${theme.reset}`,
    );
  });

  test("the cursor moves as in a terminal", () => {
    expect(draw("\x1b[2J\x1b[H\x1b[3;5Hz\x1b[Ha\x1b[2Bb\x1b[1Ac\rd").plain).toEqual(["a    ", "d c  ", " b  z"]);
    expect(draw("abcdef\x1b[3D\x1b[K|\x1b7\x1b[1Gx\x1b8y").plain).toEqual(["xbc|y"]);
    expect(draw("old\nold\x1b[2J\x1b[Hnew").plain).toEqual(["new"]);
    expect(draw("a\tb\x1b[3Cc").plain).toEqual(["a       b   c"]);
  });

  test("wide characters take two columns, and half of one is never left", () => {
    expect(draw("日本\x1b[2Gx").plain).toEqual([" x本"]);
    const drawing = parseDrawing("a日");
    expect(stripAnsi(drawingRow(drawing, 0, 2))).toBe("a ");
  });

  test("nothing but colors and text comes out, whatever goes in", () => {
    const { rows, plain } = draw("\x1b]0;title\x07a\x1b]8;;http://x\x1b\\b\x1b_Gf=100;AAAA\x1b\\c\x1b[?1049h\x1b[6nd\x1b(Be\x1bcf\x07\x00\x9bg\x1b[999;999H\x1b[1;7Hh\x1b[");
    expect(plain).toEqual(["abcdefgh"].map(row => row.slice(0, 6) + "h"));
    expect(rows.join("").replace(/\x1b\[[0-9;]*m/g, "")).toMatch(/^[ -~]*$/);
  });
});

function render(state: RenderState): void {
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try { renderToTerminal(state); } finally { process.stdout.write = write as typeof process.stdout.write; }
}

function stateWith(content: string, other = "a"): RenderState {
  const state = createInitialState();
  state.cols = 140;
  state.rows = 40;
  state.convId = "conv";
  state.sidebar.conversations = ["conv", "other"].map(id => ({
    id, provider: state.provider, model: state.model, effort: state.effort, fastMode: state.fastMode,
    createdAt: 1, updatedAt: 2, messageCount: 0, title: id, marked: false, pinned: false, streaming: false,
    unread: false, sortOrder: 0, tasks: [],
  }));
  for (const [id, text] of [["conv", content], ["other", other]] as const) {
    state.scratchpads.put(drawingHash(text), text);
    state.sidebar.conversations.find(row => row.id === id)!.scratchpad = drawingHash(text);
  }
  return state;
}

/** The drawing's rows inside the card, its borders checked. */
function inside(lines: string[]): string[] {
  const rows = lines.map(stripAnsi);
  expect(rows[0]).toMatch(/^╭─ Scratchpad ─+╮$/);
  expect(rows.at(-1)).toMatch(/^╰.*╯$/);
  expect(new Set(rows.map(termWidth)).size).toBe(1);
  return rows.slice(1, -1).map(row => {
    expect(row).toMatch(/^│ .* │$/);
    return row.slice(2, -2);
  });
}

describe("a drawing in the column", () => {
  test("is its own size inside the card, never too narrow for the title", () => {
    const wide = layoutSidePanels(stateWith(`${"ab".repeat(30)}\n  cd\n`), 100, 30).scratchpad!;
    expect(wide.width).toBe(64);
    expect(inside(wide.lines)).toEqual(["ab".repeat(30), `  cd${" ".repeat(56)}`]);
    const small = layoutSidePanels(stateWith("ab"), 100, 30).scratchpad!;
    expect(small.width).toBe(16);
    expect(inside(small.lines)).toEqual(["ab".padEnd(12)]);
  });

  test("the border keeps its colors whatever the drawing leaves on", () => {
    const row = layoutSidePanels(stateWith("\x1b[7;41mab"), 100, 30).scratchpad!.lines[1];
    expect(row.slice(row.lastIndexOf(" "))).not.toContain("\x1b[41m");
    expect(row.slice(0, row.lastIndexOf(" ")).endsWith(`${theme.reset}${BG}`)).toBe(true);
  });

  test("never leaves its place: one too wide is cut, one too tall scrolls with the wheel", () => {
    const wide = layoutSidePanels(stateWith("日".repeat(300)), 100, 30);
    expect(wide.scratchpad!.lines.map(visibleLength)).toEqual([69, 69, 69]);
    expect(wide.historyWidth).toBe(30);

    const state = stateWith(Array.from({ length: 100 }, (_, row) => `row ${row}`).join("\n"));
    render(state);
    const rect = { ...state.layout.scratchpadRect! };
    const top = () => stripAnsi(layoutSidePanels(state, state.layout.chatWidth, state.layout.messageAreaHeight).scratchpad!.lines[1]).slice(2, -2).trim();
    expect(rect.bottom - rect.top + 1).toBe(state.layout.messageAreaHeight);
    expect(stripAnsi(layoutSidePanels(state, state.layout.chatWidth, state.layout.messageAreaHeight).scratchpad!.lines.at(-1)!)).toContain(`↓ ${102 - state.layout.messageAreaHeight} below`);
    expect(top()).toBe("row 0");
    const wheel = (button: number) => handleMouseEvent({ type: "mouse", button, col: rect.left, row: rect.top + 2, action: "press", shift: false } as never, state);
    wheel(65);
    render(state);
    expect(top()).not.toBe("row 0");
    for (let i = 0; i < 100; i++) wheel(65);
    render(state);
    expect(top()).toBe(`row ${102 - state.layout.messageAreaHeight}`);
    for (let i = 0; i < 100; i++) wheel(64);
    expect(top()).toBe("row 0");
  });

  test("a click shrinks it to the size of a collapsed card and another shows all of it; Shift+click on the header folds it", () => {
    const rows = Array.from({ length: 30 }, (_, row) => `row ${row}`.padEnd(70, "."));
    const state = stateWith(rows.join("\n"));
    render(state);
    const click = (shift: boolean, rowOffset: number) => {
      const rect = state.layout.scratchpadRect!;
      handleMouseEvent({ type: "mouse", button: 0, col: rect.left + 1, row: rect.top + rowOffset, action: "press", shift } as never, state);
      render(state);
    };
    const size = () => {
      const rect = state.layout.scratchpadRect!;
      return [rect.right - rect.left + 1, rect.bottom - rect.top + 1];
    };
    const shown = () => inside(layoutSidePanels(state, state.layout.chatWidth, state.layout.messageAreaHeight).scratchpad!.lines);
    expect(size()).toEqual([74, 32]);
    click(false, 5);
    expect(size()).toEqual([50, 12]);
    expect(shown()).toEqual([...rows.slice(0, 9).map(row => row.slice(0, 46)), "▸ 21 more".padEnd(46)]);

    // Kept per conversation, and across restarts.
    const restarted = stateWith(rows.join("\n"));
    applyFoldedCards(restarted, parseFoldedCards(JSON.parse(JSON.stringify(captureFoldedCards(state)))));
    expect(layoutSidePanels(restarted, 110, 40).scratchpad!.lines).toHaveLength(12);
    restarted.convId = "other";
    expect(layoutSidePanels(restarted, 110, 40).scratchpad!.lines).toHaveLength(3);

    click(true, 0);
    expect(size()).toEqual([50, 1]);
    click(true, 0);
    expect(size()).toEqual([50, 12]);
    click(false, 0);
    expect(size()).toEqual([74, 32]);
    expect(shown()).toEqual(rows);
  });

  test("a click does nothing on one that is no bigger shrunk", () => {
    const state = stateWith("ab\ncd");
    render(state);
    const rect = { ...state.layout.scratchpadRect! };
    handleMouseEvent({ type: "mouse", button: 0, col: rect.left, row: rect.top + 1, action: "press", shift: false } as never, state);
    render(state);
    expect(state.layout.scratchpadRect).toEqual(rect);
    expect(state.foldedCards.size).toBe(0);
  });

  test("a new one shows as it arrives, before its summary, and the one it replaces is let go", () => {
    const state = stateWith("one");
    const shown = () => inside(layoutSidePanels(state, 100, 30).scratchpad!.lines).map(row => row.trim());
    const arrive = (convId: string, content: string) => handleEvent({ type: "scratchpad_updated", convId, content, hash: drawingHash(content) }, state, {} as never);
    arrive("conv", "two");
    expect(shown()).toEqual(["two"]);
    expect(state.scratchpads.has(drawingHash("one"))).toBe(false);
    arrive("other", "two");
    arrive("other", "three");
    expect(shown()).toEqual(["two"]);
    expect(state.scratchpads.has(drawingHash("a"))).toBe(false);
  });

  test("the last one stays while the summary names a newer one that isn't here yet, in its own conversation only", () => {
    const state = stateWith("one");
    const shown = () => {
      const pad = layoutSidePanels(state, 100, 30).scratchpad;
      return pad ? inside(pad.lines).map(row => row.trim()) : undefined;
    };
    expect(shown()).toEqual(["one"]);
    for (const row of state.sidebar.conversations) row.scratchpad = drawingHash("newer");
    expect(shown()).toEqual(["one"]);
    state.convId = "other";
    expect(shown()).toBeUndefined();
  });

  test("one as big as the daemon sends is kept and shown", () => {
    const row = `${"\x1b[38;2;100;100;100;48;2;200;200;200m▀".repeat(60)}\n`;
    const state = stateWith(row.repeat(Math.floor(DRAWING_MAX_BYTES / Buffer.byteLength(row))));
    const pad = layoutSidePanels(state, 160, 50).scratchpad!;
    expect(pad.width).toBe(64);
    expect(pad.lines.every(line => termWidth(stripAnsi(line)) === 64)).toBe(true);
  });

  test("the same text as a drawing and as a list are two contents", () => {
    expect(drawingHash("a")).not.toBe(scratchpadHash("a"));
  });
});
