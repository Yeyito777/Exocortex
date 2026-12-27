import { describe, expect, test } from "bun:test";
import { buildDisplayRows, createSidebarState, renderSidebar } from "./sidebar";
import type { ConversationSummary, FolderSummary } from "./messages";
import { updateConversation } from "./sidebar/updates";
import { focusConversationById } from "./sidebar/selection";
import { insertConversation, type SidebarState } from "./sidebar/state";
import { editConversation, editFolder } from "./sidebar/version";

function conversation(id: string, sortOrder: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id, provider: "openai", model: "gpt-5.4", effort: "high", fastMode: false,
    createdAt: sortOrder, updatedAt: sortOrder, messageCount: 0, title: id,
    marked: false, pinned: false, streaming: false, unread: false, sortOrder, ...overrides,
  };
}

function folder(id: string, sortOrder: number, overrides: Partial<FolderSummary> = {}): FolderSummary {
  return { id, name: id, parentId: null, pinned: false, sortOrder, ...overrides } as FolderSummary;
}

function sidebarWith(view: "tree" | "navigate"): SidebarState {
  const sidebar = createSidebarState(view);
  sidebar.folders = [folder("box", 0)];
  sidebar.conversations = [
    conversation("a", 1),
    conversation("b", 2),
    conversation("c", 3, { folderId: "box" }),
  ];
  return sidebar;
}

const ids = (sidebar: SidebarState) => buildDisplayRows(sidebar).map(row =>
  row.type === "entry" ? `${"  ".repeat(row.depth ?? 0)}${row.item?.type === "up" ? ".." : row.item?.id}` : row.type);

describe("sidebar display rows cache", () => {
  test("unchanged inputs return the same rows without rebuilding them", () => {
    const sidebar = sidebarWith("tree");
    const first = buildDisplayRows(sidebar);
    // A title or activity change does not move any row.
    sidebar.conversations[0]!.title = "renamed";
    sidebar.conversations[1]!.streaming = true;
    expect(buildDisplayRows(sidebar)).toBe(first);
  });

  test("moving the tree cursor across expanded levels keeps the layout", () => {
    const sidebar = sidebarWith("tree");
    sidebar.expandedFolderIds.add("box");
    focusConversationById(sidebar, "a");
    const rows = buildDisplayRows(sidebar);
    focusConversationById(sidebar, "c");
    expect(sidebar.currentFolderId).toBe("box");
    expect(buildDisplayRows(sidebar)).toBe(rows);
  });

  test("activity jumps share the complete tree without disturbing the visible layout", () => {
    const sidebar = sidebarWith("tree");
    const visible = buildDisplayRows(sidebar);
    const full = buildDisplayRows(sidebar, "all-folders");
    expect(full.map(row => row.convIdx)).toEqual([undefined, 2, 0, 1]);
    expect(buildDisplayRows(sidebar)).toBe(visible);
    sidebar.expandedFolderIds.add("box");
    editConversation(sidebar, sidebar.conversations[2]!, { streaming: true });
    expect(buildDisplayRows(sidebar, "all-folders")).toBe(full);
    editFolder(sidebar, sidebar.folders[0]!, { sortOrder: 10 });
    expect(buildDisplayRows(sidebar, "all-folders").map(row => row.convIdx)).toEqual([0, 1, undefined, 2]);
    sidebar.search = { barOpen: false, barMode: "search", barInput: "", query: "c", highlightsVisible: true } as SidebarState["search"];
    expect(buildDisplayRows(sidebar, "all-folders").map(row => row.convIdx)).toEqual([2]);
  });

  test("a summary update keeps its layout until placement changes", () => {
    const sidebar = sidebarWith("tree");
    const rows = buildDisplayRows(sidebar);
    updateConversation(sidebar, conversation("a", 1, { title: "new", streaming: true }));
    expect(sidebar.conversations[0]?.streaming).toBe(true);
    expect(buildDisplayRows(sidebar)).toBe(rows);
    updateConversation(sidebar, conversation("a", 1, { folderId: "box" }));
    expect(ids(sidebar)).toEqual(["box", "b"]);
    updateConversation(sidebar, conversation("a", 1, { pinned: true }));
    expect(ids(sidebar)).toEqual(["label", "a", "delimiter", "box", "b"]);
  });

  test("a cached layout still refreshes activity in a collapsed folder", () => {
    const sidebar = sidebarWith("tree");
    const rows = buildDisplayRows(sidebar);
    expect(renderSidebar(sidebar, 10, true, null).join("")).not.toContain("◉");
    updateConversation(sidebar, conversation("c", 3, { folderId: "box", streaming: true }));
    expect(buildDisplayRows(sidebar)).toBe(rows);
    expect(renderSidebar(sidebar, 10, true, null).join("")).toContain("◉");
  });

  test("summaries edited in place relayout the rows", () => {
    const sidebar = sidebarWith("tree");
    expect(ids(sidebar)).toEqual(["box", "a", "b"]);
    editConversation(sidebar, sidebar.conversations[1]!, { pinned: true });
    expect(ids(sidebar)).toEqual(["label", "b", "delimiter", "box", "a"]);
    editConversation(sidebar, sidebar.conversations[1]!, { pinned: false });
    editConversation(sidebar, sidebar.conversations[0]!, { sortOrder: 9 });
    expect(ids(sidebar)).toEqual(["box", "b", "a"]);
    editConversation(sidebar, sidebar.conversations[1]!, { folderId: "box" });
    expect(ids(sidebar)).toEqual(["box", "a"]);
    editFolder(sidebar, sidebar.folders[0]!, { pinned: true });
    expect(ids(sidebar)).toEqual(["label", "box", "delimiter", "a"]);
  });

  test("an in-place edit that skips the version bump fails under the check", () => {
    const sidebar = sidebarWith("tree");
    expect(ids(sidebar)).toEqual(["box", "a", "b"]);
    sidebar.conversations[1]!.pinned = true;
    expect(() => buildDisplayRows(sidebar)).toThrow(/without touchSidebar/);
  });

  test("expanding and collapsing a tree folder in place relayouts the rows", () => {
    const sidebar = sidebarWith("tree");
    expect(ids(sidebar)).toEqual(["box", "a", "b"]);
    sidebar.expandedFolderIds.add("box");
    expect(ids(sidebar)).toEqual(["box", "  c", "a", "b"]);
    sidebar.expandedFolderIds.delete("box");
    expect(ids(sidebar)).toEqual(["box", "a", "b"]);
  });

  test("the navigate view follows the current folder and the folder view", () => {
    const sidebar = sidebarWith("navigate");
    expect(ids(sidebar)).toEqual(["box", "a", "b"]);
    sidebar.currentFolderId = "box";
    expect(ids(sidebar)).toEqual(["..", "c"]);
    sidebar.currentFolderId = null;
    sidebar.folderView = "tree";
    sidebar.expandedFolderIds.add("box");
    expect(ids(sidebar)).toEqual(["box", "  c", "a", "b"]);
  });

  test("added, removed and replaced lists relayout the rows", () => {
    const sidebar = sidebarWith("tree");
    buildDisplayRows(sidebar);
    insertConversation(sidebar, sidebar.conversations.length, conversation("d", -1));
    expect(ids(sidebar)).toEqual(["d", "box", "a", "b"]);
    sidebar.conversations = sidebar.conversations.filter(conv => conv.id !== "a");
    expect(ids(sidebar)).toEqual(["d", "box", "b"]);
    sidebar.folders = [];
    expect(ids(sidebar)).toEqual(["d", "b"]);
  });

  test("search reuses the filtered order through activity but refreshes after title, folder and query changes", () => {
    const sidebar = sidebarWith("tree");
    sidebar.search = { barOpen: false, barMode: "search", barInput: "", query: "b", highlightsVisible: true } as SidebarState["search"];
    const filtered = buildDisplayRows(sidebar);
    expect(ids(sidebar)).toEqual(["box", "b"]);
    updateConversation(sidebar, conversation("b", 2, { streaming: true }));
    expect(buildDisplayRows(sidebar)).toBe(filtered);
    updateConversation(sidebar, conversation("b", 2, { title: "renamed" }));
    expect(ids(sidebar)).toEqual(["box"]);
    editConversation(sidebar, sidebar.conversations[2]!, { title: "Beta" });
    expect(ids(sidebar)).toEqual(["box", "c"]);
    editFolder(sidebar, sidebar.folders[0]!, { name: "renamed" });
    expect(ids(sidebar)).toEqual(["c"]);
    sidebar.search!.query = "renamed";
    expect(ids(sidebar)).toEqual(["box", "b"]);
  });

  test("search keeps the same matches while scrolling across top-level and nested chats", () => {
    const sidebar = sidebarWith("tree");
    for (const chat of sidebar.conversations) editConversation(sidebar, chat, { title: "match" });
    sidebar.search = { barOpen: false, barMode: "search", barInput: "", query: "match", highlightsVisible: true } as SidebarState["search"];
    const rows = buildDisplayRows(sidebar);
    focusConversationById(sidebar, "c");
    expect(sidebar.currentFolderId).toBe("box");
    expect(buildDisplayRows(sidebar)).toBe(rows);
    focusConversationById(sidebar, "a");
    expect(buildDisplayRows(sidebar)).toBe(rows);
  });

  test("search shows the Pinned label only at the top level, including after a tree focus change", () => {
    const sidebar = sidebarWith("tree");
    sidebar.folders.push(folder("next", 5));
    editConversation(sidebar, sidebar.conversations[0]!, { pinned: true });
    sidebar.search = { barOpen: false, barMode: "search", barInput: "", query: "a", highlightsVisible: true } as SidebarState["search"];
    expect(ids(sidebar)).toEqual(["label", "a"]);
    const top = buildDisplayRows(sidebar);
    sidebar.currentFolderId = "box";
    expect(ids(sidebar)).toEqual(["a"]);
    const inside = buildDisplayRows(sidebar);
    sidebar.currentFolderId = "next";
    expect(buildDisplayRows(sidebar)).toBe(inside);
    sidebar.currentFolderId = null;
    expect(buildDisplayRows(sidebar)).toBe(top);
    expect(inside[0]).toBe(top[1]);
  });

  test("a search lists its matches and the cached layout returns after it", () => {
    const sidebar = sidebarWith("tree");
    const unfiltered = buildDisplayRows(sidebar);
    sidebar.search = { barOpen: false, barMode: "search", barInput: "", query: "c", highlightsVisible: true } as SidebarState["search"];
    expect(ids(sidebar)).toEqual(["c"]);
    sidebar.search = null;
    expect(buildDisplayRows(sidebar)).toBe(unfiltered);
  });

  test("each sidebar keeps its own layout", () => {
    const tree = sidebarWith("tree");
    const navigate = sidebarWith("navigate");
    navigate.currentFolderId = "box";
    expect(ids(tree)).toEqual(["box", "a", "b"]);
    expect(ids(navigate)).toEqual(["..", "c"]);
    expect(ids(tree)).toEqual(["box", "a", "b"]);
  });
});
