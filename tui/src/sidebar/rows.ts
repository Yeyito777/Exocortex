import type { ConversationSummary, FolderSummary } from "../messages";
import type { SidebarSelectableItem } from "./items";
import type { SidebarPromptState } from "./prompt";
import { sidebarPromptAutocompleteVisibleRows } from "./prompt";
import { compareSidebarOrder } from "./order";
import { assertNoUnversionedEdit, SIDEBAR_VERSION_CHECK, sidebarLayoutVersion, sidebarSearchVersion } from "./version";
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
  /** Open folder IDs from the root to this row's container, shared by siblings. */
  folderPath?: readonly string[];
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
  const appendLevel = (folderPath: readonly string[]) => {
    const parentId = folderPath.at(-1) ?? null;
    const entries = (childrenByParent.get(parentId) ?? []).sort(compareSidebarOrder);
    const pinned = entries.filter(entry => entry.pinned);
    const unpinned = entries.filter(entry => !entry.pinned);
    if (pinned.length > 0) {
      if (!parentId) rows.push({ type: "label", text: " Pinned" });
      for (const entry of pinned) appendEntry(entry, folderPath);
      if (unpinned.length > 0) rows.push({ type: "delimiter", depth: folderPath.length, folderPath });
    }
    for (const entry of unpinned) appendEntry(entry, folderPath);
  };
  const appendEntry = (entry: DisplayEntry, folderPath: readonly string[]) => {
    rows.push({ ...entry.row, depth: folderPath.length, folderPath });
    const item = entry.row.item;
    if (item?.type !== "folder" || !expanded?.has(item.id) || listed.has(item.id)) return;
    listed.add(item.id);
    appendLevel([...folderPath, item.id]);
  };
  appendLevel([]);
  return rows;
}

// Only navigate mode outside search filters the list by the current folder.
function layoutFolderKey(sidebar: SidebarRowsState, query: string | null): string | null {
  return query || isTreeFolderView(sidebar) ? null : sidebar.currentFolderId;
}

/** Every input the layout reads, in order. */
function collectDisplayRowInputs(sidebar: SidebarRowsState, out: unknown[]): void {
  const query = getActiveSidebarSearchQuery(sidebar);
  out.push(sidebar.folderView, layoutFolderKey(sidebar, query), query, sidebar.folders.length);
  for (const folder of sidebar.folders) out.push(folder.id, folder.parentId ?? null, folder.pinned, folder.sortOrder);
  out.push(sidebar.conversations.length);
  for (const conv of sidebar.conversations) out.push(conv.id, conv.folderId ?? null, conv.pinned, conv.sortOrder);
  if (query) {
    for (const folder of sidebar.folders) out.push(folder.name);
    for (const conv of sidebar.conversations) out.push(conv.title);
  } else if (isTreeFolderView(sidebar)) {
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
  query: string | null;
  folderView: SidebarFolderView | undefined;
  folderKey: ReturnType<typeof layoutFolderKey>;
  expanded: string[];
  rows: readonly DisplayRow[];
  withoutLabel?: readonly DisplayRow[];
  /** Under SIDEBAR_VERSION_CHECK: every input, to catch an edit that skipped the bump. */
  inputs: unknown[] | null;
}
const displayRowsCaches = new WeakMap<SidebarRowsState, DisplayRowsCache>();
// A flat search or a Shift+H/L jump through collapsed folders should not
// displace the ordinary layout. Only the most recent of these is kept.
const alternateRowsCaches = new WeakMap<SidebarRowsState, DisplayRowsCache>();

// Search spans every folder. As the tree cursor crosses levels only the
// Pinned label changes. Reuse the entries and their order in both views.
function rowsForFolder(layout: DisplayRowsCache, sidebar: SidebarRowsState): readonly DisplayRow[] {
  if (!layout.query || !sidebar.currentFolderId || layout.rows[0]?.type !== "label") return layout.rows;
  return layout.withoutLabel ??= layout.rows.slice(1);
}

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
  const query = getActiveSidebarSearchQuery(sidebar);
  const allFolders = !query && scope === "all-folders" && isTreeFolderView(sidebar) && sidebar.folders.length > 0;
  const caches = query || allFolders ? alternateRowsCaches : displayRowsCaches;
  const version = query ? sidebarSearchVersion(sidebar) : sidebarLayoutVersion(sidebar);
  const expanded = query || allFolders ? [] : expandedIds(sidebar);
  const cached = caches.get(sidebar);
  if (cached
    && cached.query === query
    && cached.conversations === sidebar.conversations
    && cached.folders === sidebar.folders
    && cached.version === version
    && cached.folderView === sidebar.folderView
    && cached.folderKey === layoutFolderKey(sidebar, query)
    && sameInputs(cached.expanded, expanded)) {
    if (cached.inputs) assertNoUnversionedEdit("rows", cached.inputs, collectAll(allFolders ? expandAll(sidebar) : sidebar));
    return rowsForFolder(cached, sidebar);
  }
  const layout = allFolders ? expandAll(sidebar) : sidebar;
  const rows = buildUncachedDisplayRows(layout, query);
  const next: DisplayRowsCache = {
    conversations: sidebar.conversations, folders: sidebar.folders, version, query,
    folderView: sidebar.folderView, folderKey: layoutFolderKey(sidebar, query), expanded, rows,
    inputs: SIDEBAR_VERSION_CHECK ? collectAll(layout) : null,
  };
  caches.set(sidebar, next);
  return rowsForFolder(next, sidebar);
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
    if (activeQuery || !sidebar.currentFolderId) rows.push({ type: "label", text: " Pinned" });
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
  // At the bottom a delimiter may be the last possible viewport start.
  // Snapping back there prevents the final item from ever scrolling in.
  if (direction > 0) return scan(1) ?? clamped;
  if (direction < 0) return scan(-1) ?? scan(1) ?? clamped;
  return scan(1) ?? scan(-1) ?? clamped;
}
