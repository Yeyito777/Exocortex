import type { ProviderId, UsageData } from "./messages";
import { getProviderAdapter } from "./providers/catalog";
import type { UsageResetOutcome } from "./protocol";
import { log } from "./log";
import { isolatedRoute, isProviderProxied, getProxiedUsage, providerProxyHooks, providerProxyRoute, proxiedClaudeAccounts, setProxiedUsage } from "./provider-proxy/route";
import { withProxyDownCredits } from "./providers/anthropic/account-pool";
import { announcedResets } from "./announced-resets";

// A provider that goes through /proxy reports the remote account's usage: the
// remote answers refreshes, and response headers that come back through the
// link update the same proxied copy (see provider-proxy/route.ts). For Claude,
// a remote that shares its account pool shows the pool's combined usage, as
// it does on the remote itself; otherwise its main account's. While Claude's
// turns run on this machine's keys instead (`whenProxyDown`), their credits show.

function proxiedUsage(provider: ProviderId): UsageData | null {
  const route = providerProxyRoute(provider);
  if (!route) return null;
  if (route.provider !== "anthropic") return getProxiedUsage(route.provider);
  return withProxyDownCredits(proxiedClaudeAccounts()?.pool.combined ?? getProxiedUsage(route.provider));
}

/**
 * `usage` with the provider's announced weekly reset (announced-resets.ts):
 * this daemon's, else a /proxy remote's. Every usage a client sees passes
 * through here; it also lets the store notice a reset that has landed.
 */
export function withAnnouncedReset(provider: ProviderId, usage: UsageData | null): UsageData | null {
  const route = providerProxyRoute(provider);
  const remote = route ? getProxiedUsage(route.provider)?.announcedReset ?? null : null;
  return announcedResets().decorate(provider, usage, remote);
}

export function getLastUsage(provider: ProviderId): UsageData | null {
  if (isolatedRoute(provider)) return null;
  if (providerProxyRoute(provider)) return withAnnouncedReset(provider, proxiedUsage(provider));
  return withAnnouncedReset(provider, getProviderAdapter(provider).usage.getLastUsage());
}

export function refreshUsage(provider: ProviderId, onUpdate: (usage: UsageData | null) => void): void {
  if (isolatedRoute(provider)) return onUpdate(null);
  const route = providerProxyRoute(provider);
  if (route) {
    onUpdate(proxiedUsage(provider));
    const hooks = providerProxyHooks();
    if (!hooks) return;
    void hooks.refreshUsage(route.provider)
      .then(() => { if (providerProxyRoute(provider) === route) onUpdate(proxiedUsage(provider)); })
      .catch((err) => {
        log("debug", `${provider} proxied usage refresh failed: ${err instanceof Error ? err.message : err}`);
      });
    return;
  }
  const adapter = getProviderAdapter(provider).usage;
  const updateLocal = (usage: UsageData | null) => {
    if (!isProviderProxied(provider)) onUpdate(usage);
  };
  adapter.refreshUsage(updateLocal);
  if (adapter.refreshRemoteUsage) {
    void adapter.refreshRemoteUsage()
      .then(updateLocal)
      .catch((err) => {
        log("debug", `${provider} remote usage refresh failed: ${err instanceof Error ? err.message : err}`);
      });
  }
}

export async function consumeUsageReset(
  provider: ProviderId,
): Promise<{ outcome: UsageResetOutcome; windowsReset: number; remainingResets?: number }> {
  if (isolatedRoute(provider)) throw new Error("Manage usage resets on the untrusted SSH host.");
  const route = providerProxyRoute(provider);
  const hooks = providerProxyHooks();
  if (route && hooks) {
    const result = await hooks.consumeReset(route.provider);
    if (providerProxyRoute(provider) === route) await hooks.refreshUsage(route.provider).catch(() => null);
    return result as { outcome: UsageResetOutcome; windowsReset: number; remainingResets?: number };
  }
  const consumeReset = getProviderAdapter(provider).usage.consumeReset;
  if (!consumeReset) throw new Error(`Usage resets are not supported for ${provider}.`);
  return consumeReset();
}

export function handleUsageHeaders(provider: ProviderId, headers: Headers, onUpdate: (usage: UsageData) => void): void {
  if (isolatedRoute(provider)) return;
  const route = providerProxyRoute(provider);
  if (route) {
    getProviderAdapter(provider).usage.handleUsageHeaders(headers, (usage) => {
      if (providerProxyRoute(provider) !== route) return;
      setProxiedUsage(route.provider, usage);
      onUpdate(proxiedUsage(provider) ?? usage);
    });
    return;
  }
  getProviderAdapter(provider).usage.handleUsageHeaders(headers, onUpdate);
}

export function clearUsage(provider: ProviderId): void {
  const route = providerProxyRoute(provider);
  if (route) setProxiedUsage(route.provider, null);
  getProviderAdapter(provider).usage.clearUsage();
}
