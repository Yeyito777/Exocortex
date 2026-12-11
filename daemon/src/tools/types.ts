/**
 * Tool type definitions.
 *
 * Each tool implements this interface. The registry collects them.
 * Adding a new tool = one file that exports a Tool object.
 */

import type { ProviderId } from "../messages";

export type ToolParallelSafety = "safe" | "exclusive";
export type ToolResourceClass = "filesystem_scan";

// ── Execution context / result ─────────────────────────────────────

/**
 * Daemon-owned implementation behind the native `exo` tool.
 *
 * Keeping this as an injected capability avoids making the generic tool
 * registry import the conversation orchestrator (which itself imports the
 * registry). The daemon handler installs the runtime on every conversation
 * turn; tests and non-conversation callers may omit it.
 */
export interface ExocortexToolRuntime {
  execute(
    input: Record<string, unknown>,
    parentConversationId: string | undefined,
    signal?: AbortSignal,
    /** Remaining nesting budget for the active turn; null/undefined is a root turn. */
    subagentMaxDepth?: number | null,
    /** The caller sent its parent (or a conversation that asked it) a message: record it in its transcript. */
    onAgentMessage?: (text: string, info: import("@exocortex/shared/messages").AgentMessageInfo) => void,
  ): Promise<ToolResult>;
}

/** Result of a detached tool process after it leaves the active task panel. */
export interface BackgroundTaskCompletion {
  taskId: string;
  toolName: string;
  title: string;
  startedAt: number;
  endedAt: number;
  exitCode: number | null;
  signal: string | null;
  outputPath?: string;
  outputError?: string;
  failure?: string;
}

/** Runtime metadata registered once a tool process detaches from its turn. */
export interface BackgroundTaskActivityDetails {
  title: string;
  startedAt: number;
  toolName: string;
  pid: number;
  backgroundedAt: number;
  outputPath?: string;
  cwd?: string;
  /** Stop the exact managed process. The boolean controls the owner notification. */
  /** Return false when the stop signal could not be sent, allowing retries. */
  stop?: (suppressCompletionNotification: boolean) => boolean;
}

export interface ToolExecutionContext {
  /** Provider backing the active conversation, when the tool is run from one. */
  provider?: ProviderId;
  /** Conversation id, if any. Reserved for future tool policies/logging. */
  conversationId?: string;
  /** Exact goal supplied to this turn; lifecycle reports cannot affect its replacement. */
  goalAtTurnStart?: import("../messages").ConversationGoal | null;
  /** Absolute cwd for this execution. Conversation turns always provide their isolated workspace. */
  cwd?: string;
  /** Whether a URL-reading tool may save direct downloads into cwd. Defaults to true. */
  allowDownloads?: boolean;
  /** Remaining native exo nesting budget; null/undefined means a root turn. */
  subagentMaxDepth?: number | null;
  /** Model backing the active conversation, when the tool is run from one. */
  model?: string;
  /** Provider-assigned tool call id for the currently executing tool. */
  toolCallId?: string;
  /**
   * Internal agent-loop capability: this invocation is the only tool call in
   * its provider round, so its result may be completed by a later replay.
   */
  canDeferToolResult?: boolean;
  /** Native current-daemon management and subagent capability. */
  exocortex?: ExocortexToolRuntime;
  /** Report the lifecycle of a detached tool process owned by this conversation. */
  setBackgroundTaskActive?: (
    taskId: string,
    active: boolean,
    details?: BackgroundTaskActivityDetails,
  ) => void;
  /** Report native Chrono waits/sleeps in the focused conversation Tasks UI. */
  setChronoTaskActive?: (
    taskId: string,
    active: boolean,
    details?: Pick<import("@exocortex/shared/messages").ConversationTaskSummary, "title" | "startedAt" | "dueAt" | "chronoMode">,
  ) => void;
  /** Notify the owning conversation when a detached tool process finishes. */
  onBackgroundTaskComplete?: (completion: BackgroundTaskCompletion) => void;
  /** Register the currently executing tool as user-backgroundable. */
  registerBackgrounder?: (backgrounder: ActiveToolBackgrounder | null) => void;
  /**
   * Show a message to the owner (send_user_message). Present in every turn of
   * a conversation that talks to him (owner-chat.ts qualifiesForOwnerChat); a
   * subagent's turn he isn't part of refuses (ownerMaySend).
   */
  sendUserMessage?: (message: OutgoingUserMessage) => Promise<SentUserMessage | UnknownChatTarget | RefusedOwnerMessage>;
  /**
   * Record an exo message this conversation sent its parent (or a conversation
   * that asked it): a display-only agent_message entry after the call.
   */
  addAgentMessage?: (text: string, info: import("@exocortex/shared/messages").AgentMessageInfo, toolCallId?: string) => void;
  /** React to one of the owner's messages (react_to_message); present with sendUserMessage. */
  reactToMessage?: (reaction: OutgoingReaction) => Promise<SentReaction | UnknownChatTarget | RefusedOwnerMessage>;
}

/** reply_to or message_id names no message here. */
export interface UnknownChatTarget {
  unknownTarget: string;
}

/** Nothing was sent: this turn may not talk to the owner (a subagent's turn he isn't part of). */
export interface RefusedOwnerMessage {
  refused: string;
}

export interface OutgoingReaction {
  /** The chat id of his message ([msg:ID]). */
  messageId: string;
  emoji: string;
  toolCallId?: string;
}

// Nothing to report yet: a reaction shows in his chat only.
export type SentReaction = Record<string, never>;

export interface OutgoingUserMessage {
  text: string;
  images: import("../messages").ImageRef[];
  /** The files as the model named them, for the push command. */
  paths: string[];
  /** The call that sent it: the entry goes right after its result. */
  toolCallId?: string;
  /** The chat id of the earlier message it answers (reply_to). */
  replyTo?: string;
}

export interface SentUserMessage {
  route: import("@exocortex/shared/messages").SentMessageRoute;
  /** Its chat id, to reply to later. */
  id: string;
  /** Away with a push command configured, and it failed: why. */
  pushError?: string;
}

export interface ImageData {
  mediaType: string;
  base64: string;
}

export interface ToolResult {
  output: string;
  isError: boolean;
  /** Process exit status when the executor ran a foreground command. */
  exitCode?: number | null;
  /** Internal execution classification used by durable automation retry loops. */
  failureKind?: "infrastructure";
  image?: ImageData;
  /** Images to show the user after the assistant's message (attach tool). Not sent to the model. */
  attachments?: import("../messages").ImageRef[];
  /** Internal control result. No tool_result is emitted until the deferred operation resumes. */
  deferred?: DeferredToolResult;
}

export interface DeferredChronoSleepResult {
  kind: "chrono_sleep";
  sleepId: string;
  startedAt: number;
  dueAt: number;
  durationMs: number;
}

export interface DeferredChronoWaitResult {
  kind: "chrono_wait";
  waitId: string;
  startedAt: number;
  dueAt: number;
  durationMs: number;
}

export type DeferredToolResult = DeferredChronoSleepResult | DeferredChronoWaitResult;

/** Why a running tool call is moved to the background: an explicit request, or a user steer. */
export type ActiveToolBackgroundReason = "manual" | "steer";

export interface ActiveToolBackgrounder {
  toolName: string;
  toolCallId?: string;
  /** Return true when this call was backgrounded by this request. */
  background(reason?: ActiveToolBackgroundReason): boolean;
}

// ── Display data (sent to TUI) ─────────────────────────────────────

export interface ToolSummary {
  label: string;
  detail: string;
}

// ── Tool definition ────────────────────────────────────────────────

export interface Tool {
  /** Unique name matching the API tool_use name. */
  name: string;

  /** Description the model sees in the tool list. */
  description: string;

  /** The description for a conversation on `provider`, when it depends on the provider's state. */
  describe?: (provider?: ProviderId) => string;

  /** JSON Schema for the tool's input parameters. */
  inputSchema: Record<string, unknown>;

  /** Provider-native custom-tool format; execution still receives {input: text}. */
  freeform?: { type: "grammar"; syntax: "lark"; definition: string };

  /** Optional hint: under # Internal tools, or the MCP server instructions under Claude Code. */
  systemHint?: string;

  /** The hint for a conversation on `provider`, when it depends on the provider. */
  hintFor?: (provider?: ProviderId) => string | undefined;

  /** Optional runtime availability gate (auth, platform, env, etc.). */
  isAvailable?: () => boolean;

  /**
   * Whether this tool may run concurrently with adjacent safe tool calls.
   * Defaults to "exclusive" so new or side-effecting tools are conservative.
   */
  parallelSafety?: ToolParallelSafety;
  /** Optional input-aware classification; mutations must remain exclusive. */
  parallelSafetyForInput?: (input: Record<string, unknown>) => ToolParallelSafety;

  /**
   * Default wall-clock deadline for one invocation. `null` explicitly opts out
   * (used by bash, which has its own timeout/backgrounding lifecycle).
   * Unspecified tools receive the registry's conservative fallback deadline.
   */
  defaultTimeoutMs?: number | null;

  /**
   * Wait for cooperative cancellation to settle before returning an abort
   * result. Mutating tools use this when returning early could leave work
   * running after the caller was told it had stopped.
   */
  settleOnAbort?: boolean;

  /** Shared resource pool used to bound expensive calls across conversations. */
  resourceClass?: ToolResourceClass;

  /**
   * Whether the conversation stale-stream watchdog should be paused while this
   * tool runs. Only independently managed long-running tools should opt in.
   */
  watchdogExempt?: boolean;

  /** Display metadata sent to the TUI on connect. */
  display: {
    label: string;   // "Read", "$", "Grep", etc.
    color: string;   // hex color "#82aaff"
  };

  /** Produce a human-readable one-liner from tool input. */
  summarize(input: Record<string, unknown>): ToolSummary;

  /** Execute the tool. Context carries conversation/provider metadata when available. */
  execute(input: Record<string, unknown>, context?: ToolExecutionContext, signal?: AbortSignal): Promise<ToolResult>;
}
