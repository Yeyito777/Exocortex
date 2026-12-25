/**
 * A scripted stand-in for `codex app-server` (JSON-RPC over stdio) for
 * codex.test.ts. FAKE_CODEX_LOG names a file each received request is
 * appended to; FAKE_CODEX_SCENARIO picks what a turn does:
 *
 * - tools (default): text, a command, a dynamic tool call answered by the
 *   client, a final answer, usage after each model request;
 * - steer: a command that runs until a turn/steer arrives, then the steered
 *   message is taken and the turn ends;
 * - host-steer: two reports arrive while a host tool continues in the background;
 * - exit-before-item: exit with only the host RPC exchanged;
 * - exit-after-reply: exit after receiving a yielded tool result, before item/completed;
 * - exit-during-call: exit while the yielded tool is still running;
 * - mixed-steer: wait for an immediate steer before starting the command;
 * - blocked-start: hold turn/start until the client answers an early tool request;
 * - early-tool: a whole command before the turn id arrives;
 * - rejected-steer: reject the immediate steer and end without any tools;
 * - hang: a command that runs until turn/interrupt;
 * - fail: the turn fails as unauthorized;
 * - refresh: before the tools turn, the backend "rejects" the ChatGPT token and
 *   Codex asks the client for a new one (the answer is logged as
 *   `fake/refreshAnswer`).
 */

import { appendFileSync } from "node:fs";

type Json = Record<string, unknown>;

const scenario = process.env.FAKE_CODEX_SCENARIO ?? "tools";
const logFile = process.env.FAKE_CODEX_LOG;
let nextId = 1000;
const pending = new Map<number, (result: Json) => void>();
const waiters = new Map<string, Array<(params: Json) => void>>();
let threadCount = 0;
let externalAuth = false;

function send(message: Json): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function notify(method: string, params: Json): void {
  send({ method, params });
}

function request(method: string, params: Json): Promise<Json> {
  const id = nextId++;
  send({ id, method, params });
  return new Promise(resolve => pending.set(id, resolve));
}

function waitFor(method: string): Promise<Json> {
  const queue = waiters.get(method) ?? [];
  waiters.set(method, queue);
  return new Promise(resolve => queue.push(resolve));
}

function usage(threadId: string, turnId: string, input: number, cached: number, output: number): void {
  notify("thread/tokenUsage/updated", {
    threadId, turnId,
    tokenUsage: {
      total: { totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 },
      last: { totalTokens: input + output, inputTokens: input, cachedInputTokens: cached, cacheWriteInputTokens: input - cached, outputTokens: output, reasoningOutputTokens: 0 },
      modelContextWindow: 258_400,
    },
  });
}

function item(method: "item/started" | "item/completed", threadId: string, turnId: string, body: Json): void {
  notify(method, { threadId, turnId, item: body });
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function runTurn(threadId: string, turnId: string, input: Json[]): Promise<void> {
  notify("turn/started", { threadId, turn: { id: turnId, status: "inProgress" } });
  item("item/started", threadId, turnId, { type: "userMessage", id: "u1", clientId: null, content: input });
  item("item/completed", threadId, turnId, { type: "userMessage", id: "u1", clientId: null, content: input });
  if (scenario === "exit-before-item") {
    await request("item/tool/call", { threadId, turnId, callId: "rpc-only", tool: "chrono", arguments: { action: "list" } });
    process.exit(1);
  }
  if (scenario === "host-steer" || scenario === "exit-after-reply" || scenario === "exit-during-call") {
    const tool = { type: "dynamicToolCall", id: "d1", tool: "client_bash", arguments: { command: "benchmark" } };
    item("item/started", threadId, turnId, { ...tool, status: "inProgress" });
    const answer = request("item/tool/call", { threadId, turnId, callId: tool.id, tool: tool.tool, arguments: tool.arguments });
    const reports = await Promise.all([waitFor("turn/steer"), waitFor("turn/steer")]);
    for (const report of reports) {
      item("item/started", threadId, turnId, { type: "userMessage", id: String(nextId++), clientId: report.clientUserMessageId, content: report.input });
    }
    item("item/completed", threadId, turnId, { type: "agentMessage", id: "progress", text: "Still running." });
    if (scenario === "exit-during-call") process.exit(1);
    const result = await answer;
    if (scenario === "exit-after-reply") process.exit(0);
    item("item/completed", threadId, turnId, { ...tool, status: "completed", contentItems: result.contentItems, success: result.success });
    notify("turn/completed", { threadId, turn: { id: turnId, status: "completed" } });
    return;
  }
  if (scenario === "mixed-steer" || scenario === "rejected-steer") {
    const direct = await waitFor("turn/steer");
    if (scenario === "rejected-steer") {
      notify("turn/completed", { threadId, turn: { id: turnId, status: "completed", error: null } });
      return;
    }
    item("item/started", threadId, turnId, { type: "userMessage", id: "direct", clientId: direct.clientUserMessageId, content: direct.input });
  }
  if (scenario === "refresh") {
    const answer = await request("account/chatgptAuthTokens/refresh", { reason: "unauthorized", previousAccountId: "acct-1" });
    if (logFile) appendFileSync(logFile, `${JSON.stringify({ method: "fake/refreshAnswer", params: answer })}\n`);
  }
  if (scenario === "fail") {
    notify("error", { threadId, turnId, willRetry: true, error: { message: "stream disconnected, retrying 1/5", codexErrorInfo: null } });
    notify("turn/completed", { threadId, turn: { id: turnId, status: "failed", error: { message: "Incorrect API key provided", codexErrorInfo: "unauthorized" } } });
    return;
  }
  item("item/started", threadId, turnId, { type: "agentMessage", id: "m1", text: "", phase: "commentary" });
  notify("item/agentMessage/delta", { threadId, turnId, itemId: "m1", delta: "Working" });
  notify("item/agentMessage/delta", { threadId, turnId, itemId: "m1", delta: " on it." });
  item("item/completed", threadId, turnId, { type: "agentMessage", id: "m1", text: "Working on it.", phase: "commentary" });
  const command = { type: "commandExecution", id: "c1", command: "/bin/zsh -lc 'echo hi'", cwd: "/work", commandActions: [{ type: "unknown", command: "echo hi" }], aggregatedOutput: null, exitCode: null, status: "inProgress" };
  if (scenario === "background-steer") Object.assign(command, { source: "unifiedExecStartup", processId: "123" });
  item("item/started", threadId, turnId, command);
  if (scenario === "hang") {
    await Promise.all([waitFor("turn/interrupt"), waitFor("thread/backgroundTerminals/clean")]);
    item("item/completed", threadId, turnId, { ...command, status: "failed", aggregatedOutput: "partial\n" });
    notify("turn/completed", { threadId, turn: { id: turnId, status: "interrupted", error: null } });
    return;
  }
  if (scenario === "steer" || scenario === "background-steer" || scenario === "mixed-steer") {
    notify("item/commandExecution/outputDelta", { threadId, turnId, itemId: "c1", delta: "hi\n" });
    usage(threadId, turnId, 1000, 0, 20);
    const steer = await waitFor("turn/steer");
    item("item/started", threadId, turnId, { type: "userMessage", id: "u2", clientId: steer.clientUserMessageId, content: steer.input });
    if (scenario === "background-steer") {
      item("item/completed", threadId, turnId, { type: "agentMessage", id: "progress", text: "Still running." });
    }
    item("item/completed", threadId, turnId, { ...command, status: "completed", aggregatedOutput: "hi\n", exitCode: 0 });
    usage(threadId, turnId, 1100, 1000, 10);
    const text = (steer.input as Json[]).map(part => String(part.text ?? "")).join(" ");
    item("item/started", threadId, turnId, { type: "agentMessage", id: "m2", text: "", phase: "final_answer" });
    item("item/completed", threadId, turnId, { type: "agentMessage", id: "m2", text: `Saw: ${text}`, phase: "final_answer" });
    usage(threadId, turnId, 1200, 1100, 5);
    notify("turn/completed", { threadId, turn: { id: turnId, status: "completed", error: null } });
    return;
  }
  item("item/completed", threadId, turnId, { ...command, status: "completed", aggregatedOutput: "hi\n", exitCode: 0 });
  await sleep(20);
  usage(threadId, turnId, 1000, 0, 20);
  item("item/started", threadId, turnId, { type: "dynamicToolCall", id: "d1", tool: "chrono", arguments: { action: "sleep", duration: "1s" }, status: "inProgress" });
  const answer = await request("item/tool/call", { threadId, turnId, callId: "d1", tool: "chrono", arguments: { action: "sleep", duration: "1s" } });
  item("item/completed", threadId, turnId, { type: "dynamicToolCall", id: "d1", tool: "chrono", arguments: { action: "sleep", duration: "1s" }, status: "completed", contentItems: answer.contentItems, success: answer.success });
  usage(threadId, turnId, 1100, 1000, 10);
  item("item/started", threadId, turnId, { type: "reasoning", id: "r1", summary: [], content: [] });
  notify("item/reasoning/summaryTextDelta", { threadId, turnId, itemId: "r1", delta: "Wrapping up", summaryIndex: 0 });
  item("item/completed", threadId, turnId, { type: "reasoning", id: "r1", summary: ["Wrapping up"], content: [] });
  item("item/started", threadId, turnId, { type: "agentMessage", id: "m2", text: "", phase: "final_answer" });
  notify("item/agentMessage/delta", { threadId, turnId, itemId: "m2", delta: "Done: hi." });
  item("item/completed", threadId, turnId, { type: "agentMessage", id: "m2", text: "Done: hi.", phase: "final_answer" });
  usage(threadId, turnId, 1200, 1100, 5);
  notify("turn/completed", { threadId, turn: { id: turnId, status: "completed", error: null } });
}

const forks = new Map<string, unknown>();

async function handle(message: Json): Promise<void> {
  const method = typeof message.method === "string" ? message.method : null;
  if (!method) {
    const resolve = pending.get(Number(message.id));
    pending.delete(Number(message.id));
    resolve?.((message.result ?? {}) as Json);
    return;
  }
  const params = (message.params ?? {}) as Json;
  if (logFile) appendFileSync(logFile, `${JSON.stringify({ method, params })}\n`);
  if (message.id === undefined) return;
  const reply = (result: Json) => send({ id: message.id, result });
  waiters.get(method)?.shift()?.(params);
  switch (method) {
    case "initialize": return reply({ userAgent: "fake" });
    case "account/login/start":
      // As the real app-server: an API key cannot replace external ChatGPT auth before a logout.
      if (params.type === "apiKey" && externalAuth) return send({ id: message.id, error: { code: -32600, message: "External auth is active. Use account/login/start (chatgptAuthTokens) to update it or account/logout to clear it." } });
      externalAuth = params.type === "chatgptAuthTokens";
      return reply({ type: params.type });
    case "account/logout":
      externalAuth = false;
      return reply({});
    case "hooks/list": return reply({ data: [{ cwd: "/", hooks: [{ key: "hook-key", command: process.env.FAKE_CODEX_HOOK_COMMAND ?? "", currentHash: "hash-1", trustStatus: "untrusted" }] }] });
    case "thread/start": return reply({ thread: { id: `thread-${++threadCount}` } });
    case "thread/fork": {
      const id = `fork-${++threadCount}`;
      forks.set(id, scenario === "wrong-tip" ? "discarded" : params.lastTurnId);
      return reply({ thread: { id } });
    }
    case "thread/turns/list": {
      const tip = forks.get(String(params.threadId));
      if (tip) return reply({ data: [{ id: tip }], nextCursor: null });
      const turn = { id: "kept", status: "completed", completedAt: 123, items: [{ type: "agentMessage", text: "kept answer" }] };
      return reply({ data: scenario === "ambiguous" ? [turn, { ...turn, id: "other" }] : [turn], nextCursor: null });
    }
    case "thread/resume":
      if (process.env.FAKE_CODEX_RESUME_FAIL) return send({ id: message.id, error: { code: -32600, message: "no rollout found" } });
      return reply({ thread: { id: params.threadId } });
    case "turn/steer":
      if (scenario === "rejected-steer") return send({ id: message.id, error: { code: -32600, message: "turn ended" } });
      return reply({});
    case "turn/start": {
      const turnId = `turn-${nextId++}`;
      if (scenario === "blocked-start" && turnId === "turn-1000") {
        const threadId = String(params.threadId);
        notify("turn/started", { threadId, turn: { id: "previous" } });
        await request("item/tool/call", { threadId, turnId, callId: "early", tool: "chrono", arguments: {} });
        return reply({ turn: { id: turnId, status: "inProgress" } });
      }
      if (scenario === "early-tool") {
        const threadId = String(params.threadId);
        const command = { type: "commandExecution", id: "early", command: "true" };
        notify("item/started", { threadId, item: command });
        notify("item/completed", { threadId, item: { ...command, status: "completed", exitCode: 0 } });
        reply({ turn: { id: turnId, status: "inProgress" } });
        const steer = await waitFor("turn/steer");
        item("item/started", threadId, turnId, { type: "userMessage", id: "u2", clientId: steer.clientUserMessageId, content: steer.input });
        notify("turn/completed", { threadId, turn: { id: turnId, status: "completed" } });
        return;
      }
      reply({ turn: { id: turnId, status: "inProgress" } });
      void runTurn(String(params.threadId), turnId, (params.input ?? []) as Json[]);
      return;
    }
    default: return reply({});
  }
}

let buffer = "";
process.stdin.on("data", chunk => {
  buffer += chunk.toString();
  let newline: number;
  while ((newline = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line) void handle(JSON.parse(line) as Json);
  }
});
process.stdin.on("end", () => process.exit(0));
