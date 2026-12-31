/**
 * /proxy on the local side: which providers go through which SSH alias, the
 * links and the loopback forwarder (docs/provider-proxy.md).
 *
 * The setting persists in config.json (`providers.<id>.proxy`), so a
 * restarted daemon proxies the same providers. A proxied provider never falls
 * back to its direct API: while the link is down its requests fail like any
 * network error, with the reason. The one exception is opt-in: Claude with
 * `apiCreditFallback.whenProxyDown`, whose turns then run on this machine's
 * API-credit keys (account-pool.ts).
 */

import { hostname } from "node:os";
import { join } from "node:path";
import { readExocortexConfig, updateExocortexConfig, type ExocortexConfig } from "@exocortex/shared/config";
import { runtimeDir } from "@exocortex/shared/paths";
import { validateSshAlias, type SpawnSshProcess } from "@exocortex/shared/ssh-transport";
import {
  PROVIDER_PROXY_LINK_ONLY_FEATURE,
  PROXY_COMMAND_PROVIDERS,
  UNKNOWN_PROXY_PROVIDER,
  isProxyCommandProvider,
  type ProxyCommandProviderId,
  isProxyableProvider,
  type ProviderProxyInfo,
  type ProviderProxyRemoteAccounts,
  type ProviderProxyRemoteStatus,
  type ProxyableProviderId,
} from "@exocortex/shared/provider-proxy";
import type { ClaudeAccountsRemoteInfo } from "@exocortex/shared/protocol";
import type { UsageData } from "../messages";
import { configureGeminiProxyStatus, probeGeminiProxy, setGeminiProxy } from "../providers/gemini/proxy";
import { AuthError } from "../providers/errors";
import { proxyDownCreditInfo, proxyDownCreditInMs } from "../providers/anthropic/account-pool";
import { apiCreditConfig } from "../providers/anthropic/api-credits";
import { log } from "../log";
import { probeIsolated, shutdownIsolated } from "./isolated";
import { ProviderProxyForwarder } from "./forwarder";
import { describeRemoteHost, ProviderProxyLink, ProviderProxyUnavailableError } from "./link";
import {
  configureProviderProxyHooks,
  emitProxiedClaudeMove,
  emitProxiedClaudeApiCredits,
  getProxiedUsage,
  proxiedConversationName,
  isolatedRoute,
  setIsolatedRoute,
  setProviderProxyRoute,
  setProxiedUsage,
  type ProviderProxyOutage,
} from "./route";

const PROVIDER_LABELS: Record<ProxyCommandProviderId, string> = { openai: "OpenAI", anthropic: "Anthropic", gemini: "Gemini" };
/** How long `/proxy <provider> <alias>` waits to reach the remote before giving up. */
const SET_TIMEOUT_MS = 30_000;
/** How long a turn waits for a (re)connecting link. */
const READY_TIMEOUT_MS = 20_000;
/** A link no provider uses closes once its streams finish, or after this long. */
const RETIRE_GRACE_MS = 15 * 60_000;
/** A remote that was not logged in is asked again at most this often. */
const REMOTE_RECHECK_MS = 30_000;

interface PendingSwitch { alias: string; controller: AbortController }

export interface ProviderProxyManagerOptions {
  spawnProcess?: SpawnSshProcess;
  probeGeminiProxy?: typeof probeGeminiProxy;
  probeIsolated?: typeof probeIsolated;
  /** Persisted settings; tests substitute an in-memory copy. */
  readConfig?: () => ExocortexConfig;
  updateConfig?: (mutator: (config: ExocortexConfig) => void) => void;
  forwarderStateFile?: string;
  /** Proxies, link state or the remote's account changed. */
  onChange?: () => void;
  /** A provider switched between direct and proxied (or to another alias). */
  onRouteChange?: (provider: ProxyCommandProviderId) => void;
  /** The proxied Claude pool (`remoteAccounts`) changed. */
  onAccountsChange?: () => void;
  reconnectDelaysMs?: readonly number[];
  helloTimeoutMs?: number;
  /** Overrides REMOTE_RECHECK_MS (tests). */
  remoteRecheckMs?: number;
}

let activeManager: ProviderProxyManager | null = null;

/** The daemon's manager, for remote_bash and turn notices; null in processes without one. */
export function activeProviderProxyManager(): ProviderProxyManager | null {
  return activeManager;
}

export function setActiveProviderProxyManager(manager: ProviderProxyManager | null): void {
  activeManager = manager;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Proxies saved in config: `providers.<id>.proxy = { ssh: "<alias>" }`. */
export function configuredProviderProxies(config: ExocortexConfig): Map<ProxyCommandProviderId, string> {
  const result = new Map<ProxyCommandProviderId, string>();
  const providers = isObject(config.providers) ? config.providers : {};
  for (const provider of PROXY_COMMAND_PROVIDERS) {
    const block = providers[provider];
    const proxy = isObject(block) ? block.proxy : undefined;
    const alias = isObject(proxy) ? proxy.untrustedSsh ?? proxy.ssh : undefined;
    if (typeof alias === "string" && validateSshAlias(alias) === null) result.set(provider, alias);
  }
  return result;
}

function saveProviderProxy(config: ExocortexConfig, provider: ProxyCommandProviderId, alias: string | null, untrusted = false): void {
  const providers: Record<string, unknown> = isObject(config.providers) ? config.providers : {};
  const block: Record<string, unknown> = isObject(providers[provider]) ? { ...(providers[provider] as Record<string, unknown>) } : {};
  if (alias) block.proxy = provider === "gemini" ? { ssh: alias, untrusted }
    : untrusted ? { untrustedSsh: alias } : { ssh: alias };
  else delete block.proxy;
  if (Object.keys(block).length > 0) providers[provider] = block;
  else delete providers[provider];
  if (Object.keys(providers).length > 0) config.providers = providers as ExocortexConfig["providers"];
  else delete config.providers;
}

export class ProviderProxyManager {
  // Gemini starts a new SSH process for agy, never a daemon link or a forwarder.
  private gemini: ProviderProxyInfo | null = null;
  private readonly isolated = new Map<ProxyableProviderId, ProviderProxyInfo>();
  private readonly probes = new Map<ProxyCommandProviderId, PendingSwitch & { untrusted: boolean }>();
  private readonly proxies = new Map<ProxyableProviderId, string>();
  /** Each pending switch owns its link until it fails, commits or is superseded. */
  private readonly pending = new Map<ProxyableProviderId, PendingSwitch>();
  /** A shared SSH link outlives a provider switched away from it. Only pre-dispatch checks follow this lifetime. */
  private readonly checks = { openai: new AbortController(), anthropic: new AbortController() };
  private readonly links = new Map<string, ProviderProxyLink>();
  private readonly retiring = new Map<string, ReturnType<typeof setInterval>>();
  private readonly forwarder: ProviderProxyForwarder;
  private readonly readConfig: () => ExocortexConfig;
  private readonly updateConfig: (mutator: (config: ExocortexConfig) => void) => void;
  private started = false;
  /** Fires when an outage becomes long enough for this machine's API-credit keys. */
  private outageTimer: ReturnType<typeof setTimeout> | null = null;
  private remoteCheckedAt = 0;
  private listeners: Pick<ProviderProxyManagerOptions, "onChange" | "onRouteChange" | "onAccountsChange">;

  constructor(private readonly options: ProviderProxyManagerOptions = {}) {
    this.listeners = { onChange: options.onChange, onRouteChange: options.onRouteChange, onAccountsChange: options.onAccountsChange };
    this.readConfig = options.readConfig ?? readExocortexConfig;
    this.updateConfig = options.updateConfig ?? ((mutator) => { updateExocortexConfig(mutator); });
    this.forwarder = new ProviderProxyForwarder({
      stateFile: options.forwarderStateFile ?? join(runtimeDir(), "provider-proxy.json"),
      linkFor: (provider) => {
        const alias = this.proxies.get(provider);
        return alias ? this.links.get(alias) ?? null : null;
      },
      fallbackInMs: provider => provider === "anthropic" ? proxyDownCreditInMs() : null,
      onAccountMove: (conversation, move) => {
        const prefix = proxiedConversationName("");
        if (conversation.startsWith(prefix)) emitProxiedClaudeMove(conversation.slice(prefix.length), move);
      },
      onApiCredits: (conversation, label) => {
        const prefix = proxiedConversationName("");
        if (conversation.startsWith(prefix)) emitProxiedClaudeApiCredits(conversation.slice(prefix.length), label);
      },
    });
  }

  setListeners(listeners: Pick<ProviderProxyManagerOptions, "onChange" | "onRouteChange" | "onAccountsChange">): void {
    this.listeners = listeners;
  }

  /** Restore the saved proxies and start connecting. */
  start(): void {
    if (this.started) return;
    this.started = true;
    configureProviderProxyHooks({
      ready: (provider, signal) => this.ready(provider, signal),
      connect: async (provider, signal) => { await this.linkFor(provider)?.waitReady(READY_TIMEOUT_MS, signal); },
      remoteStatus: (provider) => this.remoteStatus(provider),
      outage: (provider) => this.outage(provider),
      remoteSupports: (provider, feature) => this.linkFor(provider)?.features.includes(feature) ?? false,
      remoteAccounts: () => this.remoteAccounts(),
      refreshUsage: (provider) => this.refreshUsage(provider),
      consumeReset: (provider) => this.consumeReset(provider),
    });
    configureGeminiProxyStatus((alias, error) => {
      if (this.gemini?.alias !== alias) return;
      const state = error === null ? "connected" : "disconnected";
      if (this.gemini.state === state && this.gemini.message === (error ?? undefined)) return;
      this.gemini = { provider: "gemini", alias, untrusted: this.gemini.untrusted, state, ...(error !== null ? { message: error } : {}) };
      this.notify();
    });
    const config = this.readConfig();
    const saved = configuredProviderProxies(config);
    // An old Gemini route never allowed access to this machine. If a
    // hand-edited config mixes trust on one host, keep all its tools remote.
    const restricted = new Set<string>();
    for (const [provider, alias] of saved) {
      const proxy = config.providers?.[provider]?.proxy;
      if (proxy?.untrustedSsh || proxy?.untrusted === true || (provider === "gemini" && proxy?.untrusted !== false)) {
        restricted.add(alias.toLowerCase());
      }
    }
    for (const [provider, alias] of saved) {
      const untrusted = restricted.has(alias.toLowerCase());
      if (provider === "gemini") {
        // Model and quota reads at startup will report the first SSH result.
        this.gemini = { provider, alias, untrusted, state: "connecting" };
      } else if (untrusted) {
        this.activateIsolated(provider, alias, "connecting");
        const route = isolatedRoute(provider)!;
        void (this.options.probeIsolated ?? probeIsolated)(alias, provider, route.controller.signal)
          .then(() => route.report(null), error => route.report(error instanceof Error ? error.message : String(error)));
      } else {
        this.proxies.set(provider, alias);
      }
    }
    setGeminiProxy(this.gemini?.alias ?? null, this.gemini?.untrusted === false);
    if (this.proxies.size === 0) return;
    this.forwarder.start();
    for (const [provider, alias] of this.proxies) {
      this.ensureLink(alias).start();
      this.applyRoute(provider);
      log("info", `provider-proxy: ${provider} goes through ${alias}`);
    }
  }

  stop(): void {
    if (this.outageTimer) clearTimeout(this.outageTimer);
    this.outageTimer = null;
    for (const probe of this.probes.values()) probe.controller.abort();
    this.probes.clear();
    for (const provider of this.isolated.keys()) setIsolatedRoute(provider, null);
    this.isolated.clear();
    shutdownIsolated();
    configureGeminiProxyStatus(null);
    this.gemini = null;
    setGeminiProxy(null);
    configureProviderProxyHooks(null);
    for (const provider of this.proxies.keys()) setProviderProxyRoute(provider, null);
    for (const timer of this.retiring.values()) clearInterval(timer);
    this.retiring.clear();
    this.pending.clear();
    for (const link of this.links.values()) link.close("The daemon is shutting down.");
    this.links.clear();
    this.proxies.clear();
    this.forwarder.stop();
    this.started = false;
  }

  /**
   * What to tell a conversation on `provider` about remote_bash, or null when
   * the provider is not proxied. While its /proxy machine is the only one
   * remote_bash reaches, a call may leave host out (defaultHost).
   */
  remoteHostNotice(provider: string | undefined): { text: string; defaultHost?: string } | null {
    const alias = this.aliasFor(provider);
    if (isProxyableProvider(provider) && this.isolated.has(provider)) {
      return { text: `This conversation runs on ${alias} through /proxy untrusted. Tools and files stay there. There is no client_bash or access to the local machine.` };
    }
    if (provider === "gemini" && alias) {
      if (!this.gemini?.untrusted) return { text: `Gemini uses Antigravity on ${alias} through /proxy. Its Exocortex tools run locally on ${hostname()}.` };
      return { text: `Gemini runs agy acp over SSH on ${alias}. Its built-in tools and working directory are on ${alias}. Local Exocortex host tools are unavailable.` };
    }
    if (!alias || !isProxyableProvider(provider)) return null;
    const runsOn = `This conversation's ${PROVIDER_LABELS[provider]} model runs through /proxy on ${alias}, using that machine's login. `;
    if (this.linkFor(provider)?.features.includes(PROVIDER_PROXY_LINK_ONLY_FEATURE)) {
      return { text: `${runsOn}The link carries only model requests (remote_bash is not available); every tool runs on ${hostname()}.` };
    }
    const machines = this.remoteExecAliases();
    if (machines.length > 1) {
      return { text: `${runsOn}remote_bash runs commands on the /proxy machine its host names: ${machines.join(", ")}; every other tool still runs on ${hostname()}.` };
    }
    return {
      text: `${runsOn}remote_bash runs commands on ${alias} via /proxy; host may be left out while it is the only /proxy machine. Every other tool still runs on ${hostname()}.`,
      defaultHost: alias,
    };
  }

  /** The /proxy machines remote_bash reaches, by alias: those whose link carries more than model requests. */
  remoteExecAliases(): string[] {
    const aliases = new Set<string>();
    for (const alias of this.proxies.values()) {
      if (!this.links.get(alias)?.features.includes(PROVIDER_PROXY_LINK_ONLY_FEATURE)) aliases.add(alias);
    }
    return [...aliases].sort();
  }

  /** The link to a /proxy machine, whatever its state. */
  linkForAlias(alias: string): ProviderProxyLink | null {
    return this.links.get(alias) ?? null;
  }

  aliasFor(provider: string | undefined): string | null {
    if (provider === "gemini") return this.gemini?.alias ?? null;
    return isProxyableProvider(provider) ? this.isolated.get(provider)?.alias ?? this.proxies.get(provider) ?? null : null;
  }

  /** The link a proxied provider uses, whatever its state. */
  linkFor(provider: string | undefined): ProviderProxyLink | null {
    if (!isProxyableProvider(provider)) return null;
    const alias = this.proxies.get(provider);
    return alias ? this.links.get(alias) ?? null : null;
  }

  list(): ProviderProxyInfo[] {
    const result: ProviderProxyInfo[] = [...this.proxies].map(([provider, alias]) => {
      const link = this.links.get(alias);
      const remote = link?.remote[provider];
      const connected = link?.state === "connected";
      const message = !link ? undefined
        : !connected ? link.message
        : remote && !remote.loggedIn ? remote.error ?? `${alias} is not logged in to ${PROVIDER_LABELS[provider]}.`
        : undefined;
      return {
        provider,
        alias,
        state: link?.state ?? "disconnected",
        ...(message ? { message } : {}),
        ...(connected && link?.host ? { remoteHost: describeRemoteHost(link.host, alias) } : {}),
        ...(connected && remote ? { remoteLoggedIn: remote.loggedIn, remoteAccount: remote.authInfo?.email ?? null } : {}),
        ...(provider === "anthropic" ? this.creditInfo() : {}),
      };
    });
    for (const info of this.isolated.values()) result.push({ ...info });
    if (this.gemini) result.push({ ...this.gemini });
    return result;
  }

  private activateIsolated(provider: ProxyableProviderId, alias: string, state: ProviderProxyInfo["state"]): void {
    const info: ProviderProxyInfo = { provider, alias, untrusted: true, state };
    this.isolated.set(provider, info);
    setIsolatedRoute(provider, {
      alias,
      controller: new AbortController(),
      report: error => {
        if (this.isolated.get(provider) !== info) return;
        const state = error ? "disconnected" : "connected";
        if (info.state === state && info.message === (error ?? undefined)) return;
        info.state = state;
        info.message = error ?? undefined;
        this.notify();
      },
    });
  }

  private cancelProbe(provider: ProxyCommandProviderId): void {
    this.probes.get(provider)?.controller.abort();
    this.probes.delete(provider);
  }

  // A trusted link back to the same SSH host defeats remote-only execution.
  // Check pending switches as well, before either probe can open a bridge.
  private checkTrust(provider: ProxyCommandProviderId, alias: string, untrusted: boolean): void {
    const same = (name: string) => name.toLowerCase() === alias.toLowerCase();
    const conflict = (other: string, name: string, restricted: boolean) => {
      if (other !== provider && same(name) && restricted !== untrusted) {
        throw new Error(`Conflicting trust for ${alias}. Turn off /proxy ${other} before changing this host's trust.`);
      }
    };
    for (const info of this.list()) conflict(info.provider, info.alias, !!info.untrusted);
    for (const [other, check] of this.pending) conflict(other, check.alias, false);
    for (const [other, check] of this.probes) conflict(other, check.alias, check.untrusted);
  }

  /** Verify the candidate before replacing the live route. */
  async set(provider: string, alias: string, untrusted = false): Promise<string> {
    if (!isProxyCommandProvider(provider)) throw new Error(UNKNOWN_PROXY_PROVIDER);
    const aliasError = validateSshAlias(alias);
    if (aliasError) throw new Error(aliasError);
    this.checkTrust(provider, alias, untrusted);
    this.cancelProbe(provider);
    if (provider === "gemini" || untrusted) {
      if (provider !== "gemini") this.setPending(provider, null);
      const probe = { alias, untrusted, controller: new AbortController() };
      this.probes.set(provider, probe);
      try {
        if (provider === "gemini") await (this.options.probeGeminiProxy ?? probeGeminiProxy)(alias, !untrusted);
        else await (this.options.probeIsolated ?? probeIsolated)(alias, provider, probe.controller.signal);
        if (this.probes.get(provider) !== probe) throw new Error(`${PROVIDER_LABELS[provider]} proxy change superseded.`);
        this.checkTrust(provider, alias, untrusted);
        this.updateConfig(config => saveProviderProxy(config, provider, alias, untrusted));
        if (provider === "gemini") {
          this.gemini = { provider, alias, untrusted, state: "connected" };
          setGeminiProxy(alias, !untrusted);
        } else {
          const previous = this.proxies.get(provider);
          this.proxies.delete(provider);
          this.cancelChecks(provider);
          setProviderProxyRoute(provider, null);
          setProxiedUsage(provider, null);
          if (previous) {
            if (provider === "anthropic") this.links.get(previous)?.watchAccounts(false);
            this.retireIfUnused(previous);
          }
          this.activateIsolated(provider, alias, "connected");
        }
        // Do not leave a retiring trusted connection capable of client_bash.
        if (untrusted) for (const [name, link] of this.links) {
          if (name.toLowerCase() !== alias.toLowerCase()) continue;
          clearInterval(this.retiring.get(name));
          this.retiring.delete(name);
          this.links.delete(name);
          link.close("This SSH host is now untrusted.");
        }
      } finally {
        if (this.probes.get(provider) === probe) this.probes.delete(provider);
      }
      this.listeners.onRouteChange?.(provider);
      this.notify();
      const placement = untrusted
        ? "Untrusted: built-in tools and working directory are remote. No local tools or client_bash. The remote receives conversation content."
        : "Trusted: tools and files stay on this machine. The remote can request local tool calls.";
      return `${PROVIDER_LABELS[provider]} now goes through ${alias}. ${placement} Saved. Use /proxy ${provider} off to stop.`;
    }
    const label = PROVIDER_LABELS[provider];
    const previous = this.proxies.get(provider);

    const change = { alias, controller: new AbortController() };
    this.setPending(provider, change);
    const link = this.ensureLink(alias);
    const checkCurrent = () => {
      if (this.pending.get(provider) !== change) throw new Error(`${label} proxy change superseded.`);
    };
    let status: ProviderProxyRemoteStatus;
    try {
      await link.waitReady(SET_TIMEOUT_MS, change.controller.signal);
      checkCurrent();
      status = await link.status(provider, false, change.controller.signal);
      checkCurrent();
      if (!status.loggedIn) {
        throw new Error(`${alias} cannot serve ${label}: ${status.error ?? "it is not logged in."}`);
      }
      this.forwarder.start();
      this.updateConfig((config) => saveProviderProxy(config, provider, alias));
      this.isolated.delete(provider);
      setIsolatedRoute(provider, null);
      this.proxies.set(provider, alias);
    } catch (error) {
      // Superseding the switch may itself have closed a now-unused link.
      checkCurrent();
      throw error;
    } finally {
      if (this.pending.get(provider) === change) this.setPending(provider, null);
    }
    this.applyRoute(provider);
    setProxiedUsage(provider, status.usage);
    if (provider === "anthropic") link.watchAccounts();
    if (previous && previous !== alias) {
      this.cancelChecks(provider);
      if (provider === "anthropic") this.links.get(previous)?.watchAccounts(false);
      this.retireIfUnused(previous);
    }
    this.listeners.onRouteChange?.(provider);
    this.notify();
    const account = status.authInfo?.email ? `, account ${status.authInfo.email}` : "";
    log("info", `provider-proxy: ${provider} now goes through ${alias}`);
    return `${label} now goes through ${alias} (${describeRemoteHost(link.host, alias)}${account}). `
      + "Conversations, tools and files stay on this machine; only model requests use the remote login. "
      + `Saved for future daemon starts; /proxy ${provider} off to stop.`;
  }

  /** `/proxy <provider> off`. */
  off(provider: string): string {
    if (!isProxyCommandProvider(provider)) throw new Error(UNKNOWN_PROXY_PROVIDER);
    const label = PROVIDER_LABELS[provider];
    const alias = this.aliasFor(provider);
    // Clear a saved setting even when it was not running (e.g. an invalid alias).
    this.updateConfig((config) => saveProviderProxy(config, provider, null));
    this.cancelProbe(provider);
    if (provider === "gemini") {
      this.gemini = null;
      setGeminiProxy(null);
    } else {
      this.setPending(provider, null);
      this.isolated.delete(provider);
      setIsolatedRoute(provider, null);
    }
    if (!alias) return `${label} is not proxied.`;
    if (provider !== "gemini") {
      this.proxies.delete(provider);
      this.cancelChecks(provider);
      setProviderProxyRoute(provider, null);
      setProxiedUsage(provider, null);
      if (provider === "anthropic") this.links.get(alias)?.watchAccounts(false);
      this.retireIfUnused(alias);
    }
    this.listeners.onRouteChange?.(provider);
    this.notify();
    log("info", `provider-proxy: ${provider} no longer goes through ${alias}`);
    return `${label} no longer goes through ${alias}; it uses this machine's own login again.`;
  }

  /** Another provider can keep a superseded link connected through a route change. */
  private cancelChecks(provider: ProxyableProviderId): void {
    const previous = this.checks[provider];
    this.checks[provider] = new AbortController();
    previous.abort();
  }

  private async checkRoute<T>(
    provider: ProxyableProviderId, link: ProviderProxyLink, signal: AbortSignal | undefined,
    probe: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const route = this.checks[provider].signal;
    try {
      return await probe(signal ? AbortSignal.any([signal, route]) : route);
    } catch (error) {
      if (route.aborted) this.requireCurrent(provider, link);
      throw error;
    }
  }

  private requireCurrent(provider: ProxyableProviderId, link: ProviderProxyLink): void {
    if (this.linkFor(provider) !== link) {
      throw new ProviderProxyUnavailableError(`The ${PROVIDER_LABELS[provider]} proxy changed while waiting for ${link.alias}.`, false);
    }
    if (link.state !== "connected") throw new ProviderProxyUnavailableError(link.downMessage(), link.state === "connecting" || link.downTransient);
  }

  async ready(provider: ProxyableProviderId, signal?: AbortSignal): Promise<ProviderProxyRemoteStatus> {
    const alias = this.proxies.get(provider);
    const link = alias ? this.links.get(alias) : undefined;
    if (!alias || !link) throw new ProviderProxyUnavailableError(`${PROVIDER_LABELS[provider]} is not proxied.`);
    const fallback = provider === "anthropic" ? proxyDownCreditInMs() : null;
    const timeout = fallback === null ? READY_TIMEOUT_MS : Math.max(1, Math.min(fallback, READY_TIMEOUT_MS));
    await this.checkRoute(provider, link, signal, current => link.waitReady(timeout, current));
    this.requireCurrent(provider, link);
    let status = link.remote[provider];
    // A remote that was not logged in may have been since: ask again rather than trusting the hello.
    if (!status || !status.loggedIn) {
      status = await this.checkRoute(provider, link, signal, current => link.status(provider, false, current));
      this.requireCurrent(provider, link);
    }
    if (!status.loggedIn) {
      throw new AuthError(`${alias} cannot serve ${PROVIDER_LABELS[provider]} through /proxy: ${status.error ?? "it is not logged in."}`);
    }
    return status;
  }

  remoteStatus(provider: ProxyableProviderId): ProviderProxyRemoteStatus | null {
    return this.linkFor(provider)?.remote[provider] ?? null;
  }

  outage(provider: ProxyableProviderId): ProviderProxyOutage | null {
    const link = this.linkFor(provider);
    if (!link) return null;
    if (link.state !== "connected") {
      return { since: link.downSince ?? Date.now(), settled: !link.downTransient, reason: link.downMessage() };
    }
    const remote = link.remote[provider];
    if (!remote || remote.loggedIn) return null;
    // It may have logged in since: nothing else asks while turns go elsewhere.
    if (Date.now() - this.remoteCheckedAt >= (this.options.remoteRecheckMs ?? REMOTE_RECHECK_MS)) {
      this.remoteCheckedAt = Date.now();
      void link.status(provider).catch(() => {});
    }
    return { since: Date.now(), settled: true, reason: remote.error ?? `${link.alias} is not logged in to ${PROVIDER_LABELS[provider]}.` };
  }

  private creditInfo(): Pick<ProviderProxyInfo, "apiCredits"> {
    const info = proxyDownCreditInfo();
    return info ? { apiCredits: info } : {};
  }

  /**
   * The remote's Claude pool while Claude goes through /proxy and the remote
   * shares it (the last one received while the link is down), with the link's state.
   */
  remoteAccounts(): { pool: ProviderProxyRemoteAccounts; remote: ClaudeAccountsRemoteInfo } | null {
    const pool = this.linkFor("anthropic")?.remoteAccounts;
    const info = pool ? this.list().find(proxy => proxy.provider === "anthropic") : undefined;
    if (!pool || !info) return null;
    return {
      pool,
      remote: {
        alias: info.alias,
        host: info.remoteHost ?? null,
        state: info.state,
        ...(info.message ? { message: info.message } : {}),
        ...(info.apiCredits ? { apiCredits: info.apiCredits } : {}),
      },
    };
  }

  async refreshUsage(provider: ProxyableProviderId): Promise<UsageData | null> {
    const link = this.linkFor(provider);
    if (!link || link.state !== "connected") return getProxiedUsage(provider);
    await this.checkRoute(provider, link, undefined, signal => link.status(provider, true, signal));
    return getProxiedUsage(provider);
  }

  async consumeReset(provider: ProxyableProviderId): Promise<{ outcome: string; windowsReset: number; remainingResets?: number }> {
    const link = this.linkFor(provider);
    if (!link) throw new Error(`${PROVIDER_LABELS[provider]} is not proxied.`);
    const expected = link.remote[provider]?.accountScope;
    await this.checkRoute(provider, link, undefined, current => link.waitReady(READY_TIMEOUT_MS, current));
    this.requireCurrent(provider, link);
    if (expected && link.remote[provider]?.accountScope !== expected) {
      throw new Error(`The ${PROVIDER_LABELS[provider]} account changed on ${link.alias} while reconnecting. No reset was sent.`);
    }
    return link.consumeReset(provider);
  }

  private applyRoute(provider: ProxyableProviderId): void {
    const alias = this.proxies.get(provider);
    if (!alias) return;
    setProviderProxyRoute(provider, { provider, alias, baseUrl: this.forwarder.baseUrl(provider), token: this.forwarder.secret });
  }

  private setPending(provider: ProxyableProviderId, change: PendingSwitch | null): void {
    const previous = this.pending.get(provider);
    if (change) this.pending.set(provider, change);
    else this.pending.delete(provider);
    // A shared link will stay up, so closing the link cannot cancel this probe.
    previous?.controller.abort();
    if (!previous || previous.alias === change?.alias || previous.alias === this.proxies.get(provider)) return;
    if (provider === "anthropic") this.links.get(previous.alias)?.watchAccounts(false);
    this.retireIfUnused(previous.alias);
  }

  private ensureLink(alias: string): ProviderProxyLink {
    const retiring = this.retiring.get(alias);
    if (retiring) {
      clearInterval(retiring);
      this.retiring.delete(alias);
    }
    let link = this.links.get(alias);
    if (link) return link;
    link = new ProviderProxyLink(alias, {
      providers: () => {
        const providers = [...this.proxies].filter(([, value]) => value === alias).map(([provider]) => provider);
        for (const [provider, change] of this.pending) {
          if (change.alias === alias && !providers.includes(provider)) providers.push(provider);
        }
        return providers;
      },
      onAccounts: () => {
        if (this.proxies.get("anthropic") === alias) this.listeners.onAccountsChange?.();
      },
      onStatus: (provider, status, loginChanged) => {
        if (this.linkFor(provider) !== link) return;
        // A missing usage sample can keep the last response headers only
        // while the remote still serves the same login.
        if (loginChanged || status.usage) setProxiedUsage(provider, status.usage);
      },
      onChange: () => this.notify(),
      ...(this.options.spawnProcess ? { spawnProcess: this.options.spawnProcess } : {}),
      ...(this.options.reconnectDelaysMs ? { reconnectDelaysMs: this.options.reconnectDelaysMs } : {}),
      ...(this.options.helloTimeoutMs ? { helloTimeoutMs: this.options.helloTimeoutMs } : {}),
    });
    this.links.set(alias, link);
    return link;
  }

  private isAliasUsed(alias: string): boolean {
    return [...this.proxies.values()].includes(alias) || [...this.pending.values()].some(change => change.alias === alias);
  }

  /** Close a link no provider uses once its in-flight work ends, so toggling does not cut a running turn. */
  private retireIfUnused(alias: string): void {
    const link = this.links.get(alias);
    if (!link || this.isAliasUsed(alias) || this.retiring.has(alias)) return;
    const startedAt = Date.now();
    const closeWhenIdle = () => {
      if (this.isAliasUsed(alias)) {
        clearInterval(timer);
        this.retiring.delete(alias);
        return;
      }
      if (link.hasActiveWork && Date.now() - startedAt < RETIRE_GRACE_MS) return;
      clearInterval(timer);
      this.retiring.delete(alias);
      link.close();
      if (this.links.get(alias) === link) this.links.delete(alias);
      this.notify();
    };
    const timer = setInterval(closeWhenIdle, 1_000);
    timer.unref?.();
    this.retiring.set(alias, timer);
    closeWhenIdle();
  }

  /** Say so once an outage is long enough for the API-credit keys: the bars and /proxy follow. */
  private watchOutage(): void {
    if (this.outageTimer) clearTimeout(this.outageTimer);
    this.outageTimer = null;
    const afterMs = apiCreditConfig().proxyDownAfterMs;
    const outage = afterMs === null ? null : this.outage("anthropic");
    if (afterMs === null || !outage || outage.settled) return;
    const dueInMs = outage.since + afterMs - Date.now();
    if (dueInMs <= 0) return;
    this.outageTimer = setTimeout(() => this.notify(), dueInMs + 1);
    this.outageTimer.unref?.();
  }

  private notify(): void {
    this.watchOutage();
    this.listeners.onChange?.();
  }
}
