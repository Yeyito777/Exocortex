import { afterEach, describe, expect, test } from "bun:test";
import { buildMessageLines } from "./conversation";
import { chatViewActive, createInitialState, focusHistory, type RenderState } from "./state";
import { createPendingAI, type Message, type MessageMetadata } from "./messages";
import { handleFocusedKey } from "./focus";
import { parseInput } from "./input";
import { stripAnsi } from "./historycursor";
import { loadAllMessagesPreference, saveAllMessagesPreference, saveTurnWorkPreference } from "./diagnostics";
import { PRESENCE_INPUT_REFRESH_MS, PresenceTracker, daemonTakesPresence } from "./presence";
import type { ClientPresenceCommand } from "./protocol";
import { olderHistoryDue } from "./historypagination";

// The chat view (docs/owner-chat.md): only the owner's messages, the replies to
// them and what the agent sent him; Ctrl+O shows every turn's final response.

const MODEL = "gpt-6-astra";
const meta = (startedAt: number, extra: Partial<MessageMetadata> = {}): MessageMetadata =>
  ({ startedAt, endedAt: startedAt + 2_000, model: MODEL, tokens: 10, ...extra });

function user(text: string, automation?: MessageMetadata["automation"]): Message {
  return { role: "user", text, metadata: { ...meta(500), endedAt: 500, tokens: 0, ...(automation ? { automation } : {}) } };
}
function reply(text: string, ownerReply?: boolean, startedAt = 1_000): Message {
  return { role: "assistant", blocks: [{ type: "text", text }], metadata: meta(startedAt, ownerReply === undefined ? {} : { ownerReply }) };
}
function sent(text: string, route: "terminal" | "phone" | "chat" = "terminal"): Message {
  return { role: "system", text, color: "muted", metadata: meta(1_500, { kind: "sent_message", sent: { route } }) } as Message;
}
const wake = (text: string) => user(`[chrono wake: chrono:1] ${text}`, { kind: "chrono_wake" });

function chatState(ownerChat = true): RenderState {
  const state = createInitialState();
  state.cols = 100;
  state.convId = "conv-chat";
  state.sidebar.conversations = [{
    id: state.convId, provider: state.provider, model: state.model, effort: state.effort, fastMode: state.fastMode,
    createdAt: 1, updatedAt: 2, messageCount: 1, title: "Chat", marked: false, pinned: false, streaming: false,
    unread: false, sortOrder: 0, ...(ownerChat ? { ownerChat: true as const } : {}),
  }];
  return state;
}

function rows(state: RenderState): string[] {
  return buildMessageLines(state, 100).lines.map(line => stripAnsi(line).trimEnd()).filter(Boolean);
}
const shows = (state: RenderState, text: string) => rows(state).some(row => row.includes(text));

/** A day: his question and the answer, a quiet wake, a wake that sent him something, a legacy automated turn. */
function day(): Message[] {
  return [
    user("what's due this week?"),
    reply("MAT137 problem set on Friday.", true),
    wake("mail sweep"),
    reply("Archived 3 newsletters.", false),
    wake("grade check"),
    sent("Your CSC110 midterm grade is up: 84."),
    reply("Told him about the grade.", false),
  ];
}

afterEach(() => {
  saveAllMessagesPreference(false);
  saveTurnWorkPreference(false);
});

describe("the chat view", () => {
  test("shows his messages, the replies and what was sent; quiet turns' final responses wait behind Ctrl+O", () => {
    const state = chatState();
    state.messages.push(...day());
    expect(chatViewActive(state)).toBe(true);
    expect(shows(state, "what's due this week?")).toBe(true);
    expect(shows(state, "MAT137 problem set on Friday.")).toBe(true);
    expect(shows(state, "Your CSC110 midterm grade is up: 84.")).toBe(true);
    expect(rows(state).some(row => row.startsWith("  ↗ "))).toBe(true);
    expect(shows(state, "Archived 3 newsletters.")).toBe(false);
    expect(shows(state, "Told him about the grade.")).toBe(false);
    expect(shows(state, "mail sweep")).toBe(false);

    handleFocusedKey({ type: "ctrl-o" }, state);
    expect(state.showAllMessages).toBe(true);
    expect(loadAllMessagesPreference()).toBe(true);
    expect(shows(state, "Archived 3 newsletters.")).toBe(true);
    expect(shows(state, "Told him about the grade.")).toBe(true);
    expect(shows(state, "Your CSC110 midterm grade is up: 84.")).toBe(true);

    handleFocusedKey({ type: "ctrl-o" }, state);
    expect(state.showAllMessages).toBe(false);
    expect(shows(state, "Archived 3 newsletters.")).toBe(false);
  });

  test("a message pushed to his phone says so under it", () => {
    const state = chatState();
    state.messages.push(wake("watch"), sent("Package delivered.", "phone"), reply("done", false));
    expect(rows(state).some(row => row.startsWith("  ↗ ") && row.endsWith(" · phone"))).toBe(true);
  });

  test("errors stay in view inside quiet work", () => {
    const state = chatState();
    state.messages.push(wake("sweep"), reply("partial", false), { role: "system", text: "✗ Provider error: overloaded", color: "error", metadata: null } as Message);
    expect(shows(state, "Provider error: overloaded")).toBe(true);
    expect(shows(state, "partial")).toBe(false);
  });

  test("history from before owner chat shows his turns and keeps automated ones out of the chat", () => {
    const state = chatState();
    state.messages.push(user("old question"), reply("old answer"), wake("old wake"), reply("old wake work"), user("new question"), reply("new answer", true), wake("w"), reply("quiet", false));
    expect(shows(state, "old question")).toBe(true);
    expect(shows(state, "old answer")).toBe(true);
    expect(shows(state, "new answer")).toBe(true);
    expect(shows(state, "quiet")).toBe(false);
    // Unstamped legacy work after his last answered turn is not carried into the quiet run.
    expect(shows(state, "old wake work")).toBe(true);
  });

  test("the unstamped interrupted part of a quiet run folds with it", () => {
    const state = chatState();
    state.messages.push(user("hi"), reply("hello", true), wake("long job"), reply("interrupted part"), user("[daemon restarted]", { kind: "daemon_restart" }), reply("finished", false));
    expect(shows(state, "interrupted part")).toBe(false);
    expect(shows(state, "finished")).toBe(false);
    expect(shows(state, "hello")).toBe(true);
  });

  test("a live quiet turn shows only the Working row; a live answer to him shows as it streams", () => {
    const state = chatState();
    state.messages.push(user("hi"), reply("hello", true), wake("sweep"));
    state.pendingAI = createPendingAI(Date.now(), MODEL);
    state.pendingAI.blocks.push({ type: "text", text: "sweeping the inbox" });
    expect(shows(state, "sweeping the inbox")).toBe(false);
    expect(shows(state, "Working")).toBe(true);

    const answering = chatState();
    answering.messages.push(user("hi"), reply("hello", true), user("and now?"));
    answering.pendingAI = createPendingAI(Date.now(), MODEL);
    answering.pendingAI.blocks.push({ type: "text", text: "looking it up" });
    expect(shows(answering, "looking it up")).toBe(true);
  });

  test("a loaded page of nothing but quiet work pages older history in instead of waiting for rows", () => {
    const quietPage = (ownerChat: boolean) => {
      const state = chatState(ownerChat);
      state.messages.push(wake("a"), reply("quiet a", false), wake("b"), reply("quiet b", false));
      state.historyHasOlder = true;
      state.historyStartIndex = 40;
      state.layout.messageAreaHeight = 30;
      state.layout.totalLines = buildMessageLines(state, 100).lines.length;
      return state;
    };
    const chat = quietPage(true);
    expect(chat.layout.totalLines).toBe(0);
    expect(olderHistoryDue(chat)).toBe(true);
    expect(chat.historyFillAwaitsLayout).toBe(false);
    // Without a chat the page has rows, and a screenful of them needs nothing older.
    const messages = quietPage(false);
    expect(messages.layout.totalLines).toBeGreaterThan(0);
  });

  test("subagents and older daemons keep the old view, where Ctrl+O only folds", () => {
    const state = chatState(false);
    state.messages.push(...day());
    expect(chatViewActive(state)).toBe(false);
    expect(shows(state, "Archived 3 newsletters.")).toBe(true);
    handleFocusedKey({ type: "ctrl-o" }, state);
    expect(state.showAllMessages).toBe(false);
    handleFocusedKey({ type: "ctrl-i" }, state);
    expect(state.showTurnWork).toBe(true);
    handleFocusedKey({ type: "ctrl-o" }, state);
    expect(state.showTurnWork).toBe(false);
  });

  test("Ctrl+O from the work view goes back to the chat; Ctrl+I and Tab layer the rest on", () => {
    const state = chatState();
    state.messages.push(...day());
    handleFocusedKey({ type: "ctrl-o" }, state);
    handleFocusedKey({ type: "ctrl-i" }, state);
    expect(state.showTurnWork).toBe(true);
    expect(shows(state, "Archived 3 newsletters.")).toBe(true);
    handleFocusedKey({ type: "ctrl-o" }, state);
    expect(state.showTurnWork).toBe(false);
    expect(state.showAllMessages).toBe(false);
    expect(chatViewActive(state)).toBe(true);

    focusHistory(state);
    handleFocusedKey({ type: "tab" }, state);
    expect(state.showTurnWork).toBe(true);
    handleFocusedKey({ type: "backtab" }, state);
    expect(state.showToolOutput).toBe(true);
  });
});

describe("presence", () => {
  test("focus reports parse apart from Ctrl+I", () => {
    expect(parseInput("\x1b[I")).toEqual([{ type: "focus-in" }]);
    expect(parseInput("\x1b[O")).toEqual([{ type: "focus-out" }]);
  });

  test("sent on connect, on focus changes, and on input at most once a minute; never to a daemon without it", () => {
    const sentCommands: ClientPresenceCommand[] = [];
    let supported = false;
    const tracker = new PresenceTracker(command => sentCommands.push(command), () => supported);
    tracker.focus(true, 1_000);
    tracker.input(2_000);
    expect(sentCommands).toEqual([]);

    supported = true;
    tracker.connected(3_000);
    expect(sentCommands).toEqual([{ type: "client_presence", focused: true, lastInputAt: 2_000 }]);
    tracker.input(4_000);
    expect(sentCommands).toHaveLength(1);
    tracker.input(3_000 + PRESENCE_INPUT_REFRESH_MS);
    expect(sentCommands.at(-1)).toEqual({ type: "client_presence", focused: true, lastInputAt: 3_000 + PRESENCE_INPUT_REFRESH_MS });
    tracker.focus(false, 70_000);
    expect(sentCommands.at(-1)?.focused).toBe(false);
    const count = sentCommands.length;
    tracker.focus(false, 71_000);
    expect(sentCommands).toHaveLength(count);
  });

  test("the daemon takes presence when it offers send_user_message", () => {
    expect(daemonTakesPresence([{ name: "bash" }])).toBe(false);
    expect(daemonTakesPresence([{ name: "bash" }, { name: "send_user_message" }])).toBe(true);
  });
});
