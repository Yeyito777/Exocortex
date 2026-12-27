import type { RenderState } from "./state";
import type { SubmittedPrompt } from "./slashsearch";
import { ACCOUNT_COMMAND } from "./commands/account";
import { ACCOUNTS_COMMAND } from "./commands/accounts";
import { BTW_COMMAND } from "./btw/command";
import { CHRONO_COMMAND } from "./commands/chrono";
import { COMPACT_COMMAND } from "./commands/compact";
import { CONVO_COMMAND } from "./commands/convo";
import { DEFAULT_MODEL_COMMAND } from "./commands/default-model";
import { CLOCK_COMMAND } from "./commands/clock";
import { CHAT_BUBBLES_COMMAND } from "./commands/chatbubbles";
import { DIAGNOSTICS_COMMAND } from "./commands/diagnostics";
import { EFFORT_COMMAND } from "./commands/effort";
import { FAST_COMMAND } from "./commands/fast";
import { FOLDERS_COMMAND } from "./commands/folders";
import { ULTRAFAST_COMMAND } from "./commands/ultrafast";
import { GOAL_COMMAND } from "./commands/goal";
import { createHelpCommand } from "./commands/help";
import { HIDE_COMMAND } from "./commands/hide";
import { INSTRUCTIONS_COMMAND } from "./commands/instructions";
import { LOGIN_COMMAND } from "./commands/login";
import { createMacroCommand } from "./commands/macro";
import { defaultMacroParseContext } from "./usermacros/controller";
import type { MacroParseContext } from "./usermacros/parse";
import { LOGOUT_COMMAND } from "./commands/logout";
import { MODEL_COMMAND } from "./commands/model";
import { NEW_COMMAND } from "./commands/new";
import { PING_COMMAND } from "./commands/ping";
import { QUEUE_COMMAND } from "./commands/queue";
import { QUIT_COMMAND, EXIT_COMMAND } from "./commands/quit";
import { RENAME_COMMAND } from "./commands/rename";
import { REPLAY_COMMAND } from "./commands/replay";
import { SYSTEM_COMMAND } from "./commands/system";
import { SSH_COMMAND } from "./commands/ssh";
import { PROXY_COMMAND } from "./commands/proxy";
import { THEME_COMMAND } from "./commands/theme";
import { TIME_COMMAND } from "./commands/time";
import { TOKENS_COMMAND } from "./commands/tokens";
import { TRIM_COMMAND } from "./commands/trim";
import { USAGE_COMMAND } from "./commands/usage";
import type { CommandResult, CompletionItem, SlashCommand } from "./commands/types";
import { INLINE_COMMANDS, applyInlineCommands, previewInlineCommands } from "./inlineeffort";

const HELP_COMMAND = createHelpCommand(() => allCommands());
// User macros may not take a command's name, or one used inline in messages.
let reservedMacroNames: Set<string> | null = null;

/** What /macro checks names against: the user macros, built-in macros, commands and inline commands. */
export function macroParseContext(): MacroParseContext {
  reservedMacroNames ??= new Set([...allCommands().map(command => command.name), ...INLINE_COMMANDS.map(command => command.name)]);
  const reserved = reservedMacroNames;
  return defaultMacroParseContext(name => reserved.has(name));
}

/** How long after a keystroke a /macro error in the part being typed waits to show. */
export const MACRO_ERROR_DELAY_MS = 300;

/** macroParseContext for showing the prompt: errors in the part being typed wait for a pause. */
export function macroDisplayContext(state: Pick<RenderState, "promptEditedAt">, now = Date.now()): MacroParseContext {
  return { ...macroParseContext(), holdTypingErrors: now - state.promptEditedAt < MACRO_ERROR_DELAY_MS };
}

export const MACRO_COMMAND = createMacroCommand(macroParseContext);

// Built on first use, not at import: command modules import this one back
// through long chains (chrono → queue → state → … → slashsearch → commands),
// so whichever is imported first would otherwise find the list read before
// its command exists.
let commands: SlashCommand[] | null = null;

function allCommands(): SlashCommand[] {
  return commands ??= [
    HELP_COMMAND,
    QUIT_COMMAND,
    EXIT_COMMAND,
    NEW_COMMAND,
    ACCOUNT_COMMAND,
    ACCOUNTS_COMMAND,
    REPLAY_COMMAND,
    BTW_COMMAND,
    COMPACT_COMMAND,
    RENAME_COMMAND,
    MODEL_COMMAND,
    DEFAULT_MODEL_COMMAND,
    TRIM_COMMAND,
    EFFORT_COMMAND,
    FAST_COMMAND,
    ULTRAFAST_COMMAND,
    QUEUE_COMMAND,
    GOAL_COMMAND,
    CHRONO_COMMAND,
    CONVO_COMMAND,
    TOKENS_COMMAND,
    USAGE_COMMAND,
    TIME_COMMAND,
    DIAGNOSTICS_COMMAND,
    CLOCK_COMMAND,
    CHAT_BUBBLES_COMMAND,
    THEME_COMMAND,
    FOLDERS_COMMAND,
    HIDE_COMMAND,
    PING_COMMAND,
    SSH_COMMAND,
    PROXY_COMMAND,
    INSTRUCTIONS_COMMAND,
    MACRO_COMMAND,
    SYSTEM_COMMAND,
    LOGIN_COMMAND,
    LOGOUT_COMMAND,
  ];
}

function isStandaloneOptionalArgCommand(text: string, commandName: string): boolean {
  const parts = text.trim().split(/\s+/).filter(Boolean);
  return parts.length >= 1 && parts.length <= 2 && parts[0] === commandName;
}

function isStandaloneNoArgCommand(text: string, commandName: string): boolean {
  const parts = text.trim().split(/\s+/).filter(Boolean);
  return parts.length === 1 && parts[0] === commandName;
}

/** The command `text` invokes on its own, or null when it is a prompt modifier inside a message. */
function standaloneCommand(text: string): SlashCommand | null {
  const name = text.split(/\s+/)[0];
  const cmd = allCommands().find((command) => command.name === name);
  if (!cmd) return null;
  // A speed command followed by prose is a prompt modifier, even for a
  // one-word prompt such as "/ultrafast hello".
  if ((cmd === FAST_COMMAND || cmd === ULTRAFAST_COMMAND)
    && !/^\/(?:fast|ultrafast)(?:\s+(?:on|off))?\s*$/i.test(text)) {
    return null;
  }
  if (cmd === EFFORT_COMMAND && !isStandaloneOptionalArgCommand(text, cmd.name)) return null;
  if (cmd === MODEL_COMMAND && text.trim().split(/\s+/).length > 3) return null;
  if (cmd === QUEUE_COMMAND && !isStandaloneNoArgCommand(text, cmd.name)) return null;
  return cmd;
}

export function tryCommand(prompt: string | SubmittedPrompt, state: RenderState): CommandResult | null {
  const text = typeof prompt === "string" ? prompt : prompt.text;
  if (!text.startsWith("/")) return null;

  // `/queue` is an inline delivery modifier for messages, but it can also wrap
  // explicitly compatible slash commands. Preview first so invalid command chains
  // cannot partially apply inline effort/fast changes.
  const preview = previewInlineCommands(prompt, state);
  if (preview.error) {
    // A command typed on its own reports the error and clears the prompt;
    // a rejected modifier keeps the message so it can be fixed and resent.
    const standalone = preview.queue ? null : standaloneCommand(text);
    if (standalone) return standalone.handler(text, state);
    applyInlineCommands(prompt, state);
    return { type: "handled" };
  }
  if (preview.queue) {
    const primaryText = preview.text.trim();
    const primaryName = primaryText.split(/\s+/, 1)[0];
    const primary = allCommands().find(command => command.queueable && command.name === primaryName);
    const queueable = primary?.queueable;
    if (primary && queueable) {
      const result = primary.handler(primaryText, state, { queue: preview.queue });
      if (result.type === "handled") return result;

      const applied = applyInlineCommands(prompt, state);
      return {
        ...result,
        queue: applied.queue,
        queuedCommand: { ...queueable, text: primaryText },
        efforts: applied.efforts,
        fastModes: applied.fastModes,
        ...(applied.modelSelection ? { modelSelection: applied.modelSelection } : {}),
      };
    }
  }

  return standaloneCommand(text)?.handler(text, state) ?? null;
}

let completionList: CompletionItem[] | null = null;

/** Every command for completion and /help, without the /exit alias. */
export function commandList(): CompletionItem[] {
  return completionList ??= allCommands()
    .filter((command) => command.name !== "/exit")
    .map((command) => ({ name: command.name, desc: command.description }));
}

export function getCommandArgs(state: RenderState, commandName?: string): Record<string, CompletionItem[]> {
  const registry: Record<string, CompletionItem[]> = {};
  const candidates = commandName ? allCommands().filter((command) => command.name === commandName) : allCommands();
  for (const command of candidates) {
    if (command.args && command.args.length > 0) {
      registry[command.name] = command.args;
    }
    if (command.getArgs) {
      Object.assign(registry, command.getArgs(state));
    }
  }
  return registry;
}

export type { CommandResult, CompletionItem, SlashCommand } from "./commands/types";
