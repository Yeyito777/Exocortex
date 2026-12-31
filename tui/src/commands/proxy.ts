import { clearPrompt } from "../promptstate";
import { pushSystemMessage } from "../state";
import { loadSshAliases } from "../ssh-aliases";
import { theme } from "../theme";
import { validateSshAlias } from "@exocortex/shared/ssh-transport";
import { UNKNOWN_PROXY_PROVIDER, PROXY_COMMAND_PROVIDERS, isProxyCommandProvider } from "@exocortex/shared/provider-proxy";
import type { SlashCommand } from "./types";

const USAGE = `Usage: /proxy [untrusted] <${PROXY_COMMAND_PROVIDERS.join("|")}> <ssh-alias>|off`;

/** `/proxy <provider> <ssh-alias>`: send a provider's model requests through another machine's login. */
export const PROXY_COMMAND: SlashCommand = {
  name: "/proxy",
  description: "Use another machine's provider login over SSH",
  getArgs: () => {
    const aliases = loadSshAliases().map(alias => ({ name: alias, desc: "SSH alias" }));
    const providers = PROXY_COMMAND_PROVIDERS.map(name => ({ name, desc: "trusted · local tools" }));
    const targets = [...aliases, { name: "off", desc: "use this machine's own login again" }];
    return {
      "/proxy": [...providers, { name: "untrusted", desc: "remote tools only · no client_bash" }],
      "/proxy untrusted": PROXY_COMMAND_PROVIDERS.map(name => ({ name, desc: "remote tools only" })),
      ...Object.fromEntries(PROXY_COMMAND_PROVIDERS.flatMap(provider => [
        [`/proxy ${provider}`, targets],
        [`/proxy untrusted ${provider}`, targets],
      ])),
    };
  },
  handler: (text, state) => {
    const args = text.replace(/^\/proxy(?:\s+|$)/, "").trim().split(/\s+/).filter(Boolean);
    clearPrompt(state);
    if (args.length === 0) return { type: "provider_proxy", action: "status" };
    const untrusted = args[0] === "untrusted";
    if (untrusted) args.shift();
    const [provider, target] = args;
    if (args.length > 2 || !target) {
      pushSystemMessage(state, USAGE);
      return { type: "handled" };
    }
    if (!isProxyCommandProvider(provider)) {
      pushSystemMessage(state, UNKNOWN_PROXY_PROVIDER, theme.error);
      return { type: "handled" };
    }
    if (target.toLowerCase() === "off") return { type: "provider_proxy", action: "off", provider };
    const aliasError = validateSshAlias(target);
    if (aliasError) {
      pushSystemMessage(state, aliasError, theme.error);
      return { type: "handled" };
    }
    if (untrusted) return { type: "provider_proxy", action: "set_untrusted", provider, alias: target };
    return { type: "provider_proxy", action: "set", provider, alias: target, ...(provider === "gemini" ? { trusted: true } : {}) };
  },
};
