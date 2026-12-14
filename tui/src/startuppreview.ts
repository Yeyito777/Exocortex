/**
 * A --ssh launch can read the last conversation before it owns a connection.
 * Keep that picture separate from both endpoints. The live load always gets
 * its own history cursors, stream sequence, sidebar cursor and scroll restore.
 */
import { readFileSync, renameSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { sidebarFirstPageConversationIds, sidebarFolderConversationCounts } from "@exocortex/shared/sidebar-first-page";
import { cachedOpenEvents } from "./cachedopen";
import { completeInitialConversationBackfill, prepareConversationOpen } from "./conversationscroll";
import { handleEvent, type DaemonActions } from "./events";
import { invalidateFrame } from "./frame";
import { withoutInlineImages } from "./inlineimages";
import type { ConversationSummary, FolderSummary, UsageData } from "./messages";
import { focusConversationById } from "./sidebar";
import type { Event } from "./protocol";
import { render } from "./render";
import { applyRouteViewState, daemonRouteKey, type RouteViewState } from "./startingstate";
import { createInitialState, focusedConversation, type RenderState } from "./state";
import { viewCacheDir, type CachedView, type ViewCache } from "./viewcache";

const summaryPath = (alias: string) => join(viewCacheDir(alias), "last-chat.json");

interface StartupSidebar {
  conversations: ConversationSummary[];
  folders: FolderSummary[];
  folderConversationCounts: Record<string, number>;
}

/** Use the same window as the incremental bootstrap. A full list can be several MB. */
function startupSidebar({ sidebar, rows }: RenderState, focusedId: string): StartupSidebar | undefined {
  if (!sidebar.listLoaded) return undefined;
  const { conversations, folders, folderView, currentFolderId, expandedFolderIds, scrollOffset, selectedItem } = sidebar;
  const ids = new Set(sidebarFirstPageConversationIds(conversations, folders, {
    folderView, currentFolderId, expandedFolderIds: [...expandedFolderIds], scrollOffset, rows, conversationIds: [],
  }));
  if (selectedItem?.type === "conversation") ids.add(selectedItem.id);
  ids.delete(focusedId); // saved separately with the chat
  return {
    conversations: conversations.filter(c => ids.has(c.id)).map(
      ({ tasks, integrations, goal, ...row }) => row,
    ),
    folders: folders.map(({ effectiveInstructions, ...folder }) => folder),
    folderConversationCounts: sidebar.partial?.folderConversationCounts ?? sidebarFolderConversationCounts(conversations, folders),
  };
}

/** Only the meter windows shown in the footer. Never persist account or billing details. */
function startupMeters(state: RenderState, provider: ConversationSummary["provider"]): UsageData | undefined {
  const usage = state.usageByProvider[provider];
  if (!state.authByProvider[provider] || !usage || (!usage.fiveHour && !usage.sevenDay)) return undefined;
  const { fiveHour, sevenDay, capacity, fiveHourCapacity, noFiveHourLimit, fable, fableCapacity } = usage;
  return { fiveHour, sevenDay, capacity, fiveHourCapacity, noFiveHourLimit, fable, fableCapacity };
}

/** Keep the last view beside its chat cache, outside persistent preferences. */
export function saveStartupSummary(route: string, state: RenderState): void {
  const alias = state.sshRemote?.alias;
  if (!alias || daemonRouteKey(alias) !== route) return;
  const summary = focusedConversation(state);
  const path = summaryPath(alias);
  const temp = `${path}.${process.pid}`;
  try {
    if (!summary) {
      if (state.sidebar.listLoaded && !state.sidebar.partial) rmSync(path, { force: true });
      return;
    }
    mkdirSync(viewCacheDir(alias), { recursive: true, mode: 0o700 });
    const sidebar = startupSidebar(state, summary.id);
    const meters = startupMeters(state, summary.provider);
    writeFileSync(temp, JSON.stringify({ alias, summary, sidebar, meters }), { mode: 0o600 });
    renameSync(temp, path);
  } catch {
    try { rmSync(temp, { force: true }); } catch { /* optional cache */ }
  }
}

export function loadStartupPreview(alias: string, route: RouteViewState | undefined, cache: ViewCache, folded: boolean): StartupPreview | null {
  const id = route?.focusedConversationId;
  if (!id || cache.store.dir !== viewCacheDir(alias)) return null;
  try {
    const saved = JSON.parse(readFileSync(summaryPath(alias), "utf8"));
    if (saved.alias !== alias || saved.summary?.id !== id || typeof saved.summary.title !== "string") return null;
    const view = cache.view(id, folded);
    if (!view || (view.backfill && view.backfill.convId !== id)) return null;
    return new StartupPreview(alias, route, view, saved.summary, saved.sidebar, saved.meters);
  } catch {
    return null;
  }
}

const offline: DaemonActions = {
  subscribe() {}, unsubscribe() {}, sendMessage() {}, setSystemInstructions() {}, loadToolOutputs() {},
};

export class StartupPreview {
  private readonly screen = createInitialState();
  private loaded = false;
  private readonly needsSidebar: boolean;

  constructor(
    private readonly alias: string, route: RouteViewState, view: CachedView, summary: ConversationSummary,
    sidebar?: StartupSidebar, meters?: UsageData,
  ) {
    const screen = this.screen;
    screen.sshRemote = { alias, connected: false };
    screen.sidebar.open = !!route.sidebarCursor;
    applyRouteViewState(screen, route);
    this.needsSidebar = !sidebar;
    if (sidebar) {
      screen.sidebar.folders = sidebar.folders;
      screen.sidebar.conversations = [summary, ...sidebar.conversations];
      screen.sidebar.partial = { folderConversationCounts: sidebar.folderConversationCounts };
    } else {
      // A pre-upgrade cache only knows the active chat. An orphan folder ID
      // would leave that single row invisible in the tree.
      screen.sidebar.conversations = [{ ...summary, folderId: null }];
      screen.sidebar.currentFolderId = null;
    }
    if (!sidebar || !screen.sidebar.selectedItem) focusConversationById(screen.sidebar, summary.id);
    if (meters) {
      screen.authByProvider[summary.provider] = true;
      screen.usageByProvider[summary.provider] = meters;
    }
    prepareConversationOpen(screen, view.convId);
    const { loaded, backfill, catchup } = cachedOpenEvents(view, "preview", summary);
    handleEvent(loaded, screen, offline);
    if (catchup) handleEvent(catchup, screen, offline);
    if (backfill) {
      screen.historyLoadingOlder = true;
      screen.historyLoadingRequestId = backfill.reqId!;
      handleEvent(backfill, screen, offline);
    }
    // A missing anchor cannot be paged in offline. The live open still has it.
    completeInitialConversationBackfill(screen, view.convId, true);
  }

  /** Called after accepted events only. The local bootstrap cannot settle a remote view. */
  finished(event: Event, activeRoute: string, live: RenderState): boolean {
    if (event.type === "ssh_status") {
      if (event.state === "failed") return true;
      if (event.state === "connected" && !event.silent && (!event.switched || event.alias !== this.alias)) return true;
    }
    if (activeRoute !== daemonRouteKey(this.alias)) return false;
    if (live.convId !== this.screen.convId) return true; // deleted, or the route changed
    if (event.type === "conversation_loaded" && event.convId === live.convId) this.loaded = true;
    // The summary determines owner-chat filtering. A partial sidebar can precede it.
    if (!this.loaded || live.sshConnecting || !focusedConversation(live)) return false;
    // Upgrade a single-chat cache once, so a second window gets its sidebar
    // without needing to close the first window.
    if (this.needsSidebar && live.sidebar.listLoaded) saveStartupSummary(activeRoute, live);
    return true;
  }

  paint(live: RenderState): boolean {
    const screen = this.screen;
    if (screen.rows !== live.rows || screen.cols !== live.cols) invalidateFrame(screen);
    screen.rows = live.rows;
    screen.cols = live.cols;
    // The first real sidebar can arrive ahead of history. renderSidebar adjusts
    // scrollOffset, so keep its writes off the saved/live cursor.
    if (live.sshRemote?.alias === this.alias && live.sidebar.listLoaded
        && live.convId === screen.convId && focusedConversation(live)) {
      screen.sidebar = { ...live.sidebar };
    }
    screen.sidebar.open = live.sidebar.open;
    screen.panelFocus = live.panelFocus;
    const status = live.sidebar.updateStatus;
    // The local daemon can answer first. Keep the two endpoints labelled.
    screen.sidebar.updateStatus = status && { local: status.local, remote: status.remote ?? "checking" };
    return withoutInlineImages(() => render(screen, this.alias));
  }
}
