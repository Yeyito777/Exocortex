import { afterEach, expect, test } from "bun:test";
import { attachBridgeTarget, closeBridgeForTest, HOOK_SCRIPT, MCP_BRIDGE_SCRIPT } from "./bridge";

afterEach(closeBridgeForTest);

// More than a Unix socket can take in one write. Characters cross chunk boundaries.
const text = "🌍日本語".repeat(65_000);

test("MCP carries large arguments and results without corrupting the next reply", async () => {
  const bridge = attachBridgeTarget({
    tools: () => ({ tools: [], instructions: "" }),
    call: async (_name, args) => ({ text: String(args.text), isError: false }),
    preToolUse: () => null,
  });
  const proc = Bun.spawn([process.execPath, MCP_BRIDGE_SCRIPT], {
    env: { EXOCORTEX_GEMINI_SOCKET: bridge.socketPath, EXOCORTEX_GEMINI_TOKEN: bridge.token },
    stdin: "pipe", stdout: "pipe", stderr: "ignore",
  });
  const timeout = setTimeout(() => proc.kill(), 3000);
  try {
    const call = (id: number, text: string) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "echo", arguments: { text } } }) + "\n";
    proc.stdin.write(call(1, text) + call(2, "after"));
    await proc.stdin.flush();
    const decoder = new TextDecoder();
    let output = "";
    for await (const chunk of proc.stdout) {
      output += decoder.decode(chunk, { stream: true });
      if (output.split("\n").length >= 3) break;
    }
    const replies = output.trim().split("\n").map(line => JSON.parse(line));
    expect(replies.map(reply => reply.id)).toEqual([1, 2]);
    expect(replies[0].result.content[0].text === text).toBe(true);
    expect(replies[1].result.content[0].text).toBe("after");
  } finally {
    clearTimeout(timeout);
    proc.kill();
    await proc.exited;
    bridge.release();
  }
});

test("the hook carries a large tool call intact", async () => {
  const bridge = attachBridgeTarget({
    tools: () => ({ tools: [], instructions: "" }),
    call: async () => ({ text: "", isError: true }),
    preToolUse: call => call.args.text === text ? { decision: "deny", reason: "fixture" } : null,
  });
  const proc = Bun.spawn([process.execPath, HOOK_SCRIPT], {
    env: { EXOCORTEX_GEMINI_SOCKET: bridge.socketPath, EXOCORTEX_GEMINI_TOKEN: bridge.token },
    stdin: new Blob([JSON.stringify({ toolCall: { name: "test", args: { text } } })]), stdout: "pipe", stderr: "ignore",
  });
  const timeout = setTimeout(() => proc.kill(), 3000);
  try {
    const output = await new Response(proc.stdout).text();
    expect(JSON.parse(output)).toEqual({ decision: "deny", reason: "fixture" });
  } finally {
    clearTimeout(timeout);
    proc.kill();
    await proc.exited;
    bridge.release();
  }
});
