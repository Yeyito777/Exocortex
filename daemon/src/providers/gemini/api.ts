/**
 * Gemini provider backed by the Antigravity CLI (`agy acp`), Google's
 * official agent CLI for Google AI Pro/Ultra plans, over the Agent Client
 * Protocol.
 *
 * Conversation turns run the CLI's own agent (its system prompt, tools,
 * GEMINI.md/AGENTS.md and skills) in the conversation's workspace, with
 * Exocortex's instructions appended to its system prompt and Exocortex's host
 * tools (exo, chrono, ...) offered over MCP; Exocortex streams and records
 * what it does (session.ts, stream.ts). One-shot helper requests (titles,
 * summaries, compaction) run in a throwaway session.
 *
 * Every request goes through the CLI's own Google sign-in, so it draws on
 * the plan's quota; API-key environment overrides are stripped (cli.ts), and
 * the CLI's AI-credit overage stays off (its default).
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { log } from "../../log";
import { createAbortError } from "../../abort";
import type { ApiMessage, ModelId } from "../../messages";
import type { StreamCallbacks, StreamOptions, StreamResult } from "../types";
import { getModelInfo } from "../registry";
import { hostToolDefs } from "../anthropic/host-tools";
import { getAppRecord } from "../../app-registry";
import { geminiProxyAlias, geminiProxyTrusted, reportGeminiProxy } from "./transport";
import { RemoteAcp } from "./remote-acp";
import { AcpProcess, AcpClosedError, type AcpProcessOptions } from "./acp";
import { AuthError } from "../errors";
import { invalidateGeminiSignIn, noteGeminiSignInWorking, requireGeminiAuth } from "./auth";
import { agyBinary, agyEnv, GeminiUnreachableError } from "./cli";
import { agyModelLevel } from "./models";
import { buildGeminiHelperPrompt, buildGeminiPromptContent, planGeminiPrompt } from "./prompt";
import { fingerprintOf, trustedToolDefs, getGeminiProcess, openGeminiProcess, translateAcpError } from "./session";
import { createGeminiStreamState } from "./stream";
import { GeminiQuotaError, geminiQuotaError, isGeminiQuotaText, noteGeminiQuotaRefusal } from "./usage";

/**
 * Conversation turns carry Exocortex's tool surface; helper calls do not. An
 * app conversation without tools runs as a helper call too.
 */
function isAgentTurn(options: StreamOptions): boolean {
  return Array.isArray(options.tools) && options.tools.length > 0;
}

export async function streamMessage(
  messages: ApiMessage[],
  model: ModelId,
  callbacks: StreamCallbacks,
  options: StreamOptions = {},
): Promise<StreamResult> {
  const { signal } = options;
  const alias = geminiProxyAlias();
  const trusted = geminiProxyTrusted();
  await requireGeminiAuth(signal);
  if (alias !== geminiProxyAlias() || trusted !== geminiProxyTrusted()) throw new Error("Gemini route changed before the turn began.");
  if (signal?.aborted) throw createAbortError();
  const convId = options.tracking?.conversationId;
  try {
    const app = alias && convId ? getAppRecord(convId) : undefined;
    if (alias && !trusted && app && (app.sandbox || app.builtin === "all" || isAgentTurn(options))) {
      throw new Error("Gemini over SSH cannot run a local app sandbox or app tools. Use /proxy gemini off.");
    }
    // On untrusted SSH there are no host tool schemas. A normal conversation still
    // needs the CLI's agent session and resume handling, unlike a helper.
    const agent = alias && !trusted ? !app && options.tracking?.source === "conversation" : isAgentTurn(options);
    const result = convId && agent
      ? await runAgentTurn(convId, messages, model, callbacks, options)
      : await runHelper(messages, model, callbacks, options);
    if (alias === geminiProxyAlias() && trusted === geminiProxyTrusted()) {
      noteGeminiSignInWorking();
      reportGeminiProxy(alias, null);
    }
    return result;
  } catch (error) {
    // Hold Gemini turns until the reset, and show the limit.
    if (alias === geminiProxyAlias() && error instanceof GeminiQuotaError) noteGeminiQuotaRefusal(model, error.resetAt);
    if (alias && alias === geminiProxyAlias() && trusted === geminiProxyTrusted() && !signal?.aborted && (error instanceof AcpClosedError || error instanceof AuthError)) {
      invalidateGeminiSignIn();
      reportGeminiProxy(alias, error.message);
    }
    throw error;
  }
}

async function runAgentTurn(convId: string, messages: ApiMessage[], model: ModelId, callbacks: StreamCallbacks, options: StreamOptions): Promise<StreamResult> {
  const { signal } = options;
  const cwd = options.workingDirectory ?? process.cwd();
  const ssh = geminiProxyAlias() ?? undefined;
  const trusted = geminiProxyTrusted();
  const system = trusted ? [
    options.system,
    `Antigravity runs on ${ssh}. Use the exocortex MCP tools for all actions. They run on the local host in ${cwd}. The remote working directory is not the user's workspace.`,
  ].filter(Boolean).join("\n\n") : ssh ? [
    options.system,
    `This Gemini session runs via SSH on ${ssh}. Your workspace and built-in tools are there. Local files and Exocortex host tools are unavailable. Answer the user directly in your final text. Do not try to call send_user_message.`,
  ].filter(Boolean).join("\n\n") : options.system ?? "";
  const defs = trusted ? trustedToolDefs(options.tools) : ssh ? [] : hostToolDefs(options.tools);
  const key = { cwd, ssh, trusted, fingerprint: fingerprintOf(system, defs) };
  const plan = planGeminiPrompt(messages, cwd, ssh, trusted);
  const modelInfo = getModelInfo("gemini", model);

  let live = getGeminiProcess(convId);
  const continues = !!live && live.matches(key) && !live.busy && !!plan.resume
    && live.sessionId === plan.resume.sessionId && live.head === plan.resume.mark;
  let pending = plan.pending;
  if (!continues) {
    live?.close(live.busy ? "a new turn started while it was busy"
      : !live.matches(key) ? "its workspace, instructions or tool text changed"
      : `the conversation moved on from it (session ${live.sessionId} at ${live.head ?? "none"}, history at ${plan.resume ? `${plan.resume.sessionId} ${plan.resume.mark}` : "no resumable point"})`);
    live = openGeminiProcess(convId, key, system, options.tools);
    try {
      await live.initialize();
      const loaded = await live.openSession(plan.resume?.sessionId ?? null);
      if (loaded && plan.resume) live.head = plan.resume.mark;
      // The fallback session has seen nothing, even on a return to Gemini.
      if (!loaded && plan.resume) pending = await options.wholeHistory?.(messages) ?? messages;
    } catch (error) {
      live.close("it failed to start");
      throw translateAcpError(error);
    }
  }
  const proc = live!;
  log("info", `gemini: turn for ${convId} (model=${model}, effort=${options.effort ?? "default"}, cwd=${cwd}, session=${proc.sessionId}, ${continues ? "running process" : plan.resume ? "loaded session" : "new session"}, pending=${pending.length})`);
  try {
    await proc.configure(model, modelInfo, options.effort);
  } catch (error) {
    throw translateAcpError(error);
  }
  const state = createGeminiStreamState(callbacks, cwd, proc.sessionId!, { ssh, trusted });
  return proc.prompt(state, buildGeminiPromptContent(pending), options.toolExecutor, signal);
}

/** One-shot helper request: a throwaway session in an empty directory, no tools; images go as image blocks. */
async function runHelper(messages: ApiMessage[], model: ModelId, callbacks: StreamCallbacks, options: StreamOptions): Promise<StreamResult> {
  const { signal } = options;
  const cwd = join(tmpdir(), "exocortex-gemini-helper");
  const alias = geminiProxyAlias();
  if (!alias) mkdirSync(cwd, { recursive: true });
  const handlers: Pick<AcpProcessOptions, "onNotification" | "onRequest"> = {
    onNotification: (method, params) => {
      if (method !== "session/update" || params.sessionId !== sessionId) return;
      const update = params.update as Record<string, unknown> | undefined;
      const text = (update?.content as { text?: unknown } | undefined)?.text;
      if (update?.sessionUpdate === "agent_message_chunk" && typeof text === "string") {
        output += text;
        callbacks.onText(text);
      } else {
        callbacks.onActivity?.();
      }
    },
    // A helper runs no tools: refuse anything that asks.
    onRequest: () => ({ outcome: { outcome: "cancelled" } }),
  };
  const remote = alias ? new RemoteAcp(alias, undefined, handlers) : null;
  const acp = remote?.acp ?? new AcpProcess({ binary: agyBinary(), args: ["acp"], cwd, env: agyEnv(), ...handlers });
  let sessionId: string | null = null;
  let output = "";
  const onAbort = () => acp.close();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await acp.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const system = [
      options.system,
      "Answer directly in plain text. Do not use any tools.",
    ].filter(Boolean).join("\n\n");
    const created = await acp.request<Record<string, unknown>>("session/new", { cwd: remote?.cwd ?? cwd, mcpServers: [], _meta: { antigravity: { systemPrompt: { append: system } } } });
    sessionId = String(created.sessionId);
    const offered = Array.isArray(created.configOptions) ? created.configOptions as Record<string, unknown>[] : [];
    // Offline, the CLI starts sessions without a model choice (session.ts configure).
    if (!offered.some(option => option.id === "model")) throw new GeminiUnreachableError("the session came up without its model list");
    await acp.request("session/set_config_option", { sessionId, configId: "model", value: model });
    await acp.request("session/set_config_option", { sessionId, configId: "thought_level", value: agyModelLevel(getModelInfo("gemini", model), options.effort ?? "low") }).catch(() => {});
    const result = await acp.request<Record<string, unknown>>("session/prompt", { sessionId, prompt: buildGeminiHelperPrompt(messages) });
    if (signal?.aborted) throw createAbortError();
    const usage = (result.usage ?? {}) as Record<string, number>;
    const text = output.trim();
    // The plan's refusal comes as the reply's only text (stream.ts): never a title or a summary.
    const refusal = /^⚠ ([^\n]+)$/.exec(text);
    if (refusal && isGeminiQuotaText(refusal[1])) throw geminiQuotaError(refusal[1]);
    return {
      text,
      thinking: "",
      stopReason: "stop",
      blocks: text ? [{ type: "text", text }] : [],
      toolCalls: [],
      inputTokens: (usage.inputTokens ?? 0) + (usage.cachedReadTokens ?? 0),
      outputTokens: (usage.outputTokens ?? 0) + (usage.thoughtTokens ?? 0),
    };
  } catch (error) {
    if (signal?.aborted) throw createAbortError();
    throw translateAcpError(error);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    acp.close();
  }
}
