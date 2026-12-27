import type { ImageAttachment } from "../messages";
import type { UserMacro } from "@exocortex/shared/user-macros";

// Minimal interface so event handling doesn't depend on DaemonClient.
export interface DaemonActions {
  subscribe(convId: string): void;
  /** Refresh the open conversation if a peer replaced an entry split across pages. */
  loadConversation?(convId: string, turns: number, viewport: import("../protocol").HistoryViewport): string;
  unsubscribe(convId: string): void;
  hasUnresolvedCreation?(convId: string): boolean;
  hasUnresolvedSend?(convId: string, startedAt: number): boolean;
  sendMessage(convId: string, text: string, startedAt: number, images?: ImageAttachment[]): void;
  /** Re-queues a direct send that lost the race to a daemon-started turn. */
  queueMessage?(convId: string, text: string, timing: "message-end", images: ImageAttachment[] | undefined, options: { queueId: string }): void;
  setSystemInstructions(convId: string, text: string): string | void;
  /** /instructions: loads and saves that wait for a check after reconnecting (see instructions/store). */
  readonly connected?: boolean;
  loadInstructions?(convId: string | null, folderId: string | null): string;
  setFolderInstructions?(folderId: string, text: string): string;
  setGlobalInstructions?(text: string, expectedText?: string): string;
  /** /macro: changes the store confirms in the background (see usermacros/store). */
  saveUserMacro?(macro: UserMacro, create: boolean): string | null;
  deleteUserMacro?(name: string): string | null;
  /** The resources breakdown's watch; returns the request id (see resourcespanel). */
  resourcesBreakdown?(watch: boolean): string;
  /** Accounts screen snapshots; returns the request id (see accountsscreen). */
  accounts?(options: { watch?: boolean; convId?: string | null }): string;
  /** Returns the request id when the transport assigns one. */
  loadToolOutputs(convId: string, toolCallIds?: string[]): string | void;
  /** Content of elided history blocks; returns the request id. Optional for test doubles. */
  loadDisplayBlocks?(convId: string, ranges: Array<{ entry: number; start: number; end: number }>, maxBytes?: number, folded?: boolean): string | void;
}
