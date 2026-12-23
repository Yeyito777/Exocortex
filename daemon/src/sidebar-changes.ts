/** What changed between two sidebar snapshots, as the patch clients apply. */

import { isDeepStrictEqual } from "node:util";
import type { ConversationSummary, Event, FolderSummary } from "./protocol";

export interface SidebarState {
  conversations: ConversationSummary[];
  folders: FolderSummary[];
}

export function sidebarStateChanges(before: SidebarState, after: SidebarState): Extract<Event, { type: "sidebar_state_patched" }> {
  const conversations = changedRows(before.conversations, after.conversations);
  const folders = changedRows(before.folders, after.folders);
  return {
    type: "sidebar_state_patched",
    ...(conversations.changed.length > 0 ? { conversations: conversations.changed } : {}),
    ...(folders.changed.length > 0 ? { folders: folders.changed } : {}),
    ...(conversations.removed.length > 0 ? { removedConversationIds: conversations.removed } : {}),
    ...(folders.removed.length > 0 ? { removedFolderIds: folders.removed } : {}),
  };
}

function changedRows<T extends { id: string }>(before: T[], after: T[]): { changed: T[]; removed: string[] } {
  const gone = new Map(before.map(row => [row.id, row]));
  const changed = after.filter(row => {
    const previous = gone.get(row.id);
    gone.delete(row.id);
    return !previous || !sameRow(previous, row);
  });
  return { changed, removed: [...gone.keys()] };
}

/** isDeepStrictEqual, asked only about the fields that hold something nested. */
function sameRow(a: object, b: object): boolean {
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  let keys = 0;
  for (const key in left) {
    keys++;
    const value = left[key];
    const other = right[key];
    if (value === other ? value === undefined && !(key in right) : !sameNested(value, other)) return false;
  }
  for (const _ in right) keys--;
  return keys === 0;
}

function sameNested(a: unknown, b: unknown): boolean {
  if (typeof a !== "object" || typeof b !== "object") return Object.is(a, b);
  if (Array.isArray(a) && Array.isArray(b) && a.length === 0 && b.length === 0) return true;
  return isDeepStrictEqual(a, b);
}
