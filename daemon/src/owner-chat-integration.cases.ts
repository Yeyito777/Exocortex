import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { exocortexConfigPath } from "@exocortex/shared/config";
import * as conversations from "./conversations";
import { REACTION_KIND, SENT_MESSAGE_KIND, type StoredMessage } from "./messages";
import { voiceTranscript } from "./voice-transcription";
import { saveVoiceClips } from "./voice-clips";
import { splitCodexPending } from "./providers/openai/codex/prompt";
import { chatMessageId, splitOwnerMessageId, voiceMarker } from "@exocortex/shared/messages";
import { buildDisplayData } from "./display";
import { orchestrateSendMessage, type OrchestrationCallbacks } from "./orchestrator";
import { setIsolatedRoute } from "./provider-proxy/route";
import { resetOwnerPresenceForTest, setClientPresence, setPushRunnerForTest } from "./owner-chat";

const OWNER_RELAY = "[notification] Discord/paramount · DM\nYeyito [ch:1]\n\n→ Yeyito <@3> [owner]:\nare you there?\n[msg:5]\n\nAction: answer on Discord.";
const IDS: string[] = [];

function newConversation(label: string, provider: "openai" | "gemini" = "openai"): string {
  const id = `owner-chat-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  IDS.push(id);
  conversations.create(id, provider, provider === "gemini" ? "gemini-4-neon" : "gpt-6-sol");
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
function scripted(rounds: any[], seen: { tools?: string[][]; messages?: any[][]; executors?: boolean[] } = {}): OrchestrationCallbacks {
  let call = 0;
  return {
    onHeaders() {}, onComplete() {},
    streamMessageFn: (async (_provider: unknown, messages: any[], _model: unknown, _callbacks: unknown, options: any) => {
      (seen.messages ??= []).push(structuredClone(messages));
      (seen.executors ??= []).push(!!options?.toolExecutor);
      (seen.tools ??= []).push((options?.tools ?? []).map((tool: { name: string }) => tool.name));
      const round = rounds[Math.min(call++, rounds.length - 1)];
      return typeof round === "function" ? round() : round;
    }) as any,
  };
}

function lastAssistant(id: string): StoredMessage | undefined {
  return conversations.get(id)!.messages.findLast(message => message.role === "assistant");
}

async function turn(id: string, text: string, rounds: any[], options: { automation?: any; events?: any[]; viewing?: boolean; seen?: { tools?: string[][]; messages?: any[][] }; replyTo?: string } = {}) {
  const outcome = await orchestrateSendMessage(
    fakeServer(options.events ?? [], options.viewing), null, undefined, id, text, Date.now(),
    scripted(rounds, options.seen), undefined, {
      ...(options.automation ? { automation: options.automation } : {}),
      ...(options.replyTo !== undefined ? { replyTo: options.replyTo } : {}),
    },
  );
  expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
  return outcome;
}

test("every turn's final response is its work log, his turns too: stamped false, nothing unread, no reply ping", async () => {
  const id = newConversation("split");
  const events: any[] = [];
  // A model that forgets the tools: its answer stays in the work log (only logged as unanswered).
  await turn(id, "what's on today?", [reply("Calc quiz at 2pm.")], { events });
  expect(lastAssistant(id)?.metadata?.ownerReply).toBe(false);
  expect(events.find(event => event.type === "message_complete")?.ownerReply).toBe(false);
  expect(events.some(event => event.type === "conversation_updated" && event.ownerReply === true)).toBe(false);
  expect(conversations.isUnread(id)).toBe(false);

  events.length = 0;
  await turn(id, "[chrono wake: mail sweep]", [reply("Archived 3 newsletters.")], { events, automation: { kind: "chrono_wake" } });
  expect(lastAssistant(id)?.metadata?.ownerReply).toBe(false);
  expect(events.find(event => event.type === "message_complete")?.ownerReply).toBe(false);
  expect(conversations.isUnread(id)).toBe(false);
});

test("untrusted Gemini delivers its final text on an owner turn while trusted Gemini uses local tools", async () => {
  const id = newConversation("gemini", "gemini");
  const gemini = { sessionId: "s", mark: "m", cwd: "/remote", ssh: "box" };
  const remote = {
    ...reply("summary"),
    transcriptMessages: [
      { role: "assistant", content: [{ type: "thinking", thinking: "private", signature: "" }, { type: "text", text: "Answer" }], providerData: { gemini } },
    ],
  };
  const events: any[] = [];
  await turn(id, "question", [remote], { events });
  expect(events.filter(event => event.ownerMessage)).toHaveLength(1);
  expect(conversations.isUnread(id)).toBe(true);
  expect(lastAssistant(id)?.metadata?.ownerReply).toBe(false);
  await turn(id, "wakeup", [remote], { automation: { kind: "chrono_wake" } });
  await turn(id, "trusted", [{ ...reply("work log"), assistantProviderData: { gemini: { ...gemini, trusted: true } } }]);
  await turn(id, "local", [{ ...reply("log"), assistantProviderData: { gemini: { ...gemini, ssh: undefined } } }]);
  const sent = conversations.get(id)!.messages.filter(message => message.metadata?.kind === SENT_MESSAGE_KIND);
  expect(sent.map(message => message.content)).toEqual(["Answer"]);
  expect(sent[0]?.metadata?.sent?.images).toBeUndefined();
});

test("isolated OpenAI delivers the remote text once without local tools", async () => {
  const id = newConversation("isolated");
  setIsolatedRoute("openai", { alias: "remote", controller: new AbortController(), report() {} });
  try {
    const seen: { tools?: string[][]; executors?: boolean[] } = {};
    await turn(id, "question", [reply("Remote answer")], { seen });
    expect(seen.executors).toEqual([false]);
    expect(seen.tools).toEqual([[]]);
    const sent = conversations.get(id)!.messages.filter(message => message.metadata?.kind === SENT_MESSAGE_KIND);
    expect(sent.map(m => m.content)).toEqual(["Remote answer"]);
  } finally {
    setIsolatedRoute("openai", null);
  }
});

test("a provider transcript with no assistant entry leaves no completion badge", async () => {
  const id = newConversation("no-assistant");
  await turn(id, "check", [{ ...reply(""), transcriptMessages: [{ role: "user", content: "follow-up" }] }]);
  expect(lastAssistant(id)).toBeUndefined();
  expect(conversations.isUnread(id)).toBe(false);
});

test("his Discord message relayed by a notification is not a chat message: no chat id, no reply target, answered on Discord", async () => {
  const id = newConversation("relay");
  await turn(id, OWNER_RELAY, [toolRound("x1", "react_to_message", { message_id: "5", emoji: "👍" }), reply("Answered on Discord.")], { automation: { kind: "external_notification" } });
  expect(lastAssistant(id)?.metadata?.ownerReply).toBe(false);
  const relay = conversations.get(id)!.messages.find(message => message.role === "user")!;
  expect(relay.content).toBe(OWNER_RELAY);
  expect(relay.metadata?.messageId).toBeUndefined();
  expect(toolResult(id, "x1")?.is_error).toBe(true);
});

test("a turn after an interrupted one is a work log too", async () => {
  const id = newConversation("interrupted");
  const now = Date.now();
  conversations.appendMessages(id, [
    { role: "user", content: "do the thing", metadata: { startedAt: now - 5_000, endedAt: null, model: "gpt-6-sol", tokens: 0 } },
    // Interrupted work: stamped with a time, never with ownerReply.
    { role: "assistant", content: [{ type: "text", text: "starting" }], metadata: { startedAt: now - 4_000, endedAt: now - 3_000, model: "gpt-6-sol", tokens: 1 } },
    { role: "system", content: "✗ Daemon restarted", metadata: null },
  ]);
  await turn(id, "[daemon restarted]", [reply("Done: the thing.")], { automation: { kind: "daemon_restart" } });
  expect(lastAssistant(id)?.metadata?.ownerReply).toBe(false);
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
  // A failure remains visible in history and on the wire without announcing a send.
  expect(events.filter(event => event.type === "conversation_updated" && event.ownerTurnFinished)).toEqual([expect.objectContaining({ ownerTurnFailed: true })]);
  expect(events.some(event => event.ownerMessage)).toBe(false);
  expect(conversations.isUnread(id)).toBe(false);
  const clean: any[] = [];
  await turn(id, "and tomorrow?", [reply("Nothing.")], { events: clean });
  const finished = clean.filter(event => event.type === "conversation_updated" && event.ownerTurnFinished);
  expect(finished).toHaveLength(1);
  expect(finished[0].ownerTurnFailed).toBeUndefined();
});

test("a subagent's final text is a work log too, and it is offered the tools (for his turns)", async () => {
  const parent = newConversation("parent");
  const child = newConversation("child");
  conversations.setSubagentPolicy(child, { parentConversationId: parent, allowEdits: false, parentSystemInstructions: "" });
  const seen: { tools?: string[][] } = {};
  await turn(child, "task from parent", [reply("Did the work.")], { automation: { kind: "exo_send", sourceId: parent }, seen });
  expect(lastAssistant(child)?.metadata?.ownerReply).toBe(false);
  expect(seen.tools?.[0]).toEqual(expect.arrayContaining(["send_user_message", "react_to_message"]));
});

test("subagent can follow up on an earlier owner chat when the parent wakes it, including phone push", async () => {
  const parent = newConversation("parent-owner");
  const child = newConversation("child-owner");
  conversations.setSubagentPolicy(child, { parentConversationId: parent, allowEdits: false, parentSystemInstructions: "" });
  const pushed: string[] = [];
  setPushRunnerForTest(async (_command, request) => { pushed.push(request.message); return { ok: true }; });
  const seen: { messages?: any[][] } = {};
  await turn(child, "how far along are you?", [reply("ok")], { seen });
  const his = conversations.get(child)!.messages.findLast(message => message.role === "user")!;
  const id = his.metadata?.messageId;
  expect(id).toBeString();
  mkdirSync(dirname(exocortexConfigPath()), { recursive: true });
  writeFileSync(exocortexConfigPath(), JSON.stringify({ ownerMessages: { push: { command: ["discord", "send", "123"] } } }));
  try {
    await turn(child, "and the tests?", [
      toolRound("r1", "react_to_message", { message_id: id, emoji: "👍" }),
      toolRound("m1", "send_user_message", { message: "Two lanes left; tests pass." }),
      reply("Answered him."),
    ]);
    // The owner is absent from this turn. The parent reports the promised result.
    await turn(child, "task from parent", [toolRound("m2", "send_user_message", { message: "All done.", reply_to: id }), reply("done")],
      { automation: { kind: "exo_send", sourceId: parent } });
  } finally {
    rmSync(exocortexConfigPath(), { force: true });
  }
  const transcript = conversations.get(child)!.messages;
  expect(transcript.filter(message => message.metadata?.kind === SENT_MESSAGE_KIND).map(message => message.content)).toEqual(["Two lanes left; tests pass.", "All done."]);
  expect(transcript.some(message => message.metadata?.kind === REACTION_KIND)).toBe(true);
  expect(lastAssistant(child)?.metadata?.ownerReply).toBe(false);
  expect(transcript.findLast(m => m.metadata?.sent)?.metadata?.sent?.replyTo?.id).toBe(id);
  expect(pushed).toEqual(["Two lanes left; tests pass.", "All done."]);
});

test("a parent brief without direct owner contact cannot authorize a subagent to send", async () => {
  const parent = newConversation("parent-refuse");
  const child = newConversation("child-refuse");
  conversations.setSubagentPolicy(child, { parentConversationId: parent, allowEdits: false, parentSystemInstructions: "" });
  await turn(child, "task", [toolRound("m1", "send_user_message", { message: "hi owner" }), reply("done")], { automation: { kind: "exo_send", sourceId: parent } });
  const transcript = conversations.get(child)!.messages;
  expect(transcript.some(message => message.metadata?.kind === SENT_MESSAGE_KIND)).toBe(false);
  const result = transcript.flatMap(message => Array.isArray(message.content) ? message.content : [])
    .find(block => block.type === "tool_result" && block.tool_use_id === "m1") as { is_error?: boolean } | undefined;
  expect(result?.is_error).toBe(true);
  const output = transcript.flatMap(message => Array.isArray(message.content) ? message.content : [])
    .find(block => block.type === "tool_result" && block.tool_use_id === "m1") as { content?: unknown } | undefined;
  expect(JSON.stringify(output?.content)).toContain("the user hasn't messaged you in this chat");
  expect(JSON.stringify(output?.content)).toContain('exo message {conversation: \\"parent\\"');
});

test("send_user_message from a quiet turn: a sent entry, unread, a ping event, and the route in the receipt", async () => {
  const id = newConversation("send");
  const events: any[] = [];
  await turn(id, "[notification] Gmail · new mail", [
    toolRound("m1", "send_user_message", { message: "Prof. X moved the deadline to **Friday**." }),
    reply("Logged the deadline."),
  ], { events, automation: { kind: "external_notification" } });

  const transcript = conversations.get(id)!.messages;
  // Already readable when the provider commits the call and its result.
  expect(transcript.map(m => m.role === "system" ? "sent" : typeof m.content === "string" ? m.role : `${m.role}:${m.content.map((b: any) => b.type).join(",")}`))
    .toEqual(["user", "sent", "assistant:tool_use", "user:tool_result", "assistant:text"]);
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

test("opening an unread chat before the sending tool returns shows the message exactly once", async () => {
  const id = newConversation("open-on-badge");
  const server = fakeServer([]);
  const opens: string[][] = [];
  const readPage = () => {
    const page = conversations.getStoredDisplayPage(id, 20) ?? conversations.getRenderSnapshot(id, false);
    return page?.entries.flatMap(entry =>
      entry.type === "system" && entry.metadata?.kind === SENT_MESSAGE_KIND ? [entry.text] : []) ?? [];
  };
  server.broadcast = (event: any) => {
    if (event.ownerMessage && event.summary.unread) {
      // Open, clear the badge and reopen, all before the provider commits its round.
      opens.push(readPage());
      conversations.clearUnread(id);
      opens.push(readPage());
    }
  };
  const outcome = await orchestrateSendMessage(server, null, undefined, id, "updates?", Date.now(), scripted([
    toolRound("first", "send_user_message", { message: "One" }),
    toolRound("second", "send_user_message", { message: "Two" }),
    reply("Done."),
  ]));
  expect(outcome.ok).toBe(true);
  expect(opens).toEqual([["One"], ["One"], ["One", "Two"], ["One", "Two"]]);
  expect(readPage()).toEqual(["One", "Two"]);
  expect(conversations.isUnread(id)).toBe(false);
});

test("his unread badge counts each message the agent sent him, not the turn's end or a reaction", async () => {
  const id = newConversation("badge");
  await turn(id, "[notification] Gmail · new mail", [
    toolRound("m1", "send_user_message", { message: "The deadline moved to Friday." }),
    toolRound("m2", "send_user_message", { message: "And the quiz is open." }),
    reply("Told him both."),
  ], { automation: { kind: "external_notification" } });
  expect(conversations.unreadCount(id)).toBe(2);
  expect(conversations.getSummary(id)).toMatchObject({ unread: true, unreadCount: 2 });
  await turn(id, "[notification] Gmail · another", [reply("Nothing for him.")], { automation: { kind: "external_notification" } });
  expect(conversations.unreadCount(id)).toBe(2);
  conversations.clearUnread(id);
  expect(conversations.getSummary(id)!.unreadCount).toBeUndefined();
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
  expect(sent).toEqual({ route: "chat", id: expect.any(String), pushFailed: true });
});

test("summaries say which conversations show as a chat: every non-app one, while owner chat is on", () => {
  const parent = newConversation("summary-parent");
  const child = newConversation("summary-child");
  conversations.setSubagentPolicy(child, { parentConversationId: parent, allowEdits: false, parentSystemInstructions: "" });
  expect(conversations.getSummary(parent)?.ownerChat).toBe(true);
  expect(conversations.getSummary(child)?.ownerChat).toBe(true);
  const listed = new Map(conversations.listSummaries().map(summary => [summary.id, summary]));
  expect(listed.get(parent)?.ownerChat).toBe(true);
  expect(listed.get(child)?.ownerChat).toBe(true);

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
function queueingDuring(id: string, rounds: any[], entry: { text: string; automation?: any; replyTo?: string }): OrchestrationCallbacks {
  let call = 0;
  return {
    onHeaders() {}, onComplete() {},
    streamMessageFn: (async () => {
      if (call === 0) conversations.pushQueuedMessage(id, entry.text, "next-turn", undefined, undefined, undefined, undefined, undefined, entry.automation, entry.replyTo);
      return rounds[Math.min(call++, rounds.length - 1)];
    }) as any,
  };
}

const userTexts = (id: string) => conversations.get(id)!.messages
  .filter(message => message.role === "user" && typeof message.content === "string")
  .map(message => splitOwnerMessageId(message.content as string).text);

for (const kind of ["exo_send", "subagent_completion"] as const) {
  test(`${kind} reaches the very next request in a turn answering the owner, exactly once`, async () => {
    const id = newConversation(`joined-${kind}`);
    const report = "I checked the build.";
    const events: any[] = [];
    const requests: any[][] = [];
    const outcome = await orchestrateSendMessage(fakeServer(events), null, undefined, id, "check the build", Date.now(), {
      onHeaders() {}, onComplete() {},
      streamMessageFn: (async (_provider: unknown, messages: any[], _model: unknown, _callbacks: unknown, options: any) => {
        requests.push([...messages]);
        if (requests.length === 1) {
          conversations.pushQueuedMessage(id, report, "next-turn", undefined, undefined, undefined, "report-" + kind,
            undefined, { kind, sourceId: "child" });
          expect(options.signal.aborted).toBe(false);
          return toolRound("w1", "no_such_tool", {});
        }
        return reply("done");
      }) as any,
    });
    expect(outcome.ok).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.at(-1)).toMatchObject({ role: "user", content: report });
    expect(requests[1]!.at(-2).content[0]).toMatchObject({ type: "tool_result", tool_use_id: "w1" });
    const reports = conversations.get(id)!.messages.filter(message => message.content === report);
    expect(reports).toHaveLength(1);
    expect(reports[0]?.metadata?.automation).toEqual({ kind, sourceId: "child" });
    expect(reports[0]?.metadata?.messageId).toBeUndefined();
    expect(events.filter(event => event.type === "streaming_started")).toHaveLength(1);
    expect(conversations.getQueuedMessages(id)).toEqual([]);
  });
}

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
  expect(lastAssistant(owner)?.metadata?.ownerReply).toBe(false);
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
  const texts = transcript.map(message => message.role === "assistant" ? "assistant" : typeof message.content === "string" ? splitOwnerMessageId(message.content).text : "");
  const interrupted = texts.indexOf("✗ Interrupted");
  expect(interrupted).toBeGreaterThan(texts.indexOf("check my mac"));
  expect(texts.slice(interrupted + 1)).toEqual(["first follow-up", "second follow-up", "assistant"]);
  expect(lastAssistant(id)?.metadata?.ownerReply).toBe(false);
  expect(conversations.getQueuedMessages(id)).toEqual([]);
});

for (const [provider, model] of [["deepseek", "deepseek-v4-pro"], ["openai", "gpt-6.2-astra"]] as const) {
  test(`two recordings queued before a switch to ${model} arrive as words once, even with delayed ASR`, async () => {
    const id = newConversation("queued-audio");
    conversations.setModel(id, "openai", "gpt-6.3-astra", "high", false);
    const clips = [crypto.randomUUID(), crypto.randomUUID()];
    const markers = clips.map(voiceMarker);
    const base64 = Buffer.from("RIFF0000WAVEtest").toString("base64");
    const speech = Promise.withResolvers<string>();
    saveVoiceClips(markers.join(" "), [{ id: clips[0], base64 }, { id: clips[1], base64, transcript: "second" }]);
    const asr = voiceTranscript(clips[0], () => speech.promise);
    const events: any[] = [];
    const server = fakeServer(events);
    const received: string[][] = [];
    server.sendToSubscribers = (_id: string, event: any) => {
      events.push(event);
      if (event.type === "streaming_started" && event.model === model) {
        setImmediate(() => speech.resolve("first"));
      }
    };
    const callbacks: OrchestrationCallbacks = {
      onHeaders() {}, onComplete() {},
      streamMessageFn: async (destination, messages, selected) => {
        if (selected === "gpt-6.3-astra") {
          for (const marker of markers) await conversations.pushQueuedMessage(id, marker, "next-turn");
          conversations.setPendingModel(id, { provider, model, effort: "high" });
          return reply("original turn done");
        }
        const queued = messages.filter(m => m.metadata?.queueEntryId);
        received.push(destination === "openai"
          ? splitCodexPending(queued).input.map(part => part.type === "text" ? part.text : part.type)
          : queued.map(m => String(m.content)));
        return reply("received");
      },
    };
    try {
      await orchestrateSendMessage(server, null, undefined, id, "start", Date.now(), callbacks);
    } finally {
      speech.resolve("first");
      await asr;
    }
    const stored = conversations.get(id)!.messages.filter(m => m.metadata?.queueEntryId);
    expect(stored.map(m => splitOwnerMessageId(String(m.content)).text)).toEqual(markers);
    expect(conversations.getQueuedMessages(id)).toEqual([]);
    const spoken = provider === "openai" ? "" : "[Voice message] ";
    expect(received.map(turn => turn.join(""))).toEqual([
      spoken + "first\n\n[msg:" + stored[0].metadata!.messageId + "]" + spoken + "second\n\n[msg:" + stored[1].metadata!.messageId + "]",
    ]);
  });
}

test("native Astra takes an owner recording before ASR finishes and a late transcript starts no turn", async () => {
  const id = newConversation("native-audio");
  conversations.setModel(id, "openai", "gpt-6.3-astra", "high", false);
  const clip = crypto.randomUUID();
  const text = voiceMarker(clip);
  const base64 = Buffer.from("RIFF0000WAVEtest").toString("base64");
  saveVoiceClips(text, [{ id: clip, base64 }]);
  const speech = Promise.withResolvers<string>();
  const asr = voiceTranscript(clip, () => speech.promise);
  const seen: { messages?: any[][] } = {};
  try {
    await turn(id, text, [reply("heard")], { seen });
    expect(splitCodexPending(seen.messages![0], true).input.filter(part => part.type === "audio"))
      .toEqual([{ type: "audio", url: "data:audio/wav;base64," + base64 }]);
  } finally {
    speech.resolve("spoken");
    await asr;
  }
  expect(seen.messages).toHaveLength(1);
  expect(userTexts(id)).toEqual([text]);
});

test("a text follow-up on another provider sees the preceding recording still being transcribed", async () => {
  const id = newConversation("voice-switch");
  conversations.setModel(id, "openai", "gpt-6.3-astra", "high", false);
  const clip = crypto.randomUUID();
  const text = voiceMarker(clip);
  const base64 = Buffer.from("RIFF0000WAVEtest").toString("base64");
  saveVoiceClips(text, [{ id: clip, base64 }]);
  const speech = Promise.withResolvers<string>();
  const asr = voiceTranscript(clip, () => speech.promise);
  const seen: { messages?: any[][] } = {};
  try {
    await turn(id, text, [reply("heard")]);
    conversations.setModel(id, "deepseek", "deepseek-v4-pro", "high", false);
    const server = fakeServer([]);
    server.sendToSubscribers = (_id: string, event: any) => {
      if (event.type === "streaming_started") setImmediate(() => speech.resolve("bring the blue one"));
    };
    await orchestrateSendMessage(server, null, undefined, id, "what did I ask?", Date.now(), scripted([reply("done")], seen));
  } finally {
    speech.resolve("");
    await asr;
  }
  expect(seen.messages![0].find(message => message.metadata?.audio)?.content).toContain("bring the blue one");
  expect(userTexts(id)).toEqual([text, "what did I ask?"]);
});

test("a Claude queue receipt keeps the recording even if ASR fails and later text catches up", async () => {
  const id = newConversation("live-audio");
  conversations.setModel(id, "anthropic", "claude-opus-5-5", "high", false);
  const clip = crypto.randomUUID();
  const text = voiceMarker(clip);
  const base64 = Buffer.from("RIFF0000WAVEtest").toString("base64");
  saveVoiceClips(text, [{ id: clip, base64 }]);
  const speech = Promise.withResolvers<string>();
  const asr = voiceTranscript(clip, () => speech.promise);
  await conversations.pushQueuedMessage(id, text, "next-turn");
  await conversations.pushQueuedMessage(id, "also this", "next-turn");
  const offers: string[][] = [];
  const callbacks: OrchestrationCallbacks = {
    onHeaders() {}, onComplete() {},
    streamMessageFn: async (_, _messages, _model, stream, options) => {
      const source = options!.queuedInput!;
      const ready = Promise.withResolvers<void>();
      const unsubscribe = source.subscribe(ready.resolve);
      try {
        offers.push(source.pending().map(input => input.text));
        speech.reject(new Error("offline"));
        await ready.promise;
        const inputs = source.pending();
        offers.push(inputs.map(input => splitOwnerMessageId(input.text).text));
        await stream.onQueuedInput!(inputs);
        await stream.onQueuedInput!(inputs);
      } finally { unsubscribe(); }
      return reply("done");
    },
  };
  try {
    await orchestrateSendMessage(fakeServer([]), null, undefined, id, "continue", Date.now(), callbacks);
  } finally {
    speech.resolve("");
    await asr;
  }
  expect(offers).toEqual([[], [expect.stringMatching(/^\[Voice message, saved at .+\. It could not be transcribed\]$/), "also this"]]);
  expect(userTexts(id)).toEqual(["continue", text, "also this"]);
  expect(conversations.getQueuedMessages(id)).toEqual([]);
});

// ── Chat through tools: ids, replies, reactions ──────

const toolResult = (id: string, callId: string) => conversations.get(id)!.messages
  .flatMap(message => Array.isArray(message.content) ? message.content : [])
  .find(block => block.type === "tool_result" && block.tool_use_id === callId) as { content?: unknown; is_error?: boolean } | undefined;
const entries = (id: string, kind: string) => conversations.get(id)!.messages.filter(message => message.role === "system" && message.metadata?.kind === kind);
const typedId = (id: string, text: string) => conversations.get(id)!.messages
  .find(message => message.role === "user" && typeof message.content === "string" && message.content.startsWith(text))?.metadata?.messageId;

function withPushConfig<T>(run: () => Promise<T>): Promise<T> {
  mkdirSync(dirname(exocortexConfigPath()), { recursive: true });
  writeFileSync(exocortexConfigPath(), JSON.stringify({ ownerMessages: { push: { command: ["owner-push"] } } }));
  return run().finally(() => rmSync(exocortexConfigPath(), { force: true }));
}

test("his typed message carries a chat id the model reads; views and the echo never show it", async () => {
  const id = newConversation("ids");
  const events: any[] = [];
  await turn(id, "what's on today?", [reply("Calc quiz at 2pm.")], { events });
  const stored = conversations.get(id)!.messages.find(message => message.role === "user")!;
  const messageId = stored.metadata?.messageId;
  expect(messageId).toMatch(/^[a-z0-9]{5}$/);
  expect(stored.content).toBe(`what's on today?\n\n[msg:${messageId}]`);
  expect(events.find(event => event.type === "user_message")?.text).toBe("what's on today?");
  const display = buildDisplayData(id, "openai", "gpt-6-sol" as any, "high" as any, "off" as any, conversations.get(id)!.messages, null, (() => ({ label: "", detail: "" })) as any);
  expect(display.entries.find(entry => entry.type === "user")?.text).toBe("what's on today?");
  // Automated input is as sent.
  await turn(id, "[chrono wake]", [reply("ok")], { automation: { kind: "chrono_wake" } });
  expect(userTexts(id)).toContain("[chrono wake]");
  expect(conversations.get(id)!.messages.findLast(message => message.role === "user")?.content).toBe("[chrono wake]");
});

test("a send is what he reads; the final text is a work log either way", async () => {
  const id = newConversation("brief");
  await turn(id, "what's on today?", [toolRound("s1", "send_user_message", { message: "Calc quiz at 2pm." }), reply("Told him about the quiz.")]);
  expect(lastAssistant(id)?.metadata?.ownerReply).toBe(false);
  expect(String(toolResult(id, "s1")?.content)).toMatch(/^Sent \(id [a-z0-9]{5}\)/);
  await turn(id, "and tomorrow?", [reply("Nothing tomorrow.")]);
  expect(lastAssistant(id)?.metadata?.ownerReply).toBe(false);
});

/** His newest typed message's chat id, read when the round runs (the turn's own prompt). */
function latestTypedId(id: string): string {
  return conversations.get(id)!.messages.findLast(message => message.metadata?.messageId)!.metadata!.messageId!;
}

test("a reaction shows on his message; a bad id or a word for an emoji records nothing", async () => {
  const id = newConversation("react");
  const events: any[] = [];
  await turn(id, "great, thanks", [() => toolRound("r1", "react_to_message", { message_id: `[msg:${latestTypedId(id)}]`, emoji: "👍" }), reply("Reacted.")], { events });
  // A reaction is no new message: it marks nothing unread and doesn't ping as one.
  expect(events.some(event => event.type === "system_message" && event.metadata?.kind === REACTION_KIND)).toBe(true);
  expect(events.some(event => event.type === "conversation_updated" && event.ownerMessage === true)).toBe(false);
  expect(conversations.isUnread(id)).toBe(false);
  const great = latestTypedId(id);
  // The live echo names it, so clients can put a reaction on it before history reloads.
  expect(events.find(event => event.type === "user_message")).toMatchObject({ text: "great, thanks", messageId: great });
  const reaction = entries(id, REACTION_KIND).at(-1)!;
  expect(reaction.metadata?.reaction).toEqual({ emoji: "👍", target: expect.objectContaining({ id: great, author: "owner", excerpt: "great, thanks" }) });
  expect(reaction.content).toBe('reacted 👍 to "great, thanks"');
  expect(String(toolResult(id, "r1")?.content)).toBe("Reacted 👍 to their message.");
  expect(lastAssistant(id)?.metadata?.ownerReply).toBe(false);

  // 👀 first, then work: the turn is still a work log; only a message would tell him the result.
  await turn(id, "fix the build", [
    () => toolRound("r2", "react_to_message", { message_id: latestTypedId(id), emoji: "👀" }),
    toolRound("r3", "no_such_tool", {}),
    reply("Fixed: the import was wrong."),
  ]);
  expect(lastAssistant(id)?.metadata?.ownerReply).toBe(false);

  // An unknown id or a word for an emoji: an error, nothing recorded.
  await turn(id, "ok", [toolRound("r4", "react_to_message", { message_id: "zzzzz", emoji: "👍" }), toolRound("r5", "react_to_message", { message_id: "zzzzz", emoji: "yes" }), reply("hm")]);
  expect(String(toolResult(id, "r4")?.content)).toBe("Nothing was sent: no message with id zzzzz here. Ids are the [msg:ID] after their messages and the ids your sends returned.");
  expect(String(toolResult(id, "r5")?.content)).toBe("Nothing was sent: emoji must be one emoji.");
  expect(entries(id, REACTION_KIND)).toHaveLength(2);
  expect(lastAssistant(id)?.metadata?.ownerReply).toBe(false);
});

test("reply_to quotes the message it answers: his, or one sent before; an unknown id sends nothing", async () => {
  const id = newConversation("reply");
  await turn(id, "what's the quiz on?", [() => toolRound("s1", "send_user_message", { message: "Chapters 3 and 4.", reply_to: latestTypedId(id) }), reply("done")]);
  const asked = latestTypedId(id);
  const first = entries(id, SENT_MESSAGE_KIND).at(-1)!;
  expect(first.metadata?.sent?.replyTo).toEqual(expect.objectContaining({ id: asked, author: "owner", excerpt: "what's the quiz on?" }));
  const firstId = first.metadata!.sent!.id!;
  expect(String(toolResult(id, "s1")?.content)).toContain(`(id ${firstId})`);

  await turn(id, "[chrono wake]", [toolRound("s2", "send_user_message", { message: "Correction: chapter 5 too.", reply_to: firstId }), reply("ok")], { automation: { kind: "chrono_wake" } });
  expect(entries(id, SENT_MESSAGE_KIND).at(-1)?.metadata?.sent?.replyTo).toEqual(expect.objectContaining({ id: firstId, author: "agent", excerpt: "Chapters 3 and 4." }));

  await turn(id, "[chrono wake]", [toolRound("s3", "send_user_message", { message: "x", reply_to: "nope1" }), reply("ok")], { automation: { kind: "chrono_wake" } });
  expect(toolResult(id, "s3")?.is_error).toBe(true);
  expect(entries(id, SENT_MESSAGE_KIND)).toHaveLength(2);
});

test("away: the plain message goes to the push command; a reaction never pushes", async () => {
  const id = newConversation("push");
  const pushes: any[] = [];
  setPushRunnerForTest(async (_command, request) => { pushes.push(request); return { ok: true }; });
  await withPushConfig(() => turn(id, "is the build green?", [
    () => toolRound("p1", "react_to_message", { message_id: latestTypedId(id), emoji: "👀" }),
    () => toolRound("p2", "send_user_message", { message: "Yes, green.", reply_to: latestTypedId(id) }),
    reply("ok"),
  ]));
  expect(pushes).toEqual([{ convId: id, title: expect.any(String), message: "Yes, green.", attachmentPaths: [] }]);
  expect(entries(id, SENT_MESSAGE_KIND)[0]!.metadata?.sent?.route).toBe("phone");
});

test("his WhatsApp /ai relay is a notification, not a chat message: answered on WhatsApp", async () => {
  const id = newConversation("ai");
  const relay = "[notification] WhatsApp · owner /ai\n+1 [chat:1@s.whatsapp.net]\n\n→ Owner <1@s.whatsapp.net> [owner]:\n/ai what's the wifi password?\n[msg:3AC8]\n\nAction: reply via WhatsApp.";
  await turn(id, relay, [reply("Replied on WhatsApp.")], { automation: { kind: "external_notification" } });
  expect(lastAssistant(id)?.metadata?.ownerReply).toBe(false);
});

test("react_to_message is offered where send_user_message is", async () => {
  const parent = newConversation("tools-parent");
  const child = newConversation("tools-child");
  conversations.setSubagentPolicy(child, { parentConversationId: parent, allowEdits: false, parentSystemInstructions: "" });
  const top: { tools?: string[][] } = {};
  const sub: { tools?: string[][] } = {};
  await turn(parent, "hello", [reply("hi")], { seen: top });
  await turn(child, "task", [reply("done")], { automation: { kind: "exo_send", sourceId: parent }, seen: sub });
  expect(top.tools?.[0]).toEqual(expect.arrayContaining(["send_user_message", "react_to_message"]));
  expect(sub.tools?.[0]).toEqual(expect.arrayContaining(["send_user_message", "react_to_message"]));
});

// ── His replies (r on a chat message) ──────────────────────────────

const latestUser = (id: string) => conversations.get(id)!.messages.findLast(message => message.role === "user" && typeof message.content === "string")!;

test("his reply names what it answers: the model reads a first line, the message keeps the quote, views show only his words", async () => {
  const id = newConversation("his-reply");
  await turn(id, "what's the quiz on?", [() => toolRound("q1", "send_user_message", { message: "Chapters 3 and\n4." }), reply("ok")]);
  const asked = latestTypedId(id);
  const sentId = entries(id, SENT_MESSAGE_KIND)[0]!.metadata!.sent!.id!;

  const events: any[] = [];
  const seen: { messages?: any[][] } = {};
  await turn(id, "and 5?", [reply("ok")], { events, seen, replyTo: sentId });
  const his = latestUser(id);
  const mine = his.metadata!.messageId!;
  expect(his.content).toBe(`[Replying to your message ${sentId}: "Chapters 3 and 4."]\nand 5?\n\n[msg:${mine}]`);
  expect(his.metadata?.replyTo).toEqual({ id: sentId, author: "agent", excerpt: "Chapters 3 and 4.", at: expect.any(Number) });
  expect(JSON.stringify(seen.messages![0]!.at(-1))).toContain(`[Replying to your message ${sentId}: \\"Chapters 3 and 4.\\"]`);
  const echo = events.find(event => event.type === "user_message");
  expect(echo).toMatchObject({ text: "and 5?", messageId: mine, replyTo: { id: sentId, author: "agent", excerpt: "Chapters 3 and 4." } });
  const display = buildDisplayData(id, "openai", "gpt-6-sol" as any, "high" as any, "off" as any, conversations.get(id)!.messages, null, (() => ({ label: "", detail: "" })) as any);
  const shown = display.entries.filter(entry => entry.type === "user").at(-1) as any;
  expect(shown.text).toBe("and 5?");
  expect(shown.metadata?.replyTo?.id).toBe(sentId);

  // His own earlier message is "their" message to the model.
  await turn(id, "actually, the midterm", [reply("ok")], { replyTo: asked });
  expect(latestUser(id).content).toStartWith(`[Replying to their message ${asked}: "what's the quiz on?"]\nactually, the midterm\n\n[msg:`);
  // A quote of his reply leaves its own reply line out.
  await turn(id, "see above", [reply("ok")], { replyTo: mine });
  expect(latestUser(id).content).toStartWith(`[Replying to their message ${mine}: "and 5?"]\n`);

  // An id that names nothing here: his message goes as typed.
  await turn(id, "plain", [reply("ok")], { replyTo: "zzzzz" });
  expect(latestUser(id).content).toBe(`plain\n\n[msg:${latestUser(id).metadata!.messageId}]`);
  expect(latestUser(id).metadata?.replyTo).toBeUndefined();
});

test("his reply to a message of his still waiting in the queue quotes it when both are taken together, in either order", async () => {
  for (const swap of [false, true]) {
    const id = newConversation(`reply-to-waiting-${swap}`);
    const first = `${id}-first`;
    const target = chatMessageId(first);
    let call = 0;
    await orchestrateSendMessage(fakeServer([]), null, undefined, id, "start", Date.now(), {
      onHeaders() {}, onComplete() {},
      streamMessageFn: (async () => {
        if (call++ > 0) return reply("ok");
        const pushes = [
          () => conversations.pushQueuedMessage(id, "book the\nCopa one", "next-turn", undefined, undefined, undefined, first),
          () => conversations.pushQueuedMessage(id, "the 2pm", "next-turn", undefined, undefined, undefined, undefined, undefined, undefined, target),
        ];
        for (const push of swap ? pushes.reverse() : pushes) push();
        return toolRound("w1", "no_such_tool", {});
      }) as any,
    });
    const his = conversations.get(id)!.messages.filter(message => message.role === "user" && typeof message.content === "string");
    expect(his.find(message => (message.content as string).startsWith("book the"))!.metadata?.messageId).toBe(target);
    const answer = his.find(message => (message.content as string).includes("the 2pm"))!;
    expect(answer.content).toStartWith(`[Replying to their message ${target}: "book the Copa one"]\nthe 2pm\n\n[msg:`);
    expect(answer.metadata?.replyTo).toEqual({ id: target, author: "owner", excerpt: "book the Copa one", at: expect.any(Number) });
  }
});

test("his reply sent while a turn runs steers in with its line, quoting a message that turn sent", async () => {
  const id = newConversation("steer-reply");
  let sentId = "";
  const rounds = [
    () => toolRound("s1", "send_user_message", { message: "Should I book the 6pm?" }),
    () => {
      sentId = entries(id, SENT_MESSAGE_KIND)[0]?.metadata?.sent?.id ?? "";
      conversations.pushQueuedMessage(id, "yes", "next-turn", undefined, undefined, undefined, undefined, undefined, undefined, sentId);
      return toolRound("w1", "no_such_tool", {});
    },
    reply("Booked."),
  ];
  const events: any[] = [];
  await turn(id, "find me a flight", rounds, { events });
  const yes = conversations.get(id)!.messages.find(message => message.role === "user" && typeof message.content === "string" && message.content.includes("\nyes\n"))!;
  expect(yes.content).toStartWith(`[Replying to your message ${sentId}: "Should I book the 6pm?"]\nyes\n\n[msg:`);
  expect(yes.metadata?.replyTo?.id).toBe(sentId);
  expect(events.find(event => event.type === "user_message" && event.text === "yes")?.replyTo?.id).toBe(sentId);
});
