/**
 * A starting daemon answers clients before it has taken over the turns the one
 * before it left running. A prompt admitted then would open a second Claude
 * Code process for its chat, and the one still at work would be stopped. So
 * whatever starts a turn, or changes or stops one, waits here until recovery is
 * done, and then runs in the order it came: on a chat whose turn goes on it is
 * answered as on any chat at work. Reading and sidebar edits do not wait.
 */

import type { Command } from "./protocol";
import type { ConnectedClient } from "./server";

/** Start, stop or rewrite a turn, or change what a running process was started with. */
const WAITS: ReadonlySet<Command["type"]> = new Set([
  "send_message", "replay_conversation", "compact_conversation", "set_goal", "btw_query", "btw_followup",
  "abort", "background_tool", "stop_task", "unwind_conversation", "trim_conversation",
  "set_model", "set_effort", "set_fast_mode", "set_tool_policy",
  "set_system_instructions", "set_folder_instructions", "set_global_instructions", "save_tool_instructions",
]);
/** The queue keeps its entries itself; these wait only behind a command of their chat that waits. */
const QUEUE_COMMANDS: ReadonlySet<Command["type"]> = new Set(["queue_message", "unqueue_message", "update_queued_message", "move_queued_message"]);
/** All an app client may send: an attach right after a restart is to see the replayed turn, not a conversation that seems idle or missing. */
const APP_PASSES: ReadonlySet<Command["type"]> = new Set(["client_capabilities", "ping", "app_tool_result"]);

/** Inline creates have no declared app, but also use the registry and workspaces being recovered. */
export function isAppCommand(client: ConnectedClient, cmd: Command): boolean {
  return !!client.app || cmd.type === "app_run" || (cmd.type === "new_conversation" && cmd.app !== undefined);
}

export class StartupGate {
  /** Startup recovery is done. */
  recovered = false;
  private readonly recovery = Promise.withResolvers<void>();
  private readonly release = Promise.withResolvers<void>();
  private readonly waiting = new Set<string>();
  private readonly waitingFollowups = new Set<string>();
  private readonly waitingEntries = new Set<string>();

  /** What to wait for before running `cmd`; null when it need not wait. */
  hold(client: ConnectedClient, cmd: Command): Promise<void> | null {
    if (this.recovered) return null;
    if (isAppCommand(client, cmd)) return APP_PASSES.has(cmd.type) ? null : this.recovery.promise;
    const convId = "convId" in cmd && typeof cmd.convId === "string" ? cmd.convId : null;
    // A targeted close can cancel a not-yet-started session. Once a
    // follow-up is waiting, compare the close against the question it
    // targets after the panel has caught up.
    if (cmd.type === "btw_followup") this.waitingFollowups.add(cmd.convId);
    if (cmd.type === "btw_close" && this.waitingFollowups.has(cmd.convId)) return this.release.promise;
    // Queue edits, moves and cancellations can name just the entry. Until its
    // enqueue passes this gate, the handler cannot see it even as arriving.
    const queueId = "queueId" in cmd && typeof cmd.queueId === "string" ? cmd.queueId.trim() : "";
    if (queueId && this.waitingEntries.has(queueId)) return this.release.promise;
    if (!WAITS.has(cmd.type) && !(QUEUE_COMMANDS.has(cmd.type) && convId !== null && this.waiting.has(convId))) return null;
    if (convId !== null) this.waiting.add(convId);
    if (cmd.type === "queue_message" && queueId) this.waitingEntries.add(queueId);
    return this.release.promise;
  }

  /** Run `start` now, or once recovery is done: for turns the daemon starts itself. */
  start<T>(start: () => Promise<T>): Promise<T> {
    return this.recovered ? start() : this.release.promise.then(start);
  }

  open(): void {
    this.recovered = true;
    this.waiting.clear();
    this.waitingFollowups.clear();
    this.waitingEntries.clear();
    this.recovery.resolve();
    this.release.resolve();
  }

  /** The daemon stops before recovery was done: what waits is refused like anything that comes now, and sent again to the next one. App clients reconnect and ask again. */
  stop(): void {
    this.release.resolve();
  }
}
