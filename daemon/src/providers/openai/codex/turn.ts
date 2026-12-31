/**
 * One conversation turn on Codex's own harness (docs/codex-harness.md).
 *
 * The turn runs on the conversation's Codex thread (prompt.ts picks it or
 * starts a new one), in the conversation's workspace, with Codex's own system
 * prompt and tools, Exocortex's instructions as developer instructions and
 * Exocortex's host tools (exo, chrono, ...) as dynamic tools, which the turn's
 * tool executor runs. Direct steers go in immediately and next-turn messages
 * at a tool call. Codex takes them at its next model request. Every tool call of
 * Codex passes Exocortex's safety hook (hook.ts).
 */

import { supportsNativeAudio } from "@exocortex/shared/messages";
import { estimateContextTokens } from "../../../context-compaction";
import { getMaxContext } from "../../registry";
import { log } from "../../../log";
import { createAbortError, raceAbort } from "../../../abort";
import { connectivity } from "../../../connectivity";
import type { ApiMessage, ModelId } from "../../../messages";
import { hostToolDefs, hostToolServerInstructions, type ToolDef } from "../../anthropic/host-tools";
import { rememberHostToolAttachments } from "../../anthropic/host-tool-attachments";
import { needsHardwareKey, AuthError, NonRetryableProviderError, ContextWindowProviderError } from "../../errors";
import type { QueuedInput, StreamCallbacks, StreamOptions, StreamResult } from "../../types";
import { supportsOpenAIFastServiceTier, supportsOpenAIMaxReasoningEffort } from "../capabilities";
import { codexDeveloperInstructions, codexHistoryItems, codexInstructionsItem, invalidateThreadHead, planCodexThread, queuedCodexInput, splitCodexPending, type CodexPromptPlan, type CodexUserInput } from "./prompt";
import { getCodexServer, type CodexAppServer, type CodexAuth, type CodexChatGPTRefresher } from "./server";
import { closeOpenTools, codexToolCall, commitInterruptedTurn, createCodexStreamState, discardUnfinishedText, finishCodexTurn, noteQueuedInputTaken, pushCodexNotification, type CodexBillingTier, type CodexStreamState } from "./stream";

type Json = Record<string, unknown>;

export interface CodexTurnAuth {
  auth: CodexAuth;
  /** Answers Codex's token refresh requests on a ChatGPT login. */
  refresher?: CodexChatGPTRefresher;
  /** API-key ledger account (api-key-usage.ts); null on a ChatGPT login, which the ledger does not count. */
  accountKey: string | null;
  /**
   * Which login a thread belongs to, for the logins whose threads cannot carry
   * over (a ChatGPT account); null keeps API-key threads' existing fingerprint.
   */
  threadScope?: string | null;
}

/** How a running turn is watched (see the Gemini equivalent in ../../gemini/session.ts). */
export interface CodexTurnWatch {
  tickMs: number;
  silentMs: number;
  /** How long an interrupted turn may take to end before the turn stops waiting for it. */
  cancelGraceMs: number;
  /** A thread idle this long is unloaded from the app-server. */
  idleUnloadMs: number;
  isOnline(): boolean;
}

const DEFAULT_WATCH: CodexTurnWatch = {
  tickMs: 15_000,
  silentMs: 90_000,
  cancelGraceMs: 15_000,
  idleUnloadMs: 30 * 60_000,
  isOnline: () => connectivity.isOnline(),
};

let watch: CodexTurnWatch = DEFAULT_WATCH;

export function setCodexTurnWatchForTest(next: Partial<CodexTurnWatch> | null): void {
  watch = next ? { ...DEFAULT_WATCH, ...next } : DEFAULT_WATCH;
}

/** Codex retries a dropped model stream itself this many times (its stream_max_retries default). */
const CODEX_STREAM_RETRIES = 5;

const runningConversations = new Set<string>();
const idleTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** Thread settings Exocortex fixes for every thread (features are off in its Codex home's config, binary.ts). */
function threadSettings(cwd: string): Json {
  return { cwd, approvalPolicy: "never", sandbox: "danger-full-access" };
}

/** Ultra is plain max (Codex's own Ultra turns on its subagents); max falls back to xhigh where a model lacks it. */
export function codexEffort(effort: StreamOptions["effort"], model: ModelId): string | undefined {
  if (!effort) return undefined;
  if (effort === "ultra" || effort === "max") return supportsOpenAIMaxReasoningEffort(model) ? "max" : "xhigh";
  return effort;
}

export function codexServiceTier(tier: StreamOptions["serviceTier"], model: ModelId): { wire: string | null; billing: CodexBillingTier } {
  if (!tier || !supportsOpenAIFastServiceTier(model)) return { wire: null, billing: "standard" };
  return tier === "fast" ? { wire: "priority", billing: "fast" } : { wire: "ultrafast", billing: "ultrafast" };
}

function developerInstructions(system: string, tools: readonly ToolDef[]): string {
  return codexDeveloperInstructions(system, hostToolServerInstructions(tools));
}

function dynamicTools(tools: readonly ToolDef[]): Json[] {
  return tools.map(tool => ({ type: "function", name: tool.name, description: tool.description, inputSchema: tool.input_schema }));
}

/** The ChatGPT plan is at its usage limit: the turn can go on after the reset (api.ts). */
export class CodexUsageLimitError extends NonRetryableProviderError {}

/** A Codex turn error as the error Exocortex acts on. */
export function translateCodexError(error: Json | null | undefined, login: CodexAuth["type"] = "apiKey"): Error {
  const message = typeof error?.message === "string" && error.message ? error.message : "Codex ended the turn with an error.";
  const details = typeof error?.additionalDetails === "string" && error.additionalDetails ? ` (${error.additionalDetails})` : "";
  if (needsHardwareKey(message)) return new NonRetryableProviderError(`Codex: ${message}${details}`);
  const info = error?.codexErrorInfo;
  const kind = typeof info === "string" ? info : info && typeof info === "object" ? Object.keys(info)[0] : null;
  switch (kind) {
    case "unauthorized":
      if (login === "chatgptAuthTokens") return new AuthError(`The ChatGPT login was rejected by Codex: ${message}. Log in again with \`/login openai\`.`);
      return new AuthError(`The OpenAI API key was rejected by Codex: ${message}. Log in again with \`/login openai key <api-key>\`.`);
    case "usageLimitExceeded":
    case "apiKeySpendLimitExceeded":
    case "projectSpendLimitExceeded":
    case "organizationSpendLimitExceeded":
    case "sessionBudgetExceeded":
      if (login === "chatgptAuthTokens") {
        const text = `ChatGPT usage limit reached: ${message}`;
        return kind === "usageLimitExceeded" ? new CodexUsageLimitError(text) : new NonRetryableProviderError(text);
      }
      return new NonRetryableProviderError(`OpenAI API quota exhausted for this API key: ${message}`);
    case "contextWindowExceeded":
      return new ContextWindowProviderError(`Codex: ${message}`);
    case "modelNotFound":
    case "badRequest":
    case "cyberPolicy":
    case "bioPolicy":
    case "misalignmentPolicyViolation":
    case "tooManyDenials":
      return new NonRetryableProviderError(`Codex: ${message}${details}`);
    case "httpConnectionFailed":
    case "responseStreamConnectionFailed":
    case "responseStreamDisconnected":
    case "responseTooManyFailedAttempts": {
      const status = info && typeof info === "object" ? ((info as Json)[kind] as Json | undefined)?.httpStatusCode : null;
      if (typeof status === "number") return Object.assign(new Error(`Codex: ${message}${details}`), { status });
      // No HTTP response: the request may never have reached OpenAI.
      return Object.assign(new Error(`Codex could not reach OpenAI (connection reset): ${message}${details}`), { code: "ECONNRESET" });
    }
    default:
      return new Error(`Codex: ${message}${details}`);
  }
}

function scheduleUnload(server: CodexAppServer, threadId: string): void {
  clearTimeout(idleTimers.get(threadId));
  const timer = setTimeout(() => {
    idleTimers.delete(threadId);
    if (server.closed || !server.loadedThreads.has(threadId)) return;
    server.loadedThreads.delete(threadId);
    void server.request("thread/unsubscribe", { threadId }).catch(() => {});
  }, watch.idleUnloadMs);
  timer.unref?.();
  idleTimers.set(threadId, timer);
}

interface ThreadChoice {
  fingerprint: string;
  shape: string;
  toolShape: string;
  hasNativeAudio?: boolean;
  /** Instructions the thread has not been told yet. */
  newInstructions?: string;
  threadId: string;
  /** The exact head selected for continuation. A fork has its own id. */
  resumeMark?: string;
  pending: ApiMessage[];
  mode: "continued" | "forked" | "new thread";
}

type ForkPlan = NonNullable<CodexPromptPlan["fork"]>;

async function forkTurnId(server: CodexAppServer, { source, through }: ForkPlan, signal?: AbortSignal): Promise<string> {
  if ("turnId" in through) return through.turnId;

  // For pre-upgrade conversations, Codex's summary view includes the final
  // assistant text. Match it and the completion second, never a turn count
  // (a single Codex turn can contain multiple steered user messages).
  type Turn = { id: string; status: string; completedAt: number | null; items: Json[] };
  let cursor: string | null = null;
  let match: string | undefined;
  do {
    const page: { data: Turn[]; nextCursor: string | null } = await server.request("thread/turns/list", {
      threadId: source.threadId, sortDirection: "desc", itemsView: "summary", limit: 20, cursor,
    });
    if (signal?.aborted) throw createAbortError();
    const matches = page.data.filter(turn => turn.status === "completed" && turn.completedAt === through.completedAt
      && turn.items.findLast(item => item.type === "agentMessage")?.text === through.text);
    if (matches.length > 1 || (match && matches.length)) throw new Error("Ambiguous Codex turn");
    match ??= matches[0]?.id;
    if (page.data.some(turn => turn.completedAt != null && turn.completedAt < through.completedAt)) break;
    cursor = page.nextCursor;
  } while (cursor);
  if (!match) throw new Error("No completed Codex turn matches the saved answer");
  return match;
}

/**
 * A delayed start or resume can succeed after Stop. Until a turn claims
 * the thread it is idle. A newer turn may already have claimed the same id.
 */
function registerLoadedThread(server: CodexAppServer, threadId: string): void {
  if (server.closed || server.loadedThreads.has(threadId)) return;
  server.loadedThreads.add(threadId);
  scheduleUnload(server, threadId);
}

async function openThread(server: CodexAppServer, messages: ApiMessage[], model: ModelId, cwd: string, system: string, tools: ToolDef[],
  scope: string | null | undefined, { signal, wholeHistory }: StreamOptions,
): Promise<ThreadChoice> {
  const plan = planCodexThread(messages, cwd, system, tools, scope);
  const { shape, toolShape } = plan;
  const instructions = developerInstructions(system, tools);
  // A resumed or forked thread would still send its old audio to a text-only model.
  const hasNativeAudio = (plan.resume ?? plan.fork?.source)?.hasNativeAudio;
  const compatible = !hasNativeAudio || supportsNativeAudio("openai", model);
  const continued = { hasNativeAudio, ...(plan.newInstructions ? { newInstructions: instructions } : {}) };
  if (compatible && plan.resume) {
    const { threadId } = plan.resume;
    // A thread that was told the current instructions is marked with them.
    const fingerprint = plan.newInstructions ? plan.fingerprint : plan.resume.fingerprint;
    if (server.loadedThreads.has(threadId) && !plan.newInstructions) return { threadId, resumeMark: plan.resume.mark, fingerprint, shape, toolShape, hasNativeAudio, pending: plan.pending, mode: "continued" };
    try {
      let current = threadId;
      if (server.loadedThreads.has(threadId)) {
        // A loaded thread keeps the instructions it compacts with; a fork takes new ones.
        const { thread } = await server.request<{ thread: { id: string } }>("thread/fork", {
          threadId, model, ...threadSettings(cwd), developerInstructions: instructions || null, excludeTurns: true,
        });
        if (!thread?.id || thread.id === threadId) throw new Error("Codex did not create a separate thread");
        current = thread.id;
      } else {
        await server.request("thread/resume", {
          threadId, model, ...threadSettings(cwd), ...(plan.newInstructions ? { developerInstructions: instructions || null } : {}), excludeTurns: true,
        });
      }
      registerLoadedThread(server, current);
      return {
        threadId: current, fingerprint, shape, toolShape, ...continued, pending: plan.pending,
        ...(current === threadId ? { mode: "continued", resumeMark: plan.resume.mark } : { mode: "forked" }),
      };
    } catch (error) {
      if (signal?.aborted) throw createAbortError();
      log("warn", `codex: resuming thread ${threadId} failed (${error instanceof Error ? error.message : error}); starting a new one`);
    }
  }
  if (compatible && plan.fork) {
    const { source } = plan.fork;
    try {
      const lastTurnId = await forkTurnId(server, plan.fork, signal);
      if (signal?.aborted) throw createAbortError();
      const { thread } = await server.request<{ thread: { id: string } }>("thread/fork", {
        threadId: source.threadId, lastTurnId, model, ...threadSettings(cwd),
        developerInstructions: instructions || null, excludeTurns: true,
      });
      const threadId = thread.id;
      if (!threadId || threadId === source.threadId) throw new Error("Codex did not create a separate thread");
      // An older binary can ignore lastTurnId. Never send the edit into a
      // branch that still contains a discarded turn.
      try {
        if (signal?.aborted) throw createAbortError();
        const tip = await raceAbort(server.request<{ data: { id: string }[] }>("thread/turns/list", {
          threadId, sortDirection: "desc", itemsView: "notLoaded", limit: 1,
        }), signal);
        if (tip.data[0]?.id !== lastTurnId) throw new Error("Codex fork ended at the wrong turn");
      } catch (error) {
        void server.request("thread/unsubscribe", { threadId }).catch(() => {});
        throw error;
      }
      registerLoadedThread(server, threadId);
      return { threadId, fingerprint: plan.newInstructions ? plan.fingerprint : source.fingerprint, shape, toolShape, ...continued, pending: plan.pending, mode: "forked" };
    } catch (error) {
      if (signal?.aborted) throw createAbortError();
      log("warn", `codex: forking thread ${source.threadId} failed (${error instanceof Error ? error.message : error}); starting a new one`);
    }
  }
  // Preflight may have counted only pending input. A missing rollout or
  // account change can turn that into a full replay after preflight.
  if ((plan.resume || plan.fork) && wholeHistory) messages = await wholeHistory(messages);
  if (signal?.aborted) throw createAbortError();
  const projected = estimateContextTokens(messages, "openai") + Math.ceil((system.length + JSON.stringify(tools).length) / 4);
  if (projected >= (getMaxContext("openai", model) ?? 160_000)) {
    throw new ContextWindowProviderError("Codex needs a smaller checkpoint before starting a new thread.");
  }
  const started = await server.request<Json>("thread/start", {
    model,
    ...threadSettings(cwd),
    developerInstructions: instructions || null,
    dynamicTools: dynamicTools(tools),
    ephemeral: false,
    serviceName: "exocortex",
  });
  const threadId = (started.thread as Json | undefined)?.id;
  if (typeof threadId !== "string") throw new Error("Codex started no thread.");
  registerLoadedThread(server, threadId);
  return { threadId, fingerprint: plan.fingerprint, shape, toolShape, pending: messages, mode: "new thread" };
}

async function injectHistory(server: CodexAppServer, choice: ThreadChoice, items: ReturnType<typeof codexHistoryItems>, signal?: AbortSignal): Promise<void> {
  const { threadId, resumeMark } = choice;
  if (!choice.newInstructions && items.length === 0) return;
  if (signal?.aborted) throw createAbortError();
  // Once submitted, the write can land even after Stop. A retry must
  // fork at the saved turn instead of appending the same history twice.
  if (resumeMark !== undefined && !invalidateThreadHead(threadId, resumeMark)) {
    throw new Error("The Codex thread advanced before history could be injected.");
  }
  const inject = (batch: unknown[]) => {
    if (signal?.aborted) throw createAbortError();
    return raceAbort(server.request("thread/inject_items", { threadId, items: batch }), signal);
  };
  if (choice.newInstructions) await inject([codexInstructionsItem(choice.newInstructions)]);
  if (items.length === 0) return;
  try {
    await inject(items);
  } catch (error) {
    if (signal?.aborted || !items.some(item => item.type === "compaction")) throw error;
    // A checkpoint Codex would not take: the history after it still goes in.
    log("warn", `codex: injecting history with its compaction checkpoint failed (${error instanceof Error ? error.message : error}); injecting it without`);
    await inject(items.filter(item => item.type !== "compaction"));
  }
}

export async function runCodexTurn(
  convId: string,
  messages: ApiMessage[],
  model: ModelId,
  callbacks: StreamCallbacks,
  options: StreamOptions,
  auth: CodexTurnAuth,
): Promise<StreamResult> {
  const { signal } = options;
  if (signal?.aborted) throw createAbortError();
  if (runningConversations.has(convId)) throw new Error("A Codex turn is already running for this conversation.");
  runningConversations.add(convId);
  try {
    return await runTurn(convId, messages, model, callbacks, options, auth);
  } finally {
    runningConversations.delete(convId);
  }
}

async function runTurn(
  convId: string,
  messages: ApiMessage[],
  model: ModelId,
  callbacks: StreamCallbacks,
  options: StreamOptions,
  auth: CodexTurnAuth,
): Promise<StreamResult> {
  const { signal } = options;
  const cwd = options.workingDirectory ?? process.cwd();
  const system = options.system ?? "";
  const tools = hostToolDefs(options.tools);
  const server = await raceAbort(getCodexServer(auth.auth, auth.refresher), signal);
  if (signal?.aborted) throw createAbortError();
  const choice = await raceAbort(openThread(server, messages, model, cwd, system, tools, auth.threadScope, options), signal);
  if (signal?.aborted) throw createAbortError();
  const { threadId, fingerprint, shape, toolShape } = choice;
  clearTimeout(idleTimers.get(threadId));
  const nativeAudio = supportsNativeAudio("openai", model);
  const { history, input } = splitCodexPending(choice.pending, nativeAudio);
  const items = codexHistoryItems(history, nativeAudio);
  try {
    await injectHistory(server, choice, items, signal);
    if (signal?.aborted) throw createAbortError();
  } catch (error) {
    if (!server.closed) scheduleUnload(server, threadId);
    throw error;
  }

  const tier = codexServiceTier(options.serviceTier, model);
  const state = createCodexStreamState(callbacks, {
    cwd, threadId, fingerprint, shape, toolShape, model, accountKey: auth.accountKey, billingTier: tier.billing, conversationId: convId,
  });
  state.hasNativeAudio = choice.hasNativeAudio || input.some(part => part.type === "audio")
    || items.some(item => item.type === "message" && item.role === "user" && item.content.some(part => part.type === "input_audio"));
  log("info", `codex: turn for ${convId} (model=${model}, effort=${options.effort ?? "default"}, cwd=${cwd}, thread=${threadId}, ${choice.mode}${choice.newInstructions ? " with new instructions" : ""}, pending=${choice.pending.length}, history items=${history.length})`);

  let turnId: string | null = null;
  let settle!: (value: { status: string; error: Json | null }) => void;
  let fail!: (error: Error) => void;
  const completed = new Promise<{ status: string; error: Json | null }>((resolve, reject) => { settle = resolve; fail = reject; });
  completed.catch(() => {});

  // Queued input steered into the turn, by its queue id, until Codex takes it in.
  const steered = new Map<string, { queued: QueuedInput; parts: CodexUserInput[] }>();
  // Acknowledgement can precede durable dequeue. Queue observers fire for
  // other conversations too, so reserve each id for this entire turn.
  const submitted = new Set<string>();
  const hostCalls = new Set<string>();
  // Yielding drops a call from hostCalls, but never makes it safe to run again.
  const requestedHostCalls = new Set<string>();
  // The app-server can end the turn without aborting the caller's signal.
  const hostLifetime = new AbortController();
  const hostSignal = signal ? AbortSignal.any([signal, hostLifetime.signal]) : hostLifetime.signal;
  let sawUserMessage = false;
  const userItems = new Map<string, "seen" | "taken">();
  /** Notifications held while a taken queued message is committed. */
  let backlog: { method: string; params: Json }[] | null = null;
  let lastError: Json | null = null;
  let retries = 0;

  const route = (method: string, params: Json): void => {
    if (backlog) {
      backlog.push({ method, params });
      return;
    }
    switch (method) {
      case "turn/started":
        steerPending();
        return;
      case "turn/completed": {
        const turn = (params.turn as Json | undefined) ?? {};
        pushCodexNotification(state, method, params);
        settle({ status: String(turn.status ?? "completed"), error: (turn.error as Json | null | undefined) ?? lastError });
        return;
      }
      case "error": {
        const error = (params.error as Json | undefined) ?? {};
        if (params.willRetry === true) {
          retries += 1;
          const kept = discardUnfinishedText(state);
          callbacks.onRetry?.(retries, CODEX_STREAM_RETRIES, String(error.message ?? "Codex is retrying the request"), 0, { kind: "transient", sameTurn: true });
          if (kept.length) callbacks.onBlocksUpdate?.(kept);
        } else {
          lastError = error;
        }
        return;
      }
      case "exocortex/serverExited":
        fail(new Error(`The Codex app-server exited mid-turn (code ${String(params.code)})${params.stderr ? `: ${String(params.stderr)}` : ""}`));
        return;
      case "item/started":
      case "item/completed": {
        const item = params.item as Json | undefined;
        if (item?.type === "userMessage" && (method === "item/started" || (typeof item.clientId === "string" && item.clientId))) {
          // Never match repeated text twice. A completion can still carry
          // the first explicit receipt for an otherwise anonymous start.
          const id = typeof item.id === "string" && item.id;
          const prior = id && userItems.get(id);
          if (prior === "taken" || (prior === "seen" && !item.clientId)) return;
          const initial = !sawUserMessage && !item.clientId;
          sawUserMessage = true;
          const taken = !initial && takeSteered(item);
          if (id) userItems.set(id, taken ? "taken" : "seen");
          if (taken) return;
        }
        break;
      }
    }
    pushCodexNotification(state, method, params);
  };

  /** Taken while a command of the open round still ran: delivered once the round closes. */
  let deferredTaken: QueuedInput[] = [];
  /** The latest delivery of taken queued messages; the turn ends after it. */
  let delivery: Promise<void> = Promise.resolve();

  /** Commit taken queued messages to the conversation, holding notifications until they are in. */
  const deliverTaken = (inputs: QueuedInput[]): void => {
    const onQueuedInput = callbacks.onQueuedInput;
    if (!onQueuedInput || inputs.length === 0) return;
    backlog ??= [];
    delivery = onQueuedInput(inputs).then(() => {
      const held = backlog ?? [];
      backlog = null;
      for (const next of held) route(next.method, next.params);
    });
    // Wake a turn still awaiting completion. If it has already settled,
    // awaiting delivery itself must still surface the failure.
    delivery.catch((error) => {
      backlog = null;
      fail(error instanceof Error ? error : new Error(String(error)));
    });
  };
  state.onRoundCommitted = () => {
    if (deferredTaken.length === 0 || state.openToolUses.size > 0) return;
    const inputs = deferredTaken;
    deferredTaken = [];
    deliverTaken(inputs);
  };

  /** A userMessage item that is a steered queued message: commit it where it joined. */
  const takeSteered = (item: Json): boolean => {
    const clientId = typeof item.clientId === "string" ? item.clientId : null;
    let receipt = clientId ? steered.get(clientId) : undefined;
    if (!clientId) {
      // Codex echoes the expanded parts, not the stored voice marker.
      const content = Array.isArray(item.content) ? item.content as Json[] : [];
      const text = content.filter(part => part.type === "text").map(part => String(part.text ?? "")).join("\n");
      const media = content.filter(part => part.type === "image" || part.type === "audio");
      receipt = [...steered.values()].find(({ parts }) => {
        const sentMedia = parts.filter(part => part.type !== "text");
        return sentMedia.length === media.length
          && sentMedia.every((part, i) => part.type === media[i].type && part.url === media[i].url)
          && parts.filter(part => part.type === "text").map(part => part.text).join("\n") === text;
      });
    }
    if (!receipt) return false;
    const input = receipt.queued;
    if (receipt.parts.some(part => part.type === "audio")) state.hasNativeAudio = true;
    steered.delete(input.id);
    noteQueuedInputTaken(state);
    // A yielded host call no longer marks a tool boundary for later input.
    for (const id of hostCalls) {
      if (state.toolNames.has(id) && !state.openToolUses.has(id)) hostCalls.delete(id);
    }
    // Mid-round (a command still running), it joins after the round's results.
    if (state.openToolUses.size > 0) deferredTaken.push(input);
    else deliverTaken([input]);
    return true;
  };

  const callHostTool = async (params: Json): Promise<Json> => {
    const callId = String(params.callId ?? "");
    const name = String(params.tool ?? "");
    const args = (params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? params.arguments : {}) as Json;
    const fail = (text: string): Json => ({ success: false, contentItems: [{ type: "inputText", text }] });
    if (!tools.some(tool => tool.name === name)) return fail(`Unknown tool: ${name}`);
    const execute = options.toolExecutor;
    if (!execute) return fail("No Exocortex turn is running to execute this tool.");
    try {
      const [result] = await execute([{ id: callId, name, input: args }], hostSignal);
      if (state.done || hostLifetime.signal.aborted) return inactiveTool;
      if (!result) return fail(`${name} returned no result.`);
      if (result.attachments?.length) rememberHostToolAttachments(callId, result.attachments);
      state.hostResults.set(callId, { name, input: args, output: result.output, isError: result.isError });
      const contentItems: Json[] = [{ type: "inputText", text: result.output }];
      if (result.image) contentItems.push({ type: "inputImage", imageUrl: `data:${result.image.mediaType};base64,${result.image.base64}` });
      return { success: !result.isError, contentItems };
    } catch (error) {
      if (state.done || hostLifetime.signal.aborted) return inactiveTool;
      const text = signal?.aborted ? "Interrupted before this tool call finished." : `${name} failed: ${error instanceof Error ? error.message : String(error)}`;
      state.hostResults.set(callId, { name, input: args, output: text, isError: true });
      return fail(text);
    }
  };

  const steerPending = (atTool = false): void => {
    const source = options.queuedInput;
    if (!source || !turnId || state.done || hostSignal.aborted) return;
    const inTool = atTool || state.openToolUses.size > 0 || hostCalls.size > 0;
    for (const queued of source.pending()) {
      if (submitted.has(queued.id)) continue;
      if (queued.timing !== "steer" && !inTool) continue;
      const steerInput = queuedCodexInput(queued, nativeAudio);
      if (steerInput.length === 0) continue;
      submitted.add(queued.id);
      steered.set(queued.id, { queued, parts: steerInput });
      server.request("turn/steer", { threadId, expectedTurnId: turnId, clientUserMessageId: queued.id, input: steerInput }).catch((error) => {
        // The turn is ending: the message stays queued for the next turn.
        steered.delete(queued.id);
        log("info", `codex: could not steer a queued message into ${convId}'s turn (${error instanceof Error ? error.message : error}); it waits for the next turn`);
      });
    }
  };

  // A resumed thread can still receive events and host requests from its
  // previous turn. Only our own turn/start reply identifies this turn.
  // Replay early frames in wire order, including a complete tool in one batch.
  const beforeStart: Array<{ method: string; params: Json; reply?: (result: Json | Promise<Json>) => void }> = [];
  function onNotification(method: string, params: Json): void {
    if (!turnId) {
      beforeStart.push({ method, params });
      return;
    }
    if (hostLifetime.signal.aborted) return;
    if (typeof params.turnId === "string" && params.turnId !== turnId) return;
    if ((method === "turn/started" || method === "turn/completed") && (params.turn as Json | undefined)?.id !== turnId) return;
    // End host work and stop admitting new frames at the wire boundary.
    // Earlier frames still drain in order behind any pending queue commit.
    if (method === "turn/completed" || method === "exocortex/serverExited") hostLifetime.abort();
    // Release on the wire even while transcript notifications are held for
    // a previous dequeue. A tool may have only a completion notification.
    if (method === "item/started" || method === "item/completed") {
      const item = params.item as Json | undefined;
      if (item && !state.toolNames.has(String(item.id ?? "")) && codexToolCall(item)) steerPending(true);
    }
    route(method, params);
  }

  const inactiveTool = { success: false, contentItems: [{ type: "inputText", text: "This Codex turn is no longer active." }] };
  async function onToolCall(params: Json): Promise<Json> {
    if (!turnId) return new Promise(resolve => beforeStart.push({ method: "item/tool/call", params, reply: resolve }));
    if (hostSignal.aborted || state.done || (typeof params.turnId === "string" && params.turnId !== turnId)) return inactiveTool;
    // The host call can arrive before its item. Write steers before the
    // tool reply lets Codex begin its next request.
    const id = String(params.callId ?? "");
    if (id && requestedHostCalls.has(id)) {
      return { success: false, contentItems: [{ type: "inputText", text: "This tool call was already requested. The original may have run." }] };
    }
    if (id) requestedHostCalls.add(id);
    hostCalls.add(id);
    try {
      steerPending();
      const reply = await callHostTool(params);
      const host = state.hostResults.get(id);
      if (host) {
        // The RPC reply lets Codex generate the answer. Close the tool
        // first so the answer starts a new round, even if only the start
        // arrived. A later item/completed for this id is a no-op.
        const item = { type: "dynamicToolCall", id, tool: host.name, arguments: host.input };
        if (!state.toolNames.has(id)) route("item/started", { item });
        route("item/completed", { item });
      }
      return reply;
    } finally {
      hostCalls.delete(id);
    }
  }
  const unlisten = server.listen(threadId, { onNotification, onToolCall }, state.conversationId);

  let cancelled = false;
  let cancelTimer: ReturnType<typeof setTimeout> | null = null;
  const interrupt = (id: string): void => {
    void server.request("turn/interrupt", { threadId, turnId: id }).catch(() => {});
  };
  const onAbort = (): void => {
    cancelled = true;
    state.cancelling = true;
    if (turnId) interrupt(turnId);
    // As Exocortex's own tools do, an interrupted turn stops what it started (Codex leaves yielded commands running).
    void server.request("thread/backgroundTerminals/clean", { threadId }).catch(() => {});
    cancelTimer ??= setTimeout(() => {
      // A queue save can hold completed tool results past the grace period.
      // End at the same wire boundary as a real interruption, behind those
      // frames. Before turn/start replies there is no transcript to drain.
      if (turnId) onNotification("turn/completed", { turn: { id: turnId, status: "interrupted" } });
      else settle({ status: "interrupted", error: null });
    }, watch.cancelGraceMs);
    cancelTimer.unref?.();
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  let lastTroubleAt = 0;
  const ticker = setInterval(() => {
    if (hostSignal.aborted || state.done) return;
    const now = state.now();
    if (state.openToolUses.size > 0) {
      // Codex's own tools are running: alive, however long they take.
      callbacks.onActivity?.();
      return;
    }
    if (now - state.lastUpdateAt < watch.silentMs) return;
    if (!watch.isOnline()) {
      // Silent because the network is down; Codex retries the request itself.
      callbacks.onActivity?.();
      return;
    }
    if (now - lastTroubleAt >= watch.silentMs) {
      lastTroubleAt = now;
      callbacks.onNetworkTrouble?.();
    }
  }, watch.tickMs);
  ticker.unref?.();

  // Codex has no withdrawal after turn/steer. A rejected request or a
  // turn ending without a receipt leaves the original queued and editable.
  const unsubscribe = options.queuedInput?.subscribe(() => steerPending(), {
    has: id => steered.has(id) || deferredTaken.some(input => input.id === id),
  });
  try {
    const params: Json = { threadId, input, model, summary: "auto" };
    const effort = codexEffort(options.effort, model);
    if (effort) params.effort = effort;
    if (tier.wire) params.serviceTierForTurn = tier.wire;
    const start = server.request<Json>("turn/start", params);
    // Before the start reply, all wire notifications are buffered. Only
    // cancellation can settle completed here. Respect its grace deadline
    // even if Codex is waiting for one of our buffered host tool replies.
    const started = await Promise.race([start, completed.then(() => null)]);
    if (!started) {
      // The start may still succeed after we release those requests in
      // finally. Interrupt only its own id, never a newer turn on the thread.
      void start.then(reply => {
        const id = (reply.turn as Json | undefined)?.id;
        if (typeof id === "string" && id) interrupt(id);
      }, () => {});
      throw createAbortError();
    }
    const id = (started.turn as Json | undefined)?.id;
    if (typeof id !== "string" || !id) throw new Error("Codex started no turn.");
    turnId = id;
    if (cancelled) interrupt(turnId);
    for (const event of beforeStart) {
      if (event.reply) event.reply(onToolCall(event.params));
      else onNotification(event.method, event.params);
    }
    beforeStart.length = 0;
    steerPending();
    const outcome = await completed;
    if (cancelled || signal?.aborted) throw createAbortError();
    if (outcome.status === "completed") {
      closeOpenTools(state, "ended");
      await delivery;
      if (cancelled || signal?.aborted) throw createAbortError();
      return finishCodexTurn(state, turnId);
    }
    if (outcome.status === "interrupted") throw new Error("Codex interrupted the turn.");
    throw translateCodexError(outcome.error, auth.auth.type);
  } catch (error) {
    // Closing an interrupted tool can release a deferred dequeue too.
    if (!state.done) commitInterruptedTurn(state);
    try {
      await delivery;
    } finally {
      if (cancelled || signal?.aborted) throw createAbortError();
    }
    throw error;
  } finally {
    hostLifetime.abort();
    clearInterval(ticker);
    if (cancelTimer) clearTimeout(cancelTimer);
    signal?.removeEventListener("abort", onAbort);
    unsubscribe?.();
    unlisten();
    // If turn/start failed, release any host requests still waiting for it.
    for (const event of beforeStart) event.reply?.(inactiveTool);
    if (steered.size > 0) log("info", `codex: ${steered.size} steered message(s) were not taken into ${convId}'s turn; they stay queued`);
    if (!server.closed) scheduleUnload(server, threadId);
  }
}

/** For tests and shutdown. */
export function codexTurnRunning(convId: string): boolean {
  return runningConversations.has(convId);
}

export type { CodexStreamState };
