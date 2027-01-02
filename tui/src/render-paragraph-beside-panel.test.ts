import { afterEach, describe, expect, test } from "bun:test";
import { PROSE_RIGHT_MARGIN } from "./conversation";
import { invalidateFrame, setScrollRegionsEnabled } from "./frame";
import { getHistoryVisualSelection } from "./historycursor";
import { stripAnsi } from "./historymotions";
import { createPendingAI } from "./messages";
import { cursorZone, handleMouseEvent } from "./mouse";
import { openableTargetAtHistoryPosition } from "./historyopenable";
import { markScrollIntent, setSmoothScroller, SmoothScroller } from "./smoothscroll";
import { createInitialState, type RenderState } from "./state";
import { captureGlide, captureRender, glides } from "./testhelpers/smoothframes";
import { TerminalScreen } from "./testhelpers/terminalscreen";
import { termWidth } from "./textwidth";
import { theme } from "./theme";

/**
 * Assistant text beside the Tasks/Scratchpad cards: a paragraph fills every
 * row to that row's width, beside the cards, below them and across their edge.
 */

const REPORTED = "**What you'd do:** find out how every first-year course at U of T is graded, mainly how much comes from supervised exams and how much from work done at home, where people can use AI. That only exists inside syllabi and nobody has collected it. So you'd:";
const WORDS = "the quick brown fox jumps over a lazy dog and then it rests near some old river stones until evening comes around again".split(" ");
/** Prose with no two places alike, `count` words long. */
const prose = (count: number, seed = 0) => Array.from({ length: count }, (_, i) => `${WORDS[(i * 7 + seed) % WORDS.length]}${i % 5 === 0 ? i : ""}`).join(" ");

function chat(replies: string[], cardRows: number, size = { cols: 140, rows: 40 }): RenderState {
  const state = createInitialState();
  state.cols = size.cols;
  state.rows = size.rows;
  state.convId = "beside-cards";
  state.sidebar.open = false;
  state.panelFocus = "chat";
  state.messages = replies.flatMap((text, index) => [
    { role: "user" as const, text: `Question ${index}`, metadata: null },
    { role: "assistant" as const, blocks: [{ type: "text" as const, text }], metadata: null },
  ]);
  state.scratchpads.put("pad", ["# Today", ...Array.from({ length: cardRows }, (_, index) => `- [ ] To-do item ${index}`)].join("\n"));
  state.sidebar.conversations = [{
    id: state.convId, provider: state.provider, model: state.model, effort: state.effort, fastMode: state.fastMode,
    createdAt: 1, updatedAt: 2, messageCount: state.messages.length, title: "Beside the cards",
    marked: false, pinned: false, streaming: false, unread: false, sortOrder: 0, scratchpad: "pad", tasks: [],
  }];
  return state;
}

function draw(state: RenderState): TerminalScreen {
  invalidateFrame(state);
  const screen = new TerminalScreen(state.rows, state.cols);
  screen.feed(captureRender(state));
  return screen;
}

/** The history's own text on each row of the pane, without the cards. */
function historyText(state: RenderState, screen: TerminalScreen): string[] {
  const { messageAreaHeight, scratchpadRect: card } = state.layout;
  return screen.plainRows().slice(2, 2 + messageAreaHeight).map((row, index) =>
    (card && index + 3 <= card.bottom ? row.slice(0, card.left - 1) : row).trimEnd());
}

interface Shown { index: number; spans: Array<{ lineIndex: number; col: number; at: number; length: number }>; text: string; prefix: number }

/** The rows on screen that show prose, and which columns of the history each one has. */
function proseRows(state: RenderState, text: string[]): Shown[] {
  return state.layout.historyViewportRows.flatMap((row, index) => {
    if (!row || !state.historyLineAnchors[row.lineIndex]?.flow) return [];
    const spans = row.reflow?.spans
      ?? [{ lineIndex: row.lineIndex, col: row.startCol, at: row.displayPrefixWidth, length: row.endCol! - row.startCol }];
    return [{ index, spans, text: text[index]!, prefix: row.displayPrefixWidth }];
  });
}

/** Every paragraph on screen runs on without a gap or a repeat, and no row breaks before it is full. */
function expectFilled(state: RenderState, label = ""): number {
  const text = historyText(state, draw(state));
  const rows = proseRows(state, text);
  const beside = Math.min(state.layout.messageAreaHeight, state.layout.scratchpadRect!.bottom - 3 + 2);
  const full = state.layout.chatWidth - PROSE_RIGHT_MARGIN;
  let joined = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    for (const span of row.spans) {
      const line = stripAnsi(state.historyLines[span.lineIndex]!);
      expect(row.text.slice(span.at, span.at + span.length), `${label} row ${row.index}`)
        .toBe(line.slice(span.col, span.col + span.length).trimEnd());
    }
    const next = rows[i + 1];
    if (!next || next.index !== row.index + 1) continue;
    const last = row.spans.at(-1)!;
    const first = next.spans[0]!;
    const anchor = state.historyLineAnchors[first.lineIndex]!;
    if (first.lineIndex === last.lineIndex) {
      // The next row goes on right after this one (and the space between them).
      const between = stripAnsi(state.historyLines[last.lineIndex]!).slice(last.col + last.length, first.col);
      expect(between.trim(), `${label} row ${row.index}`).toBe("");
      expect(first.col - last.col - last.length).toBeGreaterThanOrEqual(0);
    } else {
      expect(first.lineIndex, `${label} row ${row.index}`).toBe(last.lineIndex + 1);
      expect(last.col + last.length).toBe(stripAnsi(state.historyLines[last.lineIndex]!).length);
      if (anchor.flow!.join === null) continue;
      expect(first.col).toBe(next.prefix);
    }
    joined++;
    const width = row.index < beside ? state.layout.historyWidth : full;
    const word = next.text.slice(stripAnsi(anchor.flow!.prefix).length).trimStart().split(" ")[0]!;
    expect(termWidth(`${row.text} ${word}`), `${label} row ${row.index} "${row.text}" | "${word}"`).toBeGreaterThan(width);
  }
  return joined;
}

afterEach(() => setScrollRegionsEnabled(null));

describe("assistant text beside the side cards", () => {
  test("the reported paragraph fills its rows beside the card", () => {
    const state = chat([`${REPORTED}\n- scrape syllabi off U of T websites\n- check the AI got it right`], 20, { cols: 200, rows: 45 });
    const text = historyText(state, draw(state));
    const start = text.findIndex(row => row.includes("What you'd do:"));
    const width = state.layout.historyWidth;
    const paragraph = text.slice(start, text.findIndex(row => row.includes("- scrape")));
    expect(paragraph.map(row => row.trim()).join(" ")).toBe(REPORTED.replaceAll("**", ""));
    expect(paragraph.length).toBe(Math.ceil(REPORTED.replaceAll("**", "").length / (width - 4)));
    for (const row of paragraph.slice(0, -1)) expect(row.length).toBeGreaterThan(width - 12);
    // Source lines stay lines.
    expect(text[start + paragraph.length]).toBe("  - scrape syllabi off U of T websites");
    expect(text[start + paragraph.length + 1]).toBe("  - check the AI got it right");
    expectFilled(state);
  });

  const MIXED = [
    prose(150, 1),
    `- ${prose(60, 2)}\n- ${prose(8, 3)}\n  1. ${prose(70, 4)}`,
    `> ${prose(65, 5)}`,
    `## ${prose(40, 6)}`,
    "```ts\nconst a = 1;\nconst b = 2;\n```",
    `${prose(30, 7)}\n${prose(45, 8)}`,
    `See [${prose(12, 9)}](https://example.com/some/where) and \`${prose(30, 10)}\` and **${prose(40, 11)}**.`,
  ].join("\n\n");

  test.each([4, 12, 24, 60])("flows at every scroll position, over, beside and below a card of %i rows", cardRows => {
    const state = chat([MIXED, MIXED, MIXED], cardRows);
    draw(state);
    const bottom = state.layout.totalLines - state.layout.messageAreaHeight;
    let joined = 0;
    for (let offset = 0; offset <= bottom; offset++) {
      state.scrollOffset = offset;
      joined += expectFilled(state, `offset ${offset}`);
    }
    expect(joined).toBeGreaterThan(bottom);
  });

  test("below the card only a paragraph that starts beside it moves its words", () => {
    const state = chat([MIXED, MIXED], 12);
    draw(state);
    const { totalLines, messageAreaHeight } = state.layout;
    for (let offset = 0; offset < totalLines - messageAreaHeight; offset++) {
      state.scrollOffset = offset;
      draw(state);
      const viewStart = totalLines - messageAreaHeight - offset;
      const beside = state.layout.scratchpadRect!.bottom - 3 + 2;
      // Where that paragraph ends, every row is the history's own, at its own place.
      let edge = viewStart + beside;
      while (state.historyLineAnchors[edge]?.flow?.join != null) edge++;
      for (let row = edge - viewStart; row < messageAreaHeight; row++) {
        expect(state.layout.historyViewportRows[row], `offset ${offset} row ${row}`)
          .toMatchObject({ lineIndex: viewStart + row, startCol: 0, displayPrefixWidth: 0 });
      }
    }
  });

  test("list items and quotes keep their hanging indent, also when the history has them on one row", () => {
    const item = prose(22, 3);
    const state = chat([`- ${prose(60, 2)}\n  12. ${item}\n> ${prose(23, 5)}`], 24);
    const text = historyText(state, draw(state));
    expect(state.historyLines.filter(line => stripAnsi(line).includes(item))).toHaveLength(1);
    const from = (start: string) => text.findIndex(row => row.startsWith(start));
    const bullet = from("  - "), number = from("    12. "), quote = from("  ┃ ");
    expect(number - bullet).toBeGreaterThan(2);
    for (const row of text.slice(bullet + 1, number)) expect(row).toMatch(/^ {4}\S/);
    expect(quote - number).toBeGreaterThan(1);
    for (const row of text.slice(number + 1, quote)) expect(row).toMatch(/^ {8}\S/);
    expect(text[quote + 1]).toMatch(/^ {2}┃ \S/);
  });

  test("code keeps its own rows", () => {
    const code = `const value = ${"call(argument) + ".repeat(20)}1;`;
    const state = chat([`\`\`\`ts\n${code}\n\`\`\``], 24);
    draw(state);
    for (const row of state.layout.historyViewportRows) expect(row?.reflow).toBeUndefined();
  });

  test("inline code stays one unbroken run of colour where two history rows join", () => {
    const state = chat([`Start \`${prose(70, 4)}\` end`], 24);
    draw(state);
    const row = state.layout.historyViewportRows.findIndex(row => (row?.reflow?.spans.length ?? 0) > 1);
    const { plain, spans } = state.layout.historyViewportRows[row]!.reflow!;
    const joint = spans[1]!.at;
    expect(captureRow(state, row)).toContain(plain.slice(joint - 6, joint + 5));
  });

  test("a selection highlights what it copies, without extra breaks or spaces", () => {
    const text = `${prose(120, 1)}\n\n- ${prose(60, 2)}`;
    const state = chat([text], 8);
    state.chatFocus = "history";
    draw(state);
    const rows = state.historyLineAnchors.flatMap((anchor, row) => anchor.flow && anchor.index === 0 ? [row] : []);
    const spanning = state.layout.historyViewportRows.find(row => row?.reflow)!.reflow!.spans;
    state.vim.mode = "visual";
    state.historyVisualAnchor = { row: spanning[0]!.lineIndex, col: spanning[0]!.col + 2 };
    state.historyCursor = { row: rows.at(-1)!, col: 20 };
    const canonical = rows.filter(row => row >= spanning[0]!.lineIndex).map(row => stripAnsi(state.historyLines[row]!).trim()).join(" ");
    expect(canonical).toContain(getHistoryVisualSelection(state));
    expect(getHistoryVisualSelection(state)).not.toContain("\n");

    const highlighted = state.layout.historyViewportRows.flatMap((_, index) => {
      const painted = highlightedText(captureRow(state, index));
      return painted ? [painted] : [];
    });
    expect(highlighted.join(" ").replace(/ +/g, " ").trim()).toBe(getHistoryVisualSelection(state).trim());
    // The space between two history rows is inside the highlight.
    expect(highlighted.some(row => row.length > state.layout.historyWidth / 2)).toBe(true);
  });

  test("the cursor shows on its character at every column of the history", () => {
    const state = chat([`${prose(90, 1)}\n\n- ${prose(60, 2)}`], 8);
    state.chatFocus = "history";
    draw(state);
    state.historyLineAnchors.forEach((anchor, row) => {
      if (!anchor.flow) return;
      const line = stripAnsi(state.historyLines[row]!);
      for (let col = anchor.flow.prefix.length; col < line.length; col += 9) {
        if (line[col] === " ") continue;
        state.historyCursor = { row, col };
        draw(state);
        const shown = state.layout.historyViewportRows.findIndex(viewport => viewport && (viewport.reflow?.spans
          ?? [{ lineIndex: viewport.lineIndex, col: viewport.startCol, length: viewport.endCol! - viewport.startCol }])
          .some(span => span.lineIndex === row && col >= span.col && col < span.col + span.length));
        expect(highlightedText(captureRow(state, shown)), `${row}:${col}`).toContain(line[col]!);
      }
    });
  });

  test("a click lands on the character under it, and past a row's end on its last one", () => {
    for (const cardRows of [3, 24]) {
      const state = chat([`${prose(120, 1)}\n\n- ${prose(60, 2)}`], cardRows);
      const text = historyText(state, draw(state));
      let joints = 0;
      for (const { index, spans } of proseRows(state, text)) {
        if (!text[index]) continue;
        joints += spans.length - 1;
        for (let col = spans[0]!.at; col < text[index]!.length; col += 3) {
          if (text[index]![col] === " ") continue;
          click(state, col, index);
          const { row, col: at } = state.historyCursor;
          expect(stripAnsi(state.historyLines[row]!)[at], `card ${cardRows} ${index}:${col}`).toBe(text[index]![col]!);
        }
        const end = text[index]!.length;
        if (end + 1 >= state.layout.historyWidth) continue;
        click(state, end + 1, index);
        const last = spans.at(-1)!;
        expect(state.historyCursor).toEqual({ row: last.lineIndex, col: last.col + last.length - 1 });
      }
      expect(joints).toBeGreaterThan(1);
    }
  });

  test("a link works on every row it is wrapped over", () => {
    const label = prose(40, 9);
    const state = chat([`Before it ${prose(14, 2)} [${label}](https://example.com/where) after`], 24);
    const text = historyText(state, draw(state));
    let characters = "";
    for (const { index, spans } of proseRows(state, text)) {
      for (let col = spans[0]!.at; col < text[index]!.length; col++) {
        const span = spans.find(span => col >= span.at && col < span.at + span.length);
        const target = span && openableTargetAtHistoryPosition({
          lines: state.historyLines, wrapContinuation: state.historyWrapContinuation, wrapJoiners: state.historyWrapJoiners,
          copyLines: state.historyCopyLines, lineAnchors: state.historyLineAnchors,
        }, { row: span.lineIndex, col: span.col + col - span.at });
        const hand = cursorZone(state.layout.chatCol + col, 3 + index, state) === "hand";
        expect(hand, `${index}:${col}`).toBe(target === "https://example.com/where");
        if (hand) characters += text[index]![col];
      }
    }
    expect(characters.replaceAll(" ", "")).toBe(label.replaceAll(" ", ""));
  });

  test("a search match across two history rows is highlighted", () => {
    const state = chat([prose(120, 1)], 24);
    draw(state);
    const index = state.layout.historyViewportRows.findIndex(row => row?.reflow);
    const { plain, spans } = state.layout.historyViewportRows[index]!.reflow!;
    const joint = spans[1]!.at;
    const query = plain.slice(joint - 5, joint + 5);
    const before = captureRow(state, index);
    state.search = {
      barOpen: false, barMode: "search", direction: "forward", query, barInput: query, barCursorPos: 0, highlightsVisible: true,
      savedScrollOffset: 0, savedViewportHeight: 0, savedHistoryCursor: { row: 0, col: 0 }, originChatFocus: "history",
    };
    expect(captureRow(state, index)).not.toBe(before);
  });

  test("a streamed reply fills its rows as it grows", () => {
    for (const earlier of [0, 3]) {
      const state = chat(Array.from({ length: earlier }, (_, i) => prose(200, i)), earlier ? 60 : 8);
      const words = `- ${prose(110, 3)}`.split(" ");
      state.pendingAI = createPendingAI(Date.now(), state.model);
      state.pendingAI.blocks.push({ type: "text", text: "" });
      for (let count = 4; count <= words.length; count += 7) {
        (state.pendingAI.blocks[0] as { text: string }).text = words.slice(0, count).join(" ");
        expectFilled(state, `${earlier} earlier, ${count} words`);
      }
    }
  });

  test("frames drawn by moving rows show the same screen as a fresh one", () => {
    setScrollRegionsEnabled(true);
    for (const cardRows of [6, 18]) {
      // One paragraph runs from beside the card to past the end of the pane.
      const state = chat([MIXED, prose(900, 1), MIXED], cardRows);
      const screen = new TerminalScreen(state.rows, state.cols);
      screen.feed(captureRender(state));
      for (const step of [1, 1, 1, 3, 5, -1, -2, 12, 1, 1, 1, 9, 9, -4, 1, -1]) {
        state.scrollOffset += step;
        screen.feed(captureRender(state));
        const moved = screen.plainRows();
        expect(moved).toEqual(draw(state).plainRows());
      }
    }
  });

  test("scrolling glides a long paragraph that runs down the whole pane", () => {
    setScrollRegionsEnabled(true);
    let now = 1000;
    const state = chat([prose(1500, 1), "Done"], 6);
    setSmoothScroller(state, new SmoothScroller(100, () => now));
    const screen = new TerminalScreen(state.rows, state.cols);
    const frames = (ms: number) => captureGlide(state, ms, dt => { now += dt; }, frame => screen.feed(frame));
    frames(300);
    state.scrollOffset = 30;
    frames(400);
    expect(state.layout.historyViewportRows.every(row => row && state.historyLineAnchors[row.lineIndex]?.flow)).toBe(true);
    state.scrollOffset += 3;
    markScrollIntent(state);
    const out = frames(400);
    expect(glides(out).length).toBeGreaterThan(0);
    expect(screen.plainRows()).toEqual(draw(state).plainRows());
  });
});

function click(state: RenderState, col: number, index: number): void {
  const write = process.stdout.write;
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    handleMouseEvent({ type: "mouse", shift: false, meta: false, ctrl: false, col: state.layout.chatCol + col, row: 3 + index, button: 0, action: "press" }, state);
  } finally {
    process.stdout.write = write;
  }
}

/** What a full frame writes to one row of the pane, before the cards. */
function captureRow(state: RenderState, index: number): string {
  invalidateFrame(state);
  const out = captureRender(state);
  const moves = [...out.matchAll(/\x1b\[(\d+);(\d+)H/g)];
  const at = moves.findLastIndex(match => Number(match[1]) === 3 + index && Number(match[2]) === 1);
  return out.slice(moves[at]!.index! + moves[at]![0].length, moves[at + 1]?.index ?? out.length);
}

/** The characters drawn inverted: selected, or under the cursor. */
function highlightedText(write: string): string {
  let text = "";
  let selected = false;
  for (let index = 0; index < write.length;) {
    const escape = /^\x1b\[[0-9;?]*[A-Za-z]/.exec(write.slice(index))?.[0];
    if (escape) {
      if (escape === theme.selectionBg || escape === theme.cursorBg) selected = true;
      else if (escape === theme.reset || escape === "\x1b[0m") selected = false;
      index += escape.length;
      continue;
    }
    if (selected) text += write[index];
    index++;
  }
  return text;
}
