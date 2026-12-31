import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updateAutocomplete } from "../autocomplete";
import { tryCommand } from "../commands";
import { DaemonClient } from "../client";
import { handleEvent, type DaemonActions } from "../events";
import { stripAnsi } from "../historycursor";
import { createInitialState } from "../state";
import { renderStatusLine } from "../statusline";
import { buildLoginInfoMessage } from "../logininfo";
import { formatProviderProxies } from "../provider-proxies";
import type { ProviderProxyInfo } from "../protocol";

const originalConfig = process.env.EXOCORTEX_SSH_CONFIG;
const tempDirs: string[] = [];
const daemon: DaemonActions = { subscribe() {}, unsubscribe() {}, sendMessage() {}, setSystemInstructions() {}, loadToolOutputs() {} };

afterEach(() => {
  if (originalConfig === undefined) delete process.env.EXOCORTEX_SSH_CONFIG;
  else process.env.EXOCORTEX_SSH_CONFIG = originalConfig;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const lastMessage = (state: ReturnType<typeof createInitialState>) => (state.messages.at(-1) as { text?: string }).text;
const connected: ProviderProxyInfo = { provider: "anthropic", alias: "whale", state: "connected", remoteHost: "yeyito@whale", remoteLoggedIn: true, remoteAccount: "someone@example.com" };

describe("/proxy with this machine's API-credit keys", () => {
  const down: ProviderProxyInfo = { provider: "anthropic", alias: "whale", state: "disconnected", message: "The SSH connection to whale was lost." };
  const status = (proxy: ProviderProxyInfo) => formatProviderProxies({ providerProxies: [proxy], hideSensitiveInfo: false });

  test("says what they do in each state", () => {
    expect(status({ ...connected, apiCredits: { afterSeconds: 60, active: false, label: "vm one" } })).toContain("connected (yeyito@whale, someone@example.com); API credits after 60s down");
    expect(status({ ...down, apiCredits: { afterSeconds: 60, active: false, label: "vm one" } })).toContain("down: The SSH connection to whale was lost.; API credits after 60s down");
    expect(status({ ...down, apiCredits: { afterSeconds: 60, active: true, label: "vm one" } })).toContain("; turns run on API credits (vm one)");
    expect(status({ ...down, apiCredits: { afterSeconds: 60, active: false, label: null } })).toContain("; no API-credit key usable");
    expect(status(down)).not.toContain("API");
  });
});

describe("/proxy", () => {
  test("parses status, set and off", () => {
    const state = createInitialState();
    expect(tryCommand("/proxy", state)).toEqual({ type: "provider_proxy", action: "status" });
    expect(tryCommand("/proxy anthropic whale", state)).toEqual({ type: "provider_proxy", action: "set", provider: "anthropic", alias: "whale" });
    expect(tryCommand("/proxy openai off", state)).toEqual({ type: "provider_proxy", action: "off", provider: "openai" });
  });

  test("sends a distinct untrusted action and opts into trusted Gemini only on a plain set", () => {
    const state = createInitialState();
    const client = new DaemonClient(() => {});
    const sent: unknown[] = [];
    client.send = command => { sent.push(command); };
    for (const provider of ["openai", "anthropic", "gemini"]) {
      for (const prefix of ["", "untrusted "]) {
        const command = tryCommand(`/proxy ${prefix}${provider} box`, state);
        if (command?.type !== "provider_proxy") throw new Error("expected a proxy command");
        client.providerProxy(command);
        expect(sent.pop()).toEqual({
          type: "provider_proxy", reqId: expect.stringMatching(/^proxy_/),
          action: prefix ? "set_untrusted" : "set", provider, alias: "box",
          ...(!prefix && provider === "gemini" ? { trusted: true } : {}),
        });
      }
    }
    expect(tryCommand("/proxy gemini off", state)).toEqual({ type: "provider_proxy", action: "off", provider: "gemini" });
  });

  test("shows trust and tool placement per provider, including legacy Gemini", () => {
    const state = createInitialState();
    const gemini: ProviderProxyInfo = { provider: "gemini", alias: "box", state: "connected" };
    state.providerProxies = [gemini, connected, { provider: "openai", alias: "box", state: "connecting", untrusted: true }];
    const status = formatProviderProxies(state);
    expect(status).toContain("gemini → box (untrusted · remote tools only · no client_bash)");
    expect(status).toContain("anthropic → whale (trusted · local tools)");
    expect(status).toContain("openai → box (untrusted · remote tools only · no client_bash)");
    state.providerProxies = [{ ...gemini, untrusted: false }];
    expect(formatProviderProxies(state)).toContain("gemini → box (trusted · local tools)");
    state.authInfoByProvider.gemini.source = "proxy:box";
    expect(buildLoginInfoMessage(state)).toContain("via box");
  });

  test("rejects other providers, bad aliases and wrong arity", () => {
    const state = createInitialState();
    expect(tryCommand("/proxy deepseek whale", state)).toEqual({ type: "handled" });
    expect(lastMessage(state)).toBe("Supported /proxy providers are openai, anthropic, gemini.");
    expect(tryCommand("/proxy openai -oProxyCommand=x", state)).toEqual({ type: "handled" });
    expect(lastMessage(state)).toContain("SSH alias may contain only");
    expect(tryCommand("/proxy openai", state)).toEqual({ type: "handled" });
    expect(lastMessage(state)).toBe("Usage: /proxy [untrusted] <openai|anthropic|gemini> <ssh-alias>|off");
    expect(tryCommand("/proxy openai whale extra", state)).toEqual({ type: "handled" });
    for (const invalid of ["", "gemini", "deepseek whale", "openai -oProxyCommand=x", "anthropic whale extra"]) {
      expect(tryCommand(`/proxy untrusted ${invalid}`, state)).toEqual({ type: "handled" });
    }
  });

  test("autocompletes providers, then SSH aliases and off", () => {
    const dir = mkdtempSync(join(tmpdir(), "exocortex-proxy-command-"));
    tempDirs.push(dir);
    mkdirSync(join(dir, ".ssh"), { recursive: true });
    writeFileSync(join(dir, ".ssh", "config"), "Host whale\nHost *\n");
    process.env.EXOCORTEX_SSH_CONFIG = join(dir, ".ssh", "config");
    const state = createInitialState();
    state.inputBuffer = "/proxy anth";
    state.cursorPos = state.inputBuffer.length;
    updateAutocomplete(state);
    expect(state.autocomplete?.matches[0]?.name).toBe("anthropic");
    state.inputBuffer = "/proxy gem";
    state.cursorPos = state.inputBuffer.length;
    updateAutocomplete(state);
    expect(state.autocomplete?.matches[0]?.name).toBe("gemini");
    state.inputBuffer = "/proxy gemini ";
    state.cursorPos = state.inputBuffer.length;
    updateAutocomplete(state);
    expect(state.autocomplete?.matches.map(match => match.name)).toEqual(["whale", "off"]);
    for (const [input, name] of [["/proxy unt", "untrusted"], ["/proxy untrusted gem", "gemini"], ["/proxy untrusted gemini wh", "whale"]]) {
      state.inputBuffer = input;
      state.cursorPos = input.length;
      updateAutocomplete(state);
      expect(state.autocomplete?.matches[0]?.name).toBe(name);
    }
  });

  test("shows the daemon's answer and lists proxies", () => {
    const state = createInitialState();
    handleEvent({ type: "provider_proxies", reqId: "r1", proxies: [] }, state, daemon);
    expect(lastMessage(state)).toContain("No provider goes through /proxy.");
    handleEvent({ type: "provider_proxies", reqId: "r2", proxies: [connected], message: "Anthropic now goes through whale." }, state, daemon);
    expect(lastMessage(state)).toBe("Anthropic now goes through whale.");
    handleEvent({ type: "provider_proxies", reqId: "r3", proxies: [connected] }, state, daemon);
    expect(lastMessage(state)).toContain("anthropic → whale (trusted · local tools): connected (yeyito@whale, someone@example.com)");
    const before = state.messages.length;
    handleEvent({ type: "provider_proxies", proxies: [{ ...connected, state: "disconnected", message: "lost" }] }, state, daemon);
    expect(state.messages.length).toBe(before);
    expect(state.providerProxies?.[0].state).toBe("disconnected");
  });

  test("explains a daemon too old for /proxy", () => {
    const state = createInitialState();
    handleEvent({ type: "error", reqId: "proxy_1", message: "Unknown command: provider_proxy" }, state, daemon);
    expect(lastMessage(state)).toBe("✗ The connected Exocortex daemon does not support /proxy; update it.");
  });
});

describe("/proxy in the status bar", () => {
  test("a working proxy adds nothing; a down, connecting or logged-out one shows beside the bars", () => {
    const state = createInitialState();
    state.provider = "anthropic";
    state.authByProvider.anthropic = true;
    state.usageByProvider.anthropic = {
      fiveHour: { utilization: 88, resetsAt: Date.now() + 3_600_000, resets: [Date.now() + 3_600_000, Date.now() + 7_200_000] },
      sevenDay: { utilization: 120, resetsAt: Date.now() + 86_400_000 },
      capacity: 200,
    };
    state.providerProxies = [connected];
    const render = () => stripAnsi(renderStatusLine(state, 200).lines.join("\n"));
    expect(render()).toContain("88/200%");
    expect(render()).not.toContain("Proxy");
    expect(render()).not.toContain("whale");
    expect(render()).not.toContain("someone@example.com");

    state.providerProxies = [{ provider: "anthropic", alias: "whale", state: "disconnected", message: "The SSH connection to whale was lost." }];
    expect(render()).toContain("88/200%");
    expect(render()).toContain("/proxy whale down");
    expect(render()).toContain("The SSH connection to whale was lost.");

    state.providerProxies = [{ provider: "anthropic", alias: "whale", state: "connecting" }];
    expect(render()).toContain("/proxy whale connecting…");

    state.providerProxies = [{ ...connected, remoteLoggedIn: false, message: "Claude Code is not signed in" }];
    expect(render()).toContain("/proxy whale not logged in");

    // Without any usage yet, the problem still shows.
    state.usageByProvider.anthropic = null;
    expect(render()).toContain("/proxy whale not logged in");

    state.provider = "openai";
    state.authByProvider.openai = true;
    expect(render()).not.toContain("/proxy whale");
  });
});
