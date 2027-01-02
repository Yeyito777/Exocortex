/**
 * Mouse event routing.
 *
 * Handles mouse clicks, scroll wheel, motion-based focus switching,
 * and X cursor shape updates. Separated from focus.ts (keyboard routing)
 * since mouse events have fundamentally different dispatch logic:
 * coordinate-based hit-testing rather than modal key interpretation.
 */

import type { ModifierEvent, MouseEvent } from "./input";
import type { RenderState } from "./state";
import { focusHistory, focusPrompt, focusSidebar } from "./state";
import { handleSidebarActionMenuResult, type KeyResult } from "./focus";
import { scrollBy } from "./chat";
import {
  isSubscriptionsExpanded,
  isTaskPanelExpanded,
  scrollSubscriptions,
  scrollTaskPanel,
  taskPanelLinkAt,
  toggleSubscriptionsExpansion,
  toggleTaskPanelExpansion,
} from "./activitypanel";
import { isCardFolded, toggleCardFold, type SideCard } from "./sidecards";
import { scrollScratchpad, toggleScratchpadExpansion } from "./scratchpadpanel";
import {
  activateSidebarItem,
  handleSidebarActionMenuMouse,
  handleSidebarScrollAction,
  openSelectedSidebarActionMenu,
  sidebarActionMenuAnchorRow,
  sidebarActionMenuHitTest,
  sidebarHitTest,
  SIDEBAR_WIDTH,
} from "./sidebar";
import { mouse_cursor_pointer, mouse_cursor_text, mouse_cursor_hand } from "./terminal";
import { clampCol, ensureCursorVisible } from "./historycursor";
import { completeHistoryForNavigation } from "./historylayout";
import { editMessageItemIndexAtMouse } from "./editmessage";
import { sameSidebarItem } from "./sidebar/items";
import { focusSidebarItem } from "./sidebar/selection";
import { imageAtHistoryPosition, openableTargetAtHistoryPosition } from "./historyopenable";
import { nextGrapheme } from "./textwidth";
import { userTextCanonicalCells, type UserTextSpan } from "./usertextcells";
import { stripAnsi } from "./historymotions";
import type { ReflowedText } from "./historyflow";
import type { InlineImageTarget } from "./inlineimages";
import { resourcesPanelClickable } from "./resourcespanel";

// ── Constants ─────────────────────────────────────────────────────

const SCROLL_LINES = 3;

function isInsideRect(col: number, row: number, rect: RenderState["layout"]["taskPanelRect"]): boolean {
  return !!rect
    && row >= rect.top
    && row <= rect.bottom
    && col >= rect.left
    && col <= rect.right;
}

function isInsideTaskCard(col: number, row: number, state: RenderState): boolean {
  return isInsideRect(col, row, state.layout.taskPanelRect);
}

function isInsideSubscriptions(col: number, row: number, state: RenderState): boolean {
  return isInsideRect(col, row, state.layout.subscriptionsRect);
}

function isInsideScratchpad(col: number, row: number, state: RenderState): boolean {
  return isInsideRect(col, row, state.layout.scratchpadRect);
}

/** The card of the right-hand column at (col, row), and whether that cell is on its header row. */
function sideCardAt(col: number, row: number, state: RenderState): { card: SideCard; header: boolean } | null {
  const { taskPanelRect, subscriptionsRect, scratchpadRect } = state.layout;
  const hits: Array<[SideCard, typeof taskPanelRect]> = [["tasks", taskPanelRect], ["subscriptions", subscriptionsRect], ["scratchpad", scratchpadRect]];
  for (const [card, rect] of hits) {
    if (rect && isInsideRect(col, row, rect)) return { card, header: row === rect.top };
  }
  return null;
}

function isSideCardToggleable(state: RenderState, card: SideCard): boolean {
  const { layout } = state;
  return card === "tasks" ? layout.taskPanelToggleable
    : card === "subscriptions" ? layout.subscriptionsToggleable
    : layout.scratchpadToggleable;
}

/** On any card of the right-hand column; clicks there never reach the history under it. */
function isInsideTaskPanel(col: number, row: number, state: RenderState): boolean {
  return sideCardAt(col, row, state) !== null;
}

/** Whether (col, row) is on the status line's usage block as last rendered. */
export function isInsideUsageBlock(col: number, row: number, state: RenderState): boolean {
  const rect = state.layout.usageBlockRect;
  return !!rect
    && row >= rect.top
    && row <= rect.bottom
    && col >= rect.left
    && col <= rect.right;
}

/** Whether (col, row) is on the status line's resources block as last rendered; a click there opens or closes its breakdown. */
export function isInsideResourcesBlock(col: number, row: number, state: RenderState): boolean {
  return isInsideRect(col, row, state.layout.resourcesBlockRect ?? null);
}

// ── Screen-to-history coordinate mapping ──────────────────────────

/**
 * Map a screen (col, row) to a historyLines (lineIdx, col).
 * Returns null if the position is outside the message area or beyond content.
 */
function screenToHistoryPos(
  screenCol: number, screenRow: number, state: RenderState,
): { row: number; col: number } | null {
  const { layout } = state;
  const lines = state.historyLines;
  const totalLines = lines.length;

  // Must be inside the message area (rows 3 to sepAbove-1)
  if (screenRow < 3 || layout.sepAbove <= 0 || screenRow >= layout.sepAbove) return null;
  if (isInsideTaskPanel(screenCol, screenRow, state)) return null;

  const viewportRow = layout.historyViewportRows[screenRow - 3];
  if (!viewportRow) return null;
  const lineIdx = viewportRow.lineIndex;
  if (lineIdx < 0 || lineIdx >= totalLines) return null;

  // Map screen column to content column (account for sidebar offset)
  const contentCol = screenCol - layout.chatCol;
  if (viewportRow.userText) return userTextHistoryPos(contentCol, lineIdx, viewportRow.userText, state);
  if (viewportRow.reflow) {
    const { row, col } = reflowedCellAt(contentCol, viewportRow.reflow)!;
    return { row, col: clampCol(col, lines, row) };
  }
  const sourceCol = Math.max(0, contentCol - viewportRow.displayPrefixWidth);
  const plain = stripAnsi(lines[lineIdx]);
  let offset = viewportRow.startCol;
  let width = 0;
  // Past the drawn text: its last cell, not text the next row shows.
  const rowEnd = Math.min(plain.length, viewportRow.endCol ?? plain.length);
  while (offset < rowEnd) {
    const [size, end] = nextGrapheme(plain, offset);
    if (width + size > sourceCol || (end >= rowEnd && rowEnd < plain.length)) break;
    width += size;
    offset = end;
  }
  const col = clampCol(offset, lines, lineIdx);
  return { row: lineIdx, col };
}

/**
 * The history cell drawn at a column of a row wrapped from several history
 * rows. Past its text that is its last cell, or none with `exact`.
 */
function reflowedCellAt(contentCol: number, { plain, spans }: ReflowedText, exact = false): { row: number; col: number } | null {
  let offset = 0;
  let width = 0;
  while (offset < plain.length) {
    const [size, end] = nextGrapheme(plain, offset);
    if (width + size > contentCol) break;
    width += size;
    offset = end;
  }
  if (exact && offset >= plain.length) return null;
  // The space between two history rows is in neither: it goes with the one before.
  const span = spans.findLast(({ at }) => at <= offset) ?? spans[0]!;
  const into = offset - span.at;
  if (exact && (into < 0 || into >= span.length)) return null;
  return { row: span.lineIndex, col: span.col + Math.max(0, Math.min(into, span.length - 1)) };
}

/** A column of a bubble row reflowed beside the Tasks panel, as the canonical position it shows. */
function userTextHistoryPos(
  contentCol: number, lineIdx: number, text: UserTextSpan, state: RenderState,
): { row: number; col: number } {
  const lines = state.historyLines;
  const cells = userTextCanonicalCells(state.historyLineAnchors, lineIdx, text);
  const document = state.historyLineAnchors[lineIdx]?.userFlowDocument;
  const source = document?.hardLines[text.source.lineIndex]
    ?? document?.badges[text.source.lineIndex - (document?.hardLines.length ?? 0)]
    ?? "";
  const rowText = source.slice(text.source.offset, text.source.offset + text.length);
  let offset = 0;
  let width = 0;
  while (offset < rowText.length) {
    const [size, end] = nextGrapheme(rowText, offset);
    if (width + size > contentCol - text.col) break;
    width += size;
    offset = end;
  }
  // A wrap point the canonical layout does not show lands on the character before it.
  let index = Math.min(offset, cells.length - 1);
  while (index > 0 && cells[index].col === null) index--;
  const cell = cells[index];
  if (!cell || cell.col === null) return { row: lineIdx, col: clampCol(0, lines, lineIdx) };
  return { row: cell.lineIndex, col: clampCol(cell.col, lines, cell.lineIndex) };
}

/** Exact hit test for images: in a strip, the click must land on a thumbnail, caption, or `› +N`. */
function imageAtScreen(col: number, row: number, state: RenderState): InlineImageTarget | null {
  const viewport = state.layout.historyViewportRows[row - 3];
  if (!viewport) return null;
  const plain = stripAnsi(state.historyLines[viewport.lineIndex] ?? "");
  const column = col - state.layout.chatCol - viewport.displayPrefixWidth;
  if (column < 0) return null;
  let width = 0;
  let offset = viewport.startCol;
  while (offset < plain.length) {
    const [size, end] = nextGrapheme(plain, offset);
    if (column < width + size) break;
    width += size;
    offset = end;
  }
  // Past the end of the row, columns continue one per cell.
  if (offset >= plain.length) offset += column - width;
  return imageAtHistoryPosition({ lineAnchors: state.historyLineAnchors }, { row: viewport.lineIndex, col: offset }, true);
}

/** Exact hit test: unlike selection, whitespace beyond a row must not clamp onto its last link. */
function linkAtScreen(col: number, row: number, state: RenderState): string | null {
  const { layout } = state;
  if (state.editMessagePrompt || state.queuePrompt || state.sidebar.actionMenu) return null;
  if (row < 3 || row >= layout.sepAbove || col < layout.chatCol || col > state.cols || isInsideTaskPanel(col, row, state)) return null;
  const viewport = layout.historyViewportRows[row - 3];
  if (!viewport) return null;
  const surface = {
    lines: state.historyLines,
    wrapContinuation: state.historyWrapContinuation,
    wrapJoiners: state.historyWrapJoiners,
    copyLines: state.historyCopyLines,
    lineAnchors: state.historyLineAnchors,
  };
  if (viewport.reflow) {
    const cell = reflowedCellAt(col - layout.chatCol, viewport.reflow, true);
    return cell && openableTargetAtHistoryPosition(surface, cell);
  }
  const plain = stripAnsi(state.historyLines[viewport.lineIndex] ?? "");
  const column = col - layout.chatCol - viewport.displayPrefixWidth;
  if (column < 0) return null;
  let width = 0;
  for (let offset = viewport.startCol; offset < Math.min(plain.length, viewport.endCol ?? plain.length);) {
    const [size, end] = nextGrapheme(plain, offset);
    if (column >= width && column < width + size) {
      return openableTargetAtHistoryPosition(surface, { row: viewport.lineIndex, col: offset });
    }
    width += size;
    offset = end;
  }
  return null;
}

/**
 * Whether a left click at this history cell opens something: a link or
 * openable path (release on the same cell) or an inline image, strip
 * thumbnail, caption or `› +N` (exact hit, so strip gaps do not count).
 * Mirrors the press handler's own hit tests so hover and click agree.
 */
function historyClickableAtScreen(col: number, row: number, state: RenderState): boolean {
  if (!screenToHistoryPos(col, row, state)) return false;
  return linkAtScreen(col, row, state) !== null || imageAtScreen(col, row, state) !== null;
}

// ── Cursor shape ──────────────────────────────────────────────────

type CursorShape = "pointer" | "text" | "hand";

/**
 * Determine the desired cursor shape for a mouse position.
 * - "hand" for anything a click acts on (sidebar entries, menu actions,
 *   edit-message picker rows, history links/paths/images, the task panel
 *   and, with Shift held, the subagent rows on it,
 *   the usage block,
 *   the resources block, and the open resources breakdown's groups and headings)
 * - "text" for text-content areas (prompt, chat history)
 * - "pointer" for non-interactive chrome (topbar, separators, statusbar, sidebar header)
 *   and modal backdrops whose click only dismisses (image viewer, menus)
 */
export function cursorZone(col: number, row: number, state: RenderState): CursorShape {
  const { layout, sidebar } = state;

  // The image viewer covers everything; a click anywhere only closes it.
  if (state.imageModal || state.accountsScreen) return "pointer";

  // The resources breakdown: its groups and headings act, and so does the block (closing it).
  if (state.resourcesPanel) {
    return isInsideResourcesBlock(col, row, state) || resourcesPanelClickable(state.resourcesPanel, col, row) ? "hand" : "pointer";
  }

  if (state.editMessagePrompt) {
    return editMessageItemIndexAtMouse(state, col, row) !== null ? "hand" : "pointer";
  }

  const menu = sidebar.actionMenu;
  if (menu) {
    const anchorRow = sidebarActionMenuAnchorRow(sidebar, menu.item);
    const hit = sidebarActionMenuHitTest(
      menu,
      anchorRow,
      SIDEBAR_WIDTH + 1,
      state.rows,
      state.cols,
      col,
      row,
    );
    // The open menu is modal: action rows are clickable, while every other
    // location is an outside-click dismissal target rather than underlying UI.
    return hit && hit !== "chrome" ? "hand" : "pointer";
  }

  // Sidebar area
  if (sidebar.open && col <= SIDEBAR_WIDTH) {
    // Hand for clickable conversation entries, pointer for chrome
    return sidebarHitTest(row, state.rows, sidebar) !== null ? "hand" : "pointer";
  }

  // Message area (chat history) → text, except for the task panel, which a click expands or collapses.
  // The queue prompt swallows clicks, so nothing under it is clickable.
  if (row >= 3 && layout.sepAbove > 0 && row < layout.sepAbove) {
    const hit = sideCardAt(col, row, state);
    if (hit) {
      if (state.queuePrompt) return "pointer";
      // Shift+click on a header folds or unfolds its card.
      if (state.mouseShift && hit.header) return "hand";
      if (isCardFolded(state, hit.card)) return "pointer";
      if (hit.card === "tasks" && state.mouseShift && taskPanelLinkAt(state, col, row)) return "hand";
      return isSideCardToggleable(state, hit.card) ? "hand" : "pointer";
    }
    return !state.queuePrompt && historyClickableAtScreen(col, row, state) ? "hand" : "text";
  }

  // Prompt input area → text
  if (layout.firstInputRow > 0 && row >= layout.firstInputRow && row < layout.sepBelow) return "text";

  if (!state.queuePrompt && isInsideUsageBlock(col, row, state)) return "hand";
  if (!state.queuePrompt && isInsideResourcesBlock(col, row, state)) return "hand";

  // Everything else (topbar, separators, status line) → pointer
  return "pointer";
}

const CURSOR_ESCAPE: Record<CursorShape, string> = {
  text: mouse_cursor_text,
  pointer: mouse_cursor_pointer,
  hand: mouse_cursor_hand,
};

/** Update the X cursor shape via OSC 777 if the zone changed. */
function updateMouseCursor(col: number, row: number, state: RenderState): void {
  const zone = cursorZone(col, row, state);
  if (zone !== state.mouseCursor) {
    state.mouseCursor = zone;
    process.stdout.write(CURSOR_ESCAPE[zone]);
  }
}

/** Remember the pointer cell and update its shape, even for input an overlay swallows. */
export function trackMouseCursor(ev: Pick<MouseEvent, "col" | "row"> & Partial<Pick<MouseEvent, "shift">>, state: RenderState): void {
  state.mousePosition = { col: ev.col, row: ev.row };
  state.mouseShift = ev.shift ?? false;
  state.taskPanelPointer = { col: ev.col, row: ev.row, shift: state.mouseShift };
  updateMouseCursor(ev.col, ev.row, state);
}

/** Re-evaluate the shape at the last pointer cell once a render moved content or overlays under it. */
export function refreshMouseCursor(state: RenderState): void {
  const position = state.mousePosition;
  if (position) updateMouseCursor(position.col, position.row, state);
}

/**
 * A modifier went down or up with the pointer still (st mode 7778). It only
 * tells the task panel's hover about Shift: focus, selection, the cursor shape
 * and everything else that follows the mouse are left alone.
 */
export function handleModifierEvent(ev: ModifierEvent, state: RenderState): void {
  state.taskPanelPointer = { col: ev.col, row: ev.row, shift: ev.shift };
}

// ── Event handler ─────────────────────────────────────────────────

export function handleMouseEvent(ev: MouseEvent, state: RenderState): KeyResult {
  // Motion on the cell the pointer was already on only changed the modifier bits
  // (terminals without mode 7778 report it so): the pointer did not move.
  const previous = state.mousePosition;
  const stillPointer = ev.action === "motion" && previous?.col === ev.col && previous?.row === ev.row;
  if (ev.action === "press" || (ev.action === "motion" && state.mouseLinkPress
      && (ev.col !== state.mouseLinkPress.col || ev.row !== state.mouseLinkPress.row))) state.mouseLinkPress = null;
  if (ev.action === "press" || (ev.action === "motion" && state.mouseImagePress
      && (ev.col !== state.mouseImagePress.col || ev.row !== state.mouseImagePress.row))) state.mouseImagePress = null;
  // Always update cursor shape on any mouse event (motion, press, scroll)
  trackMouseCursor(ev, state);

  // Modal overlays intercept mouse events.  The edit-message modal is clickable:
  // clicking a visible item selects it and confirms, matching Enter on that row.
  if (state.editMessagePrompt) {
    if (ev.button === 0 && ev.action === "press") {
      const itemIndex = editMessageItemIndexAtMouse(state, ev.col, ev.row);
      if (itemIndex !== null) {
        state.editMessagePrompt.selection = itemIndex;
        return { type: "edit_message_confirm" };
      }
    }
    return { type: "handled" };
  }
  if (state.queuePrompt) return { type: "handled" };
  if (state.sidebar.actionMenu) {
    const menu = state.sidebar.actionMenu;
    const result = handleSidebarActionMenuMouse(
      menu,
      ev,
      sidebarActionMenuAnchorRow(state.sidebar, menu.item),
      SIDEBAR_WIDTH + 1,
      state.rows,
      state.cols,
    );
    return handleSidebarActionMenuResult(result, state);
  }

  const { col, row, button, action } = ev;
  const { layout, sidebar } = state;
  const sidebarOpen = sidebar.open;
  const inSidebar = sidebarOpen && col <= SIDEBAR_WIDTH;

  // ── Focus follows mouse ─────────────────────────────────────────
  // Only when the pointer moves or clicks: a modifier pressed while typing must not take focus.
  if (!stillPointer && inSidebar && state.panelFocus !== "sidebar") {
    focusSidebar(state);
  } else if (!stillPointer && !inSidebar && state.panelFocus === "sidebar") {
    state.panelFocus = "chat";
  }

  // Sidebar selection follows the pointer. This makes keyboard actions such
  // as `;` apply to the conversation or folder under the mouse without loading
  // it; clicking still performs the existing activation behavior below.
  if (inSidebar && action === "motion" && !stillPointer) {
    const hovered = sidebarHitTest(row, state.rows, sidebar);
    if (hovered && !sameSidebarItem(sidebar.selectedItem, hovered)) {
      focusSidebarItem(sidebar, hovered);
    }
  }

  // ── Drag (motion with left button held) — extend visual selection ──
  if (action === "motion" && button === 0) {
    if (state.vim.mode === "visual" && state.chatFocus === "history") {
      const pos = screenToHistoryPos(col, row, state);
      if (pos) {
        state.historyCursor = pos;
        ensureCursorVisible(state);
      }
    }
    return { type: "handled" };
  }

  // Motion events — focus + cursor shape already handled, nothing else to do
  if (action === "motion") return { type: "handled" };

  // ── Scroll wheel ────────────────────────────────────────────────
  if (button === 64 || button === 65) {
    if (action !== "press") return { type: "handled" };
    const delta = button === 64 ? SCROLL_LINES : -SCROLL_LINES;

    if (inSidebar) {
      // Rendering keeps the selected item visible. As with Ctrl+Y/E,
      // move it only when the next tick would push it out of view.
      handleSidebarScrollAction(button === 64 ? "scroll_line_up" : "scroll_line_down", sidebar, state.rows);
      return { type: "handled" };
    }

    // An expanded panel too tall for the message area scrolls itself, never the history under it.
    if (isInsideTaskCard(col, row, state) && isTaskPanelExpanded(state) && layout.taskPanelMaxScroll > 0) {
      scrollTaskPanel(state, -delta);
      return { type: "handled" };
    }
    if (isInsideSubscriptions(col, row, state) && isSubscriptionsExpanded(state) && layout.subscriptionsMaxScroll > 0) {
      scrollSubscriptions(state, -delta);
      return { type: "handled" };
    }
    if (isInsideScratchpad(col, row, state) && layout.scratchpadMaxScroll > 0) {
      scrollScratchpad(state, -delta);
      return { type: "handled" };
    }

    // Chat message area or anywhere else: scroll messages
    scrollBy(state, delta);
    return { type: "handled" };
  }

  // ── Right click (button 2) ──────────────────────────────────────
  if (button === 2 && action === "press" && inSidebar) {
    // Select the conversation or folder under the click without activating it,
    // then open the same actions menu as the keyboard `;` shortcut.
    const item = sidebarHitTest(row, state.rows, sidebar);
    if (item) {
      focusSidebarItem(sidebar, item);
      openSelectedSidebarActionMenu(sidebar);
    }
    return { type: "handled" };
  }

  // ── Left click (button 0) ───────────────────────────────────────
  if (button === 0 && action === "press") {
    if (inSidebar) {
      // Click on a sidebar item — focus already set above.
      const item = sidebarHitTest(row, state.rows, sidebar);
      if (item) {
        const result = activateSidebarItem(sidebar, item);
        if (result.type === "select") return { type: "load_conversation", convId: result.convId };
        return { type: "handled" };
      }
      return { type: "handled" };
    }

    // Shift+click on a card's header folds it to that row, or unfolds it. Shift+click on a subagent's
    // rows opens its conversation. Otherwise each unfolded card is one toggle: expand to list every
    // entry, or back to the capped card. A collapsed card that already shows everything has nothing to expand to.
    const hit = sideCardAt(col, row, state);
    if (hit) {
      if (ev.shift && hit.header) {
        toggleCardFold(state, hit.card);
        return { type: "handled" };
      }
      if (isCardFolded(state, hit.card)) return { type: "handled" };
      const convId = hit.card === "tasks" && ev.shift ? taskPanelLinkAt(state, col, row) : null;
      if (convId) return { type: "load_conversation", convId };
      if (isSideCardToggleable(state, hit.card)) {
        if (hit.card === "tasks") toggleTaskPanelExpansion(state);
        else if (hit.card === "subscriptions") toggleSubscriptionsExpansion(state);
        else toggleScratchpadExpansion(state);
      }
      return { type: "handled" };
    }

    if (isInsideUsageBlock(col, row, state)) return { type: "open_accounts" };
    if (isInsideResourcesBlock(col, row, state)) return { type: "toggle_resources" };

    // Click in message area → start visual selection at clicked position
    const pos = screenToHistoryPos(col, row, state);
    if (pos) {
      const target = linkAtScreen(col, row, state);
      state.mouseLinkPress = target ? { col, row, target } : null;
      const image = imageAtScreen(col, row, state);
      state.mouseImagePress = image ? { col, row, image } : null;
      focusHistory(state);
      state.vim.mode = "visual";
      state.historyCursor = pos;
      state.historyVisualAnchor = { ...pos };
      completeHistoryForNavigation(state);
      ensureCursorVisible(state);
      return { type: "handled" };
    }

    // Click in prompt area → focus prompt
    if (layout.firstInputRow > 0 && row >= layout.firstInputRow && row < layout.sepBelow) {
      focusPrompt(state);
      return { type: "handled" };
    }
  }

  // ── Left button release — finalize visual selection ─────────────
  // The panel acted on press; its release must not end a selection in the history below.
  if (button === 0 && action === "release" && isInsideTaskPanel(col, row, state)) return { type: "handled" };
  if (button === 0 && action === "release") {
    const pressedLink = state.mouseLinkPress;
    state.mouseLinkPress = null;
    if (pressedLink && pressedLink.col === col && pressedLink.row === row
        && linkAtScreen(col, row, state) === pressedLink.target) {
      state.vim.mode = "normal";
      return { type: "open_target", target: pressedLink.target };
    }
    const pressedImage = state.mouseImagePress;
    state.mouseImagePress = null;
    if (pressedImage && pressedImage.col === col && pressedImage.row === row) {
      state.vim.mode = "normal";
      return { type: "open_image", target: pressedImage.image };
    }
    if (state.vim.mode === "visual" && state.chatFocus === "history") {
      // Update cursor to release position
      const pos = screenToHistoryPos(col, row, state);
      if (pos) state.historyCursor = pos;

      // If anchor == cursor (just a click, no drag), exit visual mode
      if (state.historyCursor.row === state.historyVisualAnchor.row
          && state.historyCursor.col === state.historyVisualAnchor.col) {
        state.vim.mode = "normal";
        return { type: "handled" };
      }

      // Selection stays visible — user can yank with y or dismiss with Escape,
      // just like keyboard visual mode. Copy is not automatic.
      return { type: "handled" };
    }
  }

  return { type: "handled" };
}
