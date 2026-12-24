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
 * The newest turns for everyone who has the conversation open, once its last
 * save is stored. The page reader reads them; a daemon that is stopping reads
 * them here. A turn may be running by then: its live part goes along.
 */
export async function sendNewestHistory(server: DaemonServer, convId: string, stopping = false): Promise<void> {
  if (!server.hasSubscribers(convId)) return;
  try {
    if (!stopping) await convStore.saved(convId).catch(() => {});
    const paged = !server.hasLegacyHistorySubscribers(convId);
    const read = paged && !stopping ? await convStore.readPagesAhead({ id: convId, first: pageRequest(BUFFERED_HISTORY_TURNS, undefined) }) : null;
    const page = paged ? convStore.getStoredDisplayPage(convId, BUFFERED_HISTORY_TURNS, undefined, undefined, undefined, read ?? undefined) : null;
    if (page) {
      const pending = convStore.getPendingStreamSnapshot(convId);
      const event = buildStoredHistoryUpdatedEvent(page, pending && { blocks: pending.blocks, metadata: pending.metadata, blockOffset: pending.blockOffset });
      server.sendHistoryUpdatedToSubscribers(convId, event, event);
      return;
    }
    // A client from before pages, or a chat the store does not have as memory has it: all of it.
    const snapshot = convStore.getRenderSnapshot(convId, false);
    if (!snapshot) return;
    const events = buildHistoryUpdatedEvents(snapshot);
    server.sendHistoryUpdatedToSubscribers(convId, events.legacy, events.paginated);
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
