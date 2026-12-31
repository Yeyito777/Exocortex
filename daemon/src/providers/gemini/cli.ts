/**
 * The Antigravity CLI (`agy`), Google's official agent CLI for Google AI
 * Pro/Ultra subscribers, which the gemini provider runs. It owns its Google
 * sign-in; Exocortex never reads its credentials.
 */

import { proxySshEnv } from "../../provider-proxy/ssh";
import { agySshArgs, geminiProxyAlias, type RemoteAgyCommand } from "./transport";
import { runCommand } from "../../commands";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readExocortexConfig } from "@exocortex/shared/config";
import { AuthError } from "../errors";
import type { LoginCallbacks } from "../types";

export const AGY_INSTALL_COMMAND = "curl -fsSL https://antigravity.google/cli/install.sh | bash";
export const AGY_LOGIN_COMMAND = "agy acp --login";

/**
 * Environment that would move the CLI off the subscription: a Gemini API key
 * or Vertex/Agent Platform credentials. Stripped, so turns always bill the
 * owner's Google AI plan.
 */
export const NON_SUBSCRIPTION_ENV = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GOOGLE_GENAI_USE_GCA",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_APPLICATION_CREDENTIALS",
];

export function agyBinary(): string {
  const override = process.env.EXOCORTEX_AGY_BIN?.trim();
  if (override) return override;
  const configured = readExocortexConfig().providers?.gemini?.binary?.trim();
  if (configured) return configured.startsWith("~/") ? join(homedir(), configured.slice(2)) : configured;
  const local = join(homedir(), ".local", "bin", "agy");
  if (existsSync(local)) return local;
  return Bun.which("agy") ?? local;
}

export function hasAgyBinary(): boolean {
  const binary = agyBinary();
  return binary.includes("/") ? existsSync(binary) : Bun.which(binary) !== null;
}

export function agyMissingMessage(): string {
  return `The Antigravity CLI (agy) is not installed. Install it with \`${AGY_INSTALL_COMMAND}\`, then run \`exocortexd login gemini\`.`;
}

/** The CLI's environment: the daemon's, without anything that bills outside the subscription. */
export function agyEnv(extra: Record<string, string> = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of NON_SUBSCRIPTION_ENV) delete env[key];
  return { ...env, ...extra };
}

/**
 * The Antigravity CLI could not reach Google: `agy models` timed out, a
 * session came up without its model list, or a prompt went silent after the
 * network dropped. Its message carries the wording classifyNetworkFailure
 * (../errors.ts) treats as a network failure, so the turn waits for the
 * network and runs again instead of failing.
 */
export class GeminiUnreachableError extends Error {
  override readonly name = "GeminiUnreachableError";
  constructor(detail: string) {
    super(`The Antigravity CLI could not reach Google: ${detail}`);
  }
}

/** The CLI's own wording for failing to reach Google. */
const AGY_UNREACHABLE_RE = /timed out waiting for available models|failed to fetch (?:available )?models|context deadline exceeded|dial tcp|no such host|connection refused|network is unreachable|i\/o timeout/i;

export function isAgyUnreachableText(text: string): boolean {
  return AGY_UNREACHABLE_RE.test(text);
}

/** Where the CLI keeps its sessions (`brain/<session>/`); overridable for tests. */
export function agyStateDir(): string {
  return process.env.EXOCORTEX_AGY_STATE_DIR?.trim() || join(homedir(), ".gemini", "antigravity-cli");
}

export interface AgyCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** Killed at the timeout. */
  timedOut?: boolean;
}

export function sshAgy(target: string, command: RemoteAgyCommand, cwd?: string): string[] {
  return agySshArgs(target, command, NON_SUBSCRIPTION_ENV, cwd);
}

export async function runAgy(command: "models" | "--version", options: { timeoutMs?: number; signal?: AbortSignal; cwd?: string; target?: string | null } = {}): Promise<AgyCommandResult> {
  const target = options.target === undefined ? geminiProxyAlias() : options.target;
  if (!target && !hasAgyBinary()) throw new AuthError(agyMissingMessage());
  const argv = target ? ["ssh", ...sshAgy(target, command)] : [agyBinary(), command];
  const { stdout, stderr, exitCode, timedOut } = await runCommand(argv, {
    cwd: options.cwd ?? homedir(), env: target ? proxySshEnv() : agyEnv(), timeoutMs: options.timeoutMs ?? 30_000, signal: options.signal,
  });
  return { exitCode, stdout: stdout.toString(), stderr: stderr.toString(), ...(timedOut ? { timedOut } : {}) };
}

export async function getAgyVersion(): Promise<string | null> {
  try {
    const result = await runAgy("--version", { timeoutMs: 10_000 });
    return result.exitCode === 0 ? result.stdout.trim() || null : null;
  } catch {
    return null;
  }
}

/**
 * Sign in with Google through the CLI itself (`agy acp --login`): it prints a
 * Google sign-in link and reads back the code the page shows, so it needs a
 * terminal.
 */
export async function loginWithAgy(callbacks?: LoginCallbacks): Promise<void> {
  if (!hasAgyBinary()) throw new AuthError(agyMissingMessage());
  callbacks?.onProgress?.("Launching the Antigravity CLI sign-in (Google AI Pro/Ultra)...");
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new AuthError(`Signing in to Gemini needs a terminal: run \`exocortexd login gemini\` (or \`${AGY_LOGIN_COMMAND}\`) in one, open the link it prints, and paste back the code Google shows.`);
  }
  const result = Bun.spawnSync([agyBinary(), "acp", "--login"], { env: agyEnv(), stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  if (result.exitCode !== 0) throw new AuthError("The Antigravity CLI sign-in failed.");
}
