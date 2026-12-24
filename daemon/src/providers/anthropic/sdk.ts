/**
 * Claude Agent SDK and MCP SDK, loaded on first use.
 *
 * Importing them stops the main thread for ~200 ms (a second on a busy
 * machine) and holds ~50 MB, so no boot waits for it before its socket can
 * answer. Async entry points (turns, relay adoption, usage probes) await
 * loadClaudeSdks(); the synchronous code they reach then uses claudeSdks().
 */

type ClaudeAgentSdk = typeof import("@anthropic-ai/claude-agent-sdk");
type McpServerModule = typeof import("@modelcontextprotocol/sdk/server/mcp.js");
type McpTypesModule = typeof import("@modelcontextprotocol/sdk/types.js");

export interface ClaudeSdks {
  claude: ClaudeAgentSdk;
  mcpServer: McpServerModule;
  mcpTypes: McpTypesModule;
}

let loaded: ClaudeSdks | null = null;
let loading: Promise<ClaudeSdks> | null = null;

export function loadClaudeSdks(): Promise<ClaudeSdks> {
  if (loaded) return Promise.resolve(loaded);
  loading ??= (async () => {
    // One after another, clients answered in between: together they are one long stop.
    const mcpTypes = await import("@modelcontextprotocol/sdk/types.js");
    await Bun.sleep(1);
    const mcpServer = await import("@modelcontextprotocol/sdk/server/mcp.js");
    await Bun.sleep(1);
    const claude = await import("@anthropic-ai/claude-agent-sdk");
    return loaded = { claude, mcpServer, mcpTypes };
  })().finally(() => {
    loading = null;
  });
  return loading;
}

export function claudeSdks(): ClaudeSdks {
  if (!loaded) throw new Error("Claude Agent SDK used before loadClaudeSdks() resolved");
  return loaded;
}
