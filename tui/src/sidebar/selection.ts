import type { ConversationSummary, SidebarItemRef } from "../messages";
import { isMovableSidebarItem, sameSidebarItem as sameItem, type SidebarSelectableItem } from "./items";
import { buildDisplayRows, type DisplayRow } from "./rows";
import { conversationById, folderById, type SidebarState } from "./state";
import { isSidebarItemVisibleInTree, isTreeFolderView, revealFolderInTree, sidebarItemContainer, syncTreeFolderContext } from "./tree";
import {
  conversationMatchesQuery,
  folderMatchesQuery,
  getActiveSidebarSearchQuery,
} from "../sidebarsearch";

export function focusSidebarItem(
  sidebar: SidebarState,
  item: SidebarSelectableItem | null,
  conversationIndex = sidebar.selectedIndex,
): void {
  sidebar.selectedItem = item;
  if (item?.type === "conversation") {
    const idx = sidebar.conversations[conversationIndex]?.id === item.id
      ? conversationIndex : sidebar.conversations.findIndex(c => c.id === item.id);
    sidebar.selectedIndex = idx === -1 ? 0 : idx;
    sidebar.selectedId = idx === -1 ? null : item.id;
  } else {
    sidebar.selectedId = null;
    sidebar.selectedIndex = Math.max(0, Math.min(sidebar.selectedIndex, Math.max(0, sidebar.conversations.length - 1)));
  }
  // The tree view keeps the cursor on screen by expanding the folders above it.
  // Browsing search results must not expand every folder the cursor passes.
  if (item && isTreeFolderView(sidebar) && !getActiveSidebarSearchQuery(sidebar)) {
    const container = sidebarItemContainer(sidebar, item);
    if (container !== undefined) revealFolderInTree(sidebar, container);
  }
  syncTreeFolderContext(sidebar);
}

export function focusConversationAt(sidebar: SidebarState, index: number): void {
  if (sidebar.conversations.length === 0) {
    focusSidebarItem(sidebar, null);
    sidebar.selectedIndex = 0;
    return;
  }
  const nextIndex = Math.max(0, Math.min(index, sidebar.conversations.length - 1));
  const conv = sidebar.conversations[nextIndex];
  focusSidebarItem(sidebar, { type: "conversation", id: conv.id }, nextIndex);
}

export function focusConversationById(sidebar: SidebarState, convId: string): boolean {
  const idx = sidebar.conversations.findIndex(c => c.id === convId);
  if (idx === -1) return false;
  focusConversationAt(sidebar, idx);
  sidebar.currentFolderId = sidebar.conversations[idx].folderId ?? null;
  return true;
}

export function focusFolderById(sidebar: SidebarState, folderId: string): boolean {
  if (!sidebar.folders.some(f => f.id === folderId)) return false;
  focusSidebarItem(sidebar, { type: "folder", id: folderId });
  return true;
}

/** Remember the last conversation the user actually entered/loaded. */
export function rememberEnteredConversation(
  sidebar: SidebarState,
  currentConvId: string | null,
  nextConvId: string | null,
): void {
  if (currentConvId && currentConvId !== nextConvId) {
    sidebar.previousEnteredId = currentConvId;
  }
}

export function focusPreviousEnteredConversation(sidebar: SidebarState): boolean {
  if (!sidebar.previousEnteredId) return false;
  return focusConversationById(sidebar, sidebar.previousEnteredId);
}

/** The cursor stays on screen as we scroll, or one row above it just
 * before scrolling up. A jump or a layout change can put it anywhere. */
export function findSelectedRow(rows: readonly DisplayRow[], sidebar: SidebarState): number {
  const item = sidebar.selectedItem;
  if (!item) return -1;
  const start = Math.max(0, Math.min(rows.length, sidebar.scrollOffset - 1));
  for (let i = start; i < rows.length; i++) if (sameItem(rows[i].item ?? null, item)) return i;
  for (let i = 0; i < start; i++) if (sameItem(rows[i].item ?? null, item)) return i;
  return -1;
}

export function selectedDisplayRow(displayRows: readonly DisplayRow[], sidebar: SidebarState): number {
  if (!sidebar.selectedItem) {
    const legacyConv = sidebar.selectedId
      ? sidebar.conversations.find(c => c.id === sidebar.selectedId)
      : sidebar.conversations[sidebar.selectedIndex];
    if (legacyConv) focusSidebarItem(sidebar, { type: "conversation", id: legacyConv.id });
  }
  const row = findSelectedRow(displayRows, sidebar);
  if (row !== -1) return row;
  const firstEntry = displayRows.findIndex((dr) => dr.type === "entry");
  return firstEntry === -1 ? 0 : firstEntry;
}

/** Search is flat across folders. A row remembered for :noh or Escape
 * need not be part of the current results, so it cannot receive actions. */
export function isSidebarItemVisible(sidebar: SidebarState, item: SidebarSelectableItem): boolean {
  const query = getActiveSidebarSearchQuery(sidebar)?.toLowerCase();
  if (!query && isTreeFolderView(sidebar)) return isSidebarItemVisibleInTree(sidebar, item);
  if (item.type === "up") return !query && sidebar.currentFolderId !== null;
  if (item.type === "conversation") {
    const conv = conversationById(sidebar, item.id);
    if (!conv) return false;
    return query ? conversationMatchesQuery(conv, query) : (conv.folderId ?? null) === sidebar.currentFolderId;
  }
  const folder = folderById(sidebar, item.id);
  if (!folder) return false;
  return query ? folderMatchesQuery(folder, query) : (folder.parentId ?? null) === sidebar.currentFolderId;
}

export function getSelectedSidebarItem(sidebar: SidebarState): SidebarSelectableItem | null {
  const selected = sidebar.selectedItem;
  return selected && isSidebarItemVisible(sidebar, selected) ? selected : null;
}

export function getSelectedVisibleConversation(sidebar: SidebarState): ConversationSummary | null {
  const item = getSelectedSidebarItem(sidebar);
  if (item?.type !== "conversation") return null;
  return conversationById(sidebar, item.id) ?? null;
}

/** Bounds in display rows, including any intervening section separators.
 * Painting only needs the bounds. Actions enumerate the movable entries. */
export function selectedVisualRange(
  sidebar: SidebarState, rows: readonly DisplayRow[], cursor: number,
  current = sidebar.visualAnchor && getSelectedSidebarItem(sidebar),
) {
  if (!sidebar.visualAnchor || !isMovableSidebarItem(current) || !sameItem(rows[cursor]?.item ?? null, current)) return null;
  const anchor = rows.findIndex(row => sameItem(row.item ?? null, sidebar.visualAnchor));
  return anchor < 0 ? { start: cursor, end: cursor } : { start: Math.min(anchor, cursor), end: Math.max(anchor, cursor) };
}

export function selectedVisualItems(sidebar: SidebarState): SidebarItemRef[] {
  const current = getSelectedSidebarItem(sidebar);
  if (!current || !isMovableSidebarItem(current)) return [];
  if (!sidebar.visualAnchor) return [current];
  const rows = buildDisplayRows(sidebar);
  const range = selectedVisualRange(sidebar, rows, findSelectedRow(rows, sidebar), current);
  if (!range) return [current];
  const items: SidebarItemRef[] = [];
  for (let i = range.start; i <= range.end; i++) {
    const item = rows[i].item ?? null;
    if (isMovableSidebarItem(item)) items.push(item);
  }
  return items;
}
