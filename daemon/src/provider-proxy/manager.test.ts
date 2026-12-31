import { afterEach, describe, expect, test } from "bun:test";
// First: reached later through another import, the registry is read before its tools are defined.
import { getConversationToolNames, getToolDefs } from "../tools/registry";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ExocortexConfig } from "@exocortex/shared/config";
import type { SshProcess } from "@exocortex/shared/ssh-transport";
import { REMOTE_HOST_NOTICE_KIND, type StoredMessage } from "../messages";
import { appendMessages, create } from "../conversations";
import { claudeProcessOptions } from "../providers/anthropic/cli";
import { requireSubscriptionAuth } from "../providers/anthropic/auth";
import { claudeSessionKey } from "../providers/anthropic/session";
import { createOpenAITurnSession } from "../providers/openai/api";
import { getCurrentAccountKey, getVerifiedSession } from "../providers/openai/auth";
import { CHATGPT_BASE_URL, OPENAI_CODEX_RESPONSES_URL, OPENAI_CODEX_RESPONSES_WS_URL } from "../providers/openai/constants";
import { hostToolDefs } from "../providers/anthropic/host-tools";
import { exocortexToolName, isClaudeCodeHostTool } from "../tools/claude-code";
import { remoteBash } from "../tools/remote-bash";
import { pendingTurnNotices, turnNoticeMessages, type TurnNotice } from "../turn-notices";
import { geminiProxyAlias, geminiProxyTrusted, reportGeminiProxy } from "../providers/gemini/transport";
import { isProxyableProvider } from "@exocortex/shared/provider-proxy";
import { getAuthInfo, hasConfiguredCredentials } from "../auth";
import { consumeUsageReset, getLastUsage, handleUsageHeaders, refreshUsage } from "../usage";
import { getProviderAdapter } from "../providers/catalog";
import { configuredProviderProxies, ProviderProxyManager, setActiveProviderProxyManager } from "./manager";
import { isolatedRoute, remoteToolsAlias, proxiedProviderUrl, providerProxyRoute, resetProviderProxyRoutesForTest } from "./route";
import { fakeSsh, loggedIn, stubAuth } from "./testing";
import { runWithProxyLinkWait } from "../proxy-link-wait";
import { RetryableStreamAbortController } from "../watchdog-retry";

const managers: ProviderProxyManager[] = [];
const dirs: string[] = [];

function makeManager(spawnProcess: (alias: string) => SshProcess, config: ExocortexConfig = {}, probeGeminiProxy?: (alias: string) => Promise<void>, probeIsolated?: (alias: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "exocortex-proxy-manager-"));
  dirs.push(dir);
  const store = { config };
  const changes: string[] = [];
  const manager = new ProviderProxyManager({
    spawnProcess,
    probeGeminiProxy,
    probeIsolated,
    readConfig: () => structuredClone(store.config),
    updateConfig: (mutator) => { const next = structuredClone(store.config); mutator(next); store.config = next; },
    forwarderStateFile: join(dir, "forwarder.json"),
    reconnectDelaysMs: [20],
    helloTimeoutMs: 2_000,
    onChange: () => changes.push("change"),
    onRouteChange: (provider) => changes.push(`route:${provider}`),
  });
  managers.push(manager);
  setActiveProviderProxyManager(manager);
  manager.start();
  return { manager, store, changes, stateFile: join(dir, "forwarder.json") };
}

function unreachable(): SshProcess {
  const emitter = new EventEmitter();
  const process = Object.assign(emitter, { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true }) as unknown as SshProcess;
  setTimeout(() => {
    (process.stderr as PassThrough).write("ssh: Could not resolve hostname nowhere\n");
    emitter.emit("close", 255, null);
  }, 5);
  return process;
}

const told = (...notices: TurnNotice[]): StoredMessage[] => turnNoticeMessages(notices, "model", 1);

afterEach(() => {
  for (const manager of managers.splice(0)) manager.stop();
  setActiveProviderProxyManager(null);
  resetProviderProxyRoutesForTest();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("/proxy manager", () => {
  test("set verifies the remote, persists the alias and routes the provider through the forwarder", async () => {
    const { manager, store, changes } = makeManager(fakeSsh({ deps: { auth: stubAuth() } }).spawn);
    const message = await manager.set("anthropic", "whale");
    expect(message).toContain("Anthropic now goes through whale");
    expect(message).toContain("Conversations, tools and files stay on this machine");
    expect(store.config.providers).toEqual({ anthropic: { proxy: { ssh: "whale" } } });
    const route = providerProxyRoute("anthropic");
    expect(route?.alias).toBe("whale");
    expect(route?.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/anthropic$/);
    expect(route?.token.length).toBeGreaterThanOrEqual(32);
    expect(manager.list()).toEqual([expect.objectContaining({ provider: "anthropic", alias: "whale", state: "connected", remoteLoggedIn: true })]);
    expect(changes).toContain("route:anthropic");
    expect(providerProxyRoute("openai")).toBeNull();
  });

  test("set fails clearly and saves nothing when the alias is unreachable", async () => {
    const { manager, store } = makeManager(unreachable);
    await expect(manager.set("openai", "nowhere")).rejects.toThrow(/Could not reach the Exocortex daemon on nowhere over SSH.*Could not resolve hostname nowhere/);
    expect(store.config.providers).toBeUndefined();
    expect(providerProxyRoute("openai")).toBeNull();
    expect(manager.list()).toEqual([]);
  });

  test("set fails when the remote is too old or not logged in", async () => {
    const old = makeManager(fakeSsh({ outdated: true }).spawn);
    await expect(old.manager.set("openai", "whale")).rejects.toThrow("does not support /proxy; update Exocortex there");
    old.manager.stop();

    const loggedOut = makeManager(fakeSsh({ deps: { auth: stubAuth({ status: async () => ({ loggedIn: false, error: "Claude Code is not signed in.", authInfo: null, accountScope: null, usage: null }) }) } }).spawn);
    await expect(loggedOut.manager.set("anthropic", "whale")).rejects.toThrow("whale cannot serve Anthropic: Claude Code is not signed in.");
    expect(loggedOut.store.config.providers).toBeUndefined();
  });

  test("validates the provider and alias", async () => {
    const { manager } = makeManager(fakeSsh({ deps: { auth: stubAuth() } }).spawn);
    await expect(manager.set("deepseek", "whale")).rejects.toThrow("Supported /proxy providers are openai, anthropic, gemini.");
    await expect(manager.set("openai", "-oProxyCommand=evil")).rejects.toThrow("SSH alias may contain only");
  });

  test("off removes the route and the saved setting", async () => {
    const { manager, store } = makeManager(fakeSsh({ deps: { auth: stubAuth() } }).spawn);
    await manager.set("openai", "whale");
    expect(manager.off("openai")).toBe("OpenAI no longer goes through whale; it uses this machine's own login again.");
    expect(store.config.providers).toBeUndefined();
    expect(providerProxyRoute("openai")).toBeNull();
    expect(manager.off("openai")).toBe("OpenAI is not proxied.");
  });

  test("off supersedes an in-flight switch and keeps the route disabled", async () => {
    const { manager, store } = makeManager(fakeSsh({ deps: { auth: stubAuth() } }).spawn);
    await manager.set("openai", "old");
    const pending = manager.set("openai", "next");
    manager.off("openai");
    await expect(pending).rejects.toThrow("superseded");
    expect(manager.aliasFor("openai")).toBeNull();
    expect(store.config.providers).toBeUndefined();
    expect(manager.linkForAlias("next")).toBeNull();
  });

  test.each(["stop", "switch"] as const)("a %s does not wait for a stalled login check on a shared link", async action => {
    const checking = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let hold = false;
    const ssh = fakeSsh({ deps: { auth: stubAuth({ async status(provider) {
      if (hold && provider === "anthropic") {
        checking.resolve();
        await release.promise;
        return { ...loggedIn, loggedIn: false };
      }
      return loggedIn;
    } }) } });
    const { manager } = makeManager(ssh.spawn);
    await manager.set("openai", "box");
    if (action === "stop") {
      await manager.set("anthropic", "box");
      manager.linkFor("anthropic")!.remote.anthropic = { ...loggedIn, loggedIn: false };
    }
    const controller = new AbortController();
    hold = true;
    const result = (action === "stop"
      ? requireSubscriptionAuth(controller.signal)
      : manager.set("anthropic", "box")).then(() => "accepted", error => error.message);
    try {
      await checking.promise;
      if (action === "stop") controller.abort();
      else manager.off("anthropic");
      const outcome = await Promise.race([result, new Promise(resolve => setImmediate(() => resolve("waiting")))]);
      expect(outcome).toMatch(action === "stop" ? /Aborted/ : /superseded/);
      expect(await manager.ready("openai")).toEqual(loggedIn);
    } finally {
      release.resolve();
      await result;
    }
  });

  test("a slow probe cannot overwrite a later switch", async () => {
    const slow = Promise.withResolvers<void>();
    const first = fakeSsh({ deps: { auth: stubAuth({ status: async () => { await slow.promise; return loggedIn; } }) } });
    const second = fakeSsh({ deps: { auth: stubAuth() } });
    const { manager, store } = makeManager(alias => alias === "old" ? first.spawn() : second.spawn());
    const pending = expect(manager.set("anthropic", "old")).rejects.toThrow("superseded");
    await manager.set("anthropic", "next");
    slow.resolve();
    await pending;
    expect(store.config.providers).toEqual({ anthropic: { proxy: { ssh: "next" } } });
    expect(manager.linkForAlias("old")).toBeNull();
  });

  test("one failed probe leaves another provider checking the same alias connected", async () => {
    const ssh = fakeSsh({ deps: { auth: stubAuth({ status: async provider => ({ ...loggedIn, loggedIn: provider === "openai" }) }) } });
    const { manager } = makeManager(ssh.spawn);
    const [claude, openai] = await Promise.allSettled([manager.set("anthropic", "box"), manager.set("openai", "box")]);
    expect(claude.status).toBe("rejected");
    expect(openai.status).toBe("fulfilled");
    expect(manager.linkFor("openai")?.state).toBe("connected");
  });

  test("a shared link reconnects only for providers still using it", async () => {
    const ssh = fakeSsh({ deps: { auth: stubAuth() } });
    const { manager } = makeManager(ssh.spawn);
    await manager.set("anthropic", "box");
    await manager.set("openai", "box");
    manager.off("anthropic");
    ssh.spawned[0].kill();
    await manager.ready("openai");
    expect(ssh.spawned[1].commands.find(command => command.type === "provider_proxy_hello")?.providers).toEqual(["openai"]);
    expect(ssh.spawned[1].commands.some(command => command.type === "provider_proxy_accounts")).toBe(false);
  });

  test("turning OpenAI off during shared reconnect cancels a pending usage reset", async () => {
    const ignoredCommands: string[] = [];
    const ssh = fakeSsh({ deps: { auth: stubAuth() }, ignoredCommands });
    const { manager } = makeManager(ssh.spawn);
    await manager.set("anthropic", "box");
    await manager.set("openai", "box");
    ignoredCommands.push("provider_proxy_hello");
    ssh.spawned[0].kill();
    const reset = manager.consumeReset("openai").then(() => "sent", error => error.message);
    manager.off("openai");
    expect(await Promise.race([reset, new Promise(resolve => setImmediate(() => resolve("waiting")))])).toMatch(/changed/);
    expect(ssh.spawned[1].commands.some(command => command.type === "provider_proxy_consume_reset")).toBe(false);
    ignoredCommands.length = 0;
    ssh.spawned[1].kill();
    expect(await manager.ready("anthropic")).toEqual(loggedIn);
  });

  test("a reset queued during SSH reconnect stays with the account the user saw", async () => {
    let accountScope = "first";
    const redeemed: string[] = [];
    const ssh = fakeSsh({ deps: { auth: stubAuth({
      async status() { return { ...loggedIn, accountScope }; },
      async consumeReset() {
        redeemed.push(accountScope);
        return { outcome: "reset", windowsReset: 1 };
      },
    }) } });
    const { manager } = makeManager(ssh.spawn);
    await manager.set("openai", "box");
    ssh.spawned[0].kill();
    accountScope = "second";
    const result = await manager.consumeReset("openai").then(() => null, error => error.message);
    expect(redeemed).toEqual([]);
    expect(result).toMatch(/account changed/i);
    expect(await manager.consumeReset("openai")).toMatchObject({ outcome: "reset" });
    expect(redeemed).toEqual(["second"]);
  });

  test("a proxy reset carries the displayed account through SSH to the remote", async () => {
    const scopes: Array<string | undefined> = [];
    const ssh = fakeSsh({ deps: { auth: stubAuth({
      async consumeReset(_provider, expectedAccountScope) {
        scopes.push(expectedAccountScope);
        return { outcome: "reset", windowsReset: 1 };
      },
    }) } });
    const { manager } = makeManager(ssh.spawn);
    await manager.set("openai", "box");
    await manager.consumeReset("openai");
    expect(scopes).toEqual([loggedIn.accountScope!]);
  });

  test("a confirmed reset does not wait for a stalled usage refresh after leaving a shared proxy", async () => {
    const checking = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const ssh = fakeSsh({ deps: { auth: stubAuth({ async status(provider, options) {
      if (provider === "openai" && options?.refreshUsage) {
        checking.resolve();
        await release.promise;
      }
      return loggedIn;
    } }) } });
    const { manager } = makeManager(ssh.spawn);
    await manager.set("anthropic", "box");
    await manager.set("openai", "box");
    const reset = consumeUsageReset("openai");
    try {
      await checking.promise;
      manager.off("openai");
      expect(await Promise.race([reset, new Promise(resolve => setImmediate(() => resolve("waiting")))])).toEqual({
        outcome: "reset", windowsReset: 1,
      });
      expect(await manager.ready("anthropic")).toEqual(loggedIn);
    } finally {
      release.resolve();
      await reset;
    }
  });

  test.each(["off", "switch"])("retiring a link keeps a sent reset without refreshing a replacement (%s)", async action => {
    const sent = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const ssh = fakeSsh({ deps: { auth: stubAuth({ consumeReset: async () => {
      sent.resolve();
      await release.promise;
      return { outcome: "reset", windowsReset: 1 };
    } }) } });
    const { manager } = makeManager(ssh.spawn);
    await manager.set("openai", "box");
    const reset = consumeUsageReset("openai");
    await sent.promise;
    if (action === "off") manager.off("openai");
    else await manager.set("openai", "next");
    release.resolve();
    await expect(reset).resolves.toEqual({ outcome: "reset", windowsReset: 1 });
    expect(ssh.spawned[0].commands.filter(command => command.type === "provider_proxy_consume_reset")).toHaveLength(1);
    expect(ssh.spawned[1]?.commands.some(command => command.refreshUsage)).toBeFalsy();
  });

  test("retiring a link lets an already running remote_bash return its output", async () => {
    const ssh = fakeSsh({ deps: { auth: stubAuth() }, ignoredCommands: ["provider_proxy_exec"] });
    const { manager } = makeManager(ssh.spawn);
    await manager.set("openai", "box");
    const link = manager.linkFor("openai")!;
    const pending = link.exec({ command: "fixture", timeoutMs: 10_000 });
    const remote = ssh.spawned[0];
    await new Promise<void>(resolve => setImmediate(resolve));
    const execId = remote.commands.find(command => command.type === "provider_proxy_exec")?.execId;
    expect(execId).toBeString();
    manager.off("openai");
    expect(manager.remoteExecAliases()).toEqual([]);
    (remote.process.stdout as PassThrough).write(JSON.stringify({
      type: "provider_proxy_exec_result", execId, output: "finished", exitCode: 0,
    }) + "\n");
    expect(await pending).toMatchObject({ output: "finished", exitCode: 0 });
    expect(link.hasActiveWork).toBe(false);
  });

  async function stallOpenAILoginCheck() {
    const checking = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let hold = false;
    const ssh = fakeSsh({ deps: { auth: stubAuth({ async status() {
      if (hold) {
        checking.resolve();
        await release.promise;
      }
      return loggedIn;
    } }) } });
    const { manager } = makeManager(ssh.spawn);
    await manager.set("openai", "box");
    const link = manager.linkFor("openai")!;
    link.remote.openai = { ...loggedIn, loggedIn: false };
    hold = true;
    return { manager, link, ssh, checking, release, allowNewChecks() { hold = false; } };
  }

  test("Stop interrupts OpenAI session verification on a stalled proxy without disrupting other turns", async () => {
    const { manager, ssh, checking, release, allowNewChecks } = await stallOpenAILoginCheck();
    const controller = new AbortController();
    const turn = createOpenAITurnSession();
    const result = turn.getVerifiedRequestSession({ onText() {}, onThinking() {} }, controller.signal)
      .then(() => "accepted", error => error.name);
    try {
      await checking.promise;
      controller.abort();
      expect(await Promise.race([result, new Promise(resolve => setImmediate(() => resolve("waiting")))])).toBe("AbortError");
      allowNewChecks();
      expect(await manager.ready("openai")).toEqual(loggedIn);
      expect(ssh.spawned).toHaveLength(1);
    } finally {
      release.resolve();
      await result;
      turn.destroy();
    }
  });

  test("a drop while rechecking a remote login lets the turn resume on the next connection", async () => {
    const { link, ssh, checking, release, allowNewChecks } = await stallOpenAILoginCheck();
    const waits: string[] = [];
    const session = runWithProxyLinkWait(new RetryableStreamAbortController(), () => getVerifiedSession(), {
      alias: () => link.alias, connect: signal => link.waitReady(2_000, signal),
    }, { start: alias => waits.push(alias), end: () => waits.push("end") }, { delaysMs: [1], budgetMs: 2_000 });
    try {
      await checking.promise;
      allowNewChecks();
      ssh.spawned[0].kill();
      expect((await session).accountKey).toBe("proxy:" + loggedIn.accountScope);
      expect(waits).toEqual(["box", "end"]);
      expect(ssh.spawned).toHaveLength(2);
    } finally {
      release.resolve();
    }
  });

  test("a disconnect while obtaining a session invalidates even a cached login", async () => {
    const ssh = fakeSsh({ deps: { auth: stubAuth() } });
    const { manager } = makeManager(ssh.spawn);
    await manager.set("openai", "box");
    const session = getVerifiedSession();
    ssh.spawned[0].kill();
    await expect(session).rejects.toThrow(/connection to box was lost/);
  });

  test.each(["off", "switch"])("a %s releases a delayed session check on a shared proxy", async action => {
    const checking = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let hold = false;
    const ssh = fakeSsh({ deps: { auth: stubAuth({ status: async provider => {
      if (hold && provider === "openai") {
        checking.resolve();
        await release.promise;
      }
      return loggedIn;
    } }) } });
    const { manager } = makeManager(ssh.spawn);
    await manager.set("anthropic", "box");
    await manager.set("openai", "box");
    manager.linkFor("openai")!.remote.openai = { ...loggedIn, loggedIn: false };
    hold = true;
    const session = getVerifiedSession().then(() => "accepted", error => error.message);
    try {
      await checking.promise;
      hold = false;
      if (action === "off") manager.off("openai");
      else await manager.set("openai", "next");
      // The link remains in service for Claude. Its login probe can stall for a minute.
      expect(await Promise.race([session, new Promise(resolve => setImmediate(() => resolve("waiting")))])).toMatch(/changed/);
      expect(await manager.ready("anthropic")).toEqual(loggedIn);
    } finally {
      release.resolve();
      await session;
    }
  });

  test("a saved proxy is routed at start, before its link is up, so it never falls back to the direct API", async () => {
    const ssh = fakeSsh({ deps: { auth: stubAuth() } });
    const config: ExocortexConfig = { providers: { openai: { proxy: { ssh: "whale" } } as never, anthropic: { proxy: { ssh: "bad alias!" } } as never } };
    expect([...configuredProviderProxies(config)]).toEqual([["openai", "whale"]]);
    const { manager } = makeManager(ssh.spawn, config);
    expect(providerProxyRoute("openai")?.alias).toBe("whale");
    expect(await manager.ready("openai")).toEqual(loggedIn);
  });

  test("ready() rejects with the reason a remote cannot serve the provider", async () => {
    let signedIn = true;
    const { manager } = makeManager(fakeSsh({ deps: { auth: stubAuth({ status: async () => signedIn ? loggedIn : { loggedIn: false, error: "OpenAI is not logged in on this machine.", authInfo: null, accountScope: null, usage: null } }) } }).spawn);
    await manager.set("openai", "whale");
    signedIn = false;
    manager.linkFor("openai")!.remote.openai = { ...loggedIn, loggedIn: false };
    await expect(manager.ready("openai")).rejects.toThrow("whale cannot serve OpenAI through /proxy: OpenAI is not logged in on this machine.");
  });
});

describe("/proxy gemini", () => {
  const noLink = (): never => { throw new Error("unexpected daemon link"); };

  test("validates before persisting, preserves the previous route on failure, and restores local tools on off", async () => {
    const probes: string[] = [];
    const { manager, changes, store, stateFile } = makeManager(noLink, { providers: { gemini: { binary: "/local/agy" } } }, async alias => {
      probes.push(alias);
      if (alias === "bad") throw new Error("agy not signed in");
    });
    await expect(manager.set("gemini", "-oProxyCommand=x")).rejects.toThrow("SSH alias may contain only");
    expect(await manager.set("gemini", "box", true)).toContain("built-in tools and working directory are remote");
    await expect(manager.set("gemini", "bad")).rejects.toThrow("agy not signed in");
    expect(probes).toEqual(["box", "bad"]);
    expect(store.config.providers?.gemini).toEqual({ binary: "/local/agy", proxy: { ssh: "box", untrusted: true } });
    expect(manager.list()).toEqual([{ provider: "gemini", alias: "box", untrusted: true, state: "connected" }]);
    expect(geminiProxyAlias()).toBe("box");
    expect(hasConfiguredCredentials("gemini")).toBe(true);
    expect(getAuthInfo("gemini")).toMatchObject({ source: "proxy:box", configured: true, subscriptionType: null });
    expect(getConversationToolNames("gemini")).toEqual([]);
    expect(isProxyableProvider("gemini")).toBe(false);
    expect(providerProxyRoute("gemini")).toBeNull();
    expect(manager.remoteExecAliases()).toEqual([]);
    expect(existsSync(stateFile)).toBe(false);
    const notice = pendingTurnNotices({ id: "gemini", messages: [], provider: "gemini" });
    expect(notice).toEqual([{ kind: REMOTE_HOST_NOTICE_KIND, text: expect.stringContaining("working directory are on box") }]);
    expect(manager.off("gemini")).toContain("no longer goes through box");
    expect(geminiProxyAlias()).toBeNull();
    expect(getConversationToolNames("gemini")).toContain("send_user_message");
    expect(store.config.providers?.gemini).toEqual({ binary: "/local/agy" });
    expect(changes.filter(entry => entry.startsWith("route:"))).toEqual(["route:gemini", "route:gemini"]);
  });

  test("startup restores the route without a daemon or forwarder and follows SSH outcomes", () => {
    const { manager, stateFile, changes } = makeManager(noLink, { providers: { gemini: { proxy: { ssh: "box" } } } });
    expect(geminiProxyAlias()).toBe("box");
    expect(geminiProxyTrusted()).toBe(false);
    expect(existsSync(stateFile)).toBe(false);
    expect(manager.list()[0]?.state).toBe("connecting");
    reportGeminiProxy("old", "stale");
    reportGeminiProxy("box", "SSH failed");
    expect(manager.list()[0]).toMatchObject({ state: "disconnected", message: "SSH failed" });
    reportGeminiProxy("box", null);
    expect(manager.list()[0]).toEqual({ provider: "gemini", alias: "box", untrusted: true, state: "connected" });
    expect(changes).toEqual(["change", "change"]);
    manager.stop();
    expect(geminiProxyAlias()).toBeNull();
  });

  test("sharing an alias with an HTTP provider gives Gemini no daemon link or remote_bash", async () => {
    const { manager } = makeManager(fakeSsh({ deps: { auth: stubAuth() } }).spawn, {}, async () => {});
    await manager.set("openai", "box");
    await manager.set("gemini", "box");
    expect(manager.linkFor("gemini")).toBeNull();
    expect(manager.linkFor("openai")).not.toBeNull();
    expect(getConversationToolNames("gemini")).not.toContain("remote_bash");
    manager.off("openai");
    expect(manager.remoteExecAliases()).toEqual([]);
    expect(manager.aliasFor("gemini")).toBe("box");
  });

  test("off supersedes a pending probe", async () => {
    const { manager, store } = makeManager(noLink, {}, async () => {});
    const pending = manager.set("gemini", "box");
    manager.off("gemini");
    await expect(pending).rejects.toThrow("superseded");
    expect(store.config.providers).toBeUndefined();
    expect(geminiProxyAlias()).toBeNull();
  });
});

describe("provider wiring under /proxy", () => {
  test("Claude Code talks to the forwarder with its secret, and toggling needs a new process", async () => {
    const before = claudeProcessOptions("/tmp").env ?? {};
    expect(before.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(before.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    const { manager } = makeManager(fakeSsh({ deps: { auth: stubAuth() } }).spawn);
    await manager.set("anthropic", "whale");
    const route = providerProxyRoute("anthropic")!;
    const env = claudeProcessOptions("/tmp").env ?? {};
    expect(env.ANTHROPIC_BASE_URL).toBe(route.baseUrl);
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(route.token);
    expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe("1");
    expect(claudeSessionKey("m", "high", "/tmp", "whale")).not.toBe(claudeSessionKey("m", "high", "/tmp"));
    expect(claudeSessionKey("m", "high", "/tmp", null)).toBe(JSON.stringify(["m", "high", "/tmp"]));
    expect(await requireSubscriptionAuth()).toMatchObject({ loggedIn: true, authMethod: "claude.ai" });
  });

  test("OpenAI requests go to the forwarder with its secret instead of a local login", async () => {
    expect(proxiedProviderUrl("openai", OPENAI_CODEX_RESPONSES_URL, CHATGPT_BASE_URL)).toBe(OPENAI_CODEX_RESPONSES_URL);
    const { manager } = makeManager(fakeSsh({ deps: { auth: stubAuth() } }).spawn);
    await manager.set("openai", "whale");
    const route = providerProxyRoute("openai")!;
    expect(proxiedProviderUrl("openai", OPENAI_CODEX_RESPONSES_URL, CHATGPT_BASE_URL)).toBe(`${route.baseUrl}/backend-api/codex/responses`);
    expect(proxiedProviderUrl("openai", OPENAI_CODEX_RESPONSES_WS_URL, CHATGPT_BASE_URL)).toBe(`${route.baseUrl.replace(/^http/, "ws")}/backend-api/codex/responses`);
    expect(proxiedProviderUrl("openai", "https://auth.openai.com/oauth/token", CHATGPT_BASE_URL)).toBe("https://auth.openai.com/oauth/token");
    const session = await getVerifiedSession();
    expect(session).toEqual({ kind: "chatgpt", accessToken: route.token, accountId: null, accountKey: "proxy:sha256:remote" });
    expect(getCurrentAccountKey()).toBe("proxy:sha256:remote");
    expect(hasConfiguredCredentials("openai")).toBe(true);
    expect(getAuthInfo("openai")).toMatchObject({ configured: true, authenticated: true, source: "proxy:whale" });
  });

  test.each([false, true])("a local usage refresh cannot replace a proxy reading after switching routes (untrusted=%s)", async untrusted => {
    const { manager } = makeManager(fakeSsh({ deps: { auth: stubAuth() } }).spawn, {}, undefined, async () => {});
    const adapter = getProviderAdapter("openai").usage;
    const original = adapter.refreshRemoteUsage;
    const pending = Promise.withResolvers<typeof loggedIn.usage>();
    const updates: Array<number | null> = [];
    try {
      adapter.refreshRemoteUsage = () => pending.promise;
      const record = (usage: typeof loggedIn.usage) => updates.push(usage?.fiveHour?.utilization ?? null);
      refreshUsage("openai", record);
      await manager.set("openai", "box", untrusted);
      record(getLastUsage("openai"));
      pending.resolve({ fiveHour: { utilization: 91, resetsAt: null }, sevenDay: null });
      await pending.promise;
      expect(updates.at(-1)).toBe(untrusted ? null : 12);
    } finally {
      adapter.refreshRemoteUsage = original;
    }
  });

  test("a remote logout clears the previous account's usage and a new login publishes its own", async () => {
    let status = loggedIn;
    const ssh = fakeSsh({ deps: { auth: stubAuth({ status: async () => status }) } });
    const { manager, changes } = makeManager(ssh.spawn);
    await manager.set("openai", "box");
    changes.length = 0;
    status = { ...loggedIn, usage: null };
    expect(await manager.refreshUsage("openai")).toEqual(loggedIn.usage);
    status = { loggedIn: false, authInfo: null, accountScope: null, usage: null };
    expect(await manager.refreshUsage("openai")).toBeNull();
    expect(getLastUsage("openai")).toBeNull();
    expect(changes).toEqual(["change"]);

    status = { ...loggedIn, accountScope: "second", usage: { fiveHour: { utilization: 45, resetsAt: null }, sevenDay: null } };
    expect(await manager.ready("openai")).toEqual(status);
    expect(getLastUsage("openai")?.fiveHour?.utilization).toBe(45);
    expect(changes).toEqual(["change", "change"]);
  });

  test("a new remote account without usage cannot inherit the last one's bars on reconnect", async () => {
    let status = loggedIn;
    const ssh = fakeSsh({ deps: { auth: stubAuth({ status: async () => status }) } });
    const { manager } = makeManager(ssh.spawn);
    await manager.set("openai", "box");
    expect(getLastUsage("openai")?.fiveHour?.utilization).toBe(12);
    status = { ...loggedIn, accountScope: "second", usage: null };
    ssh.spawned[0].kill();
    expect(await manager.ready("openai")).toEqual(status);
    expect(getLastUsage("openai")).toBeNull();
  });

  test("usage shown for a proxied provider is the remote account's", async () => {
    const { manager } = makeManager(fakeSsh({ deps: { auth: stubAuth() } }).spawn);
    await manager.set("openai", "whale");
    expect(getLastUsage("openai")?.fiveHour?.utilization).toBe(12);
    const updates: number[] = [];
    handleUsageHeaders("openai", new Headers({
      "x-exocortex-openai-account-key": "proxy:sha256:remote",
      "x-codex-primary-used-percent": "64",
      "x-codex-primary-window-minutes": "300",
    }), usage => updates.push(usage.fiveHour?.utilization ?? -1));
    expect(updates).toEqual([64]);
    expect(getLastUsage("openai")?.fiveHour?.utilization).toBe(64);
  });
});

describe("remote_bash", () => {
  test("is offered only to conversations whose provider goes through /proxy", async () => {
    expect(getConversationToolNames("anthropic")).not.toContain("remote_bash");
    expect(getConversationToolNames("openai")).not.toContain("remote_bash");
    expect(getToolDefs().map(tool => tool.name)).not.toContain("remote_bash");
    const { manager } = makeManager(fakeSsh({ deps: { auth: stubAuth() } }).spawn);
    await manager.set("anthropic", "whale");
    expect(getConversationToolNames("anthropic")).toContain("remote_bash");
    expect(getConversationToolNames("openai")).not.toContain("remote_bash");
    const defs = getToolDefs(getConversationToolNames("anthropic"), undefined, "anthropic");
    const def = defs.find(tool => tool.name === "remote_bash");
    expect(def?.description).toContain("Run a shell command on whale, the machine this conversation's model is proxied through with /proxy");
    manager.off("anthropic");
    expect(getConversationToolNames("anthropic")).not.toContain("remote_bash");
  });

  test("reaches Claude Code as mcp__exocortex__remote_bash", async () => {
    const { manager } = makeManager(fakeSsh({ deps: { auth: stubAuth() } }).spawn);
    await manager.set("anthropic", "whale");
    expect(isClaudeCodeHostTool("remote_bash")).toBe(true);
    expect(exocortexToolName("mcp__exocortex__remote_bash")).toBe("remote_bash");
    const hosted = hostToolDefs(getToolDefs(getConversationToolNames("anthropic"), undefined, "anthropic")).map(def => def.name);
    expect(hosted).toContain("remote_bash");
    expect(hostToolDefs(getToolDefs(getConversationToolNames("openai"), undefined, "openai")).map(def => def.name)).not.toContain("remote_bash");
  });

  test("runs on the proxy's machine, and fails clearly when not proxied or the link is down", async () => {
    const ssh = fakeSsh({ deps: { auth: stubAuth() } });
    const { manager } = makeManager(ssh.spawn);
    const notProxied = await remoteBash.execute({ command: "echo hi" }, { provider: "openai" });
    expect(notProxied).toMatchObject({ isError: true, output: "Error: remote_bash works only while this conversation's provider goes through /proxy." });
    await manager.set("openai", "whale");
    const ran = await remoteBash.execute({ command: "echo remote; exit 3", host: "whale" }, { provider: "openai" });
    expect(ran.output).toContain("remote");
    expect(ran.output).toContain("(exit code 3)");
    expect(ran.isError).toBe(true);
    const timedOut = await remoteBash.execute({ command: "sleep 5", timeout_seconds: 0.2, host: "whale" }, { provider: "openai" });
    expect(timedOut.output).toMatch(/^Error: command timed out after 0.2s on whale \(/);
    ssh.spawned[0].kill();
    const down = await remoteBash.execute({ command: "echo hi", host: "whale" }, { provider: "openai" });
    expect(down.isError).toBe(true);
    expect(down.output).toMatch(/^Error: (The SSH connection to whale was lost|Still connecting to whale)/);
  });

  test("its availability is announced to the model and withdrawn when the proxy is turned off", async () => {
    const conv = (messages: StoredMessage[] = [], provider = "anthropic") => ({ id: "c1", provider, messages, subagentPolicy: null, goal: null });
    expect(pendingTurnNotices(conv())).toEqual([]);
    const { manager } = makeManager(fakeSsh({ deps: { auth: stubAuth() } }).spawn);
    await manager.set("anthropic", "whale");
    const [announced] = pendingTurnNotices(conv());
    expect(announced.kind).toBe(REMOTE_HOST_NOTICE_KIND);
    expect(announced.text).toContain("runs through /proxy on whale");
    expect(announced.text).toContain("remote_bash runs commands on whale via /proxy; host may be left out while it is the only /proxy machine.");
    expect(announced.metadata).toEqual({ defaultHost: "whale" });
    expect(pendingTurnNotices(conv(told(announced)))).toEqual([]);
    // Subagents are told like their parents.
    expect(pendingTurnNotices({ ...conv(), subagentPolicy: { parentConversationId: "p", allowEdits: false, parentSystemInstructions: "" } })).toEqual([announced]);
    // Switching the conversation to a provider that is not proxied withdraws it.
    expect(pendingTurnNotices(conv(told(announced), "openai"))[0].text).toContain("remote_bash is no longer available");
    manager.off("anthropic");
    const [withdrawn] = pendingTurnNotices(conv(told(announced)));
    expect(withdrawn.text).toContain("remote_bash is no longer available");
    expect(pendingTurnNotices(conv(told(announced, withdrawn)))).toEqual([]);
  });

  test("host names the /proxy machine; it is required while several are set up, and left out only for the one announced", async () => {
    const ssh = fakeSsh({ deps: { auth: stubAuth() } });
    const { manager } = makeManager(ssh.spawn);
    await manager.set("anthropic", "whale");
    const convId = `remote-${process.pid}-${Date.now()}`;
    create(convId, "anthropic", "claude-opus-5-5", convId);
    const execsOn = (index: number) => ssh.spawned[index]?.commands.filter(command => command.type === "provider_proxy_exec").length ?? 0;
    const run = (input: Record<string, unknown>) => remoteBash.execute({ command: "true", ...input }, { provider: "anthropic", conversationId: convId });

    // Not told yet: nothing runs without host.
    expect((await run({})).output).toBe('Error: Nothing was run: host is needed, as this conversation was not told remote_bash runs on whale. Pass host="whale" only if the command is meant for that machine.');
    appendMessages(convId, turnNoticeMessages(pendingTurnNotices({ id: convId, provider: "anthropic", messages: [] }), "claude-opus-5-5", Date.now()));
    expect((await run({})).isError).toBe(false);
    expect(execsOn(0)).toBe(1);

    await manager.set("openai", "box");
    const [notice] = pendingTurnNotices({ id: convId, provider: "anthropic", messages: [] });
    expect(notice.text).toContain("remote_bash runs commands on the /proxy machine its host names: box, whale;");
    expect(notice.metadata).toBeUndefined();
    expect((await run({})).output).toBe("Error: remote_bash reaches several /proxy machines: box, whale. Nothing was run; pass host with the alias of the one the command is for.");
    expect((await run({ host: "nowhere" })).output).toBe('Error: No /proxy machine is called "nowhere"; remote_bash reaches box, whale. Nothing was run.');
    expect((await run({ host: "box" })).isError).toBe(false);
    expect((await run({ host: "WHALE" })).isError).toBe(false);
    expect([execsOn(0), execsOn(1)]).toEqual([2, 1]);
    expect(remoteBash.summarize!({ command: "uptime", host: "box" })).toEqual({ label: "Remote box $", detail: "uptime" });
  });
});

describe("proxy trust selection", () => {
  const noLink = (): never => { throw new Error("unexpected trusted link"); };
  const pass = async () => {};

  test("a trusted Gemini selection must be explicit on disk and can be revoked on the same alias", async () => {
    const { manager, store } = makeManager(noLink, {}, pass);
    await manager.set("gemini", "box");
    expect(store.config.providers?.gemini?.proxy).toEqual({ ssh: "box", untrusted: false });
    expect(manager.list()[0]?.untrusted).toBe(false);
    expect(geminiProxyTrusted()).toBe(true);
    expect(getConversationToolNames("gemini")).toContain("bash");
    expect(getConversationToolNames("gemini")).toContain("send_user_message");
    expect(manager.remoteHostNotice("gemini")?.text).toContain("locally");
    manager.stop();
    const restored = makeManager(noLink, store.config, pass);
    expect(geminiProxyTrusted()).toBe(true);
    await restored.manager.set("gemini", "box", true);
    expect(geminiProxyTrusted()).toBe(false);
    expect(getConversationToolNames("gemini")).toEqual([]);
    expect(remoteToolsAlias("gemini")).toBe("box");
  });

  test.each(["openai", "anthropic"] as const)("%s remote agent never starts a local forwarder, including after restart", async provider => {
    const { manager, store, stateFile } = makeManager(noLink, {}, pass, async alias => {
      if (alias === "bad") throw new Error("bad agent");
    });
    await manager.set(provider, "remote", true);
    expect(store.config.providers?.[provider]?.proxy).toEqual({ untrustedSsh: "remote" });
    expect(manager.list()).toEqual([{ provider, alias: "remote", state: "connected", untrusted: true }]);
    expect(manager.remoteExecAliases()).toEqual([]);
    expect(providerProxyRoute(provider)).toBeNull();
    expect(getConversationToolNames(provider)).toEqual([]);
    expect(getAuthInfo(provider).source).toBe("proxy:remote");
    if (provider === "openai") await expect(getVerifiedSession()).rejects.toThrow("untrusted proxy");
    await expect(consumeUsageReset(provider)).rejects.toThrow("untrusted SSH host");
    expect(hasConfiguredCredentials(provider)).toBe(true);
    expect(existsSync(stateFile)).toBe(false);
    await expect(manager.set(provider, "bad", true)).rejects.toThrow("bad agent");
    expect(manager.aliasFor(provider)).toBe("remote");
    const first = isolatedRoute(provider)!;
    manager.stop();
    expect(first.controller.signal.aborted).toBe(true);
    const restored = makeManager(noLink, store.config, pass, pass);
    expect(remoteToolsAlias(provider)).toBe("remote");
    expect(restored.manager.linkFor(provider)).toBeNull();
    expect(restored.manager.remoteExecAliases()).toEqual([]);
    restored.manager.off(provider);
    expect(remoteToolsAlias(provider)).toBeNull();
    expect(restored.store.config.providers).toBeUndefined();
  });

  test("same-host trust cannot be bypassed by sharing a provider link, including during probes", async () => {
    const ready = Promise.withResolvers<void>();
    const { manager } = makeManager(noLink, {}, () => ready.promise, pass);
    const pending = manager.set("gemini", "box", true);
    await expect(manager.set("openai", "BOX")).rejects.toThrow("Conflicting trust");
    ready.resolve();
    await pending;
    await expect(manager.set("anthropic", "box")).rejects.toThrow("Conflicting trust");
    await manager.set("openai", "box", true);
    await expect(manager.set("gemini", "box")).rejects.toThrow("Conflicting trust");
    expect(manager.remoteExecAliases()).toEqual([]);
  });

  test("downgrading an HTTP provider retires its command link and upgrading cancels isolated work", async () => {
    const { manager } = makeManager(fakeSsh({ deps: { auth: stubAuth() } }).spawn, {}, pass, pass);
    await manager.set("openai", "box");
    expect(manager.linkForAlias("box")).not.toBeNull();
    await manager.set("openai", "box", true);
    expect(manager.linkForAlias("box")).toBeNull();
    expect(providerProxyRoute("openai")).toBeNull();
    const signal = isolatedRoute("openai")!.controller.signal;
    await manager.set("openai", "box");
    expect(signal.aborted).toBe(true);
    expect(isolatedRoute("openai")).toBeNull();
    expect(manager.linkForAlias("box")).not.toBeNull();
  });
});
