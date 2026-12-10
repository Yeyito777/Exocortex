import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { exocortexConfigPath } from "@exocortex/shared/config";
import * as conversations from "./conversations";
import { SENT_MESSAGE_KIND, type StoredMessage } from "./messages";
import { orchestrateSendMessage, type OrchestrationCallbacks } from "./orchestrator";
import { resetOwnerPresenceForTest, setClientPresence, setPushRunnerForTest } from "./owner-chat";

const OWNER_RELAY = "[notification] Discord/paramount · DM\nYeyito [ch:1]\n\n→ Yeyito <@3> [owner]:\nare you there?\n[msg:5]\n\nAction: answer on Discord.";
const IDS: string[] = [];

function newConversation(label: string): string {
  const id = `owner-chat-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  IDS.push(id);
  conversations.create(id, "openai", "gpt-6-sol");
  return id;
}

afterEach(() => {
  resetOwnerPresenceForTest();
  setPushRunnerForTest(null);
  for (const id of IDS.splice(0)) conversations.remove(id);
});

function fakeServer(events: any[], viewing = false) {
  return {
    sendTo() {}, broadcast(event: any) { events.push(event); },
    sendToSubscribers(_id: string, event: any) { events.push(event); },
    sendToSubscribersExcept(_id: string, event: any) { events.push(event); },
    hasSubscribers() { return viewing; }, hasLegacyHistorySubscribers() { return false; },
    sendHistoryUpdatedToSubscribers() {},
  } as any;
}

const reply = (text: string) => ({
  text, thinking: "", stopReason: "stop" as const, blocks: [{ type: "text" as const, text }], toolCalls: [],
  inputTokens: 10, outputTokens: 2,
});
const toolRound = (id: string, name: string, input: Record<string, unknown>) => ({
  text: "", thinking: "", stopReason: "tool_use" as const, blocks: [],
  toolCalls: [{ id, name, input }], inputTokens: 10, outputTokens: 2,
});

/** A stream that plays `rounds` in order, one per provider call. */
function scripted(rounds: any[], seen: { tools?: string[][] } = {}): OrchestrationCallbacks {
  let call = 0;
  return {
    onHeaders() {}, onComplete() {},
    streamMessageFn: (async (_provider: unknown, _messages: unknown, _model: unknown, _callbacks: unknown, options: any) => {
      (seen.tools ??= []).push((options?.tools ?? []).map((tool: { name: string }) => tool.name));
      return rounds[Math.min(call++, rounds.length - 1)];
    }) as any,
  };
}

function lastAssistant(id: string): StoredMessage | undefined {
  return conversations.get(id)!.messages.findLast(message => message.role === "assistant");
}

async function turn(id: string, text: string, rounds: any[], options: { automation?: any; events?: any[]; viewing?: boolean; seen?: { tools?: string[][] } } = {}) {
  const outcome = await orchestrateSendMessage(
    fakeServer(options.events ?? [], options.viewing), null, undefined, id, text, Date.now(),
    scripted(rounds, options.seen), undefined, options.automation ? { automation: options.automation } : {},
  );
  expect(outcome.ok).toBe(true);
  return outcome;
}

test("the owner's turn is his reply; a wake's turn after it is quiet and leaves nothing unread", async () => {
  const id = newConversation("split");
  const events: any[] = [];
  await turn(id, "what's on today?", [reply("Calc quiz at 2pm.")], { events });
  expect(lastAssistant(id)?.metadata?.ownerReply).toBe(true);
  expect(events.find(event => event.type === "message_complete")?.ownerReply).toBe(true);
  expect(conversations.isUnread(id)).toBe(true);

  conversations.clearUnread(id);
  events.length = 0;
  await turn(id, "[chrono wake: mail sweep]", [reply("Archived 3 newsletters.")], { events, automation: { kind: "chrono_wake" } });
  expect(lastAssistant(id)?.metadata?.ownerReply).toBe(false);
  expect(events.find(event => event.type === "message_complete")?.ownerReply).toBe(false);
  expect(conversations.isUnread(id)).toBe(false);
});

test("his Discord message relayed by a notification is his: its turn is the reply", async () => {
  const id = newConversation("relay");
  await turn(id, OWNER_RELAY, [reply("Answered on Discord.")], { automation: { kind: "external_notification" } });
  expect(lastAssistant(id)?.metadata?.ownerReply).toBe(true);
  // Someone else's message through the same route is not.
  await turn(id, OWNER_RELAY.replace(" [owner]", ""), [reply("Not for me.")], { automation: { kind: "external_notification" } });
  expect(lastAssistant(id)?.metadata?.ownerReply).toBe(false);
});

test("a message an interrupted turn never answered is answered by the next turn that finishes", async () => {
  const id = newConversation("interrupted");
  const now = Date.now();
  conversations.appendMessages(id, [
    { role: "user", content: "do the thing", metadata: { startedAt: now - 5_000, endedAt: null, model: "gpt-6-sol", tokens: 0 } },
    // Interrupted work: stamped with a time, never with ownerReply.
    { role: "assistant", content: [{ type: "text", text: "starting" }], metadata: { startedAt: now - 4_000, endedAt: now - 3_000, model: "gpt-6-sol", tokens: 1 } },
    { role: "system", content: "✗ Daemon restarted", metadata: null },
  ]);
  await turn(id, "[daemon restarted]", [reply("Done: the thing.")], { automation: { kind: "daemon_restart" } });
  expect(lastAssistant(id)?.metadata?.ownerReply).toBe(true);
});

test("a turn that fails keeps its error with the turn's times, so the chat can show when it failed", async () => {
  const id = newConversation("failed");
  const events: any[] = [];
  const startedAt = Date.now();
  const outcome = await orchestrateSendMessage(
    fakeServer(events), null, undefined, id, "what's on today?", startedAt,
    { onHeaders() {}, onComplete() {}, streamMessageFn: (async () => { throw new Error("DeepSeek API error (500): Internal server error"); }) as any },
  );
  expect(outcome.ok).toBe(false);
  const error = conversations.get(id)!.messages.findLast(message => message.role === "system");
  expect(error?.content).toBe("✗ DeepSeek API error (500): Internal server error");
  expect(error?.metadata).toMatchObject({ startedAt, model: "gpt-6-sol" });
  expect(error!.metadata!.endedAt).toBeGreaterThanOrEqual(startedAt);
  expect(events.find(event => event.type === "system_message" && event.color === "error")?.metadata).toEqual(error!.metadata);
});

test("subagents keep their final response as the report: no stamp, no tool", async () => {
  const parent = newConversation("parent");
  const child = newConversation("child");
  conversations.setSubagentPolicy(child, { parentConversationId: parent, allowEdits: false, parentSystemInstructions: "" });
  const seen: { tools?: string[][] } = {};
  await turn(child, "task from parent", [reply("Report: done.")], { automation: { kind: "exo_send", sourceId: parent }, seen });
  expect(lastAssistant(child)?.metadata?.ownerReply).toBeUndefined();
  expect(seen.tools?.[0]).not.toContain("send_user_message");

  const top: { tools?: string[][] } = {};
  await turn(parent, "hello", [reply("hi")], { seen: top });
  expect(top.tools?.[0]).toContain("send_user_message");
});

test("a subagent that calls send_user_message anyway is refused", async () => {
  const parent = newConversation("parent-refuse");
  const child = newConversation("child-refuse");
  conversations.setSubagentPolicy(child, { parentConversationId: parent, allowEdits: false, parentSystemInstructions: "" });
  await turn(child, "task", [toolRound("m1", "send_user_message", { message: "hi owner" }), reply("done")], { automation: { kind: "exo_send", sourceId: parent } });
  const transcript = conversations.get(child)!.messages;
  expect(transcript.some(message => message.metadata?.kind === SENT_MESSAGE_KIND)).toBe(false);
  const result = transcript.flatMap(message => Array.isArray(message.content) ? message.content : [])
    .find(block => block.type === "tool_result" && block.tool_use_id === "m1") as { is_error?: boolean } | undefined;
  expect(result?.is_error).toBe(true);
});

test("send_user_message from a quiet turn: a sent entry, unread, a ping event, and the route in the receipt", async () => {
  const id = newConversation("send");
  const events: any[] = [];
  await turn(id, "[notification] Gmail · new mail", [
    toolRound("m1", "send_user_message", { message: "Prof. X moved the deadline to **Friday**." }),
    reply("Logged the deadline."),
  ], { events, automation: { kind: "external_notification" } });

  const transcript = conversations.get(id)!.messages;
  // Under the call that sent it, after its result.
  expect(transcript.map(m => m.role === "system" ? "sent" : typeof m.content === "string" ? m.role : `${m.role}:${m.content.map((b: any) => b.type).join(",")}`))
    .toEqual(["user", "assistant:tool_use", "user:tool_result", "sent", "assistant:text"]);
  const sent = transcript.find(message => message.metadata?.kind === SENT_MESSAGE_KIND);
  expect(sent?.role).toBe("system");
  expect(sent?.content).toBe("Prof. X moved the deadline to **Friday**.");
  expect(sent?.metadata?.sent?.route).toBe("chat");
  expect(lastAssistant(id)?.metadata?.ownerReply).toBe(false);
  expect(conversations.isUnread(id)).toBe(true);
  expect(events.some(event => event.type === "system_message" && event.metadata?.kind === SENT_MESSAGE_KIND)).toBe(true);
  expect(events.some(event => event.type === "conversation_updated" && event.ownerMessage === true)).toBe(true);
  const receipt = transcript.flatMap(message => Array.isArray(message.content) ? message.content : [])
    .find(block => block.type === "tool_result" && block.tool_use_id === "m1") as { content?: unknown; is_error?: boolean } | undefined;
  expect(receipt?.is_error ?? false).toBe(false);
  expect(String(receipt?.content)).toContain("no phone route");
});

test("present at a terminal: shown only; away with a push command: pushed to the phone", async () => {
  const id = newConversation("route");
  setClientPresence("tui-1", { focused: true, lastInputAt: Date.now() });
  await turn(id, "[chrono wake]", [toolRound("m1", "send_user_message", { message: "one" }), reply("ok")], { automation: { kind: "chrono_wake" } });
  expect(conversations.get(id)!.messages.findLast(message => message.metadata?.kind === SENT_MESSAGE_KIND)?.metadata?.sent?.route).toBe("terminal");

  resetOwnerPresenceForTest();
  const pushes: any[] = [];
  setPushRunnerForTest(async (_command, request) => { pushes.push(request); return { ok: true }; });
  mkdirSync(dirname(exocortexConfigPath()), { recursive: true });
  writeFileSync(exocortexConfigPath(), JSON.stringify({ ownerMessages: { push: { command: ["discord", "send", "123"] } } }));
  try {
    await turn(id, "[chrono wake]", [toolRound("m2", "send_user_message", { message: "two" }), reply("ok")], { automation: { kind: "chrono_wake" } });
  } finally {
    rmSync(exocortexConfigPath(), { force: true });
  }
  expect(pushes).toEqual([expect.objectContaining({ convId: id, message: "two", attachmentPaths: [] })]);
  expect(conversations.get(id)!.messages.findLast(message => message.metadata?.kind === SENT_MESSAGE_KIND)?.metadata?.sent?.route).toBe("phone");
});

test("away with a push that fails: kept in the chat and marked, so it doesn't read as a terminal send", async () => {
  const id = newConversation("pushfail");
  resetOwnerPresenceForTest();
  setPushRunnerForTest(async () => ({ ok: false, reason: "discord: 401 Unauthorized" }));
  mkdirSync(dirname(exocortexConfigPath()), { recursive: true });
  writeFileSync(exocortexConfigPath(), JSON.stringify({ ownerMessages: { push: { command: ["discord", "send", "123"] } } }));
  try {
    await turn(id, "[chrono wake]", [toolRound("m1", "send_user_message", { message: "three" }), reply("ok")], { automation: { kind: "chrono_wake" } });
  } finally {
    rmSync(exocortexConfigPath(), { force: true });
  }
  const sent = conversations.get(id)!.messages.findLast(message => message.metadata?.kind === SENT_MESSAGE_KIND)?.metadata?.sent;
  expect(sent).toEqual({ route: "chat", pushFailed: true });
});

test("summaries say which conversations show as a chat: top-level ones, while owner chat is on", () => {
  const parent = newConversation("summary-parent");
  const child = newConversation("summary-child");
  conversations.setSubagentPolicy(child, { parentConversationId: parent, allowEdits: false, parentSystemInstructions: "" });
  expect(conversations.getSummary(parent)?.ownerChat).toBe(true);
  expect(conversations.getSummary(child)?.ownerChat).toBeUndefined();
  const listed = new Map(conversations.listSummaries().map(summary => [summary.id, summary]));
  expect(listed.get(parent)?.ownerChat).toBe(true);
  expect(listed.get(child)?.ownerChat).toBeUndefined();

  mkdirSync(dirname(exocortexConfigPath()), { recursive: true });
  writeFileSync(exocortexConfigPath(), JSON.stringify({ ownerMessages: { enabled: false } }));
  try {
    expect(conversations.getSummary(parent)?.ownerChat).toBeUndefined();
    expect(conversations.listSummaries().find(summary => summary.id === parent)?.ownerChat).toBeUndefined();
  } finally {
    rmSync(exocortexConfigPath(), { force: true });
  }
});

/** Rounds that queue `entry` while the first one streams (a subagent's exo message landing mid-turn). */
function queueingDuring(id: string, rounds: any[], entry: { text: string; automation?: any }): OrchestrationCallbacks {
  let call = 0;
  return {
    onHeaders() {}, onComplete() {},
    streamMessageFn: (async () => {
      if (call === 0) conversations.pushQueuedMessage(id, entry.text, "next-turn", undefined, undefined, undefined, undefined, undefined, entry.automation);
      return rounds[Math.min(call++, rounds.length - 1)];
    }) as any,
  };
}

const userTexts = (id: string) => conversations.get(id)!.messages
  .filter(message => message.role === "user" && typeof message.content === "string")
  .map(message => message.content as string);

test("a subagent's message never joins his turn: his reply stays his, and it runs after as a quiet turn", async () => {
  // Conversation 1796815648194-29m4x4: his message, the answer, a write; TAPE's exo_send joined at that
  // tool boundary and the turn's end ("I decided both questions TAPE raised…") became his reply.
  const id = newConversation("no-hijack");
  const tape = { text: "[exo message from TAPE] two questions for you", automation: { kind: "exo_send", sourceId: "tape-conv" } };
  const answer = { ...toolRound("w1", "no_such_tool", {}), text: "Done. I've passed this on.", blocks: [{ type: "text" as const, text: "Done. I've passed this on." }] };
  const events: any[] = [];
  const outcome = await orchestrateSendMessage(fakeServer(events), null, undefined, id, "pass this to TAPE", Date.now(),
    queueingDuring(id, [answer, reply("Done. I've passed this on."), reply("I decided both questions TAPE raised.")], tape), undefined, {});
  expect(outcome.ok).toBe(true);
  const transcript = conversations.get(id)!.messages;
  const tapeAt = transcript.findIndex(message => message.role === "user" && message.content === tape.text);
  // His turn ended, stamped his reply, before TAPE's message came in.
  const before = transcript.slice(0, tapeAt);
  expect(before.findLast(message => message.role === "assistant")?.metadata?.ownerReply).toBe(true);
  expect(before.filter(message => message.role === "assistant").every(message => message.metadata?.startedAt === before[0]!.metadata?.startedAt)).toBe(true);
  // TAPE's message ran as its own turn (the queue delivers it once his ends): quiet.
  expect(transcript[tapeAt]!.metadata?.startedAt).toBeGreaterThanOrEqual(before[0]!.metadata!.startedAt);
  expect(transcript.slice(tapeAt).findLast(message => message.role === "assistant")?.metadata?.ownerReply).toBe(false);
  expect(conversations.getQueuedMessages(id)).toEqual([]);
  // One ping-worthy update: his reply. The chain still ends on the quiet turn.
  expect(events.filter(event => event.type === "conversation_updated" && event.ownerReply === true)).toHaveLength(1);
  const replyUpdate = events.findIndex(event => event.type === "conversation_updated" && event.ownerReply === true);
  const tapeEcho = events.findIndex(event => event.type === "user_message" && event.text === tape.text);
  if (tapeEcho >= 0) expect(replyUpdate).toBeLessThan(tapeEcho);
});

test("his own message still joins any turn, and automated input still joins a quiet one", async () => {
  const quiet = newConversation("joins-quiet");
  const second = { text: "[notification] Gmail · another", automation: { kind: "external_notification" } };
  await orchestrateSendMessage(fakeServer([]), null, undefined, quiet, "[chrono wake]", Date.now(),
    queueingDuring(quiet, [toolRound("q1", "no_such_tool", {}), reply("swept")], second), undefined, { automation: { kind: "chrono_wake" } });
  expect(userTexts(quiet)).toContain(second.text);
  expect(lastAssistant(quiet)?.metadata?.ownerReply).toBe(false);

  const owner = newConversation("joins-owner");
  await orchestrateSendMessage(fakeServer([]), null, undefined, owner, "[chrono wake]", Date.now(),
    queueingDuring(owner, [toolRound("o1", "no_such_tool", {}), reply("for you")], { text: "also check the mail" }), undefined, { automation: { kind: "chrono_wake" } });
  expect(userTexts(owner)).toContain("also check the mail");
  expect(lastAssistant(owner)?.metadata?.ownerReply).toBe(true);
});

test("Ctrl+Q with his messages waiting: the turn stops, and one next turn answers them together, in order", async () => {
  const id = newConversation("abort-waiting");
  const requests: string[][] = [];
  let call = 0;
  const callbacks: OrchestrationCallbacks = {
    onHeaders() {}, onComplete() {},
    streamMessageFn: (async (_provider: unknown, messages: any[]) => {
      requests.push(messages.filter(message => message.role === "user").map(message => typeof message.content === "string" ? message.content : JSON.stringify(message.content)));
      if (call++ === 0) {
        // Sent while the first turn works; then he presses Ctrl+Q.
        conversations.pushQueuedMessage(id, "first follow-up", "next-turn");
        conversations.pushQueuedMessage(id, "second follow-up", "next-turn");
        conversations.getActiveJob(id)!.abort();
        throw new Error("aborted");
      }
      return reply("Both answered.");
    }) as any,
  };
  const events: any[] = [];
  await orchestrateSendMessage(fakeServer(events), null, undefined, id, "check my mac", Date.now(), callbacks, undefined, {});
  // Two requests: the stopped one, and one for both waiting messages.
  expect(requests).toHaveLength(2);
  expect(requests[1]!.slice(-2)).toEqual([expect.stringContaining("first follow-up"), expect.stringContaining("second follow-up")]);
  const transcript = conversations.get(id)!.messages;
  const texts = transcript.map(message => message.role === "assistant" ? "assistant" : typeof message.content === "string" ? message.content : "");
  const interrupted = texts.indexOf("✗ Interrupted");
  expect(interrupted).toBeGreaterThan(texts.indexOf("check my mac"));
  expect(texts.slice(interrupted + 1)).toEqual(["first follow-up", "second follow-up", "assistant"]);
  expect(lastAssistant(id)?.metadata?.ownerReply).toBe(true);
  expect(conversations.getQueuedMessages(id)).toEqual([]);
});
