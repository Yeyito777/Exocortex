/**
 * Translate Claude Code SDK messages into Exocortex stream callbacks and a
 * StreamResult.
 *
 * Claude Code runs the whole agent loop (its own tools included), so one
 * Exocortex provider request spans many Anthropic API calls. Live deltas come
 * from `stream_event` partials; the canonical record comes from the complete
 * `assistant` / tool-result `user` messages, which are kept as a normal
 * tool_use → tool_result message sequence.
 *
 * Each tool round is handed to the agent loop (onProviderRound) as soon as its
 * last result arrives, so Exocortex persists it mid-turn like its own rounds.
 * The round's tool-result message carries the Claude Code resume point, so an
 * interrupted turn resumes the session after its last committed round.
 */

import { log } from "../../log";
import type { ApiContentBlock, ApiMessage, ImageRef } from "../../messages";
import { claudeCodeResultText, exocortexToolName, summarizeClaudeCodeTool } from "../../tools/claude-code";
import { resolveToolCallPresentationFromCache } from "../../helper-tool-manifest";
import { chronoCallPresentation } from "../../tools/chrono";
import { AuthError, NonRetryableProviderError } from "../errors";
import { isUsageLimitError } from "../../usage-limit-wait";
import { ApiCreditExhaustedError, isApiCreditRefusalText } from "./api-credits";
import type { AccountedTokenCost, ContentBlock, ProviderRound, StreamCallbacks, StreamResult } from "../types";
import { claudeRequestCostUsd, type ClaudeRequestUsage } from "@exocortex/shared/token-pricing";
import { REPLAYED_FIELD } from "./relay-protocol";
import { takeHostToolAttachments } from "./host-tool-attachments";
import type { AnthropicAssistantProviderData } from "./types";
import { CLAUDE_ACCOUNT_HEADER, CLAUDE_FABLE_TURN_HEADER, CLAUDE_RATE_LIMIT_HEADER, isFableScopedLimit } from "./usage";
import { MAIN_ACCOUNT_ID } from "./accounts";

type SdkRecord = Record<string, unknown>;

/**
 * Claude Code moved the turn onto paid extra usage: the account's subscription
 * is at a limit. Exocortex stops the request and the turn runs again like at
 * any usage limit: on another account, on API credits, or after the reset (the
 * rate limit event has already kept the account out of routing). `resetAt`:
 * when the limit resets (ms), if said.
 */
export class ClaudeOverageError extends Error {
  override readonly name = "ClaudeOverageError";
  constructor(message: string, readonly resetAt: number | null = null) {
    super(message);
  }
}

/**
 * A Fable turn was refused for lack of Fable allowance (or was about to draw
 * on paid extra usage for it). A usage limit of Fable's alone: the turn is
 * retried, and routing gives it an account that has allowance or the
 * fallback model (account-pool.ts). `resetAt`: when the allowance resets (ms), if said.
 */
export class ClaudeFableLimitError extends Error {
  override readonly name = "ClaudeFableLimitError";
  constructor(message: string, readonly resetAt: number | null = null) {
    super(message);
  }
}

/**
 * The account's organization refuses its Claude subscription altogether: the
 * subscription is paused or lapsed (a declined renewal), or access to Claude
 * Code is switched off. Not a usage limit and not a failed login: the login
 * still works, every request is refused. Routing keeps the account out for a
 * while and the turn is retried on another account or API credits
 * (account-pool.ts). `kind`: Claude Code's error kind, when it said one.
 */
export class ClaudeSubscriptionBlockedError extends Error {
  override readonly name = "ClaudeSubscriptionBlockedError";
  constructor(message: string, readonly kind: string | null = null) {
    super(message);
  }
}

/**
 * Claude Code's error kinds (an assistant message's `error`) for an account
 * whose subscription its organization refuses. Claude Code 2.1.339 tags the
 * 403 `permission_error` / `oauth_not_allowed_for_organization` ("Your
 * organization has disabled Claude subscription access for Claude Code") as
 * `oauth_org_not_allowed`, seen live on 2026-12-08 after a declined renewal
 * paused the subscription; `account_on_hold` is its kind for an account put on hold.
 */
const SUBSCRIPTION_BLOCK_ERROR_KINDS = new Set(["oauth_org_not_allowed", "account_on_hold"]);
/** The same refusals by their text, for a result that carries no kind. */
const SUBSCRIPTION_BLOCK_TEXT = /disabled Claude subscription access|oauth_not_allowed_for_organization|\bsubscription (?:access )?(?:has been |is |was )?(?:paused|suspended|disabled|on hold)\b|\baccount (?:is |has been )?on hold\b/i;

/** Whether an error's text (Claude Code's, or an API error body) says the account's subscription is refused. */
export function isSubscriptionBlockedText(text: string): boolean {
  return SUBSCRIPTION_BLOCK_TEXT.test(text);
}

/** Claude Code's error kinds (an assistant message's `api_error`) for a model that needs usage credits the account does not give it. */
const USAGE_CREDIT_ERROR_KINDS = new Set(["model_requires_usage_credits", "consent_unanswered", "no_allowed_fallback", "model_substitution_disabled"]);
/**
 * Their texts ("Fable 5.2 requires usage credits", "You're out of usage
 * credits", "… now uses usage credits") and the limit's own name ("You've
 * reached your Fable limit"). Not "Usage credits required for 1M context",
 * which is about the context window, whatever the model.
 */
const FABLE_LIMIT_TEXT = /\bfable limit\b|\b(?:requires|uses|out of) usage credits\b/i;
/** Raw signals logged, so the first real one shows its shape; a retry loop would not flood the log. */
let fableLimitLogsLeft = 20;

function logFableLimit(what: string, raw: unknown): void {
  if (fableLimitLogsLeft <= 0) return;
  fableLimitLogsLeft -= 1;
  let shown: string;
  try { shown = JSON.stringify(raw); } catch { shown = String(raw); }
  log("warn", `anthropic: Fable allowance signal (${what}): ${shown.slice(0, 2000)}`);
}

/** How an app conversation's own tool call is recorded (docs/app-api.md). */
export type ClaudeAppToolCallView = (name: string, input: Record<string, unknown>) => { summary: string; presentation: import("../../messages").ToolCallPresentation } | undefined;

interface HostReply { output: string; isError: boolean; attachments?: ImageRef[] }

export interface ClaudeStreamState {
  callbacks: StreamCallbacks;
  cwd: string;
  /** App conversations: their own tools (the `app` MCP server) are recorded under their bare name, shown this way. */
  appToolCall?: ClaudeAppToolCallView;
  /** Claude account (accounts.ts) the process runs on; null for `main`. */
  account: string | null;
  /** The process runs on API credits (api-credits.ts), not the account's subscription. */
  apiCredit: boolean;
  /** The turn runs a Fable model on the subscription: its refusals may be the Fable allowance's alone. */
  fableTurn: boolean;
  /** A sign that the turn ran out of Fable allowance, seen before its result: when the allowance resets (ms), if said. */
  fableLimit: { resetAt: number | null } | null;
  /** A plan limit refused the turn: its error is the account's, whatever its wording says of usage credits. */
  planLimited: boolean;
  /** The account's subscription was refused outright (ClaudeSubscriptionBlockedError), seen before the result. */
  subscriptionBlock?: { kind: string | null; text: string } | null;
  /** UUID of the initial prompt, or null for a turn Claude Code started itself. */
  promptUuid: string | null;
  /** UUIDs of queued inputs in the order Claude Code took them in. */
  inputUuids: string[];
  /** Blocks and messages not yet committed as a round. */
  blocks: ContentBlock[];
  messages: ApiMessage[];
  /** SDK assistant payloads already delivered, including committed rounds. */
  assistantUuids: Set<string>;
  /** Deltas not yet confirmed by an SDK assistant payload. */
  pendingText: string;
  pendingThinking: string;
  toolNames: Map<string, string>;
  /** Titles of Claude Code's tasks and agents by id, shared with its process's later turns. */
  taskTitles: Map<string, string>;
  /** Descriptions of this turn's Agent calls by tool use id, to title the agents they start. */
  agentCalls: Map<string, string>;
  /** Tool calls of the current round still waiting for a result. */
  openToolUses: Set<string>;
  /** API message id shared by the SDK's separate blocks of one tool round. */
  toolMessageId?: string;
  /** Usage before the next API request, if a tool echo is still outstanding. */
  toolBoundary?: { inputTokens?: number; outputTokens: number };
  /** Possible start of an answer while the SDK still owes a tool result. */
  toolAnswer?: { blockStart: number; contentStart: number; uuid?: string };
  /** Local replies until their SDK tool_result arrives or the turn is interrupted. */
  hostResults: Map<string, HostReply>;
  /** MCP can return before the SDK reader reaches the corresponding tool_use. */
  earlyHostResults?: Map<string, HostReply & { toolName: string }>;
  /** Output tokens already reported with committed rounds. */
  committedOutputTokens: number;
  now: () => number;
  /** When Claude Code last reported sending an API request. */
  requestedAt: number | null;
  /** When the main-thread API call now streaming was requested; null between calls. */
  callStartedAt: number | null;
  /** The call hit an API retry; like the agent loop's retried requests, it is not timed. */
  callRetried: boolean;
  /** The API message whose unconfirmed deltas are live across a retry. */
  streamingMessage?: { id: string; retrying?: boolean };
  sessionId: string | null;
  lastChainUuid: string | null;
  /** Context size of the latest API call (prompt incl. cache reads/writes). */
  inputTokens?: number;
  cachedInputTokens?: number;
  cacheMissInputTokens?: number;
  /** Input summed over every main-thread API call of the turn, for token accounting. */
  accounted: { inputTokens: number; cachedInputTokens: number; cacheMissInputTokens: number; requests: number };
  /** The turn's model, for pricing calls whose message_start does not name one. */
  model: string | null;
  /** The main-thread API call now streaming, priced once its output is final. */
  openCall: OpenClaudeCall | null;
  /** List-price cost of the turn's finished calls. */
  cost: AccountedTokenCost;
  outputTokens: number;
  /** Output tokens of the API call currently streaming. */
  currentCallOutputTokens: number;
  /** A thinking block opened but has not produced text yet (summaries can be empty). */
  thinkingStartPending: boolean;
  done: boolean;
  stopReason: string;
}

interface OpenClaudeCall {
  model: string | null;
  usage: ClaudeRequestUsage;
  /** The cache writes' 5-minute/1-hour split was reported. */
  writeSplitKnown: boolean;
  speed: "standard" | "fast";
  /** `inference_geo: "us"` bills every category at 1.1×. */
  usOnly: boolean;
}

/** Published 1.1× for US-only inference (platform.claude.com/docs/en/about-claude/pricing, 2026-11-27). */
const US_INFERENCE_MULTIPLIER = 1.1;

function noteCallUsage(call: OpenClaudeCall, usage: SdkRecord): void {
  const split = asRecord(usage.cache_creation);
  if (split) {
    const writes = call.usage.cacheWrite5mTokens + call.usage.cacheWrite1hTokens;
    const oneHour = Math.min(writes, num(split.ephemeral_1h_input_tokens));
    call.usage.cacheWrite1hTokens = oneHour;
    call.usage.cacheWrite5mTokens = writes - oneHour;
    call.writeSplitKnown = true;
  }
  if (usage.speed === "fast") call.speed = "fast";
  if (usage.inference_geo === "us") call.usOnly = true;
}

/** Price the call that just finished at Claude API list rates; a call without a published rate adds tokens to neither side. */
function settleCallCost(state: ClaudeStreamState): void {
  const call = state.openCall;
  state.openCall = null;
  if (!call?.model) return;
  const cost = claudeRequestCostUsd(call.model, call.usage, call.speed);
  if (!cost) return;
  const multiplier = call.usOnly ? US_INFERENCE_MULTIPLIER : 1;
  const writes = call.usage.cacheWrite5mTokens + call.usage.cacheWrite1hTokens;
  if (call.writeSplitKnown || writes === 0) {
    state.cost.inputUsd += cost.inputUsd * multiplier;
    state.cost.pricedInputTokens += call.usage.inputTokens + call.usage.cacheReadTokens + writes;
  }
  state.cost.outputUsd += cost.outputUsd * multiplier;
  state.cost.pricedOutputTokens += call.usage.outputTokens;
}

export function createClaudeStreamState(
  callbacks: StreamCallbacks,
  cwd: string,
  promptUuid: string | null = null,
  now: () => number = () => performance.now(),
): ClaudeStreamState {
  return {
    callbacks,
    cwd,
    account: null,
    apiCredit: false,
    fableTurn: false,
    fableLimit: null,
    planLimited: false,
    subscriptionBlock: null,
    promptUuid,
    inputUuids: [],
    blocks: [],
    messages: [],
    assistantUuids: new Set(),
    pendingText: "",
    pendingThinking: "",
    toolNames: new Map(),
    taskTitles: new Map(),
    agentCalls: new Map(),
    openToolUses: new Set(),
    hostResults: new Map(),
    committedOutputTokens: 0,
    now,
    requestedAt: null,
    callStartedAt: null,
    callRetried: false,
    sessionId: null,
    lastChainUuid: null,
    outputTokens: 0,
    accounted: { inputTokens: 0, cachedInputTokens: 0, cacheMissInputTokens: 0, requests: 0 },
    model: null,
    openCall: null,
    cost: { inputUsd: 0, outputUsd: 0, pricedInputTokens: 0, pricedOutputTokens: 0 },
    currentCallOutputTokens: 0,
    thinkingStartPending: false,
    done: false,
    stopReason: "",
  };
}

function asRecord(value: unknown): SdkRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as SdkRecord : null;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content == null ? "" : JSON.stringify(content);
  return content
    .map((part) => {
      const record = asRecord(part);
      if (record?.type === "text") return str(record.text) ?? "";
      if (record?.type === "image") return "[image]";
      // ToolSearch answers with the tools it loaded.
      if (record?.type === "tool_reference" && str(record.tool_name)) return `Loaded ${record.tool_name}`;
      return JSON.stringify(part);
    })
    .join("\n");
}

/** Append to the canonical message list, merging consecutive same-role messages. */
function pushMessageContent(state: ClaudeStreamState, role: ApiMessage["role"], block: ApiContentBlock): void {
  const last = state.messages[state.messages.length - 1];
  if (last && last.role === role && Array.isArray(last.content)) {
    last.content.push(block);
  } else {
    state.messages.push({ role, content: [block] });
  }
}

/** The next API call can be visible either in message_start or only in
 * an assistant payload with a distinct id. Its tool echoes may still lag. */
function noteNextCall(state: ClaudeStreamState): void {
  commitFinishedHostRound(state);
  if (state.openToolUses.size && !state.toolBoundary) {
    state.toolAnswer = undefined;
    state.toolBoundary = { inputTokens: state.inputTokens, outputTokens: state.outputTokens };
  }
}

function handleStreamEvent(state: ClaudeStreamState, event: SdkRecord): void {
  const cb = state.callbacks;
  switch (event.type) {
    case "message_start": {
      settleCallCost(state);
      const message = asRecord(event.message);
      const id = str(message?.id);
      if (state.streamingMessage?.id !== id) {
        // Keep the tail for EOF until a different main-thread request
        // actually starts. Confirmed assistant blocks survive the retry.
        if (id && state.streamingMessage?.retrying && (state.pendingText || state.pendingThinking)) {
          state.pendingText = "";
          state.pendingThinking = "";
          state.thinkingStartPending = false;
          syncLiveTail(state);
        }
        state.streamingMessage = id ? { id } : undefined;
      }
      if (!state.toolMessageId || state.toolMessageId !== id) noteNextCall(state);
      const usage = asRecord(message?.usage);
      if (usage) {
        const fresh = num(usage.input_tokens);
        const cacheRead = num(usage.cache_read_input_tokens);
        const cacheWrite = num(usage.cache_creation_input_tokens);
        state.inputTokens = fresh + cacheRead + cacheWrite;
        state.cachedInputTokens = cacheRead;
        state.cacheMissInputTokens = fresh + cacheWrite;
        state.accounted.inputTokens += state.inputTokens;
        state.accounted.cachedInputTokens += cacheRead;
        // Token stats keep cache writes as misses; fresh input is the
        // residual, which they record as ordinary (no-cache) input.
        state.accounted.cacheMissInputTokens += cacheWrite;
        state.accounted.requests += 1;
        state.openCall = {
          model: str(message?.model) ?? state.model,
          usage: { inputTokens: fresh, cacheReadTokens: cacheRead, cacheWrite5mTokens: cacheWrite, cacheWrite1hTokens: 0, outputTokens: 0 },
          writeSplitKnown: false,
          speed: "standard",
          usOnly: false,
        };
        noteCallUsage(state.openCall, usage);
      }
      state.currentCallOutputTokens = 0;
      state.callStartedAt = state.requestedAt ?? state.now();
      state.requestedAt = null;
      cb.onFirstResponseEvent?.();
      return;
    }
    case "content_block_start": {
      const type = asRecord(event.content_block)?.type;
      state.thinkingStartPending = type === "thinking";
      if (type === "text") cb.onBlockStart?.(type);
      else cb.onActivity?.();
      return;
    }
    case "content_block_delta": {
      const delta = asRecord(event.delta);
      if (delta?.type === "text_delta") {
        const text = str(delta.text);
        if (text) {
          state.pendingText += text;
          cb.onText(text);
        }
      } else if (delta?.type === "thinking_delta") {
        const thinking = str(delta.thinking);
        if (!thinking) {
          cb.onActivity?.();
          return;
        }
        if (state.thinkingStartPending) {
          state.thinkingStartPending = false;
          cb.onBlockStart?.("thinking");
        }
        cb.onThinking(thinking);
        state.pendingThinking += thinking;
      } else {
        cb.onActivity?.();
      }
      return;
    }
    case "message_delta": {
      const usage = asRecord(event.usage);
      if (usage && typeof usage.output_tokens === "number") {
        // message_delta carries the cumulative output count for this API call.
        state.outputTokens += usage.output_tokens - state.currentCallOutputTokens;
        state.currentCallOutputTokens = usage.output_tokens;
      }
      if (usage && state.openCall) {
        if (typeof usage.output_tokens === "number") state.openCall.usage.outputTokens = usage.output_tokens;
        noteCallUsage(state.openCall, usage);
      }
      reportCallRate(state);
      return;
    }
    default:
      cb.onActivity?.();
  }
}

/**
 * Rate of the API call that just finished, timed like the agent loop times its
 * own requests: from sending it to its last token. Rounds cannot be timed
 * instead: Claude Code runs tools while the model is still generating, so a
 * round's tool results can arrive before its call ends.
 */
function reportCallRate(state: ClaudeStreamState): void {
  const startedAt = state.callStartedAt;
  const retried = state.callRetried;
  state.callStartedAt = null;
  state.callRetried = false;
  if (startedAt === null || retried || state.currentCallOutputTokens <= 0) return;
  const seconds = (state.now() - startedAt) / 1000;
  if (seconds > 0) state.callbacks.onGenerationRate?.(state.currentCallOutputTokens / seconds);
}

/** Check each block against earlier blocks in the same frame as well as
 * prior frames. A wholly repeated tool message cannot move the resume point. */
function* newMessageBlocks(state: ClaudeStreamState, message: SdkRecord): Generator<SdkRecord> {
  const content = asRecord(message.message)?.content;
  if (!Array.isArray(content) || !content.length) {
    if (message.uuid) state.lastChainUuid = String(message.uuid);
    return;
  }
  for (const raw of content) {
    const block = asRecord(raw);
    if (!block) continue;
    const id = block.type === "tool_use" ? str(block.id) : block.type === "tool_result" ? str(block.tool_use_id) : undefined;
    if (id && state.toolNames.has(id) && (block.type === "tool_use" || !state.openToolUses.has(id))) continue;
    if (message.uuid) state.lastChainUuid = String(message.uuid);
    yield block;
  }
}

/** The live tail is also what the orchestrator can save on an unexpected EOF. */
function syncLiveTail(state: ClaudeStreamState): void {
  // A text sync would replace an open tool. Its round commits the canonical
  // blocks directly and restores any subsequent deltas when it closes.
  if (!state.callbacks.onBlocksUpdate || state.openToolUses.size
    || state.blocks.some(block => block.type === "tool_call" || block.type === "tool_result")) return;
  const tail = [...state.blocks];
  if (state.pendingThinking) tail.push({ type: "thinking", text: state.pendingThinking, signature: "" });
  if (state.pendingText) tail.push({ type: "text", text: state.pendingText });
  state.callbacks.onBlocksUpdate(tail);
}

function handleAssistantMessage(state: ClaudeStreamState, message: SdkRecord): void {
  const uuid = str(message.uuid);
  if (uuid) {
    if (state.assistantUuids.has(uuid)) return;
    state.assistantUuids.add(uuid);
  }
  const payload = asRecord(message.message);
  const messageId = str(payload?.id);
  if (state.openToolUses.size && Array.isArray(payload?.content) && (!messageId || messageId !== state.toolMessageId)) {
    // A relay can repeat an older call with a new envelope UUID.
    if (state.toolMessageId && messageId && payload.content.some(raw => {
      const block = asRecord(raw);
      return block && (block.type !== "tool_use" || !state.toolNames.has(str(block.id) ?? ""));
    })) noteNextCall(state);
    if (state.openToolUses.size && payload.content.length && payload.content.every(block => {
      const part = asRecord(block);
      return (part?.type === "text" && str(part.text)) || (part?.type === "thinking" && str(part.thinking));
    })) {
      // Prose can still be part of the tool's own API call. Wait for the
      // SDK echo or final result before assigning it to the next answer.
      // Keep leading thinking with the text it precedes.
      const last = state.messages.at(-1);
      if (!state.toolAnswer || (!state.toolBoundary && state.blocks.at(-1)?.type === "text")) {
        state.toolAnswer = {
          blockStart: state.blocks.length,
          contentStart: last?.role === "assistant" && Array.isArray(last.content) ? last.content.length : 0,
        };
      }
      state.toolAnswer.uuid = uuid;
    }
  }
  let missingDeltas = false;
  for (const block of newMessageBlocks(state, message)) {
    if (block.type === "text") {
      const text = str(block.text) ?? "";
      if (text && text !== state.pendingText) missingDeltas = true;
      state.pendingText = "";
      if (!text) continue;
      state.blocks.push({ type: "text", text });
      pushMessageContent(state, "assistant", { type: "text", text });
    } else if (block.type === "thinking") {
      const thinking = str(block.thinking) ?? "";
      if (thinking && thinking !== state.pendingThinking) missingDeltas = true;
      state.pendingThinking = "";
      const signature = str(block.signature) ?? "";
      if (signature) state.callbacks.onSignature?.(signature);
      if (!thinking) continue;
      state.blocks.push({ type: "thinking", text: thinking, signature });
      pushMessageContent(state, "assistant", { type: "thinking", thinking, signature });
    } else if (block.type === "tool_use") {
      state.toolAnswer = undefined;
      state.toolBoundary = undefined;
      state.toolMessageId = messageId;
      const id = str(block.id) ?? "";
      const rawName = str(block.name) ?? "tool";
      const name = exocortexToolName(rawName, state.appToolCall !== undefined);
      const input = asRecord(block.input) ?? {};
      state.toolNames.set(id, name);
      state.openToolUses.add(id);
      const early = state.earlyHostResults?.get(id);
      if (early) {
        state.earlyHostResults?.delete(id);
        if (early.toolName === name) state.hostResults.set(id, early);
      }
      const appCall = name !== rawName ? state.appToolCall?.(name, input) : undefined;
      if (appCall) {
        const { summary, presentation } = appCall;
        state.blocks.push({ type: "tool_call", id, name, input, summary, presentation });
        pushMessageContent(state, "assistant", { type: "tool_use", id, name, input, presentation });
        state.callbacks.onToolCall?.({ type: "tool_call", toolCallId: id, toolName: name, input, summary, presentation });
        continue;
      }
      const { label, detail } = summarizeClaudeCodeTool(name, input, state.taskTitles);
      const summary = detail || label;
      // A task named only while its process remembers it keeps that name in history.
      const namedDetail = detail !== summarizeClaudeCodeTool(name, input).detail ? { detail } : {};
      // Bash calls that run a tool by path (or a variable holding one) render as that tool.
      const bashStyles = resolveToolCallPresentationFromCache(name, input, state.cwd);
      const presentation = { ...bashStyles, ...namedDetail, ...(name === "chrono" ? chronoCallPresentation(input) : undefined) };
      const named = Object.keys(presentation).length > 0 ? { presentation } : {};
      const shown = presentation.detail || summary;
      if ((name === "Agent" || name === "Task") && typeof input.description === "string") state.agentCalls.set(id, input.description);
      state.blocks.push({ type: "tool_call", id, name, input, summary: shown, ...named });
      pushMessageContent(state, "assistant", { type: "tool_use", id, name, input, ...named });
      state.callbacks.onToolCall?.({ type: "tool_call", toolCallId: id, toolName: name, input, summary: shown, ...named });
    }
  }
  if (missingDeltas && !message.error && asRecord(message.message)?.model !== "<synthetic>") syncLiveTail(state);
}

function isModelResult(message: SdkRecord): boolean {
  return message.is_error === false && message.num_turns !== 0
    && (message.stop_reason === "end_turn" || message.stop_reason === "max_tokens");
}

/** The result repeats the reply, but its own UUID is not an assistant chain entry. */
function recoverResultText(state: ClaudeStreamState, message: SdkRecord): void {
  const text = str(message.result);
  if (!text || !isModelResult(message) || state.openToolUses.size) return;
  const last = state.messages.at(-1);
  if (last?.role === "assistant" && Array.isArray(last.content) && last.content.some(block => block.type === "text")) return;
  // A cold follow-up must replay this answer after the previous real point.
  state.lastChainUuid = null;
  const missingDeltas = state.pendingText !== text;
  state.pendingText = "";
  state.blocks.push({ type: "text", text });
  pushMessageContent(state, "assistant", { type: "text", text });
  if (missingDeltas) syncLiveTail(state);
}

function resumePoint(state: ClaudeStreamState): AnthropicAssistantProviderData | undefined {
  if (!state.sessionId || !state.lastChainUuid) return undefined;
  const account = state.account && state.account !== MAIN_ACCOUNT_ID ? { account: state.account } : {};
  return { anthropic: { sessionId: state.sessionId, resumeAt: state.lastChainUuid, cwd: state.cwd, ...account } };
}

/**
 * Hand the finished tool round to the agent loop and start the next one.
 * A round closed by an interruption gets no resume point: the session stops
 * mid-round there, so the next turn forks before it and reads it as history.
 */
function commitRound(state: ClaudeStreamState, resumable = true): void {
  const boundary = state.toolBoundary;
  state.toolBoundary = undefined;
  const outputTokens = boundary?.outputTokens ?? state.outputTokens;
  const onProviderRound = state.callbacks.onProviderRound;
  if (!onProviderRound || state.messages.length === 0) return;
  const last = state.messages[state.messages.length - 1];
  const providerData = resumable ? resumePoint(state) : undefined;
  if (providerData) last.providerData = providerData;
  const round: ProviderRound = {
    blocks: state.blocks,
    messages: state.messages,
    outputTokens: outputTokens - state.committedOutputTokens,
    inputTokens: boundary ? boundary.inputTokens : state.inputTokens,
  };
  state.blocks = [];
  state.messages = [];
  state.committedOutputTokens = outputTokens;
  onProviderRound(round);
  // A tool can finish while the model is still streaming. Committing
  // clears the live tail, so restore any as-yet unconfirmed deltas.
  if (state.pendingThinking || state.pendingText) syncLiveTail(state);
}

/**
 * Titles of the agents a conversation's Agent calls started, read back from
 * its history: each launch result names the agent's id.
 */
export function agentTitlesInHistory(messages: readonly ApiMessage[]): Map<string, string> {
  const titles = new Map<string, string>();
  const descriptions = new Map<string, string>();
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type === "tool_use" && (block.name === "Agent" || block.name === "Task") && typeof block.input.description === "string") {
        descriptions.set(block.id, block.input.description);
      } else if (block.type === "tool_result" && descriptions.has(block.tool_use_id)) {
        const agentId = /\bagentId: ([\w-]+)/.exec(toolResultText(block.content))?.[1];
        if (agentId) titles.set(agentId, descriptions.get(block.tool_use_id)!);
      }
    }
  }
  return titles;
}

/** Learn the title of the agent an Agent call started, so later calls addressing it can name it. */
function noteAgentTitle(state: ClaudeStreamState, toolUseId: string, toolUseResult: unknown): void {
  const description = state.agentCalls.get(toolUseId);
  if (description === undefined) return;
  state.agentCalls.delete(toolUseId);
  const agentId = str(asRecord(toolUseResult)?.agentId);
  if (agentId && description) state.taskTitles.set(agentId, description);
}

/** Keep the display text (including image labels) when projecting a result
 * back out of history, but also retain the images Claude actually saw. The
 * receiving provider validates the bytes and applies its own replay cap. */
function replayToolContent(raw: unknown, output: string): string | ApiContentBlock[] {
  if (!Array.isArray(raw)) return output;
  const images: ApiContentBlock[] = [];
  for (const part of raw) {
    if (asRecord(part)?.type !== "image") continue;
    const source = asRecord(part.source);
    if (source?.type !== "base64") continue;
    const media_type = str(source.media_type);
    const data = str(source.data);
    if (media_type && data) images.push({ type: "image", source: { type: "base64", media_type, data } });
  }
  return images.length ? [{ type: "text", text: output }, ...images] : output;
}

function recordToolResult(state: ClaudeStreamState, toolUseId: string, raw: unknown, isError: boolean, images?: ImageRef[]): void {
  state.toolAnswer = undefined;
  const toolName = state.toolNames.get(toolUseId) ?? "";
  const output = claudeCodeResultText(toolName, toolResultText(raw));
  const shown = images?.length ? { images } : {};
  state.hostResults.delete(toolUseId);
  state.blocks.push({ type: "tool_result", toolUseId, toolName, output, isError, ...shown });
  pushMessageContent(state, "user", {
    type: "tool_result", tool_use_id: toolUseId, content: replayToolContent(raw, output), is_error: isError,
    ...(images?.length ? { attachments: images } : {}),
  });
  state.callbacks.onToolResult?.({ type: "tool_result", toolCallId: toolUseId, toolName, output, isError, ...shown });
}

function handleUserMessage(state: ClaudeStreamState, message: SdkRecord): void {
  let closedToolUse = false;
  let answer: ToolAnswer | undefined;
  for (const block of newMessageBlocks(state, message)) {
    if (block.type !== "tool_result") continue;
    const toolUseId = str(block.tool_use_id) ?? "";
    // An SDK echo can lag the next API call's assistant payload.
    if (state.toolBoundary && state.openToolUses.has(toolUseId)) answer ??= takeToolAnswer(state);
    closedToolUse = state.openToolUses.delete(toolUseId) || closedToolUse;
    noteAgentTitle(state, toolUseId, message.tool_use_result);
    recordToolResult(state, toolUseId, block.content, block.is_error === true, takeHostToolAttachments(toolUseId));
  }
  if (closedToolUse && state.openToolUses.size === 0) commitRound(state);
  if (answer) restoreToolAnswer(state, answer);
}

/**
 * Claude Code took queued input into the turn here: at a tool boundary, or as
 * the turn it runs right after the result. Hand what came before it to the
 * agent loop as a round, so the input follows it, and go on to the result
 * that answers it.
 */
export function takeQueuedInput(state: ClaudeStreamState, uuid: string): void {
  if (state.openToolUses.size === 0) commitRound(state);
  state.inputUuids.push(uuid);
  state.done = false;
}

const INTERRUPTED_TOOL_OUTPUT = "Interrupted before this tool call finished.";

function recordMissingResult(state: ClaudeStreamState, id: string): void {
  const host = state.hostResults.get(id);
  if (!host) return recordToolResult(state, id, INTERRUPTED_TOOL_OUTPUT, true);
  const images = takeHostToolAttachments(id);
  recordToolResult(state, id, host.output, host.isError, host.attachments ?? images);
}

/** Recover an executor reply whose SDK echo was lost, without inventing a chain entry. */
function finishHostResults(state: ClaudeStreamState): void {
  if (!state.hostResults.size) return;
  state.lastChainUuid = null;
  for (const id of state.hostResults.keys()) {
    state.openToolUses.delete(id);
    recordMissingResult(state, id);
  }
}

/** A new main-thread call confirms that the SDK has consumed the replies. */
function commitFinishedHostRound(state: ClaudeStreamState): void {
  if (!state.hostResults.size || state.hostResults.size !== state.openToolUses.size) return;
  const answer = state.toolBoundary ? takeToolAnswer(state) : undefined;
  finishHostResults(state);
  commitRound(state, false);
  if (answer) restoreToolAnswer(state, answer);
}

interface ToolAnswer {
  blocks: ContentBlock[];
  content: ApiContentBlock[];
  uuid?: string;
}

/** Separate a confirmed answer from same-call prose while inserting late tool replies. */
function takeToolAnswer(state: ClaudeStreamState, reported?: string): ToolAnswer | undefined {
  const start = state.toolAnswer;
  const last = state.messages.at(-1);
  if (!start || last?.role !== "assistant" || !Array.isArray(last.content)) return;
  const answer = state.blocks.slice(start.blockStart);
  const text = answer.filter(block => block.type === "text").map(block => block.text).join("\n\n");
  // If the result says something else, this was pre-tool prose. Leave it
  // with the call and let recoverResultText append the missing reply.
  if (!answer.length || (text && reported && text !== reported)) return;
  const content = last.content.splice(start.contentStart);
  if (!last.content.length) state.messages.pop();
  state.blocks.length = start.blockStart;
  return { blocks: answer, content, uuid: start.uuid };
}

function restoreToolAnswer(state: ClaudeStreamState, answer: ToolAnswer): void {
  if (state.openToolUses.size) state.toolAnswer = { blockStart: state.blocks.length, contentStart: 0, uuid: answer.uuid };
  state.blocks.push(...answer.blocks);
  state.messages.push({ role: "assistant", content: answer.content });
  state.lastChainUuid = answer.uuid ?? null;
  syncLiveTail(state);
}

function finishToolAnswer(state: ClaudeStreamState, result: SdkRecord): void {
  if (!state.openToolUses.size) return;
  const missing = state.openToolUses.size > state.hostResults.size;
  if (missing && !isModelResult(result)) return finishHostResults(state);
  const answer = takeToolAnswer(state, str(result.result));
  finishHostResults(state);
  if (missing) {
    // Only the matching final result establishes that no SDK echo is
    // coming. The tool may have run, so report the gap in the stream.
    state.lastChainUuid = null;
    for (const id of state.openToolUses) recordToolResult(state, id, "Tool reply missing from Claude Code (outcome unknown).", true);
    state.openToolUses.clear();
  }
  if (missing || answer || state.toolBoundary) commitRound(state, false);
  if (answer) restoreToolAnswer(state, answer);
}

/**
 * Keep the tool calls of an interrupted turn that were still running (a
 * Bash command, a chrono sleep) instead of dropping them with the stream.
 */
export function commitInterruptedRound(state: ClaudeStreamState): void {
  if (state.openToolUses.size === 0) return;
  const answer = state.toolBoundary ? takeToolAnswer(state) : undefined;
  for (const id of state.openToolUses) recordMissingResult(state, id);
  state.openToolUses.clear();
  commitRound(state, false);
  if (answer) {
    restoreToolAnswer(state, answer);
    commitRound(state, false);
  }
}

/**
 * Whether a result answers Exocortex's prompt. Claude Code also runs turns of
 * its own: for finished background tasks, and on resuming a session whose
 * process died with some running, a model-less report. A turn without a
 * prompt ends with any result until it takes in queued input. After that,
 * a tagged result must cover the latest started input, even on replay.
 */
export function answersPrompt(state: ClaudeStreamState, message: SdkRecord): boolean {
  const expected = state.inputUuids.at(-1) ?? state.promptUuid;
  if (!expected) return true;
  const uuids = Array.isArray(message.user_message_uuids)
    ? message.user_message_uuids
    : typeof message.user_message_uuid === "string" ? [message.user_message_uuid] : [];
  if (uuids.length > 0) return uuids.includes(expected);
  return asRecord(message.origin)?.kind !== "task-notification";
}

function epochSecondsToMs(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value * 1000 : null;
}

function handleRateLimit(state: ClaudeStreamState, info: SdkRecord): void {
  // The subscription's limiter: nothing to do with a turn on API credits.
  if (state.apiCredit) return;
  const headers = new Headers({ [CLAUDE_RATE_LIMIT_HEADER]: JSON.stringify(info) });
  if (state.account) headers.set(CLAUDE_ACCOUNT_HEADER, state.account);
  if (state.fableTurn) headers.set(CLAUDE_FABLE_TURN_HEADER, "1");
  state.callbacks.onHeaders?.(headers);
  const overage = info.isUsingOverage === true || info.overageInUse === true;
  if (state.fableTurn && (info.status === "rejected" || overage) && isFableScopedLimit(info, true)) {
    logFableLimit(overage ? "a rate limit event moving the turn onto extra usage" : "a rejecting rate limit event", info);
    state.fableLimit = { resetAt: epochSecondsToMs(info.resetsAt) };
    // Past the allowance Claude Code bills Fable to paid extra usage without asking: stop before it runs on.
    if (overage) failTurn(state, new ClaudeFableLimitError("Claude Code started billing Fable to extra usage: this account's Fable allowance has run out.", state.fableLimit.resetAt));
    return;
  }
  if (info.status === "rejected") state.planLimited = true;
  // Exocortex only draws on the Claude subscription: stop instead of running
  // on paid extra usage. The turn runs again elsewhere, as at a usage limit.
  if (overage) {
    failTurn(state, new ClaudeOverageError("Claude Code moved this turn onto extra usage: the account's Claude subscription is at a usage limit.", epochSecondsToMs(info.resetsAt)));
  }
}

/**
 * An assistant message that wraps an API error: whether it says the Fable
 * turn needs usage credits the account does not give it, by the error's kind
 * (`api_error`), the refusal's own record of the limit, or its text. Noted
 * for the result that follows; the message is Claude Code's, not the model's,
 * and is left out of the transcript.
 */
function noteFableApiError(state: ClaudeStreamState, message: SdkRecord): boolean {
  if (!state.fableTurn || state.planLimited) return false;
  const kind = str(message.api_error);
  if (message.is_api_error_message !== true && typeof message.error !== "string" && !kind) return false;
  const info = asRecord(asRecord(message.api_error_params)?.rate_limit_info);
  const content = asRecord(message.message)?.content;
  const text = (Array.isArray(content) ? content : []).map(block => str(asRecord(block)?.text) ?? "").join("\n");
  const scoped = info !== null && info.status === "rejected" && isFableScopedLimit(info, true);
  if (!(kind && USAGE_CREDIT_ERROR_KINDS.has(kind)) && !scoped && !FABLE_LIMIT_TEXT.test(text)) return false;
  logFableLimit(`an assistant API error, kind ${kind ?? "none"}`, { api_error: message.api_error, api_error_params: message.api_error_params, error: message.error, text });
  state.fableLimit = { resetAt: epochSecondsToMs(info?.resetsAt) ?? state.fableLimit?.resetAt ?? null };
  return true;
}

/**
 * An assistant message that wraps an API error saying the account's
 * subscription is refused (SUBSCRIPTION_BLOCK_ERROR_KINDS, or the text).
 * Noted for the result that follows and left out of the transcript, as the
 * message is Claude Code's, not the model's. Not on API credits: there the
 * subscription is not what pays.
 */
function noteSubscriptionBlock(state: ClaudeStreamState, message: SdkRecord): boolean {
  if (state.apiCredit) return false;
  const kind = str(message.error);
  if (message.is_api_error_message !== true && !kind) return false;
  const content = asRecord(message.message)?.content;
  const text = (Array.isArray(content) ? content : []).map(block => str(asRecord(block)?.text) ?? "").join("\n");
  if (!(kind && SUBSCRIPTION_BLOCK_ERROR_KINDS.has(kind)) && !SUBSCRIPTION_BLOCK_TEXT.test(text)) return false;
  state.subscriptionBlock = { kind: kind && SUBSCRIPTION_BLOCK_ERROR_KINDS.has(kind) ? kind : null, text };
  return true;
}

function resultError(message: SdkRecord, state: Pick<ClaudeStreamState, "apiCredit" | "fableTurn" | "fableLimit" | "planLimited" | "subscriptionBlock">): Error {
  const { apiCredit } = state;
  const errors = Array.isArray(message.errors) ? message.errors.filter((e): e is string => typeof e === "string") : [];
  const text = errors.join("\n") || str(message.result) || `Claude Code ended with ${str(message.subtype) ?? "an error"}`;
  // Advice to rephrase in a new session or change models is for the user.
  // The same request must not be retried as a failed session fork.
  if (/\bsafeguards flagged this message\b/i.test(text)) return new NonRetryableProviderError(`Claude Code: ${text}`);
  // Out of Fable allowance: by what came before the result, or by its text alone.
  if (state.fableTurn && !state.planLimited && (state.fableLimit || FABLE_LIMIT_TEXT.test(text))) {
    if (!state.fableLimit) logFableLimit("a result's error text", { subtype: message.subtype, result: message.result, errors: message.errors });
    return new ClaudeFableLimitError(`Claude Code: ${text}`, state.fableLimit?.resetAt ?? null);
  }
  // A plan rejection can name only the depleted extra usage in its result.
  if (state.planLimited && /\bout of usage credits\b/i.test(text)) return new Error(`Claude Code usage limit: ${text}`);
  // Out of API credits (or refused by billing): waits for another key or a subscription, like a usage limit.
  if (apiCredit && isApiCreditRefusalText(text)) return new ApiCreditExhaustedError(`Claude Code: ${text}`);
  // The account's subscription is paused or switched off: another account or API credits take the turn.
  if (!apiCredit && (state.subscriptionBlock || SUBSCRIPTION_BLOCK_TEXT.test(text))) {
    const said = text || state.subscriptionBlock?.text || "";
    return new ClaudeSubscriptionBlockedError(`Claude Code: ${said}`, state.subscriptionBlock?.kind ?? null);
  }
  if (/auth|login|\b401\b|oauth|credential/i.test(text)) {
    return new AuthError(`${text} Run \`claude auth login\` and try again.`);
  }
  return new Error(`Claude Code: ${text}`);
}

/** Immediate usage stops and error results must preserve the same work for a retry. */
function failTurn(state: ClaudeStreamState, error: Error): never {
  if (isUsageLimitError(error)) {
    // Deltas in a new API call belong after the preceding tool results.
    if (state.toolBoundary) commitInterruptedRound(state);
    // Keep any complete assistant payload before the refusal. No resume
    // marker: replay this tail after the last committed session boundary.
    if (state.pendingThinking) {
      state.blocks.push({ type: "thinking", text: state.pendingThinking, signature: "" });
      pushMessageContent(state, "assistant", { type: "thinking", thinking: state.pendingThinking, signature: "" });
      state.pendingThinking = "";
    }
    if (state.pendingText) {
      state.blocks.push({ type: "text", text: state.pendingText });
      pushMessageContent(state, "assistant", { type: "text", text: state.pendingText });
      state.pendingText = "";
    }
    commitInterruptedRound(state);
    commitRound(state, false);
  }
  throw error;
}

/** Feed one SDK message into the state. Throws on terminal errors. */
export function pushClaudeMessage(state: ClaudeStreamState, message: SdkRecord): void {
  pushMessage(state, message);
  // Replayed after a daemon restart, in a burst: the API calls it covers cannot be timed.
  if (message[REPLAYED_FIELD] === true) {
    state.requestedAt = null;
    state.callStartedAt = null;
  }
}

function pushMessage(state: ClaudeStreamState, message: SdkRecord): void {
  // Subagent (Task tool) traffic: keep the watchdog alive, don't render it.
  if (message.parent_tool_use_id) {
    // A child can use the same MCP server but never contributes a main-thread reply.
    if (state.earlyHostResults?.size && message.type === "user") {
      const content = asRecord(message.message)?.content;
      if (Array.isArray(content)) for (const block of content) state.earlyHostResults.delete(str(asRecord(block)?.tool_use_id) ?? "");
    }
    state.callbacks.onActivity?.();
    return;
  }

  const sessionId = str(message.session_id);
  if (sessionId) state.sessionId = sessionId;

  switch (message.type) {
    case "stream_event": {
      const event = asRecord(message.event);
      if (event) handleStreamEvent(state, event);
      return;
    }
    case "assistant": {
      if (noteSubscriptionBlock(state, message)) return;
      if (noteFableApiError(state, message)) return;
      // A refusal echoed by the CLI isn't the completed text block for a
      // pending delta. The following result reports the error to the caller.
      if (message.error === "rate_limit" || message.error === "billing_error") return;
      handleAssistantMessage(state, message);
      return;
    }
    case "user": {
      if (message.isReplay) return;
      handleUserMessage(state, message);
      return;
    }
    case "rate_limit_event": {
      const info = asRecord(message.rate_limit_info);
      if (info) handleRateLimit(state, info);
      return;
    }
    case "result": {
      if (!answersPrompt(state, message)) {
        log("info", `anthropic: skipping a Claude Code result that does not answer the prompt (origin=${str(asRecord(message.origin)?.kind) ?? "none"})`);
        state.callbacks.onActivity?.();
        return;
      }
      if (message.subtype !== "success" || message.is_error === true) {
        failTurn(state, resultError(message, state));
      }
      finishToolAnswer(state, message);
      recoverResultText(state, message);
      state.done = true;
      state.stopReason = str(message.stop_reason) ?? "end_turn";
      return;
    }
    case "system": {
      if (message.subtype === "compact_boundary") {
        const metadata = asRecord(message.compact_metadata);
        const compaction = {
          trigger: metadata?.trigger === "manual" ? "manual" as const : "auto" as const,
          preTokens: typeof metadata?.pre_tokens === "number" ? metadata.pre_tokens : undefined,
          postTokens: typeof metadata?.post_tokens === "number" ? metadata.post_tokens : undefined,
        };
        log("info", `anthropic: Claude Code compacted its session context (trigger=${compaction.trigger}, pre=${compaction.preTokens ?? "?"}, post=${compaction.postTokens ?? "?"})`);
        state.callbacks.onProviderCompaction?.(compaction);
      }
      // A request sent while a main-thread call streams is a subagent's.
      if (message.subtype === "status" && message.status === "requesting" && state.callStartedAt === null) state.requestedAt = state.now();
      // Claude Code moved the session off Fable by itself (it needs usage credits): Exocortex
      // picks the account and model instead, so the turn starts over under its routing.
      if (message.subtype === "model_consent_fallback" && state.fableTurn) {
        logFableLimit("Claude Code switched the session's model itself", message);
        failTurn(state, new ClaudeFableLimitError(`Claude Code: ${str(message.content) ?? "Fable requires usage credits"}`, state.fableLimit?.resetAt ?? null));
      }
      if (message.subtype === "api_retry") {
        state.callRetried = true;
        if (state.streamingMessage && (state.pendingText || state.pendingThinking)) state.streamingMessage.retrying = true;
        // No HTTP status: the request never got a response (DNS, connection).
        if (message.error_status === null || message.error_status === undefined) state.callbacks.onNetworkTrouble?.();
      }
      state.callbacks.onActivity?.();
      return;
    }
    default:
      state.callbacks.onActivity?.();
  }
}

function settledCost(state: ClaudeStreamState): AccountedTokenCost {
  settleCallCost(state);
  return { ...state.cost };
}

export function finalizeClaudeStream(state: ClaudeStreamState): StreamResult {
  if (!state.done) throw new Error("Claude Code exited before finishing the turn.");
  const text = state.blocks.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join("\n\n");
  const thinking = state.blocks.filter((b) => b.type === "thinking").map((b) => (b as { text: string }).text).join("\n\n");
  const lastMessage = state.messages[state.messages.length - 1];
  if (!lastMessage || lastMessage.role !== "assistant") {
    // Keep the replay structurally valid: a turn must end on an assistant message.
    state.messages.push({ role: "assistant", content: [] });
  }
  const final = state.messages[state.messages.length - 1];
  const providerData = resumePoint(state);
  if (providerData) final.providerData = providerData;
  return {
    text,
    thinking,
    // Exocortex conventions: "stop" for a finished turn; tools already ran inside Claude Code.
    stopReason: state.stopReason === "max_tokens" ? "max_tokens" : "stop",
    blocks: state.blocks,
    toolCalls: [],
    transcriptMessages: state.messages,
    inputTokens: state.inputTokens,
    cachedInputTokens: state.cachedInputTokens,
    cacheMissInputTokens: state.cacheMissInputTokens,
    outputTokens: state.outputTokens,
    ...(state.accounted.requests > 0 ? { accountedUsage: { ...state.accounted, outputTokens: state.outputTokens, cost: settledCost(state) } } : {}),
    ...(final.providerData ? { assistantProviderData: final.providerData } : {}),
  };
}
