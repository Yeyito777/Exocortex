/**
 * Translate a Codex turn's app-server notifications into Exocortex stream
 * callbacks, rounds and a StreamResult.
 *
 * Codex runs the whole agent loop, its own tools included, so one Exocortex
 * provider request spans many model calls. Text and reasoning summaries
 * stream live; each Codex tool item becomes a tool_use → tool_result pair
 * under the name Exocortex's own OpenAI tools use (a command is exec_command,
 * a file change apply_patch), so history reads and replays like the native
 * provider's. A round is handed to the agent loop (onProviderRound) once its
 * last open item finishes, carrying the thread's resume mark (prompt.ts).
 *
 * A yielded command or host tool keeps its round open until it finishes
 * or Codex takes new input. In the latter case its eventual result gets a
 * separate call/result pair, so the input stays where the model saw it.
 *
 * Every model request reports its usage (thread/tokenUsage/updated `last`):
 * each is counted against the API key as the native provider counts its own
 * requests, and the sum is the turn's accountedUsage.
 */

import { randomUUID } from "node:crypto";
import type { ApiContentBlock, ApiMessage, ImageRef } from "../../../messages";
import { chronoCallPresentation } from "../../../tools/chrono";
import { summarizeTool } from "../../../tools/registry";
import { resolveToolCallPresentationFromCache } from "../../../helper-tool-manifest";
import { takeHostToolAttachments } from "../../anthropic/host-tool-attachments";
import type { ContentBlock, ProviderRound, StreamCallbacks, StreamResult } from "../../types";
import { recordApiKeyUsage } from "../api-key-usage";
import { setThreadHead } from "./prompt";
import type { CodexAssistantProviderData } from "./types";

type Json = Record<string, unknown>;

export type CodexBillingTier = "standard" | "fast" | "ultrafast";

export interface CodexStreamState {
  callbacks: StreamCallbacks;
  cwd: string;
  threadId: string;
  fingerprint: string;
  shape?: string;
  toolShape?: string;
  hasNativeAudio?: boolean;
  model: string;
  /** API-key ledger account (api-key-usage.ts); null counts nothing. */
  accountKey: string | null;
  billingTier: CodexBillingTier;
  conversationId?: string;
  blocks: ContentBlock[];
  messages: ApiMessage[];
  /** Results of finished items held until the round's last open item finishes. */
  heldResults: ApiContentBlock[];
  pendingText: string;
  pendingThinking: string;
  /** A complete final answer still in pendingText while earlier tools drain. */
  answerBoundary?: { outputTokens: number; contextTokens?: number };
  /** If item/completed goes missing, the turn summary comes after the answer's usage. */
  textStart?: { id: string; phase?: string; startedAtMs: number; outputTokens: number; contextTokens?: number };
  /** Item the streaming text/thinking block belongs to. */
  textItem: string | null;
  thinkingItem: string | null;
  /** Text streamed so far, or null once the item finished or was abandoned. */
  streamed: Map<string, string | null>;
  /** An explicit retry may restart the cut-off item, never a completed one. */
  retryItem?: string;
  openToolUses: Set<string>;
  toolNames: Map<string, string>;
  /** Open or backgrounded calls that can outlive the request that started them. */
  yieldableTools: Map<string, "command" | "host">;
  /** Partial command output, by item. */
  commandOutput: Map<string, string>;
  /** Host tool results Exocortex produced, by call id, for the item that closes them. */
  hostResults: Map<string, { name: string; input: Json; output: string; isError: boolean }>;
  usage: { inputTokens: number; cachedInputTokens: number; cacheWriteInputTokens: number; outputTokens: number; requests: number };
  committedOutputTokens: number;
  /** Prompt size of the latest model request. */
  contextTokens?: number;
  lastMark: string | null;
  done: boolean;
  now: () => number;
  lastUpdateAt: number;
  /** When the model request now running started (generation rate). */
  requestStartedAt: number | null;
  lastUsageAt: number;
  lastToolDoneAt: number;
  /** A cancel is in flight: items it stops read as interrupted. */
  cancelling: boolean;
  /** Called after each committed round. */
  onRoundCommitted?: () => void;
}

export interface CodexStreamStateOptions {
  cwd: string;
  threadId: string;
  fingerprint: string;
  shape?: string;
  toolShape?: string;
  model: string;
  accountKey: string | null;
  billingTier?: CodexBillingTier;
  conversationId?: string;
  now?: () => number;
}

export function createCodexStreamState(callbacks: StreamCallbacks, options: CodexStreamStateOptions): CodexStreamState {
  const now = options.now ?? Date.now;
  const start = now();
  return {
    callbacks,
    cwd: options.cwd,
    threadId: options.threadId,
    fingerprint: options.fingerprint,
    ...(options.shape ? { shape: options.shape } : {}),
    ...(options.toolShape ? { toolShape: options.toolShape } : {}),
    model: options.model,
    accountKey: options.accountKey,
    billingTier: options.billingTier ?? "standard",
    ...(options.conversationId ? { conversationId: options.conversationId } : {}),
    blocks: [],
    messages: [],
    heldResults: [],
    pendingText: "",
    pendingThinking: "",
    textItem: null,
    thinkingItem: null,
    streamed: new Map(),
    openToolUses: new Set(),
    toolNames: new Map(),
    yieldableTools: new Map(),
    commandOutput: new Map(),
    hostResults: new Map(),
    usage: { inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, requests: 0 },
    committedOutputTokens: 0,
    lastMark: null,
    done: false,
    now,
    lastUpdateAt: start,
    requestStartedAt: start,
    lastUsageAt: start,
    lastToolDoneAt: 0,
    cancelling: false,
  };
}

function asRecord(value: unknown): Json | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : null;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function pushMessageContent(state: CodexStreamState, role: ApiMessage["role"], block: ApiContentBlock): void {
  const last = state.messages.at(-1);
  if (last && last.role === role && Array.isArray(last.content)) last.content.push(block);
  else state.messages.push({ role, content: [block] });
}

/** Close the streaming text/thinking block into the record. */
function flushPending(state: CodexStreamState): void {
  if (state.pendingThinking) {
    const text = state.pendingThinking;
    state.pendingThinking = "";
    state.blocks.push({ type: "thinking", text, signature: "" });
    pushMessageContent(state, "assistant", { type: "thinking", thinking: text, signature: "" });
  }
  state.thinkingItem = null;
  if (state.pendingText) {
    const text = state.pendingText;
    state.pendingText = "";
    state.blocks.push({ type: "text", text });
    pushMessageContent(state, "assistant", { type: "text", text });
  }
  state.textItem = null;
  state.answerBoundary = undefined;
  state.textStart = undefined;
}

function retireTextItem(state: CodexStreamState, id: string): void {
  // Release the text but remember the id against duplicate or late frames.
  // Unidentified items share the empty key and cannot be deduplicated.
  if (id) state.streamed.set(id, null);
  else state.streamed.delete(id);
}

/**
 * Codex samples a dropped request again. Discard the item it cut off and
 * return the confirmed text/summary blocks to restore after the retry reset.
 */
export function discardUnfinishedText(state: CodexStreamState): ContentBlock[] {
  const kept = state.blocks.filter(block => block.type === "text" || block.type === "thinking");
  if (state.answerBoundary) {
    kept.push({ type: "text", text: state.pendingText });
  } else {
    // The disconnect can follow item/started before the first delta.
    // A split item with a committed prefix is not an unfinished live item.
    for (const [itemId, streamed] of state.streamed) {
      if (streamed !== "" && itemId !== state.thinkingItem && itemId !== state.textItem) continue;
      state.retryItem = itemId;
      retireTextItem(state, itemId);
    }
    state.pendingThinking = "";
    state.pendingText = "";
    state.thinkingItem = null;
    state.textItem = null;
    state.textStart = undefined;
  }
  return kept;
}

function noteTextStart(state: CodexStreamState, id: string, item?: Json): void {
  if (state.textStart?.id !== id && (state.openToolUses.size || state.yieldableTools.size || item?.phase === "commentary")) {
    state.textStart = {
      id, phase: str(item?.phase), startedAtMs: num(item?.startedAtMs),
      outputTokens: state.usage.outputTokens, contextTokens: state.contextTokens,
    };
  }
}

function openCommentary(state: CodexStreamState) {
  const start = state.textStart;
  return start?.phase === "commentary" && start.id && start.id === state.textItem ? start : undefined;
}

function streamText(state: CodexStreamState, itemId: string, text: string): void {
  if (!text) return;
  if (state.pendingThinking || (state.textItem !== null && state.textItem !== itemId)) {
    // A missing completion can leave the previous item open when this
    // one's first delta arrives. Its start already tells us the phase.
    const start = state.textStart;
    flushPending(state);
    if (start?.id === itemId) state.textStart = start;
  }
  if (!state.pendingText) {
    noteTextStart(state, itemId);
    state.callbacks.onBlockStart?.("text");
  }
  state.textItem = itemId;
  state.pendingText += text;
  state.streamed.set(itemId, (state.streamed.get(itemId) ?? "") + text);
  state.callbacks.onText(text);
}

function streamThinking(state: CodexStreamState, itemId: string, text: string): void {
  if (!text) return;
  if (state.pendingText || (state.thinkingItem !== null && state.thinkingItem !== itemId)) flushPending(state);
  if (!state.pendingThinking) state.callbacks.onBlockStart?.("thinking");
  state.thinkingItem = itemId;
  state.pendingThinking += text;
  state.streamed.set(itemId, (state.streamed.get(itemId) ?? "") + text);
  state.callbacks.onThinking(text);
}

/** Complete an item's text from its final copy: what the deltas did not carry. */
function completeStreamed(state: CodexStreamState, itemId: string, full: string, type: "text" | "thinking"): void {
  const sent = state.streamed.get(itemId) ?? "";
  if (full.startsWith(sent)) {
    const stream = type === "text" ? streamText : streamThinking;
    stream(state, itemId, full.slice(sent.length));
  } else if (itemId && full) {
    // A missing middle delta needs a replacement, not an appended suffix.
    // Only replace an intact live item: some of a split item may already
    // have been committed before a tool or a steer.
    let replacement: ContentBlock | undefined;
    if (type === "text" && state.textItem === itemId && state.pendingText === sent) {
      state.pendingText = full;
      replacement = { type: "text", text: full };
    } else if (type === "thinking" && state.thinkingItem === itemId && state.pendingThinking === sent) {
      state.pendingThinking = full;
      replacement = { type: "thinking", text: full, signature: "" };
    }
    // An open tool's commit restores or includes the corrected block.
    if (replacement && !state.openToolUses.size) state.callbacks.onBlocksUpdate?.([...state.blocks, replacement]);
  }
  retireTextItem(state, itemId);
}

function resumePoint(state: CodexStreamState): CodexAssistantProviderData {
  const mark = randomUUID();
  state.lastMark = mark;
  setThreadHead(state.threadId, mark);
  return { codex: {
    threadId: state.threadId, mark, cwd: state.cwd, fingerprint: state.fingerprint,
    ...(state.shape ? { shape: state.shape } : {}),
    ...(state.toolShape ? { toolShape: state.toolShape } : {}),
    ...(state.hasNativeAudio ? { hasNativeAudio: true } : {}),
  } };
}

/** Hand the finished tool round to the agent loop. */
export function commitRound(state: CodexStreamState): void {
  const onProviderRound = state.callbacks.onProviderRound;
  releaseHeldResults(state);
  if (!onProviderRound || state.messages.length === 0) return;
  state.messages[state.messages.length - 1].providerData = resumePoint(state);
  // A late tool can end after the answer's usage but before its confirmation.
  const boundary = state.answerBoundary ?? (state.textStart?.phase === "final_answer" ? state.textStart : undefined);
  const outputTokens = boundary?.outputTokens ?? state.usage.outputTokens;
  const inputTokens = boundary ? boundary.contextTokens : state.contextTokens;
  const round: ProviderRound = {
    blocks: state.blocks,
    messages: state.messages,
    outputTokens: outputTokens - state.committedOutputTokens,
    ...(inputTokens ? { inputTokens } : {}),
  };
  state.blocks = [];
  state.messages = [];
  state.committedOutputTokens = outputTokens;
  onProviderRound(round);
  // Committing clears the live tail. A background tool can end while the
  // next reply is streaming, so restore the unfinished item for subscribers.
  if (state.pendingText) state.callbacks.onBlocksUpdate?.([{ type: "text", text: state.pendingText }]);
  if (state.pendingThinking) state.callbacks.onBlocksUpdate?.([{ type: "thinking", text: state.pendingThinking, signature: "" }]);
  state.onRoundCommitted?.();
}

function releaseHeldResults(state: CodexStreamState): void {
  if (state.heldResults.length === 0) return;
  const held = state.heldResults;
  state.heldResults = [];
  for (const block of held) pushMessageContent(state, "user", block);
}

// ── Tool items ──────────────────────────────────────────────────────

/** `zsh -lc '<command>'` (Codex runs commands through the user's login shell) as `<command>`. */
export function unwrapShellCommand(command: string): string {
  const match = /^(?:\S*\/)?(?:ba|z|da|k|fi)?sh\s+-l?c\s+([\s\S]+)$/.exec(command.trim());
  if (!match) return command;
  const quoted = match[1];
  if (quoted.startsWith("'") && quoted.endsWith("'") && quoted.length >= 2) {
    return quoted.slice(1, -1).replace(/'\\''/g, "'").replace(/'"'"'/g, "'");
  }
  if (quoted.startsWith("\"") && quoted.endsWith("\"") && quoted.length >= 2) {
    return quoted.slice(1, -1).replace(/\\(["\\$`])/g, "$1");
  }
  return quoted;
}

function commandOf(item: Json): string {
  const actions = Array.isArray(item.commandActions) ? item.commandActions as Json[] : [];
  if (actions.length === 1 && typeof actions[0].command === "string") return actions[0].command;
  return unwrapShellCommand(str(item.command) ?? "");
}

/** A file change as apply_patch text: what Exocortex's own apply_patch calls record. */
export function patchText(changes: unknown): string {
  const lines = ["*** Begin Patch"];
  for (const raw of Array.isArray(changes) ? changes : []) {
    const change = asRecord(raw);
    if (!change) continue;
    const path = str(change.path) ?? "";
    const kind = asRecord(change.kind);
    const diff = str(change.diff) ?? "";
    const type = str(kind?.type) ?? str(change.kind) ?? "update";
    if (type === "add") {
      lines.push(`*** Add File: ${path}`);
      const body = diff.endsWith("\n") ? diff.slice(0, -1) : diff;
      if (body) lines.push(...body.split("\n").map(line => `+${line}`));
    } else if (type === "delete") {
      lines.push(`*** Delete File: ${path}`);
    } else {
      lines.push(`*** Update File: ${path}`);
      const movedTo = str(kind?.move_path);
      if (movedTo) lines.push(`*** Move to: ${movedTo}`);
      // Codex gives a unified diff; its hunks are what apply_patch's own read like.
      const hunks = diff.split("\n").filter(line => !line.startsWith("--- ") && !line.startsWith("+++ ") && !line.startsWith("diff --git") && !line.startsWith("index "));
      while (hunks.length > 0 && hunks.at(-1) === "") hunks.pop();
      lines.push(...hunks);
    }
  }
  lines.push("*** End Patch");
  return lines.join("\n");
}

function patchSummary(changes: unknown): string {
  const lines: string[] = [];
  for (const raw of Array.isArray(changes) ? changes : []) {
    const change = asRecord(raw);
    if (!change) continue;
    const type = str(asRecord(change.kind)?.type) ?? "update";
    lines.push(`${type === "add" ? "A" : type === "delete" ? "D" : "M"} ${str(change.path) ?? ""}`);
  }
  return lines.length > 0 ? `Success. Updated the following files:\n${lines.join("\n")}` : "Success.";
}

/** A Codex tool item as the tool call Exocortex records, or null for items that are not tool calls. */
export function codexToolCall(item: Json): { name: string; input: Json } | null {
  switch (item.type) {
    case "commandExecution": {
      const cwd = str(item.cwd);
      return { name: "exec_command", input: { cmd: commandOf(item), ...(cwd ? { workdir: cwd } : {}) } };
    }
    case "fileChange":
      return { name: "apply_patch", input: { input: patchText(item.changes) } };
    case "dynamicToolCall":
      return { name: str(item.tool) ?? "tool", input: asRecord(item.arguments) ?? {} };
    case "mcpToolCall":
      return { name: `${str(item.server) ?? "mcp"}__${str(item.tool) ?? "tool"}`, input: asRecord(item.arguments) ?? {} };
    case "webSearch":
      return { name: "WebSearch", input: { query: str(item.query) ?? "" } };
    case "imageView":
      return { name: "view_image", input: { path: str(item.path) ?? "" } };
    default:
      return null;
  }
}

const INTERRUPTED_TOOL_OUTPUT = "Interrupted before this tool call finished.";
const STILL_RUNNING_NOTE = "[Still running when the turn ended.]";

function contentText(items: unknown): string {
  const parts: string[] = [];
  for (const raw of Array.isArray(items) ? items : []) {
    const item = asRecord(raw);
    if (item?.type === "inputText" && typeof item.text === "string") parts.push(item.text);
    else if (item?.type === "inputImage") parts.push("[image]");
  }
  return parts.join("\n");
}

/** A finished tool item's result as Exocortex records it. */
export function codexToolResult(item: Json, state?: Pick<CodexStreamState, "cancelling" | "commandOutput">): { output: string; isError: boolean } {
  const status = str(item.status) ?? "completed";
  const failed = status === "failed" || status === "declined";
  switch (item.type) {
    case "commandExecution": {
      const id = str(item.id) ?? "";
      const output = str(item.aggregatedOutput) ?? state?.commandOutput.get(id) ?? "";
      const exitCode = typeof item.exitCode === "number" ? item.exitCode : null;
      if (status === "declined") return { output: output || "Exocortex refused this command.", isError: true };
      if (failed && state?.cancelling && exitCode === null) return { output: output ? `${output}\n${INTERRUPTED_TOOL_OUTPUT}` : INTERRUPTED_TOOL_OUTPUT, isError: true };
      const code = exitCode !== null && exitCode !== 0 ? `${output && !output.endsWith("\n") ? "\n" : ""}[exit code ${exitCode}]` : "";
      return { output: `${output}${code}` || (failed ? "The command failed." : ""), isError: failed || (exitCode !== null && exitCode !== 0) };
    }
    case "fileChange":
      if (status === "declined") return { output: "Exocortex refused this change.", isError: true };
      return failed ? { output: "The patch could not be applied.", isError: true } : { output: patchSummary(item.changes), isError: false };
    case "dynamicToolCall":
      return { output: contentText(item.contentItems) || (failed || item.success === false ? "The tool failed." : ""), isError: failed || item.success === false };
    case "mcpToolCall": {
      const error = asRecord(item.error);
      if (error) return { output: str(error.message) ?? "The tool failed.", isError: true };
      const result = asRecord(item.result);
      const text = contentText((result?.content as unknown[] | undefined)?.map(part => {
        const record = asRecord(part);
        return record?.type === "text" ? { type: "inputText", text: record.text } : record;
      }));
      return { output: text || JSON.stringify(result ?? {}), isError: failed };
    }
    case "webSearch":
      return { output: `Searched the web for: ${str(item.query) ?? ""}`, isError: failed };
    case "imageView":
      return { output: failed ? "The image could not be viewed." : "Viewed the image.", isError: failed };
    default:
      return { output: "", isError: failed };
  }
}

function openTool(state: CodexStreamState, id: string, name: string, input: Json): void {
  if (state.toolNames.has(id)) return;
  const { label, detail } = summarizeTool(name, input, state.conversationId);
  const summary = detail || label;
  // Commands that run a tool by path render as that tool.
  const bashStyles = resolveToolCallPresentationFromCache(name, input, state.cwd);
  const presentation = { ...bashStyles, ...(name === "chrono" ? chronoCallPresentation(input) : undefined) };
  const named = Object.keys(presentation).length > 0 ? { presentation } : {};
  const shown = presentation.detail || summary;
  state.toolNames.set(id, name);
  state.openToolUses.add(id);
  state.blocks.push({ type: "tool_call", id, name, input, summary: shown, ...named });
  pushMessageContent(state, "assistant", { type: "tool_use", id, name, input, ...named });
  state.callbacks.onToolCall?.({ type: "tool_call", toolCallId: id, toolName: name, input, summary: shown, ...named });
}

function closeTool(state: CodexStreamState, id: string, output: string, isError: boolean, attachmentId = id): void {
  if (!state.openToolUses.delete(id)) return;
  state.commandOutput.delete(id);
  // Completed messages already precede this result. Leave any in-flight
  // reply intact so a retry can still discard it or another delta extend it.
  const toolName = state.toolNames.get(id) ?? "";
  const images: ImageRef[] | undefined = takeHostToolAttachments(attachmentId);
  const shown = images?.length ? { images } : {};
  state.blocks.push({ type: "tool_result", toolUseId: id, toolName, output, isError, ...shown });
  state.heldResults.push({ type: "tool_result", tool_use_id: id, content: output, is_error: isError, ...(images?.length ? { attachments: images } : {}) });
  state.callbacks.onToolResult?.({ type: "tool_result", toolCallId: id, toolName, output, isError, ...shown });
  if (state.openToolUses.size === 0) {
    state.lastToolDoneAt = state.now();
    commitRound(state);
  }
}

// ── Notifications ───────────────────────────────────────────────────

function noteRequestOutput(state: CodexStreamState): void {
  // Once the replacement is underway a repeated start of the old id is stale.
  state.retryItem = undefined;
  // The first output of a model request: it started once the previous request
  // ended and the tools that request ran had finished.
  if (state.requestStartedAt === null) state.requestStartedAt = Math.max(state.lastUsageAt, state.lastToolDoneAt);
}

function handleItemStarted(state: CodexStreamState, item: Json): void {
  const id = str(item.id) ?? "";
  if (item.type === "agentMessage" || item.type === "reasoning") {
    if (state.streamed.get(id) === null) {
      if (state.retryItem !== id) return;
      state.streamed.delete(id);
    }
    if (id && !state.streamed.has(id)) state.streamed.set(id, "");
    if (item.type === "agentMessage") noteTextStart(state, id, item);
    noteRequestOutput(state);
    state.callbacks.onActivity?.();
    return;
  }
  const call = codexToolCall(item);
  if (!call) {
    state.callbacks.onActivity?.();
    return;
  }
  // A late start must not mark a closed tool as backgrounded or split
  // the answer now streaming when its result is repeated.
  if (state.toolNames.has(id)) return;
  noteRequestOutput(state);
  if (item.type === "commandExecution" && item.source === "unifiedExecStartup") state.yieldableTools.set(id, "command");
  if (item.type === "dynamicToolCall") state.yieldableTools.set(id, "host");
  flushPending(state);
  openTool(state, id, call.name, call.input);
}

function handleItemCompleted(state: CodexStreamState, item: Json): void {
  const id = str(item.id) ?? "";
  if ((item.type === "agentMessage" || item.type === "reasoning") && state.streamed.get(id) === null) return;
  switch (item.type) {
    case "agentMessage": {
      state.retryItem = undefined;
      const full = str(item.text) ?? "";
      completeStreamed(state, id, full, "text");
      if (state.textItem !== id) return;
      if (item.phase === "final_answer" && (state.openToolUses.size || state.yieldableTools.size)) {
        // The answer's usage follows its completed item. A late command
        // result must commit neither the final text nor its tokens.
        state.answerBoundary = state.textStart?.id === id ? state.textStart
          : { outputTokens: state.usage.outputTokens, contextTokens: state.contextTokens };
      } else flushPending(state);
      return;
    }
    case "reasoning": {
      state.retryItem = undefined;
      const summary = Array.isArray(item.summary) ? (item.summary as unknown[]).filter((part): part is string => typeof part === "string").join("\n\n") : "";
      completeStreamed(state, id, summary, "thinking");
      if (state.thinkingItem === id) flushPending(state);
      return;
    }
    case "contextCompaction":
      state.callbacks.onProviderCompaction?.({ trigger: "auto" });
      return;
  }
  const call = codexToolCall(item);
  if (!call) {
    state.callbacks.onActivity?.();
    return;
  }
  const host = state.hostResults.get(id);
  state.hostResults.delete(id);
  const result = host ?? codexToolResult(item, state);
  if (state.yieldableTools.delete(id) && !state.openToolUses.has(id)) {
    // The launch already has a result in a committed round. Keep the
    // eventual result paired separately, with the original attachments.
    const completionId = id + "-completion";
    state.commandOutput.delete(id);
    if (item.type === "commandExecution") {
      openTool(state, completionId, "command_completion", { commandId: id, cmd: commandOf(item) });
    } else {
      openTool(state, completionId, "tool_completion", { callId: id, tool: call.name });
    }
    closeTool(state, completionId, result.output, result.isError, id);
    return;
  }
  if (!state.toolNames.has(id)) {
    // If the commentary's end and tool's start were lost together, the
    // completion still dates the call. Don't pull a newer commentary into
    // an older background command's round.
    const intro = openCommentary(state);
    if (intro?.startedAtMs && num(item.startedAtMs) > intro.startedAtMs) {
      retireTextItem(state, intro.id);
      flushPending(state);
    }
    openTool(state, id, call.name, call.input);
  }
  closeTool(state, id, result.output, result.isError);
}

function handleUsage(state: CodexStreamState, params: Json): void {
  const last = asRecord(asRecord(params.tokenUsage)?.last);
  if (!last) return;
  const inputTokens = num(last.inputTokens);
  const cachedInputTokens = num(last.cachedInputTokens);
  const cacheWriteInputTokens = num(last.cacheWriteInputTokens);
  const outputTokens = num(last.outputTokens);
  state.usage.inputTokens += inputTokens;
  state.usage.cachedInputTokens += cachedInputTokens;
  state.usage.cacheWriteInputTokens += cacheWriteInputTokens;
  state.usage.outputTokens += outputTokens;
  state.usage.requests += 1;
  if (inputTokens > 0) state.contextTokens = inputTokens;
  recordApiKeyUsage(state.accountKey, {
    model: state.model,
    inputTokens,
    cachedInputTokens,
    cacheMissInputTokens: cacheWriteInputTokens,
    outputTokens,
    serviceTier: state.billingTier,
  });
  const now = state.now();
  const startedAt = state.requestStartedAt ?? Math.max(state.lastUsageAt, state.lastToolDoneAt);
  if (outputTokens > 0 && now - startedAt >= 250) state.callbacks.onGenerationRate?.(outputTokens / ((now - startedAt) / 1000));
  state.lastUsageAt = now;
  state.requestStartedAt = null;
}

/** Feed one app-server notification for this turn's thread into the turn. */
export function pushCodexNotification(state: CodexStreamState, method: string, params: Json): void {
  if (state.done) return;
  if (typeof params.itemId === "string" && state.streamed.get(params.itemId) === null
      && (method === "item/agentMessage/delta" || method.startsWith("item/reasoning/"))) return;
  state.lastUpdateAt = state.now();
  switch (method) {
    case "item/agentMessage/delta":
      noteRequestOutput(state);
      streamText(state, str(params.itemId) ?? "", str(params.delta) ?? "");
      return;
    case "item/reasoning/summaryTextDelta":
      noteRequestOutput(state);
      streamThinking(state, str(params.itemId) ?? "", str(params.delta) ?? "");
      return;
    case "item/reasoning/summaryPartAdded": {
      const itemId = str(params.itemId) ?? "";
      if (state.thinkingItem === itemId && state.pendingThinking) streamThinking(state, itemId, "\n\n");
      return;
    }
    case "item/commandExecution/outputDelta": {
      const itemId = str(params.itemId) ?? "";
      const delta = str(params.delta) ?? "";
      if (delta) state.commandOutput.set(itemId, ((state.commandOutput.get(itemId) ?? "") + delta).slice(-200_000));
      state.callbacks.onActivity?.();
      return;
    }
    case "item/started": {
      const item = asRecord(params.item);
      if (item) handleItemStarted(state, item);
      return;
    }
    case "item/completed": {
      const item = asRecord(params.item);
      if (item) handleItemCompleted(state, item);
      return;
    }
    case "turn/completed": {
      // The app-server repeats its final answer in the turn summary. Only
      // complete that item, never re-run tools or revive an abandoned reply.
      const turn = asRecord(params.turn);
      if (state.cancelling || turn?.status !== "completed" || !Array.isArray(turn.items)) return;
      const answer = turn.items.map(asRecord).findLast(item => item?.type === "agentMessage" && item.phase === "final_answer");
      if (answer && str(answer.id) && str(answer.text)
          && (!state.textItem || state.textItem === answer.id || openCommentary(state))) {
        handleItemCompleted(state, answer);
      }
      return;
    }
    case "thread/tokenUsage/updated":
      handleUsage(state, params);
      state.callbacks.onActivity?.();
      return;
    default:
      state.callbacks.onActivity?.();
  }
}

/**
 * Close the turn's still-open items: an interrupted turn's as interrupted,
 * a finished turn's (a command left running) with its output so far.
 */
export function closeOpenTools(state: CodexStreamState, reason: "interrupted" | "ended"): void {
  // A successful turn can omit both the final item's completion and the
  // summary. Keep its streamed reply and usage out of the last tool round.
  const start = state.textStart;
  if (reason === "ended" && start?.phase === "final_answer" && start.id && start.id === state.textItem) {
    state.answerBoundary ??= start;
  }
  if (!state.answerBoundary) flushPending(state);
  // A host RPC can finish before its item arrives, or after a steer
  // backgrounded it. If Codex exits without item/completed, close the
  // result through the same path, including attachments and completion ids.
  for (const [id, host] of state.hostResults) {
    handleItemCompleted(state, { type: "dynamicToolCall", id, tool: host.name, arguments: host.input });
  }
  for (const id of [...state.openToolUses]) {
    const partial = state.commandOutput.get(id) ?? "";
    const output = reason === "interrupted"
      ? (partial ? `${partial}\n${INTERRUPTED_TOOL_OUTPUT}` : INTERRUPTED_TOOL_OUTPUT)
      : (partial ? `${partial}\n${STILL_RUNNING_NOTE}` : STILL_RUNNING_NOTE);
    closeTool(state, id, output, reason === "interrupted");
  }
}

/**
 * Keep what an interrupted or failed turn did. The thread holds it too, so
 * the round gets a resume mark and the next turn continues the thread.
 */
export function commitInterruptedTurn(state: CodexStreamState): void {
  if (state.done) return;
  closeOpenTools(state, "interrupted");
  flushPending(state);
  if (state.messages.length > 0 && state.messages.at(-1)!.role === "assistant") commitRound(state);
  state.done = true;
}

/**
 * Take a steered message in: flush what streamed before it and commit a
 * finished round, so the message joins the conversation after it.
 */
export function noteQueuedInputTaken(state: CodexStreamState): void {
  flushPending(state);
  // A userMessage means Codex advanced to another model request. A
  // yielded exec cell can leave a host tool (e.g. client_bash) running
  // just as long as a unified exec process. Leave both running.
  for (const id of state.openToolUses) {
    const kind = state.yieldableTools.get(id);
    if (!kind) continue;
    const host = state.hostResults.get(id);
    if (host) {
      // The executor finished before Codex sent item/completed.
      state.hostResults.delete(id);
      state.yieldableTools.delete(id);
      closeTool(state, id, host.output, host.isError);
      continue;
    }
    const partial = state.commandOutput.get(id) ?? "";
    const note = kind === "command" ? "[Command continues in the background.]" : "[Tool continues in the background.]";
    closeTool(state, id, partial + (partial && !partial.endsWith("\n") ? "\n" : "") + note, false);
  }
  if (state.openToolUses.size === 0 && state.messages.length > 0) commitRound(state);
}

/** turn/completed with status completed: close the turn. */
export function finishCodexTurn(state: CodexStreamState, turnId?: string | null): StreamResult {
  closeOpenTools(state, "ended");
  flushPending(state);
  releaseHeldResults(state);
  state.done = true;
  if (state.messages.at(-1)?.role !== "assistant") state.messages.push({ role: "assistant", content: [] });
  const final = state.messages[state.messages.length - 1];
  const point = resumePoint(state);
  if (turnId) point.codex.completedTurnId = turnId;
  final.providerData = point;
  const text = state.blocks.filter(b => b.type === "text").map(b => (b as { text: string }).text).join("\n\n");
  const thinking = state.blocks.filter(b => b.type === "thinking").map(b => (b as { text: string }).text).join("\n\n");
  const usage = state.usage;
  return {
    text,
    thinking,
    stopReason: "stop",
    blocks: state.blocks,
    toolCalls: [],
    transcriptMessages: state.messages,
    ...(state.contextTokens ? { inputTokens: state.contextTokens } : {}),
    ...(usage.requests > 0 ? { cachedInputTokens: usage.cachedInputTokens } : {}),
    outputTokens: usage.outputTokens,
    billingServiceTier: state.billingTier,
    ...(usage.requests > 0 ? {
      accountedUsage: {
        inputTokens: usage.inputTokens,
        cachedInputTokens: usage.cachedInputTokens,
        cacheMissInputTokens: usage.cacheWriteInputTokens,
        outputTokens: usage.outputTokens,
        requests: usage.requests,
      },
    } : {}),
    assistantProviderData: final.providerData,
  };
}
