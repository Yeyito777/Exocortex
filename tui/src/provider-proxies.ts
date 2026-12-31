/** /proxy status for the transcript and the status line. */

import { PROXY_COMMAND_PROVIDERS } from "@exocortex/shared/provider-proxy";
import type { ProviderProxyInfo } from "./protocol";
import type { RenderState } from "./state";
import { maybeCensorEmail } from "./privacy";

/** The proxy for the provider the prompt would use, if it goes through /proxy. */
export function activeProviderProxy(state: Pick<RenderState, "providerProxies" | "provider">): ProviderProxyInfo | null {
  return state.providerProxies?.find(proxy => proxy.provider === state.provider) ?? null;
}

export function describeProviderProxyState(proxy: ProviderProxyInfo, hideSensitiveInfo: boolean): string {
  if (proxy.state === "connecting") return `connecting…${proxyCreditsNote(proxy)}`;
  if (proxy.state === "disconnected") return `down${proxy.message ? `: ${proxy.message}` : ""}${proxyCreditsNote(proxy)}`;
  if (proxy.remoteLoggedIn === false) return `connected, but ${proxy.message ?? "the remote is not logged in"}${proxyCreditsNote(proxy)}`;
  const account = maybeCensorEmail(proxy.remoteAccount, hideSensitiveInfo);
  return `connected${proxy.remoteHost ? ` (${proxy.remoteHost}${account ? `, ${account}` : ""})` : ""}${proxyCreditsNote(proxy)}`;
}

/** This machine's API-credit keys for when the proxy cannot serve. */
function proxyCreditsNote(proxy: ProviderProxyInfo): string {
  const credits = proxy.apiCredits;
  if (!credits) return "";
  if (credits.active) return `; turns run on API credits${credits.label ? ` (${credits.label})` : ""}`;
  return credits.label ? `; API credits after ${credits.afterSeconds}s down` : "; no API-credit key usable";
}

/** Before the trust flag, only Gemini ran tools on the SSH host. */
export function isUntrustedProxy(proxy: ProviderProxyInfo): boolean {
  return proxy.untrusted ?? (proxy.provider === "gemini");
}

function proxyPlacement(proxy: ProviderProxyInfo): string {
  return isUntrustedProxy(proxy) ? "untrusted · remote tools only · no client_bash" : "trusted · local tools";
}

export function formatProviderProxies(state: Pick<RenderState, "providerProxies" | "hideSensitiveInfo">): string {
  const proxies = state.providerProxies ?? [];
  if (proxies.length === 0) {
    return [
      "No provider goes through /proxy.",
      `/proxy <${PROXY_COMMAND_PROVIDERS.join("|")}> <ssh-alias> trusts the host and keeps tools local.`,
      "/proxy untrusted <provider> <ssh-alias> runs tools only on the SSH host, without client_bash.",
    ].join("\n");
  }
  return [
    "Saved proxies:",
    ...proxies.map(proxy => `  ${proxy.provider} → ${proxy.alias} (${proxyPlacement(proxy)}): ${describeProviderProxyState(proxy, state.hideSensitiveInfo)}`),
    "/proxy <provider> off stops one.",
  ].join("\n");
}
