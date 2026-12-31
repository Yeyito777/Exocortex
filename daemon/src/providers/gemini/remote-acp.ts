import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { sshTransportArgs, validateSshAlias } from "@exocortex/shared/ssh-transport";
import { AcpProcess, type AcpProcessOptions } from "./acp";
import { attachBridgeTarget, MCP_BRIDGE_SCRIPT } from "./bridge";
import { proxySshEnv } from "../../provider-proxy/ssh";
import { NON_SUBSCRIPTION_ENV, sshAgy } from "./cli";
import { remoteWorkspace, WORKSPACE_PREFIX } from "./transport";

interface TrustedBridge {
  socketPath: string;
  token: string;
}

// A workspace custom agent omits the CLI's own tools. The MCP server is
// supplied separately over ACP, including a fresh token on session/load.
const AGENT = `---
name: exocortex-trusted
description: Run tools on the Exocortex host.
mainAgent: true
subagent: false
excludeDefaultComponents: true
tools: []
---
# System Prompt
Use Exocortex MCP tools for all work on the host.
`;

const HOOKS = JSON.stringify({
  exocortex: {
    PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: 'exec bun "$EXOCORTEX_TRUSTED_HOOK"', timeout: 15 }] }],
  },
});

function quote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

/** Install a self-contained workspace in a separate tree from untrusted
 * sessions. Only static code goes into SSH argv and the workspace. The
 * per-process bridge token travels in the ACP server environment on stdin. */
function trustedArgs(alias: string, cwd: string | undefined, localSocket: string, remoteSocket: string): string[] {
  const error = validateSshAlias(alias);
  if (error) throw new Error(error);
  const files = {
    ".agents/agents/exocortex-trusted.md": AGENT,
    ".agents/hooks.json": HOOKS,
    "trusted-hook.ts": readFileSync(join(import.meta.dir, "trusted-hook.ts"), "utf8"),
    "mcp-bridge.ts": readFileSync(MCP_BRIDGE_SCRIPT, "utf8"),
  };
  const shell = [
    "set -e",
    "umask 077",
    `trap 'rm -f "${remoteSocket}"' EXIT`,
    'export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"',
    `unset ${NON_SUBSCRIPTION_ENV.join(" ")}`,
    'command -v agy >/dev/null || { echo "Antigravity CLI (agy) is missing on the SSH host" >&2; exit 127; }',
    'command -v bun >/dev/null || { echo "Trusted Gemini requires bun on the SSH host" >&2; exit 127; }',
    `test -S "${remoteSocket}" || { echo "Trusted Gemini requires SSH Unix socket forwarding" >&2; exit 1; }`,
    `dir="$HOME/.local/share/exocortex/gemini-trusted/${cwd ? remoteWorkspace(cwd) : "probe"}"`,
    'mkdir -p "$dir/.agents/agents"',
    'cd "$dir"',
    // Concurrent starts in the same workspace must never see partial files.
    ...Object.entries(files).map(([file, source]) =>
      `printf '%s' ${quote(source)} > "${file}.$$"; mv -f "${file}.$$" "${file}"`),
    'export EXOCORTEX_TRUSTED_HOOK="$PWD/trusted-hook.ts"',
    `printf '${WORKSPACE_PREFIX}%s\\n' "$PWD"`,
    "agy acp --agent exocortex-trusted",
  ];
  return ["-a", "-x", "-o", "EscapeChar=none", "-o", "ExitOnForwardFailure=yes",
    "-R", `${remoteSocket}:${localSocket}`, ...sshTransportArgs(alias), shell.join("; ")];
}

/** SSH stdout starts with the workspace, then carries only ACP. A remote
 * process without an explicit trusted bridge never forwards a socket. */
export class RemoteAcp {
  private path: string | null = null;
  readonly acp: AcpProcess;
  private readonly remoteSocket?: string;

  constructor(readonly alias: string, cwd: string | undefined, handlers: Pick<AcpProcessOptions, "onRequest" | "onNotification" | "onExit">, private readonly bridge?: TrustedBridge) {
    let args: string[];
    if (bridge) {
      this.remoteSocket = `/tmp/exo-agy-${randomUUID()}.sock`;
      args = trustedArgs(alias, cwd, bridge.socketPath, this.remoteSocket);
    } else {
      args = sshAgy(alias, "acp", cwd);
    }
    this.acp = new AcpProcess({
      ...handlers,
      label: `Antigravity on ${alias}`,
      binary: "ssh",
      transportOnly: true,
      args,
      cwd: homedir(),
      env: proxySshEnv(),
      onPreamble: line => {
        if (this.path || !line.startsWith(WORKSPACE_PREFIX + "/")) return false;
        this.path = line.slice(WORKSPACE_PREFIX.length);
        return true;
      },
    });
  }

  mcpServers(): Record<string, unknown>[] {
    if (!this.bridge || !this.remoteSocket) return [];
    return [{
      name: "exocortex",
      command: "bun",
      args: [`${this.cwd}/mcp-bridge.ts`],
      env: [
        { name: "EXOCORTEX_GEMINI_SOCKET", value: this.remoteSocket },
        { name: "EXOCORTEX_GEMINI_TOKEN", value: this.bridge.token },
      ],
    }];
  }

  /** The shell emitted the path before initialize returned. */
  get cwd(): string {
    if (!this.path) throw new Error(`Antigravity on ${this.alias} did not report its workspace.`);
    return this.path;
  }
}

/** Exercise the reverse channel without offering any tools or billing a prompt. */
export async function probeTrustedGemini(alias: string): Promise<void> {
  const ready = Promise.withResolvers<void>();
  const bridge = attachBridgeTarget({
    tools() { ready.resolve(); return { tools: [], instructions: "" }; },
    call: async () => ({ text: "No active turn.", isError: true }),
    preToolUse: () => ({ decision: "deny", reason: "No active turn." }),
  });
  let remote: RemoteAcp | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    remote = new RemoteAcp(alias, undefined, {
      onNotification: () => {},
      onRequest: () => ({ outcome: { outcome: "cancelled" } }),
    }, bridge);
    timer = setTimeout(() => remote?.acp.close(), 20_000);
    const result = await remote.acp.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    if (result.protocolVersion !== 1) throw new Error("The remote CLI does not support ACP v1.");
    await remote.acp.request("session/new", { cwd: remote.cwd, mcpServers: remote.mcpServers() });
    await Promise.race([ready.promise, remote.acp.exited]);
    if (remote.acp.isClosed) throw new Error("Trusted Gemini failed to connect to the Exocortex MCP bridge.");
  } finally {
    clearTimeout(timer);
    remote?.acp.close();
    bridge.release();
  }
}
