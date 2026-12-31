import type { ProviderId, ModelId, EffortLevel, ApiMessage, ApiContentBlock } from "./messages";
import { isProxyableProvider } from "@exocortex/shared/provider-proxy";
import { isolatedRoute } from "./provider-proxy/route";
import { streamIsolated } from "./provider-proxy/isolated";
import { getAppRecord } from "./app-registry";
import { getProviderAdapter } from "./providers/catalog";
import type { ApiToolCall, ContentBlock, ProviderTurnSession, StreamResult, StreamCallbacks, StreamOptions } from "./providers/types";
import { AuthError } from "./providers/errors";
import { recordTokenUsage } from "./token-stats";
import { recordModelRequestDiagnostics } from "./diagnostics";
import { PERFORMANCE_PROFILING_ENABLED } from "@exocortex/shared/performance-profiling";
import { DAYBREAK_MODEL_ID, DAYBREAK_RETIRED_MODEL, isDaybreakModelId } from "@exocortex/shared/daybreak";
import { cyberAccessProgramForSelection, refreshProviders } from "./providers/registry";

export type { ApiMessage, ApiContentBlock };
export type { ApiToolCall, ContentBlock, ProviderTurnSession, StreamResult, StreamCallbacks, StreamOptions };
export { AuthError };

/** Daemon-only metadata stripped before options are passed to a provider. */
export interface StreamMessageOptions extends StreamOptions {
  /** Messages newly introduced since the preceding provider request. */
  diagnosticMessages?: ApiMessage[];
}

export function createProviderTurnSession(provider: ProviderId): ProviderTurnSession | null {
  if (isolatedRoute(provider)) return null;
  return getProviderAdapter(provider).createTurnSession?.() ?? null;
}

export async function streamMessage(
  provider: ProviderId,
  messages: ApiMessage[],
  model: ModelId,
  callbacks: StreamCallbacks,
  options: StreamMessageOptions = {},
): Promise<StreamResult> {
  const { diagnosticMessages = [], ...providerOptions } = options;
  if (isDaybreakModelId(model)) {
    if (provider !== "openai" || model !== DAYBREAK_MODEL_ID) throw new Error(DAYBREAK_RETIRED_MODEL);
    // Conversation turns already freeze the validated program at admission.
    // Utility completions have no admission step: validate their alias here.
    if (providerOptions.cyberAccessProgram === undefined) {
      await refreshProviders();
      providerOptions.cyberAccessProgram = cyberAccessProgramForSelection(provider, model);
    }
  }
  const route = isolatedRoute(provider);
  let result: StreamResult;
  if (route && isProxyableProvider(provider)) {
    const id = options.tracking?.conversationId;
    const app = id ? getAppRecord(id) : null;
    if (app && (app.sandbox || app.builtin === "all" || app.builtin.length || app.appTools.length)) {
      throw new Error("An untrusted proxy cannot run local app tools or a local sandbox.");
    }
    const signal = options.signal ? AbortSignal.any([options.signal, route.controller.signal]) : route.controller.signal;
    try {
      result = await streamIsolated(route.alias, provider, messages, model, callbacks, {
        ...providerOptions, signal, toolExecutor: undefined, tools: undefined, turnSession: undefined,
      });
      route.report(null);
    } catch (error) {
      if (!signal.aborted) route.report(error instanceof Error ? error.message : String(error));
      throw error;
    }
  } else {
    result = await getProviderAdapter(provider).streamMessage(messages, model, callbacks, providerOptions);
  }
  if (options.tracking) {
    recordTokenUsage(provider, model, {
      ...(result.accountedUsage ?? {
        inputTokens: result.inputTokens,
        cachedInputTokens: result.cachedInputTokens,
        cacheMissInputTokens: result.cacheMissInputTokens,
        outputTokens: result.outputTokens,
      }),
      billingServiceTier: result.billingServiceTier,
    }, options.tracking, {
      serviceTier: options.serviceTier ?? "standard",
    });
  }
  if (PERFORMANCE_PROFILING_ENABLED) {
    recordModelRequestDiagnostics(provider, model, messages, result, options.tracking, diagnosticMessages, {
      serviceTier: options.serviceTier ?? "standard",
    });
  }
  return result;
}
