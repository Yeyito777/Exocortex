import type { ApiContentBlock, ApiMessage, EffortLevel, ModelId } from "../../messages";
import { isValidImagePayload } from "../../image-validation";
import { pairToolCalls } from "../handoff";
import type { StreamOptions } from "../types";

export type OpenAICompatibleMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | OpenAICompatibleUserPart[] }
  | { role: "assistant"; content: string; reasoning_content?: string; tool_calls?: OpenAICompatibleToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export type OpenAICompatibleUserPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface OpenAICompatibleToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface OpenAICompatibleEffortFields {
  thinking?: { type: "enabled" | "disabled" };
  reasoning_effort?: "low" | "high" | "max";
}

export interface OpenAICompatibleRequestProfile {
  providerLabel: string;
  supportsImages: boolean;
  strictTools?: boolean;
  mapEffort: (effort: EffortLevel | undefined) => OpenAICompatibleEffortFields;
}

export interface OpenAICompatibleRequestBody {
  model: ModelId;
  messages: OpenAICompatibleMessage[];
  stream: true;
  max_tokens?: number;
  tools?: OpenAICompatibleToolDefinition[];
  tool_choice?: "auto";
  parallel_tool_calls?: boolean;
  thinking?: { type: "enabled" | "disabled" };
  reasoning_effort?: "low" | "high" | "max";
  stream_options: { include_usage: true };
}

interface OpenAICompatibleToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
    strict?: true;
  };
}

function encodeImage(mediaType: string, base64: string): string {
  return `data:${mediaType};base64,${base64}`;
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

function extractToolResultImages(content: string | unknown[]): Array<{ mediaType: string; base64: string }> {
  if (!Array.isArray(content)) return [];
  return content
    .filter((part): part is { type?: string; source?: { type?: string; media_type?: string; data?: string } } => !!part && typeof part === "object")
    .filter((part) => part.type === "image" && part.source?.type === "base64" && !!part.source.media_type && !!part.source.data)
    .map((part) => ({ mediaType: part.source!.media_type!, base64: part.source!.data! }))
    .filter((image) => isValidImagePayload(image.mediaType, image.base64));
}

function userPartsFromBlocks(blocks: ApiContentBlock[], profile: OpenAICompatibleRequestProfile): OpenAICompatibleUserPart[] {
  const parts: OpenAICompatibleUserPart[] = [];
  for (const block of blocks) {
    if (block.type === "text") {
      parts.push({ type: "text", text: block.text });
      continue;
    }
    if (block.type !== "image") continue;
    if (!profile.supportsImages) {
      parts.push({ type: "text", text: `[Image omitted: ${profile.providerLabel} does not support image inputs.]` });
      continue;
    }
    if (!isValidImagePayload(block.source.media_type, block.source.data)) {
      parts.push({ type: "text", text: `[Invalid ${block.source.media_type || "image"} attachment omitted before sending to ${profile.providerLabel}.]` });
      continue;
    }
    parts.push({
      type: "image_url",
      image_url: { url: encodeImage(block.source.media_type, block.source.data) },
    });
  }
  return parts;
}

function appendUserParts(
  out: OpenAICompatibleMessage[],
  parts: OpenAICompatibleUserPart[],
  profile: OpenAICompatibleRequestProfile,
): void {
  if (parts.length === 0) return;
  if (profile.supportsImages) {
    out.push({ role: "user", content: parts });
    return;
  }
  const text = parts
    .filter((part): part is Extract<OpenAICompatibleUserPart, { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("\n");
  if (text.trim()) out.push({ role: "user", content: text });
}

function assistantFromBlocks(blocks: ApiContentBlock[]): OpenAICompatibleMessage {
  const text: string[] = [];
  const thinking: string[] = [];
  const calls: Extract<ApiContentBlock, { type: "tool_use" }>[] = [];
  for (const block of blocks) {
    if (block.type === "text") text.push(block.text);
    else if (block.type === "thinking" && block.thinking) thinking.push(block.thinking);
    else if (block.type === "tool_use") calls.push(block);
  }
  const content = text.join("\n");
  const reasoning = thinking.join("\n");
  const toolCalls = calls.map((block): OpenAICompatibleToolCall => ({
    id: block.id,
    type: "function",
    function: { name: block.name, arguments: JSON.stringify(block.input) },
  }));
  return {
    role: "assistant",
    content,
    // Reasoning models with interleaved tool use need this field replayed.
    // Some providers require the field even when a terse tool-call round
    // emitted no reasoning, so retain an explicit empty value in that case.
    ...(reasoning || toolCalls.length > 0 ? { reasoning_content: reasoning } : {}),
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
  };
}

export function buildOpenAICompatibleMessages(
  history: ApiMessage[],
  system: string | undefined,
  profile: OpenAICompatibleRequestProfile,
): OpenAICompatibleMessage[] {
  // Another model's history can leave a call unanswered (../handoff.ts).
  const messages = pairToolCalls(history);
  const out: OpenAICompatibleMessage[] = [];
  if (system?.trim()) out.push({ role: "system", content: system });

  for (const message of messages) {
    if (message.role === "user") {
      if (typeof message.content === "string") {
        out.push({ role: "user", content: message.content });
        continue;
      }

      // Strict chat APIs require consecutive tool rows for parallel calls.
      // Tool images are user messages, so hold them until the group closes.
      let toolImages: OpenAICompatibleMessage[] | undefined;
      for (const result of message.content) {
        if (result.type !== "tool_result") continue;
        out.push({
          role: "tool",
          tool_call_id: result.tool_use_id,
          content: extractToolResultText(result.content),
        });
        if (profile.supportsImages) {
          const images = extractToolResultImages(result.content);
          if (images.length > 0) {
            (toolImages ??= []).push({
              role: "user",
              content: [
                { type: "text", text: `Image output for tool call ${result.tool_use_id}.` },
                ...images.map((image): OpenAICompatibleUserPart => ({
                  type: "image_url",
                  image_url: { url: encodeImage(image.mediaType, image.base64) },
                })),
              ],
            });
          }
        }
      }
      if (toolImages) for (const item of toolImages) out.push(item);
      const parts = userPartsFromBlocks(message.content, profile);
      appendUserParts(out, parts, profile);
      continue;
    }

    if (typeof message.content === "string") {
      out.push({ role: "assistant", content: message.content });
      continue;
    }
    out.push(assistantFromBlocks(message.content));
  }

  return out;
}

function buildTools(
  tools: StreamOptions["tools"],
  profile: OpenAICompatibleRequestProfile,
): OpenAICompatibleToolDefinition[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return (tools as Array<{ name: string; description: string; input_schema: Record<string, unknown> }>).map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.input_schema,
      ...(profile.strictTools ? { strict: true as const } : {}),
    },
  }));
}

export function buildOpenAICompatibleRequestBody(
  messages: ApiMessage[],
  model: ModelId,
  options: StreamOptions,
  profile: OpenAICompatibleRequestProfile,
): OpenAICompatibleRequestBody {
  const tools = buildTools(options.tools, profile);
  return {
    model,
    messages: buildOpenAICompatibleMessages(messages, options.system, profile),
    stream: true,
    stream_options: { include_usage: true },
    ...profile.mapEffort(options.effort),
    ...(options.maxTokens != null ? { max_tokens: options.maxTokens } : {}),
    ...(tools ? { tools, tool_choice: "auto", parallel_tool_calls: true } : {}),
  };
}
