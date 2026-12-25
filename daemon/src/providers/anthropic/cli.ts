/**
 * Thin wrappers around the Claude Code CLI (`claude`).
 *
 * Authentication stays owned by Claude Code. Exocortex only inspects it and
 * makes sure every spawned process bills the Claude subscription rather than
 * an API key that happens to be present in the daemon environment.
 */

import { runCommand } from "../../commands";
import { job } from "../../freeze-monitor";
import type { Options as ClaudeQueryOptions } from "@anthropic-ai/claude-agent-sdk";
import { existsSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { createAbortError } from "../../abort";
import type { LoginCallbacks } from "../types";
import { AuthError } from "../errors";
import type { ClaudeAuthStatus } from "./types";
import { providerProxyRoute, providerProxySupports, proxiedConversationName } from "../../provider-proxy/route";
import { PROVIDER_PROXY_CONVERSATION_HEADER, PROVIDER_PROXY_NO_API_CREDITS_HEADER } from "@exocortex/shared/provider-proxy";
import { conversationAllowsApiCredits } from "../../app-registry";
import { claudeAccountEnv } from "./accounts";
import { claudeTokenEnv } from "./account-token";
import { apiCreditClaudeSettings, type ApiCreditKey } from "./api-credits";
import { claudeEntrypointEnv, claudeEntrypointSettings } from "./entrypoint";

/**
 * The daemon usually runs as a systemd user service whose PATH lacks
 * ~/.local/bin, so also check Claude Code's standard install locations.
 */
function resolveClaudeBinary(): string {
  if (process.env.CLAUDE_CODE_BIN) return process.env.CLAUDE_CODE_BIN;
  const onPath = Bun.which("claude");
  if (onPath) return onPath;
  const home = homedir();
  for (const candidate of [join(home, ".local", "bin", "claude"), join(home, ".claude", "local", "claude")]) {
    if (existsSync(candidate)) return candidate;
  }
  return "claude";
}

const CLAUDE_BINARY = resolveClaudeBinary();
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Environment variables that would make Claude Code authenticate with an API
 * key, a third-party cloud, or a proxy instead of the claude.ai subscription.
 */
const NON_SUBSCRIPTION_ENV_VARS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
] as const;

export function getClaudeBinary(): string {
  return CLAUDE_BINARY;
}

/** Process environment with API-billing overrides and any inherited entrypoint removed. */
function claudeCleanEnv(base: NodeJS.ProcessEnv): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...base };
  for (const name of NON_SUBSCRIPTION_ENV_VARS) delete env[name];
  delete env.CLAUDE_CODE_ENTRYPOINT;
  return env;
}

/**
 * Turns off two reminders Claude Code writes to the model mid-turn: "The user
 * hasn't heard from you in a while…" (its thresholds, where 0 would mean the
 * default) and "One of your commands was slow…". Undocumented: if a Claude Code
 * version drops one of these names, that reminder comes back, visible in the
 * Messages view (docs/hidden-messages.md). A value the daemon was started with wins.
 */
const REMINDERS_OFF_ENV = {
  CLAUDE_CODE_SILENT_TURN_REMINDER_SECONDS: "1000000000",
  CLAUDE_CODE_SILENT_TURN_REMINDER_TURNS: "1000000000",
  CLAUDE_CODE_MODEL_CAPABILITIES: "-slow_command_note",
} as const;

/** Process environment for Claude Code on the subscription. */
export function claudeSubscriptionEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  return { ...claudeCleanEnv(base), ...claudeEntrypointEnv() };
}

/**
 * Under /proxy, Claude Code sends its API requests to the local forwarder,
 * authenticated with the forwarder's secret; the remote machine replaces it
 * with its own Claude login (docs/provider-proxy.md). Telemetry and other
 * nonessential traffic would go to Anthropic directly with that placeholder,
 * so it is turned off.
 */
function claudeProxyEnv(base: Record<string, string | undefined>, convId?: string): Record<string, string> {
  const route = providerProxyRoute("anthropic");
  if (!route) return {};
  // A remote that routes across its Claude accounts keeps the conversation on one by this name.
  const conversation = convId && providerProxySupports("anthropic", "claude-pool")
    ? `${PROVIDER_PROXY_CONVERSATION_HEADER}: ${proxiedConversationName(convId)}`
    : null;
  // An app conversation that may not use API credits says so to the remote, which picks the billing.
  const noCredits = convId && !conversationAllowsApiCredits(convId) ? `${PROVIDER_PROXY_NO_API_CREDITS_HEADER}: 1` : null;
  const headers = [base.ANTHROPIC_CUSTOM_HEADERS, conversation, noCredits].filter(Boolean);
  return {
    ANTHROPIC_BASE_URL: route.baseUrl,
    CLAUDE_CODE_OAUTH_TOKEN: route.token,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    ...(conversation || noCredits ? { ANTHROPIC_CUSTOM_HEADERS: headers.join("\n") } : {}),
  };
}

/**
 * Agent SDK options that run this Claude Code binary on the subscription in
 * `cwd`, signed in as `account` (accounts.ts; default `main`). Under /proxy
 * the remote machine's login is used instead, whatever the account.
 *
 * With `apiCredit`, the process bills that API-credit key instead
 * (api-credits.ts): Claude Code reads it through an `apiKeyHelper` command,
 * which it prefers to the account's subscription login. It goes directly to
 * Anthropic, under /proxy too (a link that is down, `whenProxyDown`). The
 * account still picks the configuration directory, so sessions resume as usual. It keeps
 * the SDK's own entrypoint and user agent, the only ones the credits pay for
 * (entrypoint.ts).
 *
 * An account with a long-lived token (account-token.ts) runs on it rather
 * than on the login in its directory, unless `token: false` (the plan's usage
 * report, which only the login can read).
 */
export function claudeProcessOptions(cwd: string, account?: string, convId?: string, apiCredit?: ApiCreditKey | null, options: { token?: boolean } = {}): ClaudeQueryOptions {
  const base = apiCredit ? claudeCleanEnv(process.env) : claudeSubscriptionEnv();
  const proxy = apiCredit ? {} : claudeProxyEnv(base, convId);
  const proxied = Object.keys(proxy).length > 0;
  const accountEnv = proxied ? {} : { ...claudeAccountEnv(account), ...(apiCredit || options.token === false ? {} : claudeTokenEnv(account)) };
  const creditSettings = apiCredit ? apiCreditClaudeSettings(apiCredit) : null;
  if (apiCredit && !creditSettings) throw new Error("No `secrets` CLI to read the API-credit key with.");
  const settings = apiCredit ? creditSettings : claudeEntrypointSettings();
  return {
    cwd,
    ...(settings ? { settings } : {}),
    pathToClaudeCodeExecutable: getClaudeBinary(),
    env: {
      ...REMINDERS_OFF_ENV, ...base, ...accountEnv, ...proxy, CLAUDE_AGENT_SDK_CLIENT_APP: "exocortex-daemon",
      // What every Exocortex shell promises its tools (TOOL_STANDARD.md), as
      // the daemon's own bash sets per call: e.g. exo-cli detaches and reports
      // to the invoking conversation from it.
      ...(convId ? { EXOCORTEX_PARENT_CONV_ID: convId, EXOCORTEX_PARENT_PROVIDER: "anthropic", EXOCORTEX_WORKSPACE: cwd } : {}),
    },
  };
}

export interface ClaudeCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

function combinedOutput(result: ClaudeCommandResult): string {
  return `${result.stdout}\n${result.stderr}`.trim();
}

function commandMissingMessage(): string {
  return "Claude Code (`claude`) is not installed or not on PATH. Install it or set CLAUDE_CODE_BIN.";
}

function isLikelyCommandMissing(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message.toLowerCase();
  return message.includes("enoent") || message.includes("not found") || message.includes("failed to spawn");
}

export async function runClaudeCommand(
  args: readonly string[],
  options: { signal?: AbortSignal; cwd?: string; account?: string } = {},
): Promise<ClaudeCommandResult> {
  if (options.signal?.aborted) throw createAbortError();
  try {
    const { stdout, stderr, exitCode } = await runCommand([CLAUDE_BINARY, ...args], {
      cwd: options.cwd ?? process.cwd(),
      env: { ...claudeSubscriptionEnv(), ...claudeAccountEnv(options.account) },
      signal: options.signal,
    });
    if (options.signal?.aborted) throw createAbortError();
    return { stdout: stdout.toString(), stderr: stderr.toString(), exitCode };
  } catch (error) {
    if (isLikelyCommandMissing(error)) throw new AuthError(commandMissingMessage());
    throw error;
  }
}

export function parseClaudeVersion(output: string): string | null {
  return output.match(/(\d+\.\d+\.\d+)/)?.[1] ?? null;
}

export async function getClaudeVersion(signal?: AbortSignal): Promise<string> {
  const result = await runClaudeCommand(["--version"], { signal });
  if (result.exitCode !== 0) {
    throw new AuthError(combinedOutput(result) || "Failed to determine Claude Code version.");
  }
  const version = parseClaudeVersion(combinedOutput(result));
  if (!version) throw new AuthError("Claude Code is installed but its version output could not be parsed.");
  return version;
}

export function parseClaudeAuthStatus(text: string): ClaudeAuthStatus {
  const trimmed = text.trim();
  if (!trimmed) return { loggedIn: false };
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const str = (value: unknown) => typeof value === "string" ? value : undefined;
    return {
      loggedIn: parsed.loggedIn === true,
      authMethod: str(parsed.authMethod),
      apiProvider: str(parsed.apiProvider),
      email: str(parsed.email),
      orgId: str(parsed.orgId),
      orgName: str(parsed.orgName),
      subscriptionType: str(parsed.subscriptionType),
    };
  } catch {
    const lower = trimmed.toLowerCase();
    return { loggedIn: !(lower.includes("not logged in") || lower.includes("login required") || lower.includes("unauthenticated")) };
  }
}

/**
 * True when Claude Code is signed in with a claude.ai subscription (not an API
 * key or cloud provider): its own login, or a long-lived subscription token
 * (`oauth_token`: `claude setup-token`, account-token.ts).
 */
export function isSubscriptionAuth(status: ClaudeAuthStatus): boolean {
  return status.loggedIn
    && (status.authMethod === "claude.ai" || status.authMethod === "oauth_token")
    && (status.apiProvider === undefined || status.apiProvider === "firstParty");
}

/**
 * Spawn `claude auth status`. Each run can start an OAuth refresh it may not
 * finish saving (anthropics/claude-code#95822), so callers go through the
 * per-account cache in account-pool.ts instead of calling this per turn.
 */
export async function getClaudeAuthStatus(signal?: AbortSignal, account?: string): Promise<ClaudeAuthStatus> {
  const result = await runClaudeCommand(["auth", "status", "--json"], { signal, account });
  // `claude auth status` exits non-zero when logged out but still prints JSON.
  const parsed = parseClaudeAuthStatus(result.stdout);
  if (result.exitCode === 0 || result.stdout.trim().startsWith("{")) return parsed;
  if (combinedOutput(result).toLowerCase().includes("not logged in")) return { loggedIn: false };
  throw new AuthError(combinedOutput(result) || "Failed to query Claude Code authentication status.");
}

export function getClaudeAuthStatusSync(): ClaudeAuthStatus | null {
  try {
    const result = job("start and wait for claude auth", () => Bun.spawnSync([CLAUDE_BINARY, "auth", "status", "--json"], {
      cwd: process.cwd(),
      env: claudeSubscriptionEnv(),
      stdout: "pipe",
      stderr: "pipe",
    }));
    const stdout = result.stdout.toString();
    if (result.exitCode === 0 || stdout.trim().startsWith("{")) return parseClaudeAuthStatus(stdout);
    return null;
  } catch {
    return null;
  }
}

const URL_RE = /https:\/\/\S+/;

/**
 * Run `claude auth login --claudeai`. In a terminal the CLI runs
 * interactively; otherwise its sign-in URL is forwarded to the caller.
 */
export async function loginWithClaudeCli(callbacks?: LoginCallbacks): Promise<void> {
  callbacks?.onProgress?.("Launching Claude Code login (Claude subscription)...");
  const args = [CLAUDE_BINARY, "auth", "login", "--claudeai"];

  if (process.stdin.isTTY && process.stdout.isTTY) {
    try {
      const result = Bun.spawnSync(args, { env: claudeSubscriptionEnv(), stdin: "inherit", stdout: "inherit", stderr: "inherit" });
      if (result.exitCode !== 0) throw new AuthError("Claude Code login failed.");
      return;
    } catch (error) {
      if (isLikelyCommandMissing(error)) throw new AuthError(commandMissingMessage());
      throw error;
    }
  }

  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    proc = job("start claude", () => Bun.spawn(args, { env: claudeSubscriptionEnv(), stdin: "ignore", stdout: "pipe", stderr: "pipe" }));
  } catch (error) {
    if (isLikelyCommandMissing(error)) throw new AuthError(commandMissingMessage());
    throw error;
  }

  let urlSent = false;
  const output: string[] = [];
  const watch = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      const text = decoder.decode(chunk, { stream: true });
      output.push(text);
      const url = urlSent ? null : URL_RE.exec(text)?.[0];
      if (url) {
        urlSent = true;
        const opened = await callbacks?.onOpenUrl?.(url);
        if (opened !== true) callbacks?.onProgress?.(`Open this URL to sign in to Claude: ${url}`);
      }
    }
  };
  const timeout = setTimeout(() => { try { proc.kill(); } catch { /* best-effort */ } }, LOGIN_TIMEOUT_MS);
  try {
    const [, , exitCode] = await Promise.all([watch(proc.stdout), watch(proc.stderr), proc.exited]);
    if (exitCode !== 0) {
      throw new AuthError(`Claude Code login failed. Run \`claude auth login\` in a terminal instead.\n${output.join("").trim()}`.trim());
    }
  } finally {
    clearTimeout(timeout);
  }
}
