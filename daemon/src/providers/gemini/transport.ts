/** The Gemini proxy speaks ACP directly to the signed-in CLI over SSH.
 * These commands never forward sockets. Only trusted agent sessions use a separate MCP bridge. */
import { REMOTE_ONLY_SSH_ARGS } from "../../provider-proxy/ssh";
import { createHash } from "node:crypto";
import { sshTransportArgs, validateSshAlias } from "@exocortex/shared/ssh-transport";

let alias: string | null = null;
let trusted = false;

/** A legacy SSH route has no local tools. Trust must be selected explicitly. */
export function geminiProxyTrusted(): boolean {
  return trusted;
}
let status: ((alias: string, error: string | null) => void) | null = null;

export function configureGeminiProxyStatus(callback: typeof status): void {
  status = callback;
}

export function geminiProxyAlias(): string | null {
  return alias;
}

export function changeGeminiAlias(next: string | null, allowLocalTools = false): void {
  if (next !== null) {
    const error = validateSshAlias(next);
    if (error) throw new Error(error);
  }
  alias = next;
  trusted = !!next && allowLocalTools;
}

export function reportGeminiProxy(target: string | null, error: string | null): void {
  if (target && target === alias) status?.(target, error);
}

/** A stable directory per local workspace. No caller path is interpolated into the shell. */
export function remoteWorkspace(cwd: string): string {
  return createHash("sha256").update(cwd).digest("hex").slice(0, 24);
}

export const WORKSPACE_PREFIX = "EXOCORTEX_AGY_CWD=";
export type RemoteAgyCommand = "models" | "--version" | "acp" | "interactive";

export function agySshArgs(target: string, command: RemoteAgyCommand, unset: readonly string[], cwd?: string): string[] {
  const error = validateSshAlias(target);
  if (error) throw new Error(error);
  const interactive = command === "interactive";
  const path = cwd ? remoteWorkspace(cwd) : "helpers";
  const shell = [
    "set -e",
    'export PATH="$HOME/.local/bin:$PATH"',
    `unset ${unset.join(" ")}`,
    'command -v agy >/dev/null || { echo "Antigravity CLI (agy) is missing on the SSH host" >&2; exit 127; }',
  ];
  if (command === "acp" || interactive) {
    shell.push("umask 077", `dir="$HOME/.local/share/exocortex/gemini/${interactive ? "usage" : path}"`, 'mkdir -p "$dir"', 'cd "$dir"');
    // The remote shell supplies the absolute ACP cwd before the first protocol line.
    if (!interactive) shell.push(`printf '${WORKSPACE_PREFIX}%s\\n' "$PWD"`);
  }
  shell.push(interactive ? "exec agy" : `exec agy ${command}`);
  return [...REMOTE_ONLY_SSH_ARGS, ...sshTransportArgs(target, undefined, interactive), shell.join("; ")];
}
