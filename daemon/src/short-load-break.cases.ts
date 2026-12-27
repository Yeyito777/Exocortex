/** Attempts to break turns of a chat that is in memory from a recent prompt on (load-start.ts). */
import { afterEach, expect, spyOn, test } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { conversationWorkspaceDir } from "@exocortex/shared/paths";
import { streamMessage } from "./api";
import { buildConversationApiContext } from "./context-compaction";
import * as loader from "./conversation-loader";
import * as convStore from "./conversations";
import { archivedUserCount, archiveWindow, isRecentPart } from "./conversation-window";
import { SHORT_LOAD_MIN_ROWS } from "./load-start";
import { isRealUserMessage, type ApiMessage, type StoredMessage } from "./messages";
import { orchestrateSendMessage } from "./orchestrator";
import * as persistence from "./persistence";
import * as streaming from "./streaming";
import { getClaudeBinary } from "./providers/anthropic/cli";
import * as auth from "./providers/anthropic/auth";
import * as notices from "./turn-notices";

const MODEL = "claude-opus-5-6";
const IDS: string[] = [];
const spies: Array<{ mockRestore(): void }> = [];
const evict = async () => { await convStore.allStored(); convStore.conversationCacheInternalsForTest.evictClean(); };
afterEach(() => { for (const spy of spies.splice(0)) spy.mockRestore(); for (const id of IDS.splice(0)) convStore.remove(id); });

const server = (events: any[] = []) => ({
  sendTo(_client: unknown, event: any) { events.push(event); }, broadcast() {},
  sendToSubscribers(_id: string, event: any) { events.push(event); }, sendToSubscribersExcept() {},
  hasSubscribers: () => false, hasLegacyHistorySubscribers: () => false, sendHistoryUpdatedToSubscribers() {},
}) as never;

let clock = 1_000;
const data = (id: string, uuid: string) => ({ anthropic: { sessionId: "11111111-1111-4111-8111-111111111111", uuid, resumeAt: uuid, cwd: conversationWorkspaceDir(id) } });
const reply = (id: string, text: string) => ({
  text, thinking: "", stopReason: "stop" as const, blocks: [{ type: "text" as const, text }], toolCalls: [], inputTokens: 500, outputTokens: 5,
  assistantProviderData: data(id, `turn-${text}`),
});
async function longChat(label: string): Promise<string> {
  const id = `short-break-${label}`;
  IDS.push(id);
  convStore.create(id, "anthropic", MODEL as never, "short break");
  const rows: StoredMessage[] = [];
  for (let n = 0; rows.length < SHORT_LOAD_MIN_ROWS + 200; n++) {
    rows.push({
      role: "user", content: `prompt ${n}`, metadata: { startedAt: 10_000 + n, endedAt: null, model: MODEL, tokens: 0, messageId: `m${n}` } as never,
      contextCheckpoint: { version: 1, provider: "anthropic", model: MODEL as never, windowId: null, transcriptHistoryCount: rows.length, transcriptPrefixHash: "0".repeat(24), contextTokens: 100 + n },
    }, ...Array.from({ length: 9 }, (_, i): StoredMessage => ({
      role: "assistant", content: `answer ${n}.${i}`, metadata: { startedAt: 1, endedAt: 1, model: MODEL, tokens: 1 }, providerData: data(id, `old-${n}.${i}`) as never,
    })));
  }
  convStore.appendMessages(id, rows);
  await evict();
  return id;
}
const send = (id: string, text: string, streamMessageFn: unknown, events: any[] = []) =>
  orchestrateSendMessage(server(events), null, undefined, id, text, clock++, { onHeaders() {}, onComplete() {}, streamMessageFn: streamMessageFn as never });

/** Holds the next turn between its checks and its prompt. */
function holdAdmission() {
  const reached = Promise.withResolvers<void>(), go = Promise.withResolvers<void>();
  const real = notices.loadClientOriginAncestors;
  const spy = spyOn(notices, "loadClientOriginAncestors").mockImplementationOnce(async (...args) => { reached.resolve(); await go.promise; return real(...args); });
  spies.push(spy);
  return { reached: reached.promise, go: go.resolve };
}

// A small fixture has 50 prompts. The most recent 20 are still in memory.
const olderPrompt = 20;
async function forUnwind(label: string): Promise<string> {
  const id = await longChat(label);
  const conv = (await convStore.getAsync(id))!;
  expect(archivedUserCount(conv.messages)).toBeGreaterThan(olderPrompt);
  return id;
}

test("an unwind to an older prompt while a turn is starting waits for it, and stops it", async () => {
  const id = await forUnwind("admission");
  const { reached, go } = holdAdmission();
  let asked: ApiMessage[] = [];
  const running = send(id, "the new prompt", async (_p: unknown, messages: ApiMessage[], _model: unknown, _callbacks: unknown, options: any) => {
    asked = [...messages];
    return new Promise((_, reject) => { options.signal.addEventListener("abort", () => reject(new Error("aborted"))); if (options.signal.aborted) reject(new Error("aborted")); });
  });
  await reached;
  const target = persistence.load(id)!.messages.filter(isRealUserMessage)[olderPrompt]!;
  const handoff = spyOn(streaming, "isStreamHandoffActive");
  spies.push(handoff);
  let settled = false;
  const unwinding = convStore.unwindTo(id, olderPrompt, undefined, target.metadata!.startedAt!).finally(() => { settled = true; });
  // The unwind should still be waiting on the same handoff on its second poll.
  try {
    for (let i = 0; i < 200 && !settled && handoff.mock.calls.length < 2; i++) await Bun.sleep(5);
    expect(handoff.mock.calls.slice(0, 2)).toEqual([[id], [id]]);
    expect(settled).toBe(false);
  } finally {
    go();
  }
  const [unwound, outcome] = await Promise.all([unwinding, running]);
  await convStore.allStored();
  const stored = persistence.load(id)!.messages;
  // The unwind stopped it, as it stops one that runs.
  expect(unwound).toMatchObject({ status: "applied" });
  expect(outcome).toMatchObject({ ok: false, aborted: true });
  if (asked.length) expect(TOLD(asked.at(-1)!.content)).toContain("the new prompt");
  expect(stored.filter(isRealUserMessage)).toHaveLength(olderPrompt);
  expect(TOLD((await ask(id, "from there")).at(-1)!.content)).toContain("from there");
}, 60_000);

/** Holds the next load of a whole chat after it was read. */
function holdWholeLoad() {
  const reached = Promise.withResolvers<void>(), go = Promise.withResolvers<void>(), real = loader.loadConversationOffThread;
  let held = false;
  spies.push(spyOn(loader, "loadConversationOffThread").mockImplementation(async (...args) => {
    const result = await real(...args);
    if (!args[3] && !held) { held = true; reached.resolve(); await go.promise; }
    return result;
  }));
  return { reached: reached.promise, go: go.resolve };
}

for (const [what, meanwhile, ends] of [
  ["renamed", (id: string) => { convStore.rename(id, "another name"); }, "goes on"],
  ["given a goal", (id: string) => { convStore.setGoal(id, "a new goal"); convStore.updateGoalStatus(id, "paused"); }, "goes on"],
  ["given another model", (id: string) => { convStore.setModel(id, "openai", "gpt-6.1-sol" as never, "high", true); }, "goes on"],
  ["stopped", (id: string) => { convStore.clearStreamHandoff(id); }, "stops"],
  ["deleted", (id: string) => { convStore.remove(id); }, "stops"],
] as Array<[string, (id: string) => void, string]>) test(`a chat ${what} while its turn loads all of it`, async () => {
  const id = await longChat(`load-${what.replaceAll(" ", "-")}`);
  await convStore.getAsync(id);
  convStore.setModel(id, "openai", "gpt-6.1-sol" as never, "high", false);
  const rows = persistence.load(id)!.messages.length, held = holdWholeLoad();
  let asked: ApiMessage[] = [];
  const running = send(id, "carry on", async (_p: unknown, messages: ApiMessage[]) => { asked = [...messages]; return { ...reply(id, "ok"), assistantProviderData: undefined }; });
  await held.reached;
  meanwhile(id);
  held.go();
  const outcome = await running;
  await convStore.allStored();
  if (ends === "goes on") {
    expect(outcome.error).toBeUndefined();
    expect(asked.length).toBeGreaterThan(rows);
    expect(TOLD(asked.at(-1)!.content)).toContain("carry on");
    const stored = persistence.load(id)!;
    expect(stored.messages.slice(0, rows).map(message => message.content)).toEqual(asked.slice(0, rows).map(message => message.content));
    if (what === "renamed") expect(stored.title).toBe("another name");
    if (what === "given a goal") { expect(stored.goal!.objective).toBe("a new goal"); expect(TOLD(asked)).toContain("a new goal"); }
  } else {
    expect(outcome.ok).toBe(false);
    expect(asked).toEqual([]);
    expect(convStore.isStreaming(id)).toBe(false);
    if (what === "stopped") expect(persistence.load(id)!.messages).toHaveLength(rows);
    else expect(convStore.hasConversation(id)).toBe(false);
  }
}, 60_000);

test("an unwind while a starting turn loads all of the chat", async () => {
  const id = await forUnwind("both-load");
  convStore.setModel(id, "openai", "gpt-6.1-sol" as never, "high", false);
  const users = persistence.load(id)!.messages.filter(isRealUserMessage), held = holdWholeLoad();
  const running = send(id, "carry on", async () => ({ ...reply(id, "ok"), assistantProviderData: undefined }));
  await held.reached;
  const unwinding = convStore.unwindTo(id, olderPrompt, undefined, users[olderPrompt]!.metadata!.startedAt!);
  held.go();
  // The unwind came before the turn's own check for one.
  expect((await running).error).toContain("unwind");
  expect(await unwinding).toMatchObject({ status: "applied" });
  await evict();
  expect(persistence.load(id)!.messages.filter(isRealUserMessage)).toHaveLength(olderPrompt);
  expect(TOLD((await ask(id, "from there")).at(-1)!.content)).toContain("from there");
}, 60_000);

test("a message sent and one queued while an unwind of a running turn loads the chat", async () => {
  const id = await forUnwind("unwind-send");
  const users = persistence.load(id)!.messages.filter(isRealUserMessage);
  let unwound!: Promise<unknown>, held!: ReturnType<typeof holdWholeLoad>;
  const running = send(id, "running", async (_p: unknown, _m: unknown, _model: unknown, _c: unknown, options: any) => {
    const aborted = new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    unwound = convStore.unwindTo(id, olderPrompt, undefined, users[olderPrompt]!.metadata!.startedAt!);
    return aborted;
  });
  await running;
  held = holdWholeLoad();
  await Promise.race([held.reached, unwound]);
  const refused = await send(id, "too early", async () => { throw new Error("must not be asked"); });
  expect(refused.error).toContain("unwind");
  convStore.pushQueuedMessage(id, "a wake", "message-end", undefined, null, undefined, "wake-1", clock++, { kind: "chrono" } as never);
  held.go();
  expect(await unwound).toMatchObject({ status: "applied" });
  expect(convStore.listInternalQueuedMessages().map(entry => entry.id)).toContain("wake-1");
  convStore.removeQueuedMessageById("wake-1");
  const asked = await ask(id, "from there");
  expect(TOLD(asked.at(-1)!.content)).toContain("from there");
  expect(persistence.load(id)!.messages.filter(isRealUserMessage)).toHaveLength(olderPrompt + 1);
}, 60_000);

test("a Claude session that is gone is replaced from the whole chat by the real provider code", async () => {
  const id = await longChat("gone");
  const bin = getClaudeBinary(), log = `${bin}.log`;
  expect(bin).toEndWith("/no-claude-code-in-tests");
  writeFileSync(bin, `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("2.1.295 (Claude Code)"); process.exit(0); }
appendFileSync(${JSON.stringify(log)}, "START " + (args.some(a => a.startsWith("--resume")) ? "resume" : "new") + "\\n");
if (args.some(a => a.startsWith("--resume"))) { console.error("No conversation found with session ID: 11111111-1111-4111-8111-111111111111"); process.exit(1); }
const session_id = crypto.randomUUID();
const out = m => process.stdout.write(JSON.stringify(m) + "\\n");
const say = m => out({ ...m, parent_tool_use_id: null, session_id, uuid: crypto.randomUUID() });
const usage = { input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 };
createInterface({ input: process.stdin }).on("line", line => {
  const m = JSON.parse(line);
  if (m.type === "control_request") out({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: { commands: [], output_style: "default", available_output_styles: [], models: [], account: {} } } });
  else if (m.type === "user") {
    appendFileSync(${JSON.stringify(log)}, "INPUT " + line + "\\n");
    say({ type: "system", subtype: "init", cwd: process.cwd(), tools: [], mcp_servers: [], model: "claude-opus-5-6", permissionMode: "bypassPermissions", slash_commands: [], apiKeySource: "none", claude_code_version: "2.1.295", output_style: "default" });
    say({ type: "assistant", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-6", content: [{ type: "text", text: "picked up" }], stop_reason: "end_turn", usage } });
    say({ type: "result", subtype: "success", is_error: false, duration_ms: 1, duration_api_ms: 1, num_turns: 1, result: "picked up", stop_reason: "end_turn", total_cost_usd: 0, usage, modelUsage: {}, permission_denials: [] });
  }
}).on("close", () => process.exit(0));
`);
  chmodSync(bin, 0o755);
  process.env.EXOCORTEX_CLAUDE_RELAY = "0";
  spies.push(spyOn(auth, "requireSubscriptionAuth").mockResolvedValue({} as never));
  await convStore.getAsync(id);
  expect(isRecentPart(convStore.getCached(id)!.messages)).toBe(true);
  const outcome = await send(id, "are you there", streamMessage);
  const lines = readFileSync(log, "utf8").split("\n");
  expect(outcome.error).toBeUndefined();
  expect(lines.filter(line => line.startsWith("START"))).toEqual(["START resume", "START new"]);
  const input = lines.find(line => line.startsWith("INPUT"))!;
  const at = (n: number) => input.search(new RegExp(`prompt ${n}\\b`));
  // Every prompt once and in order, the new one last.
  for (let n = 0; n < 320; n++) { expect(at(n)).toBeGreaterThan(n ? at(n - 1) : -1); expect(input.match(new RegExp(`prompt ${n}\\b`, "g"))).toHaveLength(1); }
  expect(input.match(/are you there/g)).toHaveLength(1);
  expect(input.indexOf("are you there")).toBeGreaterThan(at(319));
  await evict();
  expect(persistence.load(id)!.messages.at(-1)!.role).toBe("assistant");
}, 60_000);

/** A long chat, compacted by a turn that held its recent part only. */
async function compactedChat(label: string): Promise<string> {
  const id = await longChat(label);
  let requests = 0, recent = false;
  const { ok } = await send(id, "go on", () => {
    recent ||= isRecentPart(convStore.getCached(id)!.messages);
    if (++requests === 1) throw Object.assign(new Error("prompt is too long: context window exceeded"), { name: "ContextWindowProviderError" });
    return reply(id, requests === 2 ? "the summary" : "done");
  });
  expect({ ok, recent }).toEqual({ ok: true, recent: true });
  expect(convStore.getCached(id)!.activeContext).toBeDefined();
  await evict();
  return id;
}
const ask = async (id: string, text: string) => {
  let asked: ApiMessage[] = [];
  const outcome = await send(id, text, (_p: unknown, messages: ApiMessage[]) => { asked = [...messages]; return reply(id, `re ${text}`); });
  expect(outcome.error).toBeUndefined();
  return asked;
};
const TOLD = JSON.stringify;

for (const [what, change] of [
  ["its instructions are edited", async (id: string) => { await convStore.getFullAsync(id, "instructions edited"); convStore.setSystemInstructions(id, "be brief"); }],
  ["it is loaded whole", async (id: string) => { await convStore.getFullAsync(id, "test"); }],
  ["it is copied", async (id: string) => { const copy = (await convStore.clone(id))!; IDS.push(copy.id); return copy.id; }],
  ["more was said", async (id: string) => { await ask(id, "one"); await evict(); await ask(id, "two"); }],
] as Array<[string, (id: string) => Promise<string | void>]>) test(`a summary written by a turn with the recent part only still holds when ${what}`, async () => {
  const id = await compactedChat(`summary-${what.replaceAll(" ", "-")}`);
  const before = persistence.load(id)!;
  expect(before.activeContext).toBeDefined();
  const rows = before.messages.length;
  const now = await change(id) ?? id;
  await evict();
  const asked = await ask(now, "and then");
  expect(TOLD(asked)).toContain("the summary");
  expect(TOLD(asked)).not.toContain("answer 0.0");
  expect(TOLD(asked.at(-1))).toContain("and then");
  await convStore.allStored();
  expect(persistence.load(now)!.activeContext).toBeDefined();
  if (now === id) expect(persistence.load(id)!.messages.length).toBeGreaterThan(rows);
  // Back to the prompt just sent, and on from there.
  const users = persistence.load(now)!.messages.filter(isRealUserMessage);
  expect((await convStore.unwindTo(now, users.length - 1, undefined, users.at(-1)!.metadata!.startedAt!))!.status).toBe("applied");
  await evict();
  expect(TOLD(await ask(now, "instead"))).toContain("the summary");
}, 60_000);

test("the instructions of a copy of a compacted chat can be edited", async () => {
  const id = await compactedChat("copy-edited"), copy = (await convStore.clone(id))!.id;
  IDS.push(copy);
  await evict();
  const conv = (await convStore.getFullAsync(copy, "test"))!;
  // Otherwise setting them would ask for this load again, without end.
  expect(archiveWindow(conv.messages)?.sparse).toBeUndefined();
  convStore.setSystemInstructions(copy, "be brief");
  await evict();
  expect(persistence.load(copy)!.messages[0]).toMatchObject({ role: "system_instructions", content: "be brief" });
  expect(TOLD(await ask(copy, "and then"))).toContain("the summary");
  expect(convStore.getEffectiveSystemInstructions(copy)).toContain("be brief");
}, 60_000);

test("instructions wait when the full load is still a part, instead of asking for it without end", async () => {
  const id = await compactedChat("still-a-part"), real = loader.loadConversationOffThread;
  let loads = 0;
  spies.push(spyOn(loader, "loadConversationOffThread").mockImplementation((chat, _full, ...rest) => { loads++; return real(chat, false, ...rest); }));
  const before = await convStore.getAsync(id);
  convStore.setSystemInstructions(id, "be brief");
  // Wait for the attempted full load to replace the cached object. A loop
  // would start another load synchronously on seeing the sparse replacement.
  for (let i = 0; i < 1_000 && convStore.getCached(id) === before; i++) await Bun.sleep(5);
  const after = convStore.getCached(id);
  expect(after).not.toBe(before);
  expect(archiveWindow(after!.messages)?.sparse).toBeDefined();
  expect(loads).toBe(2);
  expect(convStore.getSystemInstructions(id)).toBe("be brief");
  for (const spy of spies.splice(0)) spy.mockRestore();
  expect(await convStore.applyPendingSystemInstructions(id)).toBe(true);
  expect(persistence.load(id)!.messages[0]).toMatchObject({ role: "system_instructions", content: "be brief" });
}, 60_000);

test("older messages that do not reach up to those in memory are refused", async () => {
  const id = await longChat("aside");
  const conv = (await convStore.getAsync(id))!;
  const older = await convStore.readOlderMessages(conv, "test");
  expect(() => buildConversationApiContext(conv, undefined, older)).not.toThrow();
  expect(() => buildConversationApiContext(conv, undefined, [])).toThrow();
  expect(() => buildConversationApiContext(conv, undefined, older.slice(0, -5))).toThrow();
}, 60_000);

test("a chat loaded whole for its turn has the effort its model takes", async () => {
  const id = await longChat("effort");
  const conv = (await convStore.getAsync(id))!;
  conv.effort = "none" as never;
  convStore.markDirty(id); convStore.flush(id);
  await evict();
  expect((await convStore.getAsync(id))!.effort).not.toBe("none");
  const whole = await convStore.getWholeAsync(convStore.getCached(id)!, "test");
  expect(whole.effort).not.toBe("none");
}, 60_000);
