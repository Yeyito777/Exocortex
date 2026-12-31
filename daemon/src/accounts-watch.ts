/**
 * The Accounts screen's data (`accounts` command): every Claude, OpenAI and
 * Gemini account as structured fields, pushed again to watching clients whenever an
 * account changes. Only already-known state is sent; watching starts a
 * background refresh of stale sign-ins and usage, and repeats it each minute
 * while anyone watches, so the screen opens at once and fills in.
 *
 * While Claude goes through /proxy, the Claude accounts are the remote's
 * (provider-proxy/remote-accounts.ts) and the refresh asks the remote for it.
 *
 * Gemini's section follows the active Antigravity CLI and the plan
 * limits from its `/usage` screen, re-read at the usage bars' pace.
 */

import type { AccountsCommand, AccountsSnapshot, Event, GeminiAccountInfo, OpenAIAccountInfo } from "./protocol";
import type { ConnectedClient } from "./server";
import type { UsageData } from "./messages";
import { log } from "./log";
import { isolatedRoute, isProviderProxied, providerProxyHooks, proxiedClaudeAccounts } from "./provider-proxy/route";
import { mergeRemoteAccounts } from "./provider-proxy/remote-accounts";
import { getLastUsage } from "./usage";
import { onClaudeAccountsChanged } from "./providers/anthropic/account-events";
import { claudeAccountsInfo, refreshCombinedUsage } from "./providers/anthropic/account-pool";
import { listAccounts as listOpenAIAccounts } from "./providers/openai/auth";
import { geminiProxyAlias } from "./providers/gemini/transport";
import { geminiSignedOut } from "./providers/gemini/auth";
import { geminiQuotaLimits, lastGeminiQuota, lastGeminiQuotaReadAt, readGeminiQuota } from "./providers/gemini/usage";
import { getAuthInfo, hasConfiguredCredentials } from "./auth";

/** Changes arrive in bursts (a turn's start, its usage, its end); one push per burst. */
const PUSH_DELAY_MS = 250;
/** While watched, idle usage and stale sign-ins are refreshed this often. */
const REFRESH_INTERVAL_MS = 60_000;

export interface AccountsWatchDeps {
  send: (client: ConnectedClient, event: Event) => void;
  onClientClosed?: (listener: (client: ConnectedClient) => void) => () => void;
  /** The combined Claude usage changed after a refresh (the usage bars follow). */
  onClaudeUsage?: (usage: UsageData | null) => void;
  claudeInfo?: typeof claudeAccountsInfo;
  openaiAccounts?: () => OpenAIAccountInfo[];
  refreshClaude?: () => Promise<UsageData | null>;
  isProxied?: (provider: "anthropic" | "openai") => boolean;
  /** The /proxy remote's Claude pool, when Claude goes through /proxy and the remote shares it. */
  proxiedClaude?: typeof proxiedClaudeAccounts;
  /** Have the /proxy remote refresh its pool's sign-ins and usage. */
  refreshProxiedClaude?: () => Promise<UsageData | null>;
  /** The Gemini section; null when Gemini is not set up. */
  geminiInfo?: () => GeminiAccountInfo | null;
  /** Re-read Gemini's plan limits when that read is due. */
  refreshGemini?: () => Promise<void>;
  /** Gemini's usage after a refresh (the usage bars follow). */
  onGeminiUsage?: (usage: UsageData | null) => void;
}

async function refreshProxiedClaudeUsage(): Promise<UsageData | null> {
  await providerProxyHooks()?.refreshUsage("anthropic");
  return getLastUsage("anthropic");
}

function defaultOpenAIAccounts(): OpenAIAccountInfo[] {
  return listOpenAIAccounts().map(({ index, email, displayName, plan, current }) => ({ index, email, displayName, plan, current }));
}

function defaultGeminiInfo(): GeminiAccountInfo | null {
  if (!hasConfiguredCredentials("gemini")) return null;
  const auth = getAuthInfo("gemini");
  const report = lastGeminiQuota();
  const proxyAlias = geminiProxyAlias();
  return {
    ...(proxyAlias ? { proxyAlias } : {}),
    email: report?.account ?? auth.email,
    plan: auth.subscriptionType ?? auth.organizationType,
    signedIn: auth.authenticated && !geminiSignedOut(),
    usageReadAt: lastGeminiQuotaReadAt() || null,
    ...(report ? geminiQuotaLimits(report) : { shared: null, argon: null }),
  };
}

export function createAccountsWatch(deps: AccountsWatchDeps) {
  const claudeInfo = deps.claudeInfo ?? claudeAccountsInfo;
  const openaiAccounts = deps.openaiAccounts ?? defaultOpenAIAccounts;
  const refreshClaude = deps.refreshClaude ?? (() => refreshCombinedUsage({ checkSingleAccount: true }));
  const isProxied = deps.isProxied ?? isProviderProxied;
  const proxiedClaude = deps.proxiedClaude ?? proxiedClaudeAccounts;
  const refreshProxiedClaude = deps.refreshProxiedClaude ?? refreshProxiedClaudeUsage;
  const geminiInfo = deps.geminiInfo ?? defaultGeminiInfo;
  const refreshGemini = deps.refreshGemini ?? (async () => {
    // At most every few minutes: between reads this answers from the last one.
    await readGeminiQuota();
    if (!disposed) deps.onGeminiUsage?.(getLastUsage("gemini"));
  });
  const watchers = new Map<ConnectedClient, { convId: string | null }>();
  let pushTimer: ReturnType<typeof setTimeout> | null = null;
  let refreshTimer: ReturnType<typeof setInterval> | null = null;
  let stopClose: (() => void) | undefined;
  let disposed = false;
  let unsubscribe: (() => void) | null = null;
  let refreshing: Promise<void> | null = null;
  let geminiRefreshing: Promise<void> | null = null;
  /** Gemini is set up: its limits are kept fresh too. */
  let geminiSetUp = false;
  /** Whether there are Claude accounts to keep fresh. */
  let claudePool = false;
  /** Those accounts are the /proxy remote's. */
  let claudeRemote = false;

  const snapshot = (convId: string | null): AccountsSnapshot => {
    let claude = claudeInfo(convId);
    const remote = claude.proxied ? proxiedClaude() : null;
    if (remote) claude = mergeRemoteAccounts(claude, remote.pool, remote.remote);
    claudePool = !claude.proxied && claude.accounts.length > 0;
    claudeRemote = remote !== null;
    const openaiProxied = isProxied("openai");
    const openai = openaiAccounts();
    const gemini = geminiInfo();
    geminiSetUp = gemini !== null;
    return {
      generatedAt: Date.now(),
      // An untrusted login has a host and trust label even without a shared account pool.
      enabled: claudePool || (!openaiProxied && openai.length > 0) || geminiSetUp
        || !!isolatedRoute("openai") || !!isolatedRoute("anthropic"),
      claude,
      openai: { proxied: openaiProxied, accounts: openai },
      gemini,
    };
  };

  const stopIfIdle = () => {
    if (watchers.size > 0) return;
    stopClose?.();
    stopClose = undefined;
    unsubscribe?.();
    unsubscribe = null;
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = null;
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = null;
  };

  const pushAll = () => {
    pushTimer = null;
    for (const [client, watch] of watchers) {
      if (client.socket.destroyed) {
        watchers.delete(client);
        continue;
      }
      deps.send(client, { type: "accounts", snapshot: snapshot(watch.convId) });
    }
    stopIfIdle();
  };

  const changed = () => {
    if (pushTimer || watchers.size === 0) return;
    pushTimer = setTimeout(pushAll, PUSH_DELAY_MS);
    (pushTimer as { unref?: () => void }).unref?.();
  };

  const refresh = () => {
    if (geminiSetUp && !geminiRefreshing) {
      geminiRefreshing = refreshGemini().then(changed).catch((error) => {
        log("debug", `accounts: Gemini refresh failed: ${error instanceof Error ? error.message : error}`);
      }).finally(() => {
        geminiRefreshing = null;
      });
    }
    if (refreshing || !claudePool) return;
    refreshing = (claudeRemote ? refreshProxiedClaude() : refreshClaude()).then((usage) => {
      if (disposed) return;
      deps.onClaudeUsage?.(usage);
      changed();
    }).catch((error) => {
      log("debug", `accounts: refresh failed: ${error instanceof Error ? error.message : error}`);
    }).finally(() => {
      refreshing = null;
    });
  };

  const handle = (client: ConnectedClient, cmd: AccountsCommand): void => {
    if (disposed || client.socket.destroyed) return;
    const convId = typeof cmd.convId === "string" && cmd.convId ? cmd.convId : null;
    const current = snapshot(convId);
    deps.send(client, { type: "accounts", reqId: cmd.reqId, snapshot: current });
    if (cmd.watch === false || (cmd.watch && !current.enabled)) {
      watchers.delete(client);
      stopIfIdle();
      return;
    }
    if (!cmd.watch) return;
    watchers.set(client, { convId });
    // An OpenAI-only watch can go indefinitely without a push to discover a dead socket.
    stopClose ??= deps.onClientClosed?.(closed => {
      if (watchers.delete(closed)) stopIfIdle();
    });
    unsubscribe ??= onClaudeAccountsChanged(changed);
    if (!refreshTimer) {
      refreshTimer = setInterval(refresh, REFRESH_INTERVAL_MS);
      (refreshTimer as { unref?: () => void }).unref?.();
    }
    refresh();
  };

  return {
    handle,
    dispose() {
      disposed = true;
      watchers.clear();
      stopIfIdle();
    },
    /** Something the watchers show changed outside the Claude pool (an OpenAI account switch, Gemini's usage). */
    changed,
    watcherCount: () => watchers.size,
    /** Settles once a running refresh is done (tests). */
    settled: () => Promise.all([refreshing, geminiRefreshing]).then(() => {}),
  };
}
