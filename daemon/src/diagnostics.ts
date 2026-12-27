import { rmSync } from "node:fs";
import { readdir, stat, unlink } from "node:fs/promises";
import { createHash } from "crypto";
import { join } from "path";
import { diagnosticsDir, worktreeName } from "@exocortex/shared/paths";
import { resolveModelTokenPricing, type TokenPricingServiceTier } from "@exocortex/shared/token-pricing";
import type { ApiContentBlock, ApiMessage, ModelId, ProviderId, TokenTrackingContext } from "./messages";
import type { ApiToolCall, ModelRequestDiagnostics, StreamResult } from "./providers/types";
import { canonicalizeModel } from "./providers/registry";
import { classifyInputTokenUsage } from "./token-stats";
import { appendFileSoon, flushDiskSync } from "./disk-queue";
import { log } from "./log";

const DIAGNOSTICS_VERSION = 2;
const INSTANCE_ID = worktreeName() ?? "main";
const ERROR_REASON_MAX_CHARS = 2_000;
const TOOL_RESULTS_PER_REQUEST_MAX = 32;
const DIAGNOSTICS_RETENTION_DAYS = 7;
const DIAGNOSTICS_FILE_MAX_BYTES = 32 * 1024 * 1024;
const RETENTION_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
let lastRetentionCheckAt = 0;
const fullDiagnosticsFiles = new Set<string>();
const diagnosticsFileBytes = new Map<string, number>();

export interface ToolCallDiagnosticsInput {
  conversationId?: string;
  round: number;
  calls: ApiToolCall[];
  results: Array<{ toolCallId: string; toolName: string; output: string; isError: boolean;
    timing?: { schedulingWaitMs: number; executionDurationMs: number } }>;
  batchDurationMs: number;
}

function localDay(timestamp: number): string {
  const date = new Date(timestamp);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

type DiagnosticKind = "model-requests" | "tool-calls" | "model-loop";

function diagnosticsFile(kind: DiagnosticKind, timestamp: number): string {
  return join(diagnosticsDir(), kind, `${INSTANCE_ID}-${localDay(timestamp)}.jsonl`);
}

async function removeExpiredDiagnostics(timestamp: number): Promise<void> {
  if (timestamp - lastRetentionCheckAt < RETENTION_CHECK_INTERVAL_MS) return;
  lastRetentionCheckAt = timestamp;
  const cutoffDay = localDay(timestamp - DIAGNOSTICS_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  for (const kind of ["model-requests", "tool-calls", "model-loop"] as const) {
    const dir = join(diagnosticsDir(), kind);
    let files: string[];
    try {
      files = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of files) {
      const day = name.match(/-(\d{4}-\d{2}-\d{2})\.jsonl$/)?.[1];
      if (!day || day >= cutoffDay) continue;
      const file = join(dir, name);
      try {
        await unlink(file);
        fullDiagnosticsFiles.delete(file);
        diagnosticsFileBytes.delete(file);
      } catch (err) {
        log("warn", `diagnostics: failed to remove expired file ${file}: ${err instanceof Error ? err.message : err}`);
      }
    }
  }
}

type DiagnosticTarget = { kind: DiagnosticKind; file: string };

/** Check today's cap before scanning histories or hashing tool inputs and outputs. */
function diagnosticTarget(kind: DiagnosticKind, timestamp: number): DiagnosticTarget | undefined {
  void removeExpiredDiagnostics(timestamp);
  const file = diagnosticsFile(kind, timestamp);
  return fullDiagnosticsFiles.has(file) ? undefined : { kind, file };
}

function appendDiagnostic({ kind, file }: DiagnosticTarget, record: Record<string, unknown>): void {
  const failed = (err: unknown) => log("warn", `diagnostics: failed to append ${kind}: ${err instanceof Error ? err.message : err}`);
  try {
    appendFileSoon(file, `${JSON.stringify(record)}\n`, {
      mode: 0o600,
      onError: failed,
      // The daily cap counts what the file holds already, from the first append on.
      beforeAppend: async bytes => {
        const total = (diagnosticsFileBytes.get(file) ?? await stat(file).then(found => found.size, () => 0)) + bytes;
        diagnosticsFileBytes.set(file, total);
        if (total <= DIAGNOSTICS_FILE_MAX_BYTES || fullDiagnosticsFiles.has(file)) return;
        fullDiagnosticsFiles.add(file);
        log("warn", `diagnostics: capped ${file} at ${DIAGNOSTICS_FILE_MAX_BYTES} bytes; skipping further records today`);
      },
    });
  } catch (err) { failed(err); }
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function stableJson(value: unknown): string {
  if (value == null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((key) => `${JSON.stringify(key)}:${stableJson(obj[key])}`).join(",")}}`;
}

function hashValue(value: unknown): string {
  return `sha256:${createHash("sha256").update(stableJson(value)).digest("hex")}`;
}

function extractToolResultText(content: string | unknown[]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return String(content ?? "");
  return content
    .filter((part): part is { type?: string; text?: string } => !!part && typeof part === "object")
    .filter((part) => part.type === "text")
    .map((part) => part.text ?? "")
    .join("\n");
}

function buildErrorReason(output: string, isError: boolean): { errorReason?: string; errorReasonTruncated?: boolean } {
  if (!isError) return {};
  return {
    errorReason: output.slice(0, ERROR_REASON_MAX_CHARS),
    errorReasonTruncated: output.length > ERROR_REASON_MAX_CHARS,
  };
}

function summarizeToolResults(messages: ApiMessage[]): Array<{ callId: string; name?: string; outputChars: number; outputBytes: number; isError: boolean; errorReason?: string; errorReasonTruncated?: boolean }> {
  const callNames = new Map<string, string>();
  const results: Array<{ callId: string; name?: string; outputChars: number; outputBytes: number; isError: boolean; errorReason?: string; errorReasonTruncated?: boolean }> = [];

  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type === "tool_use") {
        callNames.set(block.id, block.name);
      } else if (block.type === "tool_result") {
        const output = extractToolResultText(block.content);
        const isError = block.is_error === true;
        results.push({
          callId: block.tool_use_id,
          ...(callNames.has(block.tool_use_id) ? { name: callNames.get(block.tool_use_id) } : {}),
          outputChars: output.length,
          outputBytes: byteLength(output),
          isError,
          ...buildErrorReason(output, isError),
        });
      }
    }
  }

  return results;
}

function contentBlocksForSize(message: ApiMessage): ApiContentBlock[] {
  return typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
}

function inputCharCount(messages: ApiMessage[]): number {
  let chars = 0;
  for (const message of messages) {
    if (typeof message.content === "string") {
      chars += message.content.length;
      continue;
    }
    for (const block of contentBlocksForSize(message)) {
      if (block.type === "text") chars += block.text.length;
      else if (block.type === "thinking") chars += block.thinking.length;
      else if (block.type === "tool_result") chars += extractToolResultText(block.content).length;
      else if (block.type === "tool_use") chars += stableJson(block.input).length;
      else if (block.type === "image") chars += block.source.data.length;
    }
  }
  return chars;
}

export function recordModelRequestDiagnostics(
  provider: ProviderId,
  model: ModelId,
  messages: ApiMessage[],
  result: StreamResult,
  tracking?: TokenTrackingContext,
  newMessages: ApiMessage[] = messages,
  request: { serviceTier?: TokenPricingServiceTier } = {},
): void {
  const timestamp = Date.now();
  const target = diagnosticTarget("model-requests", timestamp);
  if (!target) return;
  const input = classifyInputTokenUsage(provider, result.inputTokens, result.cachedInputTokens, result.cacheMissInputTokens);
  const requestedServiceTier = request.serviceTier ?? "standard";
  const billingServiceTier = result.billingServiceTier ?? requestedServiceTier;
  const canonicalModel = canonicalizeModel(provider, model);
  const pricing = resolveModelTokenPricing(canonicalModel, {
    serviceTier: billingServiceTier,
    inputTokens: input.inputTokens,
    timestamp,
  });
  const providerDiagnostics: ModelRequestDiagnostics | undefined = result.requestDiagnostics;
  const newToolResults = summarizeToolResults(newMessages);
  const omittedToolResults = Math.max(0, newToolResults.length - TOOL_RESULTS_PER_REQUEST_MAX);

  appendDiagnostic(target, {
    version: DIAGNOSTICS_VERSION,
    type: "model_request",
    timestamp,
    instance: INSTANCE_ID,
    provider,
    model,
    ...(canonicalModel !== model ? { canonicalModel } : {}),
    source: tracking?.source,
    conversationId: tracking?.conversationId,
    inputTokens: input.inputTokens,
    cachedInputTokens: input.cachedInputTokens,
    cacheMissInputTokens: input.cacheMissInputTokens,
    uncachedInputTokens: input.uncachedInputTokens,
    unmeasuredInputTokens: input.unmeasuredInputTokens,
    outputTokens: result.outputTokens ?? 0,
    cacheHitRatio: input.inputTokens > 0 && result.cachedInputTokens != null
      ? input.cachedInputTokens / input.inputTokens
      : null,
    requestedServiceTier,
    billingServiceTier,
    pricing: pricing?.provider === provider ? {
      basisModel: pricing.basisModel,
      rateClass: pricing.rateClass,
      inputUsdPerMillion: pricing.inputUsdPerMillion,
      cachedInputUsdPerMillion: pricing.cachedInputUsdPerMillion,
      cacheMissInputUsdPerMillion: pricing.cacheMissInputUsdPerMillion,
      outputUsdPerMillion: pricing.outputUsdPerMillion,
    } : null,
    inputChars: inputCharCount(messages),
    inputMessages: messages.length,
    toolCallsRequested: result.toolCalls.map((call) => call.name),
    toolResultsIncluded: newToolResults.slice(-TOOL_RESULTS_PER_REQUEST_MAX),
    toolResultsIncludedCount: newToolResults.length,
    toolResultsIncludedOmitted: omittedToolResults,
    ...(providerDiagnostics ?? {}),
  });
}

export function recordToolCallDiagnostics(input: ToolCallDiagnosticsInput): void {
  if (!input.results.length) return;
  const timestamp = Date.now();
  const target = diagnosticTarget("tool-calls", timestamp);
  if (!target) return;
  const callsById = new Map(input.calls.map((call) => [call.id, call]));
  for (const result of input.results) {
    const call = callsById.get(result.toolCallId);
    appendDiagnostic(target, {
      version: DIAGNOSTICS_VERSION,
      type: "tool_call",
      timestamp,
      instance: INSTANCE_ID,
      conversationId: input.conversationId,
      round: input.round,
      toolCallId: result.toolCallId,
      toolName: result.toolName,
      inputBytes: call ? byteLength(stableJson(call.input)) : 0,
      inputHash: call ? hashValue(call.input) : null,
      outputChars: result.output.length,
      outputBytes: byteLength(result.output),
      outputHash: hashValue(result.output),
      isError: result.isError,
      ...buildErrorReason(result.output, result.isError),
      batchDurationMs: input.batchDurationMs,
      ...(result.timing ?? {}),
    });
  }
}

export function resetDiagnosticsForTest(): void {
  flushDiskSync();
  rmSync(diagnosticsDir(), { recursive: true, force: true });
  lastRetentionCheckAt = 0;
  fullDiagnosticsFiles.clear();
  diagnosticsFileBytes.clear();
}

export function recordModelLoopDiagnostics(record: Record<string, unknown>): void {
  const timestamp = Date.now();
  const target = diagnosticTarget("model-loop", timestamp);
  if (!target) return;
  appendDiagnostic(target, {
    version: DIAGNOSTICS_VERSION,
    type: "model_loop_round",
    timestamp,
    instance: INSTANCE_ID,
    pid: process.pid,
    ...record,
  });
}
