import type { ModelId } from "@exocortex/shared/messages";
import { openAIWireModel } from "@exocortex/shared/daybreak";

interface OpenAIModelCapabilityOverride {
  supportsReasoningSummary?: boolean;
  supportsImages?: boolean;
  supportsMaxReasoningEffort?: boolean;
  supportsUltraReasoningEffort?: boolean;
  ultraReasoningEffortForRequest?: "xhigh" | "max";
  usesResponsesLite?: boolean;
  supportsFastServiceTier?: boolean;
  defaultVerbosity?: "low" | "medium" | "high";
}

// Model-level wire quirks verified against the Codex Responses endpoint.
// Keep these here so request building and UI metadata stay in sync.
const GPT_6_2_CAPABILITIES: OpenAIModelCapabilityOverride = {
  supportsMaxReasoningEffort: true,
  supportsUltraReasoningEffort: true,
  // Ultra is plain max: Codex's own ultra adds automatic delegation to its
  // subagents, which Exocortex leaves to exo.
  ultraReasoningEffortForRequest: "max",
  usesResponsesLite: true,
  defaultVerbosity: "low",
};

const OPENAI_MODEL_CAPABILITY_OVERRIDES = new Map<ModelId, OpenAIModelCapabilityOverride>([
  // Codex catalog 0.175.0 (2026-12-09): low…max plus ultra, Responses Lite, low verbosity.
  // GPT-6.3 Astra (0.177.3, 2026-12-12) is the same, plus "persistent" reasoning
  // that Exocortex does not offer.
  ["gpt-6.3-astra", GPT_6_2_CAPABILITIES],
  ["gpt-6.2-astra", GPT_6_2_CAPABILITIES],
  ["gpt-6.2-sol", GPT_6_2_CAPABILITIES],
  ["gpt-6.1-terra", GPT_6_2_CAPABILITIES],
  ["gpt-6.1-sol", {
    supportsMaxReasoningEffort: true,
    supportsUltraReasoningEffort: true,
    ultraReasoningEffortForRequest: "xhigh",
    usesResponsesLite: true,
    defaultVerbosity: "low",
  }],
  ["gpt-6-astra", {
    supportsMaxReasoningEffort: true,
    supportsUltraReasoningEffort: true,
    ultraReasoningEffortForRequest: "xhigh",
    usesResponsesLite: true,
    defaultVerbosity: "low",
  }],
  ["gpt-5.6-sol", {
    supportsUltraReasoningEffort: true,
  }],
  ["gpt-6-sol", {
    supportsMaxReasoningEffort: true,
    supportsUltraReasoningEffort: true,
  }],
  ["gpt-6-luna", {
    supportsMaxReasoningEffort: true,
  }],
  ["gpt-5.6-terra", {
    supportsUltraReasoningEffort: true,
  }],
  ["gpt-5.3-codex-spark", {
    supportsReasoningSummary: false,
    supportsImages: false,
  }],
]);

function openAIModelCapabilityOverride(model: ModelId): OpenAIModelCapabilityOverride | undefined {
  return OPENAI_MODEL_CAPABILITY_OVERRIDES.get(openAIWireModel(model));
}

export function supportsOpenAIReasoningSummary(model: ModelId): boolean {
  return openAIModelCapabilityOverride(model)?.supportsReasoningSummary ?? true;
}

export function supportsOpenAIImageInputs(model: ModelId): boolean {
  return openAIModelCapabilityOverride(model)?.supportsImages ?? true;
}

export function supportsOpenAIMaxReasoningEffort(model: ModelId): boolean {
  return /^gpt-5\.6-/.test(model)
    || openAIModelCapabilityOverride(model)?.supportsMaxReasoningEffort === true;
}

export function usesOpenAIResponsesLite(model: ModelId): boolean {
  return openAIModelCapabilityOverride(model)?.usesResponsesLite === true;
}

export function supportsOpenAIUltraReasoningEffort(model: ModelId): boolean {
  return openAIModelCapabilityOverride(model)?.supportsUltraReasoningEffort === true;
}

export function openAIUltraReasoningEffortForRequest(model: ModelId): "xhigh" | "max" {
  return openAIModelCapabilityOverride(model)?.ultraReasoningEffortForRequest
    ?? (supportsOpenAIMaxReasoningEffort(model) ? "max" : "xhigh");
}

export function supportsOpenAIFastServiceTier(model: ModelId): boolean {
  return openAIModelCapabilityOverride(model)?.supportsFastServiceTier ?? true;
}

export function defaultOpenAIVerbosity(model: ModelId): "low" | "medium" | "high" | undefined {
  return openAIModelCapabilityOverride(model)?.defaultVerbosity;
}
