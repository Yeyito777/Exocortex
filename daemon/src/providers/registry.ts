import type { FastMode } from "@exocortex/shared/messages";
import { DAYBREAK_BASE_MODEL_ID, DAYBREAK_MODEL_ID, DAYBREAK_RETIRED_MODEL, DAYBREAK_UNAVAILABLE, isDaybreakModelId, openAIWireModel, supportsDaybreak as modelSupportsDaybreak } from "@exocortex/shared/daybreak";
import {
  DEFAULT_MODEL_BY_PROVIDER,
  DEFAULT_PROVIDER_ORDER,
  MAX_CONTEXT,
  defaultEffortForModelId,
  normalizeEffortForModel,
  supportsImageInputsForModel,
  type ProviderId,
  type ProviderInfo,
  type ModelId,
  type ModelInfo,
  type EffortLevel,
  type ReasoningEffortInfo,
} from "@exocortex/shared/messages";
import type { ConnectivityMonitor } from "../connectivity";
import { log } from "../log";
import { classifyNetworkFailure } from "./errors";
import { isolatedRoute } from "../provider-proxy/route";
import { getProviderAdapter, getProviderAdapters } from "./catalog";

/** Keep the menu consistent across catalog refreshes and clients, without adding levels. */
export function effortMenuModels(provider: ProviderId, models: readonly ModelInfo[]): ModelInfo[] {
  if (provider !== "openai" && provider !== "anthropic") return [...models];
  return models.map(model => {
    const max = model.supportedEfforts.find(item => item.effort === "max");
    if (!max) return model;
    const persistent = model.supportedEfforts.find(item => item.effort === "persistent");
    const supportedEfforts = model.supportedEfforts.filter(item => item !== persistent);
    supportedEfforts.splice(supportedEfforts.indexOf(max), 1,
      ...(persistent ? [persistent] : []), { effort: "max", description: "not recommended" });
    return { ...model, supportedEfforts };
  });
}

function buildFallbackProviderInfo(providerId: ProviderId): ProviderInfo {
  const adapter = getProviderAdapter(providerId);
  return {
    id: adapter.id,
    label: adapter.label,
    defaultModel: DEFAULT_MODEL_BY_PROVIDER[providerId],
    allowsCustomModels: adapter.allowsCustomModels,
    supportsFastMode: adapter.supportsFastMode,
    models: effortMenuModels(providerId, adapter.models.fallbackModels),
  };
}

let fallbackProvidersByIdCache: Record<ProviderId, ProviderInfo> | null = null;

function getFallbackProvidersById(): Record<ProviderId, ProviderInfo> {
  if (fallbackProvidersByIdCache) return fallbackProvidersByIdCache;
  fallbackProvidersByIdCache = {
    openai: buildFallbackProviderInfo("openai"),
    deepseek: buildFallbackProviderInfo("deepseek"),
    opencode: buildFallbackProviderInfo("opencode"),
    openrouter: buildFallbackProviderInfo("openrouter"),
    anthropic: buildFallbackProviderInfo("anthropic"),
    gemini: buildFallbackProviderInfo("gemini"),
  };
  return fallbackProvidersByIdCache;
}

function getFallbackProviders(): ProviderInfo[] {
  const byId = getFallbackProvidersById();
  return DEFAULT_PROVIDER_ORDER.map((providerId) => byId[providerId]);
}

const MODEL_ID_ALIASES: Record<ProviderId, Record<string, ModelId>> = {
  openrouter: {},
  anthropic: {
    fable: "claude-fable-5-2",
    opus: "claude-opus-5-6",
    sonnet: "claude-sonnet-5-6",
    haiku: "claude-haiku-5-5",
  },
  openai: {},
  deepseek: {
    pro: "deepseek-v4-pro",
    "v4-pro": "deepseek-v4-pro",
    flash: "deepseek-v4-flash",
    "v4-flash": "deepseek-v4-flash",
  },
  gemini: {
    neon: "gemini-4-neon",
    carbon: "gemini-4-carbon",
    hydrogen: "gemini-4-hydrogen",
    argon: "gemini-4-argon",
    flash: "gemini-3.8-flash",
  },
  opencode: {
    ox: "ox-alpha",
    "ox-alpha-free": "ox-alpha",
  },
};

let providerCache: ProviderInfo[] | null = null;
let lastRefreshAt = 0;
let inflightRefresh: Promise<boolean> | null = null;
const REFRESH_TTL_MS = 5 * 60 * 1000;
let reportCatalogOutage: (() => void) | null = null;

/** Boot may discover only fallback models before DNS works. Refresh on
 * recovery even if no turn is running and no new client asks for the list. */
export function watchProviderConnectivity(monitor: ConnectivityMonitor, changed: () => void): () => void {
  let retry = false;
  let retrying = false;
  const failed = (err: unknown) => log("warn", `provider registry: refresh after reconnect failed: ${String(err)}`);
  const onFailure = () => {
    if (retry) return;
    retry = true;
    if (!monitor.isOnline()) return;
    // DNS can recover before the probe, with no offline/online transition.
    // In that case give the failed batch one retry, even if just one host
    // was unreachable. A persistently failing host must not spin.
    const immediate = !retrying;
    void monitor.check().then(online => {
      if (!online) return;
      if (immediate) return recover();
      retry = false;
    }).catch(failed);
  };
  reportCatalogOutage = onFailure;
  const recover = async () => {
    // A slower adapter can still be finishing the failed batch. Joining it
    // would put its fallback back in the five-minute cache.
    if (inflightRefresh) await inflightRefresh;
    if (!retry || !monitor.isOnline() || reportCatalogOutage !== onFailure) return;
    retry = false;
    retrying = true;
    try {
      if (await refreshProviders(true) && reportCatalogOutage === onFailure) changed();
    } finally {
      retrying = false;
    }
  };
  const unsubscribe = monitor.subscribe(({ online }) => {
    if (online && retry) void recover().catch(failed);
  });
  return () => {
    if (reportCatalogOutage === onFailure) reportCatalogOutage = null;
    unsubscribe();
  };
}

function cloneProviders(providers: ProviderInfo[]): ProviderInfo[] {
  return structuredClone(providers);
}

function getProviderCache(): ProviderInfo[] {
  if (!providerCache) {
    providerCache = structuredClone(getFallbackProviders());
  }
  return providerCache;
}

function chooseDefaultModel(providerId: ProviderId, models: ModelInfo[]): ModelId {
  const fallback = getFallbackProviders().find((provider) => provider.id === providerId)?.defaultModel;
  if (fallback && models.some((model) => model.id === fallback)) {
    return fallback;
  }
  return models[0]?.id ?? fallback ?? "";
}

async function refreshProviderInfo(fallback: ProviderInfo): Promise<ProviderInfo> {
  // No local login and no remote-controlled model metadata on isolated routes.
  // The remote daemon validates the selected model again on each turn.
  if (isolatedRoute(fallback.id)) return fallback;
  try {
    const adapter = getProviderAdapter(fallback.id);
    const models = effortMenuModels(fallback.id, await adapter.models.fetch());
    return {
      id: fallback.id,
      label: adapter.label,
      defaultModel: chooseDefaultModel(fallback.id, models),
      allowsCustomModels: adapter.allowsCustomModels,
      supportsFastMode: adapter.supportsFastMode,
      models,
    };
  } catch (err) {
    if (classifyNetworkFailure(err)) reportCatalogOutage?.();
    log("warn", `provider registry: using fallback ${fallback.id} models (${err instanceof Error ? err.message : err})`);
    return fallback;
  }
}

export function getProviders(): ProviderInfo[] {
  return cloneProviders(getProviderCache());
}

// Read-only views of the cache for internal lookups. Public getters hand out
// clones because callers may mutate them; cloning the whole catalog for every
// lookup made per-conversation normalization dominate daemon boot.
function cachedProvider(providerId: ProviderId): ProviderInfo | null {
  return getProviderCache().find((provider) => provider.id === providerId) ?? null;
}

function cachedModel(providerId: ProviderId, model: ModelId): ModelInfo | null {
  return cachedProvider(providerId)?.models.find((candidate) => candidate.id === model) ?? null;
}

export function hasProvider(providerId: ProviderId): boolean {
  return cachedProvider(providerId) !== null;
}

export function getProvider(providerId: ProviderId): ProviderInfo | null {
  const provider = cachedProvider(providerId);
  return provider ? structuredClone(provider) : null;
}

export function getDefaultProvider(): ProviderInfo {
  return structuredClone(getProviderCache()[0]);
}

export function getDefaultModel(providerId: ProviderId): ModelId {
  return cachedProvider(providerId)?.defaultModel ?? getProviderCache()[0].defaultModel;
}

export function getModelInfo(providerId: ProviderId, model: ModelId): ModelInfo | null {
  const info = cachedModel(providerId, model);
  return info ? structuredClone(info) : null;
}

export function canonicalizeModel(providerId: ProviderId, model: ModelId): ModelId {
  return cachedModel(providerId, model)?.id ?? MODEL_ID_ALIASES[providerId][model] ?? model;
}

export function getMaxContext(providerId: ProviderId, model: ModelId): number | null {
  return cachedModel(providerId, model)?.maxContext ?? MAX_CONTEXT[providerId === "openai" ? openAIWireModel(model) : model] ?? null;
}

export function getSupportedEfforts(providerId: ProviderId, model: ModelId): ReasoningEffortInfo[] {
  return getModelInfo(providerId, model)?.supportedEfforts ?? [];
}

export function getDefaultEffort(providerId: ProviderId, model: ModelId): EffortLevel {
  return cachedModel(providerId, model)?.defaultEffort ?? defaultEffortForModelId(providerId, model);
}

export function normalizeEffort(providerId: ProviderId, model: ModelId, effort: EffortLevel | null | undefined): EffortLevel {
  const modelInfo = cachedModel(providerId, model);
  if (modelInfo) return normalizeEffortForModel(modelInfo, effort);
  if (effort === "persistent") return defaultEffortForModelId(providerId, model);
  return effort ?? defaultEffortForModelId(providerId, model);
}

export function supportsEffort(providerId: ProviderId, model: ModelId, effort: EffortLevel): boolean {
  return (cachedModel(providerId, model)?.supportedEfforts ?? []).some((candidate) => candidate.effort === effort);
}

export function isKnownModel(providerId: ProviderId, model: ModelId): boolean {
  return cachedModel(providerId, model) !== null;
}

export function allowsCustomModels(providerId: ProviderId): boolean {
  return cachedProvider(providerId)?.allowsCustomModels ?? false;
}

export function supportsFastMode(providerId: ProviderId, model?: ModelId, mode: FastMode = true): boolean {
  const provider = cachedProvider(providerId);
  if (!provider?.supportsFastMode) return false;
  if (mode === "ultrafast") return !!model && cachedModel(providerId, model)?.supportsUltrafastMode === true;
  return !model || cachedModel(providerId, model)?.supportsFastMode !== false;
}

export function supportsImageInputs(providerId: ProviderId, model: ModelId): boolean {
  return supportsImageInputsForModel(cachedModel(providerId, model));
}

/** Fail closed for our reserved product aliases, even on custom-model providers. */
export function daybreakSelectionError(providerId: ProviderId, model: ModelId): string | null {
  if (!isDaybreakModelId(model)) return null;
  if (providerId !== "openai" || model !== DAYBREAK_MODEL_ID) return DAYBREAK_RETIRED_MODEL;
  return modelSupportsDaybreak(providerId, cachedModel(providerId, DAYBREAK_BASE_MODEL_ID))
    ? null : DAYBREAK_UNAVAILABLE;
}

/** Resolve once at turn admission; all tool rounds and compactions reuse it. */
export function cyberAccessProgramForSelection(providerId: ProviderId, model: ModelId): "standard" | "daybreak_blue" | undefined {
  const error = daybreakSelectionError(providerId, model);
  if (error) throw new Error(error);
  if (model === DAYBREAK_MODEL_ID) {
    return "daybreak_blue";
  }
  return providerId === "openai" && cachedModel(providerId, model)?.supportsStandardCyber
    ? "standard" : undefined;
}

/** A refresh already in flight may still be fetching the previous host's models. */
export async function refreshProvidersAfterRouteChange(): Promise<boolean> {
  if (inflightRefresh) await inflightRefresh;
  return refreshProviders(true);
}

export async function refreshProviders(force = false): Promise<boolean> {
  if (!force && Date.now() - lastRefreshAt < REFRESH_TTL_MS) {
    return false;
  }
  if (inflightRefresh) return inflightRefresh;

  inflightRefresh = (async () => {
    const fallbackProvidersById = getFallbackProvidersById();
    const currentProviders = getProviderCache();
    const next = await Promise.all(getProviderAdapters().map(({ id }) => {
      // OpenCode's public preview can disappear. Keep a confirmed empty
      // catalog through outages, without carrying account-specific models
      // across a login or route change on other providers.
      const fallback = id === "opencode" ? cachedProvider(id) : null;
      return refreshProviderInfo(fallback ?? fallbackProvidersById[id]);
    }));
    const changed = JSON.stringify(currentProviders) !== JSON.stringify(next);
    providerCache = next;
    lastRefreshAt = Date.now();
    return changed;
  })().finally(() => {
    inflightRefresh = null;
  });

  return inflightRefresh;
}
