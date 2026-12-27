import type { ConversationSummary, FolderSummary } from "../messages";
import type { SidebarSelectableItem } from "./items";
import type { SidebarPromptState } from "./prompt";
import { sidebarPromptAutocompleteVisibleRows } from "./prompt";
import { compareSidebarOrder } from "./order";
import { assertNoUnversionedEdit, SIDEBAR_VERSION_CHECK, sidebarLayoutVersion } from "./version";
import { isTreeFolderView, type SidebarFolderView } from "./tree";
import {
  getActiveSidebarSearchQuery,
  getVisibleFolderIndicesForQuery,
  getVisibleConversationIndicesForQuery,
} from "../sidebarsearch";

export interface SidebarRowsState {
  updateStatus?: import("../update-status").UpdateSnapshot;
  conversations: ConversationSummary[];
  folders: FolderSummary[];
  currentFolderId: string | null;
  folderView?: SidebarFolderView;
  expandedFolderIds?: Set<string>;
  prompt?: SidebarPromptState | null;
  search: import("../sidebarsearch").SidebarSearchState | null;
}

export interface DisplayRow {
  type: "label" | "delimiter" | "entry";
  convIdx?: number;
  folderIdx?: number;
  item?: SidebarSelectableItem;
  text?: string;
  /** Nesting level in the tree folder view; top-level rows are 0. */
  depth?: number;
}

type DisplayEntry = { pinned: boolean; sortOrder: number; row: DisplayRow };

function folderEntry(sidebar: SidebarRowsState, index: number): DisplayEntry {
  const folder = sidebar.folders[index];
  return { pinned: folder.pinned, sortOrder: folder.sortOrder, row: { type: "entry", folderIdx: index, item: { type: "folder", id: folder.id } } };
}

function conversationEntry(sidebar: SidebarRowsState, index: number): DisplayEntry {
  const conv = sidebar.conversations[index];
  return { pinned: conv.pinned, sortOrder: conv.sortOrder, row: { type: "entry", convIdx: index, item: { type: "conversation", id: conv.id } } };
}

/** Lay out every folder level with expanded folders' contents directly below them. */
function buildTreeDisplayRows(sidebar: SidebarRowsState): DisplayRow[] {
  // Only for levels that can be on screen: most chats are in collapsed folders.
  const childrenByParent = new Map<string | null, DisplayEntry[]>([[null, []]]);
  const expanded = sidebar.expandedFolderIds;
  for (const id of expanded ?? []) childrenByParent.set(id, []);
  sidebar.folders.forEach((folder, index) => childrenByParent.get(folder.parentId ?? null)?.push(folderEntry(sidebar, index)));
  sidebar.conversations.forEach((conv, index) => childrenByParent.get(conv.folderId ?? null)?.push(conversationEntry(sidebar, index)));

  const rows: DisplayRow[] = [];
  const listed = new Set<string>();
  const appendLevel = (parentId: string | null, depth: number) => {
    const entries = (childrenByParent.get(parentId) ?? []).sort(compareSidebarOrder);
    const pinned = entries.filter(entry => entry.pinned);
    const unpinned = entries.filter(entry => !entry.pinned);
    if (pinned.length > 0) {
      if (!parentId) rows.push({ type: "label", text: " Pinned" });
      for (const entry of pinned) appendEntry(entry, depth);
      if (unpinned.length > 0) rows.push({ type: "delimiter", depth });
    }
    for (const entry of unpinned) appendEntry(entry, depth);
  };
  const appendEntry = (entry: DisplayEntry, depth: number) => {
    rows.push({ ...entry.row, depth });
    const item = entry.row.item;
    if (item?.type !== "folder" || !expanded?.has(item.id) || listed.has(item.id)) return;
    listed.add(item.id);
    appendLevel(item.id, depth + 1);
  };
  appendLevel(null, 0);
  return rows;
}

// In the tree the current folder follows the cursor. Only navigate mode
// filters rows by it. Search bypasses this cache in both modes.
function layoutFolder(sidebar: SidebarRowsState): string | null {
  return isTreeFolderView(sidebar) ? null : sidebar.currentFolderId;
}

/** Every input the layout without a search reads, in order. */
function collectDisplayRowInputs(sidebar: SidebarRowsState, out: unknown[]): void {
  out.push(sidebar.folderView, layoutFolder(sidebar), sidebar.folders.length);
  for (const folder of sidebar.folders) out.push(folder.id, folder.parentId ?? null, folder.pinned, folder.sortOrder);
  out.push(sidebar.conversations.length);
  for (const conv of sidebar.conversations) out.push(conv.id, conv.folderId ?? null, conv.pinned, conv.sortOrder);
  if (isTreeFolderView(sidebar)) {
    out.push(sidebar.expandedFolderIds?.size ?? 0);
    for (const id of sidebar.expandedFolderIds ?? []) out.push(id);
  }
}

function sameInputs(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * The layout is rebuilt only when its inputs change. Every frame and most
 * sidebar keys ask for it; with thousands of conversations each rebuild made
 * two objects per row, so a smooth scroll (a frame per row) produced megabytes
 * of garbage a second. Reading every summary to tell whether anything changed
 * cost ~0.4 ms a frame with 3,900 conversations, so the cache keys on the
 * lists, their version (sidebar/version.ts: in-place edits bump it) and the
 * view, not on every summary's fields.
 */
interface DisplayRowsCache {
  conversations: ConversationSummary[];
  folders: FolderSummary[];
  version: number;
  folderView: SidebarFolderView | undefined;
  currentFolderId: string | null;
  expanded: string[];
  rows: readonly DisplayRow[];
  /** Under SIDEBAR_VERSION_CHECK: every input, to catch an edit that skipped the bump. */
  inputs: unknown[] | null;
}
const displayRowsCaches = new WeakMap<SidebarRowsState, DisplayRowsCache>();
// Shift+H/L follows tree order through collapsed folders. Keep that layout
// separately so a jump neither displaces the visible rows nor rebuilds both.
const allFolderRowsCaches = new WeakMap<SidebarRowsState, DisplayRowsCache>();

function expandedIds(sidebar: SidebarRowsState): string[] {
  return isTreeFolderView(sidebar) ? [...(sidebar.expandedFolderIds ?? [])] : [];
}

function collectAll(sidebar: SidebarRowsState): unknown[] {
  const inputs: unknown[] = [];
  collectDisplayRowInputs(sidebar, inputs);
  return inputs;
}

/**
 * Build the flat list of display rows from the conversation/folder lists.
 * Used by rendering, navigation, and mouse hit-testing so the layout is
 * defined in one place. The result is shared between calls: never mutate it.
 */
export function buildDisplayRows(sidebar: SidebarRowsState, scope: "visible" | "all-folders" = "visible"): readonly DisplayRow[] {
  const activeQuery = getActiveSidebarSearchQuery(sidebar);
  if (activeQuery) return buildUncachedDisplayRows(sidebar, activeQuery);
  const allFolders = scope === "all-folders" && isTreeFolderView(sidebar) && sidebar.folders.length > 0;
  const caches = allFolders ? allFolderRowsCaches : displayRowsCaches;
  const version = sidebarLayoutVersion(sidebar);
  const expanded = allFolders ? [] : expandedIds(sidebar);
  const cached = caches.get(sidebar);
  if (cached
    && cached.conversations === sidebar.conversations
    && cached.folders === sidebar.folders
    && cached.version === version
    && cached.folderView === sidebar.folderView
    && cached.currentFolderId === layoutFolder(sidebar)
    && sameInputs(cached.expanded, expanded)) {
    if (cached.inputs) assertNoUnversionedEdit("rows", cached.inputs, collectAll(allFolders ? expandAll(sidebar) : sidebar));
    return cached.rows;
  }
  const layout = allFolders ? expandAll(sidebar) : sidebar;
  const rows = buildUncachedDisplayRows(layout, null);
  caches.set(sidebar, {
    conversations: sidebar.conversations, folders: sidebar.folders, version,
    folderView: sidebar.folderView, currentFolderId: layoutFolder(sidebar), expanded, rows,
    inputs: SIDEBAR_VERSION_CHECK ? collectAll(layout) : null,
  });
  return rows;
}

function expandAll(sidebar: SidebarRowsState): SidebarRowsState {
  return { ...sidebar, expandedFolderIds: new Set(sidebar.folders.map(folder => folder.id)) };
}

function buildUncachedDisplayRows(sidebar: SidebarRowsState, activeQuery: string | null): DisplayRow[] {
  // Search results stay a flat list in either folder view.
  if (!activeQuery && isTreeFolderView(sidebar)) return buildTreeDisplayRows(sidebar);

  const rows: DisplayRow[] = [];
  const visibleConvIndices = getVisibleConversationIndicesForQuery(sidebar, activeQuery);
  const visibleFolderIndices = getVisibleFolderIndicesForQuery(sidebar, activeQuery);

  const entries = [
    ...visibleFolderIndices.map(index => folderEntry(sidebar, index)),
    ...visibleConvIndices.map(index => conversationEntry(sidebar, index)),
  ].sort(compareSidebarOrder);

  if (!activeQuery && sidebar.currentFolderId) {
    rows.push({ type: "entry", item: { type: "up" }, text: ".." });
  }

  const pinned = entries.filter(entry => entry.pinned);
  const unpinned = entries.filter(entry => !entry.pinned);
  if (pinned.length > 0) {
    if (!sidebar.currentFolderId) rows.push({ type: "label", text: " Pinned" });
    for (const entry of pinned) rows.push(entry.row);
    if (unpinned.length > 0) rows.push({ type: "delimiter" });
  }
  for (const entry of unpinned) rows.push(entry.row);
  return rows;
}

export function sidebarListRows(totalRows: number, sidebar: SidebarRowsState): number {
  const promptAutocompleteRows = sidebarPromptAutocompleteVisibleRows(sidebar.prompt ?? null, Boolean(sidebar.search?.barOpen), totalRows);
  const bottomBarRows = sidebar.search?.barOpen ? 1 : sidebar.prompt ? 1 + promptAutocompleteRows : 0;
  return Math.max(0, totalRows - 2 - bottomBarRows - sidebarUpdateRows(totalRows, sidebar));
}

/** Editing bars take precedence, including on very small terminals. */
export function sidebarUpdateRows(totalRows: number, sidebar: SidebarRowsState): number {
  const status = sidebar.updateStatus;
  if (!status || sidebar.search?.barOpen || sidebar.prompt) return 0;
  if (status.remote !== null) {
    if (status.remote === "none" && status.local === "none") return 0;
    return totalRows >= 6 && !(status.remote === "disabled" && status.local === "disabled") ? 3 : 0;
  }
  return totalRows >= 5 && (status.local === "update_available" || status.local === "restart_needed") ? 2 : 0;
}

export function findDisplayEntry(
  displayRows: readonly DisplayRow[],
  start: number,
  end: number,
  step: 1 | -1,
): SidebarSelectableItem | null {
  for (let row = start; step > 0 ? row <= end : row >= end; row += step) {
    if (displayRows[row]?.type === "entry") return displayRows[row].item ?? null;
  }
  return null;
}

export function nearestDisplayEntry(
  displayRows: readonly DisplayRow[],
  targetRow: number,
  preferredStep: -1 | 0 | 1,
): SidebarSelectableItem | null {
  const clampedTarget = Math.max(0, Math.min(targetRow, Math.max(0, displayRows.length - 1)));
  if (displayRows[clampedTarget]?.type === "entry") return displayRows[clampedTarget].item ?? null;

  const scan = (step: 1 | -1): SidebarSelectableItem | null => {
    for (let row = clampedTarget + step; row >= 0 && row < displayRows.length; row += step) {
      if (displayRows[row]?.type === "entry") return displayRows[row].item ?? null;
    }
    return null;
  };

  if (preferredStep < 0) return scan(-1) ?? scan(1);
  if (preferredStep > 0) return scan(1) ?? scan(-1);
  return scan(1) ?? scan(-1);
}

export function revealPrecedingSectionLabel(displayRows: readonly DisplayRow[], viewStart: number): number {
  if (viewStart > 0
      && displayRows[viewStart]?.type === "entry"
      && displayRows[viewStart - 1]?.type === "label") {
    return viewStart - 1;
  }
  return viewStart;
}

export function snapSidebarViewStartToEntry(
  displayRows: readonly DisplayRow[],
  listRows: number,
  viewStart: number,
  direction: -1 | 0 | 1,
): number {
  const maxStart = Math.max(0, displayRows.length - listRows);
  const clamped = Math.max(0, Math.min(viewStart, maxStart));
  const revealSectionLabel = direction < 0;
  const snapEntry = (row: number): number => revealSectionLabel ? revealPrecedingSectionLabel(displayRows, row) : row;

  if (displayRows[clamped]?.type === "label" && displayRows[clamped + 1]?.type === "entry") return clamped;
  if (displayRows[clamped]?.type === "entry") return snapEntry(clamped);

  const scan = (step: 1 | -1): number | null => {
    for (let row = clamped + step; row >= 0 && row <= maxStart; row += step) {
      if (displayRows[row]?.type === "label" && displayRows[row + 1]?.type === "entry") return row;
      if (displayRows[row]?.type === "entry") return snapEntry(row);
    }
    return null;
  };

  // Sidebar labels/delimiters are chrome, not cursor-bearing content. If a
  // scroll lands the viewport top on a delimiter, keep moving in the scroll
  // direction until the top row is an entry. Section labels such as "Pinned"
  // are different: when scrolling up into a section, keep that label visible;
  // when scrolling down, don't pull the viewport back and disturb the cursor's
  // screen position just to reveal a label above it.
  if (direction > 0) return scan(1) ?? scan(-1) ?? clamped;
  if (direction < 0) return scan(-1) ?? scan(1) ?? clamped;
  return scan(1) ?? scan(-1) ?? clamped;
}
