import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createInitialState, type RenderState } from "./state";
import { computeBottomLayout } from "./chatlayout";
import { layoutHistory } from "./historylayout";
import { promptChatRange, rowRefs } from "./chatrefs";
import { openableTargetAtHistoryCursor } from "./historyopenable";
import { wrapLinkedParagraphs } from "./markdown/linkwrap";
import { getHistoryVisualSelection, joinLogicalLines, stripAnsi } from "./historycursor";
import { handleFocusedKey } from "./focus";
import { type ConversationSummary } from "./messages";
import { replaceConversationAt } from "./sidebar/state";
import { termWidth } from "./textwidth";
import { theme } from "./theme";
import { pasteFromClipboard, setTextClipboardSystemForTest } from "./vim/clipboard";

const id = "1798159615080-g8259x";
const other = "1798337234682-1f52aq";
const title = "Mac setup 🐳";
const label = `[${title}]`;

function setup() {
  const state = createInitialState();
  state.sidebar.open = false;
  state.sidebar.conversations = [id, other].map(id => ({ id, title } as ConversationSummary));
  state.cols = 80;
  state.rows = 40;
  return state;
}

function keys(state: RenderState, sequence: string) {
  for (const char of sequence) handleFocusedKey({ type: "char", char }, state);
}

function history(state: RenderState, width: number) {
  const built = layoutHistory(state, width, 30);
  state.layout.messageAreaHeight = 30;
  state.layout.totalLines = built.lines.length;
  state.chatFocus = "history";
  state.vim.mode = "normal";
  return built.lines.map(stripAnsi);
}

describe("conversation references", () => {
  beforeEach(() => setTextClipboardSystemForTest({ platform: "linux", env: {}, commandExists: () => false }));
  afterEach(() => setTextClipboardSystemForTest(null));

  test("a late row in a long paragraph finds its references without reading all earlier ones", () => {
    let reads = 0;
    const refs = Array.from({ length: 1024 }, (_, i) => ({
      get start() { reads++; return 10 * i; },
      get end() { reads++; return 10 * i + 8; },
      id: String(i),
    }));
    expect(rowRefs(refs, 10225, 8)).toEqual([
      { id: "1022", start: -5, end: 3 },
      { id: "1023", start: 5, end: 13 },
    ]);
    expect(reads).toBeLessThan(40);
  });

  test("a wrapped link hits only its own label on each row around a reference", () => {
    const paragraph = "[abcdefghijkl](https://example.com/a) " + id + " [uvwxyz](https://example.com/b)";
    const wrapped = wrapLinkedParagraphs([paragraph], 5, "", new Map([[id, "desk"]]));
    const labels = wrapped.links.flatMap((spans, row) => spans.map(span =>
      [span.target, stripAnsi(wrapped.lines[row]!).slice(span.start, span.end)]));
    expect(labels).toEqual([
      ["https://example.com/a", "abcde"], ["https://example.com/a", "fghij"], ["https://example.com/a", "kl"],
      ["https://example.com/b", "uvwxy"], ["https://example.com/b", "z"],
    ]);
  });

  test("paste, edit and yank in the prompt keep the original IDs", async () => {
    const state = setup();
    const text = `ask ${id} then ${other}.`;
    handleFocusedKey({ type: "paste", text }, state);
    const input = () => computeBottomLayout(state, 80, 40).input;
    const displayed = `ask ${label} then ${label}.`;
    expect(input().lines).toEqual([displayed]);
    expect(input().cursorCol).toBe(termWidth(displayed));
    expect(state.inputBuffer).toBe(text);
    handleFocusedKey({ type: "escape" }, state);
    state.cursorPos = 4;
    keys(state, "yw");
    expect(await pasteFromClipboard()).toBe(id);
    state.cursorPos = 7;
    expect(input().lines).toEqual([`ask ${id} then ${label}.`]);
    keys(state, "yiw");
    expect(await pasteFromClipboard()).toBe(id);
    state.cursorPos = text.indexOf(other);
    keys(state, "viw");
    expect(input().lines).toEqual([displayed]);
    keys(state, "y");
    expect(await pasteFromClipboard()).toBe(other);
    keys(state, "yy");
    expect(await pasteFromClipboard()).toBe(text + "\n");
  });

  test("vertical motions use the painted prompt rows", () => {
    const state = setup();
    state.cols = 24;
    handleFocusedKey({ type: "paste", text: `${id} ABCDEFGHI` }, state);
    const input = () => computeBottomLayout(state, state.cols, 40).input;
    expect(input().cursorLine).toBe(1);
    handleFocusedKey({ type: "up" }, state);
    expect(state.cursorPos).toBe(0);
    expect(input().cursorLine).toBe(0);
  });

  test("a pasted log resolves each repeated conversation title once per edit", () => {
    const state = setup();
    let reads = 0;
    state.sidebar.conversations = [{ ...state.sidebar.conversations[0], get title() { reads++; return title; } }];
    state.inputBuffer = (id + "\n").repeat(200);
    state.cursorPos = state.inputBuffer.length;
    const { input } = computeBottomLayout(state, 80, 40);
    expect(input.lines.at(-2)).toBe(label);
    expect(reads).toBe(1);
  });

  test("a title spanning multiple prompt rows does not trap the cursor", () => {
    const state = setup();
    state.cols = 14;
    handleFocusedKey({ type: "paste", text: id }, state);
    handleFocusedKey({ type: "escape" }, state);
    const input = () => computeBottomLayout(state, state.cols, 40).input;
    expect(input().lines.join("")).toBe(label);
    expect(input().cursorLine).toBe(1);
    keys(state, "k");
    expect(input().cursorLine).toBe(0);
    keys(state, "j");
    expect(input().cursorLine).toBe(1);
  });

  test("cached rows follow late titles, renames and deletion without interpreting title markup", () => {
    const state = setup();
    state.sidebar.conversations = [];
    state.messages = [{ role: "user", text: id, metadata: null },
      { role: "assistant", blocks: [{ type: "text", text: id }], metadata: null }];
    const shown = () => history(state, 70).map(row => row.trim()).filter(Boolean);
    expect(shown()).toEqual([id, id]);
    state.sidebar.conversations = [{ id, title } as ConversationSummary];
    expect(shown()).toEqual([label, label]);
    replaceConversationAt(state.sidebar, 0, { ...state.sidebar.conversations[0], title: "**new**\x1b[2J\nhidden" });
    expect(shown()).toEqual(["[**new**␛[2J]", "[**new**␛[2J]"]);
    state.sidebar.conversations = [];
    expect(shown()).toEqual([id, id]);
  });

  for (const role of ["user", "assistant"] as const) {
    test(`${role} copies distinct IDs from identical titles at any wrap width`, async () => {
      const state = setup();
      const source = `ask ${id}, then ${other}!`;
      state.messages = [role === "user" ? { role, text: source, metadata: null }
        : { role, blocks: [{ type: "text", text: "ask **" + id + "**, then `" + other + "`!" }], metadata: null }];
      for (let width = 14; width <= 80; width++) {
        const rows = history(state, width);
        expect(rows.join("")).not.toContain(id);
        const { contentStart, contentEnd } = state.historyMessageBounds[0];
        expect(joinLogicalLines(state.historyLines, state.historyWrapContinuation, contentStart,
          contentEnd - 1, state.historyWrapJoiners, state.historyCopyLines)).toBe(source);
      }
      const rows = history(state, 80);
      const row = rows.findIndex(line => line.includes(label));
      expect(state.historyLines[row]).toContain(theme.accent + label);
      state.historyCursor = { row, col: rows[row].lastIndexOf(label) + 3 };
      keys(state, "yiw");
      expect(await pasteFromClipboard()).toBe(other);
      keys(state, "yim");
      expect(await pasteFromClipboard()).toBe(source);
      const narrow = history(state, 16);
      const start = narrow.findIndex(line => line.includes("["));
      const end = narrow.findIndex(line => line.includes("]"));
      expect(end).toBeGreaterThan(start);
      state.vim.mode = "visual";
      state.historyVisualAnchor = { row: start, col: narrow[start].indexOf("[") };
      state.historyCursor = { row: end, col: narrow[end].indexOf("]") };
      expect(getHistoryVisualSelection(state)).toBe(id);
      state.historyVisualAnchor = state.historyCursor;
      expect(getHistoryVisualSelection(state)).toBe(id);
    });
  }

  test("Markdown keeps link targets aligned and fenced code literal", () => {
    const state = setup();
    const text = "- " + id + " [site](https://example.com)\n\n```\n" + id + "\n```";
    state.messages = [{ role: "assistant", blocks: [{ type: "text", text }], metadata: null }];
    const rows = history(state, 80);
    const [link] = state.historyLineAnchors[0].links!;
    expect(rows[0].slice(link.start, link.end)).toBe("site");
    expect(rows[0]).toContain(label);
    expect(rows.slice(1).join("")).toContain(id);
  });

  test("a chat ID in a URL parameter stays literal even when the same ID has a label", () => {
    const state = setup();
    const url = `https://example.org/?chat=${id}#${other}`;
    const text = `${id} at ${url}`;
    handleFocusedKey({ type: "paste", text }, state);
    state.messages = [{ role: "user", text, metadata: null }];
    const rows = history(state, 64);
    const row = rows.findIndex(line => line.includes("https"));
    state.historyCursor = { row, col: rows[row]!.indexOf("https") };
    expect(openableTargetAtHistoryCursor(state)).toBe(url);
    expect(computeBottomLayout(state, 140, 40).input.lines).toEqual([`${label} at ${url}`]);
    const at = text.lastIndexOf(id);
    expect(promptChatRange(state, at, at + 1)).toBeUndefined();
  });

  test("keeps unknown IDs, paths and longer tokens literal", () => {
    const state = setup();
    const text = `1798159615080-abcdef /${id}/src x${id} ${other}2`;
    handleFocusedKey({ type: "paste", text }, state);
    expect(computeBottomLayout(state, 140, 40).input.lines).toEqual([text]);
  });
});
