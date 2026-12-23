import { expect, test } from "bun:test";
import { sidebarStateChanges, type SidebarState } from "./sidebar-changes";

const row = (id: string, more: object = {}) => ({ id, title: id, tasks: [], integrations: [], ...more }) as unknown as SidebarState["conversations"][number];
const folder = (id: string, name = id) => ({ id, name }) as unknown as SidebarState["folders"][number];

test("a patch holds exactly the rows that changed", () => {
  const before = { conversations: [row("same", { goal: { objective: "x" } }), row("renamed"), row("task"), row("unset", { muted: true }), row("gone")], folders: [folder("f"), folder("g")] };
  const after = {
    conversations: [row("same", { goal: { objective: "x" } }), row("renamed", { title: "new" }), row("task", { tasks: [{ id: "t" }] }), row("unset"), row("added")],
    folders: [folder("f", "other")],
  };
  const patch = sidebarStateChanges(before, after);
  expect(patch.conversations?.map(item => item.id)).toEqual(["renamed", "task", "unset", "added"]);
  expect(patch.folders?.map(item => item.id)).toEqual(["f"]);
  expect(patch.removedConversationIds).toEqual(["gone"]);
  expect(patch.removedFolderIds).toEqual(["g"]);
  expect(sidebarStateChanges(after, after)).toEqual({ type: "sidebar_state_patched" });
});
