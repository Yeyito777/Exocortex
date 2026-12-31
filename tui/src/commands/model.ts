import { clearPrompt } from "../promptstate";
import { DAYBREAK_MODEL_ID, DAYBREAK_RETIRED_MODEL, DAYBREAK_UNAVAILABLE, isDaybreakModelId } from "@exocortex/shared/daybreak";
import { getModelInfo, getProviderInfo, isStreaming, pushSystemMessage } from "../state";
import { wordFrom } from "../commandwords";
import { EFFORT_LEVELS, fastModeServiceTier, type EffortLevel, type FastMode, type ModelId, type ProviderId } from "../messages";
import {
  applyProviderModelSelection,
  availableProviders,
  defaultModelForProvider,
  effortItems,
  formatProviderModels,
  providerAllowsCustomModels,
  providerModelItems,
  providerModels,
  providerSupportsFastMode,
  supportedEfforts,
} from "./shared";
import type { CompletionItem, SlashCommand } from "./types";
import type { RenderState } from "../state";

export function modelCommandArgs(state: RenderState): Record<string, CompletionItem[]> {
  const registry: Record<string, CompletionItem[]> = {
    "/model": availableProviders(state).map((provider) => ({
      name: provider,
      desc: `${getProviderInfo(state, provider)?.label ?? provider} models`,
    })),
  };
  for (const provider of availableProviders(state)) {
    registry[`/model ${provider}`] = providerModelItems(state, provider);
  }
  return registry;
}

/**
 * The provider and model a bare `/model <name>` means: an exact model id, or
 * a name that is one part of model ids (`neon`, `opus`, `sol`), first listed
 * wins. Null when no provider has it; a list when several do.
 */
export function findModelAcrossProviders(state: RenderState, name: string): { provider: ProviderId; model: ModelId } | null | ProviderId[] {
  const wanted = name.toLowerCase();
  const providers = availableProviders(state);
  for (const provider of providers) {
    const exact = providerModels(state, provider).find(model => model.toLowerCase() === wanted);
    if (exact) return { provider, model: exact };
  }
  const matches = providers.flatMap(provider => {
    const model = providerModels(state, provider).find(id => id.toLowerCase().split(/[-/]/).includes(wanted));
    return model ? [{ provider, model }] : [];
  });
  if (matches.length === 1) return matches[0];
  return matches.length > 1 ? matches.map(match => match.provider) : null;
}

export const MODEL_USAGE = "Usage: /model [<provider>] <model> [<effort>] [fast|ultrafast|off]";

export interface ModelSelection {
  provider: ProviderId;
  model: ModelId;
  effort?: EffortLevel;
  fastMode?: FastMode;
}

type ParsedModelCommand = { end: number } & (
  | { selection: ModelSelection }
  | { error: string }
  | { show: ProviderId | null }
);

/** Parse the same model and exact option words in a command or inside prose.
 * A new line always starts the message, even if its first word is an option. */
export function parseModelCommand(state: RenderState, text: string, from: number): ParsedModelCommand {
  const first = wordFrom(text, from);
  if (!first) return { end: from, show: null };
  const providers = availableProviders(state);
  let end = first.end;
  let provider = first.word as ProviderId;
  let model: ModelId;
  if (providers.includes(provider)) {
    const second = wordFrom(text, end);
    if (!second) return { end, show: provider };
    if (second.word.startsWith("/")) return { end, error: MODEL_USAGE };
    end = second.end;
    model = second.word;
  } else {
    const slash = first.word.indexOf("/");
    const prefix = first.word.slice(0, slash) as ProviderId;
    if (slash > 0 && providers.includes(prefix)) {
      provider = prefix;
      model = first.word.slice(slash + 1);
      if (!model) return { end, error: MODEL_USAGE };
    } else {
      const found = findModelAcrossProviders(state, first.word);
      if (Array.isArray(found)) {
        return { end, error: `${first.word} is a model of ${found.join(", ")}: use /model <provider> ${first.word}` };
      }
      if (!found) return { end, error: `Unknown provider or model: ${first.word}. Providers: ${providers.join(", ")}` };
      ({ provider, model } = found);
    }
  }

  const models = providerModels(state, provider);
  const wanted = model.toLowerCase();
  model = models.find(id => id.toLowerCase() === wanted)
    ?? models.find(id => id.toLowerCase().split(/[-/]/).includes(wanted)) ?? model;
  if (isDaybreakModelId(model) && (provider !== "openai" || model !== DAYBREAK_MODEL_ID || !getModelInfo(state, provider, model))) {
    return { end, error: provider === "openai" && model === DAYBREAK_MODEL_ID ? DAYBREAK_UNAVAILABLE : DAYBREAK_RETIRED_MODEL };
  }
  if (!providerAllowsCustomModels(state, provider) && !models.includes(model)) {
    return { end, error: `Unknown model for provider ${provider}: ${model}. Available: ${models.join(", ")}` };
  }

  const selection: ModelSelection = { provider, model };
  while (true) {
    const arg = wordFrom(text, end);
    if (!arg || text.slice(end, arg.start).includes("\n")) break;
    const option = arg.word.toLowerCase();
    const effort = EFFORT_LEVELS.find(level => level === option);
    if (effort) {
      if (selection.effort) return { end: arg.end, error: "Effort specified twice." };
      const levels = supportedEfforts(state, provider, model).map(item => item.effort);
      if (!levels.includes(effort)) {
        return { end: arg.end, error: `Invalid effort for ${provider}/${model}: ${option}. Valid: ${levels.join(", ") || "none supported"}` };
      }
      selection.effort = effort;
    } else if (option === "fast" || option === "ultrafast" || option === "off") {
      if (selection.fastMode !== undefined) return { end: arg.end, error: "Speed specified twice." };
      const mode = option === "ultrafast" ? option : option === "fast";
      if (mode && !providerSupportsFastMode(state, provider, model, mode)) {
        return { end: arg.end, error: `${option === "fast" ? "Fast" : "Ultrafast"} mode is unavailable for ${provider}/${model} on this account.` };
      }
      selection.fastMode = mode;
    } else break;
    end = arg.end;
  }
  return { end, selection };
}

/** Build options only for the selected model. Fuzzy model search must never
 * switch to another model to satisfy a requested effort or speed. */
export function modelOptionItems(state: RenderState, selection: ModelSelection): CompletionItem[] {
  const { provider, model, effort, fastMode } = selection;
  const items = effort ? [] : effortItems(state, provider, model);
  if (fastMode === undefined) {
    const fast = providerSupportsFastMode(state, provider, model);
    const ultra = providerSupportsFastMode(state, provider, model, "ultrafast");
    if (fast) items.push({ name: "fast", desc: "Enable fast mode" });
    if (ultra) items.push({ name: "ultrafast", desc: "Enable ultrafast mode" });
    if (fast || ultra) items.push({ name: "off", desc: "Return to standard speed" });
  }
  return items;
}

function optionNotice({ effort, fastMode }: Pick<ModelSelection, "effort" | "fastMode">): string {
  return (effort ? ` (effort ${effort})` : "")
    + (fastMode === undefined ? "" : ` (${fastModeServiceTier(fastMode) ?? "fast off"})`);
}

/** Apply a validated selection without clearing the surrounding prompt. */
export function applyModelSelectionWithNotice(state: RenderState, selection: ModelSelection): void {
  const { provider, model, effort, fastMode } = selection;
  const changes = applyProviderModelSelection(state, provider, model);
  if (effort) state.effort = effort;
  if (fastMode !== undefined) state.fastMode = fastMode;
  const suffix = optionNotice({
    effort: effort ?? (changes.effortChanged ? state.effort : undefined),
    fastMode: fastMode ?? (changes.fastDisabled ? false : undefined),
  });
  pushSystemMessage(state, `Model set to ${provider}/${model}${suffix}`);
  if (getModelInfo(state, provider, model)?.supportsTools === false) {
    pushSystemMessage(state, "This endpoint is chat-only: tools and external actions are unavailable.", "warning");
  }
  if (changes.contextWarning) pushSystemMessage(state, changes.contextWarning, "warning");
}

export const MODEL_COMMAND: SlashCommand = {
  name: "/model",
  description: "Show or set model, effort and speed",
  getArgs: modelCommandArgs,
  handler: (text, state) => {
    const parsed = parseModelCommand(state, text, "/model".length);
    clearPrompt(state);
    if ("error" in parsed) {
      pushSystemMessage(state, parsed.error);
      return { type: "handled" };
    }
    if ("show" in parsed) {
      const provider = parsed.show;
      if (!provider) {
        const available = availableProviders(state).map(id => formatProviderModels(state, id)).join("\n");
        pushSystemMessage(state, `Current: ${state.provider}/${state.model}\nAvailable:\n${available}\n${MODEL_USAGE}`);
      } else {
        const currentModel = provider === state.provider ? state.model : defaultModelForProvider(state, provider) ?? "(unknown)";
        const efforts = effortItems(state, provider, currentModel);
        pushSystemMessage(state, `Current: ${currentModel}\nAvailable: ${providerModels(state, provider).join(", ") || "(waiting for daemon)"}\nEffort: ${efforts.map((item) => item.name).join(", ") || "not supported"}${providerAllowsCustomModels(state, provider) ? "\nThis provider also accepts custom model ids." : ""}`);
      }
      return { type: "handled" };
    }

    const { selection } = parsed;
    const { provider, model } = selection;
    if (state.convId && isStreaming(state)) {
      const target = `${provider}/${model}${optionNotice(selection)}`;
      pushSystemMessage(state, provider === state.provider && model === state.model
        ? `Staying on ${target}`
        : `Model set to ${target} from the next turn`);
    } else {
      applyModelSelectionWithNotice(state, selection);
    }
    return state.convId ? { type: "model_changed", ...selection } : { type: "handled" };
  },
};
