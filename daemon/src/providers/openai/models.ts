import { EFFORT_LEVELS, type EffortLevel, type ModelInfo, type ReasoningEffortInfo } from "@exocortex/shared/messages";
import { formatModelDisplayName } from "@exocortex/shared/model-display";
import { DAYBREAK_BASE_MODEL_ID, DAYBREAK_MODEL_ID, isDaybreakModelId } from "@exocortex/shared/daybreak";
import { usesCodexHarness } from "./codex/binary";
import { log } from "../../log";
import { getVerifiedSession } from "./auth";
import { loadOpenAIApiKey, updateOpenAIApiKeyModels, verifyOpenAIApiKey } from "./api-key";
import { AuthError } from "../errors";
import { supportsOpenAIFastServiceTier, supportsOpenAIImageInputs, supportsOpenAIUltraReasoningEffort } from "./capabilities";
import { CHATGPT_BASE_URL, OPENAI_CODEX_CLIENT_VERSION, OPENAI_MODELS_URL } from "./constants";
import { proxiedProviderUrl } from "../../provider-proxy/route";
import { buildOpenAIJsonHeaders } from "./http";

const DEFAULT_OPENAI_CONTEXT_TOKENS = 272_000;
// Codex advertises a 272K default context window for GPT-6 Astra on the
// ChatGPT backend (and an 872K configurable maximum that Exocortex does not
// currently expose as a per-conversation setting).
const GPT_6_ASTRA_CONTEXT_TOKENS = 272_000;
// Exocortex uses the ChatGPT Codex backend, where GPT-5.6 has a 372K
// context window. The public OpenAI API exposes a separate 1.05M window.
const GPT_5_6_CODEX_CONTEXT_TOKENS = 372_000;
const CODEX_SPARK_CONTEXT_TOKENS = 128_000;
// Codex 0.175.0 catalog: GPT-6.2 Sol and GPT-6.1 Sol/Terra default to 500K
// (GPT-6.2 Astra stays at 272K).
const GPT_6_2_CODEX_CONTEXT_TOKENS = 500_000;

const FALLBACK_OPENAI_EFFORTS: ReasoningEffortInfo[] = [
  { effort: "low", description: "Fast responses with lighter reasoning" },
  { effort: "medium", description: "Balances speed and reasoning depth for everyday tasks" },
  { effort: "high", description: "Greater reasoning depth for complex problems" },
  { effort: "xhigh", description: "Extra high reasoning depth for complex problems" },
];

const GPT_5_6_OPENAI_EFFORTS: ReasoningEffortInfo[] = [
  { effort: "none", description: "Disable reasoning for the fastest responses" },
  ...FALLBACK_OPENAI_EFFORTS,
  { effort: "max", description: "Maximum reasoning for the hardest quality-first workloads" },
];

const GPT_5_6_ULTRA_OPENAI_EFFORTS: ReasoningEffortInfo[] = [
  ...GPT_5_6_OPENAI_EFFORTS,
  { effort: "ultra", description: "Maximum reasoning with automatic task delegation" },
];

const GPT_6_ASTRA_OPENAI_EFFORTS: ReasoningEffortInfo[] = [
  ...FALLBACK_OPENAI_EFFORTS,
  { effort: "max", description: "Maximum reasoning depth for the hardest problems" },
  { effort: "ultra", description: "Maximum reasoning with automatic task delegation" },
];

function astra63Efforts(): ReasoningEffortInfo[] {
  return usesCodexHarness()
    ? [...GPT_6_ASTRA_OPENAI_EFFORTS, { effort: "persistent", description: "Keep working on long-running tasks" }]
    : GPT_6_ASTRA_OPENAI_EFFORTS;
}

function fallbackOpenAIModel(
  id: string,
  maxContext = DEFAULT_OPENAI_CONTEXT_TOKENS,
  supportedEfforts: ReasoningEffortInfo[] = FALLBACK_OPENAI_EFFORTS,
  defaultEffort: EffortLevel = "medium",
): ModelInfo {
  return {
    id,
    label: formatModelDisplayName(id),
    maxContext,
    supportedEfforts,
    defaultEffort,
    supportsImages: supportsOpenAIImageInputs(id),
    supportsFastMode: supportsOpenAIFastServiceTier(id),
  };
}

export const FALLBACK_OPENAI_MODELS: ModelInfo[] = [
  // Codex catalog 0.177.3 (2026-12-12): GPT-6.3 Astra defaults to medium effort.
  fallbackOpenAIModel("gpt-6.3-astra", GPT_6_ASTRA_CONTEXT_TOKENS, astra63Efforts(), "medium"),
  // Codex catalog 0.175.0 (2026-12-09): GPT-6.2 (Nov 17) and GPT-6.1 Terra.
  fallbackOpenAIModel("gpt-6.2-astra", GPT_6_ASTRA_CONTEXT_TOKENS, GPT_6_ASTRA_OPENAI_EFFORTS, "low"),
  fallbackOpenAIModel("gpt-6.2-sol", GPT_6_2_CODEX_CONTEXT_TOKENS, GPT_6_ASTRA_OPENAI_EFFORTS, "low"),
  fallbackOpenAIModel("gpt-6.1-terra", GPT_6_2_CODEX_CONTEXT_TOKENS, GPT_6_ASTRA_OPENAI_EFFORTS, "low"),
  fallbackOpenAIModel("gpt-6-astra", GPT_6_ASTRA_CONTEXT_TOKENS, GPT_6_ASTRA_OPENAI_EFFORTS, "low"),
  // Codex 2026-09-29: Sol 6.1 shares Astra's effort menu, not Sol 6's "none" fallback.
  fallbackOpenAIModel("gpt-6.1-sol", DEFAULT_OPENAI_CONTEXT_TOKENS, GPT_6_ASTRA_OPENAI_EFFORTS, "low"),
  // Conservative Codex context fallback until the endpoint advertises these
  // tiers; do not substitute their public API's 1.05M context window.
  fallbackOpenAIModel("gpt-6-sol", DEFAULT_OPENAI_CONTEXT_TOKENS, GPT_5_6_ULTRA_OPENAI_EFFORTS),
  fallbackOpenAIModel("gpt-6-luna", DEFAULT_OPENAI_CONTEXT_TOKENS, GPT_5_6_OPENAI_EFFORTS),
  fallbackOpenAIModel("gpt-5.6-sol", GPT_5_6_CODEX_CONTEXT_TOKENS, GPT_5_6_ULTRA_OPENAI_EFFORTS),
  fallbackOpenAIModel("gpt-5.6-terra", GPT_5_6_CODEX_CONTEXT_TOKENS, GPT_5_6_ULTRA_OPENAI_EFFORTS),
  fallbackOpenAIModel("gpt-5.6-luna", GPT_5_6_CODEX_CONTEXT_TOKENS, GPT_5_6_OPENAI_EFFORTS),
  fallbackOpenAIModel("gpt-5.5"),
  fallbackOpenAIModel("gpt-5.4", DEFAULT_OPENAI_CONTEXT_TOKENS, FALLBACK_OPENAI_EFFORTS, "high"),
  fallbackOpenAIModel("gpt-5.4-mini"),
  fallbackOpenAIModel("gpt-5.3-codex-spark", CODEX_SPARK_CONTEXT_TOKENS),
];

const PRIMARY_OPENAI_MODEL_FAMILIES = ["gpt-6.3", "gpt-6.2", "gpt-6.1", "gpt-6", "gpt-5.6", "gpt-5.5", "gpt-5.4"] as const;
const PREFERRED_OPENAI_MODEL_ORDER = [
  "gpt-6.3-astra",
  "gpt-6.2-astra",
  "gpt-6.2-sol",
  "gpt-6.1-terra",
  "gpt-6-astra",
  "gpt-6.1-sol",
  "gpt-6-sol",
  DAYBREAK_MODEL_ID,
  "gpt-6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "gpt-5.5",
  "gpt-5.5-pro",
  "gpt-5.5-mini",
  "gpt-5.5-nano",
  "gpt-5.4",
  "gpt-5.4-pro",
  "gpt-5.4-mini",
  "gpt-5.4-nano",
  "gpt-5.3-codex-spark",
] as const;
const MANUAL_OPENAI_MODEL_IDS = new Set(["gpt-5.3-codex-spark"]);

type PrimaryOpenAIModelFamily = typeof PRIMARY_OPENAI_MODEL_FAMILIES[number];

interface OpenAICodexModel {
  slug?: string;
  display_name?: string;
  context_window?: number;
  visibility?: string;
  supported_in_api?: boolean;
  priority?: number;
  default_reasoning_level?: EffortLevel;
  supported_reasoning_levels?: Array<{
    effort?: EffortLevel;
    description?: string;
  }>;
  service_tiers?: Array<{ id?: string; name?: string; description?: string }>;
  available_access_programs?: { cyber?: string[] };
}

interface OpenAIModelsResponse {
  models?: OpenAICodexModel[];
}

function isOpenAIModelInFamily(modelSlug: string, family: PrimaryOpenAIModelFamily): boolean {
  return new RegExp(`^${family.replace(".", "\\.")}(?:-|$)`).test(modelSlug);
}

function isUnsupportedOpenAIModel(modelSlug: string): boolean {
  // Codex advertises explicit tier slugs. Do not surface broad family aliases
  // alongside those concrete choices.
  return isDaybreakModelId(modelSlug) || modelSlug === "gpt-6.1" || modelSlug === "gpt-6" || modelSlug === "gpt-5.6";
}

function preferredOpenAIPrimaryFamily(models: OpenAICodexModel[]): PrimaryOpenAIModelFamily {
  for (const family of PRIMARY_OPENAI_MODEL_FAMILIES) {
    if (models.some((model) => typeof model.slug === "string" && isOpenAIModelInFamily(model.slug, family))) {
      return family;
    }
  }
  return PRIMARY_OPENAI_MODEL_FAMILIES[PRIMARY_OPENAI_MODEL_FAMILIES.length - 1];
}

function isPreferredOpenAIModel(model: OpenAICodexModel, preferredFamily: PrimaryOpenAIModelFamily): boolean {
  return typeof model.slug === "string" && (
    isOpenAIModelInFamily(model.slug, preferredFamily)
    // Keep discovered size generations even when the static preferred-family
    // list has not been updated yet. Delegation aliases resolve from this list.
    || /^gpt-\d+(?:\.\d+)*-(astra|sol|terra|luna)$/.test(model.slug)
    || MANUAL_OPENAI_MODEL_IDS.has(model.slug)
  );
}

/** GPT-6.2/6.3 and GPT-6.1 Terra share GPT-6 Astra's effort menu and low default (6.3 Astra: medium). */
function isAstraLikeOpenAIModel(modelSlug: string): boolean {
  return modelSlug === "gpt-6-astra" || modelSlug === "gpt-6.1-sol" || modelSlug === "gpt-6.1-terra" || /^gpt-6\.[23]-/.test(modelSlug);
}

function preferredDefaultEffort(modelSlug: string, apiDefaultEffort: EffortLevel | undefined): EffortLevel {
  if (modelSlug === "gpt-6.3-astra") return apiDefaultEffort ?? "medium";
  if (isAstraLikeOpenAIModel(modelSlug)) return apiDefaultEffort ?? "low";
  if (modelSlug === "gpt-6.1-sol") return apiDefaultEffort ?? "low";
  if (modelSlug === "gpt-6-astra") return apiDefaultEffort ?? "low";
  if (modelSlug === "gpt-6-sol" || modelSlug === "gpt-6-luna") return "medium";
  // Product preference: use medium effort for GPT-5.6/5.5-family models, even if
  // upstream model metadata reports a higher default.
  if (isOpenAIModelInFamily(modelSlug, "gpt-5.6")) return "medium";
  if (isOpenAIModelInFamily(modelSlug, "gpt-5.5")) return "medium";
  // Keep the older primary OpenAI default on high effort.
  if (modelSlug === "gpt-5.4") return "high";
  return apiDefaultEffort ?? "medium";
}

function fallbackEffortsForModel(modelSlug: string): ReasoningEffortInfo[] {
  if (modelSlug === "gpt-6.3-astra") return astra63Efforts();
  if (isAstraLikeOpenAIModel(modelSlug)) return GPT_6_ASTRA_OPENAI_EFFORTS;
  if (modelSlug === "gpt-6.1-sol") return GPT_6_ASTRA_OPENAI_EFFORTS;
  if (modelSlug === "gpt-6-astra") return GPT_6_ASTRA_OPENAI_EFFORTS;
  if (modelSlug === "gpt-6-sol") return GPT_5_6_ULTRA_OPENAI_EFFORTS;
  if (modelSlug === "gpt-6-luna") return GPT_5_6_OPENAI_EFFORTS;
  if (isOpenAIModelInFamily(modelSlug, "gpt-5.6")) {
    return supportsOpenAIUltraReasoningEffort(modelSlug)
      ? GPT_5_6_ULTRA_OPENAI_EFFORTS
      : GPT_5_6_OPENAI_EFFORTS;
  }
  return FALLBACK_OPENAI_EFFORTS;
}

function supportedEffortsForModel(modelSlug: string, apiEfforts: ReasoningEffortInfo[]): ReasoningEffortInfo[] {
  const fallbackEfforts = fallbackEffortsForModel(modelSlug);
  if (apiEfforts.length === 0) return fallbackEfforts;
  if (!isOpenAIModelInFamily(modelSlug, "gpt-5.6")) return apiEfforts;

  const apiEffortByLevel = new Map(apiEfforts.map((item) => [item.effort, item]));
  const fallbackLevels = new Set(fallbackEfforts.map((item) => item.effort));
  return [
    ...fallbackEfforts.map((fallback) => apiEffortByLevel.get(fallback.effort) ?? fallback),
    ...apiEfforts.filter((item) => !fallbackLevels.has(item.effort)),
  ];
}

function fallbackContextWindow(modelSlug: string): number {
  if (modelSlug === "gpt-6-astra" || modelSlug === "gpt-6.2-astra" || modelSlug === "gpt-6.3-astra") return GPT_6_ASTRA_CONTEXT_TOKENS;
  if (modelSlug === "gpt-6.2-sol" || modelSlug === "gpt-6.1-terra") return GPT_6_2_CODEX_CONTEXT_TOKENS;
  if (isOpenAIModelInFamily(modelSlug, "gpt-5.6")) return GPT_5_6_CODEX_CONTEXT_TOKENS;
  if (modelSlug === "gpt-5.3-codex-spark") return CODEX_SPARK_CONTEXT_TOKENS;
  return DEFAULT_OPENAI_CONTEXT_TOKENS;
}

function toModelInfo(model: OpenAICodexModel): ModelInfo | null {
  if (!model.slug) return null;
  const cyberPrograms = Array.isArray(model.available_access_programs?.cyber)
    ? model.available_access_programs.cyber : [];
  const supportedEfforts = (model.supported_reasoning_levels ?? [])
    .filter((candidate): candidate is { effort: EffortLevel; description?: string } => (
      typeof candidate.effort === "string" && (candidate.effort !== "persistent" || usesCodexHarness())
      && (EFFORT_LEVELS as readonly string[]).includes(candidate.effort)
    ))
    .map((candidate) => ({
      effort: candidate.effort,
      description: candidate.description?.trim() || candidate.effort,
    }));
  return {
    id: model.slug,
    label: formatModelDisplayName(model.slug),
    maxContext: model.context_window ?? fallbackContextWindow(model.slug),
    supportedEfforts: supportedEffortsForModel(model.slug, supportedEfforts),
    defaultEffort: preferredDefaultEffort(model.slug, model.default_reasoning_level),
    supportsImages: supportsOpenAIImageInputs(model.slug),
    supportsFastMode: supportsOpenAIFastServiceTier(model.slug)
      && (model.service_tiers?.some(tier => tier.id === "priority") ?? true),
    supportsUltrafastMode: supportsOpenAIFastServiceTier(model.slug)
      && (model.service_tiers?.some(tier => tier.id === "ultrafast") ?? false),
    supportsDaybreak: model.slug === DAYBREAK_BASE_MODEL_ID
      && cyberPrograms.includes("daybreak_blue"),
    supportsStandardCyber: cyberPrograms.includes("standard"),
  };
}

function selectPreferredOpenAIModels(models: OpenAICodexModel[]): ModelInfo[] {
  const visibleModels = models
    .filter((model) => model.supported_in_api !== false)
    .filter((model) => model.visibility !== "hide")
    .filter((model) => typeof model.slug !== "string" || !isUnsupportedOpenAIModel(model.slug));
  const preferredFamily = preferredOpenAIPrimaryFamily(visibleModels);

  return visibleModels
    .filter((model) => isPreferredOpenAIModel(model, preferredFamily))
    .sort((a, b) => (a.priority ?? Number.MAX_SAFE_INTEGER) - (b.priority ?? Number.MAX_SAFE_INTEGER))
    .map(toModelInfo)
    .filter((model): model is ModelInfo => model !== null);
}

function sortOpenAIModels(models: ModelInfo[]): ModelInfo[] {
  const order = new Map<string, number>(PREFERRED_OPENAI_MODEL_ORDER.map((id, index) => [id, index]));
  return models
    .map((model, index) => ({ model, index, rank: order.get(model.id) ?? Number.MAX_SAFE_INTEGER }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ model }) => model);
}

function mergeMissingFallbackModels(models: ModelInfo[], remoteModels: OpenAICodexModel[]): ModelInfo[] {
  const merged = [...models];
  const selectedModelIds = new Set(models.map((model) => model.id));
  const remoteModelById = new Map(
    remoteModels
      .filter((model): model is OpenAICodexModel & { slug: string } => typeof model.slug === "string")
      .map((model) => [model.slug, model]),
  );

  for (const fallbackModel of FALLBACK_OPENAI_MODELS) {
    if (selectedModelIds.has(fallbackModel.id)) continue;

    const remoteModel = remoteModelById.get(fallbackModel.id);
    if (remoteModel && (remoteModel.supported_in_api === false
      || remoteModel.visibility === "hide")) {
      continue;
    }

    merged.push(fallbackModel);
  }

  // A selectable alias of the account-advertised base model, not a fallback
  // model or the old hidden upstream slug. All other capabilities are copied.
  const sol = models.find(model => model.id === DAYBREAK_BASE_MODEL_ID);
  if (sol?.supportsDaybreak) {
    merged.push({ ...sol, id: DAYBREAK_MODEL_ID, label: formatModelDisplayName(DAYBREAK_MODEL_ID) });
  }
  return sortOpenAIModels(merged);
}

export function selectOpenAIModelsForTest(models: OpenAICodexModel[]): ModelInfo[] {
  return mergeMissingFallbackModels(selectPreferredOpenAIModels(models), models);
}

/**
 * Models for an API-key login: the ones Exocortex knows how to drive that the
 * key's `/v1/models` lists. The public API reports no context windows or
 * effort menus, so those come from the Codex metadata; Codex-only features
 * (ultrafast, Daybreak, cyber programs, Spark) are never advertised.
 */
export function selectOpenAIApiKeyModels(availableIds: Iterable<string>): ModelInfo[] {
  const available = new Set(availableIds);
  const fallbackById = new Map(FALLBACK_OPENAI_MODELS.map((model) => [model.id, model]));
  const candidates = new Set<string>([
    ...PREFERRED_OPENAI_MODEL_ORDER,
    ...FALLBACK_OPENAI_MODELS.map((model) => model.id),
    ...[...available].filter((id) => /^gpt-\d+(?:\.\d+)*-(astra|sol|terra|luna)$/.test(id)),
  ]);
  const models: ModelInfo[] = [];
  for (const id of candidates) {
    if (!available.has(id) || isDaybreakModelId(id) || MANUAL_OPENAI_MODEL_IDS.has(id)) continue;
    const known = fallbackById.get(id);
    const model = known ?? {
      id,
      label: formatModelDisplayName(id),
      maxContext: fallbackContextWindow(id),
      supportedEfforts: fallbackEffortsForModel(id),
      defaultEffort: preferredDefaultEffort(id, undefined),
      supportsImages: supportsOpenAIImageInputs(id),
      supportsFastMode: supportsOpenAIFastServiceTier(id),
    };
    models.push({ ...model, supportsUltrafastMode: false, supportsDaybreak: false, supportsStandardCyber: false });
  }
  return sortOpenAIModels(models);
}

async function fetchOpenAIApiKeyModels(apiKey: string): Promise<ModelInfo[]> {
  let modelIds: string[];
  try {
    modelIds = (await verifyOpenAIApiKey(apiKey, { signal: AbortSignal.timeout(8000) })).modelIds;
    updateOpenAIApiKeyModels(apiKey, modelIds);
  } catch (err) {
    // Offline or a blip: the list from the last verification beats the
    // ChatGPT fallback list, which names models a key may not have.
    const stored = loadOpenAIApiKey();
    if (err instanceof AuthError || stored?.apiKey !== apiKey || stored.models.length === 0) throw err;
    log("warn", `openai models: API key model list unavailable (${err instanceof Error ? err.message : err}); using the stored list`);
    modelIds = stored.models;
  }
  const models = selectOpenAIApiKeyModels(modelIds);
  if (models.length === 0) {
    throw new Error("the OpenAI API key cannot use any GPT model Exocortex supports");
  }
  return models;
}

export async function fetchOpenAIModels(): Promise<ModelInfo[]> {
  const session = await getVerifiedSession();
  if (session.kind === "api_key") return fetchOpenAIApiKeyModels(session.accessToken);
  const url = `${proxiedProviderUrl("openai", OPENAI_MODELS_URL, CHATGPT_BASE_URL)}?client_version=${encodeURIComponent(OPENAI_CODEX_CLIENT_VERSION)}`;
  const res = await fetch(url, {
    headers: {
      ...buildOpenAIJsonHeaders({
        Authorization: `Bearer ${session.accessToken}`,
      }),
      ...(session.accountId ? { "ChatGPT-Account-ID": session.accountId } : {}),
    },
    signal: AbortSignal.timeout(8000),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`OpenAI Codex model fetch failed (${res.status}): ${text.slice(0, 200)}`);
  }

  const data = await res.json() as OpenAIModelsResponse;
  const preferredModels = selectPreferredOpenAIModels(data.models ?? []);

  if (preferredModels.length === 0) {
    log("warn", "openai models: Codex endpoint returned no preferred GPT family models, keeping fallback list");
    return FALLBACK_OPENAI_MODELS;
  }

  return mergeMissingFallbackModels(preferredModels, data.models ?? []);
}
