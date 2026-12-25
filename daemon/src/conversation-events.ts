/**
 * Helpers for broadcasting conversation-related daemon events.
 *
 * Keep the runtime null check here so callers do not accidentally turn a
 * missing conversation into `{ summary: null }`, which violates the IPC
 * protocol and can crash older clients.
 */

import * as convStore from "./conversations";
import { BUFFERED_HISTORY_TURNS, buildHistoryUpdatedEvents, buildStoredHistoryUpdatedEvent } from "./history-pagination";
import { log } from "./log";
import { pageRequest } from "./page-reads";
import type { DaemonServer } from "./server";
import { openWholeDisplay } from "./stored-reads";
import type { StreamingStopReason } from "./protocol";

/**
 * Broadcast a sidebar summary update if the conversation still exists.
 * `ownerTurnFinished` marks the update that ends a turn chain the owner is waiting on;
 * `flags` a message the agent sent him and a turn that ended as his reply (docs/owner-chat.md).
 */
export function broadcastConversationUpdated(
  server: DaemonServer,
  convId: string,
  streamStopReason?: StreamingStopReason,
  ownerTurnFinished = false,
  flags: { ownerMessage?: boolean; ownerReply?: boolean; ownerTurnFailed?: boolean } = {},
): boolean {
  const summary = convStore.getSummary(convId);
  if (!summary) {
    log("warn", `conversation-events: skipped conversation_updated for missing conversation ${convId}`);
    return false;
  }

  server.broadcast({
    type: "conversation_updated",
    summary,
    ...(streamStopReason ? { streamStopReason } : {}),
    ...(ownerTurnFinished ? { ownerTurnFinished: true as const } : {}),
    ...(ownerTurnFinished && flags.ownerTurnFailed ? { ownerTurnFailed: true as const } : {}),
    ...(flags.ownerMessage ? { ownerMessage: true as const } : {}),
    ...(flags.ownerReply ? { ownerReply: true as const } : {}),
  });
  return true;
}

/** Bring what everyone who has the conversation open shows up to date with its stored history. */
export function broadcastConversationHistoryUpdated(server: DaemonServer, convId: string): void {
  void sendNewestHistory(server, convId);
}

/**
 * A subscriber that never asked for pages (such as a CLI following a turn)
 * gets the entire history. Open a worker snapshot per socket so a slow reader
 * doesn't stall another. Check the subscribers and revisions again before
 * sending anything, or leave the normal snapshot fallback to send it once.
 */
async function streamWholeHistories(server: DaemonServer, id: string): Promise<boolean> {
  const legacy = () => server.clientList().filter(client => client.subscriptions.has(id) && !client.capabilities.has("history-pagination"));
  const clients = legacy();
  const reads = await Promise.all(clients.map(() => openWholeDisplay(id).catch(() => null)));
  try {
    const current = legacy();
    if (!current.length) return true;
    if (convStore.saving(id) || current.some(client => !clients.includes(client) || client.sendingRead)) return false;
    const snapshots = reads.map(read => read && convStore.wholeDisplaySnapshot(id, read.head));
    if (snapshots.some(snapshot => !snapshot)) return false;
    for (const [i, client] of clients.entries()) {
      if (!current.includes(client)) continue;
      const event = buildHistoryUpdatedEvents(snapshots[i]!).legacy;
      void server.sendRead(client, event, "entries", reads[i]!);
      reads[i] = null; // The socket owns it now.
    }
    return true;
  } finally {
    for (const read of reads) read?.close();
  }
}

/**
 * The newest turns for everyone who has the conversation open, once its last
 * save is stored. The page reader reads them; a daemon that is stopping reads
 * them here. A turn may be running by then: its live part goes along.
 */
export async function sendNewestHistory(server: DaemonServer, convId: string, stopping = false): Promise<void> {
  if (!server.hasSubscribers(convId)) return;
  try {
    // The last viewer may leave while the save or page read is pending.
    if (!stopping) {
      await convStore.saved(convId).catch(() => {});
      if (!server.hasSubscribers(convId)) return;
    }
    const legacy = server.hasLegacyHistorySubscribers(convId);
    const streamed = legacy && !stopping && convStore.displayIsStored(convId) && await streamWholeHistories(server, convId);
    if (streamed && !server.clientList().some(client => client.subscriptions.has(convId) && client.capabilities.has("history-pagination"))) return;
    const paged = !legacy || streamed;
    let read: convStore.PageRead | null = null;
    if (paged && !stopping) {
      read = await convStore.readPagesAhead({ id: convId, first: pageRequest(BUFFERED_HISTORY_TURNS, undefined) });
      if (!server.hasSubscribers(convId)) return;
    }
    const page = paged ? convStore.getStoredDisplayPage(convId, BUFFERED_HISTORY_TURNS, undefined, undefined, undefined, read ?? undefined) : null;
    if (page) {
      const pending = convStore.getPendingStreamSnapshot(convId);
      const event = buildStoredHistoryUpdatedEvent(page, pending && { blocks: pending.blocks, metadata: pending.metadata, blockOffset: pending.blockOffset });
      server.sendHistoryUpdatedToSubscribers(convId, streamed ? null : event, event);
      return;
    }
    // A client from before pages, or a chat the store does not have as memory has it: all of it.
    const snapshot = convStore.getRenderSnapshot(convId, false);
    if (!snapshot) return;
    const events = buildHistoryUpdatedEvents(snapshot);
    server.sendHistoryUpdatedToSubscribers(convId, streamed ? null : events.legacy, events.paginated);
  } catch (error) {
    log("warn", `conversation-events: sending the newest history of ${convId} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Notify clients after a conversation instruction document changes. */
export function broadcastConversationInstructionsUpdated(server: DaemonServer, convId: string, text: string): void {
  server.broadcast({ type: "system_instructions_updated", convId, text });
  broadcastConversationUpdated(server, convId);
  broadcastConversationHistoryUpdated(server, convId);
}

/**
 * Upsert folder rows on clients with sidebar-state-patch. Older clients get
 * the full sidebar snapshot (MBs with thousands of conversations).
 */
export function broadcastFolderUpserts(server: DaemonServer, folderIds?: ReadonlySet<string>): void {
  const legacy = () => ({ type: "conversation_moved" as const, ...convStore.listSidebarState() });
  if (typeof server.broadcastSidebarStatePatched !== "function") {
    server.broadcast(legacy());
    return;
  }
  const folders = convStore.listFolders().filter(folder => !folderIds || folderIds.has(folder.id));
  server.broadcastSidebarStatePatched({ type: "sidebar_state_patched", folders }, legacy);
}

/** Notify clients after a folder instruction document changes. */
export function broadcastFolderInstructionsUpdated(server: DaemonServer, folderId: string, text: string, reqId?: string): void {
  server.broadcast({ type: "folder_instructions_updated", reqId, folderId, text });
  // Descendant folders inherit effective instructions, so refresh every folder row.
  broadcastFolderUpserts(server);
  for (const convId of convStore.listFolderConversationIds(folderId)) {
    broadcastConversationHistoryUpdated(server, convId);
  }
}
