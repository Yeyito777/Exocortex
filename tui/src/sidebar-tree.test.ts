import { describe, expect, test } from "bun:test";
import { readExocortexConfig, updateExocortexConfig } from "@exocortex/shared/config";
import {
  buildDisplayRows,
  createSidebarState,
  focusConversationById,
  handleSidebarAction,
  handleSidebarKey,
  handleSidebarPromptKey,
  renderSidebar,
  updateConversationList,
} from "./sidebar";
import type { KeyEvent } from "./input";
import type { ConversationSummary, FolderSummary } from "./messages";
import { stripAnsi } from "./historycursor";
import { theme } from "./theme";
import { termWidth } from "./textwidth";
import { loadSidebarFolderViewPreference, setSidebarFolderView } from "./sidebar/folderview";
import type { SidebarState } from "./sidebar/state";
import { newConversationFolderId } from "./sidebar/tree";
import { handleSidebarSearchBarKey, openSidebarCommandBar, openSidebarSearchBar } from "./sidebarsearch";
import { createInitialState } from "./state";

function conversation(id: string, sortOrder: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id,
    provider: "openai",
    model: "gpt-5.4",
    effort: "high",
    fastMode: false,
    createdAt: sortOrder,
    updatedAt: sortOrder,
    messageCount: 0,
    title: id,
    marked: false,
    pinned: false,
    streaming: false,
    unread: false,
    sortOrder,
    ...overrides,
  };
}

function folder(id: string, sortOrder: number, overrides: Partial<FolderSummary> = {}): FolderSummary {
  return {
    id,
    name: id,
    parentId: null,
    createdAt: sortOrder,
    updatedAt: sortOrder,
    pinned: false,
    sortOrder,
    ...overrides,
  };
}

/**
 * work/
 *   nested/
 *     deep
 *   inside-a
 *   inside-b
 * root-a
 * root-b
 */
function treeSidebar(): SidebarState {
  const sidebar = createSidebarState("tree");
  updateConversationList(sidebar, [
    conversation("root-a", 2),
    conversation("root-b", 3),
    conversation("inside-a", 2, { folderId: "work" }),
    conversation("inside-b", 3, { folderId: "work" }),
    conversation("deep", 1, { folderId: "nested" }),
  ], [
    folder("work", 1),
    folder("nested", 1, { parentId: "work" }),
  ]);
  return sidebar;
}

function rowKeys(sidebar: SidebarState): string[] {
  return buildDisplayRows(sidebar).map(row => {
    const indent = "  ".repeat(row.depth ?? 0);
    if (row.type !== "entry") return `${indent}${row.type}`;
    const item = row.item!;
    return `${indent}${item.type === "up" ? ".." : item.id}`;
  });
}

function key(char: string): KeyEvent {
  return { type: "char", char } as KeyEvent;
}

function focus(sidebar: SidebarState, item: SidebarState["selectedItem"]): void {
  handleSidebarAction("noop", sidebar);
  sidebar.selectedItem = item;
  sidebar.selectedId = item?.type === "conversation" ? item.id : null;
}

describe("sidebar tree folder view", () => {
  test("lists collapsed folders in place and expands their contents below them", () => {
    const sidebar = treeSidebar();
    expect(rowKeys(sidebar)).toEqual(["work", "root-a", "root-b"]);

    sidebar.expandedFolderIds.add("work");
    expect(rowKeys(sidebar)).toEqual([
      "work",
      "  nested",
      "  inside-a",
      "  inside-b",
      "root-a",
      "root-b",
    ]);

    sidebar.expandedFolderIds.add("nested");
    expect(rowKeys(sidebar)).toContain("    deep");
  });

  test("an expanded child of a collapsed folder stays hidden", () => {
    const sidebar = treeSidebar();
    sidebar.expandedFolderIds.add("nested");
    expect(rowKeys(sidebar)).toEqual(["work", "root-a", "root-b"]);
  });

  test("l expands a folder in place, then steps into it", () => {
    const sidebar = treeSidebar();
    focus(sidebar, { type: "folder", id: "work" });

    handleSidebarKey(key("l"), sidebar);
    expect(sidebar.expandedFolderIds.has("work")).toBe(true);
    expect(sidebar.selectedItem).toEqual({ type: "folder", id: "work" });
    expect(sidebar.currentFolderId).toBeNull();

    handleSidebarKey(key("l"), sidebar);
    expect(sidebar.selectedItem).toEqual({ type: "folder", id: "nested" });
    expect(sidebar.currentFolderId).toBe("work");
  });

  test("Enter and clicks toggle a folder without leaving the list", () => {
    const sidebar = treeSidebar();
    focus(sidebar, { type: "folder", id: "work" });

    handleSidebarAction("nav_select", sidebar);
    expect(sidebar.expandedFolderIds.has("work")).toBe(true);
    handleSidebarAction("nav_select", sidebar);
    expect(sidebar.expandedFolderIds.has("work")).toBe(false);
    expect(sidebar.selectedItem).toEqual({ type: "folder", id: "work" });
  });

  test("h collapses the folder listing the cursor and lands on it", () => {
    const sidebar = treeSidebar();
    sidebar.expandedFolderIds.add("work");
    focus(sidebar, { type: "conversation", id: "inside-b" });

    handleSidebarKey(key("h"), sidebar);
    expect(sidebar.expandedFolderIds.has("work")).toBe(false);
    expect(sidebar.selectedItem).toEqual({ type: "folder", id: "work" });
    expect(sidebar.currentFolderId).toBeNull();
  });

  test("h on an expanded folder collapses that folder", () => {
    const sidebar = treeSidebar();
    sidebar.expandedFolderIds.add("work");
    sidebar.expandedFolderIds.add("nested");
    focus(sidebar, { type: "folder", id: "nested" });

    handleSidebarKey({ type: "backspace" } as KeyEvent, sidebar);
    expect(sidebar.expandedFolderIds.has("nested")).toBe(false);
    expect(sidebar.expandedFolderIds.has("work")).toBe(true);
    expect(sidebar.selectedItem).toEqual({ type: "folder", id: "nested" });
  });

  test("j/k walk through expanded contents and the folder context follows the cursor", () => {
    const sidebar = treeSidebar();
    sidebar.expandedFolderIds.add("work");
    focus(sidebar, { type: "folder", id: "work" });

    handleSidebarAction("nav_down", sidebar);
    expect(sidebar.selectedItem).toEqual({ type: "folder", id: "nested" });
    expect(sidebar.currentFolderId).toBe("work");

    handleSidebarAction("nav_down", sidebar);
    handleSidebarAction("nav_down", sidebar);
    handleSidebarAction("nav_down", sidebar);
    expect(sidebar.selectedItem).toEqual({ type: "conversation", id: "root-a" });
    expect(sidebar.currentFolderId).toBeNull();
  });

  test("new conversations go in the expanded folder the cursor is on or inside", () => {
    const sidebar = treeSidebar();
    sidebar.expandedFolderIds.add("work");

    focus(sidebar, { type: "folder", id: "work" });
    expect(newConversationFolderId(sidebar)).toBe("work");

    focus(sidebar, { type: "conversation", id: "inside-a" });
    expect(newConversationFolderId(sidebar)).toBe("work");

    // A collapsed folder isn't picked; the open folder listing it is.
    focus(sidebar, { type: "folder", id: "nested" });
    expect(newConversationFolderId(sidebar)).toBe("work");

    sidebar.expandedFolderIds.add("nested");
    expect(newConversationFolderId(sidebar)).toBe("nested");

    focus(sidebar, { type: "conversation", id: "root-b" });
    expect(newConversationFolderId(sidebar)).toBeNull();
  });

  test("a collapsed top-level folder under the cursor files at the top level", () => {
    const sidebar = treeSidebar();
    focus(sidebar, { type: "folder", id: "work" });
    expect(newConversationFolderId(sidebar)).toBeNull();

    sidebar.selectedItem = null;
    expect(newConversationFolderId(sidebar)).toBeNull();
  });

  test("the navigate view files new conversations in the open folder", () => {
    const sidebar = treeSidebar();
    setSidebarFolderView(sidebar, "navigate");
    sidebar.currentFolderId = "work";
    focus(sidebar, { type: "folder", id: "nested" });
    expect(newConversationFolderId(sidebar)).toBe("work");
  });

  test("focusing a nested conversation expands every folder above it", () => {
    const sidebar = treeSidebar();
    expect(focusConversationById(sidebar, "deep")).toBe(true);
    expect(sidebar.expandedFolderIds).toEqual(new Set(["work", "nested"]));
    expect(sidebar.currentFolderId).toBe("nested");
    expect(rowKeys(sidebar)).toContain("    deep");
  });

  test("deleting a nested conversation keeps the cursor inside its folder", () => {
    const sidebar = treeSidebar();
    sidebar.expandedFolderIds.add("work");
    focus(sidebar, { type: "conversation", id: "inside-a" });

    handleSidebarAction("delete", sidebar);
    expect(handleSidebarAction("delete", sidebar)).toEqual({ type: "delete_conversation", convId: "inside-a" });
    expect(sidebar.selectedItem).toEqual({ type: "conversation", id: "inside-b" });

    // The last row of a level falls to the row above it, not out of the folder.
    handleSidebarAction("delete", sidebar);
    expect(handleSidebarAction("delete", sidebar)).toEqual({ type: "delete_conversation", convId: "inside-b" });
    expect(sidebar.selectedItem).toEqual({ type: "folder", id: "nested" });

    // The first row of a level falls to its next sibling, not into another folder.
    sidebar.expandedFolderIds.add("nested");
    sidebar.conversations.push(conversation("deep-2", 2, { folderId: "nested" }));
    focus(sidebar, { type: "conversation", id: "deep" });
    handleSidebarAction("delete", sidebar);
    handleSidebarAction("delete", sidebar);
    expect(sidebar.selectedItem).toEqual({ type: "conversation", id: "deep-2" });
  });

  test("moving a visual block that spans a folder and its contents moves only the folder", () => {
    const sidebar = treeSidebar();
    sidebar.expandedFolderIds.add("work");
    focus(sidebar, { type: "folder", id: "work" });
    handleSidebarKey(key("V"), sidebar);
    for (let i = 0; i < 3; i++) handleSidebarAction("nav_down", sidebar);
    expect(sidebar.selectedItem).toEqual({ type: "conversation", id: "inside-b" });

    handleSidebarKey(key("F"), sidebar);
    expect(sidebar.prompt?.items).toEqual([{ type: "folder", id: "work" }]);
  });

  test("a visual block reorders among its siblings past an expanded folder", () => {
    const sidebar = treeSidebar();
    sidebar.expandedFolderIds.add("work");
    focus(sidebar, { type: "conversation", id: "root-a" });
    handleSidebarKey(key("V"), sidebar);
    handleSidebarAction("nav_down", sidebar);
    expect(handleSidebarAction("move_up", sidebar)).toEqual({
      type: "move_sidebar_items",
      reqId: expect.any(String),
      items: [{ type: "conversation", id: "root-a" }, { type: "conversation", id: "root-b" }],
      parentId: null,
      before: { type: "folder", id: "work" },
      preservePinned: true,
    });

    // The first move was applied locally; start over from the original order.
    const second = treeSidebar();
    second.expandedFolderIds.add("work");
    focus(second, { type: "folder", id: "work" });
    handleSidebarKey(key("V"), second);
    for (let i = 0; i < 4; i++) handleSidebarAction("nav_down", second);
    expect(second.selectedItem).toEqual({ type: "conversation", id: "root-a" });
    expect(handleSidebarAction("move_down", second)).toEqual({
      type: "move_sidebar_items",
      reqId: expect.any(String),
      items: [{ type: "folder", id: "work" }, { type: "conversation", id: "root-a" }],
      parentId: null,
      before: undefined,
      preservePinned: true,
      placement: "bottom",
    });
  });

  test("moving items into a collapsed folder moves the cursor to a neighbor", () => {
    const sidebar = treeSidebar();
    focus(sidebar, { type: "conversation", id: "root-a" });
    handleSidebarKey(key("F"), sidebar);
    for (const char of "work") handleSidebarPromptKey(sidebar, key(char));

    const result = handleSidebarPromptKey(sidebar, { type: "enter" } as KeyEvent);
    expect(result).toMatchObject({ type: "move_sidebar_items", parentId: "work" });
    expect(sidebar.selectedItem).not.toEqual({ type: "conversation", id: "root-a" });
    expect(rowKeys(sidebar)).not.toContain("root-a");
  });

  test("search results stay flat and :noh reveals the chosen result in the tree", () => {
    const sidebar = treeSidebar();
    openSidebarSearchBar(sidebar, "forward");
    for (const char of "deep") handleSidebarSearchBarKey(sidebar, key(char));
    handleSidebarSearchBarKey(sidebar, { type: "enter" } as KeyEvent);
    expect(rowKeys(sidebar)).toEqual(["deep"]);
    expect(sidebar.selectedItem).toEqual({ type: "conversation", id: "deep" });
    expect(sidebar.expandedFolderIds.size).toBe(0);

    openSidebarCommandBar(sidebar);
    for (const char of "noh") handleSidebarSearchBarKey(sidebar, key(char));
    handleSidebarSearchBarKey(sidebar, { type: "enter" } as KeyEvent);
    expect(sidebar.expandedFolderIds).toEqual(new Set(["work", "nested"]));
    expect(sidebar.selectedItem).toEqual({ type: "conversation", id: "deep" });
  });

  test("switching from the navigate view opens the folder you were in", () => {
    const sidebar = treeSidebar();
    setSidebarFolderView(sidebar, "navigate");
    sidebar.currentFolderId = "work";
    focus(sidebar, { type: "up" });

    setSidebarFolderView(sidebar, "tree");
    expect(sidebar.expandedFolderIds.has("work")).toBe(true);
    expect(sidebar.selectedItem).toEqual({ type: "folder", id: "work" });
    expect(sidebar.currentFolderId).toBeNull();

    focus(sidebar, { type: "conversation", id: "inside-a" });
    sidebar.currentFolderId = "work";
    setSidebarFolderView(sidebar, "navigate");
    expect(rowKeys(sidebar)).toEqual(["..", "nested", "inside-a", "inside-b"]);
    expect(sidebar.selectedItem).toEqual({ type: "conversation", id: "inside-a" });
  });

  test("renders nested rows indented under an open folder icon", () => {
    const sidebar = treeSidebar();
    sidebar.expandedFolderIds.add("work");
    focus(sidebar, { type: "conversation", id: "inside-a" });

    const lines = renderSidebar(sidebar, 12, true, null).map(line => stripAnsi(line));
    expect(lines[0]).toContain("Conversations");
    expect(lines).toContainEqual(expect.stringContaining("  📂 work/"));
    expect(lines).toContainEqual(expect.stringContaining("  │ 📁 nested/ 1"));
    expect(lines).toContainEqual(expect.stringContaining("▸ │ inside-a"));
    expect(lines).toContainEqual(expect.stringContaining("  root-a"));
  });

  test("the accent follows the new conversation destination across cached nested rows", () => {
    const sidebar = treeSidebar();
    sidebar.expandedFolderIds.add("work");
    sidebar.expandedFolderIds.add("nested");
    const draw = () => renderSidebar(sidebar, 12, true, "deep");
    const active = theme.accent + "│ ";
    const content = (line: string) => stripAnsi(line).slice(0, -1);

    focus(sidebar, { type: "folder", id: "nested" });
    const nested = draw();
    expect(content(nested[3])).not.toContain("│");
    expect(nested[4]).toContain("    " + active);
    expect(content(nested[4])).toStartWith("    │ deep");
    expect(content(nested[5])).not.toContain("│");

    focusConversationById(sidebar, "inside-b");
    const work = draw();
    expect(work[4]).toContain(active);
    expect(work[5]).toContain(active);
    expect(content(work[4])).toStartWith("  │   deep");
    expect(termWidth(stripAnsi(work[4]))).toBe(termWidth(stripAnsi(work[0])));

    focusConversationById(sidebar, "root-a");
    for (const line of draw()) expect(content(line)).not.toContain("│");
  });

  test("guides continue across the pinned divider with the folder scrolled off screen", () => {
    const sidebar = createSidebarState("tree");
    updateConversationList(sidebar, [
      conversation("first", 1, { folderId: "work", pinned: true }),
      conversation("second", 2, { folderId: "work" }),
    ], [folder("work", 1)]);
    focusConversationById(sidebar, "second");
    const lines = renderSidebar(sidebar, 5, false, "second");
    expect(lines.slice(2).map(line => stripAnsi(line).slice(0, 5))).toEqual(["  │ f", "  │ ─", "▸ │ s"]);
    for (const line of lines.slice(2)) {
      expect(line).toContain(theme.accent + "│ ");
      expect(termWidth(stripAnsi(line))).toBe(termWidth(stripAnsi(lines[0])));
    }
  });

  test("deep trees keep the innermost guide inside the sidebar border", () => {
    const sidebar = createSidebarState("tree");
    const folders = Array.from({ length: 16 }, (_, i) => folder(String(i), i, { parentId: i ? String(i - 1) : null }));
    updateConversationList(sidebar, [conversation("x", 1, { folderId: "15" })], folders);
    focusConversationById(sidebar, "x");
    const lines = renderSidebar(sidebar, 20, true, "x");
    const row = lines.find(line => line.includes("x"))!;
    expect(row).toContain(theme.accent + "│ ");
    expect(stripAnsi(row)).toEndWith("│ x│");
    for (const line of lines) expect(termWidth(stripAnsi(line))).toBe(termWidth(stripAnsi(lines[0])));
  });

  describe("aggregate badges on folder rows", () => {
    function badgeSidebar(view: "tree" | "navigate", muted = false): SidebarState {
      const sidebar = createSidebarState(view);
      updateConversationList(sidebar, [
        conversation("busy", 2, {
          folderId: "work",
          unread: true,
          subagentCount: 2,
          backgroundTaskCount: 1,
          tasks: [{ id: "c1", kind: "chrono", title: "wake", startedAt: 1, dueAt: 2, chronoMode: "wake" }],
        }),
        conversation("root-a", 3),
      ], [folder("work", 1, { muted })]);
      return sidebar;
    }
    const folderRow = (sidebar: SidebarState, icon: string): string =>
      renderSidebar(sidebar, 12, true, null).map(line => stripAnsi(line)).find(line => line.includes(`${icon} work/`))!;

    test("a collapsed tree folder keeps its aggregate badges and count", () => {
      const row = folderRow(badgeSidebar("tree"), "📁");
      expect(row).toMatch(/📁 work\/ 1 +\$ ◷ 2◆ ◉ /);
    });

    test("an open tree folder shows only its icon and name, plus its own mute bell", () => {
      const sidebar = badgeSidebar("tree");
      sidebar.expandedFolderIds.add("work");
      const unmuted = folderRow(sidebar, "📂").replace(/[│\s]+$/, "");
      expect(unmuted).toMatch(/📂 work\/$/);
      expect(unmuted).not.toContain("🔕");

      const muted = badgeSidebar("tree", true);
      muted.expandedFolderIds.add("work");
      const row = folderRow(muted, "📂");
      expect(row).toContain("📂 work/ ");
      expect(row).toContain("🔕");
      expect(row).not.toMatch(/[◉◷◆$]|work\/ \d/);
      // The child still carries its own badges.
      const lines = renderSidebar(sidebar, 12, true, null).map(line => stripAnsi(line));
      expect(lines.find(line => line.includes("busy"))).toMatch(/busy +\$ ◷ 2◆ ◉ /);
    });

    test("the navigate view keeps every folder badge", () => {
      const sidebar = badgeSidebar("navigate");
      const row = folderRow(sidebar, "📁");
      expect(row).toMatch(/📁 work\/ 1 +\$ ◷ 2◆ ◉ /);
    });

    test("a long folder name truncates before the indicators after it, keeping the row's width", () => {
      const sidebar = createSidebarState("tree");
      updateConversationList(sidebar, [
        conversation("busy", 2, { folderId: "long", streaming: true, subagentCount: 2 }),
        conversation("waiting", 3, { folderId: "long", unread: true }),
        conversation("root-a", 4),
      ], [folder("long", 1, { name: "a folder name far too long for the sidebar" })]);
      const lines = renderSidebar(sidebar, 12, true, null).map(line => stripAnsi(line));
      const row = lines.find(line => line.includes("📁 a folder"))!;
      expect(row).toMatch(/📁 a folder.*… 2◆ ◉ ◉ │$/);
      expect(termWidth(row)).toBe(termWidth(lines[0]));
    });
  });
});

describe("sidebar folder view default", () => {
  function withSidebarFolders(value: "navigate" | "tree" | undefined, run: () => void): void {
    const saved = readExocortexConfig().tui?.sidebarFolders;
    const set = (view: "navigate" | "tree" | undefined) => updateExocortexConfig((config) => {
      const tui = { ...(config.tui ?? {}) };
      if (view) tui.sidebarFolders = view;
      else delete tui.sidebarFolders;
      config.tui = tui;
    });
    set(value);
    try {
      run();
    } finally {
      set(saved);
    }
  }

  test("a TUI without a saved preference opens folders as a tree", () => {
    withSidebarFolders(undefined, () => {
      expect(loadSidebarFolderViewPreference()).toBe("tree");
      expect(createInitialState().sidebar.folderView).toBe("tree");
    });
    expect(createSidebarState().folderView).toBe("tree");
  });

  test("only an explicit navigate preference keeps the old view", () => {
    withSidebarFolders("navigate", () => {
      expect(createInitialState().sidebar.folderView).toBe("navigate");
    });
    withSidebarFolders("tree", () => {
      expect(createInitialState().sidebar.folderView).toBe("tree");
    });
  });

  test("the default view expands a folder in place instead of entering it", () => {
    withSidebarFolders(undefined, () => {
      const sidebar = createInitialState().sidebar;
      updateConversationList(sidebar, [
        conversation("root-a", 2),
        conversation("inside-a", 1, { folderId: "work" }),
      ], [folder("work", 1)]);
      focus(sidebar, { type: "folder", id: "work" });

      handleSidebarKey(key("l"), sidebar);
      expect(sidebar.currentFolderId).toBeNull();
      expect(rowKeys(sidebar)).toEqual(["work", "  inside-a", "root-a"]);
    });
  });
});
