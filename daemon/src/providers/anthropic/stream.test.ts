import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { warmToolManifestCache } from "../../helper-tool-manifest";
import type { ProviderRound, StreamCallbacks } from "../types";
import { agentTitlesInHistory, ClaudeFableLimitError, ClaudeOverageError, commitInterruptedRound, createClaudeStreamState, finalizeClaudeStream, pushClaudeMessage } from "./stream";
import { applyUsageHeaders, CLAUDE_ACCOUNT_HEADER, CLAUDE_FABLE_TURN_HEADER, clearUsage, getAccountLimitedUntil, getAccountUsage } from "./usage";
import { isUsageLimitError } from "../../usage-limit-wait";

function recorder() {
  const events: string[] = [];
  const headers: Headers[] = [];
  const callbacks: StreamCallbacks = {
    onText: (t) => events.push(`text:${t}`),
    onThinking: (t) => events.push(`thinking:${t}`),
    onBlockStart: (type) => events.push(`start:${type}`),
    onToolCall: (b) => events.push(`call:${b.toolName}:${b.summary}`),
    onToolResult: (b) => events.push(`result:${b.toolName}:${b.output}`),
    onHeaders: (h) => headers.push(h),
  };
  return { events, headers, callbacks };
}

const SESSION = "11111111-1111-1111-1111-111111111111";
const se = (event: Record<string, unknown>) => ({ type: "stream_event", event, parent_tool_use_id: null, session_id: SESSION });

/** Shape recorded from Claude Code 2.1.294: one Bash round, then a final answer. */
const TOOL_TURN = [
  { type: "system", subtype: "init", session_id: SESSION },
  se({ type: "message_start", message: { usage: { input_tokens: 2, cache_creation_input_tokens: 20933, cache_read_input_tokens: 0, output_tokens: 1 } } }),
  se({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "Bash", input: {} } }),
  se({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"command\":\"echo hi\"}" } }),
  { type: "assistant", uuid: "a-1", session_id: SESSION, parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "echo hi" } }] } },
  se({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 30 } }),
  { type: "user", uuid: "u-1", session_id: SESSION, parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "hi", is_error: false }] } },
  // A subagent's traffic must not leak into the parent transcript.
  { type: "assistant", uuid: "sub-1", session_id: SESSION, parent_tool_use_id: "toolu_x", message: { content: [{ type: "text", text: "subagent noise" }] } },
  se({ type: "message_start", message: { usage: { input_tokens: 2, cache_creation_input_tokens: 2067, cache_read_input_tokens: 20933, output_tokens: 1 } } }),
  se({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }),
  se({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "" } }),
  se({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "It printed hi." } }),
  { type: "assistant", uuid: "a-2", session_id: SESSION, parent_tool_use_id: null, message: { content: [{ type: "thinking", thinking: "It printed hi.", signature: "sig" }] } },
  se({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } }),
  se({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "It printed " } }),
  se({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "hi." } }),
  { type: "assistant", uuid: "a-3", session_id: SESSION, parent_tool_use_id: null, message: { content: [{ type: "text", text: "It printed hi." }] } },
  se({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 40 } }),
  { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", session_id: SESSION },
];

describe("Claude Code stream translation", () => {
  test("a usage refusal commits unconfirmed text deltas exactly once", () => {
    const { callbacks } = recorder();
    const rounds: ProviderRound[] = [];
    const state = createClaudeStreamState({ ...callbacks, onProviderRound: round => rounds.push(round) }, "/tmp");
    pushClaudeMessage(state, se({ type: "content_block_delta", delta: { type: "text_delta", text: "Keep this partial output." } }));
    expect(() => pushClaudeMessage(state, {
      type: "result", subtype: "error_during_execution", is_error: true,
      result: "You've hit your session limit",
    })).toThrow("session limit");
    expect(rounds).toHaveLength(1);
    expect(rounds[0].messages).toEqual([{ role: "assistant", content: [{ type: "text", text: "Keep this partial output." }] }]);
    expect(state.pendingText).toBe("");
  });

  for (const [kind, refusal] of [
    ["rate_limit", "You've hit your session limit"],
    ["billing_error", "Your credit balance is too low to access the API."],
  ] as const) {
    test(`a synthetic ${kind} refusal cannot replace partial output in the retry history`, () => {
      const rounds: ProviderRound[] = [];
      const state = createClaudeStreamState({ ...recorder().callbacks, onProviderRound: round => rounds.push(round) }, "/work");
      state.apiCredit = kind === "billing_error";
      pushClaudeMessage(state, se({ type: "content_block_delta", delta: { type: "text_delta", text: "Work so far." } }));
      pushClaudeMessage(state, {
        type: "assistant", uuid: "error", session_id: SESSION, error: kind,
        message: { model: "<synthetic>", content: [{ type: "text", text: refusal }] },
      });
      expect(() => pushClaudeMessage(state, { type: "result", subtype: "success", is_error: true, result: refusal })).toThrow(refusal);
      expect(rounds.map(round => round.messages)).toEqual([[{ role: "assistant", content: [{ type: "text", text: "Work so far." }] }]]);
    });
  }

  test("an immediate overage stop keeps an in-flight tool call for the retry", () => {
    const rounds: ProviderRound[] = [];
    const state = createClaudeStreamState({ ...recorder().callbacks, onProviderRound: round => rounds.push(round) }, "/work");
    for (const frame of TOOL_TURN.slice(0, 6)) pushClaudeMessage(state, frame);
    expect(() => pushClaudeMessage(state, { type: "rate_limit_event", rate_limit_info: { status: "allowed", isUsingOverage: true } })).toThrow(ClaudeOverageError);
    expect(rounds).toHaveLength(1);
    expect(rounds[0].messages).toMatchObject([
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_1" }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", is_error: true }] },
    ]);
    expect(rounds[0].messages[1].providerData).toBeUndefined();
  });

  test("reports Claude Code's own context compaction with its token counts", () => {
    const { callbacks } = recorder();
    const compactions: unknown[] = [];
    const state = createClaudeStreamState({ ...callbacks, onProviderCompaction: (compaction) => compactions.push(compaction) }, "/work");
    pushClaudeMessage(state, {
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { trigger: "auto", pre_tokens: 968_000, post_tokens: 41_000 },
      session_id: SESSION,
    });
    expect(compactions).toEqual([{ trigger: "auto", preTokens: 968_000, postTokens: 41_000 }]);
  });

  test("streams live deltas and records tool rounds as tool_use/tool_result messages", () => {
    const { events, callbacks } = recorder();
    const state = createClaudeStreamState(callbacks, "/work");
    for (const message of TOOL_TURN) pushClaudeMessage(state, message);
    const result = finalizeClaudeStream(state);

    expect(events).toEqual([
      "call:Bash:echo hi",
      "result:Bash:hi",
      "start:thinking",
      "thinking:It printed hi.",
      "start:text",
      "text:It printed ",
      "text:hi.",
    ]);
    expect(result.toolCalls).toEqual([]);
    expect(result.stopReason).toBe("stop");
    expect(result.text).toBe("It printed hi.");
    expect(result.blocks.map((b) => b.type)).toEqual(["tool_call", "tool_result", "thinking", "text"]);
    expect(result.transcriptMessages).toEqual([
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "echo hi" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "hi", is_error: false }] },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "It printed hi.", signature: "sig" },
          { type: "text", text: "It printed hi." },
        ],
        providerData: { anthropic: { sessionId: SESSION, resumeAt: "a-3", cwd: "/work" } },
      },
    ]);
    // Context = the latest call's full prompt; output = summed across calls.
    expect(result.inputTokens).toBe(2 + 2067 + 20933);
    expect(result.cachedInputTokens).toBe(20933);
    expect(result.outputTokens).toBe(70);
  });

  test("agent tools are summarized like Exocortex calls and answer in text rather than JSON", () => {
    const { events, callbacks } = recorder();
    const state = createClaudeStreamState(callbacks, "/work");
    const call = (id: string, name: string, input: Record<string, unknown>) =>
      ({ type: "assistant", uuid: `a-${id}`, session_id: SESSION, parent_tool_use_id: null, message: { content: [{ type: "tool_use", id, name, input }] } });
    const answer = (id: string, content: unknown) =>
      ({ type: "user", uuid: `u-${id}`, session_id: SESSION, parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error: false }] } });
    for (const message of [
      { type: "system", subtype: "init", session_id: SESSION },
      call("t1", "SendMessage", { to: "worker", summary: "Wrap up now", message: "Please stop." }),
      answer("t1", [{ type: "text", text: JSON.stringify({ success: true, message: "Message queued for delivery to worker at its next tool round.", pin: { id: "worker" } }) }]),
      call("t2", "ToolSearch", { query: "select:SendMessage,TaskStop" }),
      answer("t2", [{ type: "tool_reference", tool_name: "SendMessage" }, { type: "tool_reference", tool_name: "TaskStop" }]),
    ]) pushClaudeMessage(state, message);

    expect(events).toEqual([
      "call:SendMessage:Wrap up now --to worker",
      "result:SendMessage:Message queued for delivery to worker at its next tool round.",
      "call:ToolSearch:select:SendMessage,TaskStop",
      "result:ToolSearch:Loaded SendMessage\nLoaded TaskStop",
    ]);
  });

  test("a message to an agent started earlier names it, and keeps that name in history", () => {
    const { events, callbacks } = recorder();
    const state = createClaudeStreamState(callbacks, "/work");
    const call = (id: string, name: string, input: Record<string, unknown>) =>
      ({ type: "assistant", uuid: `a-${id}`, session_id: SESSION, parent_tool_use_id: null, message: { content: [{ type: "tool_use", id, name, input }] } });
    for (const message of [
      { type: "system", subtype: "init", session_id: SESSION },
      call("t1", "Agent", { description: "CDP server module", prompt: "Build it.", run_in_background: true }),
      {
        type: "user", uuid: "u-t1", session_id: SESSION, parent_tool_use_id: null,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "Async agent launched successfully.", is_error: false }] },
        tool_use_result: { status: "async_launched", agentId: "a2770869e8f93ef5d", description: "CDP server module", prompt: "Build it." },
      },
      call("t2", "SendMessage", { to: "a2770869e8f93ef5d", summary: "Wrap up", message: "Please stop." }),
    ]) pushClaudeMessage(state, message);

    expect(events).toContain("call:SendMessage:Wrap up --to CDP server module");
    const presentation = { detail: "Wrap up --to CDP server module" };
    expect(state.blocks.at(-1)).toMatchObject({ type: "tool_call", name: "SendMessage", presentation });
    expect(state.messages.at(-1)?.content).toEqual([
      { type: "tool_use", id: "t2", name: "SendMessage", input: { to: "a2770869e8f93ef5d", summary: "Wrap up", message: "Please stop." }, presentation },
    ]);
  });

  test("a Bash call that runs a tool by path carries that tool's style", async () => {
    const root = mkdtempSync(join(tmpdir(), "exocortex-claude-bash-"));
    try {
      mkdirSync(join(root, "deploy"));
      writeFileSync(join(root, "deploy", "deploy"), "#!/bin/sh\n", { mode: 0o755 });
      writeFileSync(join(root, "deploy", "exo-manifest.json"), JSON.stringify({ version: 1, display: { label: "Deploy", color: "#7aa2f7" } }));
      await warmToolManifestCache([root]);
      const { callbacks } = recorder();
      const calls: unknown[] = [];
      const state = createClaudeStreamState({ ...callbacks, onToolCall: (block) => calls.push(block.presentation) }, "/work");
      const command = `D=${root}/deploy/deploy; $D production`;
      pushClaudeMessage(state, { type: "assistant", uuid: "a-1", session_id: SESSION, parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "b1", name: "Bash", input: { command } }] } });

      const presentation = { bashStyles: [{ cmd: "$D", label: "Deploy", color: "#7aa2f7" }] };
      expect(calls).toEqual([presentation]);
      expect(state.blocks.at(-1)).toMatchObject({ type: "tool_call", name: "Bash", presentation });
      expect(state.messages.at(-1)?.content).toEqual([{ type: "tool_use", id: "b1", name: "Bash", input: { command }, presentation }]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("agents a conversation started earlier are named from its history", () => {
    expect(agentTitlesInHistory([
      { role: "assistant", content: [
        { type: "tool_use", id: "t1", name: "Agent", input: { description: "JS engine core", prompt: "…", run_in_background: true } },
        { type: "tool_use", id: "t2", name: "Bash", input: { command: "echo agentId: nope" } },
      ] },
      { role: "user", content: [
        { type: "tool_result", tool_use_id: "t1", content: "Async agent launched successfully.\nagentId: aee8904328d8f8607 (internal ID - do not mention to user.)" },
        { type: "tool_result", tool_use_id: "t2", content: "agentId: nope" },
      ] },
    ])).toEqual(new Map([["aee8904328d8f8607", "JS engine core"]]));
  });

  test("hands each tool round to the agent loop as soon as its results arrive", () => {
    const { events, callbacks } = recorder();
    const rounds: ProviderRound[] = [];
    callbacks.onProviderRound = (round) => {
      events.push("round");
      rounds.push(round);
    };
    const state = createClaudeStreamState(callbacks, "/work");
    for (const message of TOOL_TURN) pushClaudeMessage(state, message);
    const result = finalizeClaudeStream(state);

    expect(events.slice(0, 3)).toEqual(["call:Bash:echo hi", "result:Bash:hi", "round"]);
    expect(rounds).toHaveLength(1);
    expect(rounds[0].blocks.map((b) => b.type)).toEqual(["tool_call", "tool_result"]);
    expect(rounds[0].messages).toEqual([
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "echo hi" } }] },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "hi", is_error: false }],
        // An interrupted turn resumes the Claude Code session right after this round.
        providerData: { anthropic: { sessionId: SESSION, resumeAt: "u-1", cwd: "/work" } },
      },
    ]);
    expect(rounds[0].outputTokens).toBe(30);
    expect(rounds[0].inputTokens).toBe(2 + 20933);

    // The result carries only what followed the last round; usage totals still cover the request.
    expect(result.blocks.map((b) => b.type)).toEqual(["thinking", "text"]);
    expect(result.transcriptMessages).toEqual([{
      role: "assistant",
      content: [
        { type: "thinking", thinking: "It printed hi.", signature: "sig" },
        { type: "text", text: "It printed hi." },
      ],
      providerData: { anthropic: { sessionId: SESSION, resumeAt: "a-3", cwd: "/work" } },
    }]);
    expect(result.outputTokens).toBe(70);
  });

  test.each(["thinking", "text"] as const)("a tool result arriving mid-%s restores the unfinished block", type => {
    const { callbacks } = recorder();
    const updates: unknown[] = [];
    const state = createClaudeStreamState({
      ...callbacks, onProviderRound: () => {}, onBlocksUpdate: blocks => { updates.push(blocks); },
    }, "/work");
    pushClaudeMessage(state, TOOL_TURN[4]);
    pushClaudeMessage(state, se({ type: "content_block_delta", delta: { type: `${type}_delta`, [type]: "It printed " } }));
    pushClaudeMessage(state, TOOL_TURN[6]);
    expect(updates).toEqual([[{ type, text: "It printed ", ...(type === "thinking" ? { signature: "" } : {}) }]]);
    pushClaudeMessage(state, TOOL_TURN[type === "thinking" ? 12 : 16]);
    pushClaudeMessage(state, TOOL_TURN.at(-1)!);
    expect(finalizeClaudeStream(state)[type]).toBe("It printed hi.");
  });

  test("accounts every API call of the turn while the context meter reads the latest one", () => {
    const { callbacks } = recorder();
    const state = createClaudeStreamState(callbacks, "/work");
    for (const message of TOOL_TURN) pushClaudeMessage(state, message);
    const result = finalizeClaudeStream(state);

    // The context meter shows the prompt of the call that produced the answer.
    expect(result.inputTokens).toBe(2 + 2067 + 20933);
    // Token stats get both calls: the tool round's prompt was billed too.
    // Cache writes are the misses; fresh input is left as the ordinary residual.
    expect(result.accountedUsage).toMatchObject({
      inputTokens: (2 + 20933) + (2 + 2067 + 20933),
      cachedInputTokens: 20933,
      cacheMissInputTokens: 20933 + 2067,
      outputTokens: 70,
      requests: 2,
    });
  });

  test("prices each API call at Claude API list rates with its own cache-write TTLs", () => {
    const { callbacks } = recorder();
    const state = createClaudeStreamState(callbacks, "/work");
    state.model = "claude-opus-5-5";
    const start = (usage: Record<string, unknown>, model?: string) => se({ type: "message_start", message: { ...(model ? { model } : {}), usage } });
    pushClaudeMessage(state, start({ input_tokens: 1_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 1_000_000, cache_creation: { ephemeral_1h_input_tokens: 1_000_000, ephemeral_5m_input_tokens: 0 } }));
    pushClaudeMessage(state, se({ type: "message_delta", usage: { output_tokens: 10_000 } }));
    // The second call says which model served it, and was written to the 5-minute cache.
    pushClaudeMessage(state, start({ input_tokens: 0, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 100_000, cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 100_000 } }, "claude-sonnet-5-5"));
    pushClaudeMessage(state, se({ type: "message_delta", usage: { output_tokens: 20_000 } }));
    pushClaudeMessage(state, { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", session_id: SESSION });
    const cost = finalizeClaudeStream(state).accountedUsage?.cost;

    // Opus 5.5: 1K fresh at $4, 1M one-hour writes at $8, 10K output at $20.
    // Sonnet 5.5: 1M reads at $0.10, 100K five-minute writes at $2.50, 20K output at $10.
    expect(cost?.inputUsd).toBeCloseTo(0.004 + 8 + 0.1 + 0.25);
    expect(cost?.outputUsd).toBeCloseTo(0.2 + 0.2);
    expect(cost?.pricedInputTokens).toBe(1_001_000 + 1_100_000);
    expect(cost?.pricedOutputTokens).toBe(30_000);
  });

  test("prices fast mode and US-only inference, and leaves unpublished or unknown TTLs unpriced", () => {
    const { callbacks } = recorder();
    const state = createClaudeStreamState(callbacks, "/work");
    state.model = "claude-opus-5-5";
    pushClaudeMessage(state, se({ type: "message_start", message: { usage: { input_tokens: 1_000_000, speed: "fast", inference_geo: "us" } } }));
    pushClaudeMessage(state, se({ type: "message_delta", usage: { output_tokens: 1_000_000 } }));
    // Writes without their TTL split: the input can't be priced, the output can.
    pushClaudeMessage(state, se({ type: "message_start", message: { usage: { input_tokens: 5, cache_creation_input_tokens: 500 } } }));
    pushClaudeMessage(state, se({ type: "message_delta", usage: { output_tokens: 1_000 } }));
    pushClaudeMessage(state, { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", session_id: SESSION });
    const cost = finalizeClaudeStream(state).accountedUsage?.cost;

    expect(cost?.inputUsd).toBeCloseTo(8 * 1.1);
    expect(cost?.outputUsd).toBeCloseTo(40 * 1.1 + 0.02);
    expect(cost?.pricedInputTokens).toBe(1_000_000);
    expect(cost?.pricedOutputTokens).toBe(1_001_000);
  });

  test("times each API call from its request to its last token, like the agent loop's own calls", () => {
    let now = 0;
    const rates: number[] = [];
    const { callbacks } = recorder();
    callbacks.onGenerationRate = (rate) => rates.push(rate);
    const state = createClaudeStreamState(callbacks, "/work", null, () => now);
    const requesting = { type: "system", subtype: "status", status: "requesting", session_id: SESSION };
    const at = (time: number, message: Record<string, unknown>) => { now = time; pushClaudeMessage(state, message); };

    // Recorded order from Claude Code 2.1.295: the Read result arrives while the
    // call is still generating its second tool call.
    at(0, requesting);
    at(600, se({ type: "message_start", message: { usage: { input_tokens: 2, cache_read_input_tokens: 9000 } } }));
    at(800, { type: "assistant", uuid: "a-1", session_id: SESSION, parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/a" } }] } });
    at(810, { type: "user", uuid: "u-1", session_id: SESSION, parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "a", is_error: false }] } });
    at(900, requesting); // a subagent's request while this call streams
    at(1000, { type: "assistant", uuid: "a-2", session_id: SESSION, parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "ls" } }] } });
    at(2000, se({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 100 } }));
    expect(rates).toEqual([50]);

    // A retried call is not timed.
    at(2100, requesting);
    at(2200, { type: "system", subtype: "api_retry", attempt: 1, max_retries: 10, retry_delay_ms: 500, session_id: SESSION });
    at(3000, se({ type: "message_start", message: { usage: { input_tokens: 2 } } }));
    at(4000, se({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 40 } }));
    expect(rates).toEqual([50]);

    at(4100, requesting);
    at(4500, se({ type: "message_start", message: { usage: { input_tokens: 2 } } }));
    at(5100, se({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 40 } }));
    expect(rates).toEqual([50, 40]);

    // Output a relay replayed after a daemon restart is not timed, nor is the call it was in the middle of.
    const replayed = (message: Record<string, unknown>) => ({ ...message, exocortex_replayed: true });
    at(6000, replayed(requesting));
    at(6000, replayed(se({ type: "message_start", message: { usage: { input_tokens: 2 } } })));
    at(6000, replayed(se({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 40 } })));
    at(6000, replayed(se({ type: "message_start", message: { usage: { input_tokens: 2 } } })));
    at(7000, se({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 40 } }));
    expect(rates).toEqual([50, 40]);
  });

  test("commits parallel tool calls only once every result is in", () => {
    const { callbacks } = recorder();
    const rounds: ProviderRound[] = [];
    callbacks.onProviderRound = (round) => rounds.push(round);
    const state = createClaudeStreamState(callbacks, "/work");
    const call = (id: string, uuid: string) => ({ type: "assistant", uuid, session_id: SESSION, parent_tool_use_id: null, message: { content: [{ type: "tool_use", id, name: "Read", input: { file_path: `/${id}` } }] } });
    const done = (id: string, uuid: string) => ({ type: "user", uuid, session_id: SESSION, parent_tool_use_id: null, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: id, is_error: false }] } });

    pushClaudeMessage(state, call("t1", "a-1"));
    pushClaudeMessage(state, call("t2", "a-2"));
    pushClaudeMessage(state, done("t1", "u-1"));
    expect(rounds).toHaveLength(0);
    pushClaudeMessage(state, done("t2", "u-2"));
    expect(rounds).toHaveLength(1);
    expect(rounds[0].messages.map((m) => m.role)).toEqual(["assistant", "user"]);
    expect(rounds[0].messages[1].content).toHaveLength(2);
    expect(rounds[0].messages[1].providerData?.anthropic?.resumeAt).toBe("u-2");
  });

  test("replaying confirmed text or thinking cannot repeat a saved round or rewind the final answer", () => {
    const rounds: ProviderRound[] = [];
    const updates: unknown[] = [];
    const state = createClaudeStreamState({
      ...recorder().callbacks, onProviderRound: round => { rounds.push(round); },
      onBlocksUpdate: blocks => { updates.push(blocks); },
    }, "/work");
    const first = { type: "assistant", uuid: "first", session_id: SESSION, message: { content: [
      { type: "thinking", thinking: "Read.", signature: "sig" }, { type: "text", text: "Checking." },
    ] } };
    const answer = TOOL_TURN[16];
    for (const frame of [first, TOOL_TURN[4], TOOL_TURN[6], answer, answer, first, TOOL_TURN.at(-1)!]) pushClaudeMessage(state, frame);
    const done = finalizeClaudeStream(state);
    expect(rounds[0].blocks.map(block => block.type)).toEqual(["thinking", "text", "tool_call", "tool_result"]);
    expect(done.blocks).toEqual([{ type: "text", text: "It printed hi." }]);
    expect(done.assistantProviderData?.anthropic?.resumeAt).toBe("a-3");
    expect(updates).toEqual([
      [{ type: "thinking", text: "Read.", signature: "sig" }, { type: "text", text: "Checking." }],
      [{ type: "text", text: "It printed hi." }],
    ]);
  });

  test("a model-less report or error echo cannot supply missing answer text", () => {
    const updates: unknown[] = [];
    const state = createClaudeStreamState({ ...recorder().callbacks, onBlocksUpdate: blocks => { updates.push(blocks); } }, "/work");
    pushClaudeMessage(state, { type: "result", subtype: "success", is_error: false, num_turns: 0, stop_reason: "end_turn", result: "No model ran." });
    expect(finalizeClaudeStream(state).text).toBe("");
    const failed = createClaudeStreamState({ ...recorder().callbacks, onBlocksUpdate: blocks => { updates.push(blocks); } }, "/work");
    pushClaudeMessage(failed, { type: "assistant", error: "server_error", message: { model: "<synthetic>", content: [{ type: "text", text: "Server failed." }] } });
    expect(() => pushClaudeMessage(failed, { type: "result", subtype: "success", is_error: true, stop_reason: "end_turn", result: "Server failed." })).toThrow("Server failed.");
    expect(updates).toEqual([]);
  });

  test.each(["late echo", "interrupted", "limit"])("a distinct API answer follows its tool even without message_start (%s)", end => {
    const rounds: ProviderRound[] = [];
    const state = createClaudeStreamState({ ...recorder().callbacks, onProviderRound: round => rounds.push(round) }, "/work");
    pushClaudeMessage(state, { type: "assistant", uuid: "call", session_id: SESSION, message: {
      id: "tools", content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "echo hi" } }],
    } });
    pushClaudeMessage(state, { type: "assistant", uuid: "answer", message: {
      id: "next", content: [{ type: "text", text: "Finished." }],
    } });
    if (end === "late echo") {
      pushClaudeMessage(state, TOOL_TURN[6]);
      pushClaudeMessage(state, { ...TOOL_TURN.at(-1), result: "Finished." });
    } else if (end === "limit") {
      expect(() => pushClaudeMessage(state, {
        type: "result", subtype: "error_during_execution", is_error: true, result: "You've hit your session limit",
      })).toThrow("session limit");
    } else commitInterruptedRound(state);
    const done = state.done ? finalizeClaudeStream(state) : undefined;
    const messages = [...rounds.flatMap(round => round.messages), ...(done?.transcriptMessages ?? [])];
    expect(messages).toMatchObject([
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_1" }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", is_error: end !== "late echo" }] },
      { role: "assistant", content: [{ type: "text", text: "Finished." }] },
    ]);
    expect(messages.at(-1)?.providerData?.anthropic?.resumeAt).toBe(end === "late echo" ? "answer" : undefined);
  });

  test("a limit during the next API call keeps partial text after the missing tool result", () => {
    const rounds: ProviderRound[] = [];
    const state = createClaudeStreamState({ ...recorder().callbacks, onProviderRound: round => rounds.push(round) }, "/work");
    for (const frame of [TOOL_TURN[4], TOOL_TURN[8], TOOL_TURN[14]]) pushClaudeMessage(state, frame);
    expect(() => pushClaudeMessage(state, {
      type: "result", subtype: "error_during_execution", is_error: true, result: "You've hit your session limit",
    })).toThrow("session limit");
    expect(rounds.flatMap(round => round.blocks.map(block => block.type))).toEqual(["tool_call", "tool_result", "text"]);
  });

  test("a repeated tool from another API message cannot close a newer pending host reply", () => {
    const rounds: ProviderRound[] = [];
    const state = createClaudeStreamState({ ...recorder().callbacks, onProviderRound: round => rounds.push(round) }, "/work");
    const call = (uuid: string, id: string) => ({ type: "assistant", uuid, session_id: SESSION, message: {
      id: "request-" + id, content: [{ type: "tool_use", id, name: "mcp__exocortex__exo", input: {} }],
    } });
    pushClaudeMessage(state, call("old", "toolu_1"));
    pushClaudeMessage(state, TOOL_TURN[6]);
    pushClaudeMessage(state, call("new", "t2"));
    state.hostResults.set("t2", { output: "host", isError: false });
    pushClaudeMessage(state, call("old-repeated", "toolu_1"));
    pushClaudeMessage(state, { type: "user", uuid: "u2", message: {
      content: [{ type: "tool_result", tool_use_id: "t2", content: "echo" }],
    } });
    expect(rounds[1].messages[1].content).toMatchObject([{ type: "tool_result", tool_use_id: "t2", content: "echo" }]);
    expect(rounds[1].messages[1].providerData?.anthropic?.resumeAt).toBe("u2");
  });

  test("late duplicate tool frames cannot reopen a committed call or move the final resume point backwards", () => {
    const { callbacks, events } = recorder();
    const rounds: ProviderRound[] = [];
    callbacks.onProviderRound = round => { rounds.push(round); };
    const state = createClaudeStreamState(callbacks, "/work");
    const use = TOOL_TURN[4], reply = TOOL_TURN[6], answer = TOOL_TURN[16];
    for (const frame of [use, reply, answer, reply, use, reply, TOOL_TURN.at(-1)!]) pushClaudeMessage(state, frame);
    const done = finalizeClaudeStream(state);
    expect(events).toEqual(["call:Bash:echo hi", "result:Bash:hi"]);
    expect(rounds).toHaveLength(1);
    expect(done.text).toBe("It printed hi.");
    expect(done.transcriptMessages).toHaveLength(1);
    expect(done.assistantProviderData?.anthropic?.resumeAt).toBe("a-3");
  });

  test("a repeated result inside a parallel batch leaves each new result and commits once", () => {
    const { callbacks } = recorder();
    const rounds: ProviderRound[] = [];
    callbacks.onProviderRound = round => { rounds.push(round); };
    const state = createClaudeStreamState(callbacks, "/work");
    const call = (id: string) => ({ type: "tool_use", id, name: "Read", input: { file_path: `/${id}` } });
    const result = (id: string) => ({ type: "tool_result", tool_use_id: id, content: id });
    pushClaudeMessage(state, { type: "assistant", uuid: "a1", session_id: SESSION, message: { content: [call("t1"), call("t2")] } });
    pushClaudeMessage(state, { type: "user", uuid: "u1", message: { content: [result("t1")] } });
    pushClaudeMessage(state, { type: "user", uuid: "u2", message: { content: [result("t1"), result("t2"), result("t2")] } });
    expect(rounds).toHaveLength(1);
    expect(rounds[0].messages[1].content).toMatchObject([{ tool_use_id: "t1" }, { tool_use_id: "t2" }]);
    expect(rounds[0].messages[1].providerData?.anthropic?.resumeAt).toBe("u2");
  });

  test("keeps streaming past a result Claude Code produced for its own turn", () => {
    const { events, callbacks } = recorder();
    const state = createClaudeStreamState(callbacks, "/work", "prompt-1");
    // Recorded from Claude Code 2.1.295 resuming a session whose process died
    // with background shells running: the orphan report gets a model-less turn.
    pushClaudeMessage(state, { type: "system", subtype: "task_notification", task_id: "b1", status: "stopped", session_id: SESSION });
    pushClaudeMessage(state, { type: "result", subtype: "success", is_error: false, num_turns: 0, stop_reason: null, origin: { kind: "task-notification" }, session_id: SESSION });
    expect(state.done).toBe(false);

    pushClaudeMessage(state, { type: "assistant", uuid: "a-1", session_id: SESSION, parent_tool_use_id: null, message: { content: [{ type: "text", text: "ok" }] } });
    pushClaudeMessage(state, { type: "result", subtype: "success", is_error: false, num_turns: 1, stop_reason: "end_turn", user_message_uuid: "prompt-1", user_message_uuids: ["prompt-1"], session_id: SESSION });
    expect(state.done).toBe(true);
    expect(finalizeClaudeStream(state).text).toBe("ok");
    expect(events).toEqual([]);
  });

  test("an interruption keeps the running tool calls, without a resume point inside them", () => {
    const { events, callbacks } = recorder();
    const rounds: ProviderRound[] = [];
    callbacks.onProviderRound = (round) => rounds.push(round);
    const state = createClaudeStreamState(callbacks, "/work");
    pushClaudeMessage(state, { type: "assistant", uuid: "a-1", session_id: SESSION, parent_tool_use_id: null, message: { content: [{ type: "text", text: "Waiting." }] } });
    pushClaudeMessage(state, { type: "assistant", uuid: "a-2", session_id: SESSION, parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "t1", name: "mcp__exocortex__chrono", input: { action: "sleep", duration: "4m" } }] } });

    commitInterruptedRound(state);
    expect(events.at(-1)).toBe("result:chrono:Interrupted before this tool call finished.");
    expect(rounds).toHaveLength(1);
    expect(rounds[0].messages).toEqual([
      {
        role: "assistant",
        content: [
          { type: "text", text: "Waiting." },
          { type: "tool_use", id: "t1", name: "chrono", input: { action: "sleep", duration: "4m" } },
        ],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "Interrupted before this tool call finished.", is_error: true }] },
    ]);

    // Nothing in flight: the orchestrator salvages streamed text itself.
    commitInterruptedRound(state);
    expect(rounds).toHaveLength(1);
  });

  test("a host chrono wait without a what is named by its target in the call and its history", () => {
    const { events, callbacks } = recorder();
    const rounds: ProviderRound[] = [];
    callbacks.onProviderRound = (round) => rounds.push(round);
    const state = createClaudeStreamState(callbacks, "/work");
    const input = { action: "wait", task_id: "unit:pm5-batch-x", max_wait: "1h" };
    pushClaudeMessage(state, { type: "assistant", uuid: "a-1", session_id: SESSION, parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "t1", name: "mcp__exocortex__chrono", input }] } });
    expect(events).toEqual(["call:chrono:wait: pm5-batch-x · up to 1h"]);
    commitInterruptedRound(state);
    expect(rounds[0].messages[0].content).toEqual([
      { type: "tool_use", id: "t1", name: "chrono", input, presentation: { subject: "pm5-batch-x", detail: "wait: pm5-batch-x · up to 1h" } },
    ]);
  });

  test("fails when Claude Code exits without a result", () => {
    const state = createClaudeStreamState(recorder().callbacks, "/work");
    pushClaudeMessage(state, TOOL_TURN[0]);
    expect(() => finalizeClaudeStream(state)).toThrow("exited before finishing");
  });

  test("surfaces error results", () => {
    const state = createClaudeStreamState(recorder().callbacks, "/work");
    expect(() => pushClaudeMessage(state, { type: "result", subtype: "error_during_execution", is_error: true, errors: ["boom"] })).toThrow("boom");
  });

  test("forwards subscription usage and refuses overage", () => {
    const { headers, callbacks } = recorder();
    const state = createClaudeStreamState(callbacks, "/work");
    const info = {
      status: "allowed",
      isUsingOverage: false,
      unifiedWindows: { five_hour: { utilization: 0.25, resetsAt: 1791496800 }, seven_day: { utilization: 0.5, resetsAt: 1791619200 } },
    };
    pushClaudeMessage(state, { type: "rate_limit_event", rate_limit_info: info });
    expect(headers[0].get(CLAUDE_ACCOUNT_HEADER)).toBeNull();
    expect(applyUsageHeaders(headers[0])).toBe("main");
    expect(getAccountUsage("main")).toEqual({
      fiveHour: { utilization: 25, resetsAt: 1791496800000 },
      sevenDay: { utilization: 50, resetsAt: 1791619200000 },
    });

    const other = recorder();
    const otherState = createClaudeStreamState(other.callbacks, "/work");
    otherState.account = "max2";
    pushClaudeMessage(otherState, { type: "rate_limit_event", rate_limit_info: info });
    expect(other.headers[0].get(CLAUDE_ACCOUNT_HEADER)).toBe("max2");

    let overage: unknown = null;
    try { pushClaudeMessage(state, { type: "rate_limit_event", rate_limit_info: { ...info, isUsingOverage: true, resetsAt: 1791619200 } }); } catch (error) { overage = error; }
    expect(overage).toBeInstanceOf(ClaudeOverageError);
    expect((overage as ClaudeOverageError).resetAt).toBe(1791619200000);
    // A usage limit like any other: the turn runs again on another account, API credits or after the reset.
    expect(isUsageLimitError(overage)).toBe(true);
  });
});

describe("a Fable turn that runs out of Fable allowance", () => {
  const RESET = Math.floor(Date.now() / 1000) + 2 * 86_400;
  /** What Claude Code 2.1.321 reports for a Fable request the API refuses past the allowance, with extra usage off. */
  const REFUSAL = {
    status: "rejected", rateLimitType: "seven_day_overage_included", resetsAt: RESET,
    overageStatus: "rejected", overageDisabledReason: "out_of_credits", isUsingOverage: false,
    unifiedWindows: { seven_day: { utilization: 0.6, resetsAt: RESET }, seven_day_overage_included: { utilization: 1, resetsAt: RESET, status: "rejected" } },
  };
  const TEXT = "You're out of usage credits. /model to switch models.";
  const apiError = (extra: Record<string, unknown> = {}) => ({
    type: "assistant", uuid: "err-1", session_id: SESSION, parent_tool_use_id: null, error: "rate_limit",
    message: { model: "<synthetic>", content: [{ type: "text", text: TEXT }] }, ...extra,
  });
  const result = (text = TEXT) => ({ type: "result", subtype: "success", is_error: true, result: text, session_id: SESSION });
  function fableState(account = "test-fable-stream") {
    const recorded = recorder();
    const rounds: ProviderRound[] = [];
    const state = createClaudeStreamState({ ...recorded.callbacks, onProviderRound: round => rounds.push(round) }, "/work");
    state.account = account;
    state.fableTurn = true;
    return { state, rounds, ...recorded };
  }
  const thrown = (run: () => void): unknown => {
    try { run(); } catch (error) { return error; }
    return null;
  };

  test("ends as a Fable limit, retried like a usage limit, without marking the account limited or showing Claude Code's error as the model's words", () => {
    const { state, rounds, headers, events } = fableState();
    try {
      pushClaudeMessage(state, se({ type: "content_block_delta", delta: { type: "text_delta", text: "Work so far." } }));
      pushClaudeMessage(state, { type: "rate_limit_event", rate_limit_info: REFUSAL });
      pushClaudeMessage(state, apiError({ is_api_error_message: true, api_error: "model_requires_usage_credits", api_error_params: { rate_limit_info: REFUSAL } }));
      const error = thrown(() => pushClaudeMessage(state, result()));
      expect(error).toBeInstanceOf(ClaudeFableLimitError);
      expect((error as ClaudeFableLimitError).resetAt).toBe(RESET * 1000);
      expect((error as Error).message).toBe(`Claude Code: ${TEXT}`);
      expect(isUsageLimitError(error)).toBe(true);
      // The turn's own output is kept for the retry; the error text is not part of it.
      expect(rounds.map(round => round.messages)).toEqual([[{ role: "assistant", content: [{ type: "text", text: "Work so far." }] }]]);
      expect(events).not.toContain(`text:${TEXT}`);
      // The event names the turn as Fable's, so the account keeps its other models.
      expect(headers[0].get(CLAUDE_FABLE_TURN_HEADER)).toBe("1");
      applyUsageHeaders(headers[0]);
      expect(getAccountLimitedUntil("test-fable-stream")).toBeNull();
      expect(getAccountUsage("test-fable-stream")?.fable?.limitedUntil).toBe(RESET * 1000);
    } finally {
      clearUsage("test-fable-stream");
    }
  });

  test("is recognized by any one sign: the error's kind, the refusal's record, or the text alone", () => {
    const texts = [
      TEXT,
      "You've reached your Fable limit. /model to switch models.",
      "You've reached your Fable limit. Run /usage-credits to continue or switch models with /model.",
      "Fable 5.2 requires usage credits. Switch to another model to continue.",
      "You've hit your Fable limit · resets Nov 14, 3am",
      "Fable limit reached · continuing on Fable 5.2 uses usage credits, and the prompt to confirm went unanswered — nothing was sent · answer it where this session is running, or /model to change",
    ];
    for (const text of texts) {
      expect(thrown(() => pushClaudeMessage(fableState().state, result(text)))).toBeInstanceOf(ClaudeFableLimitError);
    }
    // The kind alone, whatever the wording becomes.
    const byKind = fableState().state;
    pushClaudeMessage(byKind, apiError({ api_error: "model_requires_usage_credits", message: { content: [{ type: "text", text: "Reworded." }] } }));
    expect(thrown(() => pushClaudeMessage(byKind, result("Reworded.")))).toBeInstanceOf(ClaudeFableLimitError);
    // The refusal's own record, with no kind this build knows.
    const byRecord = fableState().state;
    pushClaudeMessage(byRecord, apiError({ is_api_error_message: true, api_error: "usage_limit_reached", api_error_params: { rate_limit_info: REFUSAL }, message: { content: [{ type: "text", text: "Reworded." }] } }));
    const error = thrown(() => pushClaudeMessage(byRecord, result("Reworded.")));
    expect(error).toBeInstanceOf(ClaudeFableLimitError);
    expect((error as ClaudeFableLimitError).resetAt).toBe(RESET * 1000);
    // The rejecting event alone.
    const byEvent = fableState().state;
    pushClaudeMessage(byEvent, { type: "rate_limit_event", rate_limit_info: REFUSAL });
    expect(thrown(() => pushClaudeMessage(byEvent, result("Reworded.")))).toBeInstanceOf(ClaudeFableLimitError);
  });

  test("the same signs on another model's turn, or on API credits, are not a Fable limit", () => {
    const { callbacks } = recorder();
    const opus = createClaudeStreamState(callbacks, "/work");
    const error = thrown(() => pushClaudeMessage(opus, result()));
    expect(error).not.toBeInstanceOf(ClaudeFableLimitError);
    expect(isUsageLimitError(error)).toBe(false);
    // A plan limit on a Fable turn stays the account's usage limit.
    const { state } = fableState();
    pushClaudeMessage(state, { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "seven_day", resetsAt: RESET, unifiedWindows: { seven_day: { utilization: 1, resetsAt: RESET } } } });
    const weekly = thrown(() => pushClaudeMessage(state, result("You've hit your weekly limit · resets Nov 14, 3am")));
    expect(weekly).not.toBeInstanceOf(ClaudeFableLimitError);
    expect(isUsageLimitError(weekly)).toBe(true);
    // Even when its wording speaks of usage credits (the plan ran out and extra usage has none).
    const { state: spent } = fableState();
    pushClaudeMessage(spent, { type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "seven_day", resetsAt: RESET, overageStatus: "rejected", overageDisabledReason: "out_of_credits" } });
    const outOfCredits = thrown(() => pushClaudeMessage(spent, result("You're out of usage credits · resets Nov 14, 3am")));
    expect(outOfCredits).not.toBeInstanceOf(ClaudeFableLimitError);
    expect(isUsageLimitError(outOfCredits)).toBe(true);
    // The 1M context window needing usage credits is about the window, not Fable's allowance.
    expect(thrown(() => pushClaudeMessage(fableState().state, result("API Error: Usage credits required for 1M context · run /usage-credits to turn them on")))).not.toBeInstanceOf(ClaudeFableLimitError);
  });

  test("Fable billed to paid extra usage stops the turn as a Fable limit; any other overage as a plan limit", () => {
    const { state, headers, rounds } = fableState();
    try {
      pushClaudeMessage(state, se({ type: "content_block_delta", delta: { type: "text_delta", text: "Started." } }));
      const overage = { ...REFUSAL, overageStatus: "allowed", isUsingOverage: true };
      const error = thrown(() => pushClaudeMessage(state, { type: "rate_limit_event", rate_limit_info: overage }));
      expect(error).toBeInstanceOf(ClaudeFableLimitError);
      expect((error as ClaudeFableLimitError).resetAt).toBe(RESET * 1000);
      expect(rounds.map(round => round.messages)).toEqual([[{ role: "assistant", content: [{ type: "text", text: "Started." }] }]]);
      applyUsageHeaders(headers[0]);
      expect(getAccountLimitedUntil("test-fable-stream")).toBeNull();
      // The whole plan on overage: not Fable's doing.
      const plan = { status: "rejected", rateLimitType: "seven_day", resetsAt: RESET, isUsingOverage: true, unifiedWindows: { seven_day: { utilization: 1, resetsAt: RESET } } };
      const other = thrown(() => pushClaudeMessage(fableState("test-fable-stream-2").state, { type: "rate_limit_event", rate_limit_info: plan }));
      expect(other).toBeInstanceOf(ClaudeOverageError);
      expect(other).not.toBeInstanceOf(ClaudeFableLimitError);
      expect(isUsageLimitError(other)).toBe(true);
    } finally {
      clearUsage("test-fable-stream");
    }
  });

  test("Claude Code switching the session off Fable by itself restarts the turn under Exocortex's routing", () => {
    const { state, rounds } = fableState();
    pushClaudeMessage(state, se({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Started." } }));
    const switched = { type: "system", subtype: "model_consent_fallback", choice: "cancelled", original_model: "claude-fable-5-2", fallback_model: "claude-opus-5-5", content: "Switched to Opus 5.5 for this session · Fable 5.2 requires usage credits · /model to change", session_id: SESSION };
    expect(thrown(() => pushClaudeMessage(state, switched))).toBeInstanceOf(ClaudeFableLimitError);
    expect(rounds.map(round => round.messages)).toEqual([[{ role: "assistant", content: [{ type: "thinking", thinking: "Started.", signature: "" }] }]]);
    // Another model's session is left alone.
    const { callbacks } = recorder();
    expect(thrown(() => pushClaudeMessage(createClaudeStreamState(callbacks, "/work"), switched))).toBeNull();
  });
});
