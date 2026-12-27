import type { SidebarItemRef } from "../messages";
import { selectedFolderSubtrees } from "./folders";
import { sidebarItemKey as itemKey, type SidebarSelectableItem } from "./items";
import { buildDisplayRows, type DisplayRow } from "./rows";
import type { SidebarState } from "./state";

// Display rows already carry the indices in these lists. Looking each id up
// again made selecting a fallback during a full refresh quadratic.
function displayRowContainer(sidebar: SidebarState, row: DisplayRow): string | null | undefined {
  if (row.convIdx !== undefined) return sidebar.conversations[row.convIdx]?.folderId ?? null;
  if (row.folderIdx !== undefined) return sidebar.folders[row.folderIdx]?.parentId ?? null;
  return undefined;
}

function displayRowPinned(sidebar: SidebarState, row: DisplayRow): boolean | null {
  if (row.item?.type === "conversation" && row.convIdx !== undefined) {
    return sidebar.conversations[row.convIdx]?.pinned ?? null;
  }
  if (row.item?.type === "folder" && row.folderIdx !== undefined) {
    return sidebar.folders[row.folderIdx]?.pinned ?? null;
  }
  return null;
}

function leavesWithRemovedFolder(sidebar: SidebarState, row: DisplayRow, folderIds: Set<string>): boolean {
  if (folderIds.size === 0) return false;
  if (row.item?.type === "folder") return folderIds.has(row.item.id);
  const folderId = displayRowContainer(sidebar, row);
  return !!folderId && folderIds.has(folderId);
}

/**
 * Pick the visible item that should receive focus after items leave this view.
 *
 * Like vim's `dd`: the cursor stays in the removed row's slot, so it lands on
 * the entry that was directly below the removed block. Pinned and unpinned
 * entries are separate visual sections, though (as is each folder level in the
 * tree view): when the removed block was the last of its section, take the
 * entry above it instead of jumping across the divider. Only cross sections
 * when the removed block emptied its own; then too prefer the entry above.
 */
export function focusTargetAfterRemovingSidebarItems(
  sidebar: SidebarState,
  items: SidebarItemRef[],
): SidebarSelectableItem | null {
  const removedKeys = new Set(items.map(item => itemKey(item)));
  const rows = buildDisplayRows(sidebar);
  const index = rows.findIndex(row => row.item && removedKeys.has(itemKey(row.item)));
  if (index === -1) return rows.find(row => row.item)?.item ?? null;

  const pinned = displayRowPinned(sidebar, rows[index]);
  const tree = rows[index].depth !== undefined; // Search results are flat in both views.
  const container = displayRowContainer(sidebar, rows[index]);
  const sameSection = (row: DisplayRow) => displayRowPinned(sidebar, row) === pinned
    && (!tree || displayRowContainer(sidebar, row) === container);

  // A removed folder takes the rows listed inside it (tree view, search) along.
  const goneFolders = selectedFolderSubtrees(sidebar, items);
  let below: SidebarSelectableItem | null = null;
  for (let i = index + 1; i < rows.length; i++) {
    const row = rows[i];
    if (!row.item || removedKeys.has(itemKey(row.item)) || leavesWithRemovedFolder(sidebar, row, goneFolders)) continue;
    if (sameSection(row)) return row.item;
    below ??= row.item;
  }
  let above: SidebarSelectableItem | null = null;
  for (let i = index - 1; i >= 0; i--) {
    const row = rows[i];
    if (!row.item || leavesWithRemovedFolder(sidebar, row, goneFolders)) continue;
    if (sameSection(row)) return row.item;
    above ??= row.item;
  }
  return above ?? below;
}
