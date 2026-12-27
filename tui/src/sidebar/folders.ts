/** Folder/path helpers for the conversations sidebar. */

import { conversationById, folderById } from "./state";
import { touchSidebar } from "./version";
import type { ConversationSummary, FolderSummary, SidebarItemRef } from "../messages";
import type { CompletionItem } from "../commands";

export interface SidebarFolderViewState {
  conversations: ConversationSummary[];
  folders: FolderSummary[];
  currentFolderId: string | null;
}

export interface MovePromptContext extends SidebarFolderViewState {
  items: SidebarItemRef[];
  input: string;
}

export function currentFolder(state: SidebarFolderViewState): FolderSummary | null {
  return state.currentFolderId ? folderById(state, state.currentFolderId) ?? null : null;
}

export function parentOfCurrentFolder(state: SidebarFolderViewState): string | null {
  return currentFolder(state)?.parentId ?? null;
}

export function folderPath(state: SidebarFolderViewState, folderId: string | null | undefined): string {
  if (!folderId) return "";
  const names: string[] = [];
  const seen = new Set<string>();
  let folder = folderById(state, folderId);
  while (folder && !seen.has(folder.id)) {
    seen.add(folder.id);
    names.unshift(folder.name);
    folder = folder.parentId ? folderById(state, folder.parentId) : undefined;
  }
  return names.join("/");
}

function addDescendants(state: SidebarFolderViewState, ids: Set<string>): void {
  const children = new Map<string, string[]>();
  for (const { id, parentId } of state.folders) {
    if (!parentId) continue;
    const siblings = children.get(parentId);
    if (siblings) siblings.push(id);
    else children.set(parentId, [id]);
  }
  // Set iteration visits newly added children once, even with a cycle.
  for (const id of ids) {
    const nested = children.get(id);
    if (nested) for (const child of nested) ids.add(child);
  }
}

export function descendantFolderIds(state: SidebarFolderViewState, folderId: string): Set<string> {
  const ids = new Set([folderId]);
  addDescendants(state, ids);
  return ids;
}

/** Folders that move or leave the view together, including nested ones. */
export function selectedFolderSubtrees(state: SidebarFolderViewState, items: SidebarItemRef[]): Set<string> {
  const ids = new Set<string>();
  for (const item of items) if (item.type === "folder") ids.add(item.id);
  if (ids.size) addDescendants(state, ids);
  return ids;
}

export function folderDescendantConversations(state: SidebarFolderViewState, folderId: string): ConversationSummary[] {
  const ids = descendantFolderIds(state, folderId);
  return state.conversations.filter(c => c.folderId && ids.has(c.folderId));
}

/** Effective folder notification policy, including muted ancestors. */
export function areFolderNotificationsMuted(state: SidebarFolderViewState, folderId: string | null | undefined): boolean {
  let currentId = folderId ?? null;
  const seen = new Set<string>();
  while (currentId && !seen.has(currentId)) {
    seen.add(currentId);
    const folder = folderById(state, currentId);
    if (!folder) return false;
    if (folder.muted === true) return true;
    currentId = folder.parentId ?? null;
  }
  return false;
}

/** Effective conversation notification policy, including its containing folder tree. */
export function areConversationNotificationsMuted(state: SidebarFolderViewState, conversation: ConversationSummary): boolean {
  return conversation.muted === true || areFolderNotificationsMuted(state, conversation.folderId);
}

/** Keep optimistic sidebar attention state aligned after a local mute toggle. */
export function reconcileNotificationMutes(state: SidebarFolderViewState): void {
  for (const conversation of state.conversations) {
    const muted = areConversationNotificationsMuted(state, conversation);
    conversation.notificationsMuted = muted;
    if (muted) conversation.unread = false;
  }
  touchSidebar(state);
}

export function normalizeMoveDestinationInput(input: string): string {
  const trimmed = input.trim();
  return trimmed.length > 1 ? trimmed.replace(/\/$/, "") : trimmed;
}

/** Resolve the selection once per edit, before considering destinations. */
function excludedMoveFolders(ctx: MovePromptContext): Set<string> {
  const excluded = selectedFolderSubtrees(ctx, ctx.items);
  let commonParent: string | undefined;
  for (const item of ctx.items) {
    const parent = item.type === "folder" ? folderById(ctx, item.id)?.parentId : conversationById(ctx, item.id)?.folderId;
    if (!parent || (commonParent && parent !== commonParent)) return excluded;
    commonParent = parent;
  }
  // Moving to the common parent is a no-op. Its other children remain valid.
  if (commonParent) excluded.add(commonParent);
  return excluded;
}

function currentFolderDescendantDepth(state: SidebarFolderViewState, folderId: string): number | null {
  const currentFolderId = state.currentFolderId;

  const seen = new Set<string>();
  let depth = 0;
  let folder = folderById(state, folderId);
  while (folder && !seen.has(folder.id)) {
    seen.add(folder.id);
    const parentId = folder.parentId ?? null;
    depth++;
    if (parentId === currentFolderId) return depth;
    if (!parentId) return null;
    folder = folderById(state, parentId);
  }
  return null;
}

export function movePromptMatches(ctx: MovePromptContext): CompletionItem[] {
  const normalized = normalizeMoveDestinationInput(ctx.input).toLowerCase();
  const matchesPrefix = (value: string) => value.toLowerCase().startsWith(normalized);
  const special: CompletionItem[] = [
    { name: "/", desc: "root folder" },
    ...(ctx.currentFolderId ? [{ name: "..", desc: "parent folder" }] : []),
  ].filter(item => matchesPrefix(item.name));

  const excluded = excludedMoveFolders(ctx);
  const folders = ctx.folders
    .filter(folder => !excluded.has(folder.id))
    .map(folder => {
      const path = folderPath(ctx, folder.id);
      return { folder, path, name: path || folder.name, localDepth: currentFolderDescendantDepth(ctx, folder.id) };
    })
    .filter(({ folder, path, name }) => {
      if (!normalized) return true;
      return matchesPrefix(name) || matchesPrefix(folder.name) || path.toLowerCase().includes(`/${normalized}`);
    })
    .sort((a, b) => {
      if (a.localDepth !== null || b.localDepth !== null) {
        if (a.localDepth === null) return 1;
        if (b.localDepth === null) return -1;
        if (a.localDepth !== b.localDepth) return a.localDepth - b.localDepth;
      }
      return a.name.localeCompare(b.name);
    });

  const localFolders = folders.filter(({ localDepth }) => localDepth !== null);
  const otherFolders = folders.filter(({ localDepth }) => localDepth === null);
  const toCompletion = ({ folder, name }: (typeof folders)[number]): CompletionItem => ({
    name,
    desc: (folder.parentId ? `in ${folderPath(ctx, folder.parentId) || "/"}` : "top-level"),
  });

  return [...special, ...localFolders.map(toCompletion), ...otherFolders.map(toCompletion)];
}

export function findFolderDestination(state: SidebarFolderViewState, input: string): FolderSummary | null | undefined {
  const raw = input.trim();
  if (!raw || raw === "/") return null;
  if (raw === "..") {
    const parentId = parentOfCurrentFolder(state);
    return parentId ? folderById(state, parentId) : null;
  }
  const normalized = normalizeMoveDestinationInput(raw).toLowerCase();
  const byPath = state.folders.find(f => folderPath(state, f.id).toLowerCase() === normalized);
  if (byPath) return byPath;
  const local = state.folders.find(f => (f.parentId ?? null) === state.currentFolderId && f.name.toLowerCase() === normalized);
  if (local) return local;
  return state.folders.find(f => f.name.toLowerCase() === normalized);
}
