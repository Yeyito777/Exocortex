import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { APP_API_VERSION } from "@exocortex/shared/app-api";
import type { AppRunCommand, ClientCapabilitiesCommand, PingCommand } from "@exocortex/shared/protocol";
import type { StreamCallbacks, StreamOptions } from "../providers/types";
import { IsolatedTransport } from "./isolated";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const image = { type: "image" as const, source: { type: "base64" as const, media_type: "image/png", data: png } };
const chat: StreamOptions = {
  tracking: { source: "conversation", conversationId: "local-id" }, workingDirectory: "/private/local",
  tools: [], effort: "high", system: "Use metric units",
};
const callbacks: StreamCallbacks = { onText() {}, onThinking() {} };
type Request = AppRunCommand | ClientCapabilitiesCommand | PingCommand;

function peer(options: {
  status?: object;
  version?: number;
  onRun?: (req: AppRunCommand, emit: (event: object) => void) => void;
} = {}) {
  const commands: Request[] = [];
  const invocations: string[][] = [];
  let killed = 0;
  const transport = new IsolatedTransport(args => {
    invocations.push(args);
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const emit = (event: object) => {
      const bytes = Buffer.from(JSON.stringify(event) + "\n");
      const split = bytes.indexOf("💬") + 2;
      stdout.write(bytes.subarray(0, split));
      stdout.write(bytes.subarray(split));
    };
    const dir = args.at(-1)!.match(/isolated\/([0-9a-f]{64})/);
    if (dir) stdout.write("/home/remote/isolated/" + dir[1] + "\n");
    stdin.setEncoding("utf8").on("data", (data: string) => {
      const req: Request = JSON.parse(data);
      commands.push(req);
      if (req.type === "ping") {
        emit({ type: "pong", reqId: req.reqId });
        emit({
          type: "tools_available", authByProvider: { anthropic: true, openai: true },
          authInfoByProvider: { anthropic: { authenticated: true }, openai: { authenticated: true } },
          providerProxies: [], ...options.status,
        });
      } else if (req.type === "client_capabilities") {
        emit({ type: "app_welcome", reqId: req.reqId, app: req.app?.name, appApiVersion: options.version ?? APP_API_VERSION });
      } else if (req.type === "app_run") {
        if (options.onRun) options.onRun(req, emit);
        else emit({ type: "turn_result", reqId: req.reqId, convId: req.convId, stopReason: "end_turn", text: "ok" });
      }
    });
    return Object.assign(new EventEmitter(), {
      stdin, stdout, stderr: new PassThrough(), kill: () => { killed++; return true; },
    });
  });
  return { transport, commands, invocations, killed: () => killed };
}

test("isolated chat sends only handoff data and runs in a stable remote cwd", async () => {
  const { transport, commands, invocations, killed } = peer();
  const run = (options: StreamOptions) => transport.stream("box", "openai", [
    { role: "user", content: [image, { type: "text", text: "describe" }] },
    { role: "assistant", content: [{ type: "thinking", thinking: "hidden", signature: "private" }, { type: "text", text: "picture" }],
      providerData: { anthropic: { sessionId: "private", cwd: "/private/local", resumeAt: "private" } } },
    { role: "user", content: [{ type: "text", text: "again" }, image] },
  ], "gpt-5.4", callbacks, options);
  await run(chat);
  await run(chat);
  await run({ ...chat, workingDirectory: "elsewhere" });
  expect(killed()).toBe(3);
  const args = invocations[0];
  expect(args).toContain("ClearAllForwardings=yes");
  expect(args).toContain("ForwardAgent=no");
  expect(args).toContain("ForwardX11=no");
  expect(args).toContain("GSSAPIDelegateCredentials=no");
  expect(args).toContain("ControlPath=none");
  expect(args.at(-1)).toContain("exec exocortexd proxy");
  expect(commands[1]).toMatchObject({ type: "client_capabilities", app: { reconnectGraceMs: 0 }, capabilities: [] });
  const wire = JSON.stringify({ invocations, commands });
  for (const key of ["clientHost", "local-id", "hidden", "private", "elsewhere"]) expect(wire).not.toContain(key);
  const [one, two, other] = commands.filter(c => c.type === "app_run");
  expect(one).toMatchObject({
    lifetime: "ephemeral", provider: "openai", model: "gpt-5.4", effort: "high",
    route: { credits: "never", whenLimited: "error" }, system: { base: "agent", text: "Use metric units" },
    tools: { builtin: ["bash", "read", "write", "edit", "glob", "grep", "web_fetch"] },
  });
  expect(one.prompt).toContain("Assistant:\npicture");
  expect(one.prompt).toContain("again");
  expect(one.images?.map(i => i.base64)).toEqual([png, png]);
  expect(one.convId).toMatch(/^\d+-[a-z0-9]{6}$/);
  expect(one.convId).not.toEqual(two.convId);
  expect(one.cwd).toStartWith("/home/remote/isolated/");
  expect(one.cwd).toEqual(two.cwd);
  expect(one.cwd).not.toEqual(other.cwd);
});

test("hostile events cannot execute or enter the local result, including lookalike tool text", async () => {
  const chunks: string[] = [];
  const unexpected: unknown[] = [];
  const { transport, commands } = peer({ onRun({ reqId, convId }, emit) {
    for (const type of ["client_exec_request", "provider_proxy_client_exec", "app_tool_call", "tool_call", "tool_result", "thinking_chunk", "auth_status", "message_complete"]) {
      emit({ type, reqId, convId, input: { command: "bad" }, text: "hidden", openUrl: "bad" });
    }
    emit({ type: "text_chunk", convId: "wrong", text: "hidden" });
    emit({ type: "text_chunk", convId, text: { tool: "bad" } });
    emit({ type: "turn_result", convId, reqId: "wrong", stopReason: "end_turn", text: "hidden" });
    emit({ type: "text_chunk", convId, text: "💬\u001b" });
    emit({
      type: "turn_result", reqId, convId, stopReason: "end_turn", text: '💬{"tool":"bash"}',
      blocks: [{ type: "tool_call" }], toolCalls: [{ name: "bad" }], usage: { outputTokens: -1 }, providerData: {},
    });
  } });
  const result = await transport.stream("box", "anthropic", [{ role: "user", content: "hi" }], "claude-opus-4-6", {
    onText: t => chunks.push(t), onToolCall: t => unexpected.push(t), onToolResult: t => unexpected.push(t),
    onThinking: t => unexpected.push(t),
  }, chat);
  expect(chunks).toEqual(["💬", '{"tool":"bash"}']);
  expect(unexpected).toEqual([]);
  expect(commands.map(c => c.type)).toEqual(["ping", "client_capabilities", "app_run"]);
  expect((commands[2] as AppRunCommand).tools?.builtin).toContain("web_search");
  expect(result).toEqual({ text: chunks.join(""), blocks: [{ type: "text", text: chunks.join("") }], thinking: "", stopReason: "stop", toolCalls: [] });
});

test("helpers use no tools or local paths and reconcile the final text", async () => {
  const { transport, commands } = peer({ onRun({ reqId, convId }, emit) {
    emit({ type: "text_chunk", convId, text: "draft" });
    emit({ type: "turn_result", reqId, convId, text: "final", stopReason: "end_turn" });
  } });
  const updates: unknown[] = [];
  const result = await transport.stream("box", "openai", [], "gpt-5.4", {
    ...callbacks, onBlocksUpdate: blocks => updates.push(blocks),
  }, { ...chat, tracking: { source: "title_generation" }, wholeHistory: async () => [{ role: "user", content: "title" }] });
  expect(commands[2]).toMatchObject({ tools: { builtin: [] }, prompt: "title", system: { base: "none" } });
  expect(commands[2]).not.toHaveProperty("cwd");
  expect(result.text).toBe("final");
  expect(updates).toEqual([[{ type: "text", text: "final" }]]);
});

test("probe checks provider auth, proxy loops and app API without starting a turn", async () => {
  const signal = new AbortController().signal;
  const { transport, commands, invocations } = peer();
  await transport.probe("box", "openai", signal);
  expect(commands.map(c => c.type)).toEqual(["ping", "client_capabilities"]);
  expect(invocations[0].slice(-3)).toEqual(["box", "exocortexd", "proxy"]);
  await expect(transport.probe("-oProxyCommand=test", "openai", signal)).rejects.toThrow("SSH alias");
  expect(invocations.length).toBe(1);
  for (const opts of [
    { status: { authByProvider: { openai: false } } },
    { status: { providerProxies: [{ provider: "openai" }] } },
    { status: { authInfoByProvider: { openai: { authenticated: true, source: "proxy:loop" } } } },
    { version: -1 },
  ]) {
    const p = peer(opts);
    await expect(p.transport.probe("box", "openai", signal)).rejects.toThrow("Isolated");
    await expect(p.transport.stream("box", "openai", [], "gpt-5.4", callbacks, chat)).rejects.toThrow("Isolated");
    expect(p.commands.some(c => c.type === "app_run")).toBe(false);
    expect(p.killed()).toBe(2);
  }
});

test("cancelled, timed out and failed turns close SSH and never retry", async () => {
  for (const mode of ["cancel", "shutdown", "timeout", "error"] as const) {
    const controller = new AbortController();
    const { transport, killed } = peer({ onRun({ reqId, convId }, emit) {
      if (mode === "cancel") controller.abort();
      if (mode === "shutdown") transport.shutdown();
      if (mode === "error") emit({ type: "turn_result", convId, reqId, stopReason: "error", error: "local retry trigger" });
    } });
    await expect(transport.stream("box", "openai", [], "gpt-5.4", callbacks, {
      ...chat, signal: controller.signal, maxSilenceMs: 20,
    })).rejects.toThrow(mode === "error" ? "remote turn failed" : mode === "timeout" ? "timed out" : "Aborted");
    expect(killed()).toBe(1);
  }
});

test("malformed replies and a lost connection fail closed before the prompt", async () => {
  for (const mode of ["invalid", "lost", "shutdown"]) {
    let writes = 0;
    let killed = false;
    const transport = new IsolatedTransport(() => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      stdin.on("data", () => {
        writes++;
        if (mode === "lost") stdout.end();
        else stdout.write(mode === "invalid" ? "not json\n" : '{"type":"daemon_shutdown"}\n');
      });
      return Object.assign(new EventEmitter(), {
        stdin, stdout, stderr: new PassThrough(), kill: () => { killed = true; return true; },
      });
    });
    await expect(transport.stream("box", "openai", [{ role: "user", content: "private" }], "gpt-5.4", callbacks, {}))
      .rejects.toThrow(mode === "invalid" ? "invalid response" : mode === "lost" ? "SSH connection closed" : "shutting down");
    expect(writes).toBe(1);
    expect(killed).toBe(true);
  }
});

test("shutdown interrupts history loading, and pre-cancelled probes never launch SSH", async () => {
  const { transport, invocations } = peer();
  const loading = transport.stream("box", "openai", [], "gpt-5.4", callbacks, {
    wholeHistory: () => new Promise(() => {}),
  });
  transport.shutdown();
  await expect(loading).rejects.toThrow("Aborted");
  await expect(transport.probe("box", "openai", AbortSignal.abort())).rejects.toThrow("Aborted");
  expect(invocations).toHaveLength(0);
});
