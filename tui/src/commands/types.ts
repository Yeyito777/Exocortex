import type { FastMode } from "@exocortex/shared/messages";
import type { ConversationDefaults } from "@exocortex/shared/config";
import type { ModelSelection } from "./model";
import type { RenderState } from "../state";
import type { GoalAction, OpenAILoginMethod, QueuedCommandInvocation, QueueWaitTarget, TrimMode } from "../protocol";
import type { ProviderId, EffortLevel } from "../messages";
import type { ChronoRequest } from "../chronoschedule";
import type { TokenStatsView } from "./tokens";
import type { InstructionsView } from "./instructions";
import type { MacroDraft } from "./macro";
import type { UserMacro } from "@exocortex/shared/user-macros";

/** `/account claude <action>`: manage accounts, or change how routing picks them. */
export type ClaudeAccountAction = "add" | "remove" | "route" | "ends" | "pause" | "resume";

export interface CompletionItem {
  name: string;
  desc: string;
  /** Optional hex colors rendered as full-block swatches in place of desc text. */
  colorSwatches?: readonly string[];
  /** Optional replacement text. Defaults to name. */
  insertText?: string;
  /** Extra strings that should match this item during prefix filtering. */
  aliases?: string[];
  /**
   * Destructive: submission never expands a shorthand into this item or
   * anything below it. It (and each argument after it) must be typed out in
   * full; the popup and Tab still offer it.
   */
  exact?: boolean;
}

type CommandAction =
  | { type: "handled" }
  | { type: "quit" }
  | { type: "new_conversation" }
  | { type: "create_conversation_for_instructions"; text: string }
  /** With a view, straight into that scope's editor or the tools view. */
  | { type: "open_instructions"; view?: InstructionsView }
  | { type: "replay_requested" }
  | { type: "compact_requested" }
  | { type: "btw_requested"; query: string }
  | { type: "btw_close_requested" }
  | ({ type: "model_changed" } & ModelSelection)
  | { type: "conversation_defaults_changed"; defaults: ConversationDefaults }
  | { type: "conversation_defaults_reset" }
  | { type: "trim_requested"; mode: TrimMode; count: number }
  | { type: "effort_changed"; effort: EffortLevel }
  | { type: "fast_mode_changed"; enabled: FastMode }
  | { type: "goal"; action: GoalAction; objective?: string; maxTimeMs?: number }
  | { type: "chrono"; request: ChronoRequest }
  | { type: "rename_conversation"; title: string }
  | { type: "generate_title" }
  | { type: "login"; provider?: ProviderId; apiKey?: string; action?: "add" | "remove"; target?: string; method?: OpenAILoginMethod }
  | { type: "account"; provider?: ProviderId; target?: string; action?: ClaudeAccountAction; configDir?: string; mode?: "pace" | "order" | "prefer"; endsAt?: string | null }
  | { type: "open_accounts" }
  | { type: "usage_reset_requested"; provider: ProviderId }
  | { type: "logout"; provider?: ProviderId }
  | { type: "theme_changed" }
  | { type: "get_system_prompt" }
  | { type: "token_stats_requested"; view: TokenStatsView }
  | { type: "set_system_instructions"; text: string }
  | { type: "ssh"; action: "connect" | "status" | "cancel"; alias?: string }
  | { type: "provider_proxy"; action: "status" | "set" | "off"; provider?: ProviderId; alias?: string }
  | { type: "save_user_macro"; macro: UserMacro; create: boolean; retryText?: string }
  | { type: "delete_user_macro"; name: string; retryText?: string }
  | { type: "restore_user_macro"; macro: UserMacro }
  | { type: "open_macro_editor"; draft: MacroDraft; text: string };

/** Modifiers composed around a successfully parsed primary slash command. */
export interface CommandComposition {
  queue?: QueueWaitTarget;
  queuedCommand?: QueuedCommandInvocation & { text: string };
  efforts?: EffortLevel[];
  fastModes?: FastMode[];
  modelSelection?: Pick<RenderState, "provider" | "model" | "effort" | "fastMode">;
}

export type CommandResult = CommandAction & CommandComposition;

export interface SlashCommand {
  name: string;
  description: string;
  /** Daemon command identity used when `/queue [target]` wraps this command. */
  queueable?: QueuedCommandInvocation;
  args?: CompletionItem[];
  /** Optional dynamic/nested argument completions keyed by command prefix. */
  getArgs?: (state: RenderState) => Record<string, CompletionItem[]>;
  handler: (text: string, state: RenderState, context?: { queue?: QueueWaitTarget }) => CommandResult;
}
