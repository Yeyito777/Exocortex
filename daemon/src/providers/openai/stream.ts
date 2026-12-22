import { log } from "../../log";
import { ContextWindowProviderError, needsHardwareKey, NonRetryableProviderError } from "../errors";
import type { ApiToolCall } from "../types";
import type { ContentBlock, StreamCallbacks, StreamResult } from "../types";
import { extractReasoningRawContent, extractReasoningSummaries, finalizeReasoningItem, hasPreservableReasoning, hasRenderableReasoning, mergeReasoningSummaries, projectReasoningSummaryText } from "./reasoning";
import type { OpenAICompactionItem, OpenAIReasoningItem } from "./types";
import { openAIToolCallItem, parseOpenAIToolInput } from "./tool-wire";

export interface OpenAIStreamToolState {
  id: string;
  name: string;
  arguments: string;
}

interface OpenAIReadState {
  renderedBlocks: OpenAIRenderableBlock[];
  renderedTail: RenderedSource | null;
  canonicalDeltasForTest: boolean;
  responseId?: string;
  inputTokens?: number;
  cachedInputTokens?: number;
  cacheMissInputTokens?: number;
  outputTokens?: number;
  billingServiceTier?: "standard" | "fast" | "ultrafast";
  stopReason: string;
  compactionDoneCount: number;
  responseCompleted: boolean;
  /** The model declined: the reply's text is its refusal, not an answer. */
  refused: boolean;
  toolCalls: ApiToolCall[];
  toolCallsByOutputIndex: Map<number, ApiToolCall>;
  textStarted: Set<string>;
  textStates: Map<number, string[]>;
  textOutputIndexesById: Map<string, number>;
  toolStates: Map<number, OpenAIStreamToolState>;
  reasoningStates: Map<number, OpenAIReasoningItem>;
  compactionStates: Map<number, OpenAICompactionItem>;
  compactionOutputIndexesById: Map<string, number>;
  reasoningOutputIndexesById: Map<string, number>;
  currentReasoningIndexes: Map<number, number>;
  currentReasoningOutputIndex: number | null;
  currentRawReasoningIndexes: Map<number, number>;
}

function createReadState(canonicalDeltasForTest = false): OpenAIReadState {
  return {
    renderedBlocks: [],
    renderedTail: null,
    canonicalDeltasForTest,
    stopReason: "",
    compactionDoneCount: 0,
    responseCompleted: false,
    refused: false,
    toolCalls: [],
    toolCallsByOutputIndex: new Map<number, ApiToolCall>(),
    textStarted: new Set<string>(),
    textStates: new Map<number, string[]>(),
    textOutputIndexesById: new Map<string, number>(),
    toolStates: new Map<number, OpenAIStreamToolState>(),
    reasoningStates: new Map<number, OpenAIReasoningItem>(),
    compactionStates: new Map<number, OpenAICompactionItem>(),
    compactionOutputIndexesById: new Map<string, number>(),
    reasoningOutputIndexesById: new Map<string, number>(),
    currentReasoningIndexes: new Map<number, number>(),
    currentReasoningOutputIndex: null,
    currentRawReasoningIndexes: new Map<number, number>(),
  };
}

interface OpenAIErrorPayload {
  message?: string;
  code?: string;
  type?: string;
}

function extractOpenAIErrorPayload(value: unknown): OpenAIErrorPayload | undefined {
  if (typeof value === "string") return { message: value };
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  return {
    ...(typeof record.message === "string" ? { message: record.message } : {}),
    ...(typeof record.code === "string" ? { code: record.code } : {}),
    ...(typeof record.type === "string" ? { type: record.type } : {}),
  };
}

function isContextWindowExceededError(error: OpenAIErrorPayload | undefined): boolean {
  const haystacks = [error?.message, error?.code, error?.type]
    .filter((value): value is string => typeof value === "string")
    .map((value) => value.toLowerCase());

  return haystacks.some((value) =>
    value.includes("context_length_exceeded")
    || value.includes("maximum context length")
    || value.includes("too many tokens")
    || (value.includes("context window") && (value.includes("exceed") || value.includes("too large")))
    || (value.includes("input") && value.includes("exceed") && value.includes("context"))
  );
}

function buildOpenAIStreamError(error: OpenAIErrorPayload | undefined, fallback: string): Error {
  const message = error?.message ?? fallback;
  if (needsHardwareKey(message)) return new NonRetryableProviderError(message);
  return isContextWindowExceededError(error)
    ? new ContextWindowProviderError(message)
    : new Error(message);
}

function nextOutputStateIndex(state: OpenAIReadState): number {
  let index = 0;
  while (state.reasoningStates.has(index) || state.textStates.has(index) || state.toolStates.has(index) || state.compactionStates.has(index)) index++;
  return index;
}

function handleCompletedCompactionItem(state: OpenAIReadState, outputIndex: number, item: Record<string, unknown>): void {
  if (typeof item.encrypted_content !== "string" || item.encrypted_content.length === 0) return;
  if (typeof item.id === "string" && item.id.length > 0) {
    state.compactionOutputIndexesById.set(item.id, outputIndex);
  }
  state.compactionStates.set(outputIndex, {
    ...(typeof item.id === "string" && item.id.length > 0 ? { id: item.id } : {}),
    encryptedContent: item.encrypted_content,
    ...(item.internal_chat_message_metadata_passthrough !== undefined
      ? { internalChatMessageMetadataPassthrough: item.internal_chat_message_metadata_passthrough }
      : {}),
  });
}

function isCompactionItem(item: Record<string, unknown>): boolean {
  return item.type === "compaction" || item.type === "compaction_summary";
}

function resolveCompactionOutputIndex(state: OpenAIReadState, item: Record<string, unknown>): number | undefined {
  if (typeof item.id === "string") {
    const byId = state.compactionOutputIndexesById.get(item.id);
    if (byId !== undefined) return byId;
  }
  if (typeof item.encrypted_content !== "string") return undefined;
  const matching = [...state.compactionStates.entries()]
    .filter(([, existing]) => existing.encryptedContent === item.encrypted_content);
  return matching.length === 1 ? matching[0][0] : undefined;
}

function resolveTextOutputIndex(state: OpenAIReadState, event: Record<string, unknown>): number | null {
  const rawOutputIndex = event.output_index;
  if (typeof rawOutputIndex === "number" && Number.isFinite(rawOutputIndex)) return rawOutputIndex;
  const itemId = typeof event.item_id === "string" ? event.item_id : typeof event.id === "string" ? event.id : null;
  if (itemId) return state.textOutputIndexesById.get(itemId) ?? null;
  return null;
}

function ensureTextContentSlot(textParts: string[], contentIndex: number): void {
  while (textParts.length <= contentIndex) textParts.push("");
}

function setTextContent(state: OpenAIReadState, outputIndex: number, contentIndex: number, text: string): void {
  const textParts = [...(state.textStates.get(outputIndex) ?? [])];
  ensureTextContentSlot(textParts, contentIndex);
  textParts[contentIndex] = text;
  state.textStates.set(outputIndex, textParts);
}

function appendTextContent(state: OpenAIReadState, outputIndex: number, contentIndex: number, delta: string): void {
  const textParts = [...(state.textStates.get(outputIndex) ?? [])];
  ensureTextContentSlot(textParts, contentIndex);
  textParts[contentIndex] += delta;
  state.textStates.set(outputIndex, textParts);
}

function joinedTextContent(textParts: string[] | undefined): string {
  return (textParts ?? []).join("");
}

function handleCompletedMessageItem(state: OpenAIReadState, item: Record<string, unknown>): void {
  const content = Array.isArray(item.content) ? item.content : [];
  const itemId = typeof item.id === "string" ? item.id : undefined;
  const outputIndex = itemId != null
    ? (state.textOutputIndexesById.get(itemId) ?? nextOutputStateIndex(state))
    : nextOutputStateIndex(state);

  const textParts = [...(state.textStates.get(outputIndex) ?? [])];
  for (const [contentIndex, rawPart] of content.entries()) {
    if (!rawPart || typeof rawPart !== "object") continue;
    const part = rawPart as { type?: string; text?: string; refusal?: string };
    if (part.type !== "output_text" && part.type !== "refusal") continue;
    if (part.type === "refusal") state.refused = true;
    ensureTextContentSlot(textParts, contentIndex);
    textParts[contentIndex] = (part.type === "refusal" ? part.refusal : part.text) ?? "";
  }

  if (joinedTextContent(textParts).length === 0) return;
  state.textStates.set(outputIndex, textParts);
  if (itemId) state.textOutputIndexesById.set(itemId, outputIndex);
}

function ensureReasoningSummarySlot(reasoning: OpenAIReasoningItem, summaryIndex: number): void {
  while (reasoning.summaries.length <= summaryIndex) reasoning.summaries.push("");
}

function resolveReasoningOutputIndex(state: OpenAIReadState, event: Record<string, unknown>): number | null {
  const rawOutputIndex = event.output_index;
  if (typeof rawOutputIndex === "number" && Number.isFinite(rawOutputIndex)) {
    return rawOutputIndex;
  }
  const itemId = typeof event.item_id === "string"
    ? event.item_id
    : typeof event.id === "string"
      ? event.id
      : null;
  if (itemId) {
    const mapped = state.reasoningOutputIndexesById.get(itemId);
    if (mapped != null) return mapped;
  }
  return state.currentReasoningOutputIndex;
}

function ensureReasoningSummaryState(
  state: OpenAIReadState,
  outputIndex: number,
  summaryIndex: number,
): OpenAIReasoningItem | undefined {
  const reasoning = state.reasoningStates.get(outputIndex);
  if (!reasoning) return undefined;
  ensureReasoningSummarySlot(reasoning, summaryIndex);
  return reasoning;
}

function ensureRawReasoningSlot(reasoning: OpenAIReasoningItem, contentIndex: number): void {
  if (!reasoning.rawContent) reasoning.rawContent = [];
  while (reasoning.rawContent.length <= contentIndex) reasoning.rawContent.push("");
}

function handleCompletedReasoningItem(state: OpenAIReadState, item: Record<string, unknown>): void {
  const itemId = typeof item.id === "string" ? item.id : undefined;
  const knownOutputIndex = itemId != null
    ? state.reasoningOutputIndexesById.get(itemId)
    : undefined;
  const existing = knownOutputIndex != null
    ? state.reasoningStates.get(knownOutputIndex)
    : [...state.reasoningStates.values()].find((candidate) => candidate.id === String(item.id ?? ""));
  const summaries = extractReasoningSummaries(item);

  const rawContent = extractReasoningRawContent(item);

  if (existing) {
    existing.summaries = mergeReasoningSummaries(existing.summaries, summaries);
    if (rawContent.length > 0) existing.rawContent = rawContent;
    if (typeof item.encrypted_content === "string") {
      existing.encryptedContent = item.encrypted_content;
    }
    return;
  }

  const outputIndex = nextOutputStateIndex(state);
  const reasoningItem: OpenAIReasoningItem = {
    id: String(item.id ?? outputIndex),
    encryptedContent: typeof item.encrypted_content === "string" ? item.encrypted_content : null,
    summaries,
    ...(rawContent.length > 0 ? { rawContent } : {}),
  };
  state.reasoningStates.set(outputIndex, reasoningItem);
  state.reasoningOutputIndexesById.set(reasoningItem.id, outputIndex);
}

type OpenAIRenderableBlock = Extract<ContentBlock, { type: "thinking" | "text" }>;

interface RenderedSource {
  outputIndex: number;
  kind: "text" | "raw" | "summary";
  contentIndex: number;
  /** Plain summaries cannot turn into the hidden HTML-placeholder projection. */
  plainSummary?: boolean;
}

function buildOrderedBlocks(state: OpenAIReadState): OpenAIRenderableBlock[] {
  const orderedReasoningEntries = [...state.reasoningStates.entries()]
    .sort((a, b) => a[0] - b[0]);
  const orderedTextEntries = [...state.textStates.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([outputIndex, textParts]) => ({ outputIndex, text: joinedTextContent(textParts) }))
    .filter((entry) => entry.text.length > 0);
  const orderedEntries = [
    ...orderedReasoningEntries.map(([outputIndex, item]) => ({ outputIndex, kind: "reasoning" as const, item })),
    ...orderedTextEntries.map(({ outputIndex, text }) => ({ outputIndex, kind: "text" as const, text })),
  ].sort((a, b) => a.outputIndex - b.outputIndex);

  const orderedBlocks: OpenAIRenderableBlock[] = [];
  state.renderedTail = null;
  for (const entry of orderedEntries) {
    if (entry.kind === "reasoning") {
      const raw = entry.item.rawContent?.some(text => text.length > 0) === true;
      const texts = raw ? entry.item.rawContent! : entry.item.summaries;
      for (const [contentIndex, original] of texts.entries()) {
        const text = raw ? original : projectReasoningSummaryText(original);
        if (!text) continue;
        orderedBlocks.push({ type: "thinking", text, signature: "" });
        const first = original.trimStart()[0];
        state.renderedTail = {
          outputIndex: entry.outputIndex, kind: raw ? "raw" : "summary", contentIndex,
          plainSummary: !!first && first !== "*" && first !== "<",
        };
      }
    } else {
      orderedBlocks.push({ type: "text", text: entry.text });
      const parts = state.textStates.get(entry.outputIndex)!;
      let contentIndex = parts.length - 1;
      while (contentIndex > 0 && !parts[contentIndex]) contentIndex--;
      state.renderedTail = { outputIndex: entry.outputIndex, kind: "text", contentIndex };
    }
  }
  return orderedBlocks;
}

/**
 * Emit a diff only when it can be represented as ordinary tail streaming.
 *
 * The chunk protocol can append to the current last block and start new blocks,
 * but it cannot patch an earlier block once later blocks already exist. When an
 * OpenAI event revises an earlier block, fall back to a full canonical sync.
 */
function emitTailDiff(before: OpenAIRenderableBlock[], after: OpenAIRenderableBlock[], cb: StreamCallbacks): boolean {
  if (before.length > after.length) return false;

  for (let i = 0; i < before.length; i++) {
    const prev = before[i];
    const next = after[i];
    if (prev.type !== next.type) return false;
    const isLastSharedBlock = i === before.length - 1;
    if (!isLastSharedBlock) {
      if (prev.text !== next.text) return false;
      continue;
    }
    if (!next.text.startsWith(prev.text)) return false;
  }

  if (before.length > 0) {
    const prev = before[before.length - 1];
    const next = after[before.length - 1];
    const suffix = next.text.slice(prev.text.length);
    if (suffix) {
      if (next.type === "text") cb.onText(suffix);
      else cb.onThinking(suffix);
    }
  }

  for (let i = before.length; i < after.length; i++) {
    cb.onBlockStart?.(after[i].type);
    if (after[i].type === "text") cb.onText(after[i].text);
    else cb.onThinking(after[i].text);
  }
  return true;
}

function emitOrSyncBlocks(before: OpenAIRenderableBlock[], after: OpenAIRenderableBlock[], cb: StreamCallbacks): void {
  if (!emitTailDiff(before, after, cb)) cb.onBlocksUpdate?.(after);
}

function updateBlocks(state: OpenAIReadState, cb: StreamCallbacks, mutate: () => void): void {
  const before = state.canonicalDeltasForTest ? buildOrderedBlocks(state) : state.renderedBlocks;
  mutate();
  state.renderedBlocks = buildOrderedBlocks(state);
  emitOrSyncBlocks(before, state.renderedBlocks, cb);
}

/**
 * Known append-only deltas do not need an O(total output) prefix comparison.
 * Earlier items/parts, summary projections and raw/summary switches still use
 * canonical rebuilding. Keep previously published sync snapshots immutable.
 */
function canAppendRenderedTail(state: OpenAIReadState, source: RenderedSource, delta: string): boolean {
  const tail = state.renderedTail;
  if (state.canonicalDeltasForTest || !Number.isInteger(source.contentIndex) || source.contentIndex < 0) return false;
  if (!delta || !tail || tail.outputIndex !== source.outputIndex || tail.kind !== source.kind) return false;
  if (source.kind === "text" ? source.contentIndex < tail.contentIndex : source.contentIndex !== tail.contentIndex) return false;
  if (source.kind === "summary" && !tail.plainSummary) return false;
  return true;
}

function appendRenderedTail(state: OpenAIReadState, cb: StreamCallbacks, source: RenderedSource, delta: string): void {
  const tail = state.renderedTail!;
  const before = state.renderedBlocks;
  const last = before[before.length - 1]!;
  state.renderedBlocks = [...before.slice(0, -1), { ...last, text: last.text + delta }];
  state.renderedTail = { ...tail, contentIndex: source.contentIndex };
  if (last.type === "text") cb.onText(delta);
  else cb.onThinking(delta);
}

function resolveTextContentIndex(event: Record<string, unknown>): number {
  return typeof event.content_index === "number" ? event.content_index : 0;
}

function resolveReasoningContentIndex(state: OpenAIReadState, event: Record<string, unknown>, outputIndex: number): number {
  const contentIndex = typeof event.content_index === "number"
    ? event.content_index
    : (state.currentRawReasoningIndexes.get(outputIndex) ?? 0);
  state.currentRawReasoningIndexes.set(outputIndex, contentIndex);
  return contentIndex;
}

function resolveReasoningSummaryIndex(state: OpenAIReadState, event: Record<string, unknown>, outputIndex: number): number {
  const summaryIndex = typeof event.summary_index === "number"
    ? event.summary_index
    : (state.currentReasoningIndexes.get(outputIndex) ?? 0);
  state.currentReasoningIndexes.set(outputIndex, summaryIndex);
  return summaryIndex;
}

function handleStreamEvent(state: OpenAIReadState, event: Record<string, unknown>, cb: StreamCallbacks): void {
  switch (event.type) {
    case "response.created":
      state.responseId = (event.response as { id?: string } | undefined)?.id;
      break;

    case "response.output_item.added": {
      const item = event.item as Record<string, unknown> | undefined;
      if (!item) break;
      const outputIndex = typeof event.output_index === "number" && Number.isFinite(event.output_index)
        ? event.output_index
        : nextOutputStateIndex(state);
      if (item.type === "function_call" || item.type === "custom_tool_call") {
        state.toolStates.set(outputIndex, {
          id: String(item.call_id ?? ""),
          name: String(item.name ?? ""),
          arguments: "",
        });
      } else if (item.type === "message") {
        if (typeof item.id === "string") state.textOutputIndexesById.set(item.id, outputIndex);
        if (!state.textStates.has(outputIndex)) state.textStates.set(outputIndex, []);
      } else if (item.type === "reasoning") {
        const reasoningItem: OpenAIReasoningItem = {
          id: String(item.id ?? outputIndex),
          encryptedContent: typeof item.encrypted_content === "string" ? item.encrypted_content : null,
          summaries: [],
        };
        state.reasoningStates.set(outputIndex, reasoningItem);
        state.reasoningOutputIndexesById.set(reasoningItem.id, outputIndex);
        state.currentReasoningOutputIndex = outputIndex;
      } else if (isCompactionItem(item)) {
        if (typeof item.id === "string" && item.id.length > 0) {
          state.compactionOutputIndexesById.set(item.id, outputIndex);
        }
        handleCompletedCompactionItem(state, outputIndex, item);
      }
      break;
    }

    case "response.refusal.delta":
    case "response.output_text.delta": {
      const outputIndex = resolveTextOutputIndex(state, event);
      const delta = String(event.delta ?? "");
      if (outputIndex == null) {
        const itemId = String(event.item_id ?? "assistant");
        if (!state.textStarted.has(itemId)) {
          state.textStarted.add(itemId);
          cb.onBlockStart?.("text");
        }
        cb.onText(delta);
        break;
      }
      const contentIndex = resolveTextContentIndex(event);
      const source: RenderedSource = { outputIndex, kind: "text", contentIndex };
      if (canAppendRenderedTail(state, source, delta)) {
        appendTextContent(state, outputIndex, contentIndex, delta);
        appendRenderedTail(state, cb, source, delta);
      } else {
        updateBlocks(state, cb, () => { appendTextContent(state, outputIndex, contentIndex, delta); });
      }
      break;
    }

    case "response.refusal.done":
    case "response.output_text.done": {
      const outputIndex = resolveTextOutputIndex(state, event);
      if (outputIndex == null) break;
      updateBlocks(state, cb, () => {
        setTextContent(state, outputIndex, resolveTextContentIndex(event), String(event.text ?? event.refusal ?? ""));
      });
      break;
    }

    case "response.custom_tool_call_input.delta":
    case "response.function_call_arguments.delta": {
      const outputIndex = event.output_index as number;
      const toolState = state.toolStates.get(outputIndex);
      if (toolState) {
        toolState.arguments += String(event.delta ?? "");
        // A call is not executable/renderable until complete, but its input
        // generation is real progress. Keep the app watchdog in sync with
        // both WS and HTTP/SSE without allowing empty/whitespace storms or
        // orphan/malformed deltas to mask a genuinely stalled response.
        if (typeof event.delta === "string" && /\S/.test(event.delta)) cb.onActivity?.();
      }
      break;
    }

    case "response.reasoning_summary_part.added": {
      const outputIndex = resolveReasoningOutputIndex(state, event);
      if (outputIndex == null) break;
      state.currentReasoningOutputIndex = outputIndex;
      ensureReasoningSummaryState(state, outputIndex, resolveReasoningSummaryIndex(state, event, outputIndex));
      break;
    }

    case "response.reasoning_text.delta": {
      const outputIndex = resolveReasoningOutputIndex(state, event);
      if (outputIndex == null) break;
      state.currentReasoningOutputIndex = outputIndex;
      const contentIndex = resolveReasoningContentIndex(state, event, outputIndex);
      const reasoning = state.reasoningStates.get(outputIndex);
      if (!reasoning) break;
      const delta = String(event.delta ?? "");
      const source: RenderedSource = { outputIndex, kind: "raw", contentIndex };
      if (canAppendRenderedTail(state, source, delta)) {
        ensureRawReasoningSlot(reasoning, contentIndex);
        reasoning.rawContent![contentIndex] += delta;
        appendRenderedTail(state, cb, source, delta);
      } else {
        updateBlocks(state, cb, () => {
          ensureRawReasoningSlot(reasoning, contentIndex);
          reasoning.rawContent![contentIndex] += delta;
        });
      }
      break;
    }

    case "response.reasoning_text.done": {
      const outputIndex = resolveReasoningOutputIndex(state, event);
      if (outputIndex == null) break;
      state.currentReasoningOutputIndex = outputIndex;
      const contentIndex = resolveReasoningContentIndex(state, event, outputIndex);
      const reasoning = state.reasoningStates.get(outputIndex);
      if (!reasoning) break;
      updateBlocks(state, cb, () => {
        ensureRawReasoningSlot(reasoning, contentIndex);
        reasoning.rawContent![contentIndex] = String(event.text ?? "");
      });
      break;
    }

    case "response.reasoning_summary_text.delta": {
      const outputIndex = resolveReasoningOutputIndex(state, event);
      if (outputIndex == null) break;
      state.currentReasoningOutputIndex = outputIndex;
      const summaryIndex = resolveReasoningSummaryIndex(state, event, outputIndex);
      const reasoning = ensureReasoningSummaryState(state, outputIndex, summaryIndex);
      if (!reasoning) break;
      const delta = String(event.delta ?? "");
      const source: RenderedSource = { outputIndex, kind: "summary", contentIndex: summaryIndex };
      if (canAppendRenderedTail(state, source, delta)) {
        reasoning.summaries[summaryIndex] += delta;
        appendRenderedTail(state, cb, source, delta);
      } else {
        updateBlocks(state, cb, () => { reasoning.summaries[summaryIndex] += delta; });
      }
      break;
    }

    case "response.reasoning_summary_text.done": {
      const outputIndex = resolveReasoningOutputIndex(state, event);
      if (outputIndex == null) break;
      state.currentReasoningOutputIndex = outputIndex;
      const summaryIndex = resolveReasoningSummaryIndex(state, event, outputIndex);
      const reasoning = ensureReasoningSummaryState(state, outputIndex, summaryIndex);
      if (!reasoning) break;
      updateBlocks(state, cb, () => {
        reasoning.summaries[summaryIndex] = String(event.text ?? "");
      });
      break;
    }

    case "response.output_item.done": {
      const item = event.item as Record<string, unknown> | undefined;
      const outputIndex = typeof event.output_index === "number" && Number.isFinite(event.output_index)
        ? event.output_index
        : item && isCompactionItem(item)
          ? resolveCompactionOutputIndex(state, item) ?? nextOutputStateIndex(state)
          : resolveReasoningOutputIndex(state, event);
      if (!item || outputIndex == null) break;
      if (item.type === "function_call" || item.type === "custom_tool_call") {
        const toolState = state.toolStates.get(outputIndex);
        const rawArgs = toolState?.arguments || String(item.arguments ?? "{}");
        let input: Record<string, unknown> = {};
        try {
          input = parseOpenAIToolInput(item, rawArgs);
        } catch {
          log("warn", `openai api: failed to parse tool input for ${String(item.name ?? "unknown")}`);
        }
        const toolCall = {
          id: toolState?.id || String(item.call_id ?? ""),
          name: toolState?.name || String(item.name ?? ""),
          input,
          ...(item.status === "incomplete" ? { incomplete: true as const } : {}),
        };
        state.toolCalls.push(toolCall);
        state.toolCallsByOutputIndex.set(outputIndex, toolCall);
        state.toolStates.delete(outputIndex);
      } else if (item.type === "reasoning") {
        updateBlocks(state, cb, () => {
          handleCompletedReasoningItem(state, item);
          if (state.currentReasoningOutputIndex === outputIndex) {
            state.currentReasoningOutputIndex = null;
          }
        });
      } else if (item.type === "message") {
        updateBlocks(state, cb, () => {
          handleCompletedMessageItem(state, item);
        });
      } else if (isCompactionItem(item)) {
        state.compactionDoneCount += 1;
        handleCompletedCompactionItem(state, outputIndex, item);
      }
      break;
    }

    case "response.completed":
    case "response.incomplete": {
      const response = event.response as {
        id?: string;
        usage?: {
          input_tokens?: number;
          input_tokens_details?: {
            cached_tokens?: number;
            cache_write_tokens?: number;
          };
          output_tokens?: number;
        };
        service_tier?: string;
        incomplete_details?: { reason?: string };
        output?: Array<Record<string, unknown>>;
      } | undefined;
      updateBlocks(state, cb, () => {
        if (!state.responseId && typeof response?.id === "string") state.responseId = response.id;
        state.inputTokens = response?.usage?.input_tokens;
        state.outputTokens = response?.usage?.output_tokens;
        state.cachedInputTokens = response?.usage?.input_tokens_details?.cached_tokens;
        state.cacheMissInputTokens = response?.usage?.input_tokens_details?.cache_write_tokens;
        if (response?.service_tier === "ultrafast") {
          state.billingServiceTier = "ultrafast";
        } else if (response?.service_tier === "priority" || response?.service_tier === "fast") {
          state.billingServiceTier = "fast";
        } else if (response?.service_tier === "default") {
          state.billingServiceTier = "standard";
        }
        for (const [outputIndex, item] of (response?.output ?? []).entries()) {
          if (item.type === "reasoning") {
            handleCompletedReasoningItem(state, item);
          } else if (item.type === "function_call" || item.type === "custom_tool_call") {
            if (!state.toolCalls.some((call) => call.id === String(item.call_id ?? ""))) {
              let input: Record<string, unknown> = {};
              try {
                input = parseOpenAIToolInput(item);
              } catch {}
              const toolCall = {
                id: String(item.call_id ?? ""),
                name: String(item.name ?? ""),
                input,
                ...(item.status === "incomplete" ? { incomplete: true as const } : {}),
              };
              state.toolCalls.push(toolCall);
              state.toolCallsByOutputIndex.set(outputIndex, toolCall);
            }
          } else if (item.type === "message") {
            handleCompletedMessageItem(state, item);
          } else if (isCompactionItem(item)) {
            handleCompletedCompactionItem(state, outputIndex, item);
          }
        }
      });
      state.stopReason = event.type === "response.completed"
        ? (state.toolCalls.length > 0 ? "tool_use" : state.refused ? "refusal" : "stop")
        : String(response?.incomplete_details?.reason ?? "incomplete");
      state.responseCompleted = event.type === "response.completed";
      break;
    }

    case "response.failed": {
      const response = event.response as { error?: unknown } | undefined;
      throw buildOpenAIStreamError(extractOpenAIErrorPayload(response?.error), "OpenAI response failed");
    }

    case "error": {
      const error = extractOpenAIErrorPayload(event.error) ?? extractOpenAIErrorPayload(event);
      throw buildOpenAIStreamError(error, "OpenAI stream error");
    }
  }
}

function buildResponseOutputItems(state: OpenAIReadState): unknown[] {
  // Build the items exactly as the next full replay will serialize this
  // assistant message via buildOpenAIInput(): reasoning provider data first,
  // then one assistant message containing all rendered text blocks, then tool
  // calls.  Matching the replay shape (rather than the raw provider output
  // shape) is what lets OpenAITurnSession do a strict baseline comparison.
  const items: unknown[] = [...state.compactionStates.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, item]) => ({
      type: "compaction",
      ...(item.id ? { id: item.id } : {}),
      encrypted_content: item.encryptedContent,
      ...(item.internalChatMessageMetadataPassthrough !== undefined
        ? { internal_chat_message_metadata_passthrough: item.internalChatMessageMetadataPassthrough }
        : {}),
    }));

  items.push(...[...state.reasoningStates.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, item]) => ({
        type: "reasoning",
        id: item.id,
        ...(item.encryptedContent !== null ? { encrypted_content: item.encryptedContent } : {}),
        summary: item.summaries.map((text) => ({ type: "summary_text", text })),
    })));

  const textParts = [...state.textStates.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, parts]) => joinedTextContent(parts))
    .filter((text) => text.length > 0);
  if (textParts.length > 0) {
    items.push({
      type: "message",
      role: "assistant",
      content: textParts.map((text) => ({ type: "output_text", text })),
    });
  }

  items.push(...[...state.toolCallsByOutputIndex.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, toolCall]) => openAIToolCallItem(toolCall)));

  return items;
}

function finalizeReadState(state: OpenAIReadState): StreamResult {
  const orderedReasoningEntries = [...state.reasoningStates.entries()]
    .sort((a, b) => a[0] - b[0])
    .filter(([, item]) => hasPreservableReasoning(item));
  const orderedReasoningItems = orderedReasoningEntries.map(([, item]) => item);
  const orderedCompactionItems = [...state.compactionStates.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, item]) => item);
  const orderedTextEntries = [...state.textStates.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([outputIndex, textParts]) => ({ outputIndex, text: joinedTextContent(textParts) }))
    .filter((entry) => entry.text.length > 0);
  const orderedBlocks = buildOrderedBlocks(state);

  const fullText = orderedTextEntries.map(({ text }) => text).join("");
  const fullThinking = orderedBlocks
    .filter((block): block is Extract<ContentBlock, { type: "thinking" }> => block.type === "thinking")
    .map((block) => block.text)
    .join("");
  if (!state.stopReason && state.toolCalls.length > 0) state.stopReason = "tool_use";

  return {
    text: fullText,
    thinking: fullThinking,
    stopReason: state.stopReason,
    blocks: orderedBlocks,
    toolCalls: state.toolCalls,
    inputTokens: state.inputTokens,
    cachedInputTokens: state.cachedInputTokens,
    cacheMissInputTokens: state.cacheMissInputTokens,
    outputTokens: state.outputTokens,
    billingServiceTier: state.billingServiceTier,
    responseOutputItems: buildResponseOutputItems(state),
    ...(orderedCompactionItems.length > 0 ? { compactionItems: orderedCompactionItems } : {}),
    compactionDoneCount: state.compactionDoneCount,
    responseCompleted: state.responseCompleted,
    assistantProviderData: {
      openai: {
        ...(state.responseId ? { responseId: state.responseId } : {}),
        reasoningItems: orderedReasoningItems,
        ...(orderedCompactionItems.length > 0 ? { compactionItems: orderedCompactionItems } : {}),
      },
    },
  };
}

export function readOpenAIEventsForTest(
  events: Record<string, unknown>[],
  callbacks: Partial<StreamCallbacks> = {},
  canonicalDeltasForTest = false,
): StreamResult {
  const cb: StreamCallbacks = {
    onText: callbacks.onText ?? (() => {}),
    onThinking: callbacks.onThinking ?? (() => {}),
    onActivity: callbacks.onActivity,
    onBlockStart: callbacks.onBlockStart,
    onBlocksUpdate: callbacks.onBlocksUpdate,
    onSignature: callbacks.onSignature,
    onToolCall: callbacks.onToolCall,
    onToolResult: callbacks.onToolResult,
    onHeaders: callbacks.onHeaders,
    onRetry: callbacks.onRetry,
  };
  const state = createReadState(canonicalDeltasForTest);
  for (const event of events) {
    handleStreamEvent(state, event, cb);
  }
  return finalizeReadState(state);
}

export interface OpenAIEventAccumulator {
  handle(event: Record<string, unknown>): void;
  finalize(): StreamResult;
}

export function createOpenAIEventAccumulator(cb: StreamCallbacks): OpenAIEventAccumulator {
  const state = createReadState();
  return {
    handle(event: Record<string, unknown>) {
      handleStreamEvent(state, event, cb);
    },
    finalize() {
      return finalizeReadState(state);
    },
  };
}
