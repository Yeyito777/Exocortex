import { expect, test } from "bun:test";
import type { ConversationSummary, FolderSummary } from "../messages";
import { movePromptMatches, type MovePromptContext } from "./folders";
import { focusTargetAfterRemovingSidebarItems } from "./removal";
import { createSidebarState } from "./state";

function folder(id: string, parentId: string | null = null): FolderSummary {
  return { id, name: id, parentId, createdAt: 1, updatedAt: 1, pinned: false, sortOrder: 0 };
}

const destinations = (ctx: MovePromptContext) => movePromptMatches(ctx).map(item => item.name);

test("typing a move destination looks up the selected chat once, independent of folder count", () => {
  let reads = 0;
  const conversation: ConversationSummary = {
    id: "chat", title: "Chat", provider: "openai", model: "gpt-5.4", effort: "high", fastMode: false,
    createdAt: 1, updatedAt: 1, messageCount: 1, marked: false, pinned: false, streaming: false, unread: false,
    sortOrder: 0, get folderId() { reads++; return "Projects 1"; },
  };
  const ctx: MovePromptContext = {
    folders: Array.from({ length: 100 }, (_, i) => folder("Projects " + i)),
    conversations: [conversation], currentFolderId: "Projects 1",
    items: [{ type: "conversation", id: "chat" }], input: "projects 1",
  };
  expect(destinations(ctx)).toEqual(Array.from({ length: 10 }, (_, i) => "Projects 1" + i));
  expect(reads).toBe(1);
});

test("move completion excludes all selected subtrees in one traversal, and only a shared parent", () => {
  let reads = 0;
  const folders = Array.from({ length: 50 }, (_, i) => ({
    ...folder("Other " + i), get parentId() { reads++; return null; },
  }));
  const ctx: MovePromptContext = {
    folders: [
      ...folders, folder("Leaf", "Child"), folder("Child", "First"), folder("First", "Home"),
      folder("Second", "Home"), folder("Other", "Home"), folder("Home"), folder("Away"),
    ],
    conversations: [], currentFolderId: "Home",
    items: [{ type: "folder", id: "First" }, { type: "folder", id: "Second" }], input: "Home",
  };
  expect(destinations(ctx)).toEqual(["Home/Other"]);
  expect(reads).toBeLessThan(5 * folders.length);

  ctx.folders.find(f => f.id === "Second")!.parentId = "Away";
  expect(destinations(ctx)).toEqual(["Home/Other", "Home"]);
  ctx.input = "child";
  expect(destinations(ctx)).toEqual([]);
});

test("choosing focus after a visual move looks up the selected subtrees together", () => {
  const sidebar = createSidebarState("tree");
  let reads = 0;
  sidebar.folders = Array.from({ length: 100 }, (_, i) => ({
    ...folder("Group " + i), sortOrder: i, get parentId() { reads++; return null; },
  }));
  const items = sidebar.folders.slice(0, 50).map(({ id }) => ({ type: "folder" as const, id }));
  const focus = () => focusTargetAfterRemovingSidebarItems(sidebar, items);
  expect(focus()).toEqual({ type: "folder", id: "Group 50" });
  reads = 0;
  expect(focus()).toEqual({ type: "folder", id: "Group 50" });
  expect(reads).toBeLessThan(5 * sidebar.folders.length);
});
