/** Workspace PreToolUse for the SSH-only custom agent. Even if a CLI
 * exposes extra tools, only Exocortex MCP calls may run. The daemon checks
 * each bare name against the actual turn's definitions before execution. */
const input = await Bun.stdin.text();
let allowed = false;
try {
  const name = JSON.parse(input)?.toolCall?.name;
  allowed = typeof name === "string" && name.startsWith("mcp_exocortex_");
} catch { /* Deny malformed calls too. */ }
if (!allowed) {
  await Bun.write(Bun.stdout, JSON.stringify({
    decision: "deny",
    reason: "Use the Exocortex MCP tools. Remote tools are disabled in this session.",
  }) + "\n");
}
export {};
