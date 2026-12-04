/**
 * Exocortex's hooks on Claude Code's own tools.
 *
 * Claude Code runs Read, Grep, Bash and the rest itself, never through the
 * Exocortex tool executor, so:
 * - PreToolUse applies the safety denylist, and an app conversation's sandbox
 *   to its file tools (app-sandbox.ts; Bash is in Claude Code's OS sandbox).
 *   Exocortex's MCP host tools already go through the executor and are skipped.
 * - PostToolUse takes terminal control strings out of Bash output (see
 *   stripTerminalStrings) before the model sees it.
 */
import type { HookCallbackMatcher, HookInput, HookJSONOutput } from "@anthropic-ai/claude-agent-sdk";
import { evaluatePathSafety, evaluateToolCallSafety, formatSafetyBlock } from "../../safety";
import { appSandboxDenial, type ResolvedAppSandbox } from "../../app-sandbox";

type Mapped = { name: string; input: Record<string, unknown> };

function str(input: Record<string, unknown>, key: string): string | undefined {
  return typeof input[key] === "string" ? input[key] as string : undefined;
}

/** Claude Code's tool call as the equivalent Exocortex tool, for its denylist. */
export function exocortexEquivalent(toolName: string, rawInput: unknown): Mapped | null {
  const input = rawInput && typeof rawInput === "object" ? rawInput as Record<string, unknown> : {};
  const defined = (fields: Record<string, unknown>) => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
  switch (toolName) {
    case "Bash": return { name: "bash", input: defined({ command: str(input, "command") }) };
    case "Read": return { name: "read", input: defined({ file_path: str(input, "file_path") }) };
    case "Write": return { name: "write", input: defined({ file_path: str(input, "file_path"), content: str(input, "content") }) };
    case "Edit": return { name: "edit", input: defined({ path: str(input, "file_path"), oldText: str(input, "old_string"), newText: str(input, "new_string") }) };
    case "MultiEdit": return { name: "edit", input: defined({ path: str(input, "file_path"), edits: input.edits }) };
    case "NotebookEdit": return { name: "edit", input: defined({ path: str(input, "notebook_path"), newText: str(input, "new_source") }) };
    case "Grep": return { name: "grep", input: defined({ pattern: str(input, "pattern"), path: str(input, "path"), glob: str(input, "glob"), type: str(input, "type") }) };
    case "Glob": return { name: "glob", input: defined({ pattern: str(input, "pattern"), path: str(input, "path") }) };
    case "WebFetch": return { name: "browse", input: defined({ url: str(input, "url"), prompt: str(input, "prompt") }) };
    default: return null;
  }
}

/** A deny decision for a Claude Code tool call the denylist refuses, or null. */
export function claudeCodeToolDenial(toolName: string, toolInput: unknown, cwd: string): string | null {
  const mapped = exocortexEquivalent(toolName, toolInput);
  if (!mapped) return null;
  const textual = evaluateToolCallSafety(mapped.name, mapped.input);
  if (!textual.allowed) return formatSafetyBlock(textual);
  const resolved = evaluatePathSafety(mapped.name, mapped.input, cwd);
  return resolved.allowed ? null : formatSafetyBlock(resolved);
}

/** The paths a Claude Code file tool call touches, and how; empty for other tools. */
function sandboxedAccesses(toolName: string, rawInput: unknown): { access: "read" | "search" | "list" | "write"; path: string }[] {
  const input = rawInput && typeof rawInput === "object" ? rawInput as Record<string, unknown> : {};
  const path = (key: string) => str(input, key);
  const at = (access: "read" | "search" | "list" | "write", value: string | undefined, fallback?: string) => {
    const target = value ?? fallback;
    return target ? [{ access, path: target }] : [];
  };
  switch (toolName) {
    case "Read": return at("read", path("file_path"));
    case "Write": case "Edit": case "MultiEdit": return at("write", path("file_path"));
    case "NotebookEdit": return at("write", path("notebook_path"));
    case "Grep": return at("search", path("path"), ".");
    case "Glob": return at("list", path("path"), ".");
    default: return [];
  }
}

/** Why an app conversation's sandbox refuses a Claude Code file tool call, or null. */
export function claudeCodeSandboxDenial(toolName: string, toolInput: unknown, cwd: string, sandbox: ResolvedAppSandbox): string | null {
  for (const { access, path } of sandboxedAccesses(toolName, toolInput)) {
    const denial = appSandboxDenial(sandbox, access, path, cwd);
    if (denial) return denial;
  }
  return null;
}

/**
 * Terminal control strings (OSC: ESC ] … BEL or ESC \\) taken out of text.
 * They are for a terminal, never for the model: e.g. a shell profile's chpwd
 * hook reporting the directory to the terminal (`ESC ]779;<cwd> BEL`) lands
 * in Claude Code's Bash output on every `cd`, since its shell snapshot keeps
 * the user's functions. Colors and other CSI sequences are left alone.
 */
const OSC_STRING = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

export function stripTerminalStrings(text: string): string {
  return text.includes("\x1b]") ? text.replace(OSC_STRING, "") : text;
}

/** Bash's tool_response without terminal control strings; null when it has none. */
export function cleanedBashResponse(response: unknown): Record<string, unknown> | null {
  if (!response || typeof response !== "object" || Array.isArray(response)) return null;
  const record = response as Record<string, unknown>;
  let changed = false;
  const cleaned: Record<string, unknown> = { ...record };
  for (const key of ["stdout", "stderr"]) {
    const value = record[key];
    if (typeof value !== "string") continue;
    const stripped = stripTerminalStrings(value);
    if (stripped !== value) {
      cleaned[key] = stripped;
      changed = true;
    }
  }
  return changed ? cleaned : null;
}

/**
 * The hooks for a Claude Code process. Stable shape: the SDK numbers callbacks
 * in order (PreToolUse first), and adoption re-registers them, so a process
 * started by an older daemon (PreToolUse only) still resolves its ids.
 */
export function claudeCodeSafetyHooks(fallbackCwd: string, sandbox?: ResolvedAppSandbox): Partial<Record<"PreToolUse" | "PostToolUse", HookCallbackMatcher[]>> {
  return {
    PreToolUse: [{
      hooks: [async (input: HookInput): Promise<HookJSONOutput> => {
        if (input.hook_event_name !== "PreToolUse") return {};
        const cwd = input.cwd || fallbackCwd;
        const reason = claudeCodeToolDenial(input.tool_name, input.tool_input, cwd)
          ?? (sandbox ? claudeCodeSandboxDenial(input.tool_name, input.tool_input, cwd, sandbox) : null);
        if (!reason) return {};
        return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
      }],
    }],
    PostToolUse: [{
      matcher: "Bash",
      hooks: [async (input: HookInput): Promise<HookJSONOutput> => {
        if (input.hook_event_name !== "PostToolUse" || input.tool_name !== "Bash") return {};
        const cleaned = cleanedBashResponse(input.tool_response);
        return cleaned ? { hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: cleaned } } : {};
      }],
    }],
  };
}
