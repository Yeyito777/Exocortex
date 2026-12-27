/**
 * Sidebar conversation search.
 *
 * Implements vim-style / and ? search over conversation titles, filtering the
 * visible sidebar list down to matches until :noh clears highlights.
 */

import type { KeyEvent } from "./input";
import { graphemeBoundaryAtOrAfter, nextGraphemeEnd, previousGraphemeStart } from "./graphemes";
import type { ConversationSummary, FolderSummary, SidebarItemRef } from "./messages";
import type { SidebarSelectableItem } from "./sidebar/items";
import { compareSidebarOrder } from "./sidebar/order";
import { isTreeFolderView, revealFolderInTree, syncTreeFolderContext, type SidebarFolderView } from "./sidebar/tree";
import { convDisplayName } from "./messages";
import { stripMark } from "./marks";
import { theme } from "./theme";
import { getViewportByWidth, padRightToWidth } from "./textwidth";

export type SidebarSearchDirection = "forward" | "backward";
export type SidebarSearchBarMode = "search" | "command";

export type SidebarSearchKeyResult =
  | { type: "handled" }
  | { type: "abort" };

export interface SidebarSearchState {
  barOpen: boolean;
  barMode: SidebarSearchBarMode;
  direction: SidebarSearchDirection;
  query: string;
  barInput: string;
  barCursorPos: number;
  highlightsVisible: boolean;
  savedSelectedId: string | null;
  savedSelectedIndex: number;
  savedSelectedItem?: SidebarSelectableItem | null;
  savedScrollOffset: number;
}

export interface SidebarSearchableState {
  conversations: ConversationSummary[];
  folders: FolderSummary[];
  selectedId: string | null;
  selectedIndex: number;
  scrollOffset: number;
  pendingDeleteId: string | null;
  pendingDeleteItem?: SidebarItemRef | null;
  visualAnchor?: SidebarItemRef | null;
  currentFolderId?: string | null;
  folderView?: SidebarFolderView;
  expandedFolderIds?: Set<string>;
  selectedItem?: SidebarSelectableItem | null;
  search: SidebarSearchState | null;
}

export function focusConversationAt(sidebar: SidebarSearchableState, index: number): void {
  if (sidebar.conversations.length === 0) {
    sidebar.selectedIndex = 0;
    sidebar.selectedId = null;
    if ("selectedItem" in sidebar) sidebar.selectedItem = null;
    return;
  }

  const nextIndex = Math.max(0, Math.min(index, sidebar.conversations.length - 1));
  const nextId = sidebar.conversations[nextIndex]?.id ?? null;
  sidebar.selectedIndex = nextIndex;
  sidebar.selectedId = nextId;
  if ("selectedItem" in sidebar) sidebar.selectedItem = nextId ? { type: "conversation", id: nextId } : null;
  syncTreeFolderContext(sidebar);
}

export function focusSidebarItem(sidebar: SidebarSearchableState, item: SidebarSelectableItem | null): void {
  const convItem = item?.type === "conversation" && "id" in item ? item : null;
  if (convItem) {
    const idx = sidebar.conversations.findIndex(c => c.id === convItem.id);
    if (idx !== -1) {
      focusConversationAt(sidebar, idx);
      return;
    }
    item = null;
  }

  sidebar.selectedItem = item;
  sidebar.selectedId = null;
  sidebar.selectedIndex = Math.max(0, Math.min(sidebar.selectedIndex, Math.max(0, sidebar.conversations.length - 1)));
  syncTreeFolderContext(sidebar);
}

export function focusConversationById(sidebar: SidebarSearchableState, convId: string): boolean {
  const idx = sidebar.conversations.findIndex(c => c.id === convId);
  if (idx === -1) return false;
  focusConversationAt(sidebar, idx);
  return true;
}

export function getSearchableConversationTitle(conv: Pick<ConversationSummary, "title">): string {
  return stripMark(convDisplayName(conv, ""));
}

// Live search and row layout both filter every title on each keystroke.
// Reuse the normalized display text until a rename or summary replacement.
const searchTitles = new WeakMap<ConversationSummary, { title: string; lower: string }>();

export function conversationMatchesQuery(conv: ConversationSummary, lowerQuery: string): boolean {
  const cached = searchTitles.get(conv);
  if (cached && cached.title === conv.title) return cached.lower.includes(lowerQuery);
  const lower = getSearchableConversationTitle(conv).toLowerCase();
  searchTitles.set(conv, { title: conv.title, lower });
  return lower.includes(lowerQuery);
}

export function folderMatchesQuery(folder: FolderSummary, lowerQuery: string): boolean {
  return (folder.name || "Folder").toLowerCase().includes(lowerQuery);
}

export function getVisibleFolderIndicesForQuery(
  sidebar: Pick<SidebarSearchableState, "folders"> & { currentFolderId?: string | null },
  query: string | null,
): number[] {
  const visible: number[] = [];
  const lowerQuery = query?.toLowerCase();
  for (let i = 0; i < sidebar.folders.length; i++) {
    const folder = sidebar.folders[i];
    if (lowerQuery) {
      if (folderMatchesQuery(folder, lowerQuery)) visible.push(i);
      continue;
    }
    if ((folder.parentId ?? null) === (sidebar.currentFolderId ?? null)) visible.push(i);
  }
  return visible;
}

export function getVisibleConversationIndicesForQuery(
  sidebar: Pick<SidebarSearchableState, "conversations"> & { currentFolderId?: string | null },
  query: string | null,
): number[] {
  const visible: number[] = [];
  const lowerQuery = query?.toLowerCase();
  for (let i = 0; i < sidebar.conversations.length; i++) {
    const conv = sidebar.conversations[i];
    if (!lowerQuery && "currentFolderId" in sidebar && (conv.folderId ?? null) !== (sidebar.currentFolderId ?? null)) continue;
    if (!lowerQuery || conversationMatchesQuery(conv, lowerQuery)) {
      visible.push(i);
    }
  }
  return visible;
}

export function getActiveSidebarSearchQuery(sidebar: Pick<SidebarSearchableState, "search">): string | null {
  const search = sidebar.search;
  if (!search) return null;
  if (search.barOpen && search.barMode === "search") {
    return search.barInput || (search.highlightsVisible ? search.query : null);
  }
  if (search.highlightsVisible && search.query) return search.query;
  return null;
}

export function getVisibleConversationIndices(
  sidebar: Pick<SidebarSearchableState, "conversations" | "search"> & { currentFolderId?: string | null },
): number[] {
  return getVisibleConversationIndicesForQuery(sidebar, getActiveSidebarSearchQuery(sidebar));
}

export function focusNearestVisibleConversation(
  sidebar: SidebarSearchableState,
  preferredIndex: number,
): void {
  const visible = getVisibleConversationIndices(sidebar);
  if (visible.length === 0) {
    focusConversationAt(sidebar, preferredIndex);
    return;
  }

  for (const index of visible) {
    if (index >= preferredIndex) {
      focusConversationAt(sidebar, index);
      return;
    }
  }

  focusConversationAt(sidebar, visible[visible.length - 1]);
}

export function getSelectedVisibleConversation(sidebar: SidebarSearchableState): ConversationSummary | null {
  const conv = sidebar.conversations[sidebar.selectedIndex];
  if (!conv) return null;

  const activeFilterQuery = getActiveSidebarSearchQuery(sidebar);
  if (!activeFilterQuery) return conv;
  if (getVisibleConversationIndicesForQuery(sidebar, activeFilterQuery).includes(sidebar.selectedIndex)) {
    return conv;
  }
  return null;
}

function buildSidebarSearchState(
  sidebar: SidebarSearchableState,
  barMode: SidebarSearchBarMode,
  direction: SidebarSearchDirection,
): SidebarSearchState {
  const savedSelectedItem = sidebar.selectedItem
    ? { ...sidebar.selectedItem }
    : sidebar.selectedId
      ? { type: "conversation" as const, id: sidebar.selectedId }
      : null;
  return {
    barOpen: true,
    barMode,
    direction,
    query: sidebar.search?.query ?? "",
    barInput: "",
    barCursorPos: 0,
    highlightsVisible: sidebar.search?.highlightsVisible ?? false,
    savedSelectedId: sidebar.selectedId,
    savedSelectedIndex: sidebar.selectedIndex,
    savedSelectedItem,
    savedScrollOffset: sidebar.scrollOffset,
  };
}

function findNextSidebarSearchMatch(
  sidebar: Pick<SidebarSearchableState, "conversations" | "folders">,
  query: string,
  fromItem: SidebarSelectableItem | null | undefined,
  direction: SidebarSearchDirection,
): SidebarSelectableItem | null {
  if (!query) return null;
  const { folders, conversations } = sidebar;
  const lowerQuery = query.toLowerCase();
  // Use the stable order of the display sort for ties: folders first, then
  // conversations, each in list order. The origin need not match the query.
  const folderCount = folders.length;
  const entryAt = (i: number) => i < folderCount ? folders[i] : conversations[i - folderCount];
  const before = (a: number, b: number) => {
    const order = compareSidebarOrder(entryAt(a), entryAt(b)) || a - b;
    return direction === "forward" ? order < 0 : order > 0;
  };
  let origin = -1;
  if (fromItem?.type === "folder") origin = folders.findIndex(f => f.id === fromItem.id);
  if (fromItem?.type === "conversation") {
    const index = conversations.findIndex(c => c.id === fromItem.id);
    if (index >= 0) origin = folderCount + index;
  }

  // Select the nearest match and the wraparound fallback in one scan,
  // without allocating and sorting a second sidebar for each typed character.
  let next = -1;
  let wrap = -1;
  for (let i = 0; i < folderCount + conversations.length; i++) {
    const matches = i < folderCount
      ? folderMatchesQuery(folders[i], lowerQuery)
      : conversationMatchesQuery(conversations[i - folderCount], lowerQuery);
    if (!matches) continue;
    if (origin === -1 || before(origin, i)) {
      if (next === -1 || before(i, next)) next = i;
    } else if (wrap === -1 || before(i, wrap)) {
      wrap = i;
    }
  }
  const match = next === -1 ? wrap : next;
  if (match === -1) return null;
  return match < folderCount
    ? { type: "folder", id: folders[match].id }
    : { type: "conversation", id: conversations[match - folderCount].id };
}

function restoreSidebarSearchOrigin(sidebar: SidebarSearchableState, search: SidebarSearchState): void {
  restoreSidebarSearchOriginItem(sidebar, search);
  syncTreeFolderContext(sidebar);
}

function restoreSidebarSearchOriginItem(sidebar: SidebarSearchableState, search: SidebarSearchState): void {
  sidebar.scrollOffset = search.savedScrollOffset;
  if (search.savedSelectedItem && "selectedItem" in sidebar) {
    sidebar.selectedItem = { ...search.savedSelectedItem };
    if (search.savedSelectedItem.type === "conversation") {
      const savedId = search.savedSelectedItem.id;
      const idx = sidebar.conversations.findIndex(c => c.id === savedId);
      if (idx !== -1) {
        sidebar.selectedIndex = idx;
        sidebar.selectedId = savedId;
        return;
      }
    } else {
      sidebar.selectedId = null;
      return;
    }
  }
  if (search.savedSelectedId && focusConversationById(sidebar, search.savedSelectedId)) return;
  focusConversationAt(sidebar, search.savedSelectedIndex);
}

function liveSidebarSearchToNearestMatch(sidebar: SidebarSearchableState): void {
  const search = sidebar.search;
  if (!search || !search.barOpen || search.barMode !== "search") return;

  if (!search.barInput) {
    restoreSidebarSearchOrigin(sidebar, search);
    return;
  }

  const match = findNextSidebarSearchMatch(
    sidebar,
    search.barInput,
    search.savedSelectedItem ?? sidebar.selectedItem,
    search.direction,
  );
  if (match == null) return;

  focusSidebarItem(sidebar, match);
}

function replaceSidebarSearchBarInput(sidebar: SidebarSearchableState, nextInput: string, nextCursorPos: number): void {
  const search = sidebar.search;
  if (!search) return;
  search.barInput = nextInput;
  search.barCursorPos = graphemeBoundaryAtOrAfter(nextInput, nextCursorPos);
  liveSidebarSearchToNearestMatch(sidebar);
}

function insertIntoSidebarSearchBar(sidebar: SidebarSearchableState, text: string): void {
  const search = sidebar.search;
  if (!search || !text) return;
  replaceSidebarSearchBarInput(
    sidebar,
    search.barInput.slice(0, search.barCursorPos) + text + search.barInput.slice(search.barCursorPos),
    search.barCursorPos + text.length,
  );
}

function normalizeSidebarSearchPaste(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n/g, " ");
}

function executeSidebarCommand(sidebar: SidebarSearchableState, command: string): SidebarSearchKeyResult {
  const search = sidebar.search;
  if (!search) return { type: "handled" };

  switch (command) {
    case "noh":
      search.highlightsVisible = false;
      revealFocusedSidebarItemAfterSearch(sidebar);
      return { type: "handled" };
    default:
      return { type: "handled" };
  }
}

function revealFocusedSidebarItemAfterSearch(sidebar: SidebarSearchableState): void {
  const item = sidebar.selectedItem ?? null;
  sidebar.visualAnchor = null;
  sidebar.scrollOffset = 0;

  if (item?.type === "folder") {
    const folder = sidebar.folders.find(f => f.id === item.id);
    if (folder) {
      sidebar.currentFolderId = folder.parentId ?? null;
      if (isTreeFolderView(sidebar)) revealFolderInTree(sidebar, sidebar.currentFolderId);
      focusSidebarItem(sidebar, item);
      return;
    }
  }

  if (item?.type === "conversation") {
    const conv = sidebar.conversations.find(c => c.id === item.id);
    if (conv) {
      sidebar.currentFolderId = conv.folderId ?? null;
      if (isTreeFolderView(sidebar)) revealFolderInTree(sidebar, sidebar.currentFolderId);
      focusSidebarItem(sidebar, item);
      return;
    }
  }

  sidebar.currentFolderId = null;
  focusSidebarItem(sidebar, firstSidebarItemInFolder(sidebar, null));
}

function firstSidebarItemInFolder(sidebar: SidebarSearchableState, parentId: string | null): SidebarSelectableItem | null {
  const entries = [
    ...sidebar.folders
      .filter(folder => (folder.parentId ?? null) === parentId)
      .map(folder => ({ pinned: folder.pinned, sortOrder: folder.sortOrder, item: { type: "folder" as const, id: folder.id } })),
    ...sidebar.conversations
      .filter(conv => (conv.folderId ?? null) === parentId)
      .map(conv => ({ pinned: conv.pinned, sortOrder: conv.sortOrder, item: { type: "conversation" as const, id: conv.id } })),
  ].sort(compareSidebarOrder);
  return entries[0]?.item ?? null;
}

export function openSidebarSearchBar(sidebar: SidebarSearchableState, direction: SidebarSearchDirection): void {
  sidebar.pendingDeleteId = null;
  if ("pendingDeleteItem" in sidebar) sidebar.pendingDeleteItem = null;
  sidebar.search = buildSidebarSearchState(sidebar, "search", direction);
}

export function openSidebarCommandBar(sidebar: SidebarSearchableState): void {
  sidebar.pendingDeleteId = null;
  if ("pendingDeleteItem" in sidebar) sidebar.pendingDeleteItem = null;
  sidebar.search = buildSidebarSearchState(sidebar, "command", sidebar.search?.direction ?? "forward");
}

export function closeSidebarSearchBar(sidebar: SidebarSearchableState, cancel: boolean): void {
  const search = sidebar.search;
  if (!search) return;

  if (cancel) restoreSidebarSearchOrigin(sidebar, search);

  search.barOpen = false;
  search.barInput = "";
  search.barCursorPos = 0;
}

export function jumpToSidebarSearchMatch(
  sidebar: SidebarSearchableState,
  direction: SidebarSearchDirection,
): boolean {
  const search = sidebar.search;
  if (!search?.query) return false;

  const match = findNextSidebarSearchMatch(sidebar, search.query, sidebar.selectedItem, direction);
  if (match == null) return false;

  search.highlightsVisible = true;
  focusSidebarItem(sidebar, match);
  return true;
}

export function handleSidebarSearchBarKey(
  sidebar: SidebarSearchableState,
  key: KeyEvent,
): SidebarSearchKeyResult {
  const search = sidebar.search;
  if (!search?.barOpen) return { type: "handled" };

  if (key.type === "ctrl-q") return { type: "abort" };

  if (key.type === "escape") {
    closeSidebarSearchBar(sidebar, true);
    return { type: "handled" };
  }

  if (key.type === "enter") {
    if (search.barMode === "command") {
      const result = executeSidebarCommand(sidebar, search.barInput.trim());
      closeSidebarSearchBar(sidebar, false);
      return result;
    }

    if (search.barInput) {
      search.query = search.barInput;
      search.highlightsVisible = true;
      liveSidebarSearchToNearestMatch(sidebar);
    }
    closeSidebarSearchBar(sidebar, false);
    return { type: "handled" };
  }

  if (key.type === "backspace") {
    if (search.barCursorPos > 0) {
      const start = previousGraphemeStart(search.barInput, search.barCursorPos);
      replaceSidebarSearchBarInput(
        sidebar,
        search.barInput.slice(0, start) + search.barInput.slice(search.barCursorPos),
        start,
      );
    } else if (search.barInput.length === 0) {
      closeSidebarSearchBar(sidebar, true);
    }
    return { type: "handled" };
  }

  if (key.type === "delete") {
    if (search.barCursorPos < search.barInput.length) {
      replaceSidebarSearchBarInput(
        sidebar,
        search.barInput.slice(0, search.barCursorPos) + search.barInput.slice(nextGraphemeEnd(search.barInput, search.barCursorPos)),
        search.barCursorPos,
      );
    }
    return { type: "handled" };
  }

  if (key.type === "left") {
    search.barCursorPos = previousGraphemeStart(search.barInput, search.barCursorPos);
    return { type: "handled" };
  }

  if (key.type === "right") {
    search.barCursorPos = nextGraphemeEnd(search.barInput, search.barCursorPos);
    return { type: "handled" };
  }

  if (key.type === "home") {
    search.barCursorPos = 0;
    return { type: "handled" };
  }

  if (key.type === "end") {
    search.barCursorPos = search.barInput.length;
    return { type: "handled" };
  }

  if (key.type === "paste" && key.text) {
    insertIntoSidebarSearchBar(sidebar, normalizeSidebarSearchPaste(key.text));
    return { type: "handled" };
  }

  if (key.type === "char" && key.char) {
    insertIntoSidebarSearchBar(sidebar, key.char);
    return { type: "handled" };
  }

  return { type: "handled" };
}

export function getSidebarSearchBarViewport(
  search: SidebarSearchState,
  width: number,
): { line: string; cursorCol: number } {
  const prompt = search.barMode === "command"
    ? ":"
    : (search.direction === "forward" ? "/" : "?");
  const placeholder = search.barMode === "command" ? "command" : "search";
  const maxWidth = Math.max(0, width - 2);
  const viewport = getViewportByWidth(search.barInput, search.barCursorPos, maxWidth);
  const visibleText = viewport.visibleText;
  const displayText = visibleText ? padRightToWidth(visibleText, maxWidth) : padRightToWidth(placeholder, maxWidth);
  const textStyle = visibleText ? theme.text : theme.dim;

  return {
    line: theme.sidebarBg
      + theme.accent + prompt
      + theme.text + " "
      + textStyle + displayText,
    cursorCol: 2 + viewport.cursorCol,
  };
}
