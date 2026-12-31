import type { ModelId, EffortLevel, ApiMessage, ProviderId, ModelInfo, UsageData, ToolCallBlock, ToolResultBlock, TokenTrackingContext, ImageAttachment, ImageRef, ToolCallPresentation, MessageBilling } from "../messages";
import type { OAuthProfile, StoredTokens } from "../store";
import type { AssistantProviderData } from "./provider-data";
import type { ToolExecutor } from "../agent";
import type { ResolvedAppSandbox } from "../app-sandbox";
import type { OpenAICompactionItem } from "./openai/types";
import type { DeviceCodeAuthPrompt, OpenAILoginMethod, UsageResetOutcome } from "@exocortex/shared/protocol";

export type ServiceTier = "fast" | "ultrafast";

export interface ApiToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
  /** The response ended before the call's input was complete: it must not run. */
  incomplete?: true;
}

export type ContentBlock =
  | { type: "thinking"; text: string; signature: string }
  | { type: "text"; text: string }
  | { type: "tool_call"; id: string; name: string; input: Record<string, unknown>; summary: string; presentation?: ToolCallPresentation }
  | { type: "tool_result"; toolUseId: string; toolName: string; output: string; isError: boolean; images?: ImageRef[] };

export interface StreamResult {
  text: string;
  thinking: string;
  stopReason: string;
  blocks: ContentBlock[];
  toolCalls: ApiToolCall[];
  inputTokens?: number;
  /** Provider-reported prompt-cache hits/reads. */
  cachedInputTokens?: number;
  /** Provider-reported prompt-cache misses/writes. */
  cacheMissInputTokens?: number;
  outputTokens?: number;
  /** Actual provider billing tier when the response reports it. */
  billingServiceTier?: "standard" | ServiceTier;
  /**
   * Token accounting summed over every API call behind this result, for a
   * provider that ran its own agent loop (Claude Code makes one call per tool
   * round). `inputTokens` above stays the latest call's prompt size, which is
   * the context meter's reading. Absent: the result is one request.
   */
  accountedUsage?: AccountedTokenUsage;
  /** Provider-wire output items from this response, used for guarded incremental continuation. */
  responseOutputItems?: unknown[];
  requestDiagnostics?: ModelRequestDiagnostics;
  assistantProviderData?: AssistantProviderData;
  /**
   * Complete replay messages for a provider that ran its own agent loop
   * (tool_use → tool_result → … → final assistant). When present, the agent
   * loop persists these instead of synthesizing one assistant message.
   * Rounds already reported through onProviderRound are not repeated here.
   */
  transcriptMessages?: ApiMessage[];
  /** Opaque provider-native context checkpoints returned by a compaction request. */
  compactionItems?: OpenAICompactionItem[];
  /** Number of compaction output_item.done events observed on the stream. */
  compactionDoneCount?: number;
  /** True only when the provider emitted response.completed (not incomplete). */
  responseCompleted?: boolean;
}

export interface AccountedTokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  cacheMissInputTokens: number;
  outputTokens: number;
  requests: number;
  /**
   * List-price cost the provider priced per request, where the totals alone
   * cannot say it (Claude: cache-write TTLs, per-request long-context rates).
   */
  cost?: AccountedTokenCost;
}

export interface AccountedTokenCost {
  inputUsd: number;
  outputUsd: number;
  /** Input and output tokens the cost covers; the rest had no published rate. */
  pricedInputTokens: number;
  pricedOutputTokens: number;
}

export interface ModelRequestDiagnostics {
  usedIncremental?: boolean;
  previousResponseIdUsed?: boolean;
  incrementalInputItems?: number;
  fullInputItems?: number;
  connectionReused?: boolean;
  fallbackReason?: string | null;
  requestShapeHash?: string;
  inputPrefixHash?: string;
}

export interface StreamRetryMetadata {
  kind?: "transient" | "usage_limit_reset";
  /** Unix epoch milliseconds when retry is expected, if known. */
  resetAt?: number;
  /** The provider retries inside its own turn (Codex): its final usage still includes the rounds already committed. */
  sameTurn?: boolean;
}

export interface StreamCallbacks {
  /** Local submission boundary, not server acknowledgement. Profiling only. */
  onRequestSent?: (transport: "websocket" | "http", bytes: number) => void;
  /** First response.* event per transport attempt (before accumulator work). */
  onFirstResponseEvent?: () => void;
  onText: (chunk: string) => void;
  onThinking: (chunk: string) => void;
  /** Meaningful provider progress that need not be rendered or committed,
   * such as a non-whitespace tool-input delta. Not a transport heartbeat. */
  onActivity?: () => void;
  onBlockStart?: (type: "text" | "thinking") => void;
  /** Replace the current round's live text/thinking blocks with the canonical provider state. */
  onBlocksUpdate?: (blocks: ContentBlock[]) => void;
  onSignature?: (signature: string) => void;
  onToolCall?: (block: ToolCallBlock) => void;
  onToolResult?: (block: ToolResultBlock) => void;
  onHeaders?: (headers: Headers) => void;
  onRetry?: (attempt: number, maxAttempts: number, errorMessage: string, delaySec: number, metadata?: StreamRetryMetadata) => void;
  /**
   * The caller is re-sending a failed request without a retry notice (after a
   * network or usage-limit wait). Discard the failed attempt's uncommitted output.
   * Providers never call this.
   */
  onAttemptDiscarded?: () => void;
  /** Pause/resume stale-stream watchdogs around intentional long retry waits. */
  onRetryWaitStart?: () => void;
  onRetryWaitEnd?: () => void;
  /**
   * A provider that retries inside its own loop without reporting onRetry
   * (Claude Code) hit a request that got no HTTP response. Exocortex checks
   * connectivity and shows the turn as waiting for it while the network is down.
   */
  onNetworkTrouble?: () => void;
  /** The turn runs on API credits instead of the provider's subscription (Claude: api-credits.ts). */
  onBilling?: (billing: MessageBilling) => void;
  /** A provider running its own agent loop finished a tool round; the agent loop commits it like one of its own. */
  onProviderRound?: (round: ProviderRound) => void;
  /**
   * A provider running its own agent loop finished one of its API calls: its
   * output tokens over the time from sending the request to the last token,
   * the same measure the agent loop takes of its own requests.
   */
  onGenerationRate?: (tokensPerSecond: number) => void;
  /**
   * A provider running its own agent loop took these queued inputs (see
   * StreamOptions.queuedInput) into its request: they join the turn here,
   * after the rounds reported so far. Resolves with their user messages.
   */
  onQueuedInput?: (inputs: QueuedInput[]) => Promise<ApiMessage[]>;
  /** A provider managing its own session context (Claude Code) compacted it. */
  onProviderCompaction?: (compaction: ProviderCompaction) => void;
  /** Something the user should see in the transcript, such as the turn moving to another Claude account. */
  /** `route`: set when the notice is about where a Claude turn runs (an account move, API credits). */
  onProviderNotice?: (text: string, route?: import("../protocol").ConversationRouteNotice) => void;
  /** What the provider's own agent told the model mid-turn, in its words (Claude Code's reminders). */
  onProviderReminder?: (text: string) => void;
}

/** A provider-side context compaction, with the provider's own token counts. */
export interface ProviderCompaction {
  trigger: "auto" | "manual";
  preTokens?: number;
  postTokens?: number;
}

/** Input offered to a provider during the active response. */
export interface QueuedInput {
  automation?: import("../messages").UserMessageAutomation;
  /** Only an explicit OpenAI steer may be submitted before a tool call. */
  timing?: "steer" | "next-turn";
  /** The queue entry it is. */
  id: string;
  text: string;
  /** Keep the offered voice markers for storage when the provider took text. */
  originalText?: string;
  images?: ImageAttachment[];
}

/**
 * The turn's queued next-turn messages, for a provider that runs its own
 * agent loop and takes input into it as it goes (Claude Code, at its next
 * tool boundary). A subscribed provider delivers them itself, so the turn
 * does not preempt its request to steer.
 */
export interface QueuedInputSource {
  /** Messages waiting to join the turn, oldest first. */
  pending(): QueuedInput[];
  /** Calls `listener` whenever pending() may have changed. Returns a function that unsubscribes. */
  subscribe(listener: () => void, offers?: QueuedInputOffers): () => void;
}

/**
 * An input sent to the provider can be irrevocable before its receipt reaches
 * the transcript. Apply an edit or strict pullback only on confirmed withdrawal,
 * before the provider can offer the original again. False leaves it untouched.
 */
export interface QueuedInputOffers {
  has(id: string): boolean;
  withdraw?(id: string, change: () => boolean): Promise<boolean>;
}

/**
 * One tool round a provider executed itself (Claude Code runs its own tools):
 * the assistant tool-use message and the tool results that close it.
 */
export interface ProviderRound {
  blocks: ContentBlock[];
  messages: ApiMessage[];
  /** Output tokens generated since the previous round. StreamResult totals still cover the whole request. */
  outputTokens: number;
  /** Context size of the round's API call. */
  inputTokens?: number;
}

export interface StreamToolExecutionResult {
  output: string;
  isError: boolean;
  image?: { mediaType: string; base64: string };
}

export type StreamToolExecutor = (call: ApiToolCall, signal?: AbortSignal) => Promise<StreamToolExecutionResult>;

/**
 * Provider-owned state for one assistant turn.
 *
 * Agent turns can contain multiple provider requests when tools are used
 * (model -> tool calls -> tool results -> model ...). Providers that benefit
 * from keeping transport state alive across those requests can expose a turn
 * session and receive it back via StreamOptions on each round.
 */
export interface ProviderTurnSession {
  close(): void | Promise<void>;
  destroy?(): void | Promise<void>;
  /** Drop stale incremental/transport state after active history is replaced. */
  resetAfterCompaction?(): void | Promise<void>;
}

/**
 * Mutable request budget shared by every transport/semantic attempt belonging
 * to one provider operation. `attempts` counts actual request submissions.
 */
export interface StreamRequestBudget {
  maxAttempts: number;
  attempts: number;
}

/**
 * An app conversation's Claude Code surface (docs/app-api.md). Ordinary
 * conversations have none and run Claude Code as the `claude` CLI would.
 */
export interface ClaudeCodeAppSurface {
  /**
   * none: `system` is the whole system prompt; agent: it is appended to Claude
   * Code's own. Both without settings, CLAUDE.md, memory, skills or user MCP
   * servers. full: as an ordinary conversation.
   */
  base: "none" | "agent" | "full";
  /** Claude Code built-ins to enable; undefined keeps its full set. */
  tools?: string[];
  /** The app's own tools, served by the `app` MCP server. */
  appTools: { name: string; description: string; input_schema: Record<string, unknown> }[];
  /** Ephemeral: no session files and no relay; the process stays until the conversation ends. */
  ephemeral: boolean;
  /** Its tool sandbox, resolved for the turn's working directory (app-sandbox.ts). */
  sandbox?: ResolvedAppSandbox;
}

export interface StreamOptions {
  system?: string;
  /** App conversations under Claude Code: exactly this surface. */
  claudeCodeApp?: ClaudeCodeAppSurface;
  signal?: AbortSignal;
  maxTokens?: number;
  tools?: unknown[];
  effort?: EffortLevel;
  serviceTier?: ServiceTier;
  /** Explicit cyber treatment, independent of model, effort, and service tier. */
  cyberAccessProgram?: "standard" | "daybreak_blue";
  promptCacheKey?: string;
  /** Token-accounting metadata for this request. */
  tracking?: TokenTrackingContext;
  /** Prefer a simple HTTP/SSE request for one-shot, tool-free calls when the provider supports it. */
  preferHttp?: boolean;
  /** How long the answer may send nothing before the request counts as dead, where the provider's usual limit is too short. */
  maxSilenceMs?: number;
  /** Provider-created state shared by all model rounds within one assistant turn. */
  turnSession?: ProviderTurnSession;
  /** Conversation workspace. Providers that run their own agent (Claude Code) execute there. */
  workingDirectory?: string;
  /** The turn's Exocortex tool executor, for providers that run their own agent and expose some Exocortex tools to it. */
  toolExecutor?: ToolExecutor;
  /** The turn's queued next-turn messages, for providers that run their own agent loop. */
  queuedInput?: QueuedInputSource;
  /**
   * The whole history, where the request's messages may begin at a recent one
   * because the provider's own session holds the rest: for when it does not.
   */
  wholeHistory?: (messages: ApiMessage[]) => Promise<ApiMessage[]>;
  /** Request a provider-native context checkpoint instead of an assistant reply. */
  compaction?: boolean;
  /** Shared cap for all native-compaction request submissions and transports. */
  requestBudget?: StreamRequestBudget;
  /** Codex telemetry metadata for a native compaction request. */
  compactionMetadata?: {
    reason: "context_limit" | "model_downshift";
    phase: "pre_turn" | "mid_turn";
  };
  /** Current logical Codex context-window identifier. */
  codexWindowId?: string;
  /** One-way identity of the OpenAI account frozen at turn start. */
  accountScope?: string;
  /** Stable identity shared by all provider rounds in one logical assistant turn. */
  codexTurnId?: string;
  codexTurnStartedAtMs?: number;
}

export interface ProviderStreamMessage {
  (
    messages: ApiMessage[],
    model: ModelId,
    callbacks: StreamCallbacks,
    options?: StreamOptions,
  ): Promise<StreamResult>;
}

export interface LoginResult {
  tokens?: StoredTokens;
  profile: OAuthProfile | null;
}

export interface LoginCallbacks {
  onProgress?: (msg: string) => void;
  onOpenUrl?: (url: string) => boolean | void | Promise<boolean | void>;
  onDeviceCode?: (prompt: DeviceCodeAuthPrompt) => void | Promise<void>;
}

export interface LoginOptions {
  /** Provider-specific secret supplied by the caller. DeepSeek uses this for API-key login. */
  apiKey?: string;
  /** OpenAI OAuth flow. Defaults to browser for backwards compatibility. */
  method?: OpenAILoginMethod;
  /**
   * Reauthentication may replace credentials only for the currently selected
   * account. OpenAI uses this while turns are active so OAuth recovery cannot
   * silently switch their account-scoped replay state.
   */
  requireSameAccount?: boolean;
  /**
   * Sign the current account in again even when its stored session is still
   * valid, e.g. to upgrade it to a hardware-key sign-in. OpenAI only; the
   * replacement must be the same account.
   */
  forceReauth?: boolean;
}

export interface EnsureAuthResult {
  status: "already_authenticated" | "refreshed" | "logged_in";
  email: string | null;
}

export interface ProviderModelSource {
  fallbackModels: ModelInfo[];
  fetch(): Promise<ModelInfo[]>;
}

export interface ProviderAuthAdapter {
  /** Authenticated public access that does not require persisted credentials. */
  publicAccessLabel?: string;
  login(callbacks?: LoginCallbacks | ((msg: string) => void), options?: LoginOptions): Promise<LoginResult>;
  ensureAuthenticated(callbacks?: LoginCallbacks, options?: LoginOptions): Promise<EnsureAuthResult>;
  refreshTokens?: (refreshToken: string) => Promise<unknown>;
  verifyAuth(accessToken: string): Promise<boolean>;
  clearAuth(): boolean;
  hasConfiguredCredentials(): boolean;
}

export interface ProviderUsageAdapter {
  getLastUsage(): UsageData | null;
  refreshUsage(onUpdate: (usage: UsageData | null) => void): void;
  /** Fetch provider-owned usage state that is not available in response headers. */
  refreshRemoteUsage?(): Promise<UsageData | null>;
  /** Consume one earned usage reset, when supported by the provider. */
  consumeReset?(): Promise<{ outcome: UsageResetOutcome; windowsReset: number; remainingResets?: number }>;
  handleUsageHeaders(headers: Headers, onUpdate: (usage: UsageData) => void): void;
  clearUsage(): void;
}

export interface ProviderAdapter {
  id: ProviderId;
  label: string;
  defaultModel: ModelId;
  allowsCustomModels: boolean;
  supportsFastMode: boolean;
  models: ProviderModelSource;
  auth: ProviderAuthAdapter;
  usage: ProviderUsageAdapter;
  streamMessage: ProviderStreamMessage;
  createTurnSession?: () => ProviderTurnSession;
  prewarmConversation?: (promptCacheKey: string) => Promise<void>;
}
