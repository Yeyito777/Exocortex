import { conversationActivityState, unreadMessageCount, sidebarConversationActivityContext, type SidebarActivityInputs } from "./activityindicator";
import { sameSidebarItem } from "./items";
import { buildDisplayRows, type DisplayRow } from "./rows";
import { focusSidebarItem } from "./selection";
import type { SidebarState } from "./state";

export function moveSelection(sidebar: SidebarState, delta: number): void {
  const rows = buildDisplayRows(sidebar);
  const current = rows.findIndex(row => sameSidebarItem(row.item ?? null, sidebar.selectedItem));
  if (current !== -1 && delta === 0) return;
  const step = delta < 0 ? -1 : 1;
  const start = current === -1 ? (step > 0 ? 0 : rows.length - 1) : current + step;
  for (let i = start; i >= 0 && i < rows.length; i += step) {
    const row = rows[i];
    if (!row.item) continue;
    focusSidebarItem(sidebar, row.item, row.convIdx);
    return;
  }
  if (current !== -1) focusSidebarItem(sidebar, rows[current].item ?? null, rows[current].convIdx);
}

/**
 * Move to the nearest entry of `rows` below (delta=1) or above (delta=-1) that
 * matches, wrapping around and skipping the selected row. No match leaves the
 * selection where it is. Focusing a row inside collapsed tree folders expands them.
 */
function moveToEntry(
  sidebar: SidebarState,
  rows: readonly DisplayRow[],
  delta: 1 | -1,
  matches: (row: DisplayRow) => boolean,
): void {
  const anchor = rows.findIndex(row => sameSidebarItem(row.item ?? null, sidebar.selectedItem));
  // Only check activity (including inherited mutes) as far as the next match.
  const count = anchor < 0 ? rows.length : rows.length - 1;
  let index = anchor < 0 && delta < 0 ? rows.length : anchor;
  for (let i = 0; i < count; i++) {
    index = (index + delta + rows.length) % rows.length;
    const row = rows[index]!;
    if (row.type !== "entry" || !row.item || !matches(row)) continue;
    focusSidebarItem(sidebar, row.item, row.convIdx);
    return;
  }
}

/** ] / [ in the sidebar: the next or previous visible folder row. */
export function moveToFolder(sidebar: SidebarState, delta: 1 | -1): void {
  moveToEntry(sidebar, buildDisplayRows(sidebar), delta, row => row.item?.type === "folder");
}

/**
 * Shift+L / Shift+H in the sidebar: the next or previous conversation drawn as
 * streaming (blue) or waiting (yellow: a long Chrono sleep or wait, the global
 * idle gate, a provider wait), in tree order with collapsed folders included;
 * landing inside one expands it and its ancestors. Folders, finished-unread
 * rows and muted conversations (drawn without indicators) are skipped.
 */
export function moveToActiveConversation(sidebar: SidebarState, delta: 1 | -1, inputs: SidebarActivityInputs): void {
  moveToEntry(sidebar, buildDisplayRows(sidebar, "all-folders"), delta, row => {
    const item = row.item;
    if (item?.type !== "conversation") return false;
    const listed = sidebar.conversations[row.convIdx ?? -1];
    const conv = listed?.id === item.id ? listed : sidebar.conversations.find(c => c.id === item.id);
    if (!conv) return false;
    const context = sidebarConversationActivityContext(sidebar, conv, inputs);
    // A muted conversation draws no indicator (sidebar/render.ts), so it is not one to land on.
    if (context.notificationsMuted) return false;
    const state = conversationActivityState(conv, context);
    return state === "streaming" || state === "warning";
  });
}

/**
 * The nearest conversation row below (delta=1) or above (delta=-1) showing the
 * green finished-and-unread indicator, wrapping around. In the chat view
 * (`chatView`) it is the red unread badge instead, which shows whether or not
 * the conversation is working. Counts from the sidebar cursor's row, or the
 * open conversation's when the cursor is on no listed row, and never returns
 * the open conversation. Rows in collapsed folders are not listed.
 */
export function finishedUnreadConversationFrom(
  sidebar: SidebarState,
  currentConvId: string | null,
  delta: 1 | -1,
  inputs: SidebarActivityInputs,
  chatView = false,
): string | null {
  const entries = buildDisplayRows(sidebar);
  const count = entries.length;
  let anchor = sidebar.selectedItem ? entries.findIndex(row => sameSidebarItem(row.item ?? null, sidebar.selectedItem)) : -1;
  if (anchor === -1 && currentConvId) {
    anchor = entries.findIndex(row => row.item?.type === "conversation" && row.item.id === currentConvId);
  }
  for (let step = 1; step <= count; step++) {
    const index = anchor === -1
      ? (delta > 0 ? step - 1 : count - step)
      : ((anchor + delta * step) % count + count) % count;
    const item = entries[index].item;
    if (item?.type !== "conversation" || item.id === currentConvId) continue;
    const listed = sidebar.conversations[entries[index].convIdx ?? -1];
    const conv = listed?.id === item.id ? listed : sidebar.conversations.find(c => c.id === item.id);
    if (!conv) continue;
    const context = sidebarConversationActivityContext(sidebar, conv, inputs);
    // As sidebar/render.ts draws them: the chat view's badge, the other views' green dot.
    const shown = chatView ? unreadMessageCount(conv) > 0 && !context.notificationsMuted : conversationActivityState(conv, context) === "unread";
    if (shown) return conv.id;
  }
  return null;
}
