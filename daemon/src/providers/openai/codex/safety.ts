/**
 * Exocortex's safety denylist for Codex's own tool calls, applied by the
 * PreToolUse hook (hook.ts) that Codex runs before each of them. Codex sends
 * Claude Code's hook format: `tool_name` (`Bash` for shell commands,
 * `apply_patch` for edits, its own names otherwise) and `tool_input`.
 * Exocortex's host tools (exo, chrono, ...) are checked where the daemon runs
 * them, so the hook leaves them alone.
 */

import { isClaudeCodeHostTool } from "../../../tools/claude-code";
import { evaluatePathSafety, evaluateToolCallSafety, formatSafetyBlock, type SafetyDecision } from "../../../safety";
import type { SafetyConfig } from "@exocortex/shared/config";

export interface CodexHookInput {
  tool_name?: unknown;
  tool_input?: unknown;
  cwd?: unknown;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, out);
  else if (typeof value === "object" && value !== null) for (const item of Object.values(value)) strings(item, out);
  return out;
}

function shellCommand(input: Record<string, unknown>): string {
  const command = input.command ?? input.cmd;
  if (Array.isArray(command)) return command.filter(part => typeof part === "string").join(" ");
  return typeof command === "string" ? command : strings(input).join(" ");
}

/** The reason to refuse this tool call, or null to let Codex run it. */
export function codexToolDenial(hook: CodexHookInput, safety?: SafetyConfig): string | null {
  const name = typeof hook.tool_name === "string" ? hook.tool_name : "";
  const input = record(hook.tool_input);
  const cwd = typeof hook.cwd === "string" && hook.cwd ? hook.cwd : process.cwd();
  if (!name || isClaudeCodeHostTool(name)) return null;
  const decisions: SafetyDecision[] = [];
  const lower = name.toLowerCase();
  if (lower === "bash" || lower === "shell" || lower === "exec_command" || lower === "local_shell") {
    const command = shellCommand(input);
    decisions.push(evaluateToolCallSafety("bash", { command }, safety), evaluateToolCallSafety("exec_command", { cmd: command }, safety));
  } else if (lower === "apply_patch" || lower === "edit" || lower === "write") {
    const patch = strings(input).find(text => text.includes("*** Begin Patch")) ?? strings(input).join("\n");
    decisions.push(
      evaluateToolCallSafety("patch", { input: patch }, safety),
      evaluateToolCallSafety("apply_patch", { input: patch }, safety),
      evaluatePathSafety("apply_patch", { input: patch }, cwd, safety),
    );
  } else if (lower === "view_image") {
    const path = typeof input.path === "string" ? input.path : "";
    decisions.push(evaluateToolCallSafety("view_image", input, safety), evaluatePathSafety("view_image", { path }, cwd, safety));
  } else {
    decisions.push(evaluateToolCallSafety(name, input, safety));
  }
  const blocked = decisions.find(decision => !decision.allowed);
  return blocked ? formatSafetyBlock(blocked) : null;
}

/** The hook's stdout for a decision: a deny, or nothing to let Codex proceed. */
export function codexHookOutput(reason: string | null): string {
  if (!reason) return "";
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
}
