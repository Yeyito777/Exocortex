import { describe, expect, test } from "bun:test";
import { handleFocusedKey } from "./focus";
import type { ConversationSummary, FolderSummary } from "./messages";
import { createInitialState } from "./state";
import { renderSidebar, SIDEBAR_WIDTH, updateConversation } from "./sidebar";
import {
  focusConversationById,
  getVisibleConversationIndicesForQuery,
  handleSidebarSearchBarKey,
  jumpToSidebarSearchMatch,
  openSidebarSearchBar,
} from "./sidebarsearch";
import { termWidth } from "./textwidth";

function conversation(id: string, title: string, sortOrder: number, folderId: string | null = null): ConversationSummary {
  return {
    id,
    provider: "openai",
    model: "gpt-5.4",
    effort: "high",
    fastMode: false,
    createdAt: sortOrder,
    updatedAt: sortOrder,
    messageCount: 0,
    title,
    marked: false,
    pinned: false,
    streaming: false,
    unread: false,
    sortOrder,
    folderId,
  };
}

function folder(id: string, name: string, sortOrder: number, parentId: string | null = null): FolderSummary {
  return { id, name, parentId, createdAt: sortOrder, updatedAt: sortOrder, pinned: false, sortOrder };
}

function setupSidebarState() {
  const state = createInitialState();
  state.sidebar.open = true;
  state.panelFocus = "sidebar";
  state.vim.mode = "normal";
  state.sidebar.conversations = [
    conversation("conv-1", "Alpha plans", 1),
    conversation("conv-2", "beta release", 2),
    conversation("conv-3", "Gamma notes", 3),
    conversation("conv-4", "Beta retro", 4),
  ];
  state.sidebar.selectedIndex = 0;
  state.sidebar.selectedId = "conv-1";
  return state;
}

function searchSidebar(state: ReturnType<typeof setupSidebarState>, query: string): void {
  handleFocusedKey({ type: "char", char: "/" }, state);
  if (query) handleFocusedKey({ type: "paste", text: query }, state);
  handleFocusedKey({ type: "enter" }, state);
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

describe("sidebar conversation search", () => {
  test("/ opens search, live-matches titles case-insensitively, and Escape restores selection", () => {
    const state = setupSidebarState();

    expect(handleFocusedKey({ type: "char", char: "/" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.search?.barOpen).toBe(true);
    expect(state.sidebar.search?.direction).toBe("forward");

    for (const ch of "beta") {
      expect(handleFocusedKey({ type: "char", char: ch }, state)).toEqual({ type: "handled" });
    }

    expect(state.sidebar.selectedId).toBe("conv-2");

    expect(handleFocusedKey({ type: "escape" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.search?.barOpen).toBe(false);
    expect(state.sidebar.selectedId).toBe("conv-1");
  });

  test.each(["conversation", "folder"] as const)("zero matches cannot act on the previously selected %s", kind => {
    const state = setupSidebarState();
    state.sidebar.folders = [folder("work", "Work", 1)];
    if (kind === "folder") {
      state.sidebar.selectedId = null;
      state.sidebar.selectedItem = { type: "folder", id: "work" };
    } else state.sidebar.selectedItem = { type: "conversation", id: "conv-1" };
    searchSidebar(state, "no-such-match");
    const rendered = renderSidebar(state.sidebar, 12, true, null).map(stripAnsi).join("\n");
    expect(rendered).not.toContain("Alpha plans");
    expect(rendered).not.toContain("Work");
    for (const char of ["d", "d", "x", ".", "1", "F", ";"]) {
      expect(handleFocusedKey({ type: "char", char }, state)).toEqual({ type: "handled" });
    }
    expect(state.sidebar.pendingDeleteItem).toBeNull();
    expect(state.sidebar.prompt).toBeNull();
    expect(state.sidebar.actionMenu).toBeNull();
    expect(handleFocusedKey({ type: "enter" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.conversations).toHaveLength(4);
  });

  test("an empty query leaves ordinary sidebar actions available only when focused", () => {
    const state = setupSidebarState();
    state.sidebar.selectedItem = { type: "conversation", id: "conv-1" };
    searchSidebar(state, "");
    state.panelFocus = "chat";
    for (const char of ["d", "d", ";"]) handleFocusedKey({ type: "char", char }, state);
    expect(state.sidebar.pendingDeleteItem).toBeNull();
    expect(state.sidebar.actionMenu).toBeNull();
    expect(state.sidebar.conversations).toHaveLength(4);
    state.panelFocus = "sidebar";
    handleFocusedKey({ type: "char", char: "d" }, state);
    expect(handleFocusedKey({ type: "char", char: "d" }, state)).toEqual({ type: "delete_conversation", convId: "conv-1" });
  });

  test("an async rename out of the search cancels the first delete key even if the row reappears", () => {
    const state = setupSidebarState();
    state.sidebar.listLoaded = true;
    searchSidebar(state, "Alpha");
    handleFocusedKey({ type: "char", char: "d" }, state);
    expect(state.sidebar.pendingDeleteId).toBe("conv-1");
    updateConversation(state.sidebar, conversation("conv-1", "Other", 1));
    updateConversation(state.sidebar, conversation("conv-1", "Alpha again", 1));
    expect(state.sidebar.selectedId).toBe("conv-1");
    expect(handleFocusedKey({ type: "char", char: "d" }, state)).toEqual({ type: "handled" });
  });

  test("a new match between delete keys cannot join the confirmed range", () => {
    const state = setupSidebarState();
    searchSidebar(state, "beta");
    for (const char of ["v", "j", "d"]) handleFocusedKey({ type: "char", char }, state);
    expect(state.sidebar.pendingDeleteId).toBe("conv-4");
    updateConversation(state.sidebar, conversation("conv-3", "Beta follow-up", 3));
    expect(handleFocusedKey({ type: "char", char: "d" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.conversations).toHaveLength(4);
    expect(handleFocusedKey({ type: "char", char: "d" }, state)).toEqual({
      type: "delete_conversations", convIds: ["conv-2", "conv-3", "conv-4"],
    });
  });

  test("losing a search result between delete keys cannot turn a batch delete into recursive folder deletion", () => {
    const state = setupSidebarState();
    state.sidebar.folders = [folder("project", "Beta project", 5)];
    searchSidebar(state, "beta");
    for (const char of ["v", "j", "j", "d"]) handleFocusedKey({ type: "char", char }, state);
    expect(state.sidebar.pendingDeleteItem).toMatchObject({ type: "folder", id: "project" });
    updateConversation(state.sidebar, conversation("conv-4", "Changed", 4));
    expect(handleFocusedKey({ type: "char", char: "d" }, state)).toEqual({ type: "handled" });
  });

  test.each(["F", "f"])("moving search results with %s keeps selected children inside their folder", action => {
    const state = setupSidebarState();
    state.sidebar.folderView = "navigate";
    state.sidebar.conversations[1] = conversation("conv-2", "Beta release", 2, "nested");
    state.sidebar.folders = [
      folder("project", "Beta project", 5),
      folder("nested", "Beta nested", 6, "project"),
      folder("work", "Work", 7),
    ];
    searchSidebar(state, "beta");
    for (const char of ["v", "j", "j", "j", action]) handleFocusedKey({ type: "char", char }, state);
    handleFocusedKey({ type: "paste", text: action === "F" ? "Work" : "New folder" }, state);
    expect(handleFocusedKey({ type: "enter" }, state)).toMatchObject({
      type: action === "F" ? "move_sidebar_items" : "create_folder",
      items: [{ type: "conversation", id: "conv-4" }, { type: "folder", id: "project" }],
    });
    expect(state.sidebar.conversations.find(c => c.id === "conv-2")?.folderId).toBe("nested");
    expect(state.sidebar.folders.find(f => f.id === "nested")?.parentId).toBe("project");
  });

  test.each([true, false])("move from a search result into a named folder when the source remains visible = %s", visible => {
    const state = setupSidebarState();
    state.sidebar.listLoaded = true;
    state.sidebar.folders = [folder("work", "Work", 5)];
    searchSidebar(state, "beta");
    handleFocusedKey({ type: "char", char: "F" }, state);
    expect(state.sidebar.prompt?.items).toEqual([{ type: "conversation", id: "conv-2" }]);
    handleFocusedKey({ type: "paste", text: "Work" }, state);
    updateConversation(state.sidebar, conversation("conv-2", visible ? "beta changes" : "hidden", 2));
    const result = handleFocusedKey({ type: "enter" }, state);
    if (visible) {
      expect(result).toMatchObject({ type: "move_sidebar_items", parentId: "work", items: [{ type: "conversation", id: "conv-2" }] });
    } else {
      expect(result).toEqual({ type: "handled" });
      expect(state.sidebar.conversations.find(c => c.id === "conv-2")?.folderId).toBeNull();
    }
  });

  test("a search inside a folder never falls back to the hidden parent row on a rename", () => {
    const state = setupSidebarState();
    state.sidebar.listLoaded = true;
    state.sidebar.folderView = "navigate";
    state.sidebar.folders = [folder("work", "Work", 5)];
    state.sidebar.currentFolderId = "work";
    state.sidebar.selectedItem = { type: "up" };
    state.sidebar.selectedId = null;
    searchSidebar(state, "beta");
    updateConversation(state.sidebar, conversation("conv-2", "Other", 2));
    expect(handleFocusedKey({ type: "enter" }, state)).toEqual({ type: "load_conversation", convId: "conv-4" });
  });

  test("a folder match from a different directory can be opened in navigate mode", () => {
    const state = setupSidebarState();
    state.sidebar.folderView = "navigate";
    state.sidebar.folders = [folder("work", "Work", 1), folder("nested", "Nested", 2, "work")];
    state.sidebar.conversations.push(conversation("child", "Project notes", 1, "nested"));
    searchSidebar(state, "nested");
    expect(state.sidebar.selectedItem).toEqual({ type: "folder", id: "nested" });
    handleFocusedKey({ type: "enter" }, state);
    expect(state.sidebar.currentFolderId).toBe("nested");
    expect(state.sidebar.search?.highlightsVisible).toBe(false);
    expect(renderSidebar(state.sidebar, 8, true, null).map(stripAnsi).join("\n")).toContain("Project notes");
  });

  test("confirmed sidebar searches persist query and n/N navigate matches", () => {
    const state = setupSidebarState();

    handleFocusedKey({ type: "char", char: "/" }, state);
    for (const ch of "beta") handleFocusedKey({ type: "char", char: ch }, state);
    handleFocusedKey({ type: "enter" }, state);

    expect(state.sidebar.search?.query).toBe("beta");
    expect(state.sidebar.search?.highlightsVisible).toBe(true);
    expect(state.sidebar.selectedId).toBe("conv-2");

    expect(handleFocusedKey({ type: "char", char: "n" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.selectedId).toBe("conv-4");

    expect(handleFocusedKey({ type: "char", char: "N" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.selectedId).toBe("conv-2");
  });

  test("? searches backward through titles", () => {
    const state = setupSidebarState();
    state.sidebar.selectedIndex = 3;
    state.sidebar.selectedId = "conv-4";

    handleFocusedKey({ type: "char", char: "?" }, state);
    for (const ch of "beta") handleFocusedKey({ type: "char", char: ch }, state);
    handleFocusedKey({ type: "enter" }, state);

    expect(state.sidebar.search?.query).toBe("beta");
    expect(state.sidebar.search?.direction).toBe("backward");
    expect(state.sidebar.selectedId).toBe("conv-2");
  });

  test("? searches backward from the current row even when that row is not a match", () => {
    const state = setupSidebarState();
    state.sidebar.selectedItem = { type: "conversation", id: "conv-3" };
    state.sidebar.selectedIndex = 2;
    state.sidebar.selectedId = "conv-3";

    handleFocusedKey({ type: "char", char: "?" }, state);
    for (const ch of "beta") handleFocusedKey({ type: "char", char: ch }, state);

    expect(state.sidebar.selectedId).toBe("conv-2");
  });

  test("search wraps in display order across pins and equal folder and conversation ranks", () => {
    const { sidebar } = setupSidebarState();
    sidebar.folders = [folder("folder", "Match folder", 4)];
    sidebar.conversations = [
      conversation("one", "Match one", 4),
      { ...conversation("pin", "Match pinned", 9), pinned: true },
      conversation("origin", "Unrelated", 4),
      conversation("two", "Match two", 4),
    ];
    focusConversationById(sidebar, "origin");
    openSidebarSearchBar(sidebar, "forward");
    handleSidebarSearchBarKey(sidebar, { type: "paste", text: "MATCH" });
    handleSidebarSearchBarKey(sidebar, { type: "enter" });
    expect(sidebar.selectedId).toBe("two");
    for (const id of ["pin", "folder", "one", "two"]) {
      expect(jumpToSidebarSearchMatch(sidebar, "forward")).toBe(true);
      expect(sidebar.selectedItem).toEqual({ type: id === "folder" ? "folder" : "conversation", id });
    }
    for (const id of ["one", "folder", "pin", "two"]) {
      expect(jumpToSidebarSearchMatch(sidebar, "backward")).toBe(true);
      expect(sidebar.selectedItem).toEqual({ type: id === "folder" ? "folder" : "conversation", id });
    }
  });

  test("filter and cursor follow in-place renames and replaced summaries with the same id", () => {
    const { sidebar } = setupSidebarState();
    const matches = (query: string) => getVisibleConversationIndicesForQuery(sidebar, query);
    expect(matches("beta")).toEqual([1, 3]);
    sidebar.conversations[1].title = "🔥 revised\nBeta";
    sidebar.conversations[3] = conversation("conv-4", "New title", 4);
    expect(matches("beta")).toEqual([]);
    expect(matches("🔥")).toEqual([]);
    expect(matches("REVISED")).toEqual([1]);
    openSidebarSearchBar(sidebar, "backward");
    handleSidebarSearchBarKey(sidebar, { type: "paste", text: "revised" });
    handleSidebarSearchBarKey(sidebar, { type: "enter" });
    expect(sidebar.selectedId).toBe("conv-2");
    expect(jumpToSidebarSearchMatch(sidebar, "forward")).toBe(true);
    expect(sidebar.selectedId).toBe("conv-2");
    sidebar.conversations[1].title = "Unrelated";
    sidebar.conversations[3].title = "Revised";
    expect(jumpToSidebarSearchMatch(sidebar, "backward")).toBe(true);
    expect(sidebar.selectedId).toBe("conv-4");
  });

  test(":noh hides sidebar search highlights without clearing the last query", () => {
    const state = setupSidebarState();

    handleFocusedKey({ type: "char", char: "/" }, state);
    for (const ch of "beta") handleFocusedKey({ type: "char", char: ch }, state);
    handleFocusedKey({ type: "enter" }, state);

    expect(state.sidebar.search?.query).toBe("beta");
    expect(state.sidebar.search?.highlightsVisible).toBe(true);
    expect(state.sidebar.selectedId).toBe("conv-2");

    let rendered = renderSidebar(state.sidebar, 8, true, null).map(stripAnsi).join("\n");
    expect(rendered).not.toContain("Alpha plans");
    expect(rendered).not.toContain("Gamma notes");

    expect(handleFocusedKey({ type: "char", char: ":" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.search?.barOpen).toBe(true);
    expect(state.sidebar.search?.barMode).toBe("command");

    for (const ch of "noh") handleFocusedKey({ type: "char", char: ch }, state);
    handleFocusedKey({ type: "enter" }, state);

    expect(state.sidebar.search?.barOpen).toBe(false);
    expect(state.sidebar.search?.query).toBe("beta");
    expect(state.sidebar.search?.highlightsVisible).toBe(false);

    rendered = renderSidebar(state.sidebar, 8, true, null).map(stripAnsi).join("\n");
    expect(rendered).toContain("Alpha plans");
    expect(rendered).toContain("Gamma notes");

    expect(handleFocusedKey({ type: "char", char: "n" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.search?.highlightsVisible).toBe(true);
    expect(state.sidebar.selectedId).toBe("conv-4");
  });

  test("sidebar search finds conversations inside nested folders from the root", () => {
    const state = createInitialState();
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    state.sidebar.folders = [
      { id: "folder-work", name: "Work", parentId: null, createdAt: 1, updatedAt: 1, pinned: false, sortOrder: 1 },
      { id: "folder-clients", name: "Clients", parentId: "folder-work", createdAt: 2, updatedAt: 2, pinned: false, sortOrder: 2 },
    ];
    state.sidebar.conversations = [
      conversation("conv-root", "Root notes", 1),
      conversation("conv-nested", "Needle project", 2, "folder-clients"),
    ];
    state.sidebar.selectedItem = { type: "conversation", id: "conv-root" };
    state.sidebar.selectedId = "conv-root";
    state.sidebar.selectedIndex = 0;

    expect(handleFocusedKey({ type: "char", char: "/" }, state)).toEqual({ type: "handled" });
    for (const ch of "needle") expect(handleFocusedKey({ type: "char", char: ch }, state)).toEqual({ type: "handled" });

    expect(state.sidebar.selectedId).toBe("conv-nested");
    const rendered = renderSidebar(state.sidebar, 8, true, null).map(stripAnsi).join("\n");
    expect(rendered).toContain("Needle");
    expect(rendered).not.toContain("Work/Clients");
    expect(rendered).not.toContain("Root notes");

    expect(handleFocusedKey({ type: "enter" }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "enter" }, state)).toEqual({ type: "load_conversation", convId: "conv-nested" });
  });

  test("sidebar search directly matches folders and opens matched folders unfiltered", () => {
    const state = createInitialState();
    state.sidebar.folderView = "navigate";
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    state.sidebar.folders = [folder("folder-work", "Work", 1)];
    state.sidebar.conversations = [
      conversation("conv-root", "Root notes", 1),
      conversation("conv-child", "Zebra child", 2, "folder-work"),
    ];
    state.sidebar.selectedItem = { type: "conversation", id: "conv-root" };
    state.sidebar.selectedId = "conv-root";
    state.sidebar.selectedIndex = 0;

    expect(handleFocusedKey({ type: "char", char: "/" }, state)).toEqual({ type: "handled" });
    for (const ch of "work") expect(handleFocusedKey({ type: "char", char: ch }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.selectedItem as unknown).toEqual({ type: "folder", id: "folder-work" });

    expect(handleFocusedKey({ type: "enter" }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "enter" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.currentFolderId).toBe("folder-work");
    expect(state.sidebar.search?.highlightsVisible).toBe(false);

    const rendered = renderSidebar(state.sidebar, 8, true, null).map(stripAnsi).join("\n");
    expect(rendered).toContain("Zebra child");
  });

  test(":noh reveals the focused search result instead of the active conversation", () => {
    const state = createInitialState();
    state.convId = "conv-active";
    state.sidebar.open = true;
    state.panelFocus = "sidebar";
    state.vim.mode = "normal";
    state.sidebar.folders = [
      folder("folder-work", "Work", 1),
      folder("folder-clients", "Clients", 2, "folder-work"),
    ];
    state.sidebar.conversations = [
      conversation("conv-active", "Active root chat", 1),
      conversation("conv-nested", "Needle project", 2, "folder-clients"),
    ];
    state.sidebar.selectedItem = { type: "conversation", id: "conv-active" };
    state.sidebar.selectedId = "conv-active";
    state.sidebar.selectedIndex = 0;

    expect(handleFocusedKey({ type: "char", char: "/" }, state)).toEqual({ type: "handled" });
    for (const ch of "needle") expect(handleFocusedKey({ type: "char", char: ch }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "enter" }, state)).toEqual({ type: "handled" });
    expect(state.sidebar.selectedItem).toEqual({ type: "conversation", id: "conv-nested" });
    expect(state.convId).toBe("conv-active");

    expect(handleFocusedKey({ type: "char", char: ":" }, state)).toEqual({ type: "handled" });
    for (const ch of "noh") expect(handleFocusedKey({ type: "char", char: ch }, state)).toEqual({ type: "handled" });
    expect(handleFocusedKey({ type: "enter" }, state)).toEqual({ type: "handled" });

    expect(state.convId).toBe("conv-active");
    expect(state.sidebar.currentFolderId).toBe("folder-clients");
    expect(state.sidebar.selectedItem).toEqual({ type: "conversation", id: "conv-nested" });
    expect(state.sidebar.search?.highlightsVisible).toBe(false);
  });

  test("renderSidebar keeps the search bar at the bottom and filters out non-matches", () => {
    const state = setupSidebarState();

    handleFocusedKey({ type: "char", char: "/" }, state);
    handleFocusedKey({ type: "char", char: "b" }, state);
    handleFocusedKey({ type: "char", char: "e" }, state);

    const rows = renderSidebar(state.sidebar, 8, true, null);
    const rendered = rows.map(stripAnsi).join("\n");

    expect(stripAnsi(rows[0])).toContain("Conversations");
    expect(stripAnsi(rows.at(-1)!)).toContain("/ be");
    expect(rendered).toContain("beta release");
    expect(rendered).toContain("Beta retro");
    expect(rendered).not.toContain("Alpha plans");
    expect(rendered).not.toContain("Gamma notes");
  });

  test("renderSidebar keeps wide conversation titles inside the border", () => {
    const state = setupSidebarState();
    state.sidebar.conversations = [
      conversation("conv-1", "【the🦋chat】", 1),
      conversation("conv-2", "memes＆media", 2),
      conversation("conv-3", "catpostinge𓃠", 3),
    ];
    state.sidebar.selectedIndex = 0;
    state.sidebar.selectedId = "conv-1";

    const rows = renderSidebar(state.sidebar, 6, true, "conv-1").map(stripAnsi);
    for (const row of rows) {
      expect(termWidth(row)).toBe(SIDEBAR_WIDTH);
      expect(row.endsWith("│") || row.endsWith("┤")).toBe(true);
    }
  });
});
