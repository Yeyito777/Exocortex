import type { FastMode } from "@exocortex/shared/messages";
import { splitOwnerMessageId } from "@exocortex/shared/messages";
/**
 * Converts stored API messages to TUI-friendly display format.
 *
 * Pure data transformation — no dependencies on tools, registry,
 * or IPC. The summarizer is injected so the data layer doesn't
 * reach into the tool layer.
 */

import { CONTEXT_COMPACTION_FINISHED_KIND, isLegacyAgentMessage, SENT_MESSAGE_KIND, isModelNotice, LEGACY_CALL_STATUS_KIND, PROVIDER_NOTICE_KIND, combineMessageMetadata, type Block, type MessageMetadata, type ImageAttachment } from "./messages";
import { isModelVisibleSystemNotice, isToolResultMessage, isReplayHistoryMessage, userMessageUnwindFingerprints, type StoredMessage, type ApiContentBlock } from "./messages";
import type { ProviderId, ModelId, EffortLevel } from "./messages";
import type { DisplayEntry, ToolOutputInfo } from "@exocortex/shared/protocol";
import { imageIdForBytes, sniffImage } from "@exocortex/shared/image-sniff";

export type { DisplayEntry };

/** Minimal shape for content parts inside tool_result arrays. */
interface ContentPart {
  type: string;
  text?: string;
}

// ── Types ──────────────────────────────────────────────────────────

export interface ConversationDisplayData {
  convId: string;
  provider: ProviderId;
  model: ModelId;
  effort: EffortLevel;
  fastMode: FastMode;
  entries: DisplayEntry[];
  contextTokens: number | null;
  toolOutputsIncluded: boolean;
}

export interface BuildDisplayOptions {
  includeToolOutputs?: boolean;
  /** First stored message in this display suffix. */
  sequenceOffset?: number;
  /** Include daemon-authored identities used by interactive history editing. */
  includeUnwindFingerprints?: boolean;
  /** Canonical history preceding `messages` when rendering a split stream suffix. */
  unwindFingerprintPrefix?: StoredMessage[];
  /** Absolute replay-history cursor at the start of a split stream suffix. */
  replayHistoryPrefixCount?: number;
  /** First replay-history cursor whose user message may be unwound; null locks all. */
  editableUserHistoryStart?: number | null;
  /**
   * The assistant entry these messages may continue. The first entry built is
   * then what they add to it: its new blocks (maybe none) and its metadata now.
   */
  openTurn?: { metadata: MessageMetadata | null; canMergeNextAssistant: boolean };
}

/** Injected function that produces a display summary for a tool call. */
export type ToolSummarizerFn = (name: string, input: Record<string, unknown>) => { label: string; detail: string };

function stringifyToolResultContent(raw: string | ContentPart[]): string {
  return typeof raw === "string"
    ? raw
    : Array.isArray(raw)
      ? raw.filter((p) => p.type === "text").map((p) => p.text ?? "").join("\n")
      : String(raw ?? "");
}

/** Same position in a compact display and in the tool-output index. */
export function toolOutputRef(sequence: number, ordinal: number): string {
  return ordinal ? sequence.toString(36) + "." + ordinal.toString(36) : sequence.toString(36);
}

export function collectToolOutputs(
  messages: StoredMessage[],
  toolCallIds?: ReadonlySet<string>,
): ToolOutputInfo[] {
  const outputs: ToolOutputInfo[] = [];
  for (let sequence = 0; sequence < messages.length; sequence++) {
    const msg = messages[sequence];
    if (!Array.isArray(msg.content)) continue;
    let ordinal = 0;
    for (const part of msg.content) {
      if (part.type !== "tool_result") continue;
      const index = ordinal++;
      if (toolCallIds && !toolCallIds.has(part.tool_use_id)) continue;
      outputs.push({
        toolCallId: part.tool_use_id,
        outputRef: toolOutputRef(sequence, index),
        output: stringifyToolResultContent(part.content as string | ContentPart[]),
      });
    }
  }
  return outputs;
}

// ── Conversion ─────────────────────────────────────────────────────

/** Count unindexed, in-memory history without projecting blocks, images or
 * fingerprints. Match buildDisplayData's assistant folding and notice rules.
 * The display tests compare both paths on the same transcripts. */
export function countDisplayEntries(messages: readonly StoredMessage[]): number {
  let count = 0;
  let open: "assistant" | "result" | null = null;
  for (const msg of messages) {
    if (msg.role === "system" && isLegacyAgentMessage(msg.metadata)) continue;
    if (msg.role === "assistant") {
      if (open !== "result") count++;
      open = "assistant";
    } else if (msg.role === "user" && !isModelVisibleSystemNotice(msg) && isToolResultMessage(msg)) {
      if (!open) count++;
      open = "result";
    } else {
      open = null;
      if (msg.role === "system_instructions") continue;
      count++;
    }
  }
  return count;
}

export function buildDisplayData(
  convId: string,
  provider: ProviderId,
  model: ModelId,
  effort: EffortLevel,
  fastMode: FastMode,
  messages: StoredMessage[],
  lastContextTokens: number | null,
  summarizer: ToolSummarizerFn,
  options?: BuildDisplayOptions,
): ConversationDisplayData {
  const includeToolOutputs = options?.includeToolOutputs ?? true;
  const entries: DisplayEntry[] = [];
  const unwindFingerprints = options?.includeUnwindFingerprints
    ? userMessageUnwindFingerprints(messages, options.unwindFingerprintPrefix)
    : null;
  let replayHistoryCount = options?.replayHistoryPrefixCount ?? 0;

  let currentAI: { blocks: Block[]; metadata: MessageMetadata | null; canMergeNextAssistant: boolean } | null = options?.openTurn
    ? { blocks: [], ...options.openTurn } : null;

  function flushAI(): void {
    if (currentAI) {
      entries.push({ type: "ai", blocks: currentAI.blocks, metadata: currentAI.metadata });
      currentAI = null;
    }
  }

  /** `sentAt`: when the stored round ended, kept on its exo messages (Chat shows when an agent sent them). */
  function extractBlocks(content: string | ApiContentBlock[], sequence: number, sentAt?: number | null): Block[] {
    const blocks: Block[] = [];
    let ordinal = 0;
    if (typeof content === "string") {
      blocks.push({ type: "text", text: content });
    } else {
      for (const c of content) {
        if (c.type === "text") {
          blocks.push({ type: "text", text: c.text });
        } else if (c.type === "thinking") {
          blocks.push({ type: "thinking", text: c.thinking });
        } else if (c.type === "tool_use") {
          const s = summarizer(c.name, c.input);
          blocks.push({
            type: "tool_call",
            toolCallId: c.id,
            toolName: c.name,
            input: c.input,
            summary: c.presentation?.detail || s.detail || s.label,
            ...(c.presentation ? { presentation: c.presentation } : {}),
            ...(sentAt && c.name === "exo" && (c.input as { message?: unknown }).message !== undefined ? { sentAt } : {}),
          });
        } else if (c.type === "tool_result") {
          blocks.push({
            type: "tool_result",
            toolCallId: c.tool_use_id,
            ...(!includeToolOutputs ? { outputRef: toolOutputRef(sequence, ordinal++) } : {}),
            toolName: "",
            output: includeToolOutputs ? stringifyToolResultContent(c.content as string | ContentPart[]) : "",
            isError: c.is_error ?? false,
            ...(c.attachments?.length ? { images: c.attachments } : {}),
          });
        }
      }
    }
    return blocks;
  }

  const offset = options?.sequenceOffset ?? 0;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const historyCountBeforeMessage = replayHistoryCount;
    if (isReplayHistoryMessage(msg)) replayHistoryCount++;
    if (msg.role === "system_instructions") {
      flushAI();
      const text = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
      entries.push({ type: "system_instructions", text });
      continue;
    }
    // A legacy agent_message entry (an exo message's copy in the sender's
    // transcript, written until Dec 12 2026): the exo call shows it, so no view does.
    if (msg.role === "system" && isLegacyAgentMessage(msg.metadata)) continue;
    if (msg.role === "system") {
      flushAI();
      const text = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
      const isMutedStatus = msg.metadata?.kind === CONTEXT_COMPACTION_FINISHED_KIND
        || msg.metadata?.kind === LEGACY_CALL_STATUS_KIND
        || msg.metadata?.kind === PROVIDER_NOTICE_KIND
        || msg.metadata?.kind === SENT_MESSAGE_KIND;
      const color = isMutedStatus
        ? "muted"
        : text.startsWith("⟳") || text.startsWith("OpenAI usage limit reached") ? "warning" : "error";
      entries.push({
        type: "system",
        text,
        color,
        ...(msg.metadata ? { metadata: msg.metadata } : {}),
      });
      continue;
    }
    if (isModelVisibleSystemNotice(msg)) {
      flushAI();
      const text = typeof msg.content === "string"
        ? msg.content
        : msg.content
            .filter((c) => c.type === "text")
            .map((c) => (c as { type: "text"; text: string }).text)
            .join("\n") || JSON.stringify(msg.content);
      // What only the model was told: clients leave it out of the chat by its kind.
      const told = isModelNotice(msg.metadata);
      entries.push({
        type: "system",
        text,
        ...(told ? { color: "muted" } : {}),
        // Ordinary model-visible notices historically had no display metadata.
        // Preserve that projection while exposing the automation tag when one
        // is present so clients can distinguish externally generated notices.
        ...(msg.metadata?.automation || told ? { metadata: msg.metadata } : {}),
      });
      continue;
    }
    if (msg.role === "user") {
      if (typeof msg.content !== "string") {
        const contentArr = msg.content as ApiContentBlock[];
        const hasToolResults = contentArr.some((c) => c.type === "tool_result");
        if (hasToolResults) {
          // Tool-result messages are API-internal containers, never
          // user-authored prompts. Usually they directly follow an assistant
          // tool_use and fold into the open AI entry, but retry/system notices
          // can flush currentAI between tool_use and tool_result. In that case
          // start a new AI entry instead of rendering raw JSON as a user bubble.
          const blocks = extractBlocks(contentArr, offset + i);
          if (currentAI) {
            currentAI.blocks.push(...blocks);
            currentAI.canMergeNextAssistant = true;
          } else {
            currentAI = { blocks, metadata: msg.metadata, canMergeNextAssistant: true };
          }
          continue;
        }
        // User message with image blocks — extract text and images separately
        const hasImages = contentArr.some((c) => c.type === "image");
        if (hasImages) {
          flushAI();
          const textParts = contentArr.filter((c) => c.type === "text").map((c) => (c as { text: string }).text);
          const text = shownUserText(textParts.join("\n") || "", msg);
          const images: ImageAttachment[] = contentArr
            .filter((c) => c.type === "image")
            .map((c) => {
              const src = (c as { source: { media_type: string; data: string } }).source;
              return {
                mediaType: src.media_type as ImageAttachment["mediaType"],
                base64: src.data,
                sizeBytes: Math.ceil(src.data.length * 3 / 4) - (src.data.match(/=+$/) || [""])[0].length,
                ...userImageIdentity(c),
              };
            });
          entries.push({
            type: "user",
            text,
            images: images.length > 0 ? images : undefined,
            ...(msg.metadata ? { metadata: msg.metadata } : {}),
            ...(unwindFingerprints?.get(msg) ? { unwindFingerprint: unwindFingerprints.get(msg) } : {}),
            ...userContextCheckpoint(msg, historyCountBeforeMessage, options),
          });
          continue;
        }
      }
      flushAI();
      entries.push({
        type: "user",
        text: shownUserText(typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content), msg),
        ...(msg.metadata ? { metadata: msg.metadata } : {}),
        ...(unwindFingerprints?.get(msg) ? { unwindFingerprint: unwindFingerprints.get(msg) } : {}),
        ...userContextCheckpoint(msg, historyCountBeforeMessage, options),
      });
    } else if (msg.role === "assistant") {
      const sentAt = msg.metadata?.endedAt ?? msg.metadata?.startedAt;
      if (currentAI?.canMergeNextAssistant) {
        currentAI.blocks.push(...extractBlocks(msg.content, offset + i, sentAt));
        currentAI.metadata = combineMessageMetadata(currentAI.metadata, msg.metadata);
        currentAI.canMergeNextAssistant = false;
      } else {
        flushAI();
        currentAI = { blocks: extractBlocks(msg.content, offset + i, sentAt), metadata: msg.metadata, canMergeNextAssistant: false };
      }
    }
  }
  flushAI();

  return {
    convId,
    provider,
    model,
    effort,
    fastMode,
    entries,
    contextTokens: lastContextTokens,
    toolOutputsIncluded: includeToolOutputs,
  };
}

/** A user message's text as views show it: without his chat id line (ownerChatPrompt). */
function shownUserText(text: string, msg: StoredMessage): string {
  return msg.metadata?.messageId ? splitOwnerMessageId(text).text : text;
}

const userImageIdentities = new WeakMap<object, Pick<ImageAttachment, "imageId" | "width" | "height">>();

/**
 * Content id and size of a pasted image, so clients can fetch a preview after
 * the history payload drops its bytes. Cached per stored block: hashing a
 * large paste on every projection would be wasted work.
 */
function userImageIdentity(block: ApiContentBlock): Pick<ImageAttachment, "imageId" | "width" | "height"> {
  if (block.type !== "image" || !block.source.data) return {};
  const cached = userImageIdentities.get(block);
  if (cached) return cached;
  const bytes = Buffer.from(block.source.data, "base64");
  const sniffed = sniffImage(bytes);
  const identity = {
    imageId: imageIdForBytes(bytes),
    ...(sniffed ? { width: sniffed.width, height: sniffed.height } : {}),
  };
  userImageIdentities.set(block, identity);
  return identity;
}

function userContextCheckpoint(
  message: StoredMessage,
  historyCountBeforeMessage: number,
  options: BuildDisplayOptions | undefined,
): Pick<Extract<DisplayEntry, { type: "user" }>, "contextCheckpoint"> | Record<string, never> {
  const editableStart = options?.editableUserHistoryStart;
  // Direct data-transform callers that do not provide conversation compaction
  // state keep the legacy wire shape unless the message has a stored snapshot.
  if (editableStart === undefined && !message.contextCheckpoint) return {};
  return {
    contextCheckpoint: {
      editable: editableStart === undefined
        ? message.contextCheckpoint?.windowId == null
        : editableStart != null && historyCountBeforeMessage >= editableStart,
      contextTokens: message.contextCheckpoint?.contextTokens ?? null,
    },
  };
}
