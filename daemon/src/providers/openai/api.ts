import type { ApiMessage, ModelId } from "../../messages";
import { createAbortError, isAbortLikeError } from "../../abort";
import { log } from "../../log";
import { readExocortexConfig } from "@exocortex/shared/config";
import { createHash } from "crypto";
import { isDeepStrictEqual } from "node:util";
import { PERFORMANCE_PROFILING_ENABLED } from "@exocortex/shared/performance-profiling";
import { accountScopeForKey, currentOpenAILoginKind, getCurrentAccountKey, getOpenAIAuthSessionRevision, getVerifiedSession } from "./auth";
import { AuthError, isContextWindowProviderError, isNonRetryableProviderError, NonRetryableProviderError } from "../errors";
import { CHATGPT_BASE_URL, OPENAI_API_RESPONSES_URL, OPENAI_CODEX_RESPONSES_URL, OPENAI_CODEX_RESPONSES_WS_URL, OPENAI_RESPONSES_LITE_HEADER } from "./constants";
import { isProviderProxyLinkDownMessage, proxiedProviderUrl } from "../../provider-proxy/route";
import { usesOpenAIResponsesLite } from "./capabilities";
import { buildOpenAIRequestHeaders, type OpenAIRequestSession } from "./cache";
import { buildCloudflareCookieHeader, storeCloudflareCookiesFromHeaders } from "./cookies";
import { buildOpenAIInput, buildRequestBody, resolveOpenAIRequestSelection } from "./request";
import { openAIWireModel } from "@exocortex/shared/daybreak";
import { mergeReasoningSummaries } from "./reasoning";
import { OpenAIWebSocketClosedBeforeResponseStartedError, readOpenAIResponsesWebSocket } from "./responses-websocket";
import { createOpenAIEventAccumulator, readOpenAIEventsForTest } from "./stream";
import { connectOpenAIWebSocket, OpenAIWebSocketHttpError, type OpenAIWebSocketConnection } from "./websocket";
import { OPENAI_USAGE_ACCOUNT_KEY_HEADER } from "./usage";
import { recordApiKeyUsage } from "./api-key-usage";
import { codexHandlesRequest, streamCodexMessage } from "./codex/api";
import type { ProviderTurnSession, StreamCallbacks, StreamOptions, StreamResult } from "../types";

/** The Responses endpoints, through the /proxy forwarder when OpenAI is proxied. */
function responsesUrl(session?: OpenAIRequestSession): string {
  // Proxied sessions are always ChatGPT sessions: the remote owns the login.
  if (session?.kind === "api_key") return OPENAI_API_RESPONSES_URL;
  return proxiedProviderUrl("openai", OPENAI_CODEX_RESPONSES_URL, CHATGPT_BASE_URL);
}

/**
 * The public Responses API takes the Codex body, minus Codex-only fields:
 * client metadata, cyber access programs and the ultrafast tier.
 */
function publicApiRequestBody(body: Record<string, unknown>): Record<string, unknown> {
  const { client_metadata: _metadata, access_programs: _programs, ...rest } = body;
  if (rest.service_tier === "ultrafast") delete rest.service_tier;
  return rest;
}

const OPENAI_API_KEY_REJECTED = "The OpenAI API key was rejected (HTTP 401). Log in again with `/login openai key <api-key>`.";

/** The API key's organization is out of credits or over its spend limit: retrying cannot help. */
function openAIApiQuotaError(err: OpenAIWebSocketHttpError): NonRetryableProviderError | null {
  if (err.status !== 429 || !/insufficient_quota|billing_hard_limit_reached/.test(err.body)) return null;
  return new NonRetryableProviderError(`OpenAI API quota exhausted for this API key's organization: ${formatOpenAIErrorBody(err.body).slice(0, 300)}`);
}

function responsesWebSocketUrl(): string {
  return proxiedProviderUrl("openai", OPENAI_CODEX_RESPONSES_WS_URL, CHATGPT_BASE_URL);
}

export {
  AuthError,
  mergeReasoningSummaries as mergeReasoningSummariesForTest,
  readOpenAIEventsForTest,
};

export function isRetriableOpenAIStatusForTest(status: number): boolean {
  return RETRIABLE_STATUS_CODES.has(status);
}

export function parseOpenAIUsageLimitErrorForTest(text: string, nowMs = Date.now()): OpenAIUsageLimitError | null {
  return parseOpenAIUsageLimitError(text, nowMs);
}

export function shouldRetryOpenAIUsageLimitResetForTest(): boolean {
  return shouldRetryOpenAIUsageLimitReset();
}

export function createOpenAITurnSession(): OpenAITurnSession {
  return new OpenAITurnSession();
}

export async function prewarmOpenAIConversation(promptCacheKey: string): Promise<void> {
  if (Date.now() < httpFallbackUntilMs) return;
  // API-key requests go over HTTPS; there is no websocket to warm.
  if (currentOpenAILoginKind() === "api_key") return;
  const existing = pendingPrewarms.get(promptCacheKey);
  if (existing) return existing;
  // Never steal an active turn's transport; speculative opens are bounded.
  if (reusableTurnSessions.get(promptCacheKey)?.inUse || pendingPrewarms.size >= MAX_CONCURRENT_PREWARMS) return;
  const pending = openStandbySocket(promptCacheKey);
  pendingPrewarms.set(promptCacheKey, pending);
  try {
    await pending;
  } finally {
    if (pendingPrewarms.get(promptCacheKey) === pending) pendingPrewarms.delete(promptCacheKey);
  }
}

async function openStandbySocket(promptCacheKey: string): Promise<void> {
  const turnSession = new OpenAITurnSession();
  const signal = AbortSignal.timeout(5_000);
  const callbacks: StreamCallbacks = {
    onText: () => {},
    onThinking: () => {},
  };
  try {
    const session = await turnSession.getVerifiedRequestSession(callbacks, signal);
    await turnSession.getSocketLease(session, callbacks, { promptCacheKey, signal }, false);
    turnSession.close();
  } catch (err) {
    turnSession.destroy();
    throw err;
  }
}

export function clearOpenAIWebSocketSessionCacheForTest(): void {
  httpFallbackUntilMs = 0;
  httpFallbackTurnSessions = new WeakSet<OpenAITurnSession>();
  for (const state of reusableTurnSessions.values()) {
    closeReusableTurnSession(state);
  }
  reusableTurnSessions.clear();
}

export function setOpenAIWebSocketIdleTimeoutMsForTest(timeoutMs: number | null): void {
  websocketIdleTimeoutMsForTest = timeoutMs;
}

/**
 * Shrink real waits in tests: retry backoff sleeps `backoffScale` of its delay
 * (the delay reported to onRetry is unchanged), and a stalled prewarm holds a
 * submit for `prewarmWaitMs`.
 */
export function setOpenAIWaitsForTest(waits: { backoffScale: number; prewarmWaitMs: number } | null): void {
  waitsForTest = waits;
}

// Match Codex's default stream idle timeout. The app-level stale watchdog must
// stay longer than this so provider retries get a chance to fire before the
// whole Exocortex conversation is aborted.
const STREAM_STALL_TIMEOUT = 300_000;
const MAX_RETRIES = 8;
const USAGE_LIMIT_RESET_BUFFER_MS = 2_000;
const RETRIABLE_STATUS_CODES = new Set([429, 500, 502, 503, 504, 507, 520, 521, 522, 523, 524]);
const WEBSOCKET_IDLE_TIMEOUT_MS = 5 * 60_000;
const MAX_IDLE_WEBSOCKET_SESSIONS = 8;
const MAX_CONCURRENT_PREWARMS = 4;
// A regional proxy can serve HTTPS while its WebSocket upstream is down.
// Share a short circuit breaker with titlegen/one-shot calls, then probe WS
// again automatically. Tool follow-ups stay on HTTPS for their logical turn.
const HTTP_FALLBACK_COOLDOWN_MS = 5 * 60_000;
let httpFallbackUntilMs = 0;
let httpFallbackTurnSessions = new WeakSet<OpenAITurnSession>();
const WEBSOCKET_CONNECTION_LIMIT_REACHED_CODE = "websocket_connection_limit_reached";
const WEBSOCKET_CONNECTION_LIMIT_REACHED_MESSAGE = "Responses websocket connection limit reached (60 minutes). Create a new websocket connection to continue.";

class OpenAIWebSocketRetriesExhaustedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "OpenAIWebSocketRetriesExhaustedError";
    this.cause = cause;
  }
}

class OpenAICompactionRequestBudgetExhaustedError extends NonRetryableProviderError {
  constructor(cause?: unknown) {
    const detail = cause instanceof Error ? cause.message : cause == null ? "" : String(cause);
    super(`OpenAI native compaction exhausted its shared request budget${detail ? `: ${detail}` : ""}`);
  }
}

function compactionRequestBudget(options: StreamOptions) {
  return options.compaction ? options.requestBudget : undefined;
}

function hasCompactionRequestRemaining(options: StreamOptions): boolean {
  const budget = compactionRequestBudget(options);
  return !budget || budget.attempts < budget.maxAttempts;
}

function consumeCompactionRequestAttempt(options: StreamOptions): void {
  const budget = compactionRequestBudget(options);
  if (!budget) return;
  if (!Number.isSafeInteger(budget.maxAttempts) || budget.maxAttempts < 1
      || !Number.isSafeInteger(budget.attempts) || budget.attempts < 0) {
    throw new NonRetryableProviderError("Invalid OpenAI compaction request budget");
  }
  if (budget.attempts >= budget.maxAttempts) {
    throw new OpenAICompactionRequestBudgetExhaustedError();
  }
  budget.attempts += 1;
}

function retryDisplay(
  options: StreamOptions,
  fallbackAttempt: number,
  fallbackMaxAttempts: number,
): { attempt: number; maxAttempts: number } {
  const budget = compactionRequestBudget(options);
  if (!budget) return { attempt: fallbackAttempt, maxAttempts: fallbackMaxAttempts };
  return {
    // The initial request is not a retry. After N requests have been consumed,
    // the next submission is retry N of maxAttempts-1.
    attempt: Math.max(1, budget.attempts),
    maxAttempts: Math.max(0, budget.maxAttempts - 1),
  };
}

let websocketIdleTimeoutMsForTest: number | null = null;
let waitsForTest: { backoffScale: number; prewarmWaitMs: number } | null = null;
const PREWARM_WAIT_MS = 1_000;

function stampReplayScope(result: StreamResult, model: ModelId, session: OpenAIRequestSession): void {
  // Verified production sessions always carry an accountKey. Tests and custom
  // seams may omit it; do not invent a misleading persisted scope for those.
  const accountScope = accountScopeForKey(session.accountKey);
  if (!accountScope || !result.assistantProviderData?.openai) return;
  result.assistantProviderData.openai.replayScope = { model, accountScope };
}

function assertReplayScopeForSession(
  messages: ApiMessage[],
  model: ModelId,
  session: OpenAIRequestSession,
  expectedAccountScope?: string,
): void {
  const actualAccountScope = accountScopeForKey(session.accountKey) ?? undefined;
  const hasLegacyUnscopedReplay = messages.some((message) => {
    const openai = message.providerData?.openai;
    const hasEncryptedReplay = (openai?.compactionItems?.length ?? 0) > 0
      || (openai?.reasoningItems?.length ?? 0) > 0;
    return hasEncryptedReplay && !openai?.replayScope;
  });
  if (hasLegacyUnscopedReplay
      && expectedAccountScope !== undefined
      && actualAccountScope !== expectedAccountScope) {
    throw new NonRetryableProviderError(
      "OpenAI account changed while preparing this turn; retry the turn with the newly selected account.",
    );
  }
  for (const message of messages) {
    const openai = message.providerData?.openai;
    const hasEncryptedReplay = (openai?.compactionItems?.length ?? 0) > 0
      || (openai?.reasoningItems?.length ?? 0) > 0;
    if (!hasEncryptedReplay || !openai?.replayScope) continue;
    const portableCheckpoint = (openai.compactionItems?.length ?? 0) > 0
      && (openai.reasoningItems?.length ?? 0) === 0
      && actualAccountScope != null;
    if ((!portableCheckpoint && openAIWireModel(openai.replayScope.model) !== model)
        || openai.replayScope.accountScope !== actualAccountScope) {
      throw new NonRetryableProviderError(
        "Refusing to replay OpenAI encrypted state under a different account, or model-scoped reasoning under a different model.",
      );
    }
  }
}

interface OpenAITurnSessionState {
  key: string | null;
  socket: OpenAIWebSocketConnection | null;
  turnState: string | null;
  requestSession: OpenAIRequestSession | null;
  authSessionRevision: string | null;
  lastFullRequestBody: Record<string, unknown> | null;
  lastResponseId: string | null;
  lastResponseOutputItems: unknown[] | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  inUse: boolean;
}

const reusableTurnSessions = new Map<string, OpenAITurnSessionState>();
const pendingPrewarms = new Map<string, Promise<void>>();

function pruneIdleSockets(): void {
  const idle = [...reusableTurnSessions.values()].filter(state => !state.inUse && state.socket && !state.socket.isClosed());
  for (const state of idle.slice(0, Math.max(0, idle.length - MAX_IDLE_WEBSOCKET_SESSIONS))) {
    if (state.key) reusableTurnSessions.delete(state.key);
    closeReusableTurnSession(state);
  }
}

/** A submit joins the speculative connect, but Ctrl+Q never waits for it. */
async function waitForPrewarm(pending: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw createAbortError();
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); };
    const onAbort = () => { cleanup(); reject(createAbortError()); };
    // A broken speculative connect must not hold a real request hostage.
    const timer = setTimeout(() => { cleanup(); resolve(); }, waitsForTest?.prewarmWaitMs ?? PREWARM_WAIT_MS);
    signal?.addEventListener("abort", onAbort, { once: true });
    pending.then(() => { cleanup(); resolve(); }, error => { cleanup(); reject(error); });
  });
}

function createTurnSessionState(key: string | null = null): OpenAITurnSessionState {
  return {
    key,
    socket: null,
    turnState: null,
    requestSession: null,
    authSessionRevision: null,
    lastFullRequestBody: null,
    lastResponseId: null,
    lastResponseOutputItems: null,
    idleTimer: null,
    inUse: false,
  };
}

function currentWebSocketIdleTimeoutMs(): number {
  return websocketIdleTimeoutMsForTest ?? WEBSOCKET_IDLE_TIMEOUT_MS;
}

function clearReusableTurnSessionTimer(state: OpenAITurnSessionState): void {
  if (!state.idleTimer) return;
  clearTimeout(state.idleTimer);
  state.idleTimer = null;
}

function resetReusableTurnSessionState(state: OpenAITurnSessionState): void {
  state.socket = null;
  state.turnState = null;
  state.requestSession = null;
  state.authSessionRevision = null;
  state.lastFullRequestBody = null;
  state.lastResponseId = null;
  state.lastResponseOutputItems = null;
  state.inUse = false;
}

/** Drop credentials/transport while preserving this logical turn's route. */
function resetReusableTurnSessionAuthState(state: OpenAITurnSessionState): void {
  clearReusableTurnSessionTimer(state);
  state.socket?.destroy();
  state.socket = null;
  state.requestSession = null;
  state.authSessionRevision = null;
  state.lastFullRequestBody = null;
  state.lastResponseId = null;
  state.lastResponseOutputItems = null;
  state.inUse = false;
}

function closeReusableTurnSession(state: OpenAITurnSessionState): void {
  clearReusableTurnSessionTimer(state);
  state.socket?.close();
  resetReusableTurnSessionState(state);
}

function destroyReusableTurnSession(state: OpenAITurnSessionState): void {
  clearReusableTurnSessionTimer(state);
  state.socket?.destroy();
  resetReusableTurnSessionState(state);
}

function sessionsHaveDifferentAccounts(left: OpenAIRequestSession | null, right: OpenAIRequestSession): boolean {
  return left != null && left.accountId !== right.accountId;
}

interface OpenAIUsageLimitError {
  message: string;
  planType?: string;
  resetAt?: number;
  resetDelayMs?: number;
}

interface OpenAIWebSocketLease {
  socket: OpenAIWebSocketConnection;
  reused: boolean;
}

function isOpenAITurnSession(value: ProviderTurnSession | undefined): value is OpenAITurnSession {
  return value instanceof OpenAITurnSession;
}

function callbacksForSession(callbacks: StreamCallbacks, session: OpenAIRequestSession): StreamCallbacks {
  if (!session.accountKey) return callbacks;
  return {
    ...callbacks,
    onHeaders: (headers) => {
      const scopedHeaders = new Headers(headers);
      scopedHeaders.set(OPENAI_USAGE_ACCOUNT_KEY_HEADER, session.accountKey ?? "");
      callbacks.onHeaders?.(scopedHeaders);
    },
  };
}

function cloneWithoutInput(body: Record<string, unknown>): Record<string, unknown> {
  const { input: _input, ...rest } = body;
  return rest;
}

function shapeForIncrementalComparison(body: Record<string, unknown>): Record<string, unknown> {
  const shape = cloneWithoutInput(body);
  if (!isRecord(shape.client_metadata)) return shape;
  // Turn identity intentionally changes between logical assistant turns while a
  // parked conversation websocket/previous-response baseline remains reusable.
  const {
    "x-codex-turn-metadata": _turnMetadata,
    turn_id: _turnId,
    ...stableMetadata
  } = shape.client_metadata;
  return { ...shape, client_metadata: stableMetadata };
}

function stableJson(value: unknown): string {
  return JSON.stringify(value);
}

function hashValue(value: unknown): string {
  return `sha256:${createHash("sha256").update(stableJson(value)).digest("hex")}`;
}

function diagnosticHashes(body: Record<string, unknown>, input: unknown[]) {
  if (!PERFORMANCE_PROFILING_ENABLED) return {};
  return {
    requestShapeHash: hashValue(cloneWithoutInput(body)),
    inputPrefixHash: hashValue(input.slice(0, Math.min(input.length, 8))),
  };
}

function valuesEqual(left: unknown, right: unknown): boolean {
  // Wire items are rebuilt each round, but their large strings normally remain
  // unchanged. Structural equality avoids serializing the full replay twice.
  // Retain JSON equivalence for omitted undefined keys and other legacy shapes.
  if (left === right || isDeepStrictEqual(left, right)) return true;
  return stableJson(left) === stableJson(right);
}

function inputStartsWith(input: unknown[], prefix: unknown[]): boolean {
  if (input.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (!valuesEqual(input[i], prefix[i])) return false;
  }
  return true;
}

function isKnownPreviousResponseOutputItem(item: unknown): boolean {
  if (!isRecord(item)) return false;
  if (item.type === "reasoning" || item.type === "function_call" || item.type === "custom_tool_call" || item.type === "compaction") return true;
  return item.type === "message" && item.role === "assistant";
}

interface ServerSentEvent {
  event?: string;
  data: string;
}

function parseServerSentEvents(buffer: string): { events: ServerSentEvent[]; rest: string } {
  const parts = buffer.split(/\r?\n\r?\n/);
  const rest = parts.pop() ?? "";
  const events: ServerSentEvent[] = [];

  for (const part of parts) {
    let event: string | undefined;
    const dataLines: string[] = [];
    for (const line of part.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length > 0) events.push({ event, data: dataLines.join("\n") });
  }

  return { events, rest };
}

async function readOpenAIResponsesHttpSse(
  res: Response,
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
): Promise<StreamResult> {
  const body = res.body;
  if (!body) throw new Error("OpenAI HTTP response had no body");

  const accumulator = createOpenAIEventAccumulator(callbacks);
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let responseStarted = false;

  while (true) {
    if (signal?.aborted) throw createAbortError();
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parsed = parseServerSentEvents(buffer);
    buffer = parsed.rest;

    for (const event of parsed.events) {
      if (event.data === "[DONE]") return accumulator.finalize();
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(event.data) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (!responseStarted && typeof payload.type === "string" && payload.type.startsWith("response.")) {
        responseStarted = true;
        callbacks.onFirstResponseEvent?.();
      }
      accumulator.handle(payload);
      if (payload.type === "response.completed" || payload.type === "response.incomplete") {
        return accumulator.finalize();
      }
    }
  }

  throw new Error("OpenAI HTTP stream ended before response.completed");
}

async function streamMessageHttpWithSession(
  session: OpenAIRequestSession,
  messages: ApiMessage[],
  model: ModelId,
  callbacks: StreamCallbacks,
  options: StreamOptions = {},
): Promise<StreamResult> {
  ({ model, options } = resolveOpenAIRequestSelection(model, options));
  assertReplayScopeForSession(messages, model, session, options.accountScope);
  const turnSession = isOpenAITurnSession(options.turnSession) ? options.turnSession : null;
  const requestCallbacks = callbacksForSession(callbacks, session);
  const publicApi = session.kind === "api_key";
  const requestBody = publicApi
    ? publicApiRequestBody(buildRequestBody(messages, model, options))
    : buildRequestBody(messages, model, options);
  const headers: Record<string, string> = {
    ...buildOpenAIRequestHeaders(session, options),
    "Content-Type": "application/json",
    Accept: "text/event-stream",
  };
  const url = responsesUrl(session);
  if (!publicApi) {
    // The Codex HTTP endpoint streams Server-Sent Events. The websocket beta
    // header switches the backend into websocket mode and can make HTTP fail.
    delete headers["OpenAI-Beta"];
    const turnState = turnSession?.getTurnState();
    if (turnState) headers["x-codex-turn-state"] = turnState;
    if (usesOpenAIResponsesLite(model)) {
      headers[OPENAI_RESPONSES_LITE_HEADER] = "true";
    }
    const cookieHeader = buildCloudflareCookieHeader(url);
    if (cookieHeader) headers.Cookie = cookieHeader;
  }

  consumeCompactionRequestAttempt(options);
  const requestText = JSON.stringify(requestBody);
  requestCallbacks.onRequestSent?.("http", Buffer.byteLength(requestText));
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: requestText,
    signal: options.signal,
  });

  if (!publicApi) storeCloudflareCookiesFromHeaders(url, res.headers);
  requestCallbacks.onHeaders?.(res.headers);

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    if (res.status === 401) {
      throw new AuthError(publicApi ? OPENAI_API_KEY_REJECTED : "OpenAI authentication failed. Re-run `bun run src/main.ts login openai`.");
    }
    throw new OpenAIWebSocketHttpError(res.status, res.headers, body);
  }

  const nextTurnState = publicApi ? null : res.headers.get("x-codex-turn-state");
  if (nextTurnState) turnSession?.recordTurnState(nextTurnState);
  const result = await readOpenAIResponsesHttpSse(res, requestCallbacks, options.signal);
  stampReplayScope(result, model, session);
  if (publicApi) {
    recordApiKeyUsage(session.accountKey, {
      model,
      inputTokens: result.inputTokens,
      cachedInputTokens: result.cachedInputTokens,
      cacheMissInputTokens: result.cacheMissInputTokens,
      outputTokens: result.outputTokens,
      serviceTier: result.billingServiceTier ?? "standard",
    });
  }
  const input = Array.isArray(requestBody.input) ? requestBody.input : [];
  result.requestDiagnostics = {
    usedIncremental: false,
    previousResponseIdUsed: false,
    incrementalInputItems: input.length,
    fullInputItems: input.length,
    connectionReused: false,
    fallbackReason: "http_sse",
    ...diagnosticHashes(requestBody, input),
  };
  return result;
}

export async function streamMessageHttpWithSessionForTest(
  session: OpenAIRequestSession,
  messages: ApiMessage[],
  model: ModelId,
  callbacks: StreamCallbacks,
  options: StreamOptions = {},
): Promise<StreamResult> {
  return streamMessageHttpWithSession(session, messages, model, callbacks, options);
}

/**
 * OpenAI websocket state for one Exocortex assistant turn, optionally backed by
 * a cached physical websocket for the surrounding conversation.
 *
 * IMPORTANT: do not close this websocket after an individual OpenAI
 * `response.completed` event when the model asked for tools.  A single
 * Exocortex assistant message can require multiple OpenAI response rounds:
 *
 *   model -> tool calls -> tool results -> model -> ... -> final text
 *
 * Those rounds are one logical Codex turn. The server-issued
 * `x-codex-turn-state` is scoped to that turn, while the physical websocket and
 * `previous_response_id` compression can survive into the next user turn.  Keep
 * the turn-state for tool follow-ups/retries inside this assistant message, but
 * clear it before parking the websocket for the next logical turn. Replaying a
 * previous turn's sticky-routing token into a new turn violates the Codex
 * client/server contract and can route future requests onto a wedged backend.
 *
 * Lifecycle:
 * - `getSocketLease()` opens once and then reuses the socket across tool rounds;
 *   after `close()` the socket may be parked and reused by a later user turn
 *   without carrying over the previous turn-state.
 * - `recordSuccessfulRequest()` records incremental replay state only; it must
 *   not close the socket.
 * - `close()` is called by the orchestrator after the full assistant message
 *   completes successfully. With a conversation prompt-cache key it parks the
 *   websocket in an idle cache for a short grace window instead of closing it
 *   immediately, so a new user message can reuse the connection/response-id
 *   compression while starting with fresh turn-state.
 * - `destroy()`/`resetConnection()` are for errors, aborts, or retries.
 */
export class OpenAITurnSession implements ProviderTurnSession {
  private state = createTurnSessionState();
  private lastPrepareDiagnostics: StreamResult["requestDiagnostics"] | null = null;
  private lastResolvedAuthSessionRevision: string | null = null;
  private awaitedPrewarm: Promise<void> | undefined;

  async joinPrewarm(options: StreamOptions): Promise<void> {
    const pending = options.promptCacheKey && pendingPrewarms.get(options.promptCacheKey);
    if (!pending || pending === this.awaitedPrewarm) return;
    this.awaitedPrewarm = pending;
    try { await waitForPrewarm(pending, options.signal); }
    catch (error) { if (options.signal?.aborted) throw error; }
  }

  private adoptReusableState(options: StreamOptions): OpenAIRequestSession | null {
    const key = typeof options.promptCacheKey === "string" && options.promptCacheKey.length > 0
      ? options.promptCacheKey
      : null;
    if (!key) return this.state.requestSession;

    if (this.state.key === key) {
      clearReusableTurnSessionTimer(this.state);
      if (!reusableTurnSessions.has(key)) reusableTurnSessions.set(key, this.state);
      this.state.inUse = true;
      return this.state.requestSession;
    }

    let reusable = reusableTurnSessions.get(key);
    if (reusable?.inUse) {
      // A prewarm can still be connecting when the user submits. Do not let a
      // real turn and an in-flight prewarm share mutable websocket/request state.
      // Detach the prewarm from the idle cache so its eventual close cannot
      // overwrite the real turn's parked session.
      reusable.key = null;
      reusable = createTurnSessionState(key);
      reusableTurnSessions.set(key, reusable);
    }
    if (!reusable) {
      reusable = createTurnSessionState(key);
      reusableTurnSessions.set(key, reusable);
    }

    const previousReusableRequestSession = reusable.requestSession;
    clearReusableTurnSessionTimer(reusable);
    reusable.inUse = true;
    this.state = reusable;
    return previousReusableRequestSession;
  }

  private resetIncrementalStateFields(): void {
    this.state.lastFullRequestBody = null;
    this.state.lastResponseId = null;
    this.state.lastResponseOutputItems = null;
  }

  private requestBodyWithTurnState(body: Record<string, unknown>): Record<string, unknown> {
    const turnState = this.state.turnState;
    if (!turnState) return body;
    const existingMetadata = isRecord(body.client_metadata) ? body.client_metadata : {};
    return {
      ...body,
      client_metadata: {
        ...existingMetadata,
        "x-codex-turn-state": turnState,
      },
    };
  }

  recordTurnState(turnState: string): void {
    // Match Codex's OnceLock behavior: the first value in a logical turn wins,
    // and later metadata events cannot silently reroute the same turn.
    if (!this.state.turnState) this.state.turnState = turnState;
  }

  getTurnState(): string | null {
    return this.state.turnState;
  }

  private removeReusableStateFromCache(): void {
    if (this.state.key && reusableTurnSessions.get(this.state.key) === this.state) {
      reusableTurnSessions.delete(this.state.key);
    }
  }

  async getVerifiedRequestSession(
    callbacks: StreamCallbacks,
    signal?: AbortSignal,
    opts: { forceRefresh?: boolean } = {},
  ): Promise<OpenAIRequestSession> {
    const currentAccountKey = getCurrentAccountKey();
    const currentAuthSessionRevision = getOpenAIAuthSessionRevision();
    if (this.state.requestSession && !opts.forceRefresh) {
      const accountChanged = !!currentAccountKey && this.state.requestSession.accountKey !== currentAccountKey;
      if (
        this.state.authSessionRevision === currentAuthSessionRevision
        && !accountChanged
      ) {
        this.lastResolvedAuthSessionRevision = currentAuthSessionRevision;
        return this.state.requestSession;
      }

      const reason = this.state.authSessionRevision !== currentAuthSessionRevision
        ? "OpenAI authentication changed"
        : "selected account changed";
      log("info", `openai api: ${reason}; resetting cached OpenAI turn session`);
      if (accountChanged) {
        this.state.socket?.destroy();
        resetReusableTurnSessionState(this.state);
      } else {
        resetReusableTurnSessionAuthState(this.state);
      }
      this.state.inUse = true;
      this.resetIncrementalStateFields();
    }
    const previousRequestSession = this.state.requestSession;
    const previousAuthSessionRevision = this.state.authSessionRevision;
    const resolvedSession = await getVerifiedSessionWithRetries(callbacks, signal, opts);
    const resolvedAuthSessionRevision = getOpenAIAuthSessionRevision();
    if (sessionsHaveDifferentAccounts(previousRequestSession, resolvedSession)) {
      this.state.socket?.destroy();
      resetReusableTurnSessionState(this.state);
      this.state.inUse = true;
      this.resetIncrementalStateFields();
    } else if (previousRequestSession && previousAuthSessionRevision !== resolvedAuthSessionRevision) {
      resetReusableTurnSessionAuthState(this.state);
      this.state.inUse = true;
      this.resetIncrementalStateFields();
    }
    this.state.requestSession = resolvedSession;
    this.state.authSessionRevision = resolvedAuthSessionRevision;
    this.lastResolvedAuthSessionRevision = this.state.authSessionRevision;
    return this.state.requestSession;
  }

  async getSocketLease(
    session: OpenAIRequestSession,
    callbacks: StreamCallbacks,
    options: StreamOptions,
    awaitPrewarm = true,
  ): Promise<OpenAIWebSocketLease> {
    if (awaitPrewarm) await this.joinPrewarm(options);
    if (this.lastResolvedAuthSessionRevision !== getOpenAIAuthSessionRevision()) {
      throw new AuthError("OpenAI authentication changed while preparing the request; reconnecting with the updated session.");
    }
    const previousRequestSession = this.adoptReusableState(options);
    const reusableAuthChanged = this.state.authSessionRevision !== this.lastResolvedAuthSessionRevision;
    const accountChanged = sessionsHaveDifferentAccounts(previousRequestSession, session);
    if (accountChanged) {
      this.state.socket?.destroy();
      resetReusableTurnSessionState(this.state);
      this.state.inUse = true;
      this.resetIncrementalStateFields();
    } else if (reusableAuthChanged) {
      resetReusableTurnSessionAuthState(this.state);
      this.state.inUse = true;
      this.resetIncrementalStateFields();
    }
    this.state.requestSession = session;
    this.state.authSessionRevision = this.lastResolvedAuthSessionRevision;

    if (this.state.socket && !this.state.socket.isClosed()) {
      return { socket: this.state.socket, reused: true };
    }
    if (this.state.socket?.isClosed()) {
      // Match Codex's turn-session behavior: if the physical websocket died
      // between provider rounds, reconnect with the same turn-state header but
      // do not keep using `previous_response_id` on the fresh connection. The
      // safe fallback is a full replay on the new socket.
      this.state.socket.destroy();
      this.state.socket = null;
      this.resetIncrementalState();
    }

    const headers = {
      ...buildOpenAIRequestHeaders(session, options),
    };
    if (this.state.turnState) {
      headers["x-codex-turn-state"] = this.state.turnState;
    }
    const cookieHeader = buildCloudflareCookieHeader(responsesWebSocketUrl());
    if (cookieHeader) {
      headers.Cookie = cookieHeader;
    }

    const connection = await connectOpenAIWebSocket(responsesWebSocketUrl(), headers, options.signal);
    this.state.socket = connection.socket;
    storeCloudflareCookiesFromHeaders(responsesWebSocketUrl(), connection.headers);
    callbacks.onHeaders?.(connection.headers);
    const nextTurnState = connection.headers.get("x-codex-turn-state");
    if (nextTurnState && !this.state.turnState) {
      this.state.turnState = nextTurnState;
    }
    return { socket: this.state.socket, reused: false };
  }

  prepareRequestBody(fullRequestBody: Record<string, unknown>): Record<string, unknown> {
    const fullInput = Array.isArray(fullRequestBody.input) ? fullRequestBody.input : [];
    const fullInputItems = fullInput.length;
    const baseDiagnostics = {
      fullInputItems,
      ...diagnosticHashes(fullRequestBody, fullInput),
    };

    const fullReplay = (fallbackReason: string | null): Record<string, unknown> => {
      this.lastPrepareDiagnostics = {
        ...baseDiagnostics,
        usedIncremental: false,
        previousResponseIdUsed: false,
        incrementalInputItems: fullInputItems,
        fallbackReason,
      };
      return this.requestBodyWithTurnState(fullRequestBody);
    };

    if (!this.state.lastFullRequestBody || !this.state.lastResponseId) return fullReplay("no_previous_response");
    if (!valuesEqual(
      shapeForIncrementalComparison(this.state.lastFullRequestBody),
      shapeForIncrementalComparison(fullRequestBody),
    )) {
      return fullReplay("non_input_mismatch");
    }

    const previousInput = this.state.lastFullRequestBody.input;
    const currentInput = fullRequestBody.input;
    if (!Array.isArray(previousInput) || !Array.isArray(currentInput)) return fullReplay("input_not_array");
    const previousResponseOutputItems = this.state.lastResponseOutputItems;
    let deltaStart: number;
    if (previousResponseOutputItems) {
      const baseline = [...previousInput, ...previousResponseOutputItems];
      if (!inputStartsWith(currentInput, baseline)) return fullReplay("previous_output_baseline_mismatch");
      deltaStart = baseline.length;
    } else {
      if (!inputStartsWith(currentInput, previousInput)) return fullReplay("previous_input_mismatch");
      deltaStart = previousInput.length;
      while (deltaStart < currentInput.length && isKnownPreviousResponseOutputItem(currentInput[deltaStart])) {
        deltaStart += 1;
      }
    }
    const incrementalInput = currentInput.slice(deltaStart);
    if (incrementalInput.length === 0) return fullReplay("empty_incremental_input");

    this.lastPrepareDiagnostics = {
      ...baseDiagnostics,
      usedIncremental: true,
      previousResponseIdUsed: true,
      incrementalInputItems: incrementalInput.length,
      fallbackReason: null,
    };

    return {
      ...this.requestBodyWithTurnState(fullRequestBody),
      previous_response_id: this.state.lastResponseId,
      input: incrementalInput,
    };
  }

  recordSuccessfulRequest(fullRequestBody: Record<string, unknown>, result: StreamResult): void {
    const responseId = result.assistantProviderData?.openai?.responseId;
    this.state.lastFullRequestBody = fullRequestBody;
    this.state.lastResponseId = responseId || null;
    this.state.lastResponseOutputItems = result.responseOutputItems ?? null;
    if (this.lastPrepareDiagnostics) result.requestDiagnostics = this.lastPrepareDiagnostics;
    // Deliberately DO NOT close the socket here. `response.completed` marks
    // the end of one provider round, not necessarily the end of the user's
    // assistant message: if tools were requested, the next round must reuse this
    // websocket and send the tool-result delta on the same Codex turn session.
  }

  resetIncrementalState(): void {
    this.resetIncrementalStateFields();
    this.lastPrepareDiagnostics = null;
  }

  resetConnection(): void {
    clearReusableTurnSessionTimer(this.state);
    this.state.socket?.destroy();
    this.state.socket = null;
    this.resetIncrementalState();
  }

  resetAfterCompaction(): void {
    // Replacement history can never extend the previous response baseline.
    // Reconnect so request headers and body metadata agree on the new window.
    this.resetConnection();
  }

  close(): void {
    clearReusableTurnSessionTimer(this.state);
    this.state.inUse = false;
    // The Codex sticky-routing token is per logical turn. Preserve the parked
    // websocket and previous-response compression state, but never leak this
    // turn's routing token into the next user turn.
    this.state.turnState = null;

    if (!this.state.key) {
      this.state.socket?.close();
      this.state.socket = null;
      return;
    }

    if (!this.state.socket || this.state.socket.isClosed()) {
      this.removeReusableStateFromCache();
      resetReusableTurnSessionState(this.state);
      return;
    }

    // Refresh insertion order so pruning keeps the most recently parked sockets.
    reusableTurnSessions.delete(this.state.key);
    reusableTurnSessions.set(this.state.key, this.state);
    const timeoutMs = currentWebSocketIdleTimeoutMs();
    if (timeoutMs <= 0) {
      this.removeReusableStateFromCache();
      closeReusableTurnSession(this.state);
      return;
    }

    const state = this.state;
    const timer = setTimeout(() => {
      state.idleTimer = null;
      if (state.inUse) return;
      if (state.key && reusableTurnSessions.get(state.key) === state) {
        reusableTurnSessions.delete(state.key);
      }
      state.socket?.close();
      resetReusableTurnSessionState(state);
    }, timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    state.idleTimer = timer;
    pruneIdleSockets();
  }

  destroy(): void {
    this.removeReusableStateFromCache();
    destroyReusableTurnSession(this.state);
  }
}

function isOpenAIAuthFailure(err: unknown): boolean {
  return err instanceof AuthError || (err instanceof Error && err.name === "AuthError");
}

function isRetriableOpenAIHttpError(err: OpenAIWebSocketHttpError): boolean {
  // OpenAI/Cloudflare occasionally rejects the Codex websocket handshake with a
  // bare 403 and no response body. That has behaved like a transient edge
  // refusal rather than an authorization error, while descriptive 403 bodies
  // should still fail fast so the user sees the actual policy/auth message.
  // A /proxy link that stayed down through the forwarder's hold is waited for
  // by the turn (proxy-link-wait.ts), not retried here.
  if (isProviderProxyLinkDownMessage(err.body)) return false;
  return RETRIABLE_STATUS_CODES.has(err.status) || (err.status === 403 && err.body.trim() === "");
}

function formatOpenAIErrorBody(body: string): string {
  return body.trim() === "" ? "<empty body>" : body;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseEpochMs(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  // OpenAI currently returns seconds; accept milliseconds too for robustness.
  return value > 1_000_000_000_000 ? Math.round(value) : Math.round(value * 1000);
}

function parseDelayMs(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.round(value * 1000);
}

function parseOpenAIUsageLimitError(text: string, nowMs: number): OpenAIUsageLimitError | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }

  if (!isRecord(data) || !isRecord(data.error)) return null;
  const err = data.error;
  if (err.type !== "usage_limit_reached") return null;

  const resetAt = parseEpochMs(err.resets_at);
  const resetDelayFromBodyMs = parseDelayMs(err.resets_in_seconds);
  const resetDelayMs = resetAt != null
    ? Math.max(0, resetAt - nowMs) + USAGE_LIMIT_RESET_BUFFER_MS
    : resetDelayFromBodyMs != null
      ? resetDelayFromBodyMs + USAGE_LIMIT_RESET_BUFFER_MS
      : undefined;

  return {
    message: typeof err.message === "string" ? err.message : "OpenAI usage limit reached",
    ...(typeof err.plan_type === "string" ? { planType: err.plan_type } : {}),
    ...(resetAt != null ? { resetAt } : {}),
    ...(resetDelayMs != null ? { resetDelayMs } : {}),
  };
}

function parseOpenAIWebSocketConnectionLimitError(text: string): string | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }

  if (!isRecord(data) || !isRecord(data.error)) return null;
  const err = data.error;
  if (err.code !== WEBSOCKET_CONNECTION_LIMIT_REACHED_CODE) return null;
  return typeof err.message === "string" && err.message.length > 0
    ? err.message
    : WEBSOCKET_CONNECTION_LIMIT_REACHED_MESSAGE;
}

function shouldRetryOpenAIUsageLimitReset(): boolean {
  const config = readExocortexConfig();
  return config.providers?.openai?.retryOnUsageLimitReset === true;
}

function formatResetTime(resetAt?: number): string {
  if (resetAt == null) return "the usage window resets";
  return new Date(resetAt).toLocaleString();
}

function formatUsageLimitMessage(_limit: OpenAIUsageLimitError): string {
  return "OpenAI usage limit reached";
}

function abortableDelay(
  delayMs: number,
  signal?: AbortSignal,
  onStart?: () => void,
  onEnd?: () => void,
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  onStart?.();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      onEnd?.();
      resolve();
    }, delayMs);

    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      onEnd?.();
      reject(createAbortError());
    };

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function retryBackoff(
  attempt: number,
  errMsg: string,
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  opts: { notify?: boolean; delayMs?: number; maxAttempts?: number; displayAttempt?: number } = {},
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  const delay = opts.delayMs ?? (Math.min(1000 * Math.pow(2, attempt), 30000) + Math.random() * 1000);
  const delaySec = Math.round(delay / 1000);
  if (opts.notify !== false) {
    callbacks.onRetry?.(
      opts.displayAttempt ?? attempt + 1,
      opts.maxAttempts ?? MAX_RETRIES,
      errMsg,
      delaySec,
      { kind: "transient" },
    );
  }

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delay * (waitsForTest?.backoffScale ?? 1));

    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(createAbortError());
    };

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function waitForUsageLimitReset(
  limit: OpenAIUsageLimitError,
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  retry?: { attempt: number; maxAttempts: number },
): Promise<void> {
  if (limit.resetDelayMs == null) {
    throw new Error(`${limit.message}; reset time was not provided by OpenAI`);
  }

  const delaySec = Math.max(0, Math.ceil(limit.resetDelayMs / 1000));
  callbacks.onRetry?.(retry?.attempt ?? 1, retry?.maxAttempts ?? 1, formatUsageLimitMessage(limit), delaySec, {
    kind: "usage_limit_reset",
    ...(limit.resetAt != null ? { resetAt: limit.resetAt } : {}),
  });
  await abortableDelay(limit.resetDelayMs, signal, callbacks.onRetryWaitStart, callbacks.onRetryWaitEnd);
}

export function buildOpenAIInputForTest(messages: ApiMessage[]): unknown[] {
  return buildOpenAIInput(messages);
}

export function buildRequestBodyForTest(
  messages: ApiMessage[],
  model: ModelId,
  _maxTokens: number,
  options: StreamOptions,
): Record<string, unknown> {
  return buildRequestBody(messages, model, options);
}

/**
 * Core OpenAI transport loop once auth has already been resolved.
 *
 * Kept separate from streamMessage() so tests can exercise retry/abort
 * behavior without depending on auth state.
 */
export async function streamMessageWithSession(
  session: OpenAIRequestSession,
  messages: ApiMessage[],
  model: ModelId,
  callbacks: StreamCallbacks,
  options: StreamOptions = {},
): Promise<StreamResult> {
  ({ model, options } = resolveOpenAIRequestSelection(model, options));
  const { signal } = options;
  assertReplayScopeForSession(messages, model, session, options.accountScope);
  const turnSession = isOpenAITurnSession(options.turnSession) ? options.turnSession : null;
  const requestCallbacks = callbacksForSession(callbacks, session);
  let retryAttempt = 0;
  // API-key sessions use the public API over HTTPS (full replay each round).
  const publicApi = session.kind === "api_key";
  let useHttp = publicApi
    || Date.now() < httpFallbackUntilMs
    || (turnSession != null && httpFallbackTurnSessions.has(turnSession));
  if (useHttp && turnSession) {
    if (!publicApi) httpFallbackTurnSessions.add(turnSession);
    turnSession.resetConnection();
  }
  let silentStaleReconnects = 0;
  let retriedWithoutIncremental = false;
  const maxRetries = options.compaction ? Math.min(MAX_RETRIES, 2) : MAX_RETRIES;
  // Native compaction uses at most two WebSocket retries before switching to
  // HTTPS, but every transport draws from the operation-wide shared budget.
  const retryDisplayMaxAttempts = options.compaction ? maxRetries + 1 : maxRetries;
  const fullRequestBody = buildRequestBody(messages, model, options);
  const canRetryTransport = () => retryAttempt < maxRetries
    && hasCompactionRequestRemaining(options);
  const retryTransport = async (
    message: string,
    retryOptions: { notify?: boolean; delayMs?: number; displayMaxAttempts?: number } = {},
  ): Promise<void> => {
    const { displayMaxAttempts = retryDisplayMaxAttempts, ...backoffOptions } = retryOptions;
    const display = retryDisplay(options, retryAttempt + 1, displayMaxAttempts);
    await retryBackoff(retryAttempt++, message, requestCallbacks, signal, {
      ...backoffOptions,
      displayAttempt: display.attempt,
      maxAttempts: display.maxAttempts,
    });
  };

  while (true) {
    let socket: OpenAIWebSocketConnection | null = null;
    let connectionReused = false;
    let attemptedIncremental = false;
    try {
      if (signal?.aborted) throw createAbortError();
      if (useHttp) {
        // Full replay, never a previous_response_id from a different transport.
        // Keep this inside the shared retry/auth/usage-limit loop.
        return await streamMessageHttpWithSession(session, messages, model, callbacks, options);
      }
      consumeCompactionRequestAttempt(options);
      if (turnSession) {
        const lease = await turnSession.getSocketLease(session, requestCallbacks, options);
        socket = lease.socket;
        connectionReused = lease.reused;
      } else {
        const headers = {
          ...buildOpenAIRequestHeaders(session, options),
        };
        const cookieHeader = buildCloudflareCookieHeader(responsesWebSocketUrl());
        if (cookieHeader) {
          headers.Cookie = cookieHeader;
        }

        const connection = await connectOpenAIWebSocket(responsesWebSocketUrl(), headers, signal);
        socket = connection.socket;
        storeCloudflareCookiesFromHeaders(responsesWebSocketUrl(), connection.headers);
        requestCallbacks.onHeaders?.(connection.headers);
      }

      const requestBody = turnSession?.prepareRequestBody(fullRequestBody) ?? fullRequestBody;
      attemptedIncremental = typeof requestBody.previous_response_id === "string";
      const result = await readOpenAIResponsesWebSocket(socket, requestBody, requestCallbacks, {
        stallTimeoutMs: STREAM_STALL_TIMEOUT,
        connectionReused,
        signal,
        onTurnState: turnSession ? (turnState) => turnSession.recordTurnState(turnState) : undefined,
      });
      stampReplayScope(result, model, session);
      if (turnSession) {
        turnSession.recordSuccessfulRequest(fullRequestBody, result);
      } else {
        const input = Array.isArray(requestBody.input) ? requestBody.input : [];
        result.requestDiagnostics = {
          usedIncremental: false,
          previousResponseIdUsed: false,
          incrementalInputItems: input.length,
          fullInputItems: input.length,
          connectionReused,
          fallbackReason: null,
          ...diagnosticHashes(requestBody, input),
        };
      }
      if (result.requestDiagnostics) result.requestDiagnostics.connectionReused = connectionReused;
      // Non-turn-session calls own exactly one websocket/request and can close
      // immediately. Turn-session calls are different: the websocket is owned by
      // OpenAITurnSession and must survive across tool-result follow-up rounds
      // until the orchestrator closes the full assistant message session.
      if (!turnSession) socket.close();
      return result;
    } catch (err) {
      if (turnSession) turnSession.resetConnection();
      else socket?.destroy();
      if (signal?.aborted || isAbortLikeError(err)) throw err;
      if (isOpenAIAuthFailure(err)) throw err;
      if (!useHttp && !socket && !options.compaction
        && err instanceof OpenAIWebSocketHttpError
        && ((err.status >= 500 && isRetriableOpenAIHttpError(err)) || err.status === 426)) {
        // Only a rejected handshake is safe to switch automatically: no model
        // request was sent. Never turn a mid-response failure, auth rejection,
        // policy error, or rate limit into a cross-transport replay.
        useHttp = true;
        httpFallbackUntilMs = Date.now() + HTTP_FALLBACK_COOLDOWN_MS;
        if (turnSession) httpFallbackTurnSessions.add(turnSession);
        const message = `OpenAI WebSocket handshake failed (HTTP ${err.status}); switching to HTTPS`;
        log("warn", `openai api: ${message}; preferring HTTPS for 5 minutes`);
        requestCallbacks.onRetry?.(1, maxRetries, message, 0, { kind: "transient" });
        continue;
      }
      const retryableCompactionContextError = options.compaction === true
        && isContextWindowProviderError(err);
      if (isNonRetryableProviderError(err) && !retryableCompactionContextError) throw err;
      if (retryableCompactionContextError) {
        if (retryAttempt < MAX_RETRIES && hasCompactionRequestRemaining(options)) {
          const message = err.message;
          log("warn", `openai api: retrying native compaction after ${message} (attempt ${retryAttempt + 1}/${MAX_RETRIES})`);
          await retryTransport(message, { displayMaxAttempts: MAX_RETRIES });
          continue;
        }
        throw new OpenAIWebSocketRetriesExhaustedError(err);
      }
      if (turnSession && connectionReused && err instanceof OpenAIWebSocketClosedBeforeResponseStartedError) {
        if (canRetryTransport()) {
          const close = err.code != null ? `code=${err.code}` : "raw close";
          const reason = err.reason ? `, reason=${err.reason}` : "";
          const message = `stale reused OpenAI websocket closed before response started (${close}${reason})`;
          const notify = options.compaction || silentStaleReconnects > 0;
          log(notify ? "warn" : "info", `openai api: ${message}; reconnecting${notify ? ` (attempt ${retryAttempt + 1}/${maxRetries})` : " silently"}`);
          silentStaleReconnects += 1;
          // A stale close before response.created means this provider round did
          // not start. Reconnect quickly and full-replay on the new socket; only
          // surface UI retry markers if the supposedly one-off stale reconnect
          // repeats.
          await retryTransport(message, {
            notify,
            delayMs: notify ? undefined : 250 + Math.random() * 250,
          });
          continue;
        }
        throw options.compaction ? new OpenAIWebSocketRetriesExhaustedError(err) : err;
      }
      if (err instanceof OpenAIWebSocketHttpError) {
        const connectionLimitMessage = parseOpenAIWebSocketConnectionLimitError(err.body);
        if (!useHttp && connectionLimitMessage) {
          if (canRetryTransport()) {
            log("warn", `openai api: websocket connection limit reached; reconnecting (attempt ${retryAttempt + 1}/${maxRetries})`);
            await retryTransport(connectionLimitMessage);
            continue;
          }
          const exhausted = new Error(`${connectionLimitMessage} after ${maxRetries} retries`);
          throw options.compaction ? new OpenAIWebSocketRetriesExhaustedError(exhausted) : exhausted;
        }

        if (turnSession && attemptedIncremental && !retriedWithoutIncremental && (err.status === 400 || err.status === 404)) {
          if (!hasCompactionRequestRemaining(options)) {
            throw new OpenAICompactionRequestBudgetExhaustedError(err);
          }
          log("warn", `openai api: incremental websocket request failed with HTTP ${err.status}; retrying once with full replay`);
          if (options.compaction) {
            const display = retryDisplay(options, 1, 1);
            requestCallbacks.onRetry?.(
              display.attempt,
              display.maxAttempts,
              `OpenAI compaction incremental request failed with HTTP ${err.status}; switching to full replay`,
              0,
              { kind: "transient" },
            );
          }
          retriedWithoutIncremental = true;
          turnSession.resetIncrementalState();
          continue;
        }

        if (err.status === 401) {
          throw new AuthError(publicApi ? OPENAI_API_KEY_REJECTED : "OpenAI authentication failed. Re-run `bun run src/main.ts login openai`.");
        }

        const quotaError = publicApi ? openAIApiQuotaError(err) : null;
        if (quotaError) throw quotaError;

        if (err.status === 429) {
          const usageLimit = parseOpenAIUsageLimitError(err.body, Date.now());
          if (usageLimit) {
            if (!shouldRetryOpenAIUsageLimitReset()) {
              const resetHint = usageLimit.resetAt != null ? ` Reset: ${formatResetTime(usageLimit.resetAt)}.` : "";
              throw new Error(`${usageLimit.message}.${resetHint} Enable providers.openai.retryOnUsageLimitReset in config/config.json to keep the stream open until reset.`);
            }
            if (!hasCompactionRequestRemaining(options)) {
              throw new OpenAICompactionRequestBudgetExhaustedError(err);
            }
            const display = retryDisplay(options, 1, 1);
            await waitForUsageLimitReset(usageLimit, requestCallbacks, signal, display);
            continue;
          }

          if (canRetryTransport()) {
            await retryTransport("HTTP 429");
            continue;
          }
          const exhausted = new Error(`OpenAI API error (429) after ${maxRetries} retries: ${err.body.slice(0, 200)}`);
          throw options.compaction ? new OpenAIWebSocketRetriesExhaustedError(exhausted) : exhausted;
        }

        if (isRetriableOpenAIHttpError(err)) {
          if (canRetryTransport()) {
            await retryTransport(`HTTP ${err.status}`);
            continue;
          }
          const exhausted = new Error(`OpenAI API error (${err.status}) after ${maxRetries} retries: ${formatOpenAIErrorBody(err.body).slice(0, 200)}`);
          throw options.compaction ? new OpenAIWebSocketRetriesExhaustedError(exhausted) : exhausted;
        }

        throw new Error(`OpenAI API error (${err.status}): ${formatOpenAIErrorBody(err.body)}`);
      }

      if (canRetryTransport()) {
        const message = err instanceof Error ? err.message : String(err);
        log("warn", `openai api: retrying websocket request after ${message} (attempt ${retryAttempt + 1}/${maxRetries})`);
        await retryTransport(message);
        continue;
      }
      throw options.compaction ? new OpenAIWebSocketRetriesExhaustedError(err) : err;
    }
  }
}

async function getVerifiedSessionWithRetries(
  callbacks: StreamCallbacks,
  signal?: AbortSignal,
  opts: { forceRefresh?: boolean } = {},
): Promise<OpenAIRequestSession> {
  let retryAttempt = 0;

  while (true) {
    try {
      return await getVerifiedSession(opts);
    } catch (err) {
      if (signal?.aborted || isAbortLikeError(err) || isNonRetryableProviderError(err) || isOpenAIAuthFailure(err)) throw err;
      if (retryAttempt < MAX_RETRIES) {
        await retryBackoff(retryAttempt++, err instanceof Error ? err.message : String(err), callbacks, signal);
        continue;
      }
      throw err;
    }
  }
}

export async function streamMessage(
  messages: ApiMessage[],
  model: ModelId,
  callbacks: StreamCallbacks,
  options: StreamOptions = {},
): Promise<StreamResult> {
  // Conversation turns on Codex's own harness (docs/codex-harness.md).
  if (codexHandlesRequest(model, options)) return streamCodexMessage(messages, model, callbacks, options);
  if (options.effort === "persistent" && options.tracking?.source === "conversation" && !options.compaction) {
    throw new NonRetryableProviderError("Persistent effort requires a Codex conversation without /proxy. Select another /effort or use the Codex harness.");
  }
  ({ model, options } = resolveOpenAIRequestSelection(model, options));
  const { signal } = options;
  const turnSession = isOpenAITurnSession(options.turnSession) ? options.turnSession : null;
  // Join before auth resolution too, so a rapid submit does not duplicate a
  // cold background auth verification/refresh followed by another handshake.
  await turnSession?.joinPrewarm(options);
  const session = turnSession
    ? await turnSession.getVerifiedRequestSession(callbacks, signal)
    : await getVerifiedSessionWithRetries(callbacks, signal);
  let useHttpFallback = options.preferHttp && !turnSession && (!options.tools || options.tools.length === 0);
  const sendWithSession = async (requestSession: OpenAIRequestSession): Promise<StreamResult> => {
    if (useHttpFallback) {
      return streamMessageHttpWithSession(requestSession, messages, model, callbacks, {
        ...options,
        turnSession: undefined,
        preferHttp: true,
      });
    }
    try {
      return await streamMessageWithSession(requestSession, messages, model, callbacks, options);
    } catch (error) {
      if (!options.compaction || !(error instanceof OpenAIWebSocketRetriesExhaustedError)) throw error;
      if (!hasCompactionRequestRemaining(options)) {
        throw new OpenAICompactionRequestBudgetExhaustedError(error);
      }
      useHttpFallback = true;
      await turnSession?.resetAfterCompaction?.();
      log("warn", "openai api: websocket retries exhausted for remote compaction; retrying over HTTPS");
      const display = retryDisplay(options, 3, 3);
      callbacks.onRetry?.(
        display.attempt,
        display.maxAttempts,
        "OpenAI compaction WebSocket retries exhausted; switching to HTTPS",
        0,
        { kind: "transient" },
      );
      return streamMessageHttpWithSession(requestSession, messages, model, callbacks, {
        ...options,
        turnSession: undefined,
        preferHttp: true,
      });
    }
  };
  try {
    return await sendWithSession(session);
  } catch (err) {
    if (!isOpenAIAuthFailure(err)) throw err;
    if (!hasCompactionRequestRemaining(options)) {
      throw new OpenAICompactionRequestBudgetExhaustedError(err);
    }

    const refreshed = await (turnSession
      ? turnSession.getVerifiedRequestSession(callbacks, signal, { forceRefresh: true })
      : getVerifiedSessionWithRetries(callbacks, signal, { forceRefresh: true })).catch(() => null);
    if (!refreshed) throw err;
    if (refreshed.accessToken === session.accessToken && refreshed.accountId === session.accountId) {
      throw err;
    }

    if (options.compaction) {
      const display = retryDisplay(options, 1, 1);
      callbacks.onRetry?.(
        display.attempt,
        display.maxAttempts,
        "OpenAI authentication was refreshed during server-side compaction",
        0,
        { kind: "transient" },
      );
    }

    return sendWithSession(refreshed);
  }
}
