/**
 * Tool registry — collects all tools and provides accessors.
 *
 * Adding a new tool: import it, add it to the list in tools(). Done.
 */

import type { Tool, ToolResult, ToolSummary, ToolExecutionContext, ToolParallelSafety, ToolResourceClass } from "./types";
import { runsOwnAgentLoop, type ToolDisplayInfo } from "@exocortex/shared/messages";
import { getAntigravityToolDisplayInfo, isAntigravityToolName, summarizeAntigravityTool } from "./antigravity";
import type { ApiToolCall } from "../api";
import type { ToolExecResult } from "../agent";
import { bash, executeBashBackgroundable } from "./bash";
import { clientBash } from "./client-bash";
import { remoteBash } from "./remote-bash";
import { read } from "./read";
import { write } from "./write";
import { glob } from "./glob";
import { grep } from "./grep";
import { edit } from "./edit";
import { patch } from "./patch";
import { browse } from "./browse";
import { execCommand, writeStdin } from "./unified-exec";
import { applyPatch, viewImage } from "./codex-files";
import { exo } from "./exo";
import { chrono } from "./chrono";
import { goal } from "./goal";
import { attach } from "./attach";
import { sendUserMessage } from "./send-user-message";
import { reactToMessage } from "./react-to-message";
import { getClaudeCodeToolDisplayInfo, summarizeClaudeCodeTool } from "./claude-code";
import { TOOL_BACKGROUND_SECONDS } from "../constants";
import { createAbortError, formatToolAbortMessage, isToolTimeoutReason, raceAbort, toolTimeoutReason } from "../abort";
import { evaluateToolCallSafety, formatSafetyBlock, evaluatePathSafety } from "../safety";
import { appSandboxToolDenial } from "../app-sandbox";
import { AbortableSemaphore } from "./semaphore";
import { log } from "../log";
import { providerToolNames } from "./provider-primitives";
import { geminiProxyAlias } from "../providers/gemini/transport";
import { providerProxyAllowsRemoteExec } from "../provider-proxy/route";
import type { ProviderId } from "../messages";
import { PERFORMANCE_PROFILING_ENABLED } from "@exocortex/shared/performance-profiling";

// ── Registry ───────────────────────────────────────────────────────

// Built on first use, not at import: the tool modules import this one back
// through long chains (chrono → conversations → registry), so whichever of them
// is imported first would otherwise find the list read before its tools exist.
let toolList: Tool[] | null = null;
let builtinToolMap: Map<string, Tool> | null = null;

function tools(): Tool[] {
  return toolList ??= [
    bash,
    read,
    write,
    glob,
    grep,
    edit,
    patch,
    browse,
    execCommand,
    writeStdin,
    applyPatch,
    viewImage,
    exo,
    chrono,
    goal,
    clientBash,
    remoteBash,
    attach,
    sendUserMessage,
    reactToMessage,
  ];
}

function builtinTool(name: string): Tool | undefined {
  builtinToolMap ??= new Map(tools().map(t => [t.name, t]));
  return builtinToolMap.get(name);
}

// External manifests intentionally do not become native entries in tools().
// Models invoke those CLIs through Bash, and the TUI styles the Bash summary
// with each manifest's label/color. A generic external wrapper would erase
// that per-tool presentation and add an unnecessary execution layer.

const DEFAULT_TOOL_TIMEOUT_MS = 120_000;
const configuredFilesystemScanConcurrency = Number(process.env.TOOL_FILESYSTEM_SCAN_CONCURRENCY);
const filesystemScanConcurrency = Number.isFinite(configuredFilesystemScanConcurrency)
  ? Math.max(1, Math.floor(configuredFilesystemScanConcurrency))
  : 3;
const resourceSemaphores = new Map<ToolResourceClass, AbortableSemaphore>([
  ["filesystem_scan", new AbortableSemaphore(filesystemScanConcurrency)],
]);

function isToolAvailable(tool: Tool): boolean {
  return tool.isAvailable?.() ?? true;
}

function getAvailableTools(conversationId?: string): Tool[] {
  return tools().filter(isToolAvailable);
}

function getSelectedAvailableTools(allowedNames?: readonly string[], conversationId?: string): Tool[] {
  const available = getAvailableTools(conversationId);
  if (!allowedNames) {
    // Without a conversation's provider there is no /proxy machine for remote_bash.
    const defaults = new Set(providerToolNames(available.map(tool => tool.name)).filter(name => name !== remoteBash.name));
    return available.filter(tool => defaults.has(tool.name));
  }
  const allowed = new Set(allowedNames);
  return available.filter(tool => allowed.has(tool.name));
}

/** Tools that exist only in one conversation: an app conversation's own tools (app-tools.ts). */
type ConversationToolResolver = (conversationId: string, name: string) => Tool | undefined;
let conversationToolResolver: ConversationToolResolver | null = null;

export function setConversationToolResolver(resolver: ConversationToolResolver | null): void {
  conversationToolResolver = resolver;
}

function getTool(name: string, conversationId?: string): Tool | undefined {
  return (conversationId && conversationToolResolver?.(conversationId, name)) || builtinTool(name);
}

export function getRegisteredTools(conversationId?: string): Tool[] {
  return [...getAvailableTools(conversationId)];
}

/**
 * Provider adaptation only; old persisted selections have no effect.
 * remote_bash is offered only while the provider goes through /proxy, and
 * not over a link that carries only model requests (`link-only`).
 */
export function getConversationToolNames(provider?: ProviderId): string[] {
  // The remote CLI uses its built-ins without a bridge to daemon tools.
  if (provider === "gemini" && geminiProxyAlias()) return [];
  const names = providerToolNames(getAvailableTools().map(tool => tool.name), provider);
  return providerProxyAllowsRemoteExec(provider) ? names : names.filter(name => name !== remoteBash.name);
}

// ── API tool definitions (sent to model providers) ─────────────────

export function getToolDefs(allowedNames?: readonly string[], conversationId?: string, provider?: ProviderId): { name: string; description: string; input_schema: Record<string, unknown>; freeform?: Tool["freeform"] }[] {
  return getSelectedAvailableTools(allowedNames, conversationId).map(t => ({
    name: t.name,
    description: t.describe?.(provider) ?? t.description,
    input_schema: t.inputSchema,
    ...(t.freeform ? { freeform: t.freeform } : {}),
  }));
}

// ── Display info (sent to TUI on connect) ──────────────────────────

export function getToolDisplayInfo(): ToolDisplayInfo[] {
  return [
    ...getAvailableTools().map(t => ({
      name: t.name,
      label: t.display.label,
      color: t.display.color,
    })),
    ...getClaudeCodeToolDisplayInfo(),
    ...getAntigravityToolDisplayInfo(),
  ];
}

// ── System prompt hints ────────────────────────────────────────────

/** A tool's hint for a conversation on `provider`, if it has one. */
export function toolHint(tool: Tool, provider?: ProviderId): string | undefined {
  return (tool.hintFor ? tool.hintFor(provider) : tool.systemHint) || undefined;
}

/** Each selected tool's system hint, in prompt order. */
export function getToolSystemHintEntries(allowedNames?: readonly string[], conversationId?: string, provider?: ProviderId): { name: string; hint: string }[] {
  return getSelectedAvailableTools(allowedNames, conversationId).flatMap(t => {
    const hint = toolHint(t, provider);
    return hint ? [{ name: t.name, hint }] : [];
  });
}

export function buildToolSystemHints(allowedNames?: readonly string[], conversationId?: string, provider?: ProviderId): string {
  return getToolSystemHintEntries(allowedNames, conversationId, provider)
    .map(entry => `## ${entry.name}\n${entry.hint}`)
    .join("\n");
}

// ── Summarize a tool call ──────────────────────────────────────────

export function summarizeTool(name: string, input: Record<string, unknown>, conversationId?: string): ToolSummary {
  const tool = getTool(name, conversationId);
  // The Antigravity CLI's own tools (gemini provider).
  if (!tool && isAntigravityToolName(name)) return summarizeAntigravityTool(name, input);
  // Anything else came from Claude Code's own tools (anthropic provider).
  if (!tool) return summarizeClaudeCodeTool(name, input);
  return tool.summarize(input);
}

// ── Execute + abort-race wrapper ──────────────────────────────────

/**
 * Run a tool promise with abort-race support. Handles:
 * - Racing the promise against the AbortSignal
 * - AbortError → friendly interrupt/restart/timeout message
 * - Unexpected errors → "Tool error" message
 * - Building the ToolExecResult envelope
 */
async function execTool(
  call: ApiToolCall,
  promise: Promise<ToolResult>,
  signal?: AbortSignal,
  settleOnAbort = false,
): Promise<ToolExecResult> {
  const startTime = Date.now();
  try {
    const result = settleOnAbort ? await promise : await raceAbort(promise, signal);
    if (settleOnAbort && signal?.aborted) {
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      const abortMessage = formatToolAbortMessage(signal, elapsed);
      let details = result.output.trim();
      while (details === abortMessage || details.startsWith(`${abortMessage}\n\n`)) {
        if (details === abortMessage) {
          details = "";
          break;
        }
        details = details.slice(abortMessage.length).trimStart();
      }
      return {
        toolCallId: call.id,
        toolName: call.name,
        output: details ? `${abortMessage}\n\n${details}` : abortMessage,
        isError: isToolTimeoutReason(signal.reason),
        image: result.image,
      };
    }
    return {
      toolCallId: call.id,
      toolName: call.name,
      output: result.output,
      isError: result.isError,
      image: result.image,
      ...(result.attachments?.length ? { attachments: result.attachments } : {}),
      deferred: result.deferred,
    };
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      const msg = formatToolAbortMessage(signal, elapsed);
      return {
        toolCallId: call.id,
        toolName: call.name,
        output: msg,
        isError: isToolTimeoutReason(signal?.reason),
      };
    }
    return { toolCallId: call.id, toolName: call.name, output: `Tool error: ${err instanceof Error ? err.message : String(err)}`, isError: true };
  }
}

// ── Ordered parallel scheduling ────────────────────────────────────

export interface ToolExecutionBatch {
  mode: "parallel" | "exclusive";
  calls: ApiToolCall[];
}

export function getToolParallelSafety(toolName: string, conversationId?: string): ToolParallelSafety {
  return getTool(toolName, conversationId)?.parallelSafety ?? "exclusive";
}

export function getToolDefaultTimeoutMs(toolName: string, conversationId?: string): number | null {
  const configured = getTool(toolName, conversationId)?.defaultTimeoutMs;
  if (configured === null) return null;
  if (typeof configured === "number" && Number.isFinite(configured) && configured > 0) {
    return configured;
  }
  return DEFAULT_TOOL_TIMEOUT_MS;
}

export function getToolResourceClass(toolName: string, conversationId?: string): ToolResourceClass | undefined {
  return getTool(toolName, conversationId)?.resourceClass;
}

export function toolCallsRequireWatchdogPause(calls: ApiToolCall[], conversationId?: string): boolean {
  return calls.some(call => getTool(call.name, conversationId)?.watchdogExempt === true);
}

function callSupportsParallel(call: ApiToolCall, conversationId?: string): boolean {
  const tool = getTool(call.name, conversationId);
  return (tool?.parallelSafetyForInput?.(call.input)
    ?? getToolParallelSafety(call.name, conversationId)) === "safe";
}

export function planToolExecutionBatches(calls: ApiToolCall[], conversationId?: string): ToolExecutionBatch[] {
  const batches: ToolExecutionBatch[] = [];
  let i = 0;

  while (i < calls.length) {
    const call = calls[i];
    if (!callSupportsParallel(call, conversationId)) {
      batches.push({ mode: "exclusive", calls: [call] });
      i++;
      continue;
    }

    const start = i;
    while (i < calls.length && callSupportsParallel(calls[i], conversationId)) i++;
    batches.push({ mode: "parallel", calls: calls.slice(start, i) });
  }

  return batches;
}

async function executeSingleTool(
  call: ApiToolCall,
  toolContext?: ToolExecutionContext,
  signal?: AbortSignal,
  allowedTools?: ReadonlySet<string>,
  canDeferToolResult = false,
): Promise<ToolExecResult> {
  const callToolContext: ToolExecutionContext = toolContext
    ? { ...toolContext, toolCallId: call.id, canDeferToolResult }
    : { toolCallId: call.id, canDeferToolResult };

  // Answered rather than dropped, so the model can send it again.
  if (call.incomplete) {
    return {
      toolCallId: call.id,
      toolName: call.name,
      output: "Not run: the response reached its limit before this call's input was complete. Send the call again, in smaller parts if its input is long.",
      isError: true,
    };
  }

  if (allowedTools && !allowedTools.has(call.name)) {
    return {
      toolCallId: call.id,
      toolName: call.name,
      output: `Tool unavailable in this session: ${call.name}`,
      isError: true,
    };
  }

  const safety = evaluateToolCallSafety(call.name, call.input);
  if (!safety.allowed) {
    return {
      toolCallId: call.id,
      toolName: call.name,
      output: formatSafetyBlock(safety),
      isError: true,
    };
  }

  // Provider adapters must not bypass existing per-tool denylists.
  const legacySafetyCall = call.name === "exec_command" ? { name: "bash", input: { ...call.input, command: call.input.cmd } }
    : call.name === "write_stdin" ? { name: "bash", input: { ...call.input, command: call.input.chars } }
    : call.name === "apply_patch" ? { name: "patch", input: call.input }
    : call.name === "view_image" ? { name: "read", input: { file_path: call.input.path } }
    : undefined;
  if (legacySafetyCall) {
    const legacySafety = evaluateToolCallSafety(legacySafetyCall.name, legacySafetyCall.input);
    if (!legacySafety.allowed) return { toolCallId: call.id, toolName: call.name, output: formatSafetyBlock(legacySafety), isError: true };
  }
  // attach reads files, so it honors the read tool's denylist for every path.
  const attachedPaths = call.name === "attach" ? call.input.paths : call.name === "send_user_message" ? call.input.attachments : undefined;
  if (Array.isArray(attachedPaths)) {
    for (const path of attachedPaths) {
      if (typeof path !== "string") continue;
      const readSafety = evaluateToolCallSafety("read", { file_path: path });
      if (!readSafety.allowed) return { toolCallId: call.id, toolName: call.name, output: formatSafetyBlock(readSafety), isError: true };
    }
  }

  // Match the denylist on the paths the call really touches, not just its text.
  const pathSafety = evaluatePathSafety(call.name, call.input, toolContext?.cwd ?? process.cwd());
  if (!pathSafety.allowed) return { toolCallId: call.id, toolName: call.name, output: formatSafetyBlock(pathSafety), isError: true };

  // A sandboxed app conversation's file tools (its shell tools run under bubblewrap).
  if (toolContext?.sandbox) {
    const denial = appSandboxToolDenial(toolContext.sandbox, call.name, call.input, toolContext.cwd ?? process.cwd());
    if (denial) return { toolCallId: call.id, toolName: call.name, output: denial, isError: true };
  }

  const tool = getTool(call.name, toolContext?.conversationId);
  if (!tool) {
    return { toolCallId: call.id, toolName: call.name, output: `Unknown tool: ${call.name}`, isError: true };
  }
  if (!isToolAvailable(tool)) {
    return { toolCallId: call.id, toolName: call.name, output: `Tool unavailable: ${call.name}`, isError: true };
  }

  const timeoutMs = getToolDefaultTimeoutMs(call.name, toolContext?.conversationId);
  const deadline = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let onParentAbort: (() => void) | undefined;

  if (signal) {
    onParentAbort = () => deadline.abort(signal.reason);
    if (signal.aborted) onParentAbort();
    else signal.addEventListener("abort", onParentAbort, { once: true });
  }
  if (!deadline.signal.aborted && timeoutMs !== null) {
    timeout = setTimeout(() => {
      log("warn", `agent: tool '${call.name}' timed out after ${timeoutMs}ms (call ${call.id})`);
      deadline.abort(toolTimeoutReason(call.name, timeoutMs));
    }, timeoutMs);
  }

  const run = async (): Promise<ToolResult> => {
    const resourceClass = tool.resourceClass;
    const semaphore = resourceClass ? resourceSemaphores.get(resourceClass) : undefined;
    const release = semaphore ? await semaphore.acquire(deadline.signal) : undefined;
    try {
      // Stop can arrive during a previous exclusive batch or a semaphore
      // wait. Discarding a result cannot undo a tool's side effects.
      if (deadline.signal.aborted) throw createAbortError();
      // Bash tool — use backgroundable executor so long-running commands are
      // detached after TOOL_BACKGROUND_SECONDS instead of blocking.
      if (call.name === "bash") {
        return await executeBashBackgroundable(call.input, deadline.signal, TOOL_BACKGROUND_SECONDS * 1000, callToolContext);
      }

      return await tool.execute(call.input, callToolContext, deadline.signal);
    } finally {
      release?.();
    }
  };

  try {
    return await execTool(call, run(), deadline.signal, tool.settleOnAbort === true);
  } finally {
    if (timeout) clearTimeout(timeout);
    if (signal && onParentAbort) signal.removeEventListener("abort", onParentAbort);
  }
}

async function executeScheduledTools(
  calls: ApiToolCall[],
  toolContext?: ToolExecutionContext,
  signal?: AbortSignal,
  allowedTools?: ReadonlySet<string>,
): Promise<ToolExecResult[]> {
  const results: ToolExecResult[] = [];
  // Claude Code (anthropic) runs its own agent loop and calls Exocortex tools
  // over MCP, so its turn cannot be suspended and resumed by replay.
  const canDeferToolResult = calls.length === 1 && !runsOwnAgentLoop(toolContext?.provider);
  const scheduledAt = PERFORMANCE_PROFILING_ENABLED ? performance.now() : 0;
  const execute = async (call: ApiToolCall): Promise<ToolExecResult> => {
    const startedAt = PERFORMANCE_PROFILING_ENABLED ? performance.now() : 0;
    const result = await executeSingleTool(call, toolContext, signal, allowedTools, canDeferToolResult);
    if (PERFORMANCE_PROFILING_ENABLED) {
      result.timing = { schedulingWaitMs: startedAt - scheduledAt, executionDurationMs: performance.now() - startedAt };
    }
    return result;
  };

  for (const batch of planToolExecutionBatches(calls, toolContext?.conversationId)) {
    const batchResults = batch.mode === "parallel"
      ? await Promise.all(batch.calls.map(execute))
      : [await execute(batch.calls[0])];
    results.push(...batchResults);
  }

  return results;
}

// ── Build executor (injected into the agent loop) ──────────────────

export function buildExecutor(
  toolContext?: ToolExecutionContext,
  allowedToolNames?: readonly string[],
): (calls: ApiToolCall[], signal?: AbortSignal) => Promise<ToolExecResult[]> {
  const allowedTools = new Set(allowedToolNames ?? providerToolNames(
    getAvailableTools(toolContext?.conversationId).map(tool => tool.name), toolContext?.provider,
  ));
  return (calls, signal?) => executeScheduledTools(calls, toolContext, signal, allowedTools);
}

export const registryInternalsForTest = {
  execTool,
};
