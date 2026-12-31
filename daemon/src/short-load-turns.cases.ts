/** Turns of a long Claude chat that is in memory from a recent prompt on (load-start.ts), against the same turns with all of it loaded. */
import { afterEach, expect, spyOn, test } from "bun:test";
import { updateExocortexConfig } from "@exocortex/shared/config";
import { REACTION_KIND, SENT_MESSAGE_KIND } from "@exocortex/shared/messages";
import { conversationWorkspaceDir } from "@exocortex/shared/paths";
import { streamMessage } from "./api";
import * as convStore from "./conversations";
import * as persistence from "./persistence";
import { prepareBtwRun } from "./btw/runner";
import { archivedUserCount, isRecentPart, storedMessageCount } from "./conversation-window";
import * as loader from "./conversation-loader";
import { SHORT_LOAD_MIN_ROWS } from "./load-start";
import { GOAL_NOTICE_KIND, historyPrefixHash, isRealUserMessage, type ApiMessage, type Conversation, type StoredMessage } from "./messages";
import { orchestrateCompactConversation, orchestrateGoalCycle, orchestrateReplayConversation, orchestrateSendMessage } from "./orchestrator";
import * as openAIAuth from "./providers/openai/auth";
import { setClaudeAuthProbeForTests } from "./providers/anthropic/auth-cache";
import { planClaudePrompt } from "./providers/anthropic/prompt";
import { loadClaudeSdks } from "./providers/anthropic/sdk";
import { closeAllClaudeCodeSessions } from "./providers/anthropic/session";
import { sqliteConversationStorePath } from "./live-database";

const MODEL = "claude-opus-5-6";
const IDS: string[] = [];

const wholeLoads = (on: boolean) => updateExocortexConfig(config => { config.diagnostics = { ...config.diagnostics, wholeChatLoads: on }; });
const evict = async () => { await convStore.allStored(); convStore.conversationCacheInternalsForTest.evictClean(); };
const cached = (id: string): Conversation => convStore.getCached(id)!;

afterEach(async () => {
  wholeLoads(false);
  // No case undoes cleanup. Release the rows (including a 9 MB answer)
  // before the next chat starts.
  for (const id of IDS.splice(0)) convStore.purge(id);
  await convStore.allStored();
});

/** Everything a client is sent, and nothing to send it to. */
const server = (events: any[] = []) => ({
  sendTo(_client: unknown, event: any) { events.push(event); }, broadcast() {},
  sendToSubscribers(_id: string, event: any) { events.push(event); }, sendToSubscribersExcept() {},
  hasSubscribers: () => false, hasLegacyHistorySubscribers: () => false, sendHistoryUpdatedToSubscribers() {},
}) as never;

let clock = 1_000;
const reply = (id: string, text: string, uuid = `turn-${text}`) => ({
  text, thinking: "", stopReason: "stop" as const, blocks: [{ type: "text" as const, text }], toolCalls: [], inputTokens: 500, outputTokens: 5,
  assistantProviderData: { anthropic: { sessionId: "session", uuid, resumeAt: uuid, cwd: conversationWorkspaceDir(id) } },
});
const answers = (id: string, count: number, from: number): StoredMessage[] => Array.from({ length: count }, (_, i) => ({
  role: "assistant", content: `answer ${from + i}`, metadata: { startedAt: 1, endedAt: 1, model: MODEL, tokens: 1 },
  providerData: { anthropic: { sessionId: "session", uuid: `old-${from + i}`, resumeAt: `old-${from + i}`, cwd: conversationWorkspaceDir(id) } } as never,
}));

interface Asked { messages: ApiMessage[]; recent: boolean }
/** One turn; what the provider was asked, and whether the chat was in memory from a recent prompt on. */
async function turn(id: string, text: string, answer: (messages: ApiMessage[], options: any, callbacks: any) => unknown = () => reply(id, text),
  events: any[] = [], policy?: Parameters<typeof orchestrateSendMessage>[8]) {
  const asked: Asked[] = [];
  const outcome = await orchestrateSendMessage(server(events), null, undefined, id, text, clock++, {
    onHeaders() {}, onComplete() {},
    streamMessageFn: (async (_provider: unknown, messages: ApiMessage[], _model: unknown, callbacks: unknown, options: any) => {
      asked.push({ messages: [...messages], recent: isRecentPart(cached(id).messages) });
      return await answer(messages, options, callbacks);
    }) as never,
  }, undefined, policy);
  return { outcome, asked, plan: planClaudePrompt(asked[0]?.messages ?? [], conversationWorkspaceDir(id)) };
}

/** A Claude chat with a paused goal, which its first turn told the model, and then enough prompts to be loaded shortly. */
async function longChat(label: string, rows = SHORT_LOAD_MIN_ROWS + 200): Promise<string> {
  const id = `short-load-${label}`;
  IDS.push(id);
  const conv = convStore.create(id, "anthropic", MODEL as never, "short load");
  convStore.setGoal(id, "a goal told once");
  convStore.updateGoalStatus(id, "paused");
  await turn(id, "first");
  expect(conv.messages.filter(message => message.metadata?.kind === GOAL_NOTICE_KIND)).toHaveLength(1);
  return await fillHistory(conv, rows);
}

async function fillHistory(conv: Conversation, rows: number) {
  const id = conv.id;
  const more: StoredMessage[] = [];
  let history = conv.messages.length;
  for (let n = 0; history < rows; n++) {
    more.push({
      role: "user", content: `prompt ${n}`, metadata: { startedAt: 10_000 + n, endedAt: null, model: MODEL, tokens: 0, messageId: `m${n}` } as never,
      contextCheckpoint: { version: 1, provider: "anthropic", model: MODEL as never, windowId: null, transcriptHistoryCount: history, transcriptPrefixHash: "0".repeat(24), contextTokens: 100 + n },
    }, ...answers(id, 9, history));
    history += 10;
  }
  convStore.appendMessages(id, more);
  await evict();
  return id;
}

/** Stored rows without what differs between any two chats, and with the hash apart. */
function stored(id: string) {
  const messages = persistence.load(id)!.messages;
  return {
    hashes: messages.map(message => message.contextCheckpoint?.transcriptPrefixHash),
    rows: messages.map(message => JSON.parse(JSON.stringify({ ...message, contextCheckpoint: { ...message.contextCheckpoint, transcriptPrefixHash: null } })
      .replaceAll(id, "ID").replace(/\[msg:[^\]]+\]/g, "[msg]").replace(/"(messageId|startedAt|endedAt|workTimerStartedAt)":("[^"]*"|\d+)/g, '"$1":0')
      .replace(/"generationThroughput":\{[^}]*\}/g, '"generationThroughput":0'))),
  };
}

test("loads that begin at different prompts change nothing for the model and only the hash in the rows", async () => {
  const run = async (label: string, short: boolean[]) => {
    const id = await longChat(label);
    const turns = [], begins: number[] = [];
    for (const [step, recent] of short.entries()) {
      wholeLoads(!recent);
      const { asked, plan, outcome } = await turn(id, `step ${step}`);
      expect(outcome.ok).toBe(true);
      expect(asked.map(({ recent }) => recent)).toEqual([recent]);
      begins.push(storedMessageCount(cached(id).messages) - cached(id).messages.length);
      turns.push({ resume: plan.resume!.resumeAt, pending: plan.pending.map(message => JSON.stringify(message.content).replace(/\[msg:[^\]]+\]/, "[msg]")) });
      // Later loads begin at another prompt.
      convStore.appendMessages(id, answers(id, 25, 90_000 + step * 100));
      await evict();
    }
    return { turns, begins, ...stored(id) };
  };
  const whole = await run("whole", [false, false, false, false, false]);
  const mixed = await run("mixed", [false, true, true, false, true]);
  expect(whole.begins).toEqual([0, 0, 0, 0, 0]);
  const [, a, b, , c] = mixed.begins;
  expect(a).toBeGreaterThan(0);
  expect(b).toBeGreaterThan(a!);
  expect(c).toBeGreaterThan(b!);

  expect(mixed.turns).toEqual(whole.turns);
  expect(mixed.turns.map(({ resume }) => resume)).toEqual([expect.stringMatching(/^old-/), "old-90024", "old-90124", "old-90224", "old-90324"]);
  for (const [step, { pending }] of mixed.turns.entries()) expect(pending).toEqual([expect.stringContaining(`step ${step}`)]);
  expect(mixed.rows).toEqual(whole.rows);
  expect(mixed.rows.filter(row => row.metadata?.kind === GOAL_NOTICE_KIND)).toHaveLength(1);
  // The prompts of the short loads hash from another start on; nothing above took offence.
  const differing = mixed.hashes.flatMap((hash, row) => hash !== whole.hashes[row] ? [row] : []);
  expect(differing.length).toBeGreaterThanOrEqual(2);
  for (const row of differing) expect(mixed.rows[row].role).toBe("user");
}, 60_000);

test("what changed since the last notice is told once, and a goal cleared meanwhile too", async () => {
  const id = await longChat("notices");
  expect((await turn(id, "nothing new")).asked[0]!.recent).toBe(true);
  convStore.setGoal(id, "another goal");
  convStore.updateGoalStatus(id, "paused");
  const told = await turn(id, "a new goal");
  expect(told.plan.pending).toHaveLength(2);
  expect(JSON.stringify(told.plan.pending[0]!.content)).toContain("another goal");
  await evict();
  expect((await turn(id, "again")).plan.pending).toHaveLength(1);
}, 60_000);

test("a chat whose prompts have no record leaves one with its first load", async () => {
  const id = await longChat("left");
  const conv = (await convStore.getFullAsync(id, "test"))!;
  for (const message of conv.messages) if (message.contextCheckpoint) delete (message.contextCheckpoint as { loadStart?: unknown }).loadStart;
  convStore.markDirty(id, "messages");
  convStore.flush(id);
  await evict();
  expect((await turn(id, "one")).asked[0]!.recent).toBe(false);
  await evict();
  expect((await turn(id, "two")).asked[0]!.recent).toBe(true);
}, 60_000);

test("a turn that cannot resume its session gets all of the chat first", async () => {
  const moved = await longChat("moved");
  const conv = (await convStore.getFullAsync(moved, "test"))!;
  for (const message of conv.messages) if (message.providerData?.anthropic) message.providerData = { anthropic: { ...message.providerData.anthropic, cwd: "/elsewhere" } } as never;
  convStore.markDirty(moved, "messages");
  convStore.flush(moved);
  await evict();
  const { asked, plan, outcome } = await turn(moved, "in a new folder");
  expect(outcome.error).toBeUndefined();
  expect(plan.resume).toBeNull();
  expect(asked[0]!.recent).toBe(false);
  expect(asked[0]!.messages.length).toBeGreaterThan(SHORT_LOAD_MIN_ROWS);

  const switched = await longChat("switched");
  await convStore.getAsync(switched);
  expect(isRecentPart(cached(switched).messages)).toBe(true);
  convStore.setModel(switched, "openai", "gpt-6.1-sol" as never, "high", false);
  const other = await turn(switched, "to another provider", () => reply(switched, "x"));
  expect(other.outcome.error).toBeUndefined();
  expect(other.asked[0]!.messages.length).toBeGreaterThan(SHORT_LOAD_MIN_ROWS);
}, 60_000);

test("a goal goes on when its turn has to load the whole chat first", async () => {
  const id = await longChat("goal");
  await convStore.getAsync(id);
  convStore.setGoal(id, "carry on");
  expect(isRecentPart(cached(id).messages)).toBe(true);
  convStore.setModel(id, "openai", "gpt-6.1-sol" as never, "high", false);
  let asked = 0;
  const outcome = await orchestrateGoalCycle(server(), id, {
    onHeaders() {}, onComplete() {},
    streamMessageFn: (async (_provider: unknown, messages: ApiMessage[]) => {
      asked = messages.length;
      convStore.updateGoalStatus(id, "complete");
      return { ...reply(id, "goal work"), assistantProviderData: undefined };
    }) as never,
  });
  expect(outcome.error).toBeUndefined();
  expect(asked).toBeGreaterThan(SHORT_LOAD_MIN_ROWS);
  expect(cached(id).goal!.status).toBe("complete");
}, 60_000);

test("a session lost during a turn is replaced from the whole history", async () => {
  const id = await longChat("lost");
  const total = SHORT_LOAD_MIN_ROWS;
  let whole: ApiMessage[] = [];
  const { asked, outcome } = await turn(id, "go on", async (messages, options) => {
    whole = await options.wholeHistory(messages);
    return reply(id, "from the start");
  });
  expect(outcome.ok).toBe(true);
  expect(asked[0]!.recent).toBe(true);
  expect(asked[0]!.messages.length).toBeLessThan(total);
  const expected = persistence.load(id)!.messages.filter(message => message.role !== "system" && message.role !== "system_instructions").slice(0, -1);
  expect(whole.map(message => message.content)).toEqual(expected.map(message => message.content));
  // The chat itself went on as it was.
  expect(isRecentPart(cached(id).messages)).toBe(true);
}, 60_000);

/**
 * The real provider, with only the Claude Code process played: one asked to
 * resume a session named in `gone` ends as Claude Code does without its file.
 */
async function withClaudeCode(gone: Set<string>, run: (starts: ClaudeStart[], answer: (messages: ApiMessage[], options: any, callbacks: any) => unknown) => Promise<void>) {
  const starts: ClaudeStart[] = [], relay = process.env.EXOCORTEX_CLAUDE_RELAY;
  const sdks = await loadClaudeSdks(), { claude } = sdks;
  const query = ({ prompt, options }: { prompt: string | AsyncIterable<{ uuid?: string; message: { content: unknown } }>; options: any }) => {
    const start: ClaudeStart = { resume: options.resume ?? null, resumeAt: options.resumeSessionAt ?? null, told: [] };
    const session = `new-${starts.push(start)}`, closed = Promise.withResolvers<{ done: true; value: undefined }>();
    async function* output() {
      if (gone.has(options.resume)) {
        options.stderr(`No conversation found with session ID: ${options.resume}\n`);
        throw new Error("Claude Code process exited with code 1");
      }
      // A helper request, such as a summary, is one string.
      const input = typeof prompt === "string" ? async function* () { yield { uuid: undefined, message: { content: prompt } }; }() : prompt[Symbol.asyncIterator]();
      while (true) {
        const next = await Promise.race([input.next(), closed.promise]);
        if (next.done) return;
        start.told.push(next.value.message.content);
        const from = { session_id: options.resume ?? session, parent_tool_use_id: null };
        yield { type: "system", subtype: "init", ...from };
        yield { type: "assistant", uuid: `said-${starts.length}-${start.told.length}`, ...from, message: { content: [{ type: "text", text: "understood" }] } };
        yield { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", ...from, user_message_uuid: next.value.uuid, user_message_uuids: [next.value.uuid] };
      }
    }
    return Object.assign(output(), { close: () => closed.resolve({ done: true, value: undefined }), interrupt: async () => ({ still_queued: [] }) });
  };
  process.env.EXOCORTEX_CLAUDE_RELAY = "0";
  setClaudeAuthProbeForTests(async () => ({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" }));
  sdks.claude = { ...claude, query: query as never };
  try {
    await run(starts, (messages, options, callbacks) => streamMessage("anthropic", messages, MODEL as never, callbacks, options));
  } finally {
    closeAllClaudeCodeSessions("test over");
    sdks.claude = claude;
    setClaudeAuthProbeForTests(null);
    if (relay === undefined) delete process.env.EXOCORTEX_CLAUDE_RELAY; else process.env.EXOCORTEX_CLAUDE_RELAY = relay;
  }
}
interface ClaudeStart { resume: string | null; resumeAt: string | null; told: unknown[] }
/** What a process was told, without what differs between any two chats. */
const told = (start: ClaudeStart, id: string) => JSON.stringify(start.told).replaceAll(id, "ID").replace(/\[msg:[^\]]+\]/g, "[msg]");

test("the new session for a lost one is told exactly what a whole load would tell it", async () => {
  const run = async (label: string, recent: boolean) => {
    const id = await longChat(label);
    wholeLoads(!recent);
    let result!: { first: string; next: string; starts: unknown[] };
    await withClaudeCode(new Set(["session"]), async (starts, answer) => {
      const { asked, outcome } = await turn(id, "go on", answer);
      expect(outcome.error).toBeUndefined();
      expect(asked.map(({ recent }) => recent)).toEqual([recent]);
      expect(starts).toHaveLength(2);
      expect(starts[0]).toEqual({ resume: "session", resumeAt: expect.stringMatching(/^old-/), told: [] });
      closeAllClaudeCodeSessions("the daemon restarts");
      await evict();
      expect((await turn(id, "and on", answer)).outcome.error).toBeUndefined();
      result = { first: told(starts[1]!, id), next: told(starts[2]!, id), starts: starts.map(({ resume, resumeAt }) => ({ resume, resumeAt })) };
    });
    return { ...result, rows: stored(id).rows };
  };
  const whole = await run("lost-whole", false), short = await run("lost-short", true);
  for (const text of ["first", "prompt 0", "answer 5", "go on"]) expect(short.first).toContain(text);
  expect(short.first.split("a goal told once")).toHaveLength(2);
  expect(short.first === whole.first).toBe(true);
  // From then on the new session is the one resumed.
  expect(short.starts.slice(1)).toEqual([{ resume: null, resumeAt: null }, { resume: "new-2", resumeAt: "said-2-1" }]);
  expect(short.next).toContain("and on");
  expect(short.next).not.toContain("go on");
  expect(short.next).toBe(whole.next);
  expect(short.starts).toEqual(whole.starts);
  expect(short.rows).toEqual(whole.rows);
}, 60_000);

test("whether a lost session's chat still fits is asked of all of it, not of its recent part", async () => {
  const id = await longChat("lost-long");
  const conv = (await convStore.getFullAsync(id, "test"))!;
  conv.messages[conv.messages.findIndex(message => message.content === "answer 5")]!.content = "a long answer ".repeat(650_000);
  convStore.markDirty(id, "messages");
  convStore.flush(id);
  await evict();
  await withClaudeCode(new Set(["session"]), async (starts, answer) => {
    const { asked, outcome } = await turn(id, "go on", answer);
    expect(outcome.error).toBeUndefined();
    expect(asked[0]!.recent).toBe(true);
    // The lost one, the summary of all that fits, and the session that goes on from it.
    expect(starts.map(({ resume }) => resume)).toEqual(["session", null, null]);
    expect(told(starts[2]!, id)).toContain("go on");
    expect(told(starts[2]!, id)).not.toContain("a long answer");
    expect(cached(id).activeContext).toBeDefined();
  });
}, 60_000);

test("a lost session whose older messages cannot be read ends the turn with its own error, and nothing is lost", async () => {
  const id = await longChat("lost-unreadable");
  const before = persistence.load(id)!.messages.length, gone = new Set(["session"]);
  await withClaudeCode(gone, async (starts, answer) => {
    const reading = spyOn(convStore, "readOlderMessages").mockRejectedValue(new Error("the disk said no"));
    try {
      const { outcome } = await turn(id, "go on", answer);
      expect(reading).toHaveBeenCalled();
      expect(outcome.ok).toBe(false);
      expect(outcome.error).toContain("exited with code 1");
      expect(outcome.error).not.toContain("the disk said no");
    } finally { reading.mockRestore(); }
    // No session began with a part of the chat.
    expect(starts.every(({ resume, told }) => resume === "session" && told.length === 0)).toBe(true);
    await evict();
    const { messages } = persistence.load(id)!;
    expect(messages.length).toBeGreaterThan(before);
    expect(messages.filter(isRealUserMessage).at(-1)!.content).toContain("go on");

    // The next turn tries again, and the prompt without an answer is told too.
    const tries = starts.length;
    expect((await turn(id, "once more", answer)).outcome.error).toBeUndefined();
    expect(starts.slice(tries).map(({ resume }) => resume)).toEqual(["session", null]);
    for (const text of ["prompt 0", "go on", "once more"]) expect(told(starts.at(-1)!, id)).toContain(text);
  });
}, 60_000);

test("a session that is there again after such an error is resumed where it was", async () => {
  const id = await longChat("lost-back"), gone = new Set(["session"]);
  await withClaudeCode(gone, async (starts, answer) => {
    const reading = spyOn(convStore, "readOlderMessages").mockRejectedValue(new Error("the disk said no"));
    try { expect((await turn(id, "go on", answer)).outcome.ok).toBe(false); } finally { reading.mockRestore(); }
    gone.clear();
    await evict();
    expect((await turn(id, "once more", answer)).outcome.error).toBeUndefined();
    expect(starts.at(-1)).toMatchObject({ resume: "session", resumeAt: starts[0]!.resumeAt });
    const said = told(starts.at(-1)!, id);
    for (const text of ["go on", "once more"]) expect(said).toContain(text);
    expect(said).not.toContain("prompt 0");
  });
}, 60_000);

test("a native checkpoint on a short Claude load is rewritten with the entire uncovered tail available", async () => {
  const id = "short-load-portable";
  IDS.push(id);
  const conv = convStore.create(id, "anthropic", MODEL, "portable");
  convStore.appendMessages(id, [{ role: "user", content: "represented only by checkpoint", metadata: null }]);
  const hash = historyPrefixHash(conv.messages, 1);
  conv.activeContext = {
    version: 1, kind: "openai_native", provider: "openai", model: "gpt-6-astra", accountScope: "account-a",
    messages: [{ role: "assistant", content: [], providerData: { openai: { compactionItems: [{ encryptedContent: "opaque" }] } } }],
    transcriptHistoryCount: 1, transcriptPrefixHash: hash, compactionHistoryCount: 1, compactionPrefixHash: hash,
    windowId: id + ":1", windowNumber: 1, compactedAt: 1, compactionCount: 1,
  };
  await fillHistory(conv, SHORT_LOAD_MIN_ROWS + 200);
  const loaded = (await convStore.getAsync(id))!;
  expect(isRecentPart(loaded.messages)).toBe(true);
  expect(loaded.activeContext?.kind).toBe("openai_native");
  const scope = spyOn(openAIAuth, "getCurrentAccountScope").mockReturnValue("account-a");
  try {
    const { asked, outcome } = await turn(id, "continue", (_messages, options) =>
      reply(id, options.tracking?.source === "context_compaction" ? "portable summary" : "done"));
    expect(outcome.error).toBeUndefined();
    expect(asked).toHaveLength(2);
    expect(JSON.stringify(asked[0]!.messages)).toContain("opaque");
    const replay = JSON.stringify(asked[1]!.messages);
    for (const text of ["portable summary", "prompt 0", "continue"]) expect(replay).toContain(text);
    expect(replay).not.toContain("opaque");
    expect(replay).not.toContain("represented only by checkpoint");
    await evict();
    expect(persistence.load(id)!.activeContext?.kind).toBe("plaintext");
  } finally { scope.mockRestore(); }
}, 60_000);

test("a compaction, asked for or forced by a lost session, summarizes the whole chat", async () => {
  const summary = (seen: ApiMessage[][]) => async (messages: ApiMessage[]) => { seen.push([...messages]); return reply("none", "the summary"); };
  const oldest = (messages: ApiMessage[]) => JSON.stringify(messages).includes("prompt 0");

  const asked = await longChat("compact");
  const seen: ApiMessage[][] = [];
  const outcome = await orchestrateCompactConversation(server(), null, undefined, asked, clock++, { onHeaders() {}, onComplete() {}, streamMessageFn: (async (_p: unknown, m: ApiMessage[]) => summary(seen)(m)) as never });
  expect(outcome.error).toBeUndefined();
  expect(oldest(seen[0]!)).toBe(true);
  await evict();
  // It keeps recent messages beside the summary.
  expect((await turn(asked, "after it")).asked[0]!.messages.length).toBeLessThan(SHORT_LOAD_MIN_ROWS / 2);

  const forced = await longChat("forced");
  const requests: ApiMessage[][] = [];
  const result = await turn(forced, "go on", (messages) => {
    requests.push([...messages]);
    if (requests.length === 1) throw Object.assign(new Error("prompt is too long: context window exceeded"), { name: "ContextWindowProviderError" });
    return reply(forced, requests.length === 2 ? "the summary" : "done");
  });
  expect(result.asked[0]!.recent).toBe(true);
  expect(result.outcome.error).toBeUndefined();
  expect(oldest(requests[1]!)).toBe(true);
  // The summary stands for all before it now, also for an aside.
  const inMemory = cached(forced);
  expect(isRecentPart(inMemory.messages)).toBe(true);
  expect(await convStore.readOlderMessages(inMemory, "/btw")).toEqual([]);
  expect(JSON.stringify(prepareBtwRun(inMemory, { type: "btw_query", convId: forced, sessionId: "s", query: "?", startedAt: 1 }, "?", []).messages)).toContain("the summary");
  const { conversation } = (await loader.loadConversationOffThread(forced, false, sqliteConversationStorePath(), true))!;
  expect(conversation.activeContext).toBeDefined();
  // A short load wrote this checkpoint; the store takes it and later turns start from it.
  await evict();
  const next = await turn(forced, "after it");
  expect(next.outcome.ok).toBe(true);
  expect(next.asked[0]!.messages.length).toBeLessThan(SHORT_LOAD_MIN_ROWS / 2);
  expect(JSON.stringify(next.asked[0]!.messages)).toContain("the summary");
}, 60_000);

const users = (id: string) => persistence.load(id)!.messages.filter(isRealUserMessage);

test("unwinding within the recent part and to its first prompt keeps the session", async () => {
  const id = await longChat("unwind");
  const { messages } = (await convStore.getAsync(id))!;
  const begin = storedMessageCount(messages) - messages.length;
  const before = users(id), first = before.findIndex(message => message.metadata!.startedAt === messages[0]!.metadata!.startedAt);
  const within = (await convStore.unwindTo(id, before.length - 1, undefined, before.at(-1)!.metadata!.startedAt))!;
  expect(within.status).toBe("applied");
  expect(within.contextTokens).toBe(before.at(-1)!.contextCheckpoint!.contextTokens);
  expect(isRecentPart(cached(id).messages)).toBe(true);
  expect(users(id)).toHaveLength(before.length - 1);
  expect((await turn(id, "again")).plan.pending).toHaveLength(1);

  const start = (await convStore.unwindTo(id, first, undefined, before[first]!.metadata!.startedAt))!;
  expect(start.contextTokens).toBe(before[first]!.contextCheckpoint!.contextTokens);
  expect(persistence.load(id)!.messages).toHaveLength(begin);
  // Nothing of the session is in memory now, so the turn loads it all.
  const { asked, plan } = await turn(id, "from there");
  expect(asked[0]!.recent).toBe(false);
  expect(plan.resume).not.toBeNull();
  expect(plan.pending).toHaveLength(1);
}, 60_000);

test("unwinding to an older prompt loads the chat, also during a turn", async () => {
  const id = await longChat("unwind-older");
  await convStore.getAsync(id);
  expect(isRecentPart(cached(id).messages)).toBe(true);
  const all = users(id), target = 20;
  expect(archivedUserCount(cached(id).messages)).toBeGreaterThan(target);
  const result = (await convStore.unwindTo(id, target, undefined, all[target]!.metadata!.startedAt))!;
  expect(result).toMatchObject({ status: "applied", contextTokens: all[target]!.contextCheckpoint!.contextTokens });
  expect(users(id)).toHaveLength(target);
  expect((await turn(id, "from an old prompt")).plan.pending).toHaveLength(1);

  const busy = await longChat("unwind-busy");
  let stop!: Promise<unknown>, refused: unknown;
  const prompts = users(busy);
  const running = await turn(busy, "running", async (_messages, options, callbacks) => {
    expect(archivedUserCount(cached(busy).messages)).toBeGreaterThan(target);
    callbacks.onBlockStart("text"); callbacks.onText?.("half an answer");
    // One that is not there does not stop the turn.
    refused = await convStore.unwindTo(busy, target, undefined, 1);
    expect(options.signal.aborted).toBe(false);
    stop = convStore.unwindTo(busy, target, undefined, prompts[target]!.metadata!.startedAt);
    await new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(new Error("aborted"))));
  });
  expect(refused).toBeNull();
  expect(running.asked[0]!.recent).toBe(true);
  expect(await stop).toMatchObject({ status: "applied" });
  expect(users(busy)).toHaveLength(target);
  expect(persistence.load(busy)!.messages.at(-1)!.role).toBe("assistant");
  const { outcome, plan } = await turn(busy, "goes on");
  expect(outcome.ok).toBe(true);
  expect(plan.pending).toHaveLength(1);
}, 60_000);

test("trimming and new instructions work on all of the chat", async () => {
  const id = await longChat("rewrite");
  await convStore.getAsync(id);
  const conv = (await convStore.getFullAsync(id, "instructions edited"))!;
  expect(isRecentPart(conv.messages)).toBe(false);
  await convStore.setSystemInstructions(id, "be brief");
  await evict();
  const { asked } = await turn(id, "with instructions");
  // Every row moved by one: the prompts' records name others now.
  expect(asked[0]!.recent).toBe(false);
  expect(convStore.getEffectiveSystemInstructions(id)).toContain("be brief");
  await evict();
  expect((await turn(id, "again")).asked[0]!.recent).toBe(true);
  expect(convStore.getEffectiveSystemInstructions(id)).toContain("be brief");
}, 60_000);

async function replyChat(label: string) {
  const id = `short-quote-${label}`;
  IDS.push(id);
  const conv = convStore.create(id, "anthropic", MODEL as never, "older replies");
  await turn(id, "first");
  await fillHistory(conv, SHORT_LOAD_MIN_ROWS + 200);
  expect(isRecentPart((await convStore.getAsync(id))!.messages)).toBe(true);
  return id;
}

test.each(["direct", "queued"])("an unreadable older quote holds a %s reply before admission", async mode => {
  const id = await replyChat(mode);
  const queued = mode === "queued";
  const policy = queued ? { queueEntryId: "waiting-reply" } : { replyTo: "m3" };
  if (queued) await convStore.pushQueuedMessage(id, "explain", "next-turn", undefined, null, undefined, "waiting-reply", clock++, undefined, "m3");
  const worker = spyOn(loader, "askStoreOffThread").mockRejectedValue(new Error("Conversation loader exited"));
  const fallback = spyOn(persistence, "findChatMessage").mockImplementation(() => { throw new Error("read failed"); });
  try {
    const { outcome, asked } = await turn(id, "explain", undefined, [], policy);
    expect(fallback).toHaveBeenCalledWith(id, "m3");
    expect(asked).toHaveLength(0);
    expect(outcome.error).toContain("reply");
    if (queued) {
      expect(outcome.retryableAdmission).toBe(true);
      expect(convStore.getQueuedMessageById("waiting-reply")?.replyTo).toBe("m3");
    }
    fallback.mockRestore();
    // The worker alone can fail as long as the fallback found the quote.
    const recovered = await turn(id, "explain", undefined, [], policy);
    expect(recovered.asked).toHaveLength(1);
    expect(recovered.asked[0]!.messages.at(-1)!.metadata?.replyTo).toMatchObject({ id: "m3", excerpt: "prompt 3" });
  } finally {
    fallback.mockRestore();
    worker.mockRestore();
  }
  // A verified miss keeps the existing behavior for old clients with stale reply IDs.
  expect((await turn(id, "no longer here", undefined, [], { replyTo: "gone" })).outcome.ok).toBe(true);
}, 60_000);

test("an unavailable older quote keeps its place in provider offers and at a tool boundary", async () => {
  const id = await replyChat("inject");
  let round = 0;
  const offered: string[][] = [];
  const waiting: string[] = [];
  const reading = spyOn(convStore, "askOffThread").mockRejectedValue(new Error("reader unavailable"));
  try {
    const { asked, outcome } = await turn(id, "start", async (_messages, options) => {
      if (round++ === 0) {
        await convStore.pushQueuedMessage(id, "about that", "next-turn", undefined, null, undefined, "earlier", clock++, undefined, "m3");
        await convStore.pushQueuedMessage(id, "and this", "next-turn", undefined, null, undefined, "later", clock++);
        const pending = () => options.queuedInput.pending().map((entry: { id: string }) => entry.id);
        offered.push(pending());
        await new Promise<void>(resolve => setImmediate(resolve));
        offered.push(pending());
        return { ...reply(id, ""), stopReason: "tool_use", blocks: [],
          toolCalls: [{ id: "r1", name: "send_user_message", input: { message: "answer" } }] };
      }
      waiting.push(...convStore.getQueuedMessages(id).map(entry => entry.id));
      for (const key of waiting) convStore.removeQueuedMessageById(key);
      return reply(id, "done");
    });
    expect(outcome.ok).toBe(true);
    expect(reading).toHaveBeenCalledWith("findChatMessage", id, "m3");
    expect(offered).toEqual([[], []]);
    expect(waiting).toEqual(["earlier", "later"]);
    expect(asked.at(-1)!.messages.some(m => m.metadata?.queueEntryId)).toBe(false);
  } finally { reading.mockRestore(); }
}, 60_000);

test("restart supplies older queued quotes before Claude replays buffered receipts", async () => {
  const id = await replyChat("restart");
  await convStore.pushQueuedMessage(id, "explain", "next-turn", undefined, null, undefined, "quoted", clock++, undefined, "m3");
  await convStore.pushQueuedMessage(id, "then check", "next-turn", undefined, null, undefined, "following", clock++);
  const offered: string[][] = [];
  const reading = spyOn(convStore, "askOffThread").mockRejectedValueOnce(new Error("reader restarting"));
  const outcome = await orchestrateReplayConversation(server(), null, undefined, id, clock++, {
    interruptedLoad: { queuedReplay: true, current: () => true, defer: () => { throw new Error("Unexpected deferral"); } },
    onHeaders() {}, onComplete() {},
    streamMessageFn: async (_provider, _messages, _model, callbacks, options) => {
      // A detached process can have the entire answer buffered. It binds
      // the receipt against the initial pending() synchronously on adoption.
      const initial = options!.queuedInput!.pending();
      offered.push(initial.map(entry => entry.text));
      if (initial.length) await callbacks.onQueuedInput!(initial);
      return reply(id, "done");
    },
  }, { resumesInterruptedRun: true }).finally(() => reading.mockRestore());
  expect(outcome.ok).toBe(true);
  expect(offered).toEqual([[expect.stringContaining("prompt 3"), expect.stringContaining("then check")]]);
  const prompts = cached(id).messages.filter(message => message.metadata?.queueEntryId);
  expect(prompts.map(message => message.metadata?.queueEntryId)).toEqual(["quoted", "following"]);
  expect(prompts[0].metadata?.replyTo).toMatchObject({ id: "m3", excerpt: "prompt 3" });
}, 10_000);

test("a provider receipt honors the original older quote lookup even on a verified miss", async () => {
  const id = await replyChat("miss");
  const reading = spyOn(convStore, "askOffThread").mockResolvedValue(null);
  try {
    const { outcome } = await turn(id, "start", async (_messages, options, callbacks) => {
      await convStore.pushQueuedMessage(id, "reply", "next-turn", undefined, null, undefined, "reply-id", clock++, undefined, "gone");
      const source = options.queuedInput;
      const ready = Promise.withResolvers<void>();
      const unsubscribe = source.subscribe(() => ready.resolve());
      expect(source.pending()).toEqual([]);
      await ready.promise;
      unsubscribe();
      const inputs = source.pending();
      expect(inputs.map((x: { id: string }) => x.id)).toEqual(["reply-id"]);
      await callbacks.onQueuedInput(inputs);
      return reply(id, "ok");
    });
    expect(outcome.ok).toBe(true);
    expect(reading.mock.calls.filter(([question]) => question === "findChatMessage")).toHaveLength(1);
    const prompt = cached(id).messages.find(m => m.metadata?.queueEntryId === "reply-id")!;
    expect(prompt.metadata?.replyTo).toBeUndefined();
    expect(prompt.content).toContain("reply");
  } finally { reading.mockRestore(); }
}, 10_000);

test("replies and reactions to messages from before the recent part find them", async () => {
  const id = await longChat("chat-target");
  const tool = (call: string, name: string, input: Record<string, unknown>) => ({ ...reply(id, ""), stopReason: "tool_use" as const, blocks: [], toolCalls: [{ id: call, name, input }] });
  let round = 0;
  const { outcome, asked } = await turn(id, "hello", async () => {
    switch (round++) {
      case 0: return tool("t1", "react_to_message", { message_id: "m2", emoji: "👍" });
      case 1:
        await convStore.pushQueuedMessage(id, "about that", "next-turn", undefined, null, undefined, "queued-reply", clock++, undefined, "m3");
        return tool("t2", "send_user_message", { message: "answer", reply_to: "m1" });
      default: return reply(id, "done");
    }
  });
  expect(outcome.error).toBeUndefined();
  expect(asked.map(({ recent }) => recent)).toEqual([true, true, true]);
  const { messages } = cached(id);
  expect(messages.find(message => message.metadata?.kind === REACTION_KIND)!.metadata!.reaction!.target).toMatchObject({ id: "m2", excerpt: "prompt 2" });
  expect(messages.find(message => message.metadata?.kind === SENT_MESSAGE_KIND)!.metadata!.sent!.replyTo).toMatchObject({ id: "m1", excerpt: "prompt 1" });
  const queued = messages.find(message => message.metadata?.queueEntryId === "queued-reply")!;
  expect(queued.metadata!.replyTo).toMatchObject({ id: "m3", excerpt: "prompt 3" });
  expect(JSON.stringify(queued.content)).toContain("prompt 3");
  // What an unwind would show: the size the provider reported, not an estimate of the whole transcript.
  expect(queued.contextCheckpoint!.contextTokens).toBe(500);

  // The same when the reply starts a turn, and when a provider with its own tool loop takes it.
  await evict();
  await convStore.getAsync(id);
  let offered: string[] = [];
  await turn(id, "more", async (_messages, options) => {
    const heard = Promise.withResolvers<void>();
    const stop = options.queuedInput.subscribe(() => { if (options.queuedInput.pending().length) heard.resolve(); });
    await convStore.pushQueuedMessage(id, "and that", "next-turn", undefined, null, undefined, "taken-reply", clock++, undefined, "m4");
    await heard.promise;
    offered = options.queuedInput.pending().map((entry: { text: string }) => entry.text);
    stop();
    convStore.removeQueuedMessageById("taken-reply");
    return reply(id, "ok");
  });
  expect(offered).toEqual([expect.stringContaining("prompt 4")]);
}, 60_000);

test("/btw replays the whole chat", async () => {
  const id = await longChat("aside");
  const conv = (await convStore.getAsync(id))!;
  expect(isRecentPart(conv.messages)).toBe(true);
  const command = { type: "btw_query" as const, convId: id, sessionId: "s", query: "why?", startedAt: 1 };
  expect(() => prepareBtwRun(conv, command, "why?")).toThrow(/older messages/);
  const { messages } = prepareBtwRun(conv, command, "why?", await convStore.readOlderMessages(conv, "/btw"));
  const whole = persistence.load(id)!.messages.filter(message => message.role !== "system" && message.role !== "system_instructions");
  expect(messages.slice(0, -1).map(message => message.content)).toEqual(whole.map(message => message.content));
}, 60_000);
