/**
 * Resources breakdown: clicking the status line's resources block opens a
 * card above the prompt, under the block, listing what uses the connected
 * daemon's machine (over /ssh, the remote's): conversations, units, apps and
 * processes, with their CPU share of the whole machine and resident memory,
 * heaviest first. It updates live from `resources_breakdown` events, which the
 * daemon sends only while the card is open.
 *
 * A group with several processes opens to its heaviest (click, Enter, l/h).
 * The CPU and RAM headings choose the order (click, or Tab). The card owns
 * the keyboard: j/k move, Esc or q close. A click on the block or anywhere
 * outside the card closes it too.
 */

import type { ResourceGroup, ResourceProcess, ResourcesBreakdown, ResourcesBreakdownEvent, Event } from "./protocol";
import type { KeyEvent } from "./input";
import type { RenderState } from "./state";
import type { ScreenRect } from "./historyimages";
import { moveTo } from "./frame";
import { theme } from "./theme";
import { termWidth, truncateToWidth } from "./textwidth";

export type ResourcesSort = "cpu" | "memory";

/** Where the last frame drew the card's rows, for clicks. */
export interface ResourcesPanelLayout {
  rect: ScreenRect;
  /** Screen row → what is drawn there. */
  rows: Map<number, { type: "header" } | { type: "group"; key: string } | { type: "process"; key: string }>;
  /** The headings' columns, for choosing the order. */
  cpuHeading: { left: number; right: number };
  memoryHeading: { left: number; right: number };
  /** Rows of content the card shows at once. */
  bodyRows: number;
}

export interface ResourcesPanelState {
  breakdown: ResourcesBreakdown | null;
  /** The watch request; an error answering it means the daemon has no breakdown. */
  reqId: string;
  unavailable: boolean;
  sort: ResourcesSort;
  /** The selected group's key. */
  selected: string | null;
  expanded: Set<string>;
  /** First content row shown. */
  scroll: number;
  layout: ResourcesPanelLayout | null;
}

export interface ResourcesRequester {
  resourcesBreakdown(watch: boolean): string;
}

export function openResourcesPanel(state: RenderState, daemon: ResourcesRequester): void {
  if (state.resourcesPanel) return;
  state.resourcesPanel = {
    breakdown: null,
    reqId: daemon.resourcesBreakdown(true),
    unavailable: false,
    sort: "cpu",
    selected: null,
    expanded: new Set(),
    scroll: 0,
    layout: null,
  };
}

export function closeResourcesPanel(state: RenderState, daemon: ResourcesRequester | null): void {
  if (!state.resourcesPanel) return;
  state.resourcesPanel = null;
  daemon?.resourcesBreakdown(false);
}

export function toggleResourcesPanel(state: RenderState, daemon: ResourcesRequester): void {
  if (state.resourcesPanel) closeResourcesPanel(state, daemon);
  else openResourcesPanel(state, daemon);
}

/** A new connection forgot the watch: ask again. */
export function resourcesPanelReconnected(state: RenderState, daemon: ResourcesRequester): void {
  const panel = state.resourcesPanel;
  if (!panel) return;
  panel.reqId = daemon.resourcesBreakdown(true);
  panel.unavailable = false;
}

export function handleResourcesBreakdownEvent(state: RenderState, event: ResourcesBreakdownEvent): void {
  const panel = state.resourcesPanel;
  if (!panel) return;
  panel.breakdown = event.breakdown;
  panel.unavailable = false;
  const keys = new Set(event.breakdown.groups.map(group => group.key));
  for (const key of panel.expanded) if (!keys.has(key)) panel.expanded.delete(key);
  if (panel.selected && !keys.has(panel.selected)) panel.selected = null;
}

/** An error answering the watch: this daemon has no breakdown. True when it was that. */
export function isResourcesBreakdownError(state: RenderState, event: Event): boolean {
  const panel = state.resourcesPanel;
  if (event.type !== "error" || !panel || !event.reqId || event.reqId !== panel.reqId) return false;
  panel.unavailable = true;
  return true;
}

// ── Rows ─────────────────────────────────────────────────────────────

export function sortedGroups(breakdown: ResourcesBreakdown, sort: ResourcesSort): ResourceGroup[] {
  const cpu = (group: ResourceGroup) => group.cpuPercent ?? 0;
  return [...breakdown.groups].sort((a, b) => sort === "cpu"
    ? cpu(b) - cpu(a) || b.memoryBytes - a.memoryBytes || a.key.localeCompare(b.key)
    : b.memoryBytes - a.memoryBytes || cpu(b) - cpu(a) || a.key.localeCompare(b.key));
}

type ContentRow =
  | { type: "group"; group: ResourceGroup; expandable: boolean; expanded: boolean }
  | { type: "process"; key: string; process: ResourceProcess }
  | { type: "more"; key: string; count: number }
  | { type: "note"; text: string };

function contentRows(panel: ResourcesPanelState): ContentRow[] {
  if (panel.unavailable) return [{ type: "note", text: "Not available from this daemon" }];
  if (!panel.breakdown) return [];
  const rows: ContentRow[] = [];
  for (const group of sortedGroups(panel.breakdown, panel.sort)) {
    const expandable = group.processCount > 1;
    const expanded = expandable && panel.expanded.has(group.key);
    rows.push({ type: "group", group, expandable, expanded });
    if (!expanded) continue;
    for (const process of group.processes) rows.push({ type: "process", key: group.key, process });
    const more = group.processCount - group.processes.length;
    if (more > 0) rows.push({ type: "more", key: group.key, count: more });
  }
  if (panel.breakdown.omittedGroups > 0) rows.push({ type: "note", text: `${panel.breakdown.omittedGroups} smaller not shown` });
  return rows;
}

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

/** "14.5G", "512M", "900K". */
export function formatBytes(bytes: number): string {
  if (bytes >= GIB) return bytes >= 100 * GIB ? `${Math.round(bytes / GIB)}G` : `${(bytes / GIB).toFixed(1)}G`;
  if (bytes >= MIB) return `${Math.round(bytes / MIB)}M`;
  return `${Math.max(0, Math.round(bytes / 1024))}K`;
}

/** "38%", "4.6%", "0%"; "—" before a CPU reading. */
export function formatCpu(percent: number | null): string {
  if (percent === null) return "—";
  if (percent >= 9.95) return `${Math.round(percent)}%`;
  if (percent < 0.05) return "0%";
  return `${percent.toFixed(1)}%`;
}

// ── Keys and clicks ──────────────────────────────────────────────────

export type ResourcesPanelResult = { type: "close" } | { type: "handled" };

function groupKeys(panel: ResourcesPanelState): string[] {
  return panel.breakdown ? sortedGroups(panel.breakdown, panel.sort).map(group => group.key) : [];
}

function toggleExpanded(panel: ResourcesPanelState, key: string, open = !panel.expanded.has(key)): void {
  const group = panel.breakdown?.groups.find(entry => entry.key === key);
  if (!group || group.processCount <= 1) return;
  if (open) panel.expanded.add(key);
  else panel.expanded.delete(key);
}

/** Bring the selected group's row (and its processes, while they fit) into view. */
function revealSelected(panel: ResourcesPanelState): void {
  const bodyRows = panel.layout?.bodyRows;
  if (!bodyRows || !panel.selected) return;
  const rows = contentRows(panel);
  const index = rows.findIndex(row => row.type === "group" && row.group.key === panel.selected);
  if (index < 0) return;
  let last = index;
  while (last + 1 < rows.length && rows[last + 1].type !== "group" && rows[last + 1].type !== "note" && last + 1 - index < bodyRows - 1) last++;
  if (index < panel.scroll) panel.scroll = index;
  else if (last >= panel.scroll + bodyRows) panel.scroll = last - bodyRows + 1;
}

export function handleResourcesPanelKey(key: Readonly<KeyEvent>, panel: ResourcesPanelState): ResourcesPanelResult {
  if (key.type === "escape") return { type: "close" };
  const char = key.type === "char" ? key.char : undefined;
  if (char === "q") return { type: "close" };
  if (key.type === "tab") {
    panel.sort = panel.sort === "cpu" ? "memory" : "cpu";
    panel.scroll = 0;
    revealSelected(panel);
    return { type: "handled" };
  }
  const keys = groupKeys(panel);
  if (keys.length === 0) return { type: "handled" };
  const index = panel.selected ? keys.indexOf(panel.selected) : -1;
  const step = char === "j" || key.type === "down" ? 1 : char === "k" || key.type === "up" ? -1 : 0;
  if (step) {
    panel.selected = keys[index < 0 ? 0 : Math.max(0, Math.min(keys.length - 1, index + step))];
  } else if (char === "g") {
    panel.selected = keys[0];
  } else if (char === "G") {
    panel.selected = keys[keys.length - 1];
  } else if (key.type === "enter" || char === " " || char === "o") {
    panel.selected ??= keys[0];
    toggleExpanded(panel, panel.selected);
  } else if (char === "l" || key.type === "right") {
    panel.selected ??= keys[0];
    toggleExpanded(panel, panel.selected, true);
  } else if (char === "h" || key.type === "left") {
    if (panel.selected) toggleExpanded(panel, panel.selected, false);
  } else {
    return { type: "handled" };
  }
  revealSelected(panel);
  return { type: "handled" };
}

export function isInsideResourcesPanel(panel: ResourcesPanelState, col: number, row: number): boolean {
  const rect = panel.layout?.rect;
  return !!rect && row >= rect.top && row <= rect.bottom && col >= rect.left && col <= rect.right;
}

/** What a left click at (col, row) on the card does; null outside it. */
function clickTarget(panel: ResourcesPanelState, col: number, row: number): "sort-cpu" | "sort-memory" | { key: string } | "none" | null {
  const layout = panel.layout;
  if (!layout || !isInsideResourcesPanel(panel, col, row)) return null;
  const entry = layout.rows.get(row);
  if (entry?.type === "header") {
    if (col >= layout.cpuHeading.left && col <= layout.cpuHeading.right) return "sort-cpu";
    if (col >= layout.memoryHeading.left && col <= layout.memoryHeading.right) return "sort-memory";
    return "none";
  }
  if (entry?.type === "group" || entry?.type === "process") return { key: entry.key };
  return "none";
}

/** Whether a click at (col, row) does something on the card (the pointer's shape). */
export function resourcesPanelClickable(panel: ResourcesPanelState, col: number, row: number): boolean {
  const target = clickTarget(panel, col, row);
  if (target === "sort-cpu") return panel.sort !== "cpu";
  if (target === "sort-memory") return panel.sort !== "memory";
  if (target && typeof target === "object") {
    const group = panel.breakdown?.groups.find(entry => entry.key === target.key);
    return !!group && group.processCount > 1;
  }
  return false;
}

/**
 * A mouse press while the card is open. On a group, select it and open or
 * close it; on a heading, order by it; the wheel scrolls the card. A press
 * outside the card closes it (the block's own click included).
 */
export function handleResourcesPanelMouse(panel: ResourcesPanelState, ev: { col: number; row: number; button: number; action: string }): ResourcesPanelResult {
  if (ev.action !== "press") return { type: "handled" };
  const inside = isInsideResourcesPanel(panel, ev.col, ev.row);
  if (ev.button === 64 || ev.button === 65) {
    if (inside) panel.scroll = Math.max(0, panel.scroll + (ev.button === 64 ? -3 : 3));
    return { type: "handled" };
  }
  if (ev.button !== 0) return { type: "handled" };
  if (!inside) return { type: "close" };
  const target = clickTarget(panel, ev.col, ev.row);
  if (target === "sort-cpu" || target === "sort-memory") {
    panel.sort = target === "sort-cpu" ? "cpu" : "memory";
    panel.scroll = 0;
  } else if (target && typeof target === "object") {
    panel.selected = target.key;
    toggleExpanded(panel, target.key);
    revealSelected(panel);
  }
  return { type: "handled" };
}

// ── Render ───────────────────────────────────────────────────────────

const CPU_WIDTH = 5;
const MEMORY_WIDTH = 6;
const MIN_NAME_WIDTH = 14;
const MAX_NAME_WIDTH = 44;
/** Border and one column of padding on each side. */
const SIDE_COLUMNS = 4;
const MARKER_WIDTH = 2;
/** Content rows shown at most; the rest scrolls. */
const MAX_BODY_ROWS = 20;
const PROCESS_INDENT = 4;

function cleanText(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
}

function padLeft(text: string, width: number): string {
  return " ".repeat(Math.max(0, width - termWidth(text))) + text;
}

function padRight(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - termWidth(text)));
}

export interface RenderedResourcesPanel {
  payload: string;
  rect: ScreenRect;
}

/**
 * The card, bottom on the row above `bottomLimit` (the prompt's separator),
 * under the block at `anchorLeft` where it fits, within the chat columns.
 * Null when the message area is too short to show any of it. Records the
 * layout on the panel for clicks and clamps its scroll.
 */
export function renderResourcesPanel(
  panel: ResourcesPanelState,
  area: { chatCol: number; chatW: number; top: number; bottomLimit: number; anchorLeft: number | null },
): RenderedResourcesPanel | null {
  const rows = contentRows(panel);
  const nameOf = (row: ContentRow): string => row.type === "group" ? cleanText(row.group.name)
    : row.type === "process" ? `${cleanText(row.process.name)} ${row.process.pid}`
    : row.type === "more" ? `+${row.count} more` : "";
  const widestName = rows.reduce((width, row) => Math.max(width,
    row.type === "note" ? termWidth(row.text) - MARKER_WIDTH
      : termWidth(nameOf(row)) + (row.type === "group" ? 0 : PROCESS_INDENT - MARKER_WIDTH)), 0);
  const maxInner = area.chatW - SIDE_COLUMNS;
  const figures = 2 + CPU_WIDTH + 2 + MEMORY_WIDTH;
  const nameWidth = Math.max(Math.min(MIN_NAME_WIDTH, maxInner - MARKER_WIDTH - figures), Math.min(MAX_NAME_WIDTH, widestName, maxInner - MARKER_WIDTH - figures));
  if (nameWidth < 4) {
    panel.layout = null;
    return null;
  }
  const inner = MARKER_WIDTH + nameWidth + figures;
  const width = inner + SIDE_COLUMNS;
  const available = area.bottomLimit - area.top;
  // Borders and the headings take three rows.
  const bodyRows = Math.min(Math.max(1, rows.length), MAX_BODY_ROWS, available - 3);
  if (bodyRows < 1) {
    panel.layout = null;
    return null;
  }
  const height = bodyRows + 3;
  const bottom = area.bottomLimit - 1;
  const top = bottom - height + 1;
  const rightmost = area.chatCol + area.chatW - width;
  const left = Math.max(area.chatCol, Math.min(rightmost, area.anchorLeft ?? rightmost));
  panel.scroll = Math.max(0, Math.min(Math.max(0, rows.length - bodyRows), panel.scroll));

  const bg = theme.sidebarBg;
  const border = theme.accent;
  const line = (rowIndex: number, content: string, rowBg = bg) =>
    moveTo(top + rowIndex, left) + bg + border + "│" + rowBg + " " + content + theme.reset + rowBg + " " + bg + border + "│" + theme.reset;

  // Top border with the machine's name.
  const title = panel.breakdown?.host ? truncateToWidth(cleanText(panel.breakdown.host), Math.max(0, width - 6)) : "";
  const titleText = title ? `─ ${theme.bold}${theme.text}${title}${theme.boldOff}${bg}${border} ` : "";
  const titleWidth = title ? termWidth(title) + 3 : 0;
  let payload = moveTo(top, left) + bg + border + "╭" + titleText + "─".repeat(Math.max(0, width - 2 - titleWidth)) + "╮" + theme.reset;

  const layoutRows: ResourcesPanelLayout["rows"] = new Map();
  const nameColumn = left + 2 + MARKER_WIDTH;
  const cpuLeft = nameColumn + nameWidth + 2;
  const memoryLeft = cpuLeft + CPU_WIDTH + 2;

  // Headings: the order's in the accent.
  const heading = (label: string, active: boolean, widthOf: number) =>
    (active ? theme.accent + theme.bold : theme.muted) + padLeft(label, widthOf) + theme.boldOff + bg;
  payload += line(1, `${theme.muted}${" ".repeat(MARKER_WIDTH + nameWidth + 2)}${heading("CPU", panel.sort === "cpu", CPU_WIDTH)}  ${heading("RAM", panel.sort === "memory", MEMORY_WIDTH)}`);
  layoutRows.set(top + 1, { type: "header" });

  for (let i = 0; i < bodyRows; i++) {
    const row = rows[panel.scroll + i];
    const screenRow = top + 2 + i;
    if (!row) {
      payload += line(2 + i, " ".repeat(inner));
      continue;
    }
    if (row.type === "note") {
      payload += line(2 + i, theme.muted + padRight(truncateToWidth(row.text, inner), inner));
      continue;
    }
    if (row.type === "more") {
      payload += line(2 + i, theme.muted + padRight(" ".repeat(PROCESS_INDENT) + truncateToWidth(nameOf(row), inner - PROCESS_INDENT), inner));
      layoutRows.set(screenRow, { type: "process", key: row.key });
      continue;
    }
    if (row.type === "process") {
      const name = truncateToWidth(cleanText(row.process.name), nameWidth - (PROCESS_INDENT - MARKER_WIDTH));
      const pidRoom = nameWidth - (PROCESS_INDENT - MARKER_WIDTH) - termWidth(name);
      const pid = pidRoom > String(row.process.pid).length ? ` ${theme.dim}${row.process.pid}${theme.reset}${bg}` : "";
      const pidWidth = pid ? String(row.process.pid).length + 1 : 0;
      const pad = " ".repeat(Math.max(0, nameWidth - (PROCESS_INDENT - MARKER_WIDTH) - termWidth(name) - pidWidth));
      payload += line(2 + i, `${" ".repeat(PROCESS_INDENT)}${theme.muted}${name}${pid}${theme.muted}${pad}  ${padLeft(formatCpu(row.process.cpuPercent), CPU_WIDTH)}  ${padLeft(formatBytes(row.process.memoryBytes), MEMORY_WIDTH)}`);
      layoutRows.set(screenRow, { type: "process", key: row.key });
      continue;
    }
    const { group } = row;
    const selected = panel.selected === group.key;
    const rowBg = selected ? theme.sidebarSelBg : bg;
    const marker = row.expandable ? (row.expanded ? "▾ " : "▸ ") : "  ";
    const nameColor = group.kind === "conversation" ? theme.text : group.kind === "kernel" ? theme.muted : theme.text;
    const name = padRight(truncateToWidth(cleanText(group.name), nameWidth), nameWidth);
    payload += line(2 + i,
      `${rowBg}${theme.muted}${marker}${nameColor}${selected ? theme.bold : ""}${name}${theme.boldOff}${rowBg}  `
      + `${theme.accent}${padLeft(formatCpu(group.cpuPercent), CPU_WIDTH)}  ${padLeft(formatBytes(group.memoryBytes), MEMORY_WIDTH)}`,
      rowBg);
    layoutRows.set(screenRow, { type: "group", key: group.key });
  }

  const below = rows.length - panel.scroll - bodyRows;
  const more = below > 0 ? ` ↓ ${below} more ` : panel.scroll > 0 ? " ↑ more above " : "";
  const moreWidth = termWidth(more);
  payload += moveTo(top + height - 1, left) + bg + border + "╰" + "─".repeat(Math.max(0, width - 2 - moreWidth - (more ? 1 : 0)))
    + (more ? `${theme.muted}${more}${border}─` : "") + "╯" + theme.reset;

  const rect = { top, bottom: top + height - 1, left, right: left + width - 1 };
  panel.layout = {
    rect,
    rows: layoutRows,
    cpuHeading: { left: cpuLeft, right: cpuLeft + CPU_WIDTH - 1 },
    memoryHeading: { left: memoryLeft, right: memoryLeft + MEMORY_WIDTH - 1 },
    bodyRows,
  };
  return { payload, rect };
}
