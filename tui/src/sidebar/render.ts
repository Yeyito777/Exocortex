import { getMarkFromTitle } from "../marks";
import {
  ACTIVITY_GLYPH,
  conversationActivityIndicator,
  conversationActivityState,
  countedActivityIndicator,
  unreadMessageCount,
  sidebarConversationActivityContext,
  type ConversationActivityState,
} from "./activityindicator";
import { areFolderNotificationsMuted, currentFolder } from "./folders";
import { sidebarIndicatorPlacement, type SidebarIndicatorPlacement } from "./indicatorplacement";
import { sameSidebarItem as sameItem } from "./items";
import { SIDEBAR_WIDTH } from "./layout";
import {
  getSidebarPromptAutocompleteRows,
  getSidebarPromptBar,
  sidebarPromptAutocompleteVisibleRows,
} from "./prompt";
import { buildDisplayRows, revealPrecedingSectionLabel, sidebarListRows, sidebarUpdateRows } from "./rows";
import { selectedDisplayRow, selectedVisualRange } from "./selection";
import type { SidebarState } from "./state";
import { isTreeFolderView, newConversationFolderId } from "./tree";
import {
  getSearchableConversationTitle,
  getSidebarSearchBarViewport,
} from "../sidebarsearch";
import { theme } from "../theme";
import { conversationWorkCounts, shouldDisplayConversationTask } from "../taskvisibility";
import { padRightToWidth, termWidth, truncateToWidth } from "../textwidth";
import { sanitizeUntrustedLabel } from "../terminaltext";
import type { ConversationSummary, ConversationTaskSummary, FolderSummary } from "../messages";
import { assertNoUnversionedEdit, SIDEBAR_VERSION_CHECK, sidebarListVersion } from "./version";
import type { DisplayUpdateStatus } from "../update-status";

const UPDATE_LABELS: Record<DisplayUpdateStatus, string> = {
  checking: "Checking…",
  none: "None",
  update_available: "Update available",
  restart_needed: "Restart needed",
  disabled: "Disabled",
  unknown: "Unknown",
};

interface FolderAggregate {
  count: number;
  /**
   * Unmuted children by the dot their own row shows (activityindicator.ts):
   * blue, yellow, green. Collapsed folder rows count these.
   */
  dots: Record<ConversationActivityState, number>;
  subagentCount: number;
  backgroundTaskCount: number;
  chronoTaskCount: number;
  /** Messages for him in its unmuted children since he read them (Chat view's badge). */
  unreadMessages: number;
}

function countChronoTasks(tasks: readonly ConversationTaskSummary[] | undefined): number {
  let count = 0;
  for (const task of tasks ?? []) {
    // A sleep is represented by the blue streaming or yellow long-sleep
    // indicator rather than an additional green Chrono badge.
    if (task.kind !== "chrono" || task.chronoMode === "sleep" || !shouldDisplayConversationTask(task)) continue;
    count++;
  }
  return count;
}

/** Every input buildFolderAggregates reads, in order. */
function collectFolderAggregateInputs(
  sidebar: SidebarState,
  globalIdleConvIds: ReadonlySet<string>,
  optimisticStreamingConvId: string | null,
  out: unknown[],
): void {
  out.push(optimisticStreamingConvId, sidebar.partial, sidebar.folders.length);
  for (const folder of sidebar.folders) out.push(folder.id, folder.parentId, folder.muted);
  out.push(sidebar.conversations.length);
  for (const conv of sidebar.conversations) {
    out.push(conv.id, conv.folderId, conv.muted, conv.streaming, conv.providerWaiting, conv.unread, conv.unreadCount, conv.tasks,
      conv.subagentCount, conv.backgroundTaskCount, globalIdleConvIds.has(conv.id));
  }
}

function sameInputs(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

interface FolderAggregateCache {
  conversations: ConversationSummary[];
  folders: FolderSummary[];
  version: number;
  partial: SidebarState["partial"];
  optimisticStreamingConvId: string | null;
  globalIdle: string[];
  aggregates: Map<string, FolderAggregate>;
  /** Under SIDEBAR_VERSION_CHECK: every input, to catch an edit that skipped the bump. */
  inputs: unknown[] | null;
}

/**
 * Aggregates walk every conversation, so they are reused while their inputs
 * are unchanged; with thousands of conversations this was most of each frame.
 * Telling whether any summary changed by reading them all still cost ~0.1 ms
 * a frame, so the cache keys on the lists and their version
 * (sidebar/version.ts: in-place edits bump it).
 */
const folderAggregateCaches = new WeakMap<SidebarState, FolderAggregateCache>();

function folderAggregatesFor(
  sidebar: SidebarState,
  globalIdleConvIds: ReadonlySet<string>,
  optimisticStreamingConvId: string | null,
): Map<string, FolderAggregate> {
  const version = sidebarListVersion(sidebar);
  const globalIdle = [...globalIdleConvIds];
  const cached = folderAggregateCaches.get(sidebar);
  const allInputs = () => {
    const inputs: unknown[] = [];
    collectFolderAggregateInputs(sidebar, globalIdleConvIds, optimisticStreamingConvId, inputs);
    return inputs;
  };
  if (cached
    && cached.conversations === sidebar.conversations
    && cached.folders === sidebar.folders
    && cached.version === version
    && cached.partial === sidebar.partial
    && cached.optimisticStreamingConvId === optimisticStreamingConvId
    && sameInputs(cached.globalIdle, globalIdle)) {
    if (cached.inputs) assertNoUnversionedEdit("folder totals", cached.inputs, allInputs());
    return cached.aggregates;
  }
  const aggregates = buildFolderAggregates(sidebar, globalIdleConvIds, optimisticStreamingConvId);
  folderAggregateCaches.set(sidebar, {
    conversations: sidebar.conversations, folders: sidebar.folders, version, partial: sidebar.partial,
    optimisticStreamingConvId, globalIdle, aggregates, inputs: SIDEBAR_VERSION_CHECK ? allInputs() : null,
  });
  return aggregates;
}

function buildFolderAggregates(
  sidebar: SidebarState,
  globalIdleConvIds: ReadonlySet<string>,
  optimisticStreamingConvId: string | null,
): Map<string, FolderAggregate> {
  const aggregates = new Map<string, FolderAggregate>();
  const parentById = new Map<string, string | null>();
  const explicitlyMutedFolders = new Set<string>();
  for (const folder of sidebar.folders) {
    aggregates.set(folder.id, {
      count: 0,
      dots: { streaming: 0, warning: 0, unread: 0 },
      subagentCount: 0,
      backgroundTaskCount: 0,
      chronoTaskCount: 0,
      unreadMessages: 0,
    });
    parentById.set(folder.id, folder.parentId ?? null);
    if (folder.muted === true) explicitlyMutedFolders.add(folder.id);
  }
  // Whether a folder is muted itself or through an ancestor, as
  // areFolderNotificationsMuted, memoized for the walk below.
  const mutedFolders = new Map<string, boolean>();
  const isFolderMuted = (folderId: string | null): boolean => {
    const path: string[] = [];
    let id = folderId;
    let muted = false;
    while (id && aggregates.has(id)) {
      const known = mutedFolders.get(id);
      if (known !== undefined) { muted = known; break; }
      if (explicitlyMutedFolders.has(id)) { muted = true; break; }
      if (path.includes(id)) break;
      path.push(id);
      id = parentById.get(id) ?? null;
    }
    for (const visited of path) mutedFolders.set(visited, muted);
    return muted;
  };

  /** Apply to a folder and every folder above it, once each (parents could loop). */
  const forEachAbove = (folderId: string, apply: (aggregate: FolderAggregate) => void): void => {
    const seen = new Set<string>();
    for (let id: string | null = folderId; id && !seen.has(id); id = parentById.get(id) ?? null) {
      const aggregate = aggregates.get(id);
      if (!aggregate) return;
      seen.add(id);
      apply(aggregate);
    }
  };

  const ownCounts = new Map<string, number>();
  for (const conv of sidebar.conversations) {
    const folderId = conv.folderId;
    if (!folderId) continue;
    ownCounts.set(folderId, (ownCounts.get(folderId) ?? 0) + 1);
    const hasOptimisticStreaming = conv.id === optimisticStreamingConvId;
    // Nearly all of thousands of chats are at rest and add nothing but their count.
    if (!conv.streaming && !conv.providerWaiting && !conv.unread && !conv.subagentCount && !conv.backgroundTaskCount
      && !conv.tasks?.length && !hasOptimisticStreaming && !globalIdleConvIds.has(conv.id)) continue;
    // A muted conversation (itself or through a folder) counts toward its
    // folders' totals but adds none of its activity to their indicators.
    if (conv.muted === true || isFolderMuted(folderId)) continue;
    const chronoTaskCount = countChronoTasks(conv.tasks);
    const work = conversationWorkCounts(conv);
    const dot = conversationActivityState(conv, {
      globalIdle: globalIdleConvIds.has(conv.id), optimisticStreaming: hasOptimisticStreaming, notificationsMuted: false,
    });
    forEachAbove(folderId, aggregate => {
      if (dot) aggregate.dots[dot]++;
      aggregate.unreadMessages += unreadMessageCount(conv);
      aggregate.subagentCount += work.subagents;
      aggregate.backgroundTaskCount += work.commands;
      aggregate.chronoTaskCount += chronoTaskCount;
    });
  }
  for (const [folderId, count] of ownCounts) forEachAbove(folderId, aggregate => { aggregate.count += count; });

  // Until the rest of a first page arrives, its counts come from the daemon.
  const counts = sidebar.partial?.folderConversationCounts;
  if (counts) for (const [folderId, aggregate] of aggregates) aggregate.count = counts[folderId] ?? aggregate.count;
  return aggregates;
}

/** Chat view's unread badge, as Discord's: a red pill with the count (99+ past 99). */
function renderNotificationBadge(count: number): { text: string; width: number } | null {
  if (count <= 0) return null;
  const rawText = ` ${count > 99 ? "99+" : String(count)} `;
  return { text: `${theme.notificationBg}${theme.notificationFg}${rawText}${theme.reset}`, width: termWidth(rawText) };
}

function subagentIndicator(count: number): string {
  return countedActivityIndicator("◆", count);
}

function backgroundTaskIndicator(count: number): string {
  return countedActivityIndicator("$", count);
}

function chronoTaskIndicator(count: number): string {
  return countedActivityIndicator("◷", count);
}

function truncateSidebarTitle(text: string, maxWidth: number): string {
  // Folder names and titles come from the daemon, which takes them from any client.
  return truncateToWidth(sanitizeUntrustedLabel(text), maxWidth);
}

function contextualSidebarTitle(folderName: string | null, maxWidth: number): string {
  if (folderName === null) return truncateSidebarTitle("Conversations", maxWidth);
  if (maxWidth <= 1) return "/";
  return `${truncateSidebarTitle(folderName, maxWidth - 1)}/`;
}

const TREE_GUIDE = "│ ";
// Keep the innermost guides if indentation alone would fill the sidebar.
// Reserve the cursor, at least one content column, and the right border.
const MAX_GUIDES = Math.floor((SIDEBAR_WIDTH - 4) / TREE_GUIDE.length);

function treeIndent(depth: number, activeLevel: number, fg: string): string {
  if (activeLevel < 0) return " ".repeat(depth * TREE_GUIDE.length);
  return " ".repeat(activeLevel * TREE_GUIDE.length) + theme.accent + TREE_GUIDE + fg
    + " ".repeat((depth - activeLevel - 1) * TREE_GUIDE.length);
}

/** Pad or truncate a string to exactly `width` terminal columns. */
function pad(text: string, width: number): string {
  return padRightToWidth(text, width);
}

// One frame of conversation rows, bounded by the visible list. A history
// glide can draw many frames while only a handful of agents change badges.
interface ConversationRow {
  inputs: unknown[];
  payload: string;
}
const conversationRows = new WeakMap<SidebarState, ConversationRow[]>();

export function renderSidebar(
  sidebar: SidebarState,
  totalRows: number,
  focused: boolean,
  currentConvId: string | null,
  globalIdleConvIds: ReadonlySet<string> = new Set(),
  optimisticStreamingConvId: string | null = null,
  remoteAlias: string | null = null,
  placement: SidebarIndicatorPlacement = sidebarIndicatorPlacement(),
  /** Chat keeps the blue streaming dot alongside the red unread count. */
  chatView = false,
): string[] {
  const rows: string[] = [];
  const innerWidth = SIDEBAR_WIDTH - 1; // -1 for right border │
  const borderFg = focused ? theme.borderFocused : theme.borderUnfocused;
  const borderBg = theme.appBg ?? '';

  // Row 1: header / breadcrumb. The tree view shows every level at once.
  const treeView = isTreeFolderView(sidebar);
  const folder = treeView ? null : currentFolder(sidebar);
  const separator = " — ";
  const aliasMaxWidth = Math.min(12, innerWidth - termWidth(` ${separator}`) - 1);
  const alias = remoteAlias
    ? truncateSidebarTitle(remoteAlias, aliasMaxWidth)
    : "";
  const titleMaxWidth = alias
    ? innerWidth - termWidth(` ${separator}${alias}`)
    : innerWidth - 1;
  const title = contextualSidebarTitle(folder?.name ?? null, titleMaxWidth);
  const headerPlain = alias ? ` ${title}${separator}${alias}` : ` ${title}`;
  const headerPadding = " ".repeat(Math.max(0, innerWidth - termWidth(headerPlain)));
  const headerStyled = alias
    ? `${theme.text}${theme.bold} ${title}${separator}${theme.goal}${alias}${headerPadding}`
    : `${theme.text}${theme.bold}${pad(headerPlain, innerWidth)}`;
  rows.push(
    theme.sidebarBg + headerStyled
    + theme.reset + borderBg + borderFg + "│" + theme.reset,
  );

  // Row 2: separator with ┤ junction
  rows.push(
    theme.sidebarBg + borderFg +
    "─".repeat(innerWidth) + borderBg + "┤" + theme.reset,
  );

  // Build display rows: section labels + delimiter + sidebar entries
  const convs = sidebar.conversations;
  const displayRows = buildDisplayRows(sidebar);
  const folderAggregates = sidebar.folders.length > 0
    ? folderAggregatesFor(sidebar, globalIdleConvIds, optimisticStreamingConvId)
    : null;
  const selectedDisplayIdx = selectedDisplayRow(displayRows, sidebar);
  const destination = treeView ? newConversationFolderId(sidebar) : null;
  const range = selectedVisualRange(sidebar, displayRows, selectedDisplayIdx);
  const inRange = (index: number) => !!range && index >= range.start && index <= range.end;
  const pending = sidebar.pendingDeleteItem;
  const deletingRange = range && pending && (sameItem(sidebar.selectedItem, pending)
    || inRange(displayRows.findIndex(row => sameItem(row.item ?? null, pending))));

  const listRows = sidebarListRows(totalRows, sidebar);
  let scrollOffset = sidebar.scrollOffset;
  if (selectedDisplayIdx < scrollOffset) {
    scrollOffset = revealPrecedingSectionLabel(displayRows, selectedDisplayIdx);
  } else if (selectedDisplayIdx >= scrollOffset + listRows) {
    scrollOffset = selectedDisplayIdx - listRows + 1;
  }
  scrollOffset = Math.max(0, Math.min(scrollOffset, Math.max(0, displayRows.length - listRows)));
  sidebar.scrollOffset = scrollOffset;

  const previous = conversationRows.get(sidebar);
  const visible: ConversationRow[] = [];
  for (let i = 0; i < listRows; i++) {
    const di = scrollOffset + i;

    if (di >= displayRows.length) {
      // Empty row
      rows.push(
        theme.sidebarBg +
        " ".repeat(innerWidth) +
        theme.reset + borderBg + borderFg + "│" + theme.reset,
      );
      continue;
    }

    const dr = displayRows[di];

    if (dr.type === "label") {
      rows.push(
        theme.sidebarBg + theme.text + theme.bold +
        pad(dr.text!, innerWidth) +
        theme.reset + borderBg + borderFg + "│" + theme.reset,
      );
      continue;
    }

    const depth = Math.min(dr.depth ?? 0, MAX_GUIDES);
    const skipped = (dr.depth ?? 0) - depth;
    const activeLevel = destination && dr.folderPath ? dr.folderPath.indexOf(destination, skipped) - skipped : -1;
    const indentWidth = depth * TREE_GUIDE.length;
    if (dr.type === "delimiter") {
      const lead = depth ? "  " + treeIndent(depth, activeLevel, theme.muted) : " ";
      const ruleWidth = innerWidth - (depth ? 2 + indentWidth : 1) - 1;
      rows.push(
        theme.sidebarBg + theme.muted +
        lead + "─".repeat(Math.max(0, ruleWidth)) + " " +
        theme.reset + borderBg + borderFg + "│" + theme.reset,
      );
      continue;
    }

    // Entry row
    const item = dr.item ?? null;
    // A new conversation's draft is current: nothing in the list is, until it is sent.
    const isSelected = (focused || currentConvId !== null) && sameItem(sidebar.selectedItem, item);
    const isVisual = inRange(di);
    const isPendingDelete = deletingRange ? isVisual : sameItem(item, pending);
    const prefix = isSelected ? "▸ " : isVisual ? "│ " : "  ";

    let streamIcon = "";
    let streamIconColor = "";
    let subagentIcon = "";
    let backgroundTaskIcon = "";
    let chronoTaskIcon = "";
    let starIcon = "";
    let emojiIcon = "";
    let rawTitle = "";
    /** A folder row's 📁/📂 (with its space), which rawTitle starts with. */
    let folderGlyph = "";
    let isCurrent = false;
    let itemFg = theme.muted;
    /** A collapsed folder's counted dots: green, blue, yellow (mirrored when right-aligned). */
    let folderDots: { icon: string; color: string }[] = [];
    let notificationsMuted = false;
    let explicitlyMuted = false;
    let unreadMessages = 0;
    let inputs: unknown[] | undefined;

    if (item?.type === "up") {
      rawTitle = "..";
      itemFg = isSelected ? theme.text : theme.muted;
    } else if (item?.type === "folder") {
      const folder = sidebar.folders[dr.folderIdx ?? -1];
      const aggregate = folder ? folderAggregates?.get(folder.id) : null;
      notificationsMuted = folder ? areFolderNotificationsMuted(sidebar, folder.id) : false;
      explicitlyMuted = folder?.muted === true;
      const isOpenTreeFolder = treeView && folder !== undefined && sidebar.expandedFolderIds.has(folder.id);
      const icon = isOpenTreeFolder ? "📂" : "📁";
      folderGlyph = `${icon} `;
      if (isOpenTreeFolder) {
        // An open folder's children are listed right below with their own
        // badges, so its aggregate badges and count would only repeat them.
        rawTitle = `${icon} ${folder.name}/`;
      } else {
        rawTitle = folder ? `${icon} ${folder.name}/ ${aggregate?.count ?? 0}` : `${icon} folder/`;
      }
      // A muted folder (itself or through an ancestor) shows none of its
      // conversations' activity; an open one shows none anyway.
      if (!isOpenTreeFolder && !notificationsMuted) {
        // Count the dots shown on the unmuted child rows.
        const dots = aggregate?.dots ?? { streaming: 0, warning: 0, unread: 0 };
        if (chatView) unreadMessages = aggregate?.unreadMessages ?? 0;
        folderDots = ([["unread", theme.success], ["streaming", theme.accent], ["warning", theme.warning]] as const)
          .filter(([state]) => dots[state] > 0 && (!chatView || state === "streaming"))
          .map(([state, color]) => ({ icon: countedActivityIndicator(ACTIVITY_GLYPH, dots[state]), color }));
        subagentIcon = subagentIndicator(aggregate?.subagentCount ?? 0);
        backgroundTaskIcon = backgroundTaskIndicator(aggregate?.backgroundTaskCount ?? 0);
        chronoTaskIcon = chronoTaskIndicator(aggregate?.chronoTaskCount ?? 0);
      }
      itemFg = isSelected ? theme.text : theme.muted;
    } else if (item?.type === "conversation") {
      const conv = convs[dr.convIdx ?? -1];
      if (!conv) continue;
      explicitlyMuted = conv.muted === true;
      isCurrent = conv.id === currentConvId;
      // Direct sends create pendingAI before IPC. Reflect that local accepted
      // input immediately instead of leaving the sidebar idle while a cold
      // canonical transcript is loaded and durably appended by the daemon.
      const activityContext = sidebarConversationActivityContext(sidebar, conv, { globalIdleConvIds, optimisticStreamingConvId });
      notificationsMuted = activityContext.notificationsMuted;
      // A muted conversation (itself or through a folder) shows no activity:
      // no streaming, waiting or unread dot, no task counts. The bell, star and
      // mark stay; they are the owner's own settings.
      if (!notificationsMuted) {
        if (chatView) unreadMessages = unreadMessageCount(conv);
        const indicator = conversationActivityIndicator(conv, activityContext, chatView);
        streamIcon = indicator.icon;
        streamIconColor = indicator.color;
        const work = conversationWorkCounts(conv);
        subagentIcon = subagentIndicator(work.subagents);
        backgroundTaskIcon = backgroundTaskIndicator(work.commands);
        chronoTaskIcon = chronoTaskIndicator(countChronoTasks(conv.tasks));
      }
      // Compare the actual indicators, so task, queue and inherited mute
      // changes are reflected even if the summary object stayed the same.
      inputs = [
        conv.title, conv.marked, explicitlyMuted, unreadMessages, streamIcon, streamIconColor,
        subagentIcon, backgroundTaskIcon, chronoTaskIcon, placement.conversations,
        depth, activeLevel, isSelected, isVisual, isPendingDelete, isCurrent, theme.name, borderFg,
      ];
      const old = previous?.[i];
      if (old && sameInputs(old.inputs, inputs)) {
        visible[i] = old;
        rows.push(old.payload);
        continue;
      }
      starIcon = conv.marked ? "★ " : "";
      const mark = getMarkFromTitle(conv.title);
      emojiIcon = mark ? mark.emoji + " " : "";
      rawTitle = getSearchableConversationTitle(conv) || "(empty)";
      itemFg = (isSelected || isCurrent) ? theme.text : theme.muted;
    }

    // Activity, task, star and mark icons go before the name, right after it
    // (`📁 work/ 3 ◉ 2◆`, `build ◉ 2◆ ★`), or at the row's right end, mirrored (`★ 2◆ ◉`; one
    // column in from the border, or left of the mute bell and unread badge),
    // per tui.sidebarIndicators.
    const side = item?.type === "folder" ? placement.folders : item?.type === "conversation" ? placement.conversations : "before";
    const iconsWidth = termWidth(streamIcon) + folderDots.reduce((width, dot) => width + termWidth(dot.icon), 0)
      + termWidth(subagentIcon) + termWidth(chronoTaskIcon)
      + termWidth(backgroundTaskIcon) + termWidth(starIcon) + termWidth(emojiIcon);
    const iconsAfter = side === "after" && iconsWidth > 0;
    const iconsRight = side === "right" && iconsWidth > 0;
    // In before mode a folder keeps its 📁 first: `📁 ◷ name/ 1`. Only the name is cut.
    const folderLead = side === "before" && iconsWidth > 0 && folderGlyph && rawTitle.startsWith(folderGlyph) ? folderGlyph : "";
    if (folderLead) rawTitle = rawTitle.slice(folderLead.length);
    const prefixWidth = termWidth(prefix) + indentWidth + termWidth(folderLead) + (iconsAfter || iconsRight ? 0 : iconsWidth);
    // The bell represents this item's durable preference, not the effective
    // notification policy inherited from its folder path. Inherited muting
    // still suppresses the unread indicators above.
    const muteIcon = explicitlyMuted ? " 🔕" : "";
    // Chat view's count sits at the row's right end, as Discord's does, whatever the icons' side.
    const notificationBadge = notificationsMuted ? null : renderNotificationBadge(unreadMessages);
    const suffixWidth = termWidth(muteIcon) + (notificationBadge ? 1 + notificationBadge.width : 0);
    // Right-aligned icons keep the last one's trailing space as the column
    // before the border; the bell and the badge bring their own leading space.
    const trimLastIconSpace = iconsRight && suffixWidth > 0;
    // One column between the name and the icons that follow it.
    const trailingIconsWidth = iconsAfter || iconsRight ? 1 + iconsWidth - (trimLastIconSpace ? 1 : 0) : 0;
    // The name gives way first: icons after a truncated name stay whole.
    const maxTitle = Math.max(0, innerWidth - prefixWidth - trailingIconsWidth - suffixWidth);
    const title = truncateSidebarTitle(rawTitle, maxTitle);
    const bg = isSelected ? theme.sidebarSelBg : isVisual ? theme.sidebarSelBg : theme.sidebarBg;
    const fg = isPendingDelete ? theme.error : itemFg;
    const paddedTitle = iconsAfter ? title : padRightToWidth(title, maxTitle);
    const titleText = isCurrent && !isPendingDelete ? theme.bold + paddedTitle + theme.boldOff : paddedTitle;
    const prefixText = isVisual && !isSelected && !isPendingDelete
      ? theme.muted + prefix + fg
      : prefix;
    const streamIconColored = streamIcon ? streamIconColor + streamIcon + fg : "";
    const subagentIconColored = subagentIcon ? theme.accent + subagentIcon + fg : "";
    const backgroundTaskIconColored = backgroundTaskIcon ? theme.warning + backgroundTaskIcon + fg : "";
    const chronoTaskIconColored = chronoTaskIcon ? theme.success + chronoTaskIcon + fg : "";
    const starIconColored = starIcon ? theme.warning + starIcon + fg : "";
    const emojiIconColored = emojiIcon ? theme.warning + emojiIcon + fg : "";
    const dotsColored = folderDots.map(dot => dot.color + dot.icon + fg);
    const iconsColored = streamIconColored + dotsColored.join("") + subagentIconColored + chronoTaskIconColored
      + backgroundTaskIconColored + starIconColored + emojiIconColored;
    // Right-aligned icons mirror the order, so the activity dot is outermost.
    const mirroredIconsColored = emojiIconColored + starIconColored + backgroundTaskIconColored + chronoTaskIconColored
      + subagentIconColored + [...dotsColored].reverse().join("") + streamIconColored;
    // The last icon's trailing space; only colour escapes follow it.
    const lastIconSpace = mirroredIconsColored.lastIndexOf(" ");
    const body = iconsAfter
      ? titleText + " " + iconsColored + " ".repeat(Math.max(0, maxTitle - termWidth(title)))
      : iconsRight
        ? titleText + " " + (trimLastIconSpace
          ? mirroredIconsColored.slice(0, lastIconSpace) + mirroredIconsColored.slice(lastIconSpace + 1)
          : mirroredIconsColored)
        : folderLead + iconsColored + titleText;

    rows.push(
      theme.reset + bg + fg +
      prefixText + treeIndent(depth, activeLevel, fg) + body +
      muteIcon +
      (notificationBadge ? ` ${notificationBadge.text}` : "") +
      theme.reset + borderBg + borderFg + "│" + theme.reset,
    );
    if (inputs) visible[i] = { inputs, payload: rows[rows.length - 1]! };
  }
  conversationRows.set(sidebar, visible);

  if (sidebar.search?.barOpen) {
    const { line } = getSidebarSearchBarViewport(sidebar.search, innerWidth);
    rows.push(
      line +
      theme.reset + borderBg + borderFg + "│" + theme.reset,
    );
  } else if (sidebar.prompt) {
    const autocompleteRows = getSidebarPromptAutocompleteRows(
      sidebar.prompt,
      innerWidth,
      sidebarPromptAutocompleteVisibleRows(sidebar.prompt, Boolean(sidebar.search?.barOpen), totalRows),
    );
    for (const row of autocompleteRows) {
      rows.push(row + theme.reset + borderBg + borderFg + "│" + theme.reset);
    }
    rows.push(
      getSidebarPromptBar(sidebar.prompt, innerWidth) +
      theme.reset + borderBg + borderFg + "│" + theme.reset,
    );
  }

  if (sidebarUpdateRows(totalRows, sidebar)) {
    // Keep the passive separator muted, but continue the sidebar's focused
    // straight right edge through the separator and status rows.
    const footerBorder = theme.borderUnfocused;
    rows.push(theme.sidebarBg + footerBorder + "─".repeat(innerWidth) + borderBg + borderFg + "│" + theme.reset);
    const status = sidebar.updateStatus!;
    const line = (prefix: string, value: DisplayUpdateStatus) => {
      const color = value === "update_available" || value === "restart_needed" ? theme.accent : theme.muted;
      const content = status.remote !== null
        ? theme.muted + prefix + color + pad(UPDATE_LABELS[value], innerWidth - termWidth(prefix))
        : color + pad(prefix + UPDATE_LABELS[value], innerWidth);
      rows.push(
        theme.sidebarBg + content +
        theme.reset + borderBg + borderFg + "│" + theme.reset,
      );
    };
    if (status.remote !== null) {
      line(" Remote: ", status.remote);
      line(" Local: ", status.local);
    } else {
      line(status.local === "restart_needed" ? " ↻ " : " ↑ ", status.local);
    }
  }

  return rows;
}
