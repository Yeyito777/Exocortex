/**
 * Deterministic UI display labels derived from canonical model ids.
 *
 * Keep raw provider ids for persistence / API calls, and derive concise,
 * provider-consistent labels for passive UI surfaces.
 */

import type { ModelId } from "./messages";

const DEEPSEEK_MODEL_RE = /^deepseek-v(\d+)-(.+)$/i;
const CLAUDE_MODEL_RE = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?=$|[-[])/i;

function capitalizeFirst(text: string): string {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

function formatDeepSeekModelDisplayName(modelId: string): string | null {
  const match = DEEPSEEK_MODEL_RE.exec(modelId);
  if (!match) return null;

  const [, version, tier] = match;
  return `DeepSeek V${version} ${capitalizeFirst(tier.toLowerCase())}`;
}

function formatClaudeModelDisplayName(modelId: string): string | null {
  const match = CLAUDE_MODEL_RE.exec(modelId);
  if (!match) return null;

  // Ignore any trailing date/build or [1m] suffix and keep the family + semantic version.
  const [, family, major, minor] = match;
  return `${capitalizeFirst(family.toLowerCase())} ${major}${minor ? `.${minor}` : ""}`;
}

function formatOpenAIModelDisplayName(modelId: string): string | null {
  const match = /^gpt-(\d+(?:\.\d+)*)((?:-[a-z0-9]+)*)$/i.exec(modelId);
  if (!match) return null;
  const words = match[2].split("-").filter(Boolean).map(word => capitalizeFirst(word.toLowerCase()));
  return ["GPT", match[1], ...words].join("-");
}

/**
 * Convert a canonical provider model id into a short deterministic UI label.
 *
 * Examples:
 *   gpt-5.4                    -> GPT-5.4
 *   gpt-5.4-mini               -> GPT-5.4-Mini
 *   deepseek-v4-pro            -> DeepSeek V4 Pro
 *   claude-opus-5-5            -> Opus 5.5
 */
export function formatModelDisplayName(modelId: ModelId): string {
  if (modelId === "ox-alpha") return "Ox Alpha";
  const gemini = /^gemini-(\d+(?:\.\d+)?)-([a-z]+)$/i.exec(modelId);
  if (gemini) return `Gemini ${gemini[1]} ${capitalizeFirst(gemini[2].toLowerCase())}`;
  if (modelId === "gpt-daybreak-blue-latest") return "Daybreak Blue";
  return formatOpenAIModelDisplayName(modelId)
    ?? formatDeepSeekModelDisplayName(modelId)
    ?? formatClaudeModelDisplayName(modelId)
    ?? capitalizeFirst(modelId);
}
