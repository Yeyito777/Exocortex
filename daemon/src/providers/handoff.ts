/**
 * Handing a conversation to an agent session that has not seen all of it
 * (docs/model-switching.md).
 *
 * Providers without a session of their own (OpenAI, OpenRouter, DeepSeek,
 * ...) get the whole canonical history translated into their wire format on
 * every request. Agent CLIs that keep their own session (Claude Code, the
 * Antigravity CLI) resume their latest point and receive what they missed,
 * usually another model's turns, as a transcript ahead of the new message.
 * This module renders that transcript, images included, and says which
 * messages a session saw.
 */

import type { ApiContentBlock, ApiMessage, ProviderId } from "../messages";
import { replayImageValidator, type ImageValidator } from "../image-validation";

/** A transcript piece: text, or an image where it appeared in the conversation. */
export type HandoffPart =
  | { type: "text"; text: string }
  | { type: "image"; mediaType: string; data: string };

/**
 * Images a transcript carries natively, newest first; older ones become a
 * placeholder. Requests stay well under every provider's per-request image
 * limit, and the new message's own images are on top of these.
 */
export const MAX_HANDOFF_IMAGES = 8;

export const HANDOFF_HEADER = "<conversation_history>\nEarlier messages in this conversation that you have not seen in this session:\n\n";
export const HANDOFF_FOOTER = "\n</conversation_history>";

/**
 * The provider whose model wrote an assistant message, or null when the
 * message does not say. Replay data names it; otherwise the turn metadata does.
 */
export function assistantProvider(message: ApiMessage): ProviderId | null {
  if (message.role !== "assistant") return null;
  const data = message.providerData;
  if (data?.anthropic) return "anthropic";
  if (data?.gemini) return "gemini";
  if (data?.openai || data?.codex) return "openai";
  const metadata = message.metadata;
  const fromRate = metadata?.generationThroughput?.provider;
  if (fromRate) return fromRate;
  const model = metadata?.model;
  if (typeof model === "string") {
    if (/^claude-/i.test(model)) return "anthropic";
    if (/^gemini-/i.test(model)) return "gemini";
  }
  return null;
}

/** Whether any assistant message here was written by a model other than `provider`'s. */
export function hasOtherProviderTurns(messages: ApiMessage[], provider: ProviderId): boolean {
  return messages.some(message => message.role === "assistant" && assistantProvider(message) !== provider);
}

function imageOf(block: unknown, validImage: ImageValidator): { mediaType: string; data: string } | null {
  const record = block as { type?: string; source?: { type?: string; media_type?: string; data?: string } } | null;
  if (record?.type !== "image" || record.source?.type !== "base64") return null;
  const mediaType = record.source.media_type ?? "";
  const data = record.source.data ?? "";
  return mediaType && data && validImage(mediaType, data) ? { mediaType, data } : null;
}

function countImages(messages: ApiMessage[], validImage: ImageValidator): number {
  let count = 0;
  for (const message of messages) {
    if (typeof message.content === "string") continue;
    for (const block of message.content) {
      if (imageOf(block, validImage)) count++;
      else if (block.type === "tool_result" && Array.isArray(block.content)) count += block.content.filter(part => imageOf(part, validImage)).length;
    }
  }
  return count;
}

class PartWriter {
  readonly validImage = replayImageValidator();
  readonly parts: HandoffPart[] = [];
  private skip: number;
  omittedImages = 0;

  constructor(messages: ApiMessage[], maxImages: number) {
    this.skip = Math.max(0, countImages(messages, this.validImage) - maxImages);
  }

  text(text: string): void {
    if (!text) return;
    const last = this.parts.at(-1);
    if (last?.type === "text") last.text += text;
    else this.parts.push({ type: "text", text });
  }

  image(image: { mediaType: string; data: string }, placeholder: string): void {
    if (this.skip > 0) {
      this.skip--;
      this.omittedImages++;
      this.text(placeholder);
      return;
    }
    this.parts.push({ type: "image", mediaType: image.mediaType, data: image.data });
  }
}

type HandoffWriter = Pick<PartWriter, "validImage" | "text" | "image">;

function writeToolResult(writer: HandoffWriter, block: Extract<ApiContentBlock, { type: "tool_result" }>): void {
  writer.text(`[tool result ${block.tool_use_id}${block.is_error ? " (error)" : ""}]\n`);
  if (typeof block.content === "string") {
    writer.text(block.content);
    return;
  }
  let first = true;
  for (const part of block.content) {
    if (!first) writer.text("\n");
    first = false;
    const image = imageOf(part, writer.validImage);
    if (image) {
      writer.image(image, "[image omitted]");
      continue;
    }
    const record = part as { type?: string; text?: string };
    if (record.type === "text" && typeof record.text === "string") writer.text(record.text);
    else if (record.type === "image") writer.text("[image]");
    else writer.text(JSON.stringify(part));
  }
}

function writeBlock(writer: HandoffWriter, block: ApiContentBlock): boolean {
  switch (block.type) {
    case "text":
      if (!block.text) return false;
      writer.text(block.text);
      return true;
    case "thinking":
      // Another model's reasoning is not carried (docs/model-switching.md).
      return false;
    case "tool_use":
      writer.text(`[tool call ${block.name} ${block.id}]\n${JSON.stringify(block.input)}`);
      return true;
    case "tool_result":
      writeToolResult(writer, block);
      return true;
    case "image": {
      const image = imageOf(block, writer.validImage);
      if (image) writer.image(image, "[image omitted]");
      else writer.text("[image attached]");
      return true;
    }
  }
}

/**
 * History rendered as a transcript ("User:" / "Assistant:" sections), with
 * the newest `maxImages` images as image parts where they were sent or
 * returned by a tool.
 */
export function renderHandoffParts(messages: ApiMessage[], maxImages = MAX_HANDOFF_IMAGES): { parts: HandoffPart[]; omittedImages: number } {
  const writer = new PartWriter(messages, maxImages);
  writeHandoff(writer, messages, messages.length);
  return { parts: writer.parts, omittedImages: writer.omittedImages };
}

/** Use the same labels, separators and omissions for estimation and rendering. */
export function writeHandoff(writer: HandoffWriter, messages: ApiMessage[], end: number): void {
  let firstMessage = true;
  for (let index = 0; index < end; index++) {
    const message = messages[index];
    const blocks: ApiContentBlock[] = typeof message.content === "string"
      ? [{ type: "text", text: message.content }]
      : message.content;
    if (!blocks.some(block => block.type !== "thinking" && (block.type !== "text" || block.text.trim()))) continue;
    writer.text(`${firstMessage ? "" : "\n\n"}${message.role === "assistant" ? "Assistant" : "User"}:\n`);
    firstMessage = false;
    let firstBlock = true;
    for (const block of blocks) {
      if (block.type === "thinking" || (block.type === "text" && !block.text)) continue;
      if (!firstBlock) writer.text("\n\n");
      firstBlock = !writeBlock(writer, block) && firstBlock;
    }
  }
}

/** The transcript of `history` wrapped for a session that has not seen it; empty when there is none. */
export function handoffTranscript(history: ApiMessage[], maxImages = MAX_HANDOFF_IMAGES): HandoffPart[] {
  const { parts } = renderHandoffParts(history, maxImages);
  if (parts.length === 0) return [];
  const out: HandoffPart[] = [{ type: "text", text: HANDOFF_HEADER }, ...parts, { type: "text", text: HANDOFF_FOOTER }];
  // Merge the header/footer into neighbouring text.
  const merged: HandoffPart[] = [];
  for (const part of out) {
    const last = merged.at(-1);
    if (part.type === "text" && last?.type === "text") last.text += part.text;
    else merged.push(part.type === "text" ? { ...part } : part);
  }
  return merged;
}

export const MISSING_TOOL_RESULT = "No result was recorded for this tool call.";

// Claude can return one parallel result before emitting its last call.
// Remember positions only in our own repair arrays. When a later message
// carries the real result, use it in place of the provisional error.
type MissingResults = Map<string, { content: ApiContentBlock[]; index: number }>;

function addPlaceholders(content: ApiContentBlock[], ids: Iterable<string>, missing?: MissingResults): ApiContentBlock[] {
  for (const id of ids) {
    missing?.set(id, { content, index: content.length });
    content.push({ type: "tool_result", tool_use_id: id, content: MISSING_TOOL_RESULT, is_error: true });
  }
  return content;
}

/** The usual case takes no sets or temporary blocks. Parallel results
 * that came back in another order still go through the full check. */
function answeredInOrder(content: ApiMessage["content"], open: string[]): boolean {
  let next = 0;
  if (typeof content !== "string") {
    for (const block of content) {
      if (block.type !== "tool_result") continue;
      if (next === open.length || block.tool_use_id !== open[next]) return false;
      next++;
    }
  }
  return next === open.length;
}

function repairResults(message: ApiMessage, open: string[], keepStrayResults: boolean, missing: MissingResults): ApiMessage {
  const blocks: ApiContentBlock[] = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
  const calls = new Set(open);
  const kept: ApiContentBlock[] = [];
  let movedOrDropped = false;
  for (const block of blocks) {
    if (block.type !== "tool_result") continue;
    const id = block.tool_use_id;
    if (calls.delete(id)) {
      kept.push(block);
      continue;
    }
    const earlier = missing.get(id);
    if (earlier) {
      earlier.content[earlier.index] = block;
      missing.delete(id);
    } else if (keepStrayResults) {
      kept.push(block);
      continue;
    }
    movedOrDropped = true;
  }
  if (!movedOrDropped && calls.size === 0) return message;
  addPlaceholders(kept, calls, missing);
  for (const block of blocks) if (block.type !== "tool_result") kept.push(block);
  return { ...message, content: kept };
}

/**
 * History with every tool call answered by the message after it and every
 * tool result answering a call just before it, as the OpenAI and
 * chat-completions APIs require. Histories from agent CLIs (another model's
 * turn, an interrupted round) need not pair up: late answers move back
 * alongside their peers, an unanswered call gets a placeholder result,
 * and a result without its call is dropped (unless
 * `keepStrayResults`: an OpenAI compaction item can hold the call). Returns
 * `messages` itself when nothing changes.
 */
export function pairToolCalls(messages: ApiMessage[], keepStrayResults = false): ApiMessage[] {
  // Copy only up to the first repair. Inserting each placeholder in the
  // middle of a full copy repeatedly moves all the messages after it.
  let out: ApiMessage[] | undefined;
  let missing: MissingResults | undefined;
  const open: string[] = [];
  for (let i = 0; i < messages.length; i++) {
    let message = messages[i];
    if (message.role === "assistant") {
      if (open.length > 0) {
        (out ??= messages.slice(0, i)).push({ role: "user", content: addPlaceholders([], open, missing ??= new Map()) });
        open.length = 0;
      }
      if (typeof message.content !== "string") {
        for (const block of message.content) if (block.type === "tool_use") open.push(block.id);
      }
    } else {
      if (!answeredInOrder(message.content, open)) {
        message = repairResults(message, open, keepStrayResults, missing ??= new Map());
        if (message !== messages[i]) out ??= messages.slice(0, i);
      }
      open.length = 0;
    }
    out?.push(message);
  }
  if (open.length > 0) (out ??= messages.slice()).push({ role: "user", content: addPlaceholders([], open) });
  return out ?? messages;
}
