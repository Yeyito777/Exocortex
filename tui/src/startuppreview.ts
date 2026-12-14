/**
 * A --ssh launch can read the last conversation before it owns a connection.
 * Keep that picture separate from both endpoints. The live load always gets
 * its own history cursors, stream sequence, sidebar cursor and scroll restore.
 */
import { readFileSync, renameSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { cachedOpenEvents } from "./cachedopen";
import { completeInitialConversationBackfill, prepareConversationOpen } from "./conversationscroll";
import { handleEvent, type DaemonActions } from "./events";
import { invalidateFrame } from "./frame";
import { withoutInlineImages } from "./inlineimages";
import type { ConversationSummary } from "./messages";
import type { Event } from "./protocol";
import { render } from "./render";
import { applyRouteViewState, daemonRouteKey, type RouteViewState } from "./startingstate";
import { createInitialState, focusedConversation, type RenderState } from "./state";
import { viewCacheDir, type CachedView, type ViewCache } from "./viewcache";

const summaryPath = (alias: string) => join(viewCacheDir(alias), "last-chat.json");

/** Keep only the focused row, beside its cache and out of the persistent UI preferences. */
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
    writeFileSync(temp, JSON.stringify({ alias, summary }), { mode: 0o600 });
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
    return new StartupPreview(alias, route, view, saved.summary);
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

  constructor(private readonly alias: string, route: RouteViewState, view: CachedView, summary: ConversationSummary) {
    const screen = this.screen;
    screen.sshRemote = { alias, connected: false };
    applyRouteViewState(screen, route);
    screen.sidebar.conversations = [summary];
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
    return this.loaded && !live.sshConnecting && !!focusedConversation(live);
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
    screen.sidebar.updateStatus = live.sidebar.updateStatus;
    return withoutInlineImages(() => render(screen, this.alias));
  }
}
