/**
 * Tree folder view for the conversations sidebar.
 *
 * In the default "navigate" view, opening a folder replaces the list with that
 * folder's contents. In the "tree" view folders expand in place instead, and the
 * folder context (`currentFolderId`, where `f`, `F` and `<` act) follows the
 * cursor: it is always the folder that lists the selected row.
 */

import type { ConversationSummary, FolderSummary } from "../messages";
import { folderById } from "./state";
import type { SidebarSelectableItem } from "./items";

export type SidebarFolderView = "navigate" | "tree";

export interface SidebarTreeState {
  conversations: ConversationSummary[];
  folders: FolderSummary[];
  selectedIndex?: number;
  folderView?: SidebarFolderView;
  expandedFolderIds?: Set<string>;
}

type SidebarTreeContextState = SidebarTreeState & {
  currentFolderId?: string | null;
  selectedItem?: SidebarSelectableItem | null;
};

export function isTreeFolderView(state: { folderView?: SidebarFolderView }): boolean {
  return state.folderView === "tree";
}

/** The folder an item is listed in, or undefined when the item no longer exists. */
export function sidebarItemContainer(state: SidebarTreeState, item: SidebarSelectableItem): string | null | undefined {
  switch (item.type) {
    case "conversation": {
      const selected = state.conversations[state.selectedIndex ?? -1];
      const conversation = selected?.id === item.id ? selected : state.conversations.find(candidate => candidate.id === item.id);
      return conversation ? conversation.folderId ?? null : undefined;
    }
    case "folder": {
      const folder = folderById(state, item.id);
      return folder ? folder.parentId ?? null : undefined;
    }
    case "up":
      return undefined;
  }
}

/** Whether a folder's contents are on screen: it and every ancestor are expanded. */
export function isFolderOpenInTree(state: SidebarTreeState, folderId: string | null): boolean {
  const seen = new Set<string>();
  let currentId = folderId;
  while (currentId) {
    if (seen.has(currentId) || !state.expandedFolderIds?.has(currentId)) return false;
    seen.add(currentId);
    const folder = folderById(state, currentId);
    if (!folder) return false;
    currentId = folder.parentId ?? null;
  }
  return true;
}

export function isSidebarItemVisibleInTree(state: SidebarTreeState, item: SidebarSelectableItem): boolean {
  const container = sidebarItemContainer(state, item);
  return container !== undefined && isFolderOpenInTree(state, container);
}

/** Expand a folder and all of its ancestors so its contents are on screen. */
export function revealFolderInTree(state: SidebarTreeState, folderId: string | null): void {
  const expanded = state.expandedFolderIds;
  if (!expanded) return;
  const seen = new Set<string>();
  let currentId = folderId;
  while (currentId && !seen.has(currentId)) {
    seen.add(currentId);
    expanded.add(currentId);
    currentId = folderById(state, currentId)?.parentId ?? null;
  }
}

/** Keep the tree view's folder context on the folder that lists the selected row. */
export function syncTreeFolderContext(state: SidebarTreeContextState): void {
  if (!isTreeFolderView(state) || !state.selectedItem) return;
  const container = sidebarItemContainer(state, state.selectedItem);
  if (container !== undefined) state.currentFolderId = container;
}

/**
 * The folder a new conversation is filed in. The navigate view uses the open
 * folder. In the tree view the cursor decides: an expanded folder under the
 * cursor, or the expanded folder listing the cursor's row. Anything else,
 * including a collapsed folder at the top level, files at the top level.
 */
export function newConversationFolderId(state: SidebarTreeContextState): string | null {
  if (!isTreeFolderView(state)) return state.currentFolderId ?? null;
  const item = state.selectedItem;
  if (!item) return null;
  if (item.type === "folder" && isFolderOpenInTree(state, item.id)) return item.id;
  const container = sidebarItemContainer(state, item);
  return container && isFolderOpenInTree(state, container) ? container : null;
}
