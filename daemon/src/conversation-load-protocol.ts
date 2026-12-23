import type { Conversation, StoredMessage } from "./messages";
import type { PersistedUnwindReceipt } from "./json-persistence";

export interface ConversationLoadResult {
  conversation: Conversation;
  generation: number;
  receipt: PersistedUnwindReceipt | null;
  archivedTitleContext?: string[];
  validatedActiveContext?: boolean;
  window?: {
    handle: string;
    conversationId: string;
    prefixHash: string;
    path: string;
    archivedBytes: number;
    prefixSequence: number;
    prefixHistoryCount: number;
    hashAnchor?: import("./checkpoint-tail-integrity").CheckpointHashAnchor;
    sparse?: import("./conversation-window").ArchiveWindow["sparse"];
  };
  hashes: Array<[number, string]>;
  loadDiagnostics?: { cacheHit: boolean; archiveRowsRead: number; archivedBodiesRead?: number; archivedHeadersRead?: number };
  readRevision?: string;
}

export interface ConversationInstructionsRead {
  // Empty text clears the editor. A null read means there is no conversation.
  text: string;
  readRevision: string;
}

export type ConversationLoadRequest =
  | { type: "instructions"; requestId: number; id: string; path: string }
  | { type: "load"; requestId: number; id: string; full: boolean; path: string }
  | { type: "prefetch"; requestId: number; id: string; path: string }
  | { type: "tools"; requestId: number; id: string; toolCallIds?: readonly string[]; path: string }
  | { type: "hash"; requestId: number; window: NonNullable<ConversationLoadResult["window"]>; path: string; tail: StoredMessage[] }
  /** A piece of a load's rows was taken: send another. */
  | { type: "more"; requestId: number }
  | { type: "release"; handle: string };

/** A load's rows come ahead of its result, in pieces that hold the main thread for about a millisecond each. */
export interface ConversationLoadPiece { requestId: number; piece: { messages: StoredMessage[]; hashes: Array<[number, string]> } }

export type ConversationLoadResponse =
  | { requestId: number; instructions: ConversationInstructionsRead | null; result?: never; hashes?: never; error?: never }
  | { requestId: number; result: ConversationLoadResult | null; hashes?: never; error?: never }
  | { requestId: number; hashes: Array<[number, string]>; result?: never; error?: never }
  | { requestId: number; error: string; result?: never; hashes?: never; warmed?: never }
  | { requestId: number; outputs: import("./protocol").ToolOutputInfo[] | null; result?: never; hashes?: never; error?: never }
  | { requestId: number; warmed: boolean; result?: never; hashes?: never; error?: never };
