import type { Conversation, StoredMessage } from "./messages";
import type { PersistedUnwindReceipt } from "./json-persistence";
import type { ArrivedMessages } from "./chat-writes";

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
  /** Of the conversation's messages, when they came from a worker. */
  arrived?: ArrivedMessages;
  loadDiagnostics?: {
    cacheHit: boolean; archiveRowsRead: number; archivedBodiesRead?: number; archivedHeadersRead?: number;
    /** The recent part only (load-start.ts), or all rows in use, and then why. */
    loaded?: "short" | "whole"; why?: string;
  };
  /** Where a later load may begin, worked out by one that read everything: to be stored. */
  leftLoadStart?: import("./load-start").LeftLoadStart;
  readRevision?: string;
}

/** A proven point in a window's tail: `position` tail messages in, `historyCount` replay messages, their hash. */
export interface ArchiveHashCursor { position: number; historyCount: number; hash: string }

export interface ConversationInstructionsRead {
  // Empty text clears the editor. A null read means there is no conversation.
  text: string;
  readRevision: string;
}

/** Small questions, most about a chat's stored prompts, answered by the store's method of that name. */
export type StoreQuestion = "hasMessageMetadata" | "hasUserTask" | "completedTaskReply" | "unsplitConversations" | "unfinishedCopies" | "findChatMessage" | "findImage";

export type ConversationLoadRequest =
  | { type: "ask"; requestId: number; question: StoreQuestion; args: unknown[]; path: string }
  | { type: "instructions"; requestId: number; id: string; path: string }
  | { type: "load"; requestId: number; id: string; full: boolean; short: boolean; path: string; readAhead: Int32Array }
  | { type: "prefetch"; requestId: number; id: string; path: string; readAhead: Int32Array }
  | { type: "tools"; requestId: number; id: string; toolCallIds?: readonly string[]; path: string; readAhead: Int32Array }
  | { type: "hash"; requestId: number; window: NonNullable<ConversationLoadResult["window"]>; path: string;
      /** Tail messages from `from` on, or all of them. */
      tail: StoredMessage[]; from?: ArchiveHashCursor }
  /** A piece of a load's rows was taken: send another. */
  | { type: "more"; requestId: number }
  | { type: "release"; handle: string };

/** A load's rows come ahead of its result, in pieces that hold the main thread for about a millisecond each. */
export interface ConversationLoadPiece { requestId: number; piece: { messages: StoredMessage[]; hashes: Array<[number, string]> } }

export type ConversationLoadResponse =
  | { requestId: number; instructions: ConversationInstructionsRead | null; result?: never; hashes?: never; error?: never }
  | { requestId: number; result: ConversationLoadResult | null; hashes?: never; error?: never }
  | { requestId: number; hashes: Array<[number, string]>; result?: never; error?: never }
  /** The worker no longer has the state `from` names: send the whole tail. */
  | { requestId: number; staleCursor: true; hashes?: never; result?: never; error?: never }
  | { requestId: number; error: string; result?: never; hashes?: never; warmed?: never }
  | { requestId: number; outputs: import("./protocol").ToolOutputInfo[] | null; result?: never; hashes?: never; error?: never }
  | { requestId: number; answer: unknown; result?: never; hashes?: never; error?: never }
  | { requestId: number; warmed: boolean; result?: never; hashes?: never; error?: never };
