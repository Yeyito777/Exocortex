import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultExocortexConfig, writeExocortexConfig, type SafetyConfig } from "@exocortex/shared/config";
import { saveVoiceClips } from "../../../voice-clips";
import { runsOwnAgentLoop, voiceMarker } from "@exocortex/shared/messages";
import { estimateApiKeyRequestCostUsd, resetApiKeyUsageForTest, apiKeyUsage } from "../api-key-usage";
import { setOpenAIUsageFetchForTest } from "../usage";
import { getToolDefs } from "../../../tools/registry";
import { clearProviderAuth, saveProviderAuth } from "../../../store";
import { runAgentLoop, type ToolExecutor } from "../../../agent";
import type { ActiveContext, ApiMessage } from "../../../messages";
import { assertBoundedContextReplay, lostSessionInput, compactContextMessages, estimateContextTokens, isActiveContextCompatible, isContextWindowError, needsPortableCheckpoint, shouldAutoCompact } from "../../../context-compaction";
import { AuthError, ContextWindowProviderError, NonRetryableProviderError, classifyNetworkFailure } from "../../errors";
import type { ProviderRound, QueuedInput, QueuedInputOffers, StreamCallbacks } from "../../types";
import "../../catalog";
import { getMaxContext } from "../../registry";
import { codexHandlesRequest, streamCodexMessage } from "./api";
import { DISABLED_CODEX_FEATURES, codexHookCommand, setCodexHarnessForTest, usesCodexHarness, writeCodexConfig } from "./binary";
import { setProviderProxyRoute } from "../../../provider-proxy/route";
import { codexFingerprint, codexHistoryItems, codexInstructionsItem, codexShape, codexToolShape, planCodexPrompt, planCodexThread, resetThreadHeadsForTest, setThreadHead, splitCodexPending, threadHead } from "./prompt";
import { codexHookOutput, codexToolDenial } from "./safety";
import { CodexAppServer, currentCodexServer, setCodexServerFactoryForTest, type CodexThreadListener } from "./server";
import { codexToolCall, codexToolResult, createCodexStreamState, discardUnfinishedText, finishCodexTurn, noteQueuedInputTaken, patchText, pushCodexNotification, unwrapShellCommand } from "./stream";
import { codexEffort, codexServiceTier, codexTurnRunning, runCodexTurn, setCodexTurnWatchForTest, translateCodexError } from "./turn";

const FIXTURES = join(import.meta.dir, "test-fixtures");
let dir: string;
let wrapper: string;
let requestLog: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "codex-test-"));
  wrapper = join(dir, "codex");
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${join(FIXTURES, "fake-codex.ts")}" "$@"\n`);
  chmodSync(wrapper, 0o755);
});

afterEach(() => {
  setCodexServerFactoryForTest(null);
  setCodexTurnWatchForTest(null);
  setCodexHarnessForTest(null);
  resetThreadHeadsForTest();
  delete process.env.FAKE_CODEX_SCENARIO;
  delete process.env.FAKE_CODEX_RESUME_FAIL;
});

function useFakeServer(scenario = "tools", afterRestart = scenario): void {
  requestLog = join(dir, `requests-${Math.random().toString(36).slice(2)}.jsonl`);
  process.env.FAKE_CODEX_SCENARIO = scenario;
  setCodexServerFactoryForTest(() => {
    const server = new CodexAppServer({ binary: wrapper, home: join(dir, "home"), env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_SCENARIO: scenario, FAKE_CODEX_HOOK_COMMAND: codexHookCommand() } });
    scenario = afterRestart;
    return server;
  });
}

type Notifications = [method: string, params: Record<string, unknown>][];
type ScriptedTurn = Notifications | ((listener: CodexThreadListener) => Promise<void>);

/** An in-process app-server with one notification list or script per turn. Returns the requests it gets. */
function useScriptedServer(...turns: ScriptedTurn[]): { method: string; params: Record<string, unknown> }[] {
  return scriptedServer(undefined, ...turns);
}

type StartupHook = (method: string, params: Record<string, unknown>) => Promise<unknown>;

function scriptedServer(startup: StartupHook | undefined, ...turns: ScriptedTurn[]): { method: string; params: Record<string, unknown> }[] {
  const received: { method: string; params: Record<string, unknown> }[] = [];
  let listener: CodexThreadListener | null = null;
  setCodexServerFactoryForTest(() => ({
    closed: false,
    rpc: { isClosed: false, pid: 0 },
    loadedThreads: new Set<string>(),
    ready: async () => { if (startup) await startup("ready", {}); },
    close() {},
    listen(_threadId: string, next: CodexThreadListener) { listener = next; return () => { listener = null; }; },
    async request(method: string, params: Record<string, unknown>) {
      received.push({ method, params });
      if (startup) {
        const reply = await startup(method, params);
        if (reply) return reply;
      }
      if (method === "thread/start") return { thread: { id: "t1" } };
      if (method !== "turn/start") return {};
      queueMicrotask(() => {
        const frames = turns.shift() ?? [];
        if (typeof frames === "function") return void frames(listener!);
        for (const [name, params] of frames) {
          const frame = name === "exocortex/serverExited" ? params : { threadId: "t1", turnId: "turn-1", ...params };
          if (name === "item/tool/call") void listener?.onToolCall(frame);
          else listener?.onNotification(name, frame);
        }
      });
      return { turn: { id: "turn-1" } };
    },
  }) as unknown as CodexAppServer);
  return received;
}

function requests(): { method: string; params: Record<string, unknown> }[] {
  if (!existsSync(requestLog)) return [];
  return readFileSync(requestLog, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
}

function replay(file: string, cb: Partial<StreamCallbacks> = {}, omit?: (method: string, params: Record<string, unknown>) => boolean) {
  const rounds: ProviderRound[] = [];
  const text: string[] = [];
  const rates: number[] = [];
  let now = 0;
  const state = createCodexStreamState({
    onText: chunk => { text.push(chunk); },
    onThinking: () => {},
    onProviderRound: round => { rounds.push(round); },
    onGenerationRate: rate => { rates.push(rate); },
    ...cb,
  }, { cwd: "/work", threadId: "thread-x", fingerprint: "fp", model: "gpt-6.2-astra", accountKey: "api-key:test", now: () => now });
  for (const line of readFileSync(join(FIXTURES, file), "utf8").trim().split("\n")) {
    const message = JSON.parse(line) as { method: string; params: Record<string, unknown> & { emittedAtMs?: number } };
    const item = message.params.item as { startedAtMs?: number; completedAtMs?: number } | undefined;
    now = item?.completedAtMs ?? item?.startedAtMs ?? now + 1;
    if (omit?.(message.method, message.params)) continue;
    pushCodexNotification(state, message.method, message.params);
  }
  return { state, rounds, text, rates, result: finishCodexTurn(state) };
}

const toolDefs = [{ name: "chrono", description: "Scheduler.", input_schema: { type: "object", properties: {} } }];

describe("Codex turn translation", () => {
  test("a recorded turn becomes exec_command/host-tool rounds with resume marks, usage and rates", () => {
    resetApiKeyUsageForTest();
    const { rounds, text, rates, result } = replay("turn-tools.jsonl");
    expect(rounds).toHaveLength(3);
    expect(rounds[0].messages[0].content).toMatchObject([
      { type: "text", text: "I’ll run the steps in order." },
      { type: "tool_use", name: "exec_command", input: { cmd: "wc -l hello.txt", workdir: "/work" } },
    ]);
    expect(rounds[0].messages[1].content).toMatchObject([{ type: "tool_result", content: "2 hello.txt\n", is_error: false }]);
    expect(rounds[2].messages[0].content).toMatchObject([{ type: "tool_use", name: "probe_tool" }]);
    expect(rounds[2].messages[1].content).toMatchObject([{ type: "tool_result", content: "probe_tool says: PEACH-9" }]);
    for (const round of rounds) expect(round.messages.at(-1)?.providerData?.codex).toMatchObject({ threadId: "thread-x", cwd: "/work", fingerprint: "fp" });
    expect(text.join("")).toContain("PEACH-9");
    expect(result.transcriptMessages).toHaveLength(1);
    expect(result.assistantProviderData?.codex?.mark).toBeTruthy();
    expect(result.accountedUsage).toEqual({ inputTokens: 55_965, cachedInputTokens: 41_852, cacheMissInputTokens: 14_101, outputTokens: 141, requests: 4 });
    expect(result.inputTokens).toBe(14_104);
    expect(rates.length).toBeGreaterThan(0);
    for (const rate of rates) expect(rate).toBeLessThan(1000);
    const spend = apiKeyUsage("api-key:test", "test").today;
    expect(spend.requests).toBe(4);
    expect(spend.unpricedRequests).toBe(0);
    expect(spend.estimatedCostUsd).toBeGreaterThan(0);
  });

  test("a missed commentary delta is restored before the first tool checkpoint", () => {
    const updates: unknown[] = [];
    const { rounds } = replay("turn-tools.jsonl", {
      onBlocksUpdate: blocks => { updates.push(blocks); },
    }, (method, params) => method === "item/agentMessage/delta" && params.delta === " steps");
    const intro = { type: "text" as const, text: "I’ll run the steps in order." };
    expect(rounds[0].blocks[0]).toEqual(intro);
    expect(rounds[0].messages[0].content).toMatchObject([intro, { type: "tool_use", name: "exec_command" }]);
    expect(updates).toEqual([[intro]]);
  });

  test("losing adjacent commentary completion and command start keeps the introduction before the command", () => {
    let omitted = 0;
    const { rounds, result } = replay("turn-tools.jsonl", {}, (method, params) => {
      const item = params.item as { type: string; phase?: string } | undefined;
      if ((omitted === 0 && method === "item/completed" && item?.phase === "commentary")
          || (omitted === 1 && method === "item/started" && item?.type === "commandExecution")) {
        omitted++;
        return true;
      }
      return false;
    });
    expect(omitted).toBe(2);
    expect(rounds[0].messages[0].content).toMatchObject([
      { type: "text", text: "I’ll run the steps in order." },
      { type: "tool_use", name: "exec_command" },
    ]);
    expect(rounds[1].blocks.map(block => block.type)).toEqual(["tool_call", "tool_result"]);
    expect(result.text).toContain("PEACH-9");
  });

  test("a gap extending from a commentary completion to the turn summary cannot hide the answer", () => {
    let gap = false;
    const { rounds, result } = replay("turn-tools.jsonl", {}, (method, params) => {
      if (method === "item/completed" && (params.item as { phase?: string })?.phase === "commentary") gap = true;
      return gap && method !== "turn/completed";
    });
    expect(rounds).toHaveLength(0);
    expect(result.text).toContain("PEACH-9");
    expect(result.transcriptMessages?.[0].content).toMatchObject([
      { type: "text", text: "I’ll run the steps in order." }, { type: "text", text: expect.stringContaining("PEACH-9") },
    ]);
  });

  test.each([99, 100, undefined])("a late command with no later start (%s) leaves live commentary intact", startedAtMs => {
    const rounds: ProviderRound[] = [];
    const state = createCodexStreamState({
      onText() {}, onThinking() {}, onProviderRound: round => { rounds.push(round); },
    }, { cwd: "/work", threadId: "late-command", fingerprint: "fp", model: "gpt-6.3-astra", accountKey: null });
    const intro = { type: "agentMessage", id: "m", phase: "commentary", startedAtMs: 100 };
    pushCodexNotification(state, "item/started", { item: intro });
    pushCodexNotification(state, "item/agentMessage/delta", { itemId: intro.id, delta: "Check" });
    pushCodexNotification(state, "item/completed", { item: {
      type: "commandExecution", id: "c", command: "build", status: "completed", startedAtMs, exitCode: 0,
    } });
    pushCodexNotification(state, "item/completed", { item: { ...intro, text: "Checking." } });
    expect(rounds[0].blocks.map(block => block.type)).toEqual(["tool_call", "tool_result"]);
    expect(finishCodexTurn(state).text).toBe("Checking.");
  });

  test.each(["final_answer", undefined])("a summary for another item cannot displace a live %s reply", phase => {
    const state = createCodexStreamState({ onText() {}, onThinking() {} },
      { cwd: "/work", threadId: "conflict", fingerprint: "fp", model: "gpt-6.3-astra", accountKey: null });
    pushCodexNotification(state, "item/started", { item: { type: "agentMessage", id: "m", phase } });
    pushCodexNotification(state, "item/agentMessage/delta", { itemId: "m", delta: "Current." });
    pushCodexNotification(state, "turn/completed", { turn: {
      status: "completed", items: [{ type: "agentMessage", id: "old", phase: "final_answer", text: "Earlier." }],
    } });
    expect(finishCodexTurn(state).text).toBe("Current.");
  });

  test("a missing reasoning summary part is repaired once before the answer", () => {
    const updates: unknown[] = [];
    const state = createCodexStreamState({
      onText() {}, onThinking() {}, onBlocksUpdate: blocks => { updates.push(blocks); },
    }, { cwd: "/work", threadId: "reasoning", fingerprint: "fp", model: "gpt-6.3-astra", accountKey: null });
    const item = { type: "reasoning", id: "r", summary: ["One.", "Two.", "Three."] };
    const delta = (part: string) => pushCodexNotification(state, "item/reasoning/summaryTextDelta", { itemId: item.id, delta: part });
    delta("One.");
    pushCodexNotification(state, "item/reasoning/summaryPartAdded", { itemId: item.id });
    delta("Three.");
    pushCodexNotification(state, "item/completed", { item });
    pushCodexNotification(state, "item/completed", { item });
    pushCodexNotification(state, "item/completed", { item: { type: "agentMessage", id: "a", phase: "final_answer", text: "Done." } });
    const result = finishCodexTurn(state);
    const thinking = "One.\n\nTwo.\n\nThree.";
    expect(result.thinking).toBe(thinking);
    expect(result.transcriptMessages?.[0].content).toEqual([
      { type: "thinking", thinking, signature: "" }, { type: "text", text: "Done." },
    ]);
    expect(updates).toEqual([[{ type: "thinking", text: thinking, signature: "" }]]);
  });

  test("a command left running holds its round open; a patch and the command close it together", () => {
    const { rounds, result } = replay("turn-background.jsonl");
    expect(rounds).toHaveLength(1);
    const [assistant, user] = rounds[0].messages;
    expect((assistant.content as { type: string; name?: string }[]).filter(block => block.type === "tool_use").map(block => block.name)).toEqual(["exec_command", "apply_patch"]);
    expect(user.content).toMatchObject([
      { type: "tool_result", content: "Success. Updated the following files:\nA /work/notes.md" },
      { type: "tool_result", content: "tick 1\ntick 2\ntick 3\ntick 4\ntick 5\ntick 6\n" },
    ]);
    expect(result.text).toContain("notes.md");
  });

  test.each(["still running", "late result", "yielded"])("a finished final answer stays after the background command and its usage (%s)", end => {
    const rounds: ProviderRound[] = [];
    const state = createCodexStreamState({
      onText: () => {}, onThinking: () => {}, onProviderRound: round => { rounds.push(round); },
    }, { cwd: "/work", threadId: "late", fingerprint: "fp", model: "gpt-6.3-astra", accountKey: null });
    const command = { type: "commandExecution", id: "c1", command: "build", source: "unifiedExecStartup" };
    const answer = { type: "agentMessage", id: "m1", phase: "final_answer" };
    pushCodexNotification(state, "item/started", { item: command });
    pushCodexNotification(state, "thread/tokenUsage/updated", { tokenUsage: { last: { inputTokens: 100, outputTokens: 7 } } });
    if (end === "yielded") noteQueuedInputTaken(state);
    pushCodexNotification(state, "item/started", { item: answer });
    pushCodexNotification(state, "item/agentMessage/delta", { itemId: answer.id, delta: "Built" });
    pushCodexNotification(state, "item/completed", { item: { ...answer, text: "Built." } });
    pushCodexNotification(state, "thread/tokenUsage/updated", { tokenUsage: { last: { inputTokens: 120, outputTokens: 2 } } });
    if (end !== "still running") pushCodexNotification(state, "item/completed", { item: { ...command, exitCode: 0, aggregatedOutput: "ok" } });
    expect(discardUnfinishedText(state)).toEqual([{ type: "text", text: "Built." }]);
    const result = finishCodexTurn(state, "turn-1");
    expect(result.text).toBe("Built.");
    expect(result.transcriptMessages?.[0].content).toEqual([{ type: "text", text: "Built." }]);
    expect(result.assistantProviderData?.codex?.completedTurnId).toBe("turn-1");
    expect(rounds.map(round => round.outputTokens)).toEqual(end === "yielded" ? [7, 0] : [7]);
    expect(rounds.at(-1)?.inputTokens).toBe(100);
    expect(rounds.at(-1)?.messages[1].content).toMatchObject([{ type: "tool_result", content: end === "still running" ? "[Still running when the turn ended.]" : "ok" }]);
    expect(result.accountedUsage).toMatchObject({ requests: 2, inputTokens: 220, outputTokens: 9 });
  });

  test("an already returned host result joins before the report and its late notification does not duplicate it", () => {
    const rounds: ProviderRound[] = [];
    const state = createCodexStreamState({
      onText: () => {}, onThinking: () => {}, onProviderRound: round => { rounds.push(round); },
    }, { cwd: "/work", threadId: "host", fingerprint: "fp", model: "gpt-6.3-astra", accountKey: null });
    const item = { type: "dynamicToolCall", id: "host-1", tool: "client_bash", arguments: {} };
    pushCodexNotification(state, "item/started", { item });
    state.hostResults.set(item.id, { name: item.tool, input: item.arguments, output: "failed", isError: true });
    noteQueuedInputTaken(state);
    expect(rounds[0].messages[1].content).toMatchObject([{ tool_use_id: item.id, content: "failed", is_error: true }]);
    pushCodexNotification(state, "item/completed", { item });
    expect(rounds).toHaveLength(1);
    expect(finishCodexTurn(state).blocks).toEqual([]);
  });

  test("tool items map to Exocortex's OpenAI tool names", () => {
    expect(unwrapShellCommand("/usr/bin/zsh -lc 'echo '\\''hi'\\'''")).toBe("echo 'hi'");
    expect(unwrapShellCommand(`/bin/bash -lc "sed -i 's/a/b/' \\"x\\""`)).toBe(`sed -i 's/a/b/' "x"`);
    expect(unwrapShellCommand("ls -la")).toBe("ls -la");
    expect(codexToolCall({ type: "commandExecution", command: "/bin/zsh -lc 'a | b'", commandActions: [{ command: "a" }, { command: "b" }], cwd: "/w" })).toEqual({ name: "exec_command", input: { cmd: "a | b", workdir: "/w" } });
    expect(patchText([
      { path: "/w/new.txt", kind: { type: "add" }, diff: "one\ntwo\n" },
      { path: "/w/old.txt", kind: { type: "update", move_path: null }, diff: "--- a/old.txt\n+++ b/old.txt\n@@ -1 +1 @@\n-x\n+y\n" },
      { path: "/w/gone.txt", kind: { type: "delete" }, diff: "" },
    ])).toBe("*** Begin Patch\n*** Add File: /w/new.txt\n+one\n+two\n*** Update File: /w/old.txt\n@@ -1 +1 @@\n-x\n+y\n*** Delete File: /w/gone.txt\n*** End Patch");
    expect(codexToolResult({ type: "commandExecution", status: "completed", aggregatedOutput: "boom", exitCode: 2 })).toEqual({ output: "boom\n[exit code 2]", isError: true });
    expect(codexToolResult({ type: "commandExecution", status: "declined", aggregatedOutput: "" }).isError).toBe(true);
    expect(codexToolCall({ type: "webSearch", query: "codex" })).toEqual({ name: "WebSearch", input: { query: "codex" } });
    expect(codexToolCall({ type: "agentMessage" })).toBeNull();
  });
});

describe("Codex prompt planning", () => {
  const cwd = "/work";
  const mark = (threadId: string, value: string, fingerprint = "fp") => ({ codex: { threadId, mark: value, cwd, fingerprint } });

  test("an oversized lost thread keeps dialogue and recent tool pairs in a bounded checkpoint", async () => {
    setCodexHarnessForTest(true);
    const messages: ApiMessage[] = [
      { role: "user", content: "original requirement" },
      { role: "assistant", content: [
        { type: "text", text: "earlier progress" },
        { type: "tool_use", name: "read", id: "old", input: { data: "x".repeat(100_000) } },
      ] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "old", content: "old output" }] },
      { role: "assistant", content: [{ type: "tool_use", name: "read", id: "new", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "new", content: "latest output" }], providerData: mark("lost", "m") },
      { role: "user", content: "latest request" },
    ];
    const model = "gpt-6.3-astra";
    const tokens = estimateContextTokens(messages, "openai");
    expect(lostSessionInput(messages, 100, 10_000, "openai", model)).toBe(messages);
    const recovery = lostSessionInput(messages, tokens, 10_000, "openai", model);
    expect(recovery.slice(-3)).toEqual(messages.slice(-3));
    expect(recovery[1].content).toEqual([{ type: "text", text: "earlier progress" }]);
    expect(JSON.stringify(recovery)).not.toContain("old output");
    expect(messages[1].content).toHaveLength(2);
    const result = await compactContextMessages(recovery, {
      provider: "openai", model, contextLimit: 10_000, reason: "context_error",
      streamMessageFn: async (_, input) => {
        expect(estimateContextTokens(input, "openai")).toBeLessThan(10_000);
        expect(JSON.stringify(input)).toContain("original requirement");
        expect(JSON.stringify(input)).toContain("latest output");
        return { text: "handoff", thinking: "", stopReason: "stop", blocks: [], toolCalls: [] };
      },
    });
    expect(result.kind).toBe("plaintext");
    expect(JSON.stringify(result.messages)).toContain("latest request");
    expect(planCodexPrompt(result.messages, cwd).resume).toBeNull();
  });

  test("a lost thread recovers from a conversation whose dialogue alone exceeds the ceiling", () => {
    const limit = 272_000;
    const model = "gpt-6.3-astra";
    // The shape of a week-long manager conversation: thousands of rounds, each
    // with prose, a call and a big result; ~630k tokens of dialogue, millions in all.
    const messages: ApiMessage[] = [{ role: "user", content: `opening request ${"r".repeat(200_000)}` }];
    for (let i = 0; i < 1_400; i++) {
      messages.push(
        { role: "user", content: `wake ${i} ${"u".repeat(900)}` },
        { role: "assistant", content: [{ type: "text", text: `progress ${i} ${"p".repeat(900)}` }, { type: "tool_use", name: "read", id: `t${i}`, input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: "o".repeat(12_000) }], providerData: mark("lost", `m${i}`) },
      );
    }
    messages.push({ role: "user", content: "latest request" });
    const dialogueOnly = messages.filter(m => typeof m.content === "string" || m.content.some(b => b.type === "text"));
    expect(estimateContextTokens(dialogueOnly, "openai")).toBeGreaterThan(2 * limit);

    const recovery = lostSessionInput(messages, estimateContextTokens(messages, "openai"), limit, "openai", model);
    const tokens = estimateContextTokens(recovery, "openai");
    expect(tokens).toBeLessThan(limit * 1.02);
    expect(tokens).toBeGreaterThan(limit * 0.8);
    expect(() => assertBoundedContextReplay(tokens, limit)).not.toThrow();
    expect(String(recovery[0].content)).toStartWith("opening request");
    expect(recovery.at(-1)).toEqual(messages.at(-1)!);
    const text = JSON.stringify(recovery);
    expect(text).toContain("older messages between the opening request");
    expect(text).toContain("progress 1399 ");
    expect(text).not.toContain("progress 3 ");
    // Dialogue stays in order and every result kept has its call.
    const seen = [...text.matchAll(/progress (\d+) /g)].map(m => Number(m[1]));
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    const calls = new Set([...text.matchAll(/"id":"(t\d+)"/g)].map(m => m[1]));
    for (const [, id] of text.matchAll(/"tool_use_id":"(t\d+)"/g)) expect(calls.has(id)).toBe(true);

    // One enormous newest message cannot break the bound either.
    const huge = [...messages, { role: "user" as const, content: "h".repeat(4_000_000) }];
    const cut = lostSessionInput(huge, estimateContextTokens(huge, "openai"), limit, "openai", model);
    expect(estimateContextTokens(cut, "openai")).toBeLessThan(limit * 1.02);
    expect(JSON.stringify(cut)).toContain("cut here");
  });

  test("rewording a tool keeps its threads; a changed schema, instruction or account does not", () => {
    const tools = getToolDefs(["attach", "exo", "send_user_message"], undefined, "openai");
    const at = (list: typeof tools, extra: object = {}): ApiMessage[] => [{
      role: "assistant", content: "done",
      providerData: { codex: { threadId: "worded", mark: "head", cwd, fingerprint: codexFingerprint("system", list), ...extra } },
    }];
    setThreadHead("worded", "head");

    // A mark that carries the shape survives any rewording.
    const reworded = structuredClone(tools);
    for (const tool of reworded) tool.description += " Reworded.";
    (reworded.find(t => t.name === "exo")!.input_schema.properties as Record<string, { description: string }>).status.description = "Other words.";
    const marked = at(tools, { shape: codexShape("system", tools) });
    expect(planCodexThread(marked, cwd, "system", reworded).resume?.threadId).toBe("worded");
    expect(planCodexThread(at(tools), cwd, "system", reworded).resume).toBeNull();
    expect(planCodexThread(marked, cwd, "changed", tools).resume).toBeNull();
    expect(planCodexThread(marked, cwd, "system", tools, "chatgpt:two").resume).toBeNull();
    expect(planCodexThread(marked, cwd, "system", tools.slice(1)).resume).toBeNull();
    const extended = structuredClone(tools);
    (extended.find(t => t.name === "exo")!.input_schema.properties as Record<string, unknown>).extra = { type: "string", description: "New." };
    expect(planCodexThread(marked, cwd, "system", extended).resume).toBeNull();
    // A parameter called "description" is part of the shape.
    const named = (key: string) => [{ name: "t", description: "", input_schema: { type: "object", properties: { [key]: { type: "string" } } } }] as unknown as typeof tools;
    expect(codexShape("system", named("description"))).not.toBe(codexShape("system", named("other")));

    // Dec 21 2026: marks without a shape, whose exo tool named Opus 5.5 as its example (and attach took no drawings).
    const before = JSON.parse(JSON.stringify(tools).replace("claude-opus-5-6", "claude-opus-5-5")
      .replace(" or .ansi drawings to", " to").replaceAll("Image, audio, video or .ansi", "Image, audio or video")
      .replace(" An .ansi file is shown as drawn, in character cells, and live: rewriting it changes what the user sees.", "")) as typeof tools;
    expect(before).not.toEqual(tools);
    const plan = planCodexThread(at(before), cwd, "system", tools);
    expect(plan.resume?.threadId).toBe("worded");
    expect(plan.shape).toBe(codexShape("system", tools));
  });

  test("other instructions keep a thread with the same tools and account", () => {
    const at = (extra: object): ApiMessage[] => [
      { role: "assistant", content: "done", providerData: { codex: { threadId: "told-before", mark: "head", cwd, fingerprint: codexFingerprint("before", toolDefs, "one"), ...extra } } },
      { role: "user", content: "go" },
    ];
    setThreadHead("told-before", "head");
    const marked = at({ shape: codexShape("before", toolDefs, "one"), toolShape: codexToolShape(toolDefs, "one") });
    expect(planCodexThread(marked, cwd, "before", toolDefs, "one").newInstructions).toBe(false);
    expect(planCodexThread(marked, cwd, "after", toolDefs, "one")).toMatchObject({ resume: { threadId: "told-before" }, pending: [marked[1]], newInstructions: true });
    expect(planCodexThread(marked, cwd, "after", toolDefs, "two")).toMatchObject({ resume: null, pending: marked, newInstructions: false });
    expect(planCodexThread(marked, cwd, "after", [], "one").resume).toBeNull();

    // A mark without toolShape is checked against what Codex recorded when the thread started.
    const home = join(dir, "recorded");
    const plan = (messages: ApiMessage[], tools = toolDefs) => planCodexThread(messages, cwd, "after", tools, "one", home);
    const old = at({ shape: codexShape("before", toolDefs, "one") });
    expect(plan(old).resume).toBeNull();
    mkdirSync(join(home, "sessions/2026/12/24"), { recursive: true });
    const said = (text: string) => ({ type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text }] } });
    writeFileSync(join(home, "sessions/2026/12/24/rollout-2026-12-24T20-51-53-told-before.jsonl"),
      [{ type: "session_meta", payload: {} }, said("You are Codex."), said("before\n\n# Exocortex tools\n\nHints."), said("later")].map(line => JSON.stringify(line)).join("\n") + "\n");
    expect(plan(old)).toMatchObject({ resume: { threadId: "told-before" }, newInstructions: true });
    expect(plan(at({}))).toMatchObject({ resume: { threadId: "told-before" }, newInstructions: true });
    expect(plan(old, []).resume).toBeNull();
    expect(plan(at({ shape: codexShape("something else", toolDefs, "one"), fingerprint: "x" })).resume).toBeNull();
  });

  test("recognizes structured and wrapped remote compact overflow errors", () => {
    expect(isContextWindowError(translateCodexError({ message: "full", codexErrorInfo: "contextWindowExceeded" }))).toBe(true);
    expect(isContextWindowError(translateCodexError({
      message: "Error running remote compact task: Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.",
    }))).toBe(true);
    expect(isContextWindowError(new Error("Error running remote compact task: disconnected"))).toBe(false);
  });

  test("a description upgrade for audio preserves the exact pre-upgrade thread", () => {
    const tools = getToolDefs(["attach", "send_user_message"], undefined, "openai");
    const previous = structuredClone(tools);
    const attach = previous.find(t => t.name === "attach")!;
    attach.description = "Show local image or video files (PNG, JPEG, GIF, WebP; MP4, MOV, WebM, MKV, animated GIF) to the user, inline at the end of your current message. A video shows as its poster frame, which the user can play in their terminal with sound; you only get a text description of it. Up to 8 files per call. Files are copied when attached, so later edits to them do not change what the user sees.";
    for (const tool of previous) {
      const props = tool.input_schema.properties as Record<string, { description: string }>;
      const field = props.paths ?? props.attachments;
      field.description = field.description.replace("Image, audio, video or .ansi", "Image or video");
    }
    const fp = codexFingerprint("system", previous);
    setThreadHead("earlier", "head");
    const messages: ApiMessage[] = [{ role: "assistant", content: "done", providerData: mark("earlier", "head", fp) }];
    expect(planCodexThread(messages, cwd, "system", tools).resume?.threadId).toBe("earlier");
    expect(planCodexThread(messages, cwd, "changed", tools).resume).toBeNull();
    expect(tools.find(t => t.name === "attach")!.description).toContain("playable waveform");
  });

  test("continues from the head but cannot fork an unidentified intermediate mark", () => {
    const messages: ApiMessage[] = [
      { role: "user", content: "one" },
      { role: "assistant", content: [{ type: "text", text: "ok" }], providerData: mark("t1", "m1") },
      { role: "user", content: "two" },
    ];
    setThreadHead("t1", "m1");
    expect(planCodexPrompt(messages, cwd, "fp")).toEqual({ resume: mark("t1", "m1").codex, pending: [messages[2]] });
    expect(planCodexPrompt(messages, "/elsewhere", "fp").resume).toBeNull();
    expect(planCodexPrompt(messages, cwd, "other-instructions").resume).toBeNull();
    setThreadHead("t1", "m2");
    expect(planCodexPrompt(messages, cwd, "fp")).toEqual({ resume: null, pending: messages });
  });

  test("history goes in as Responses items without reasoning; trailing user messages are the turn's input", () => {
    const pending: ApiMessage[] = [
      { role: "user", content: "earlier" },
      { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "exec_command", input: { cmd: "ls" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "a.txt" }] },
      { role: "assistant", content: [{ type: "text", text: "There is a.txt." }], providerData: { openai: { reasoningItems: [{ id: "rs_1", encryptedContent: "x", summaries: [] }] } } },
      { role: "user", content: [{ type: "text", text: "look" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==" } }] },
    ];
    const { history, input } = splitCodexPending(pending);
    expect(history).toHaveLength(4);
    expect(input).toEqual([
      { type: "text", text: "look", text_elements: [] },
      { type: "image", url: expect.stringMatching(/^data:image\/png;base64,/) },
    ]);
    const items = codexHistoryItems(history);
    expect(items.map(item => item.type)).toEqual(["message", "function_call", "function_call_output", "message"]);
    expect(splitCodexPending(pending.slice(0, 4)).input[0]).toMatchObject({ type: "text", text: expect.stringContaining("interrupted") });
  });

  test("instructions and host tools fingerprint the thread", () => {
    expect(codexFingerprint("a", toolDefs)).toBe(codexFingerprint("a", toolDefs));
    expect(codexFingerprint("a", toolDefs)).not.toBe(codexFingerprint("b", toolDefs));
    expect(codexFingerprint("a", toolDefs)).not.toBe(codexFingerprint("a", []));
  });
});

describe("Codex safety hook", () => {
  const safety: SafetyConfig = { enabled: true, bash: [{ reason: "Not that repo.", patterns: ["*gh repo delete*exocortex*"] }], write: ["*/do-not-write/*"] };

  test("refuses denied commands and patches, leaves host tools and the rest alone", () => {
    expect(codexToolDenial({ tool_name: "Bash", tool_input: { command: "gh repo delete me/exocortex --yes" } }, safety)).toContain("Not that repo.");
    expect(codexToolDenial({ tool_name: "Bash", tool_input: { command: "ls" } }, safety)).toBeNull();
    expect(codexToolDenial({ tool_name: "apply_patch", tool_input: { command: "*** Begin Patch\n*** Add File: /x/do-not-write/a\n+1\n*** End Patch" }, cwd: "/x" }, safety)).not.toBeNull();
    expect(codexToolDenial({ tool_name: "chrono", tool_input: {} }, safety)).toBeNull();
    expect(JSON.parse(codexHookOutput("no"))).toEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "no" } });
    expect(codexHookOutput(null)).toBe("");
  });

  test("the Codex home config keeps the key in memory, turns the replaced features off and installs the hook", () => {
    const path = writeCodexConfig(join(dir, "config-home"));
    const text = readFileSync(path, "utf8");
    expect(text).toContain(`cli_auth_credentials_store = "ephemeral"`);
    for (const feature of DISABLED_CODEX_FEATURES) expect(text).toContain(`${feature} = false`);
    expect(text).toMatch(/\[agents\]\nenabled = false/);
    expect(text).toContain("[[hooks.PreToolUse]]");
    expect(text).toContain("hook.ts");
  });
});

describe("Codex request routing and settings", () => {
  test("only conversation turns with tools run on Codex, and only when the harness is on", () => {
    const turn = { tools: toolDefs, tracking: { source: "conversation" as const, conversationId: "c1" } };
    setCodexHarnessForTest(false);
    expect(codexHandlesRequest("gpt-6.2-astra", turn)).toBe(false);
    expect(runsOwnAgentLoop("openai")).toBe(false);
    setCodexHarnessForTest(true);
    expect(usesCodexHarness()).toBe(true);
    expect(runsOwnAgentLoop("openai")).toBe(true);
    expect(codexHandlesRequest("gpt-6.2-astra", turn)).toBe(true);
    expect(codexHandlesRequest("gpt-6.2-astra", { ...turn, tools: [] })).toBe(false);
    expect(codexHandlesRequest("gpt-6.2-astra", { ...turn, compaction: true })).toBe(false);
    expect(codexHandlesRequest("gpt-6.2-astra", { ...turn, preferHttp: true })).toBe(false);
    expect(codexHandlesRequest("gpt-6.2-astra", { tools: toolDefs, tracking: { source: "title" as never, conversationId: "c1" } })).toBe(false);
    // Under /proxy only Exocortex's own requests can use the forwarder: turns stay native.
    setProviderProxyRoute("openai", { provider: "openai", alias: "mac", baseUrl: "http://127.0.0.1:1/openai", token: "fwd" });
    try {
      expect(codexHandlesRequest("gpt-6.3-astra", turn)).toBe(false);
    } finally {
      setProviderProxyRoute("openai", null);
    }
    expect(codexHandlesRequest("gpt-6.3-astra", turn)).toBe(true);
  });

  test("an OpenAI-native checkpoint is never replayed into Codex, which re-ids what it is given", () => {
    const active: ActiveContext = {
      version: 1, kind: "openai_native", provider: "openai", model: "gpt-6.2-astra", accountScope: "acct",
      messages: [], transcriptHistoryCount: 0, transcriptPrefixHash: "", windowId: "w", windowNumber: 1, compactedAt: 0, compactionCount: 1,
    };
    setCodexHarnessForTest(false);
    expect(isActiveContextCompatible(active, "openai", "gpt-6.2-astra", "acct")).toBe(true);
    expect(needsPortableCheckpoint(active, "openai", "gpt-6.2-astra", "acct")).toBe(false);
    setCodexHarnessForTest(true);
    expect(isActiveContextCompatible(active, "openai", "gpt-6.2-astra", "acct")).toBe(false);
    expect(needsPortableCheckpoint(active, "openai", "gpt-6.2-astra", "acct")).toBe(true);
    expect(isActiveContextCompatible({ ...active, kind: "plaintext" }, "openai", "gpt-6.2-astra", "acct")).toBe(true);
  });

  test("Ultra is plain max; fast is priority; errors map to what Exocortex acts on", () => {
    expect(codexEffort("persistent", "gpt-6.3-astra")).toBe("persistent");
    expect(codexEffort("ultra", "gpt-6.2-astra")).toBe("max");
    expect(codexEffort("max", "gpt-6.2-astra")).toBe("max");
    expect(codexEffort("low", "gpt-6.2-astra")).toBe("low");
    expect(codexEffort(undefined, "gpt-6.2-astra")).toBeUndefined();
    expect(codexServiceTier("fast", "gpt-6.2-astra")).toEqual({ wire: "priority", billing: "fast" });
    expect(codexServiceTier(undefined, "gpt-6.2-astra")).toEqual({ wire: null, billing: "standard" });
    const message = "Please re-authenticate with your hardware key and try your request again.";
    for (const codexErrorInfo of [null, "unauthorized", { responseStreamDisconnected: { httpStatusCode: null } }]) {
      const error = translateCodexError({ message, codexErrorInfo });
      expect(error).toBeInstanceOf(NonRetryableProviderError);
      expect(error.message).toBe(`Codex: ${message}`);
    }
    expect(translateCodexError({ message: "bad key", codexErrorInfo: "unauthorized" })).toBeInstanceOf(AuthError);
    expect(translateCodexError({ message: "spent", codexErrorInfo: "apiKeySpendLimitExceeded" })).toBeInstanceOf(NonRetryableProviderError);
    // The same errors on a ChatGPT login do not talk about an API key.
    const rejected = translateCodexError({ message: "expired", codexErrorInfo: "unauthorized" }, "chatgptAuthTokens");
    expect(rejected).toBeInstanceOf(AuthError);
    expect(rejected.message).toBe("The ChatGPT login was rejected by Codex: expired. Log in again with `/login openai`.");
    const limited = translateCodexError({ message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded" }, "chatgptAuthTokens");
    expect(limited).toBeInstanceOf(NonRetryableProviderError);
    expect(limited.message).toBe("ChatGPT usage limit reached: You've hit your usage limit.");
    expect(translateCodexError({ message: "long", codexErrorInfo: "contextWindowExceeded" })).toBeInstanceOf(ContextWindowProviderError);
    expect(classifyNetworkFailure(translateCodexError({ message: "dropped", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } }))).toBe("maybe_network");
    expect(classifyNetworkFailure(translateCodexError({ message: "503", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 503 } } }))).toBeNull();
  });

  test("GPT-6.2 Astra and GPT-6.1 Terra are priced", () => {
    expect(estimateApiKeyRequestCostUsd({ model: "gpt-6.2-astra", inputTokens: 100_000, cachedInputTokens: 0, cacheMissInputTokens: 0, outputTokens: 100_000, serviceTier: "standard" })).toBeCloseTo(4.8, 5);
    expect(estimateApiKeyRequestCostUsd({ model: "gpt-6.1-terra", inputTokens: 100_000, cachedInputTokens: 0, cacheMissInputTokens: 0, outputTokens: 100_000, serviceTier: "standard" })).toBeCloseTo(0.6, 5);
  });
});

describe("Codex turns on the app-server", () => {
  const cwd = "/work";
  function turnCallbacks(rounds: ProviderRound[], extra: Partial<StreamCallbacks> = {}): StreamCallbacks {
    return { onText: () => {}, onThinking: () => {}, onProviderRound: round => { rounds.push(round); }, ...extra };
  }
  const executor: ToolExecutor = async calls => calls.map(call => ({ toolCallId: call.id, toolName: call.name, output: `ran ${call.name}`, isError: false }));

  test("signs in with the key, trusts the hook, starts a thread and runs host tools through the executor", async () => {
    useFakeServer();
    const rounds: ProviderRound[] = [];
    const result = await runCodexTurn("conv-1", [{ role: "user", content: "go" }], "gpt-6.2-astra", turnCallbacks(rounds), {
      system: "Be brief.", tools: toolDefs, workingDirectory: cwd, toolExecutor: executor, effort: "ultra", serviceTier: "fast",
    }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
    expect(result.text).toContain("Done: hi.");
    expect(result.thinking).toBe("Wrapping up");
    expect(rounds).toHaveLength(2);
    expect(rounds[1].messages[1].content).toMatchObject([{ type: "tool_result", tool_use_id: "d1", content: "ran chrono" }]);
    const sent = requests();
    const methods = sent.map(r => r.method);
    expect(methods.slice(0, 5)).toEqual(["initialize", "initialized", "hooks/list", "config/value/write", "account/login/start"]);
    expect(sent.find(r => r.method === "account/login/start")?.params).toEqual({ type: "apiKey", apiKey: "sk-test" });
    expect(sent.find(r => r.method === "config/value/write")?.params).toMatchObject({ keyPath: `hooks.state."hook-key".trusted_hash`, value: "hash-1" });
    const start = sent.find(r => r.method === "thread/start")!.params;
    expect(start).toMatchObject({ model: "gpt-6.2-astra", cwd, approvalPolicy: "never", sandbox: "danger-full-access", dynamicTools: [{ type: "function", name: "chrono" }] });
    expect(String(start.developerInstructions)).toContain("Be brief.");
    expect(sent.find(r => r.method === "turn/start")?.params).toMatchObject({ effort: "max", serviceTierForTurn: "priority", summary: "auto", input: [{ type: "text", text: "go" }] });
    expect(methods).not.toContain("thread/inject_items");

    // The next turn continues the same thread with only the new message.
    const history: ApiMessage[] = [
      { role: "user", content: "go" },
      ...rounds.flatMap(round => round.messages),
      ...result.transcriptMessages!,
      { role: "user", content: "again" },
    ];
    const next = await runCodexTurn("conv-1", history, "gpt-6.2-astra", turnCallbacks([]), {
      system: "Be brief.", tools: toolDefs, workingDirectory: cwd, toolExecutor: executor,
    }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
    expect(next.text).toContain("Done: hi.");
    const after = requests();
    expect(after.filter(r => r.method === "thread/start")).toHaveLength(1);
    expect(after.filter(r => r.method === "account/login/start")).toHaveLength(1);
    expect(after.filter(r => r.method === "turn/start").at(-1)?.params.input).toEqual([{ type: "text", text: "again", text_elements: [] }]);
  }, 10_000);

  test("a turn on the ChatGPT login reports that login's errors", async () => {
    useScriptedServer([["turn/completed", { turn: { id: "turn-1", status: "failed", error: { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded" } } }]]);
    const tokens = { accessToken: "at", chatgptAccountId: "acct", chatgptPlanType: null };
    await expect(runCodexTurn("conv-limit", [{ role: "user", content: "go" }], "gpt-6.3-astra", turnCallbacks([]), { tools: toolDefs, workingDirectory: cwd }, {
      auth: { type: "chatgptAuthTokens", ...tokens }, refresher: async () => tokens, accountKey: null, threadScope: "chatgpt:acct",
    })).rejects.toThrow("ChatGPT usage limit reached: You've hit your usage limit.");
  });

  test.each(["missing", "cut off", "gap", "complete", "replayed"] as const)("a successful turn summary restores the final answer exactly once (item %s)", async delivery => {
    const answer = { type: "agentMessage", id: "answer", phase: "final_answer", text: "All done." };
    const frames: Notifications = [
      ["item/completed", { item: { type: "agentMessage", id: "intro", phase: "commentary", text: "Checking." } }],
      ["item/agentMessage/delta", { itemId: "lost", delta: "Abandoned" }],
      ["error", { willRetry: true, error: { message: "Reconnecting..." } }],
    ];
    if (delivery !== "missing") frames.push(["item/agentMessage/delta", { itemId: answer.id, delta: "All" }]);
    if (delivery === "gap") frames.push(["item/agentMessage/delta", { itemId: answer.id, delta: "ne." }]);
    if (delivery === "complete" || delivery === "replayed") frames.push(["item/completed", { item: answer }]);
    if (delivery === "replayed") frames.push(
      ["item/started", { item: { ...answer, text: "" } }],
      ["item/agentMessage/delta", { itemId: answer.id, delta: "All done." }],
      ["item/completed", { item: answer }],
    );
    frames.push(
      ["turn/completed", { turn: { id: "stale", status: "completed", items: [{ ...answer, text: "Stale" }] } }],
      ["turn/completed", { turn: { id: "turn-1", status: "completed", itemsView: "summary", items: [answer] } }],
    );
    useScriptedServer(frames);
    let live = "";
    const result = await runCodexTurn("conv-summary", [{ role: "user", content: "go" }], "gpt-6.3-astra", turnCallbacks([], {
      onText: text => { live += text; }, onRetry: () => { live = ""; },
      onBlocksUpdate: blocks => { live = blocks.map(block => block.type === "text" ? block.text : "").join(""); },
    }), { tools: toolDefs, workingDirectory: cwd }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
    expect(live).toBe("Checking.All done.");
    expect(result.text).toBe("Checking.\n\nAll done.");
    expect(result.transcriptMessages).toMatchObject([{ role: "assistant", content: [
      { type: "text", text: "Checking." }, { type: "text", text: "All done." },
    ], providerData: { codex: { completedTurnId: "turn-1" } } }]);
  });

  test.each(["open", "late"] as const)("a successful turn summary keeps a truncated reply after its tool round (%s)", async end => {
    const answer = { type: "agentMessage", id: "answer", phase: "final_answer" };
    const tool = { type: "commandExecution", source: "unifiedExecStartup", id: "build", command: "build" };
    const frames: Notifications = [
      ["item/started", { item: tool }],
      ["thread/tokenUsage/updated", { tokenUsage: { last: { inputTokens: 100, outputTokens: 7 } } }],
      ["item/started", { item: answer }],
      ["item/agentMessage/delta", { itemId: answer.id, delta: "Built" }],
      ["thread/tokenUsage/updated", { tokenUsage: { last: { inputTokens: 120, outputTokens: 2 } } }],
    ];
    if (end === "late") frames.push(["item/completed", { item: { ...tool, status: "completed", exitCode: 0, aggregatedOutput: "ok" } }]);
    frames.push(["turn/completed", { turn: { id: "turn-1", status: "completed", itemsView: "summary", items: [{ ...answer, text: "Built." }] } }]);
    useScriptedServer(frames);
    const rounds: ProviderRound[] = [];
    const result = await runCodexTurn("conv-summary", [{ role: "user", content: "go" }], "gpt-6.3-astra", turnCallbacks(rounds),
      { tools: toolDefs, workingDirectory: cwd }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
    expect(rounds).toHaveLength(1);
    expect(rounds[0].blocks.map(block => block.type)).toEqual(["tool_call", "tool_result"]);
    expect(rounds[0]).toMatchObject({ inputTokens: 100, outputTokens: 7 });
    expect(result.transcriptMessages?.[0].content).toEqual([{ type: "text", text: "Built." }]);
    expect(result.accountedUsage).toMatchObject({ requests: 2, inputTokens: 220, outputTokens: 9 });
  });

  test.each(["final", "missing reasoning end", "commentary", "abandoned"])("a turn without a summary ends with one tool still open (%s)", async shape => {
    const tool = { type: "dynamicToolCall", id: "tool", tool: "probe", arguments: {} };
    const answer = { type: "agentMessage", id: "answer", phase: shape === "commentary" ? "commentary" : "final_answer" };
    const frames: Notifications = [
      ["item/started", { item: tool }],
      ["thread/tokenUsage/updated", { tokenUsage: { last: { inputTokens: 100, outputTokens: 7 } } }],
    ];
    if (shape === "missing reasoning end") frames.push(["item/reasoning/summaryTextDelta", { itemId: "r", delta: "Checked." }]);
    frames.push(
      ["item/started", { item: answer }],
      ["item/agentMessage/delta", { itemId: answer.id, delta: "Done." }],
    );
    if (shape === "abandoned") frames.push(
      ["error", { willRetry: true, error: { message: "Reconnecting..." } }],
      ["item/agentMessage/delta", { itemId: answer.id, delta: "Stale." }],
    );
    frames.push(
      ["thread/tokenUsage/updated", { tokenUsage: { last: { inputTokens: 120, outputTokens: 2 } } }],
      ["turn/completed", { turn: { id: "turn-1", status: "completed" } }],
    );
    useScriptedServer(frames);
    const rounds: ProviderRound[] = [];
    const done = await runCodexTurn("conv-end", [{ role: "user", content: "go" }], "gpt-6.3-astra", turnCallbacks(rounds),
      { tools: toolDefs, workingDirectory: cwd }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
    const final = shape === "final" || shape === "missing reasoning end";
    expect(done.text).toBe(final ? "Done." : "");
    expect(done.transcriptMessages?.[0].content).toEqual(final ? [{ type: "text", text: "Done." }] : []);
    expect(rounds).toHaveLength(1);
    expect(rounds[0].blocks.filter(block => block.type === "text")).toEqual(shape === "commentary" ? [{ type: "text", text: "Done." }] : []);
    expect(rounds[0].blocks.filter(block => block.type === "thinking")).toEqual(shape === "missing reasoning end" ? [{ type: "thinking", text: "Checked.", signature: "" }] : []);
    expect(rounds[0].outputTokens).toBe(final ? 7 : 9);
    expect(done.accountedUsage).toMatchObject({ outputTokens: 9, requests: 2 });
  });

  test("a failed turn summary cannot publish an answer", async () => {
    const answer = { type: "agentMessage", id: "answer", phase: "final_answer", text: "Stale." };
    useScriptedServer([
      ["turn/completed", { turn: { id: "turn-1", status: "failed", error: { message: "lost" }, items: [answer] } }],
    ]);
    const rounds: ProviderRound[] = [];
    const live: string[] = [];
    await expect(runCodexTurn("conv-summary", [{ role: "user", content: "go" }], "gpt-6.3-astra",
      turnCallbacks(rounds, { onText: text => { live.push(text); } }),
      { tools: toolDefs, workingDirectory: cwd }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null })).rejects.toThrow("lost");
    expect(live).toEqual([]);
    expect(rounds).toEqual([]);
  });

  test("a reply cut off by a dropped stream is not kept beside the one Codex samples again", async () => {
    useScriptedServer([
      ["turn/started", { turn: { id: "turn-1" } }],
      ["item/agentMessage/delta", { itemId: "m0", delta: "Looking." }],
      ["item/completed", { item: { type: "agentMessage", id: "m0", text: "Looking." } }],
      ["item/agentMessage/delta", { itemId: "m1", delta: "The answer is fo" }],
      ["error", { willRetry: true, error: { message: "Reconnecting... 1/5" } }],
      ["item/agentMessage/delta", { itemId: "m2", delta: "The answer is forty-two." }],
      ["item/completed", { item: { type: "agentMessage", id: "m2", text: "The answer is forty-two." } }],
      ["turn/completed", { turn: { id: "turn-1", status: "completed" } }],
    ]);
    const updates: unknown[] = [];
    const result = await runCodexTurn("conv-drop", [{ role: "user", content: "?" }], "gpt-6.2-astra", turnCallbacks([], {
      onRetry: () => { updates.push("reset"); },
      onBlocksUpdate: blocks => { updates.push(blocks); },
    }), { tools: toolDefs, workingDirectory: cwd }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
    // What had finished before the drop stays.
    expect(updates).toEqual(["reset", [{ type: "text", text: "Looking." }]]);
    expect(result.transcriptMessages?.map(message => message.content)).toEqual([[{ type: "text", text: "Looking." }, { type: "text", text: "The answer is forty-two." }]]);
    expect(result.text).toBe("Looking.\n\nThe answer is forty-two.");
  });

  test.each([
    ["agentMessage", true], ["agentMessage", false], ["reasoning", true], ["reasoning", false],
  ] as const)("late %s frames cannot bring an abandoned item back into a retry (first delta received: %s)", async (type, received) => {
    const delta = type === "agentMessage" ? "item/agentMessage/delta" : "item/reasoning/summaryTextDelta";
    const complete = (id: string, value: string) => ({ item: type === "agentMessage" ? { type, id, text: value } : { type, id, summary: [value] } });
    useScriptedServer([
      received ? [delta, { itemId: "old", delta: "Drop" }] : ["item/started", { item: { type, id: "old" } }],
      ["error", { willRetry: true, error: { message: "Reconnecting..." } }],
      [delta, { itemId: "current", delta: "Ret" }],
      ["item/started", { item: { type, id: "old" } }],
      [delta, { itemId: "old", delta: " me" }],
      ["item/completed", complete("old", "Drop me")],
      ["item/completed", complete("current", "Retry.")],
      ["item/completed", complete("current", "Retry.")],
      ["turn/completed", { turn: { id: "turn-1", status: "completed" } }],
    ]);
    const live: string[] = [];
    const result = await runCodexTurn("conv-late-retry", [{ role: "user", content: "go" }], "gpt-6.3-astra", turnCallbacks([], {
      onText: text => { live.push(text); }, onThinking: text => { live.push(text); }, onRetry: () => { live.length = 0; },
    }), { tools: toolDefs, workingDirectory: cwd }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
    expect(live.join("")).toBe("Retry.");
    expect(result[type === "agentMessage" ? "text" : "thinking"]).toBe("Retry.");
    expect(result.blocks).toHaveLength(1);
  });

  test("a fresh start after a retry can reuse an id and unidentified items never suppress one another", async () => {
    useScriptedServer([
      ["item/agentMessage/delta", { itemId: "retry", delta: "Abandoned" }],
      ["error", { willRetry: true, error: { message: "Reconnecting..." } }],
      ["item/started", { item: { type: "agentMessage", id: "retry" } }],
      ["item/completed", { item: { type: "agentMessage", id: "retry", text: "Fresh." } }],
      ["item/completed", { item: { type: "agentMessage", text: "Next." } }],
      ["item/completed", { item: { type: "agentMessage", text: "Done." } }],
      ["turn/completed", { turn: { id: "turn-1", status: "completed" } }],
    ]);
    const result = await runCodexTurn("conv-reused-id", [{ role: "user", content: "go" }], "gpt-6.3-astra", turnCallbacks([]),
      { tools: toolDefs, workingDirectory: cwd }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
    expect(result.text).toBe("Fresh.\n\nNext.\n\nDone.");
  });

  test("a repeated command start and result cannot open a second round in the middle of an answer", async () => {
    const command = { type: "commandExecution", id: "c1", command: "build", source: "unifiedExecStartup" };
    const done = { ...command, status: "completed", exitCode: 0 };
    useScriptedServer([
      ["item/started", { item: command }], ["item/completed", { item: done }],
      ["item/agentMessage/delta", { itemId: "answer", delta: "Built" }],
      ["item/started", { item: command }], ["item/completed", { item: done }],
      ["item/completed", { item: { type: "agentMessage", id: "answer", text: "Built." } }],
      ["turn/completed", { turn: { id: "turn-1", status: "completed" } }],
    ]);
    const rounds: ProviderRound[] = [];
    const result = await runCodexTurn("conv-repeat-command", [{ role: "user", content: "go" }], "gpt-6.3-astra", turnCallbacks(rounds),
      { tools: toolDefs, workingDirectory: cwd }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
    expect(rounds).toHaveLength(1);
    expect(result.text).toBe("Built.");
  });

  for (const retry of [false, true]) {
    test(`a background command ending mid-reply leaves the answer intact (retry=${retry})`, async () => {
      const command = { type: "commandExecution", id: "c1", command: "build", source: "unifiedExecStartup" };
      const script: Notifications = [
        ["item/started", { item: command }],
        ["item/agentMessage/delta", { itemId: "m1", delta: "The answer is fo" }],
        ["item/completed", { item: { ...command, status: "completed", exitCode: 0 } }],
      ];
      if (retry) script.push(["error", { willRetry: true, error: { message: "Reconnecting..." } }]);
      const text = "The answer is forty-two.";
      useScriptedServer([...script,
        ["item/completed", { item: { type: "agentMessage", id: retry ? "m2" : "m1", text } }],
        ["turn/completed", { turn: { id: "turn-1", status: "completed" } }],
      ]);
      const rounds: ProviderRound[] = [];
      const updates: unknown[] = [];
      const result = await runCodexTurn("conv-overlap", [{ role: "user", content: "?" }], "gpt-6.3-astra",
        turnCallbacks(rounds, { onBlocksUpdate: blocks => { updates.push(blocks); } }), { tools: toolDefs, workingDirectory: cwd },
        { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
      const blocks = [...rounds.flatMap(round => round.blocks), ...result.blocks];
      expect(blocks.filter(block => block.type === "text")).toEqual([{ type: "text", text }]);
      expect(updates).toEqual([[{ type: "text", text: "The answer is fo" }]]);
      expect(result.text).toBe(text);
      expect(result.transcriptMessages?.[0].content).toEqual([{ type: "text", text }]);
    });
  }

  test("a reconnect inside the turn does not count committed rounds' tokens twice", async () => {
    const usage = (outputTokens: number): [string, Record<string, unknown>] =>
      ["thread/tokenUsage/updated", { tokenUsage: { last: { inputTokens: 1_000, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens } } }];
    const command = { type: "commandExecution", id: "c1", command: "ls", cwd };
    useScriptedServer([
      ["item/started", { item: command }],
      usage(5_000),
      ["item/completed", { item: { ...command, status: "completed", aggregatedOutput: "ok", exitCode: 0 } }],
      ["error", { willRetry: true, error: { message: "Reconnecting... 1/5" } }],
      ["item/completed", { item: { type: "agentMessage", id: "m1", text: "Done." } }],
      usage(10),
      ["turn/completed", { turn: { id: "turn-1", status: "completed" } }],
    ]);
    const noop = () => {};
    const result = await runAgentLoop([{ role: "user", content: "go" }], "openai", "gpt-6.2-astra", {
      onBlockStart: noop, onTextChunk: noop, onThinkingChunk: noop, onSignature: noop, onToolCall: noop,
      onToolResult: noop, onTokensUpdate: noop, onContextUpdate: noop, onHeaders: noop,
    }, {
      tools: toolDefs,
      workingDirectory: cwd,
      streamMessageFn: (_provider, messages, model, callbacks, options) =>
        runCodexTurn("conv-tokens", messages, model, callbacks, options ?? {}, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null }),
    });
    expect({ tokens: result.tokens, lastOutputTokens: result.lastOutputTokens }).toEqual({ tokens: 5_010, lastOutputTokens: 10 });
  });

  test("runs on the ChatGPT login's tokens, answers refreshes from Exocortex, and re-signs in across login switches", async () => {
    useFakeServer("refresh");
    resetApiKeyUsageForTest();
    const refreshes: [string, string | null][] = [];
    const refresher = async (rejected: string, previousAccountId: string | null) => {
      refreshes.push([rejected, previousAccountId]);
      return { accessToken: "at-2", chatgptAccountId: "acct-1", chatgptPlanType: null };
    };
    const chatgpt = (accessToken: string) => ({
      auth: { type: "chatgptAuthTokens" as const, accessToken, chatgptAccountId: "acct-1", chatgptPlanType: null },
      refresher, accountKey: null, threadScope: "chatgpt:acct-1",
    });
    const options = { system: "Be brief.", tools: toolDefs, workingDirectory: cwd, toolExecutor: executor };
    const rounds: ProviderRound[] = [];
    const first = await runCodexTurn("conv-gpt", [{ role: "user", content: "go" }], "gpt-6.3-astra", turnCallbacks(rounds), options, chatgpt("at-1"));
    expect(first.text).toContain("Done: hi.");
    expect(requests().find(r => r.method === "account/login/start")?.params).toEqual({ type: "chatgptAuthTokens", accessToken: "at-1", chatgptAccountId: "acct-1", chatgptPlanType: null });
    expect(refreshes).toEqual([["at-1", "acct-1"]]);
    expect(requests().find(r => r.method === "fake/refreshAnswer")?.params).toEqual({ accessToken: "at-2", chatgptAccountId: "acct-1", chatgptPlanType: null });
    // A ChatGPT turn is not API-key spend.
    expect(apiKeyUsage("api-key:test", "test").today.requests).toBe(0);

    const history: ApiMessage[] = [{ role: "user", content: "go" }, ...rounds.flatMap(round => round.messages), ...first.transcriptMessages!, { role: "user", content: "again" }];
    // The refreshed token is what Codex holds: the next turn does not sign in again.
    await runCodexTurn("conv-gpt", history, "gpt-6.3-astra", turnCallbacks([]), options, chatgpt("at-2"));
    expect(requests().filter(r => r.method === "account/login/start")).toHaveLength(1);
    expect(requests().filter(r => r.method === "thread/start")).toHaveLength(1);

    // To the API key: sign in with it, and a new thread (the old one belongs to the ChatGPT account).
    await runCodexTurn("conv-gpt", history, "gpt-6.3-astra", turnCallbacks([]), options, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
    expect(requests().filter(r => r.method === "account/login/start").at(-1)?.params).toEqual({ type: "apiKey", apiKey: "sk-test" });
    expect(requests().filter(r => r.method === "account/logout")).toHaveLength(1);
    expect(requests().filter(r => r.method === "thread/start")).toHaveLength(2);

    // And back to the ChatGPT login.
    await runCodexTurn("conv-gpt", history, "gpt-6.3-astra", turnCallbacks([]), options, chatgpt("at-2"));
    expect(requests().filter(r => r.method === "account/login/start").map(r => r.params.type)).toEqual(["chatgptAuthTokens", "apiKey", "chatgptAuthTokens"]);
  }, 15_000);

  test("Persistent resumes a compacted pre-upgrade thread without replaying its history", async () => {
    useFakeServer();
    const defs = (levels: string[]) => [...toolDefs, {
      name: "exo", description: "Delegate", input_schema: {
        properties: { args: { properties: { effort: { enum: levels } } } },
      },
    }];
    const scope = "chatgpt:one";
    const fingerprint = codexFingerprint("original", defs(["high", "ultra"]), scope);
    const tools = defs(["high", "ultra", "persistent"]);
    const messages: ApiMessage[] = [
      { role: "assistant", content: "earlier", providerData: { codex: { threadId: "existing", mark: "m1", cwd, fingerprint } } },
      { role: "user", content: "go" },
    ];
    setThreadHead("existing", "m1");
    expect(planCodexThread(messages, cwd, "changed", tools, scope).resume).toBeNull();
    expect(planCodexThread(messages, cwd, "original", tools, "chatgpt:two").resume).toBeNull();
    expect(planCodexThread(messages, cwd, "original", defs(["high", "persistent"]), scope).resume).toBeNull();
    const result = await runCodexTurn("conv-p", messages, "gpt-6.3-astra", turnCallbacks([]), {
      tools, system: "original", workingDirectory: cwd, toolExecutor: executor, effort: "persistent",
    }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null, threadScope: scope });
    expect(requests().find(r => r.method === "turn/start")?.params).toMatchObject({ threadId: "existing", effort: "persistent" });
    expect(requests().some(r => r.method === "thread/inject_items" || r.method === "thread/start")).toBe(false);
    expect(result.transcriptMessages?.at(-1)?.providerData?.codex?.fingerprint).toBe(fingerprint);
    expect(tools).toEqual(defs(["high", "ultra", "persistent"]));
  });

  test("editing after a completed turn forks its compacted window and sends only the edit", async () => {
    useFakeServer();
    const model = "gpt-6.3-astra";
    const options = { tools: toolDefs, workingDirectory: cwd, toolExecutor: executor };
    const auth = { auth: { type: "apiKey" as const, apiKey: "sk-test" }, accountKey: null };
    const rounds: ProviderRound[] = [];
    const first = await runCodexTurn("edit", [{ role: "user", content: "go" }], model, turnCallbacks(rounds), options, auth);
    const point = first.assistantProviderData!.codex!;
    expect(point.completedTurnId).toMatch(/^turn-/);
    for (const round of rounds) expect(round.messages.at(-1)?.providerData?.codex?.completedTurnId).toBeUndefined();
    setThreadHead(point.threadId, "later");
    const edit: ApiMessage = { role: "user", content: "edited" };
    const messages: ApiMessage[] = [
      { role: "user", content: "x".repeat(2_330_000) }, ...first.transcriptMessages!, edit,
    ];
    const plan = planCodexThread(messages, cwd, "", toolDefs);
    const limit = getMaxContext("openai", model);
    expect(limit).toBe(272_000);
    expect(shouldAutoCompact(estimateContextTokens(messages, "openai"), limit)).toBe(true);
    expect(plan.pending).toEqual([edit]);
    expect(shouldAutoCompact(estimateContextTokens(plan.pending, "openai"), limit)).toBe(false);
    expect(shouldAutoCompact(244_800, limit)).toBe(true);
    expect(planCodexThread(messages, cwd, "", toolDefs, "chatgpt:other").pending).toBe(messages);
    expect(planCodexThread(messages, "/other", "", toolDefs).pending).toBe(messages);
    expect(planCodexThread(messages, cwd, "changed", toolDefs).pending).toEqual([edit]);
    const result = await runCodexTurn("edit", messages, model, turnCallbacks([]), options, auth);
    const sent = requests();
    const fork = result.assistantProviderData!.codex!.threadId;
    expect(fork).not.toBe(point.threadId);
    expect(sent.find(r => r.method === "thread/fork")?.params).toMatchObject({
      threadId: point.threadId, lastTurnId: point.completedTurnId, model, cwd, excludeTurns: true,
    });
    expect(sent.filter(r => r.method === "turn/start").at(-1)?.params).toMatchObject({
      threadId: fork, input: [{ type: "text", text: "edited" }],
    });
    expect(sent.some(r => r.method === "thread/inject_items")).toBe(false);
    expect(planCodexThread([...messages, ...result.transcriptMessages!], cwd, "", toolDefs).resume?.threadId).toBe(fork);
  });

  test("changed instructions reach a thread that goes on, and the ones it compacts with", async () => {
    useFakeServer();
    const auth = { auth: { type: "apiKey" as const, apiKey: "sk-test" }, accountKey: null };
    const run = async (messages: ApiMessage[], system: string) => {
      const from = requests().length;
      const result = await runCodexTurn("told", messages, "gpt-6.3-astra", turnCallbacks([]), { tools: toolDefs, system, workingDirectory: cwd, toolExecutor: executor }, auth);
      return { sent: requests().slice(from).filter(r => /^(thread|turn)\/(start|resume|fork|inject_items)$/.test(r.method)), point: result.assistantProviderData!.codex! };
    };
    const go: ApiMessage = { role: "user", content: "go" };
    const told = (instructions: string) => ({ items: [codexInstructionsItem(instructions)] });
    const mark = { threadId: "kept-thread", mark: "m1", cwd, fingerprint: codexFingerprint("one", toolDefs), shape: codexShape("one", toolDefs), toolShape: codexToolShape(toolDefs) };
    setThreadHead("kept-thread", "m1");
    const at = (codex: typeof mark | Awaited<ReturnType<typeof run>>["point"]): ApiMessage[] => [{ role: "user", content: "x".repeat(2_000_000) }, { role: "assistant", content: "done", providerData: { codex } }, go];

    const resumed = await run(at(mark), "two");
    expect(resumed.sent.map(r => r.method)).toEqual(["thread/resume", "thread/inject_items", "turn/start"]);
    expect(resumed.sent[0].params).toMatchObject({ threadId: "kept-thread", developerInstructions: expect.stringMatching(/^two/) });
    expect(resumed.sent[1].params).toMatchObject(told(resumed.sent[0].params.developerInstructions as string));
    expect(resumed.point).toMatchObject({ threadId: "kept-thread", shape: codexShape("two", toolDefs), fingerprint: codexFingerprint("two", toolDefs) });

    expect((await run(at(resumed.point), "two")).sent.map(r => r.method)).toEqual(["turn/start"]);

    // The thread is loaded now: only a fork takes instructions to compact with.
    setThreadHead("kept-thread", resumed.point.mark);
    const forked = await run(at(resumed.point), "three");
    expect(forked.sent.map(r => r.method)).toEqual(["thread/fork", "thread/inject_items", "turn/start"]);
    expect(forked.sent[0].params).toMatchObject({ threadId: "kept-thread", developerInstructions: expect.stringMatching(/^three/) });
    expect(forked.point.threadId).toMatch(/^fork-/);
  });

  function legacyEdit(): ApiMessage[] {
    setThreadHead("original", "later");
    return [
      { role: "assistant", content: [{ type: "text", text: "kept answer" }],
        metadata: { ownerReply: false, startedAt: 120000, endedAt: 123999, model: "gpt-6.3-astra", tokens: 20 },
        providerData: { codex: { threadId: "original", mark: "old", cwd, fingerprint: codexFingerprint("", toolDefs) } } },
      { role: "user", content: "edited" },
    ];
  }

  test("an older final answer locates the exact completed turn before forking", async () => {
    useFakeServer();
    await runCodexTurn("legacy", legacyEdit(), "gpt-6.3-astra", turnCallbacks([]),
      { tools: toolDefs, workingDirectory: cwd, toolExecutor: executor }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
    expect(requests().find(r => r.method === "thread/fork")?.params).toMatchObject({ threadId: "original", lastTurnId: "kept" });
    expect(requests().some(r => r.method === "thread/start" || r.method === "thread/inject_items")).toBe(false);
  });

  for (const scenario of ["ambiguous", "wrong-tip"]) {
    test(`an unsafe fork (${scenario}) cannot replay the oversized archive or use the discarded turn`, async () => {
      useFakeServer(scenario);
      const messages = legacyEdit();
      messages.unshift({ role: "user", content: "x".repeat(1_200_000) });
      await expect(runCodexTurn("unsafe", messages, "gpt-6.3-astra", turnCallbacks([]),
        { tools: toolDefs, workingDirectory: cwd }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null },
      )).rejects.toBeInstanceOf(ContextWindowProviderError);
      const methods = requests().map(r => r.method);
      expect(methods.includes("thread/fork")).toBe(scenario === "wrong-tip");
      expect(methods).not.toContain("turn/start");
      expect(methods).not.toContain("thread/inject_items");
    });
  }

  test("a lost rollout cannot turn a small pending prompt into an oversized injection", async () => {
    useFakeServer();
    setCodexServerFactoryForTest(() => new CodexAppServer({ binary: wrapper, home: join(dir, "home"),
      env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_RESUME_FAIL: "1" } }));
    setThreadHead("lost", "m");
    const messages: ApiMessage[] = [
      { role: "assistant", content: "x".repeat(2_500_000), providerData: {
        codex: { threadId: "lost", mark: "m", cwd, fingerprint: codexFingerprint("", toolDefs) },
      } },
      { role: "user", content: "go" },
    ];
    await expect(runCodexTurn("lost", messages, "gpt-6.3-astra", turnCallbacks([]),
      { tools: toolDefs, workingDirectory: cwd }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null },
    )).rejects.toBeInstanceOf(ContextWindowProviderError);
    expect(requests().filter(r => r.method.startsWith("thread/")).map(r => r.method)).toEqual(["thread/resume"]);
  });

  test("voice recordings reach history, turn input and steering, then replay as text on a model switch", async () => {
    const id = crypto.randomUUID();
    const marker = voiceMarker(id);
    const base64 = Buffer.from("RIFF0000WAVEtest").toString("base64");
    const url = "data:audio/wav;base64," + base64;
    saveVoiceClips(marker, [{ id, base64, transcript: "spoken words" }]);
    const messages: ApiMessage[] = [
      { role: "user", content: marker },
      { role: "assistant", content: "noted" },
      { role: "user", content: [{ type: "text", text: marker }] },
    ];
    const done: Notifications = [
      ["item/completed", { item: { type: "agentMessage", id: "m", text: "Done." } }],
      ["turn/completed", { turn: { id: "turn-1", status: "completed" } }],
    ];
    const sent = useScriptedServer(async listener => {
      const notify = (method: string, params: Record<string, unknown>) => listener.onNotification(method, { threadId: "t1", turnId: "turn-1", ...params });
      notify("turn/started", { turn: { id: "turn-1" } });
      notify("item/started", { item: { type: "userMessage", id: "u1" } });
      const content = sent.find(r => r.method === "turn/start")?.params.input;
      notify("item/started", { item: { type: "userMessage", id: "u2", content } });
      for (const [method, params] of done) notify(method, params);
    }, done);
    const queue: QueuedInput[] = [
      { id: "q1", timing: "steer", text: marker },
      { id: "q2", timing: "steer", text: marker, automation: { kind: "exo_send" } },
    ];
    const taken: QueuedInput[] = [];
    const auth = { auth: { type: "apiKey" as const, apiKey: "sk-test" }, accountKey: null };
    const result = await runCodexTurn("conv-voice", messages, "gpt-6.3-astra", turnCallbacks([], {
      onQueuedInput: async inputs => { taken.push(...inputs); return []; },
    }), { workingDirectory: cwd, queuedInput: { pending: () => queue, subscribe: () => () => {} } }, auth);
    const input = sent.find(r => r.method === "turn/start")?.params.input;
    expect(input).toEqual([{ type: "text", text: expect.stringContaining(id + ".wav"), text_elements: [] }, { type: "audio", url }]);
    expect(sent.filter(r => r.method === "turn/steer").map(r => r.params.input)).toEqual([
      input, [{ type: "text", text: marker, text_elements: [] }],
    ]);
    expect(taken).toEqual([queue[0]]);
    expect(sent.find(r => r.method === "thread/inject_items")?.params.items).toMatchObject([
      { role: "user", content: [{ type: "input_text" }, { type: "input_audio", audio_url: url }] }, { role: "assistant" },
    ]);
    const beforeSwitch = sent.length;
    await runCodexTurn("conv-voice", [...messages, ...result.transcriptMessages!, { role: "user", content: marker }],
      "gpt-6.2-astra", turnCallbacks([]), { workingDirectory: cwd }, auth);
    expect(sent.slice(beforeSwitch).map(r => r.method)).toEqual(["thread/start", "thread/inject_items", "turn/start"]);
    expect(JSON.stringify(sent.slice(beforeSwitch))).not.toContain(base64);
    expect(sent.at(-1)?.params.input).toEqual([{ type: "text", text: "spoken words", text_elements: [] }]);
  });

  test("a new thread gets earlier history injected, and a failed resume falls back to a new thread", async () => {
    useFakeServer();
    process.env.FAKE_CODEX_RESUME_FAIL = "1";
    setThreadHead("lost-thread", "m1");
    const messages: ApiMessage[] = [
      { role: "user", content: "remember 7319" },
      { role: "assistant", content: [{ type: "text", text: "noted" }], providerData: { codex: { threadId: "lost-thread", mark: "m1", cwd, fingerprint: codexFingerprint("", toolDefs) } } },
      { role: "user", content: "what number?" },
    ];
    setCodexServerFactoryForTest(() => new CodexAppServer({ binary: wrapper, home: join(dir, "home"), env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_SCENARIO: "tools", FAKE_CODEX_RESUME_FAIL: "1" } }));
    await runCodexTurn("conv-2", messages, "gpt-6.2-astra", turnCallbacks([]), {
      tools: toolDefs, workingDirectory: cwd, toolExecutor: executor,
      wholeHistory: async input => [{ role: "user", content: "restored 7319" }, ...input.slice(1)],
    }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
    const sent = requests();
    expect(sent.map(r => r.method)).toContain("thread/resume");
    const inject = sent.find(r => r.method === "thread/inject_items")!.params;
    expect(JSON.stringify(inject.items)).toContain("restored 7319");
    expect((inject.items as { type: string; role?: string }[]).map(item => `${item.type}:${item.role}`)).toEqual(["message:user", "message:assistant"]);
    expect(sent.find(r => r.method === "turn/start")?.params.input).toEqual([{ type: "text", text: "what number?", text_elements: [] }]);
  }, 10_000);

  for (const early of [false, true]) {
    test(`a late command from a previous turn cannot take over or release queued input (early=${early})`, async () => {
      const start: Notifications[number] = ["turn/started", { turn: { id: "turn-1" } }];
      const late: Notifications[number] = ["item/completed", { turnId: "previous", item: {
        type: "commandExecution", id: "old", command: "build", source: "unifiedExecStartup", exitCode: 0,
      } }];
      const sent = useScriptedServer([
        early ? late : start,
        early ? start : late,
        ["item/completed", { item: { type: "agentMessage", id: "m1", text: "Done." } }],
        ["turn/completed", { turn: { id: "turn-1", status: "completed" } }],
        // Fail fast if the wrong turn id caused the actual completion to be ignored.
        ["exocortex/serverExited", { code: 0 }],
      ]);
      const rounds: ProviderRound[] = [];
      const result = await runCodexTurn("conv-late", [{ role: "user", content: "go" }], "gpt-6.3-astra", turnCallbacks(rounds), {
        tools: toolDefs, workingDirectory: cwd,
        queuedInput: { pending: () => [{ id: "q", text: "report", timing: "next-turn" }], subscribe: () => () => {} },
      }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
      expect(sent.some(request => request.method === "turn/steer")).toBe(false);
      expect(rounds).toEqual([]);
      expect(result.text).toBe("Done.");
    });
  }

  for (const early of [false, true]) {
    test(`a late host tool request cannot claim the current turn or run against it (early=${early})`, async () => {
      const start: Notifications[number] = ["turn/started", { turn: { id: "turn-1" } }];
      const stale: Notifications[number] = ["item/tool/call", { turnId: "previous", callId: "old", tool: "chrono", arguments: {} }];
      const sent = useScriptedServer([
        early ? stale : start,
        early ? start : stale,
        ["item/completed", { item: { type: "agentMessage", id: "m1", text: "Done." } }],
        ["turn/completed", { turn: { id: "turn-1", status: "completed" } }],
        ["exocortex/serverExited", { code: 0 }],
      ]);
      const executed: string[] = [];
      const result = await runCodexTurn("conv-late-host", [{ role: "user", content: "go" }], "gpt-6.3-astra", turnCallbacks([]), {
        tools: toolDefs, workingDirectory: cwd,
        toolExecutor: async calls => { executed.push(...calls.map(call => call.id)); return []; },
        queuedInput: { pending: () => [{ id: "q", text: "report", timing: "next-turn" }], subscribe: () => () => {} },
      }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
      expect(executed).toEqual([]);
      expect(sent.some(request => request.method === "turn/steer")).toBe(false);
      expect(result.text).toBe("Done.");
    });
  }

  test("the start response identifies the turn even if an earlier turn announces itself first", async () => {
    const sent = useScriptedServer([
      ["turn/started", { turnId: undefined, turn: { id: "previous" } }],
      ["item/tool/call", { callId: "current", tool: "chrono", arguments: {} }],
      ["item/completed", { item: { type: "agentMessage", id: "m1", text: "Done." } }],
      ["turn/completed", { turn: { id: "turn-1", status: "completed" } }],
      ["exocortex/serverExited", { code: 0 }],
    ]);
    const executed: string[] = [];
    const result = await runCodexTurn("conv-early-host", [{ role: "user", content: "go" }], "gpt-6.3-astra", turnCallbacks([]), {
      tools: toolDefs, workingDirectory: cwd,
      toolExecutor: async calls => { executed.push(...calls.map(call => call.id)); return []; },
      queuedInput: { pending: () => [{ id: "q", text: "report", timing: "next-turn" }], subscribe: () => () => {} },
    }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
    expect(executed).toEqual(["current"]);
    expect(sent.filter(request => request.method === "turn/steer").map(request => request.params.expectedTurnId)).toEqual(["turn-1"]);
    expect(result.text).toBe("Done.");
  });

  for (const status of ["completed", "failed", "interrupted"]) {
    test(`a failed dequeue deferred behind an open tool reaches the caller (${status})`, async () => {
      const queued: QueuedInput = { id: "q", text: "report", timing: "next-turn" };
      useScriptedServer([
        ["turn/started", { turn: { id: "turn-1" } }],
        ["item/started", { item: { type: "commandExecution", id: "c1", command: "ls" } }],
        ["item/started", { item: { type: "userMessage", id: "u2", clientId: queued.id } }],
        ["turn/completed", { turn: { id: "turn-1", status } }],
      ]);
      const rounds: ProviderRound[] = [];
      const turn = runCodexTurn("conv-dequeue", [{ role: "user", content: "go" }], "gpt-6.3-astra", turnCallbacks(rounds, {
        onQueuedInput: async () => { throw new Error("dequeue failed"); },
      }), {
        tools: toolDefs, workingDirectory: cwd,
        queuedInput: { pending: () => [queued], subscribe: () => () => {} },
      }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
      await expect(turn).rejects.toThrow("dequeue failed");
      expect(rounds).toHaveLength(1);
      expect(rounds[0].messages[1].content).toMatchObject([{ tool_use_id: "c1", is_error: status !== "completed" }]);
    });
  }

  test.each(["initial replay", "steer replay", "completion only", "both frames", "different image", "empty start", "no initial"] as const)(
    "one Codex user item can acknowledge at most one matching steer (%s)", async mode => {
      const queue: QueuedInput[] = ["q1", "q2"].map(id => ({ id, timing: "steer", text: "go" }));
      const prompt = { type: "userMessage", id: "u1", clientId: null, content: [{ type: "text", text: "go" }] };
      const steer = { ...prompt, id: "u2", clientId: mode === "steer replay" ? null : "q2", content: [...prompt.content] as unknown[] };
      if (mode === "different image") {
        queue[0].images = [{ mediaType: "image/png", base64: "YQ==", sizeBytes: 1 }];
        queue[1].images = [{ mediaType: "image/png", base64: "Yg==", sizeBytes: 1 }];
        steer.clientId = null;
        steer.content.push({ type: "image", url: "data:image/png;base64,Yg==" });
      }
      const frames: Notifications = [["turn/started", { turn: { id: "turn-1" } }]];
      if (mode !== "no initial") frames.push(["item/started", { item: prompt }], ["item/completed", { item: prompt }]);
      if (mode === "initial replay") frames.push(["item/started", { item: prompt }]);
      else {
        if (mode === "empty start") frames.push(["item/started", { item: { type: "userMessage", id: steer.id } }]);
        else if (mode === "no initial") frames.push(["item/started", { item: { ...steer, clientId: null } }]);
        else if (mode !== "completion only") frames.push(["item/started", { item: steer }]);
        if (mode === "steer replay") frames.push(["item/started", { item: steer }]);
        frames.push(["item/completed", { item: steer }]);
      }
      frames.push(["item/completed", { item: { type: "agentMessage", id: "m", text: "Done." } }],
        ["turn/completed", { turn: { id: "turn-1", status: "completed" } }]);
      const sent = useScriptedServer(frames);
      const events: string[] = [];
      await runCodexTurn("conv-receipts", [{ role: "user", content: "go" }], "gpt-6.3-astra", turnCallbacks([], {
        onQueuedInput: async inputs => { events.push(...inputs.map(input => input.id)); return []; },
        onText: text => { events.push(text); },
      }), {
        tools: toolDefs, workingDirectory: cwd, queuedInput: { pending: () => queue, subscribe: () => () => {} },
      }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
      if (mode === "different image") {
        const request = sent.find(entry => entry.method === "turn/steer" && entry.params.clientUserMessageId === "q2");
        expect(request?.params.input).toMatchObject(steer.content);
      }
      const expected = mode === "initial replay" ? [] : [mode === "steer replay" ? "q1" : "q2"];
      expect(events).toEqual([...expected, "Done."]);
    });

  test("a next-turn message arriving during a command joins after its results", async () => {
    useFakeServer("steer");
    const queue: QueuedInput[] = [];
    const listeners = new Set<() => void>();
    const taken: QueuedInput[][] = [];
    const order: string[] = [];
    const rounds: ProviderRound[] = [];
    let offers: QueuedInputOffers | undefined;
    const protectedDuring: boolean[] = [];
    const result = await runCodexTurn("conv-3", [{ role: "user", content: "go" }], "gpt-6.2-astra", turnCallbacks(rounds, {
      onToolCall: () => {
        queue.push({ id: "q1", text: "also say BANANA", timing: "next-turn" });
        for (const listener of listeners) listener();
        protectedDuring.push(!!offers?.has("q1"));
      },
      onProviderRound: round => {
        // The provider has taken it but the transcript is still waiting on the tool.
        protectedDuring.push(!!offers?.has("q1"));
        rounds.push(round);
        order.push("round");
      },
      onQueuedInput: async inputs => { taken.push(inputs); order.push("queued"); return inputs.map(input => ({ role: "user", content: input.text })); },
    }), {
      tools: toolDefs, workingDirectory: cwd, toolExecutor: executor,
      queuedInput: { pending: () => queue, subscribe: (listener, guard) => {
        offers = guard;
        listeners.add(listener);
        return () => { listeners.delete(listener); offers = undefined; };
      } },
    }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
    expect(protectedDuring).toEqual([true, true]);
    expect(offers).toBeUndefined();
    expect(requests().find(r => r.method === "turn/steer")?.params).toMatchObject({ clientUserMessageId: "q1", input: [{ type: "text", text: "also say BANANA" }] });
    expect(taken).toEqual([queue]);
    expect(order).toEqual(["round", "queued"]);
    expect(result.text).toContain("BANANA");
  }, 10_000);

  for (const scenario of ["mixed-steer", "rejected-steer", "early-tool"]) {
    test(`steers go immediately and next-turn inputs wait for a tool (${scenario})`, async () => {
      useFakeServer(scenario);
      const queue: QueuedInput[] = [{ id: "waiting", text: "report", timing: "next-turn" }];
      if (scenario !== "early-tool") queue.push({ id: "direct", text: "go", timing: "steer" });
      const order: string[] = [];
      let changed = () => {};
      let offers: QueuedInputOffers | undefined;
      await runCodexTurn("conv-timing", [{ role: "user", content: "go" }], "gpt-6.2-astra", turnCallbacks([], {
        onProviderRound: () => {
          order.push("round");
          queue.push({ id: "later", text: "wait for another tool", timing: "next-turn" });
          changed();
        },
        onQueuedInput: async inputs => {
          order.push(...inputs.map(input => input.id));
          changed();
          return inputs.map(input => ({ role: "user", content: input.text }));
        },
      }), {
        tools: toolDefs, workingDirectory: cwd, toolExecutor: executor,
        queuedInput: { pending: () => queue, subscribe: (listener, guard) => { changed = listener; offers = guard; return () => {}; } },
      }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
      const sent = requests().filter(r => r.method === "turn/steer").map(r => r.params.clientUserMessageId);
      if (scenario === "rejected-steer") {
        expect(offers?.has("direct")).toBe(false);
        expect(sent).toEqual(["direct"]);
        expect(order).toEqual([]);
      } else {
        const direct = scenario === "mixed-steer" ? ["direct"] : [];
        expect(sent).toEqual([...direct, "waiting"]);
        expect(order).toEqual([...direct, "round", "waiting"]);
      }
    });
  }

  test("turn completion cuts off later frames in the same batch, including host calls and retries", async () => {
    useScriptedServer([
      ["turn/completed", { turnId: undefined, turn: { id: "previous", status: "completed" } }],
      ["item/agentMessage/delta", { itemId: "m1", delta: "Finished." }],
      ["thread/tokenUsage/updated", { tokenUsage: { last: { inputTokens: 100, outputTokens: 4 } } }],
      ["turn/completed", { turnId: undefined, turn: { id: "turn-1", status: "completed" } }],
      ["error", { willRetry: true, error: { message: "Reconnecting..." } }],
      ["item/tool/call", { callId: "late", tool: "chrono", arguments: {} }],
      ["item/completed", { item: { type: "agentMessage", id: "late", text: "Stale." } }],
      ["thread/tokenUsage/updated", { tokenUsage: { last: { inputTokens: 100, outputTokens: 4 } } }],
    ]);
    const events: string[] = [];
    const result = await runCodexTurn("conv-terminal", [{ role: "user", content: "go" }], "gpt-6.3-astra", turnCallbacks([], {
      onText: text => { events.push(text); },
      onRetry: () => { events.push("retry"); },
    }), {
      tools: toolDefs, workingDirectory: cwd,
      toolExecutor: async calls => { events.push(...calls.map(call => call.id)); return []; },
    }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
    expect(events).toEqual(["Finished."]);
    expect(result.text).toBe("Finished.");
    expect(result.accountedUsage).toMatchObject({ inputTokens: 100, outputTokens: 4, requests: 1 });
  });

  test.each(["exit", "completed", "failed"])("%s aborts a host tool even while committing a taken steer", async terminal => {
    const releaseTool = Promise.withResolvers<void>();
    const started = Promise.withResolvers<AbortSignal | undefined>();
    const committing = Promise.withResolvers<void>();
    const releaseCommit = Promise.withResolvers<void>();
    const observations = Promise.withResolvers<{ aborted: boolean; accepted: boolean }>();
    useScriptedServer(async listener => {
      const pending = listener.onToolCall({ turnId: "turn-1", callId: "held", tool: "chrono", arguments: {} });
      const signal = await started.promise;
      listener.onNotification("item/started", { item: { type: "userMessage", clientId: "q" } });
      await committing.promise;
      if (terminal === "exit") listener.onNotification("exocortex/serverExited", { code: 1 });
      else {
        listener.onNotification("item/completed", { item: { type: "agentMessage", id: "msg", text: "Answer." } });
        listener.onNotification("turn/completed", { turn: { id: "turn-1", status: terminal, error: { message: "failed turn" } } });
      }
      const aborted = signal?.aborted === true;
      releaseTool.resolve();
      const reply = await pending;
      observations.resolve({ aborted, accepted: reply.success === true });
      releaseCommit.resolve();
    });
    const rounds: ProviderRound[] = [];
    const turn = runCodexTurn("conv-held", [{ role: "user", content: "go" }], "gpt-6.3-astra", turnCallbacks(rounds, {
      onQueuedInput: async () => { committing.resolve(); await releaseCommit.promise; return []; },
    }), {
      tools: toolDefs, workingDirectory: cwd,
      queuedInput: { pending: () => [{ id: "q", text: "report", timing: "next-turn" }], subscribe: () => () => {} },
      toolExecutor: async (calls, signal) => { started.resolve(signal); await releaseTool.promise; return executor(calls, signal); },
    }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
    if (terminal === "completed") expect((await turn).text).toBe("Answer.");
    else await expect(turn).rejects.toThrow(terminal === "exit" ? "app-server exited mid-turn" : "failed turn");
    expect(await observations.promise).toEqual({ aborted: true, accepted: false });
    expect(rounds).toHaveLength(terminal === "failed" ? 1 : 0);
    if (terminal === "failed") expect(rounds[0].blocks).toEqual([{ type: "text", text: "Answer." }]);
  });

  test("replayed Codex host requests do not execute a tool twice during or after its call", async () => {
    const rounds: ProviderRound[] = [];
    const executed: string[] = [];
    const replies: unknown[] = [];
    useScriptedServer(async listener => {
      const request = { turnId: "turn-1", callId: "rpc", tool: "chrono", arguments: { action: "list" } };
      listener.onNotification("item/started", { item: { ...request, type: "dynamicToolCall", id: request.callId } });
      const first = listener.onToolCall(request);
      const repeated = listener.onToolCall(request);
      replies.push((await first).success, (await repeated).success);
      listener.onNotification("error", { willRetry: true, error: { message: "Reconnecting" } });
      replies.push((await listener.onToolCall(request)).success);
      replies.push((await listener.onToolCall({ ...request, callId: "next" })).success);
      listener.onNotification("turn/completed", { turn: { id: "turn-1", status: "completed" } });
    });
    await runCodexTurn("conv-rpc-replay", [{ role: "user", content: "go" }], "gpt-6.3-astra", turnCallbacks(rounds), {
      tools: toolDefs, workingDirectory: cwd,
      toolExecutor: async (calls, signal) => { executed.push(...calls.map(call => call.id)); return executor(calls, signal); },
    }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
    expect(executed).toEqual(["rpc", "next"]);
    expect(replies).toEqual([true, false, false, true]);
    expect(rounds.map(round => round.blocks.map(block => block.type))).toEqual([["tool_call", "tool_result"], ["tool_call", "tool_result"]]);
  });

  for (const timing of ["no items", "both late", "only start", "late completion"]) {
    test(`a completed host RPC precedes the final answer even without timely tool items (${timing})`, async () => {
      const rounds: ProviderRound[] = [];
      useScriptedServer(async listener => {
        const item = { type: "dynamicToolCall", id: "rpc", tool: "chrono", arguments: { action: "list" } };
        if (timing === "only start" || timing === "late completion") listener.onNotification("item/started", { item });
        await listener.onToolCall({ turnId: "turn-1", callId: item.id, tool: item.tool, arguments: item.arguments });
        listener.onNotification("item/completed", { item: { type: "agentMessage", id: "m", text: "Finished" } });
        if (timing === "both late") listener.onNotification("item/started", { item });
        if (timing === "both late" || timing === "late completion") listener.onNotification("item/completed", { item });
        listener.onNotification("turn/completed", { turn: { id: "turn-1", status: "completed" } });
      });
      const result = await runCodexTurn("conv-finish", [{ role: "user", content: "go" }], "gpt-6.3-astra", turnCallbacks(rounds), {
        tools: toolDefs, workingDirectory: cwd, toolExecutor: executor,
      }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
      expect(result.text).toBe("Finished");
      expect(result.transcriptMessages?.[0].content).toEqual([{ type: "text", text: "Finished" }]);
      expect([...rounds.flatMap(round => round.blocks), ...result.blocks].map(block => block.type)).toEqual(["tool_call", "tool_result", "text"]);
      expect(rounds[0].messages[1].content).toMatchObject([{ tool_use_id: "rpc", content: "ran chrono" }]);
    });
  }

  test("an app-server exit before the tool item keeps the completed host RPC", async () => {
    useFakeServer("exit-before-item");
    const rounds: ProviderRound[] = [];
    await expect(runCodexTurn("conv-rpc", [{ role: "user", content: "go" }], "gpt-6.3-astra", turnCallbacks(rounds), {
      tools: toolDefs, workingDirectory: cwd, toolExecutor: executor,
    }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null })).rejects.toThrow("app-server exited mid-turn");
    expect(rounds).toHaveLength(1);
    expect(rounds[0].messages[0].content).toMatchObject([{ type: "tool_use", id: "rpc-only", name: "chrono", input: { action: "list" } }]);
    expect(rounds[0].messages[1].content).toMatchObject([{ tool_use_id: "rpc-only", content: "ran chrono" }]);
  });

  for (const scenario of ["exit-after-reply", "exit-during-call"]) {
    test(`an app-server exit after steering preserves host work and releases the turn (${scenario})`, async () => {
      useFakeServer(scenario, "tools");
      const queue: QueuedInput[] = ["first", "second"].map(id => ({ id, text: id, timing: "next-turn" }));
      const history: ApiMessage[] = [{ role: "user", content: "start" }];
      const progress = Promise.withResolvers<void>();
      const image = { id: "plot", mediaType: "image/png" as const, width: 1, height: 1, sizeBytes: 1 };
      const tools = [{ ...toolDefs[0], name: "client_bash" }];
      const auth = { auth: { type: "apiKey" as const, apiKey: "sk-test" }, accountKey: null };
      let executions = 0;
      let toolSignal: AbortSignal | undefined;
      const turn = runCodexTurn("conv-exit", history, "gpt-6.3-astra", turnCallbacks([], {
        onProviderRound: round => { history.push(...round.messages); },
        onText: () => { if (scenario === "exit-after-reply") progress.resolve(); },
        onQueuedInput: async inputs => {
          const messages = inputs.map(input => ({ role: "user" as const, content: input.text }));
          history.push(...messages);
          return messages;
        },
      }), {
        tools, workingDirectory: cwd,
        toolExecutor: async ([call], signal) => {
          executions++;
          toolSignal = signal;
          signal?.addEventListener("abort", () => progress.resolve(), { once: true });
          await progress.promise;
          return [{ toolCallId: call.id, toolName: call.name, output: "measured", isError: false, attachments: [image] }];
        },
        queuedInput: { pending: () => queue, subscribe: () => () => {} },
      }, auth);
      await expect(turn).rejects.toThrow("app-server exited mid-turn");
      expect(executions).toBe(1);
      if (scenario === "exit-after-reply") {
        expect(history.at(-1)?.content).toMatchObject([{ tool_use_id: "d1-completion", content: "measured", attachments: [image] }]);
      } else {
        expect(toolSignal?.aborted).toBe(true);
      }
      history.push({ role: "user", content: "continue" });
      await runCodexTurn("conv-exit", history, "gpt-6.3-astra", turnCallbacks([]), { tools, workingDirectory: cwd }, auth);
      const sent = requests();
      expect(sent.filter(r => r.method === "initialize")).toHaveLength(2);
      expect(sent.filter(r => r.method === "thread/start")).toHaveLength(1);
      expect(sent.filter(r => r.method === "thread/resume").map(r => r.params.threadId)).toEqual(["thread-1"]);
      expect(sent.filter(r => r.method === "turn/steer")).toHaveLength(2);
      expect(sent.filter(r => r.method === "turn/start").map(r => r.params.input)).toMatchObject([[{ text: "start" }], [{ text: "continue" }]]);
    });
  }

  test("reports join before later output even when a yielded client_bash is still running", async () => {
    useFakeServer("host-steer");
    const queue: QueuedInput[] = ["lock", "trees"].map(id => ({ id, text: id, timing: "next-turn" }));
    const rounds: ProviderRound[] = [];
    const order: string[] = [];
    const image = { id: "plot", mediaType: "image/png" as const, width: 1, height: 1, sizeBytes: 1 };
    let changed = () => {};
    const benchmark = Promise.withResolvers<void>();
    await runCodexTurn("conv-host", [{ role: "user", content: "go" }], "gpt-6.3-astra", turnCallbacks(rounds, {
      onText: text => {
        order.push(text);
        // New next-turn input must wait for a fresh boundary.
        queue.push({ id: "later", text: "later", timing: "next-turn" });
        changed();
        benchmark.resolve();
      },
      onToolResult: result => { order.push(result.toolCallId); },
      onQueuedInput: async inputs => {
        order.push(...inputs.map(input => input.id));
        return inputs.map(input => ({ role: "user", content: input.text }));
      },
    }), {
      tools: [{ ...toolDefs[0], name: "client_bash" }], workingDirectory: cwd,
      toolExecutor: async ([call]) => {
        await benchmark.promise;
        return [{ toolCallId: call.id, toolName: call.name, output: "measured", isError: false, attachments: [image] }];
      },
      queuedInput: { pending: () => queue, subscribe: listener => { changed = listener; return () => {}; } },
    }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
    expect(requests().filter(r => r.method === "turn/steer")).toHaveLength(2);
    expect(order).toEqual(["d1", "lock", "trees", "Still running.", "d1-completion"]);
    expect(rounds[0].messages[1].content).toMatchObject([{ tool_use_id: "d1", content: "[Tool continues in the background.]" }]);
    expect(rounds[1].messages[0].content).toMatchObject([{ text: "Still running." }, { id: "d1-completion", name: "tool_completion" }]);
    expect(rounds[1].messages[1].content).toMatchObject([{ tool_use_id: "d1-completion", content: "measured", attachments: [image] }]);
  });

  test("an image steer is taken once before a background server exits, even on queue changes", async () => {
    useFakeServer("background-steer");
    const queued: QueuedInput = { id: "screen", timing: "steer", text: "this one", images: [{ mediaType: "image/png", base64: "YQ==", sizeBytes: 1 }] };
    const rounds: ProviderRound[] = [];
    const events: string[] = [];
    let changed = () => {};
    await runCodexTurn("conv-bg", [{ role: "user", content: "start" }], "gpt-6.3-astra", turnCallbacks(rounds, {
      onText: text => { if (text === "Still running.") events.push("progress"); },
      onQueuedInput: async inputs => {
        events.push(...inputs.map(input => input.id));
        changed(); // Another conversation changed the queue before persistence.
        return inputs.map(input => ({ role: "user", content: input.text }));
      },
    }), {
      tools: toolDefs, workingDirectory: cwd, toolExecutor: executor,
      queuedInput: { pending: () => [queued], subscribe: listener => { changed = listener; return () => {}; } },
    }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
    const steers = requests().filter(r => r.method === "turn/steer");
    expect(steers).toHaveLength(1);
    expect(steers[0].params.input).toContainEqual({ type: "image", url: "data:image/png;base64,YQ==" });
    expect(events).toEqual(["screen", "progress"]);
    expect(rounds[0].messages[1].content).toMatchObject([{ content: "hi\n[Command continues in the background.]" }]);
    expect(rounds[1].messages[1].content).toMatchObject([{ tool_use_id: "c1-completion", content: "hi\n" }]);
  }, 5000);

  function stalledSetup(stage: string) {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const unloaded = Promise.withResolvers<void>();
    const instructions = stage === "instruction injection";
    let first = true;
    const sent = scriptedServer(async method => {
      if (first && method === (instructions ? "thread/inject_items" : stage)) {
        first = false;
        entered.resolve();
        await release.promise;
      }
      if (method === "thread/fork") return { thread: { id: "branch" } };
      if (method === "thread/turns/list") return { data: [{ id: "saved-turn" }] };
      if (method === "thread/unsubscribe") unloaded.resolve();
    }, [
      ["item/completed", { item: { type: "agentMessage", id: "answer", text: "Done." } }],
      ["turn/completed", { turn: { id: "turn-1", status: "completed" } }],
    ]);
    const saved = { threadId: "source", mark: "saved", completedTurnId: "saved-turn", cwd,
      fingerprint: codexFingerprint("", toolDefs), toolShape: codexToolShape(toolDefs) };
    const fork = stage === "thread/fork" || stage === "thread/turns/list";
    setThreadHead(saved.threadId, fork ? "later" : saved.mark);
    const prompt: ApiMessage = { role: "user", content: "continue" };
    const messages: ApiMessage[] = stage === "thread/start" ? [prompt] : [
      { role: "assistant", content: "already recorded", providerData: { codex: saved } },
      { role: "user", content: "extra request" }, { role: "assistant", content: [{ type: "text", text: "extra response" }] }, prompt,
    ];
    const run = (signal?: AbortSignal) => runCodexTurn("setup", messages, "gpt-6.3-astra", turnCallbacks([]),
      { tools: toolDefs, workingDirectory: cwd, signal, system: instructions ? "updated instructions" : "" },
      { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
    return { run, sent, entered: entered.promise, unloaded: unloaded.promise, release };
  }

  test.each(["ready", "thread/start", "thread/resume", "thread/fork", "thread/turns/list"])("stop frees a turn blocked at %s without starting work on the late reply", async stage => {
    setCodexTurnWatchForTest({ idleUnloadMs: 0 });
    const setup = stalledSetup(stage);
    const controller = new AbortController();
    const outcome = setup.run(controller.signal).catch(error => error);
    await setup.entered;
    controller.abort();
    await new Promise<void>(resolve => setImmediate(resolve));
    const stillRunning = codexTurnRunning("setup");
    if (stage === "thread/resume") setup.release.reject(new Error("late resume failure"));
    else setup.release.resolve();
    expect(await outcome).toMatchObject({ name: "AbortError" });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(stillRunning).toBe(false);
    if (stage === "thread/start" || stage === "thread/fork" || stage === "thread/turns/list") await setup.unloaded;
    const methods = setup.sent.map(request => request.method);
    expect(methods).not.toContain("turn/start");
    expect(methods).not.toContain("thread/inject_items");
    if (stage !== "thread/start") expect(methods).not.toContain("thread/start");
    if (stage === "ready") expect(methods).toEqual([]);
  });

  test.each(["thread/resume", "thread/inject_items", "instruction injection"])("a retry while the cancelled %s is pending starts at the last recorded turn", async stage => {
    const setup = stalledSetup(stage);
    const controller = new AbortController();
    const outcome = setup.run(controller.signal).catch(error => error);
    await setup.entered;
    try {
      controller.abort();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(codexTurnRunning("setup")).toBe(false);
      expect(await outcome).toMatchObject({ name: "AbortError" });
      const retryFrom = setup.sent.length;
      const result = await setup.run();
      const retried = setup.sent.slice(retryFrom);
      const target = stage === "thread/resume" ? "source" : "branch";
      if (target === "branch") {
        expect(retried.find(r => r.method === "thread/fork")?.params).toMatchObject({ threadId: "source", lastTurnId: "saved-turn" });
      } else expect(retried.some(r => r.method === "thread/fork")).toBe(false);
      const writes = retried.filter(r => r.method === "thread/inject_items").map(r => r.params);
      if (stage === "instruction injection") {
        const instructions = retried.find(r => r.method === "thread/fork")!.params.developerInstructions as string;
        expect(instructions).toContain("updated instructions");
        expect(writes.shift()).toEqual({ threadId: target, items: [codexInstructionsItem(instructions)] });
      }
      expect(writes).toMatchObject([
        { threadId: target, items: [
          { role: "user", content: [{ type: "input_text", text: "extra request" }] },
          { role: "assistant", content: [{ type: "output_text", text: "extra response" }] },
        ] },
      ]);
      expect(retried.filter(r => r.method === "turn/start").map(r => r.params)).toMatchObject([
        { threadId: target, input: [{ text: "continue" }] },
      ]);
      const mark = result.assistantProviderData!.codex!;
      expect(mark.threadId).toBe(target);
      const count = setup.sent.length;
      setup.release.resolve();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(setup.sent).toHaveLength(count);
      expect(threadHead(target)).toBe(mark.mark);
    } finally {
      setup.release.resolve();
    }
  });

  test.each(["thread/resume", "thread/inject_items"])("a late %s cannot overwrite a newer saved head", async stage => {
    const setup = stalledSetup(stage);
    const controller = new AbortController();
    const outcome = setup.run(controller.signal).catch(error => error);
    setThreadHead("other", "saved");
    await setup.entered;
    // Another owner of the same thread has already finished and saved.
    const state = createCodexStreamState(turnCallbacks([]), {
      cwd, threadId: "source", fingerprint: codexFingerprint("", toolDefs), model: "gpt-6.3-astra", accountKey: null,
    });
    pushCodexNotification(state, "item/completed", { item: { type: "agentMessage", id: "new", text: "New answer." } });
    const latest = finishCodexTurn(state, "newer-turn");
    if (stage === "thread/inject_items") controller.abort();
    setup.release.resolve();
    if (stage === "thread/resume") expect(await outcome).toMatchObject({ message: expect.stringContaining("advanced") });
    else expect(await outcome).toMatchObject({ name: "AbortError" });
    expect(setup.sent.filter(request => request.method === "thread/inject_items")).toHaveLength(stage === "thread/resume" ? 0 : 1);
    expect(threadHead("other")).toBe("saved");
    expect(planCodexPrompt(latest.transcriptMessages!, cwd).resume).toMatchObject({
      threadId: "source", mark: latest.assistantProviderData!.codex!.mark, completedTurnId: "newer-turn",
    });
  });

  test.each(["before", "after"])("a stopped injection releases the previously active thread even if it answers %s idle expiry", async timing => {
    jest.useFakeTimers({ now: Date.now() });
    setCodexTurnWatchForTest({ idleUnloadMs: 100 });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const replacement = Promise.withResolvers<CodexThreadListener>();
    const sent = scriptedServer(async (method, params) => {
      if (method === "thread/inject_items" && params.threadId === "t1") {
        entered.resolve();
        await release.promise;
      }
      if (method === "thread/fork") return { thread: { id: "retry" } };
      if (method === "thread/turns/list") return { data: [{ id: "turn-1" }] };
    }, [
      ["item/completed", { item: { type: "agentMessage", id: "m1", text: "First." } }],
      ["turn/completed", { turn: { id: "turn-1", status: "completed" } }],
    ], async listener => { replacement.resolve(listener); });
    const run = (messages: ApiMessage[], signal?: AbortSignal) => runCodexTurn("reuse", messages, "gpt-6.3-astra", turnCallbacks([]),
      { tools: toolDefs, workingDirectory: cwd, signal }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
    const unloaded = () => sent.filter(r => r.method === "thread/unsubscribe").map(r => r.params.threadId);
    try {
      const first = await run([{ role: "user", content: "first" }]);
      const loaded = currentCodexServer()!.loadedThreads;
      expect([...loaded]).toEqual(["t1"]);
      jest.advanceTimersByTime(60);
      const messages: ApiMessage[] = [...first.transcriptMessages!,
        { role: "assistant", content: [{ type: "text", text: "extra" }] }, { role: "user", content: "next" }];
      const controller = new AbortController();
      const stopped = run(messages, controller.signal);
      await entered.promise;
      controller.abort();
      await expect(stopped).rejects.toMatchObject({ name: "AbortError" });
      const retry = run(messages);
      const listener = await replacement.promise;
      if (timing === "before") {
        release.resolve();
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      jest.advanceTimersByTime(40); // The original deadline was cleared by the second call.
      const atOriginalDeadline = [...loaded];
      jest.advanceTimersByTime(60); // A fresh idle interval from Stop.
      const atStopDeadline = unloaded();
      release.resolve();
      await new Promise<void>(resolve => setImmediate(resolve));
      jest.advanceTimersByTime(100);
      const whileActive = [...loaded];
      listener.onNotification("turn/completed", { turn: { id: "turn-1", status: "completed" } });
      await retry;
      jest.advanceTimersByTime(100);
      expect(atOriginalDeadline).toEqual(["t1", "retry"]);
      expect(atStopDeadline).toEqual(["t1"]);
      expect(whileActive).toEqual(["retry"]);
      expect(unloaded()).toEqual(["t1", "retry"]);
      expect(loaded.size).toBe(0);
    } finally {
      release.resolve();
      jest.useRealTimers();
    }
  });

  test("Stop during a queue save preserves tool results received before the cancellation deadline", async () => {
    const controller = new AbortController();
    const saving = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const rounds: ProviderRound[] = [];
    const command = { type: "commandExecution", id: "cmd", command: "build" };
    useScriptedServer([
      ["turn/started", { turn: { id: "turn-1" } }],
      ["item/started", { item: { type: "userMessage", clientId: "q" } }],
      ["item/started", { item: command }],
      ["item/completed", { item: { ...command, exitCode: 0, aggregatedOutput: "built" } }],
    ]);
    setCodexTurnWatchForTest({ cancelGraceMs: 100 });
    jest.useFakeTimers({ now: Date.now() });
    try {
      const turn = runCodexTurn("conv-stop-save", [{ role: "user", content: "go" }], "gpt-6.3-astra", turnCallbacks(rounds, {
        onQueuedInput: async () => { saving.resolve(); await release.promise; return []; },
      }), {
        signal: controller.signal, tools: toolDefs, workingDirectory: cwd,
        queuedInput: { pending: () => [{ id: "q", timing: "steer", text: "continue" }], subscribe: () => () => {} },
      }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
      await saving.promise;
      controller.abort();
      jest.advanceTimersByTime(100);
      await new Promise<void>(resolve => setImmediate(resolve));
      release.resolve();
      await expect(turn).rejects.toMatchObject({ name: "AbortError" });
      expect(rounds).toHaveLength(1);
      expect(rounds[0].messages[1].content).toMatchObject([{ tool_use_id: "cmd", content: "built", is_error: false }]);
    } finally {
      release.resolve();
      jest.useRealTimers();
    }
  });

  test("offline cancellation releases a blocked turn/start and interrupts the late reply by id", async () => {
    useFakeServer("blocked-start");
    setCodexTurnWatchForTest({ isOnline: () => false, tickMs: 5, silentMs: 0, cancelGraceMs: 20 });
    const controller = new AbortController();
    let executions = 0;
    const turn = runCodexTurn("conv-blocked", [{ role: "user", content: "go" }], "gpt-6.3-astra", turnCallbacks([], {
      onActivity: () => { if (requests().some(r => r.method === "turn/start")) controller.abort(); },
    }), {
      signal: controller.signal, workingDirectory: cwd, tools: toolDefs,
      toolExecutor: async () => { executions++; return []; },
    }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
    await expect(turn).rejects.toMatchObject({ name: "AbortError" });
    expect(codexTurnRunning("conv-blocked")).toBe(false);
    const deadline = Date.now() + 1000;
    while (!requests().some(r => r.method === "turn/interrupt")) {
      if (Date.now() > deadline) throw new Error("late turn was never interrupted");
      await Bun.sleep(5);
    }
    const sent = requests();
    expect(executions).toBe(0);
    expect(sent.filter(r => r.method === "turn/start")).toHaveLength(1);
    expect(sent.filter(r => r.method === "turn/interrupt").map(r => r.params)).toEqual([{ threadId: "thread-1", turnId: "turn-1000" }]);
    expect(sent.filter(r => r.method === "thread/backgroundTerminals/clean")).toHaveLength(1);
  }, 2500);

  test("cancelling during early notifications sends a single interrupt and cleanup", async () => {
    const controller = new AbortController();
    const sent = useScriptedServer([
      ["item/agentMessage/delta", { itemId: "m1", delta: "working" }],
      ["turn/completed", { turn: { id: "turn-1", status: "interrupted" } }],
    ]);
    await expect(runCodexTurn("conv-cancel", [{ role: "user", content: "go" }], "gpt-6.3-astra", turnCallbacks([], {
      onText: () => controller.abort(),
    }), { signal: controller.signal, workingDirectory: cwd, tools: toolDefs },
    { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null })).rejects.toMatchObject({ name: "AbortError" });
    expect(sent.filter(r => r.method === "turn/interrupt")).toHaveLength(1);
    expect(sent.filter(r => r.method === "thread/backgroundTerminals/clean")).toHaveLength(1);
  });

  test("aborting interrupts the turn, stops its commands and keeps what it did", async () => {
    useFakeServer("hang");
    const rounds: ProviderRound[] = [];
    const controller = new AbortController();
    const turn = runCodexTurn("conv-4", [{ role: "user", content: "go" }], "gpt-6.2-astra", turnCallbacks(rounds, { onToolCall: () => controller.abort() }), {
      tools: toolDefs, workingDirectory: cwd, toolExecutor: executor, signal: controller.signal,
    }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null });
    await expect(turn).rejects.toThrow();
    const methods = requests().map(r => r.method);
    expect(methods).toContain("turn/interrupt");
    expect(methods).toContain("thread/backgroundTerminals/clean");
    expect(rounds).toHaveLength(1);
    expect(rounds[0].messages.at(-1)?.providerData?.codex).toBeTruthy();
    expect(rounds[0].messages[1].content).toMatchObject([{ type: "tool_result", is_error: true }]);
  }, 10_000);

  test("a failed turn reports retries and fails with the error Exocortex acts on", async () => {
    useFakeServer("fail");
    const retries: string[] = [];
    await expect(runCodexTurn("conv-5", [{ role: "user", content: "go" }], "gpt-6.2-astra", turnCallbacks([], {
      onRetry: (_attempt, _max, message) => { retries.push(message); },
    }), { tools: toolDefs, workingDirectory: cwd, toolExecutor: executor }, { auth: { type: "apiKey", apiKey: "sk-test" }, accountKey: null })).rejects.toBeInstanceOf(AuthError);
    expect(retries).toEqual(["stream disconnected, retrying 1/5"]);
  }, 10_000);
});

describe("a Codex turn at the ChatGPT plan's usage limit", () => {
  const HOUR = 3_600_000;
  const cwd = "/work";
  const command = { type: "commandExecution", id: "c1", command: "ls", cwd };
  const usage = (outputTokens: number): Notifications[number] =>
    ["thread/tokenUsage/updated", { tokenUsage: { last: { inputTokens: 1_000, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens } } }];
  /** A command finishes, then the next model request is refused. */
  const limited: Notifications = [
    ["item/started", { item: command }],
    usage(50),
    ["item/completed", { item: { ...command, status: "completed", aggregatedOutput: "ok", exitCode: 0 } }],
    ["turn/completed", { turn: { id: "turn-1", status: "failed", error: { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded" } } }],
  ];
  const answered: Notifications = [
    ["item/completed", { item: { type: "agentMessage", id: "m1", text: "Done." } }],
    usage(7),
    ["turn/completed", { turn: { id: "turn-1", status: "completed" } }],
  ];
  const realFetch = globalThis.fetch;
  const realSetTimeout = globalThis.setTimeout;
  /** Ends the wait for the reset, which is hours away. */
  let reachReset: (() => void) | null = null;

  beforeEach(() => {
    reachReset = null;
    writeExocortexConfig({ ...defaultExocortexConfig(), providers: { openai: { retryOnUsageLimitReset: true } } });
    saveProviderAuth("openai", {
      tokens: { accessToken: "at", refreshToken: null, expiresAt: Date.now() + 24 * HOUR, scopes: [], subscriptionType: "pro", rateLimitTier: null },
      profile: null, updatedAt: new Date().toISOString(), source: "oauth", authMode: null, accountId: "acct", idToken: null,
    });
    globalThis.fetch = (async () => new Response("{}")) as unknown as typeof fetch;
    globalThis.setTimeout = ((run: () => void, ms?: number, ...args: unknown[]) => {
      if (ms === undefined || Math.abs(ms - 3 * HOUR) > 60_000) return realSetTimeout(run, ms, ...args as []);
      reachReset = run;
      return realSetTimeout(() => {}, 0);
    }) as unknown as typeof setTimeout;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realSetTimeout;
    setOpenAIUsageFetchForTest(null);
    clearProviderAuth("openai");
    writeExocortexConfig(defaultExocortexConfig());
  });

  /** The 5-hour window is used up until 3 hours from now; the weekly one is not. */
  function planUsage(fiveHourPercent = 100): number {
    const resetAt = Date.now() + 3 * HOUR;
    setOpenAIUsageFetchForTest(async () => Response.json({ rate_limit: {
      primary_window: { used_percent: fiveHourPercent, limit_window_seconds: 18_000, reset_at: resetAt },
      secondary_window: { used_percent: 40, limit_window_seconds: 604_800, reset_at: resetAt + 48 * HOUR },
    } }));
    return resetAt;
  }

  function run(signal?: AbortSignal) {
    const events: unknown[] = [];
    const noop = () => {};
    const result = runAgentLoop([{ role: "user", content: "go" }], "openai", "gpt-6.3-astra", {
      onBlockStart: noop, onTextChunk: noop, onThinkingChunk: noop, onSignature: noop, onToolCall: noop,
      onToolResult: noop, onTokensUpdate: noop, onContextUpdate: noop, onHeaders: noop,
      onRetry: (_attempt, _max, message, _delay, metadata) => events.push([message, metadata]),
      onRetryWaitStart: () => events.push("wait"),
      onRetryWaitEnd: () => events.push("resume"),
    }, {
      tools: toolDefs, workingDirectory: cwd, signal,
      tracking: { source: "conversation", conversationId: "conv-plan-limit" },
      streamMessageFn: (_provider, messages, model, callbacks, options) => streamCodexMessage(messages, model, callbacks, options ?? {}),
    });
    result.catch(() => {});
    return { events, result };
  }
  const waiting = async () => { while (!reachReset) await Bun.sleep(1); };

  test("waits for the reset, then goes on after the finished tool round", async () => {
    const resetAt = planUsage();
    const received = useScriptedServer(limited, answered);
    const { events, result } = run();
    await waiting();
    const notice = ["OpenAI usage limit reached", { kind: "usage_limit_reset", resetAt }];
    expect(events).toEqual([notice, "wait"]);
    expect(received.filter(request => request.method === "turn/start")).toHaveLength(1);
    reachReset!();
    const { newMessages, tokens } = await result;
    expect(events).toEqual([notice, "wait", "resume"]);
    // One thread, continued: the prompt is not sent again.
    expect(received.filter(request => request.method === "thread/start")).toHaveLength(1);
    const [, second] = received.filter(request => request.method === "turn/start");
    expect(second.params).toMatchObject({ threadId: "t1", input: [{ type: "text", text: expect.stringContaining("Continue where you left off") }] });
    expect(newMessages.map(message => message.content)).toMatchObject([
      [{ type: "tool_use", id: "c1" }], [{ type: "tool_result", tool_use_id: "c1", content: "ok" }], [{ type: "text", text: "Done." }],
    ]);
    expect(tokens).toBe(57);
  });

  test("Stop ends the wait", async () => {
    planUsage();
    const received = useScriptedServer(limited, answered);
    const stop = new AbortController();
    const { events, result } = run(stop.signal);
    await waiting();
    stop.abort();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    expect(events.at(-1)).toBe("resume");
    expect(received.filter(request => request.method === "turn/start")).toHaveLength(1);
  });

  test("without a known reset, or with waiting turned off, the turn ends with the limit's error", async () => {
    planUsage(80);
    useScriptedServer(limited);
    await expect(run().result).rejects.toThrow("ChatGPT usage limit reached: You've hit your usage limit.");
    planUsage();
    writeExocortexConfig(defaultExocortexConfig());
    useScriptedServer(limited);
    await expect(run().result).rejects.toThrow("ChatGPT usage limit reached");
    expect(reachReset).toBeNull();
  });
});
