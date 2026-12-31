import { describe, expect, test } from "bun:test";
import { buildMessageLines } from "./conversation";
import { stripAnsi } from "./historycursor";
import { loadTurnWorkPreference, saveTurnWorkPreference } from "./diagnostics";
import { handleFocusedKey } from "./focus";
import { handleSidebarSearchBarKey, openSidebarSearchBar } from "./sidebarsearch";
import { findSearchMatches, getSearchBarViewport, handleSearchBarKey, jumpToSearchMatch, openSearchBar } from "./search";
import { createInitialState } from "./state";
import type { RenderState } from "./state";

function setupSearchState(messages?: RenderState["messages"]): RenderState {
  const state = createInitialState();
  state.showTurnWork = false;
  state.messages = messages ?? [
    {
      role: "assistant",
      blocks: [{ type: "text", text: "alpha beta gamma" }],
      metadata: null,
    },
    {
      role: "assistant",
      blocks: [{ type: "text", text: "beta delta" }],
      metadata: null,
    },
  ];

  const { lines, lineAnchors, wrapContinuation, messageBounds } = buildMessageLines(state, 80);
  state.historyLineAnchors = lineAnchors;
  state.historyLines = lines;
  state.historyWrapContinuation = wrapContinuation;
  state.historyMessageBounds = messageBounds;
  state.layout.totalLines = lines.length;
  state.layout.messageAreaHeight = lines.length;
  state.layout.chatWidth = 80;
  state.panelFocus = "chat";
  state.chatFocus = "history";
  state.vim.mode = "normal";
  state.historyCursor = { row: 0, col: 0 };

  return state;
}

function rowColOfTerm(state: RenderState, term: string, occurrence = 0): { row: number; col: number } {
  let seen = 0;
  for (let row = 0; row < state.historyLines.length; row++) {
    const plain = stripAnsi(state.historyLines[row]);
    let from = 0;
    while (from <= plain.length - term.length) {
      const idx = plain.toLowerCase().indexOf(term.toLowerCase(), from);
      if (idx === -1) break;
      if (seen === occurrence) return { row, col: idx };
      seen++;
      from = idx + 1;
    }
  }
  throw new Error(`term not found: ${term} #${occurrence}`);
}

describe("chat history search", () => {
  test("/ opens the search bar in normal mode", () => {
    const state = setupSearchState();

    const result = handleFocusedKey({ type: "char", char: "/" }, state);

    expect(result).toEqual({ type: "handled" });
    expect(state.search?.barOpen).toBe(true);
    expect(state.search?.direction).toBe("forward");
  });

  test("typing follows streaming rows even when the render reuses the same array", () => {
    const state = setupSearchState();
    state.historyLines = ["start", "builder", "waiting"];
    openSearchBar(state, "forward");
    handleSearchBarKey(state, { type: "char", char: "b" });
    expect(state.historyCursor).toEqual({ row: 1, col: 0 });
    state.historyLines[1] = "blocked";
    state.historyLines[2] = "new build";
    handleSearchBarKey(state, { type: "char", char: "u" });
    expect(state.historyCursor).toEqual({ row: 2, col: 4 });
    state.historyLines.push("bus");
    handleSearchBarKey(state, { type: "char", char: "s" });
    expect(state.historyCursor).toEqual({ row: 3, col: 0 });
  });

  test.each(["forward", "backward"] as const)("live %s preview wraps overlapping hits and keeps source offsets", direction => {
    const state = setupSearchState();
    state.historyLines = ["aaa"];
    openSearchBar(state, direction);
    handleSearchBarKey(state, { type: "paste", text: "AA" });
    expect(state.historyCursor).toEqual({ row: 0, col: 1 });
    handleSearchBarKey(state, { type: "escape" });
    state.historyLines = ["İneedle"];
    openSearchBar(state, direction);
    handleSearchBarKey(state, { type: "paste", text: "Needle" });
    expect(state.historyCursor).toEqual({ row: 0, col: 1 });
  });

  test.each(["forward", "backward"] as const)("a %s search from the prompt starts after trailing folded notices", direction => {
    const previous = loadTurnWorkPreference();
    const state = setupSearchState([
      { role: "assistant", blocks: [{ type: "text", text: "Earlier Daemon restarted notice." }], metadata: null },
      { role: "system", text: "✗ Daemon restarted", color: "error", metadata: null },
    ]);
    state.chatFocus = "prompt";
    try {
      openSearchBar(state, direction);
      handleSearchBarKey(state, { type: "paste", text: "Daemon restarted" });
      handleSearchBarKey(state, { type: "enter" });
      expect(state.showTurnWork).toBe(direction === "backward");
      expect(stripAnsi(state.historyLines[state.historyCursor.row])).toContain(
        direction === "backward" ? "✗ Daemon restarted" : "Earlier Daemon restarted",
      );
    } finally {
      saveTurnWorkPreference(previous);
    }
  });

  test("search finds text past the cutoff of a folded notification", () => {
    const previous = loadTurnWorkPreference();
    const state = setupSearchState([{
      role: "user", text: "[notification] Gmail · message\n" + "body ".repeat(500) + "last-needle",
      metadata: { startedAt: 500, endedAt: 500, model: "gpt-6-astra", tokens: 0, automation: { kind: "external_notification" } },
    }]);
    expect(state.historyLines.join("")).not.toContain("last-needle");
    state.chatFocus = "prompt";
    try {
      openSearchBar(state, "backward");
      handleSearchBarKey(state, { type: "paste", text: "last-needle" });
      handleSearchBarKey(state, { type: "enter" });
      expect(stripAnsi(state.historyLines[state.historyCursor.row])).toContain("last-needle");
    } finally {
      saveTurnWorkPreference(previous);
    }
  });

  test.each(["forward", "backward"] as const)("%s repeats stop reading history at a nearby hit", direction => {
    const state = setupSearchState();
    state.showTurnWork = true;
    const lines = Array<string>(10_000).fill("a long line");
    lines[4999] = lines[5001] = "İneedle";
    state.historyLines = lines;
    state.historyCursor = { row: 5000, col: 0 };
    openSearchBar(state, direction);
    handleSearchBarKey(state, { type: "paste", text: "needle" });
    handleSearchBarKey(state, { type: "enter" });
    let reads = 0;
    state.historyLines = new Proxy(lines, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) reads++;
        return Reflect.get(target, prop, receiver);
      },
    });
    state.historyCursor = { row: 5000, col: 0 };
    expect(jumpToSearchMatch(state, direction)).toBe(true);
    expect(state.historyCursor).toEqual({ row: direction === "forward" ? 5001 : 4999, col: 1 });
    expect(reads).toBeLessThan(10);
  });

  test.each(["forward", "backward"] as const)("%s wraps last to hits on the starting row, including overlaps", direction => {
    const state = setupSearchState();
    state.showTurnWork = true;
    state.historyLines = ["before", "İaaa", "after"];
    state.historyCursor = { row: 1, col: direction === "forward" ? 2 : 1 };
    openSearchBar(state, direction);
    handleSearchBarKey(state, { type: "paste", text: "aa" });
    handleSearchBarKey(state, { type: "enter" });
    expect(state.historyCursor).toEqual({ row: 1, col: direction === "forward" ? 1 : 2 });
    state.historyLines[direction === "forward" ? 2 : 0] = "Aaa";
    state.historyCursor = { row: 1, col: direction === "forward" ? 2 : 1 };
    expect(jumpToSearchMatch(state, direction)).toBe(true);
    expect(state.historyCursor).toEqual(direction === "forward" ? { row: 2, col: 0 } : { row: 0, col: 1 });
  });

  test("a backward search from the prompt includes the last character", () => {
    const state = setupSearchState();
    state.historyLines = ["x x"];
    state.chatFocus = "prompt";
    openSearchBar(state, "backward");
    handleSearchBarKey(state, { type: "char", char: "x" });
    expect(state.historyCursor).toEqual({ row: 0, col: 2 });
    handleSearchBarKey(state, { type: "enter" });
    expect(state.historyCursor).toEqual({ row: 0, col: 2 });
  });

  test("live search moves the history cursor and Escape restores it", () => {
    const state = setupSearchState();
    const start = { ...state.historyCursor };

    openSearchBar(state, "forward");
    handleSearchBarKey(state, { type: "char", char: "b" });
    handleSearchBarKey(state, { type: "char", char: "e" });
    handleSearchBarKey(state, { type: "char", char: "t" });
    handleSearchBarKey(state, { type: "char", char: "a" });

    expect(state.historyCursor).toEqual(rowColOfTerm(state, "beta", 0));

    handleSearchBarKey(state, { type: "escape" });

    expect(state.search?.barOpen).toBe(false);
    expect(state.historyCursor).toEqual(start);
    expect(state.chatFocus).toBe("history");
  });

  test("confirmed search persists query and n/N navigate between matches", () => {
    const state = setupSearchState();

    openSearchBar(state, "forward");
    for (const ch of "beta") handleSearchBarKey(state, { type: "char", char: ch });
    handleSearchBarKey(state, { type: "enter" });

    expect(state.search?.query).toBe("beta");
    expect(state.search?.highlightsVisible).toBe(true);
    expect(state.chatFocus).toBe("history");
    expect(state.historyCursor).toEqual(rowColOfTerm(state, "beta", 0));

    expect(jumpToSearchMatch(state, "forward")).toBe(true);
    expect(state.historyCursor).toEqual(rowColOfTerm(state, "beta", 1));

    expect(jumpToSearchMatch(state, "backward")).toBe(true);
    expect(state.historyCursor).toEqual(rowColOfTerm(state, "beta", 0));
  });

  test(":noh hides search highlights without clearing the last query", () => {
    const state = setupSearchState();

    openSearchBar(state, "forward");
    for (const ch of "beta") handleSearchBarKey(state, { type: "char", char: ch });
    handleSearchBarKey(state, { type: "enter" });

    expect(state.search?.query).toBe("beta");
    expect(state.search?.highlightsVisible).toBe(true);

    const result = handleFocusedKey({ type: "char", char: ":" }, state);
    expect(result).toEqual({ type: "handled" });
    expect(state.search?.barOpen).toBe(true);
    expect(state.search?.barMode).toBe("command");

    for (const ch of "noh") handleSearchBarKey(state, { type: "char", char: ch });
    handleSearchBarKey(state, { type: "enter" });

    expect(state.search?.barOpen).toBe(false);
    expect(state.search?.query).toBe("beta");
    expect(state.search?.highlightsVisible).toBe(false);

    expect(jumpToSearchMatch(state, "forward")).toBe(true);
    expect(state.search?.highlightsVisible).toBe(true);
    expect(state.historyCursor).toEqual(rowColOfTerm(state, "beta", 1));
  });

  test.each(["history", "sidebar"])("%s search edits whole characters without splitting emoji or accents", target => {
    const state = setupSearchState();
    const sidebar = target === "sidebar";
    if (sidebar) openSidebarSearchBar(state.sidebar, "forward");
    else openSearchBar(state, "forward");
    const search = (sidebar ? state.sidebar.search : state.search)!;
    const press = (key: Parameters<typeof handleSearchBarKey>[1]) => sidebar
      ? handleSidebarSearchBarKey(state.sidebar, key)
      : handleSearchBarKey(state, key);
    press({ type: "paste", text: "x🧑🏽‍💻e\u0301" });
    press({ type: "left" });
    expect(search.barCursorPos).toBe("x🧑🏽‍💻".length);
    press({ type: "backspace" });
    expect(search.barInput).toBe("xe\u0301");
    press({ type: "right" });
    expect(search.barCursorPos).toBe(3);
    press({ type: "home" });
    press({ type: "right" });
    press({ type: "delete" });
    expect(search.barInput).toBe("x");
  });

  test("lowercase expansion keeps cursor and highlights in original text coordinates", () => {
    const state = setupSearchState();
    state.historyLines = ["İstanbul", "a needle"];
    openSearchBar(state, "forward");
    handleSearchBarKey(state, { type: "paste", text: "needle" });
    expect(state.historyCursor).toEqual({ row: 1, col: 2 });
    expect(findSearchMatches("İ İx", "İx")).toEqual([{ from: 2, to: 4 }]);
    expect(findSearchMatches("İİİ", "İİ")).toEqual([{ from: 0, to: 2 }, { from: 1, to: 3 }]);
    expect(findSearchMatches("i\u0307x", "İx")).toEqual([{ from: 0, to: 3 }]);
  });

  test("search bar viewport uses terminal width for wide input", () => {
    const state = setupSearchState();
    openSearchBar(state, "forward");
    state.search!.barInput = "ab🦋cd";
    state.search!.barCursorPos = state.search!.barInput.length;

    const viewport = getSearchBarViewport(state.search!, 6);

    expect(stripAnsi(viewport.line)).toBe("/ 🦋cd");
    expect(viewport.cursorCol).toBe(6);
  });
});
