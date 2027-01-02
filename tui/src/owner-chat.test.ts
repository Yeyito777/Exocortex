import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { acceptChatPreview, currentChatPreview } from "./chatpreview";
import { buildMessageLines, dayDivider, sentWorkStartedAt, workingRowVisible } from "./conversation";
import { chatModelName, formatDividerDate, renderChatMetadata } from "./metadata";
import { ownerWaitReader } from "./turncollapse";
import { chatViewActive, createInitialState, focusHistory, resetDraftConversationState, type RenderState } from "./state";
import { chatMessageId, createPendingAI, type Message, type MessageMetadata, type UserMessage } from "./messages";
import { handleFocusedKey } from "./focus";
import { beginOptimisticConversation } from "./events/conversations";
import { parseInput } from "./input";
import { applyHistoryAction, stripAnsi } from "./historycursor";
import { loadAllMessagesPreference, saveAllMessagesPreference, saveTurnWorkPreference } from "./diagnostics";
import { PRESENCE_INPUT_REFRESH_MS, PresenceTracker, daemonTakesPresence } from "./presence";
import type { ClientPresenceCommand } from "./protocol";
import { olderHistoryDue } from "./historypagination";
import { handleEvent, type DaemonActions } from "./events";
import { confirmQueueMessage, openQueuePrompt, settleRejectedQueueRequest } from "./queue";
import { queueRequestId, turnRequestId } from "./request-ids";
import { flushOfflineSends, holdOfflineSend, noteOwnerSend, restoreFailedSends, restoreUnconfirmedSends, settleRejectedDirectSend, trackDirectSend } from "./sendecho";
import { chatPingsFor, shouldPingForConversationUpdate } from "./ping";
import { theme } from "./theme";
import { loginRequiredNotice, showLoginRequired, takePendingAuthSend } from "./pendingauth";
import { handleMessageComplete, handleSystemMessage, handleToolResult, handleUserMessage } from "./events/streaming";
import { pushDisplayEntries } from "./events/display";
import { chatNewBelowLabel, noteChatMessageBelow } from "./chatnewbelow";
import { applyChatConversationScroll } from "./conversationscroll/chat";
import { render } from "./render";
import { invalidateFrame } from "./frame";
import { layOutFoldedWork } from "./testhelpers/foldedwork";
import { TerminalScreen } from "./testhelpers/terminalscreen";
import { chatMessageQuote, renderPromptSeparator, takeReplyTarget } from "./chatreply";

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
/** The message as sent at `startedAt`. */
const at = (msg: Message, startedAt: number): Message => ({ ...msg, metadata: { ...msg.metadata!, startedAt, endedAt: startedAt } } as Message);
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
  setSystemTime();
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
    const shown = rows(state);
    expect(shown[shown.findIndex(row => row.includes("Your CSC110 midterm grade is up: 84.")) + 1]).toMatch(/^  GPT-6-Astra \| /);
    expect(shown.some(row => row.includes("↗"))).toBe(false);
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
    expect(rows(state).some(row => row.startsWith("  GPT-6-Astra | ") && row.endsWith(" | phone"))).toBe(true);
  });

  test("errors stay in view inside quiet work", () => {
    const state = chatState();
    state.messages.push(wake("sweep"), reply("partial", false), { role: "system", text: "✗ Provider error: overloaded", color: "error", metadata: null } as Message);
    expect(shows(state, "Provider error: overloaded")).toBe(true);
    expect(shows(state, "partial")).toBe(false);
  });

  test("prepending a queued prompt updates a send's duration across an interruption", () => {
    const state = chatState();
    state.historyHasOlder = true;
    state.historyStartIndex = 5;
    state.messages = [
      reply("work", undefined, 40_000), reply("done", true, 50_000),
      { role: "system", text: "✗ Interrupted", metadata: meta(60_000) },
      at(sent("resumed"), 120_000),
      at(user("next"), 150_000), reply("later", true, 150_000),
    ];
    rows(state);
    const prompt = at(user("first"), 40_000);
    prompt.metadata!.queuedAt = 1_000;
    state.messages.unshift(prompt);
    const after = rows(state);
    const fresh = rows({ ...state });
    expect(fresh[fresh.findIndex(row => row.includes("resumed")) + 1]).toContain("1m 59s");
    expect(after).toEqual(fresh);
  });

  test("a send inserted after a queued bubble can change the margin across hidden work", () => {
    const state = chatState();
    state.historyHasOlder = true;
    state.historyStartIndex = 5;
    const prompt = at(user("first"), 40_000);
    prompt.metadata!.queuedAt = 1_000;
    state.messages = [
      prompt, reply("quiet", false, 40_000), at(wake("scan"), 50_000),
      { role: "system", text: "✗ Daemon restarted", metadata: meta(50_000) },
      at(user("next"), 900_000),
    ];
    rows(state);
    state.messages.unshift(at(sent("progress"), 20_000));
    expect(buildMessageLines(state, 100).lines).toEqual(buildMessageLines({ ...state }, 100).lines);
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

  test("his message joining an automated turn shows alone: not the turn's prompt, nor what it wrote before he came in", () => {
    // The exo delegation ran from 2s; he wrote at 5s; the run went on and answered him.
    const delegation = at(user("[mail sweep] 2 new messages", { kind: "exo_send", sourceId: "other" }), 2_000);
    const committed = (): Message[] => [user("hi"), reply("hello", true), delegation, reply("Checking the inbox first", undefined, 2_000), at(user("also book the Copa flight"), 5_000)];
    const done = chatState();
    done.messages.push(...committed(), reply("Booked the Copa flight.", true, 2_000));
    expect(shows(done, "Exo delegation")).toBe(false);
    expect(shows(done, "mail sweep")).toBe(false);
    expect(shows(done, "Checking the inbox first")).toBe(false);
    expect(shows(done, "also book the Copa flight")).toBe(true);
    expect(shows(done, "Booked the Copa flight.")).toBe(true);

    // The same while the run still goes.
    const live = chatState();
    live.messages.push(...committed());
    live.pendingAI = createPendingAI(2_000, MODEL);
    expect(shows(live, "Exo delegation")).toBe(false);
    expect(shows(live, "Checking the inbox first")).toBe(false);
    expect(shows(live, "also book the Copa flight")).toBe(true);
    expect(rows(live).at(-1)).toMatch(/^  . Working/);
  });

  test("a reply cut by his message mid-stream is not a reply: only the answer after it shows", () => {
    const state = chatState();
    state.messages.push(at(user("plan my day"), 1_000), reply("Here is a long streamed reply that arrives word", undefined, 1_000), at(user("and the gym?"), 4_000), reply("Tutorial at 10, gym at 6.", true, 1_000));
    expect(shows(state, "arrives word")).toBe(false);
    expect(shows(state, "and the gym?")).toBe(true);
    expect(shows(state, "Tutorial at 10, gym at 6.")).toBe(true);
    // One metadata row: the answer's.
    expect(rows(state).filter(row => row.includes(" | ")).length).toBe(1);
  });

  test("a turn a restart cut off and its replay answered shows only the replay's answer; a stopped reply stays", () => {
    const replayed = chatState();
    replayed.messages.push(at(user("what's on tomorrow?"), 1_000), reply("Tomorrow you have", undefined, 1_000), at(user("[daemon restarted]", { kind: "daemon_restart" }), 9_000), reply("A tutorial at 10.", true, 9_000));
    expect(shows(replayed, "Tomorrow you have")).toBe(false);
    expect(shows(replayed, "daemon restarted")).toBe(false);
    expect(shows(replayed, "A tutorial at 10.")).toBe(true);

    // He stopped it and asked something new: the stopped text was all he got, so it stays.
    const stopped = chatState();
    stopped.messages.push(at(user("long answer please"), 1_000), reply("The first part", undefined, 1_000), at(user("never mind, short"), 9_000), reply("Short.", true, 9_000));
    expect(shows(stopped, "The first part")).toBe(true);
  });

  test("a live quiet turn adds no blank row under the last message", () => {
    const notification = user("[notification] Background task completed: bash:1", { kind: "background_task_completion", sourceId: "bash:1" });
    for (const prompt of [wake("sweep"), notification] as UserMessage[]) {
      const state = chatState();
      state.messages.push(user("hi"), reply("hello", true), prompt);
      state.pendingAI = createPendingAI(Date.now() - 4_000, MODEL);
      state.pendingAI.blocks.push({ type: "thinking", text: "checking" });
      const last = buildMessageLines(state, 100).lines.map(line => stripAnsi(line).trimEnd()).at(-1);
      expect([prompt.text, last]).toEqual([prompt.text, expect.stringMatching(/^  GPT-6-Astra \| /)]);
    }
  });

  test("his message queued on a quiet turn shows the Working row at once, its clock from his message; the work stays hidden", () => {
    const state = chatState();
    state.messages.push(user("hi"), reply("hello", true), wake("sweep"));
    state.pendingAI = createPendingAI(Date.now() - 300_000, MODEL);
    state.pendingAI.blocks.push({ type: "text", text: "sweeping the inbox" });
    expect(shows(state, "Working")).toBe(false);
    state.queuedMessages = [{ id: "q1", convId: state.convId!, text: "are you there?", timing: "next-turn", createdAt: Date.now() - 5_000 } as never];
    const shown = rows(state);
    expect(shown.at(-1)).toMatch(/^  . Working · [56]s$/);
    expect(shows(state, "are you there?")).toBe(true);
    expect(shows(state, "sweeping the inbox")).toBe(false);
    expect(workingRowVisible(state)).toBe(true);
    // An automated message queued there doesn't.
    state.queuedMessages = [{ id: "auto", convId: state.convId!, text: "[notification] Gmail · new mail", timing: "next-turn", source: "daemon", createdAt: 1, automation: { kind: "external_notification" } } as never];
    expect(shows(state, "Working")).toBe(false);
    expect(workingRowVisible(state)).toBe(false);
  });

  test("a live quiet turn shows nothing; a reply on its way shows one dim working row and none of its work", () => {
    const state = chatState();
    state.messages.push(user("hi"), reply("hello", true), wake("sweep"));
    state.pendingAI = createPendingAI(Date.now() - 4_000, MODEL);
    state.pendingAI.blocks.push({ type: "text", text: "sweeping the inbox" });
    const quiet = rows(state);
    expect(quiet.at(-2)).toContain("hello");
    expect(quiet.at(-1)).toStartWith("  GPT-6-Astra | ");
    expect(shows(state, "sweeping the inbox")).toBe(false);
    expect(shows(state, "Working")).toBe(false);
    expect(workingRowVisible(state)).toBe(false);

    const answering = chatState();
    answering.messages.push(user("hi"), reply("hello", true), at(user("and now?"), Date.now() - 16_000));
    answering.pendingAI = createPendingAI(Date.now() - 16_000, MODEL);
    answering.pendingAI.blocks.push({ type: "text", text: "looking it up" });
    answering.pendingAI.blocks.push({ type: "tool_call", toolCallId: "t1", toolName: "bash", input: { command: "ls" }, summary: "ls" });
    const typing = rows(answering);
    expect(typing.at(-1)).toMatch(/^  . Working · 1[67]s$/);
    expect(shows(answering, "looking it up")).toBe(false);
    expect(shows(answering, "ls")).toBe(false);
    expect(shows(answering, "tokens/s")).toBe(false);
    expect(workingRowVisible(answering)).toBe(true);

    // Ctrl+O (the messages view) keeps today's Working row.
    handleFocusedKey({ type: "ctrl-o" }, answering);
    expect(shows(answering, "Working")).toBe(true);
    expect(shows(answering, "tokens/s")).toBe(true);
  });

  test("his turn asleep in a long Chrono call shows no row: the sidebar's sleeping marker covers it", () => {
    const now = Date.now();
    const sleeping = (head: Message, streaming = false) => {
      const state = chatState();
      state.sidebar.conversations[0]!.streaming = streaming;
      state.sidebar.conversations[0]!.tasks = [{ id: "chrono:sleep:c1", kind: "chrono", chronoMode: "sleep", title: "sleep", startedAt: now - 61_000, dueAt: now - 61_000 + 6 * 60_000 }];
      const call: Message = {
        role: "assistant",
        blocks: [{ type: "tool_call", toolCallId: "c1", toolName: "chrono", input: { action: "sleep", duration: "6m", what: "waiting for the TA's reply" }, summary: "" }],
        // Current daemons' turns carry a work timer.
        metadata: { ...meta(now - 62_000), endedAt: now - 61_000, workTimerStartedAt: now - 62_000 },
      };
      state.messages.push(user("hi"), reply("hello", true), head, call);
      return state;
    };
    // Suspended (the stream closed): no row.
    const suspended = sleeping(user("ping me when the TA answers"));
    expect(shows(suspended, "TA's reply")).toBe(false);
    expect(shows(suspended, "of 6m")).toBe(false);
    // A quiet turn's sleep shows nothing.
    const quiet = sleeping(wake("check later"));
    expect(shows(quiet, "TA's reply")).toBe(false);
    // Claude Code sleeps inside the call, still streaming: no row, not even Working.
    const inline = sleeping(user("ping me when the TA answers"), true);
    inline.pendingAI = createPendingAI(now - 62_000, MODEL);
    inline.messages.splice(3, 1);
    inline.pendingAI.blocks.push({ type: "tool_call", toolCallId: "c1", toolName: "chrono", input: { action: "sleep", duration: "6m", what: "waiting for the TA's reply" }, summary: "" });
    expect(shows(inline, "TA's reply")).toBe(false);
    expect(shows(inline, "Working")).toBe(false);
  });

  test("errors and warnings read as with Ctrl+O; retries show on Working", () => {
    const now = Date.now();
    // Retrying: the Working row says so, and the retry notice stays folded.
    const retrying = chatState();
    retrying.messages.push(user("hi"), reply("hello", true), at(user("and now?"), now - 12_000),
      { role: "system", text: "⟳ HTTP 500: Internal server error — retrying in 4s (2/7)…", color: theme.warning, metadata: null } as Message);
    retrying.pendingAI = createPendingAI(now - 12_000, MODEL);
    expect(rows(retrying).at(-1)).toMatch(/^  . Working · retrying · 1[23]s$/);
    expect(shows(retrying, "HTTP 500")).toBe(false);
    // The retry got through: plain Working again.
    retrying.pendingAI.blocks.push({ type: "thinking", text: "ok" });
    expect(rows(retrying).at(-1)).toMatch(/^  . Working · 1[23]s$/);

    // An error, a warning or his own stop reads exactly as with Ctrl+O: left-aligned in its own colour, a blank row on each side.
    const failedAt = new Date().setHours(0, 52, 0, 0);
    const notices = [
      { text: "✗ DeepSeek API error (500): Internal server error (fake)", color: theme.error },
      { text: `✗ ${"Upstream provider said the request could not be completed ".repeat(3).trim()}`, color: theme.error },
      { text: "⚠ Context is almost full", color: theme.warning },
      { text: "✗ Interrupted", color: theme.error },
    ];
    for (const { text, color } of notices) {
      const state = chatState();
      state.messages.push(user("hi"), reply("hello", true), user("and now?"),
        { role: "system", text, color, metadata: { startedAt: failedAt - 65_000, endedAt: failedAt, model: MODEL, tokens: 0 } } as Message,
        user("try again"));
      const chat = buildMessageLines(state, 100).lines;
      // Ctrl+O folds a stop once he sends again, so it is compared before that.
      state.messages.pop();
      state.showAllMessages = true;
      const ctrlO = buildMessageLines(state, 100).lines;
      const block = (built: string[]) => {
        const first = built.findIndex(line => stripAnsi(line).includes(text.slice(0, 20)));
        let end = first;
        while (end < built.length && stripAnsi(built[end]!).trim() !== "") end++;
        return { first, rows: built.slice(first, end), end };
      };
      const inChat = block(chat);
      expect([text, inChat.first]).not.toEqual([text, -1]);
      expect(inChat.rows).toEqual(block(ctrlO).rows);
      expect(inChat.rows[0]).toStartWith(`  ${color}✗`.replace("✗", text[0]!));
      expect(stripAnsi(chat[inChat.first - 1]!)).toBe("");
      expect(chat.slice(inChat.end + 1).some(line => stripAnsi(line).includes("try again"))).toBe(true);
    }
  });

  test("a local notice in the chat stands a blank row apart from the messages around it", () => {
    const state = chatState();
    const notice = (text: string) => ({ role: "system", text, color: theme.muted, metadata: null }) as Message;
    state.messages.push(at(user("hello on opus"), 1_000), reply("Quick answer.", true, 1_000), notice("Model set to anthropic/claude-opus-5-5"),
      at(user("hello again"), 9_000), notice("Model set to deepseek/deepseek-v4-pro"), reply("Again.", true, 9_000));
    const all = buildMessageLines(state, 100).lines.map(line => stripAnsi(line).trim());
    const first = all.indexOf("Model set to anthropic/claude-opus-5-5");
    expect(all.slice(first - 2, first + 2)).toEqual([expect.stringMatching(/^GPT-6-Astra \| /), "", "Model set to anthropic/claude-opus-5-5", ""]);
    const second = all.indexOf("Model set to deepseek/deepseek-v4-pro");
    expect(all.slice(second - 2, second + 3)).toEqual(["hello again", "", "Model set to deepseek/deepseek-v4-pro", "", "Again."]);
  });

  test("his relayed messages are notifications: out of Chat; with Ctrl+O they read as his: no /ai command, the chat they came from, | between parts", () => {
    const relayed = (text: string) => user(text, { kind: "external_notification" });
    const state = chatState();
    state.messages.push(
      relayed("[notification] WhatsApp · owner /ai\nMom [chat:5071234@s.whatsapp.net]\n\n→ Owner <5079999@s.whatsapp.net> [owner] ↳ [reply-to:ABCD]:\n/ai tell her I land at 6:40pm on the 19th\n[msg:XYZ]\n\nAction: do what he asks."),
      reply("Told her.", false),
      relayed("[notification] Discord/paramount · DM\nYeyito [ch:1]\n\n→ Yeyito <@3> [owner]:\nare you there?\n[msg:5]\n\nAction: answer on Discord."),
      reply("Here.", false),
    );
    expect(rows(state).some(row => row.includes("tell her I land") || row.includes("are you there?"))).toBe(false);
    state.showAllMessages = true;
    const shown = rows(state);
    const bubble = shown.findIndex(row => row.includes("tell her I land at 6:40pm"));
    expect(shown[bubble]!.trim()).toBe("tell her I land at 6:40pm on the 19th");
    expect(shown[bubble + 1]!.trim()).toBe("via WhatsApp | Mom");
    const dm = shown.findIndex(row => row.includes("are you there?"));
    expect(shown[dm + 1]!.trim()).toBe("via Discord/paramount | DM");
  });

  test("an old reply to his relayed message (stamped a reply to him) shows under that message, not alone", () => {
    const relayed = (text: string) => user(text, { kind: "external_notification" });
    const dm = "[notification] Discord/paramount · DM\nYeyito [ch:1]\n\n→ Yeyito <@3> [owner]:\nmove my gym to 6pm tomorrow\n[msg:5]\n\nAction: answer on Discord.";
    const state = chatState();
    // Before replies went through send_user_message, such a turn's answer was stamped his reply.
    state.messages.push(user("hi"), reply("hello", true), relayed(dm), reply("Done on Discord: gym moved to 6pm.", true));
    const shown = rows(state);
    const question = shown.findIndex(row => row.includes("move my gym to 6pm tomorrow"));
    expect(question).toBeGreaterThan(shown.findIndex(row => row.includes("hello")));
    expect(question).toBeLessThan(shown.findIndex(row => row.includes("Done on Discord")));
    // Answered where it came from (stamped quiet), it stays out.
    const quiet = chatState();
    quiet.messages.push(user("hi"), reply("hello", true), relayed(dm), reply("Done on Discord: gym moved to 6pm.", false));
    expect(rows(quiet).some(row => row.includes("move my gym"))).toBe(false);
  });

  test("his stopped turn keeps its Interrupted under his message after he sends again", () => {
    const state = chatState();
    const stop = { role: "system", text: "✗ Interrupted", color: theme.error, metadata: null } as Message;
    state.messages.push(user("summarize my week"), { role: "assistant", blocks: [{ type: "text", text: "Half a summ" }], metadata: meta(1_000) }, stop);
    expect(rows(state).at(-1)!.trim()).toBe("✗ Interrupted");
    // Ctrl+Q with his messages waiting: two follow-ups, then one reply to all of them.
    const queued = chatState();
    queued.messages.push(...state.messages, user("never mind"), user("what's due?"), reply("PS8 on Friday.", true));
    const queuedRows = rows(queued);
    expect(queuedRows.slice(queuedRows.findIndex(row => row.includes("summarize my week")) + 1).map(row => row.trim()))
      .toEqual(["Half a summ", expect.stringMatching(/^GPT-6-Astra \| /), "✗ Interrupted", "never mind", "what's due?", "PS8 on Friday.", expect.stringMatching(/^GPT-6-Astra \| /)]);
    state.messages.push(user("never mind, what's due?"), reply("PS8 on Friday.", true));
    // What he got stays (turncollapse continuationStart), and so does the mark that it was cut off.
    const shown = rows(state);
    const asked = shown.findIndex(row => row.includes("summarize my week"));
    const next = shown.findIndex(row => row.includes("never mind"));
    expect(shown.slice(asked + 1, next).filter(row => !row.includes("GPT-6-Astra")).map(row => row.trim())).toEqual(["Half a summ", "✗ Interrupted"]);
    // A stop in quiet work stays folded with it.
    const quiet = chatState();
    quiet.messages.push(user("hi"), reply("hello", true), wake("sweep"), reply("sweeping", undefined, 3_000), stop, user("next"), reply("ok", true));
    expect(shows(quiet, "✗ Interrupted")).toBe(false);
  });

  test("a new conversation is a chat from the first frame: no messages-view row before the daemon's summary", () => {
    // handleSubmit from a draft: the echo, the pending reply and the sidebar row the TUI adds before the daemon answers.
    const newChat = (daemonHasChat: boolean) => {
      const state = chatState(daemonHasChat);
      state.convId = null;
      const sentAt = Date.now();
      state.messages = [at(user("what time is the tutorial?"), sentAt)];
      state.pendingAI = createPendingAI(sentAt, MODEL);
      beginOptimisticConversation(state, {
        convId: "conv-new", provider: state.provider, model: state.model, effort: state.effort, fastMode: state.fastMode,
        folderId: null, title: "pending",
      });
      return state;
    };
    const state = newChat(true);
    expect(chatViewActive(state)).toBe(true);
    expect(rows(state).at(-1)).toMatch(/^  . Working · 0s$/);
    expect(shows(state, "tokens/s")).toBe(false);
    // Ctrl+O keeps today's optimism.
    handleFocusedKey({ type: "ctrl-o" }, state);
    expect(shows(state, "tokens/s")).toBe(true);

    // A daemon without owner chat: the new conversation keeps the old view.
    const old = newChat(false);
    expect(chatViewActive(old)).toBe(false);
    expect(shows(old, "tokens/s")).toBe(true);
  });

  test("a split reply keeps both parts in chat without the intervening command", () => {
    const state = chatState();
    state.messages.push(user("what happened?"), {
      role: "assistant", metadata: meta(1000, { ownerReply: true }), blocks: [
        { type: "text", text: "The logs show a timeout. ".repeat(12) },
        { type: "tool_call", toolCallId: "t", toolName: "bash", input: { command: "tail build.log" }, summary: "tail build.log" },
        { type: "tool_result", toolCallId: "t", toolName: "bash", output: "ok", isError: false },
        { type: "text", text: "The retry passed." },
      ],
    });
    expect(shows(state, "The logs show")).toBe(true);
    expect(shows(state, "The retry passed.")).toBe(true);
    expect(shows(state, "tail build.log")).toBe(false);
    state.showAllMessages = true;
    expect(shows(state, "tail build.log")).toBe(true);
  });

  test("batched agent messages after compaction keep the preceding work out of chat", () => {
    const state = chatState();
    const start = Date.now() - 30_000;
    const reports = [1, 2, 3].map(n => user("report " + n, { kind: "exo_send", sourceId: "agent" + n }));
    state.messages.push(at(user("fix the furnace"), start), {
      role: "assistant", metadata: meta(start), blocks: [
        { type: "text", text: "Inspecting the furnace. ".repeat(12) },
        { type: "tool_call", toolCallId: "s", toolName: "send_user_message", input: {}, summary: "send progress" },
      ],
    }, sent("Checking the textures."), {
      role: "assistant", metadata: meta(start), blocks: [
        { type: "tool_call", toolCallId: "t", toolName: "exec_command", input: { cmd: "ls textures" }, summary: "ls textures" },
        { type: "tool_result", toolCallId: "t", toolName: "exec_command", output: "ok", isError: false },
      ],
    }, { role: "system", text: "Codex automatically compacted its context.", color: theme.muted, metadata: meta(start + 5000, { kind: "provider_notice" }) },
    ...reports.map((msg, i) => ({ ...msg, metadata: meta(start + 6000 + i, { automation: msg.metadata!.automation, queueEntryId: "q" + i }) } as Message)));
    state.pendingAI = createPendingAI(start, MODEL);
    const check = () => {
      const shown = rows(state).join("\n");
      expect(shown).toContain("fix the furnace");
      expect(shown).toContain("Checking the textures.");
      expect(shown).not.toMatch(/Inspecting|ls textures|send progress|report [123]/);
    };
    check();
    state.messages.push(reply("still working", undefined, start));
    check();
    state.pendingAI = null;
    state.messages.push(reply("Done.", true, start));
    check();
    expect(shows(state, "Done.")).toBe(true);
    state.showTurnWork = true;
    expect(shows(state, "ls textures")).toBe(true);
  });

  test("his turn shows only the working row at every step until the reply lands", () => {
    const now = Date.now();
    const tools = (id: string, text: string, startedAt: number): Message => ({
      role: "assistant",
      blocks: [
        { type: "text", text },
        { type: "tool_call", toolCallId: id, toolName: "bash", input: { command: "ls -la" }, summary: "ls -la" },
        { type: "tool_result", toolCallId: id, toolName: "bash", output: "total 0", isError: false },
      ],
      metadata: meta(startedAt),
    });
    const live = (history: Message[], setup: (state: RenderState) => void = () => {}) => {
      const state = chatState();
      // His messages as sent when the turn started (a fresh turn's prompt carries its start).
      state.messages.push(user("hi"), reply("hello", true), ...history.map(msg => msg.role === "user" && !msg.metadata?.automation ? at(msg, now - 3_000) : msg));
      state.pendingAI = createPendingAI(now - 3_000, MODEL);
      setup(state);
      return state;
    };
    const states: Record<string, RenderState> = {
      "sent, before streaming_started": live([user("q")]),
      "streaming, no blocks yet": live([user("q")], state => { state.sidebar.conversations[0]!.streaming = true; }),
      "streaming thinking and text": live([user("q")], state => {
        state.pendingAI!.blocks.push({ type: "thinking", text: "pondering" }, { type: "text", text: "Half an answer" });
      }),
      "a tool round committed, the next one starting": live([user("q"), tools("t1", "checking the calendar", now - 3_000)]),
      "steered into a quiet turn": live([wake("mail sweep"), tools("t1", "sweeping mail", now - 3_000), user("q")]),
      "chained after his previous reply": live([user("q1"), reply("a1", true), user("q2")]),
      "replay of his interrupted turn": live([user("q"), reply("Half an answer", undefined, now - 9_000)]),
    };
    for (const [name, state] of Object.entries(states)) {
      const shown = rows(state);
      expect([name, shown.at(-1)]).toEqual([name, expect.stringMatching(/^  . Working · \ds$/)]);
      for (const text of ["tokens/s", "pondering", "Half an answer", "checking the calendar", "sweeping mail", "ls -la", "GPT-6-Astra | 3s"]) {
        expect([name, text, shown.some(row => row.includes(text))]).toEqual([name, text, false]);
      }
    }

    // Aborted: no working or metadata row is left under his message.
    const aborted = live([user("q"), { role: "system", text: "✗ Interrupted", color: theme.error, metadata: null } as Message], state => {
      state.suppressPendingAIMetadataStartedAt = state.pendingAI!.metadata!.startedAt;
    });
    expect(rows(aborted).slice(-2).map(row => row.trim())).toEqual(["q", "✗ Interrupted"]);
    expect(shows(aborted, "Working")).toBe(false);
    expect(shows(aborted, "tokens/s")).toBe(false);
  });

  test("replies and sent messages carry the same one row under them; other views keep theirs", () => {
    // The fixture is from Dec 9: read it on Dec 10, so it is yesterday's.
    setSystemTime(new Date("2026-12-10T15:00:00Z"));
    const state = chatState();
    const turnStart = Date.parse("2026-12-09T13:10:00Z");
    state.messages.push(
      at(user("what's due?"), turnStart),
      { role: "assistant", blocks: [{ type: "text", text: "PS8 Friday." }], metadata: { ...meta(turnStart, { ownerReply: true }), endedAt: turnStart + 394_000 } },
      wake("grades"),
      { role: "assistant", blocks: [{ type: "tool_call", toolCallId: "s1", toolName: "send_user_message", input: { message: "84 on the midterm." }, summary: "" }], metadata: { ...meta(turnStart + 3_600_000), endedAt: null } },
      { role: "system", text: "84 on the midterm.", color: "muted", metadata: meta(turnStart + 3_725_000, { kind: "sent_message", sent: { route: "phone" } }) } as Message,
      reply("Told him.", false, turnStart + 3_600_000),
    );
    const all = rows(state);
    const replyAt = all.findIndex(row => row.includes("PS8 Friday."));
    expect(all[replyAt + 1]).toMatch(/^  GPT-6-Astra \| 6m 34s \| Yesterday \d{1,2}:\d{2}(am|pm)$/);
    const sentAt = all.findIndex(row => row.includes("84 on the midterm."));
    expect(all[sentAt + 1]).toMatch(/^  GPT-6-Astra \| 2m 5s \| Yesterday \d{1,2}:\d{2}(am|pm) \| phone$/);
    expect(all.some(row => row.includes("tokens/s"))).toBe(false);

    handleFocusedKey({ type: "ctrl-o" }, state);
    const messages = rows(state);
    expect(messages.some(row => row.includes("tokens/s"))).toBe(true);
    expect(messages[messages.findIndex(row => row.includes("84 on the midterm.")) + 1]).toMatch(/^  ↗ yesterday \d{1,2}:\d{2}(am|pm) · phone$/);
    setSystemTime();
  });

  test("a sent message stands apart from what follows it: one blank row after its row", () => {
    const plain = (state: RenderState) => buildMessageLines(state, 100).lines.map(line => stripAnsi(line).trimEnd());
    const state = chatState();
    // Ten minutes apart: separate messages (within seven they would stack as one group).
    state.messages.push(user("book it"), sent("Booked: Copa, seat 14C."), reply("Done: booked Copa 14C.", true, 601_500));
    for (const view of ["chat", "messages"]) {
      const all = plain(state);
      const arrow = all.findIndex(row => row.includes("Booked: Copa, seat 14C.")) + 1;
      expect(all[arrow]).toMatch(view === "chat" ? /^  GPT-6-Astra \| / : /^  ↗ /);
      expect([view, all[arrow + 1]]).toEqual([view, ""]);
      expect([view, all[arrow + 2]]).toEqual([view, expect.stringContaining("Done: booked Copa 14C.")]);
      handleFocusedKey({ type: "ctrl-o" }, state);
    }
    // Two sends apart in time keep one blank row between them, not two.
    const two = chatState();
    two.messages.push(wake("w"), sent("one"), at(sent("two"), 601_500), reply("q", false, 602_000));
    const all = plain(two);
    const first = all.findIndex(row => row.trim() === "one") + 1;
    expect(all.slice(first + 1, first + 3)).toEqual(["", expect.stringContaining("two")]);
  });

  test("his long message is a right-anchored bubble at most ~70% wide, each row's text flush to its right edge", () => {
    const state = chatState();
    const long = "can you move my gym session tomorrow to the evening, and if the TA hasn't answered about the PS8 extension by noon ping them again";
    state.messages.push(user(long), reply("On it.", true));
    const built = buildMessageLines(state, 100);
    const bubble = built.lineAnchors.flatMap((anchor, row) => anchor.segment === "user_content" ? [stripAnsi(built.lines[row]!)] : []);
    expect(bubble.length).toBeGreaterThan(1);
    const textStart = (row: string) => row.length - row.trimStart().length;
    // Every row ends its text at the same column (the bubble's padding inside its right edge),
    // so a shorter row starts further right: ragged left, flush right.
    expect(new Set(bubble.map(row => row.trimEnd().length)).size).toBe(1);
    expect(new Set(bubble.map(textStart)).size).toBeGreaterThan(1);
    // One background block: every row is the same width.
    expect(new Set(bubble.map(row => row.length)).size).toBe(1);
    expect(Math.min(...bubble.map(textStart))).toBeGreaterThanOrEqual(28);
    expect(bubble.map(row => row.trim()).join(" ")).toBe(long);
    // A short one stays a short bubble at the right.
    const short = chatState();
    short.messages.push(user("ok"));
    const shortRows = rows(short);
    expect(shortRows.at(-1)).toMatch(/ ok$/);
  });

  test("a dated divider leads each day's first visible message, as Discord's; the info line names the day", () => {
    const at = (daysAgo: number, minutes: number) => {
      const day = new Date();
      day.setHours(0, 0, 0, 0);
      day.setDate(day.getDate() - daysAgo);
      return day.getTime() + minutes * 60_000;
    };
    const said = (text: string, time: number): Message => ({ role: "user", text, metadata: { ...meta(time), endedAt: time, tokens: 0 } });
    const answered = (text: string, time: number, ownerReply?: boolean): Message => ({ role: "assistant", blocks: [{ type: "text", text }], metadata: { ...meta(time - 30_000), endedAt: time, ...(ownerReply === undefined ? {} : { ownerReply }) } });
    const quietWake = (time: number): Message => ({ role: "user", text: "[chrono wake: chrono:1] sweep", metadata: { ...meta(time), endedAt: time, tokens: 0, automation: { kind: "chrono_wake" } } });
    const state = chatState();
    state.messages.push(
      said("three days back", at(3, 600)), answered("reply three", at(3, 601), true),
      quietWake(at(2, 600)), answered("quiet two", at(2, 601), false),
      said("yesterday's question", at(1, 600)), answered("yesterday's answer", at(1, 601), true),
      said("today's question", 0), answered("today's answer", 0, true),
    );
    state.messages[6]!.metadata!.startedAt = state.messages[6]!.metadata!.endedAt = at(0, 0) + 5_000;
    state.messages[7]!.metadata!.startedAt = at(0, 0) + 6_000;
    state.messages[7]!.metadata!.endedAt = at(0, 0) + 7_000;
    const built = buildMessageLines(state, 100);
    const plain = built.lines.map(line => stripAnsi(line));
    const headers = plain.flatMap((row, index) => built.lineAnchors[index]!.segment === "day_separator" ? [row] : []);
    const weekday = new Date(at(3, 600)).toLocaleDateString("en-US", { weekday: "long" });
    // Always the full date, never Today or Yesterday: `December 11, 2026`.
    const fullDate = (time: number) => new Date(time).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
    expect(headers.map(row => row.replace(/─/g, "").trim())).toEqual([fullDate(at(3, 600)), fullDate(at(1, 600)), fullDate(at(0, 0))]);
    // A rule across the content width (two columns in from each edge), the date in its middle, a blank row on each side.
    const today = plain.findIndex(row => row.includes(fullDate(at(0, 0))));
    expect(plain[today]).toMatch(/^  ─+  [A-Z][a-z]+ \d{1,2}, \d{4}  ─+$/);
    expect(plain[today]!.length).toBe(98);
    const label = plain[today]!.indexOf(fullDate(at(0, 0)));
    expect(Math.abs(label - (100 - label - fullDate(at(0, 0)).length))).toBeLessThanOrEqual(1);
    // The date is dim; the rule dimmer still.
    const raw = built.lines[today]!;
    expect(raw).toContain(`${theme.dim}  ${fullDate(at(0, 0))}  ${theme.reset}`);
    expect(raw).toContain(`${theme.dim}${theme.muted}─`);
    expect([plain[today - 1]!.trim(), plain[today + 1]!.trim()]).toEqual(["", ""]);
    expect(plain[today + 2]).toContain("today's question");
    // The info line names the day as Discord's header does.
    expect(plain[plain.findIndex(row => row.includes("yesterday's answer")) + 1]).toMatch(/^  GPT-6-Astra \| 1m 0s \| Yesterday 10:01am$/);
    expect(plain[plain.findIndex(row => row.includes("reply three")) + 1]).toMatch(new RegExp(`^  GPT-6-Astra \\| 1m 0s \\| ${weekday} 10:01am$`));
    expect(plain[plain.findIndex(row => row.includes("today's answer")) + 1]).toMatch(/^  GPT-6-Astra \| \d+s \| 12:00am$/);

    // The messages view keeps its rows as they were.
    handleFocusedKey({ type: "ctrl-o" }, state);
    const messages = buildMessageLines(state, 100);
    expect(messages.lineAnchors.some(anchor => anchor.segment === "day_separator")).toBe(false);
    expect(messages.lines.some(line => stripAnsi(line).includes("yesterday 10:01am"))).toBe(true);
  });

  test("day rows stay right as older pages come in above and new messages below", () => {
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const t = (daysAgo: number, minutes: number) => { const d = new Date(today); d.setDate(d.getDate() - daysAgo); return d.getTime() + minutes * 1_000; };
    const turn = (text: string, at: number): Message[] => [
      { role: "user", text: `${text}?`, metadata: { ...meta(at), endedAt: at, tokens: 0 } },
      { role: "assistant", blocks: [{ type: "tool_call", toolCallId: `c-${text}`, toolName: "bash", input: { command: "ls" }, summary: "ls" }, { type: "tool_result", toolCallId: `c-${text}`, toolName: "bash", output: "ok", isError: false }], metadata: { ...meta(at + 1_000), endedAt: at + 1_500 } },
      { role: "assistant", blocks: [{ type: "text", text: `${text}.` }], metadata: { ...meta(at + 2_000), endedAt: at + 3_000, ownerReply: true } },
    ];
    const headers = (state: RenderState) => {
      const built = buildMessageLines(state, 100, { reuseArrays: true });
      return built.lines.flatMap((line, index) => built.lineAnchors[index]!.segment === "day_separator" ? [stripAnsi(line).replace(/─/g, "").trim()] : []);
    };
    const Today = formatDividerDate(t(0, 0));
    const Yesterday = formatDividerDate(t(1, 0));
    const state = chatState();
    state.messages.push(...turn("a", t(0, 5)), ...turn("b", t(0, 6)), ...turn("c", t(0, 7)));
    expect(headers(state)).toEqual([Today]);
    // An older page from the same day: still one Today, now at the top.
    state.messages.unshift(...turn("z", t(0, 1)), ...turn("y", t(0, 2)));
    expect(headers(state)).toEqual([Today]);
    // A page from yesterday above that.
    state.messages.unshift(...turn("x", t(1, 1)));
    expect(headers(state)).toEqual([Yesterday, Today]);
    // A new message below: no new row.
    state.messages.push(...turn("d", t(0, 9)));
    expect(headers(state)).toEqual([Yesterday, Today]);

    // A window that opens on quiet work: its first shown message (a sent one) is in the rows kept below a prepend.
    const quiet = chatState();
    const wakeAt = (at: number): Message => ({ role: "user", text: "[chrono wake: chrono:1] w", metadata: { ...meta(at), endedAt: at, tokens: 0, automation: { kind: "chrono_wake" } } });
    const sentAt = (text: string, at: number): Message => ({ role: "system", text, color: "muted", metadata: { ...meta(at), endedAt: at, kind: "sent_message", sent: { route: "terminal" } } } as Message);
    quiet.messages.push(
      wakeAt(t(0, 5)),
      { role: "assistant", blocks: [{ type: "text", text: "sweeping" }], metadata: { ...meta(t(0, 5)), endedAt: t(0, 6) } },
      sentAt("The grade is up.", t(0, 6)),
      { role: "assistant", blocks: [{ type: "text", text: "told him" }], metadata: { ...meta(t(0, 6)), endedAt: t(0, 7), ownerReply: false } },
      ...turn("e", t(0, 8)),
    );
    expect(headers(quiet)).toEqual([Today]);
    quiet.messages.unshift(...turn("v", t(0, 1)));
    expect(headers(quiet)).toEqual([Today]);
  });

  test("the chat's metadata row: model, time working, finish; a sent one from its turn's start", () => {
    const at = Date.parse("2026-12-09T13:17:00Z");
    const opts = { now: at + 60_000, timeZone: "America/Toronto" };
    const reply = { startedAt: at - 394_000, endedAt: at, model: "claude-opus-5-5", tokens: 9 };
    expect(renderChatMetadata(reply, opts).map(stripAnsi)).toEqual(["  Opus-5.5 | 6m 34s | 8:17am"]);
    // A turn chained after another: its own time, not the run's work timer.
    expect(renderChatMetadata({ ...reply, workTimerStartedAt: at - 900_000 }, opts).map(stripAnsi)).toEqual(["  Opus-5.5 | 6m 34s | 8:17am"]);
    const sentEntry = { startedAt: at, endedAt: at, model: "claude-opus-5-5", tokens: 0 };
    expect(renderChatMetadata(sentEntry, { ...opts, sent: { route: "terminal", workStartedAt: at - 125_000 } }).map(stripAnsi)).toEqual(["  Opus-5.5 | 2m 5s | 8:17am"]);
    expect(renderChatMetadata(sentEntry, { ...opts, sent: { route: "phone", workStartedAt: null } }).map(stripAnsi)).toEqual(["  Opus-5.5 | 8:17am | phone"]);
    // A push to his phone that failed: still in the chat, but not the plain terminal row.
    expect(renderChatMetadata(sentEntry, { ...opts, sent: { route: "chat", pushFailed: true, workStartedAt: null } }).map(stripAnsi)).toEqual(["  Opus-5.5 | 8:17am | phone failed"]);
    expect(renderChatMetadata(sentEntry, { ...opts, sent: { route: "chat", workStartedAt: null } }).map(stripAnsi)).toEqual(["  Opus-5.5 | 8:17am"]);
    expect(chatModelName("gpt-6-astra")).toBe("GPT-6-Astra");
  });

  test("the time on Working and a reply is how long he waited: from his message, through a restart, a join or a queue", () => {
    const S = Date.parse("2026-12-10T12:54:14Z");
    const R = S + 16_200;
    const prompt = { role: "user", text: "how long did that take", metadata: { ...meta(S), endedAt: S, tokens: 0 } } as Message;
    const partial = { role: "assistant", blocks: [{ type: "thinking", text: "checking" }], metadata: meta(S, { endedAt: S + 12_900, workTimerStartedAt: S }) } as Message;
    const restarted = { role: "system", text: "✗ Daemon restarted", color: "error", metadata: meta(S, { endedAt: S + 12_900, tokens: 0 }) } as Message;
    const replayed = { role: "assistant", blocks: [{ type: "text", text: "It took a while." }], metadata: meta(R, { endedAt: R + 90_100, workTimerStartedAt: R - 12_900, ownerReply: true }) } as Message;

    const live = chatState();
    live.messages.push(prompt, partial, restarted);
    live.pendingAI = createPendingAI(R, MODEL);
    live.pendingAI.metadata = { ...live.pendingAI.metadata!, workTimerStartedAt: R - 12_900 };
    const realNow = Date.now;
    Date.now = () => R + 5_000;
    try {
      expect(rows(live).at(-1)).toMatch(/^  . Working · 21s$/);
    } finally {
      Date.now = realNow;
    }

    const done = chatState();
    done.messages.push(prompt, partial, restarted, replayed);
    expect(rows(done).at(-1)).toStartWith("  GPT-6-Astra | 1m 46s | ");

    // Queued right behind another turn: the run's timer carries on, but the reply counts its own turn.
    const chained = chatState();
    const next = { ...prompt, text: "and the next one", metadata: { ...prompt.metadata!, startedAt: R, endedAt: R } } as Message;
    chained.messages.push(prompt, reply("first", true, S), next, { ...replayed, metadata: { ...replayed.metadata!, endedAt: R + 4_000 } } as Message);
    expect(rows(chained).at(-1)).toStartWith("  GPT-6-Astra | 4s | ");

    // He joined a quiet turn 18s in: Working, a message it sends him and its reply count from his message.
    const T = S;
    const quietWake = { ...wake("mail sweep"), metadata: { ...meta(T), endedAt: T, tokens: 0, automation: { kind: "chrono_wake" as const } } } as Message;
    const his = { ...prompt, text: "anything urgent?", metadata: { ...prompt.metadata!, startedAt: T + 18_000, endedAt: T + 18_000 } } as Message;
    const work = { role: "assistant", blocks: [{ type: "text", text: "sweeping" }], metadata: meta(T, { endedAt: T + 20_000, workTimerStartedAt: T }) } as Message;
    const sentToHim = { role: "system", text: "Nothing urgent.", color: "muted", metadata: { ...meta(T + 25_000), endedAt: T + 25_000, kind: "sent_message", sent: { route: "terminal" } } } as Message;
    const joined = chatState();
    joined.messages.push(at(user("previous question"), T - 60_000), reply("legacy reply", undefined, T - 60_000), quietWake, his);
    joined.pendingAI = createPendingAI(T, MODEL);
    Date.now = () => T + 27_000;
    try {
      expect(rows(joined).at(-1)).toMatch(/^  . Working · 9s$/);
      joined.messages.push(work, sentToHim);
      expect(rows(joined).at(-1)).toMatch(/^  . Working · 9s$/);
    } finally {
      Date.now = realNow;
    }
    expect(rows(joined).some(row => row.startsWith("  GPT-6-Astra | 7s | "))).toBe(true);
    const answered = chatState();
    answered.messages.push(quietWake, his, work, { ...replayed, metadata: { ...meta(T, { endedAt: T + 27_000, workTimerStartedAt: T }), ownerReply: true } } as Message);
    expect(rows(answered).at(-1)).toStartWith("  GPT-6-Astra | 9s | ");
  });

  test("a replay counts from the interrupted prompt even when older turns have no reply stamps", () => {
    const start = Date.parse("2026-12-15T23:17:57Z");
    const old = start - 11 * 86_400_000;
    const replay = start + 251_000;
    setSystemTime(replay + 1_000);
    const state = chatState();
    state.messages.push(
      at(user("old question"), old), reply("legacy reply", undefined, old),
      at(user("new question"), start), reply("checking", undefined, start),
      at(sent("I'll check"), start + 25_000),
      at(user("one more detail"), start + 40_000),
      { role: "system", text: "✗ Daemon restarted", color: "error", metadata: meta(start, { endedAt: replay - 1_000 }) },
    );
    state.pendingAI = createPendingAI(replay, MODEL);
    state.pendingAI.metadata = { ...state.pendingAI.metadata!, workTimerStartedAt: start + 1_000 };
    expect(rows(state).at(-1)).toMatch(/^  . Working · 4m 12s$/);

    state.pendingAI = null;
    state.messages.push(reply("done", true, replay));
    expect(rows(state).at(-1)).toStartWith("  GPT-6-Astra | 4m 13s | ");
  });

  test("a narrow chat metadata row drops the model, then the time working, before the clock", () => {
    const at = Date.parse("2026-12-09T13:17:00Z");
    const opts = { now: at + 60_000, timeZone: "America/Toronto" };
    const reply = { startedAt: at - 394_000, endedAt: at, model: "claude-opus-5-5", tokens: 9 };
    const row = (width: number, extra = {}) => renderChatMetadata(reply, { ...opts, width, ...extra }).map(stripAnsi)[0];
    expect(row(28)).toBe("  Opus-5.5 | 6m 34s | 8:17am");
    expect(row(27)).toBe("  6m 34s | 8:17am");
    expect(row(17)).toBe("  6m 34s | 8:17am");
    expect(row(16)).toBe("  8:17am");
    const sentEntry = { startedAt: at, endedAt: at, model: "claude-opus-5-5", tokens: 0 };
    const sent = (width: number) => renderChatMetadata(sentEntry, { ...opts, width, sent: { route: "phone", workStartedAt: at - 125_000 } }).map(stripAnsi)[0];
    expect(sent(35)).toBe("  Opus-5.5 | 2m 5s | 8:17am | phone");
    expect(sent(34)).toBe("  2m 5s | 8:17am | phone");
    expect(sent(23)).toBe("  8:17am | phone");
  });

  test("a reply split across assistant entries reads its finish times in linear work", () => {
    const state = chatState();
    const count = 120;
    let reads = 0;
    state.messages.push(user("start"));
    for (let i = 0; i < count; i++) {
      const fragment = reply("part " + i, true);
      fragment.metadata = { ...fragment.metadata!, get endedAt() { reads++; return 2_000 + i; } };
      state.messages.push(fragment);
    }
    expect(shows(state, "part 119")).toBe(true);
    expect(reads).toBeLessThan(15 * count);
  });

  test("a sent message's turn starts at its first work, or at the prompt when none is in", () => {
    const messages: Message[] = [
      user("x"),
      reply("a", undefined, 5_000),
      reply("b", undefined, 3_000),
      sent("s"),
    ];
    expect(sentWorkStartedAt(messages, 3)).toBe(3_000);
    expect(sentWorkStartedAt([user("x"), sent("s")], 1)).toBe(500);
  });

  test("sent updates during a long turn do not reread every earlier work fragment", () => {
    const state = chatState();
    const count = 100;
    let starts = 0;
    let stamps = 0;
    state.messages.push(user("watch this"));
    for (let i = 0; i < count; i++) {
      const time = 500 + i * 8 * 60_000;
      const fragment = reply("", undefined, time);
      fragment.metadata = {
        ...fragment.metadata!,
        get startedAt() { starts++; return time; },
        get ownerReply() { stamps++; return undefined; },
      };
      state.messages.push(fragment, at(sent("update " + i), time + 5_000));
    }
    expect(shows(state, "update 99")).toBe(true);
    expect(stamps).toBeLessThan(15 * count);
    expect(starts).toBeLessThan(20 * count);
  });

  test("a new run, a stored start and a reply stamp change which prompts still wait", () => {
    const waitingSince = ownerWaitReader([
      at(user("earlier"), 1_000), at(user("later"), 2_000), sent("working"),
      reply("partial", undefined, 2_000), sent("update"), reply("finished", true, 4_000),
    ]);
    expect(waitingSince(2)).toBe(1_000);
    expect(waitingSince(3, 2_000)).toBe(2_000);
    expect(waitingSince(4, 4_000)).toBe(2_000);
    expect(waitingSince(5)).toBe(2_000);
    expect(waitingSince(6)).toBeNull();
    expect(waitingSince(1)).toBe(1_000);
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

describe("switching views keeps the place", () => {
  /** Owner exchanges with long quiet runs of work between them. */
  function longDay(): RenderState {
    const state = chatState();
    for (let block = 1; block <= 4; block++) {
      state.messages.push(user(`owner message #${block}`), reply(`answer #${block}`, true));
      for (let quiet = 1; quiet <= 6; quiet++) {
        state.messages.push(wake(`quiet b${block} q${quiet}`), {
          role: "assistant",
          blocks: [
            { type: "text", text: `Checking ${quiet}` },
            { type: "tool_call", toolCallId: `t${block}-${quiet}`, toolName: "bash", input: { command: "true" }, summary: "true" },
            { type: "tool_result", toolCallId: `t${block}-${quiet}`, toolName: "bash", output: "ok", isError: false },
            { type: "text", text: `quiet result for quiet b${block} q${quiet}` },
          ],
          metadata: meta(1_000, { ownerReply: false }),
        });
      }
    }
    state.messages.push(user("owner message #5"), reply("answer #5", true));
    state.layout.messageAreaHeight = 10;
    return state;
  }
  const lines = (state: RenderState) => buildMessageLines(state, 100).lines.map(line => stripAnsi(line).trimEnd());
  /** Scroll so the first row showing `text` is the top row. */
  function topAt(state: RenderState, text: string): void {
    const all = lines(state);
    state.layout.totalLines = all.length;
    const row = all.findIndex(line => line.includes(text));
    state.scrollOffset = all.length - state.layout.messageAreaHeight - row;
  }
  function topRow(state: RenderState): string {
    const all = lines(state);
    const start = Math.max(0, all.length - state.layout.messageAreaHeight - state.scrollOffset);
    return all.slice(start).find(line => line.trim() !== "") ?? "";
  }

  test("leaving the work view from inside quiet work opens the chat at the next message it shows", () => {
    const state = longDay();
    handleFocusedKey({ type: "ctrl-i" }, state);
    topAt(state, "quiet result for quiet b2 q3");
    state.historyCursor = { row: lines(state).findIndex(line => line.includes("quiet result for quiet b2 q3")), col: 0 };
    handleFocusedKey({ type: "ctrl-i" }, state);
    expect(chatViewActive(state)).toBe(true);
    expect(topRow(state)).toContain("owner message #3");
    // The cursor too: on the message, or the blank row that leads it.
    expect(lines(state).slice(state.historyCursor.row, state.historyCursor.row + 2).join("\n")).toContain("owner message #3");

    // Ctrl+O from the work view folds back the same way.
    handleFocusedKey({ type: "ctrl-i" }, state);
    layOutFoldedWork(state);
    topAt(state, "quiet result for quiet b3 q5");
    handleFocusedKey({ type: "ctrl-o" }, state);
    layOutFoldedWork(state);
    expect(chatViewActive(state)).toBe(true);
    expect(topRow(state)).toContain("owner message #4");
  });
});

describe("switching views with the cursor on screen", () => {
  test("from the bottom of the chat the cursor's row stays where it is on screen, and coming back lands on the same place", () => {
    const state = chatState();
    for (let block = 1; block <= 4; block++) {
      state.messages.push(user(`owner message #${block}`), reply(`answer #${block}`, true));
      for (let quiet = 1; quiet <= 3; quiet++) state.messages.push(wake(`quiet b${block} q${quiet}`), reply(`quiet result b${block} q${quiet}`, false));
    }
    state.layout.messageAreaHeight = 12;
    const all = () => buildMessageLines(state, 100).lines.map(line => stripAnsi(line).trimEnd());
    const viewStart = () => Math.max(0, all().length - state.layout.messageAreaHeight - state.scrollOffset);
    state.layout.totalLines = all().length;
    focusHistory(state);
    state.vim.mode = "normal";
    // At the bottom, the cursor a few rows up on his message #4.
    state.historyCursor = { row: all().findIndex(line => line.includes("owner message #4")), col: 0 };
    const screenRow = state.historyCursor.row - viewStart();
    expect(screenRow).toBeGreaterThanOrEqual(0);

    handleFocusedKey({ type: "ctrl-i" }, state);
    expect(all()[state.historyCursor.row]).toContain("owner message #4");
    expect(state.historyCursor.row - viewStart()).toBe(screenRow);

    handleFocusedKey({ type: "ctrl-i" }, state);
    expect(chatViewActive(state)).toBe(true);
    expect(all()[state.historyCursor.row]).toContain("owner message #4");
    expect(state.historyCursor.row - viewStart()).toBe(screenRow);
  });
});

describe("a reply lands where he reads it", () => {
  function place(state: RenderState, previousScrollOffset: number) {
    const { lines, lineAnchors, messageBounds } = buildMessageLines(state, 100);
    const update = applyChatConversationScroll(state, lineAnchors, messageBounds, lines.length, 10, previousScrollOffset);
    return { lines: lines.map(line => stripAnsi(line).trim()), top: update.topAnchorRow };
  }
  const longReply = () => reply(Array.from({ length: 30 }, (_, i) => `Line ${i + 1} of the plan.`).join("\n\n"), true, 5_000);

  test("one taller than the pane opens at its first row when he was at the bottom", () => {
    const state = chatState();
    state.messages.push(user("hi"), reply("hello", true));
    expect(place(state, 0).top).toBeNull();
    state.messages.push(user("plan my week"), longReply());
    const landed = place(state, 0);
    expect(landed.top).not.toBeNull();
    expect(landed.lines[landed.top!]).toBe("Line 1 of the plan.");

    // The same reply rebuilt from a history snapshot is not a new one.
    state.messages[3] = longReply();
    state.scrollOffset = 0;
    expect(place(state, 0).top).toBeNull();
  });

  const longSend = () => at(sent(Array.from({ length: 30 }, (_, i) => `Step ${i + 1} of the plan.`).join("\n\n")), 5_000);

  test("a sent message taller than the pane opens at its first row too, while its turn still runs and after", () => {
    const state = chatState();
    state.messages.push(user("hi"), sent("hello"), reply("work log", false));
    expect(place(state, 0).top).toBeNull();
    // The turn sends it and goes on (its work hidden behind Working).
    state.messages.push(user("plan my week"), longSend());
    state.pendingAI = createPendingAI(6_000, MODEL);
    state.pendingAI.blocks.push({ type: "text", text: "Sent it; noting the plan." });
    const live = place(state, 0);
    expect(live.top).not.toBeNull();
    expect(live.lines[live.top!]).toBe("Step 1 of the plan.");
    // It stays there for the rest of the turn and once the turn ends.
    const still = place(state, state.scrollOffset);
    expect(still.lines[still.top!]).toBe("Step 1 of the plan.");
    state.pendingAI = null;
    state.messages.push(reply("Sent it; noting the plan.", false, 6_000));
    const ended = place(state, state.scrollOffset);
    expect(ended.lines[ended.top!]).toBe("Step 1 of the plan.");
  });

  test("one that fits follows the bottom; scrolled up, nothing moves", () => {
    const state = chatState();
    state.messages.push(user("hi"), reply("hello", true));
    place(state, 0);
    state.messages.push(user("and tomorrow?"), reply("Nothing tomorrow.", true, 5_000));
    expect(place(state, 0).top).toBeNull();
    expect(state.scrollOffset).toBe(0);

    state.scrollOffset = 3;
    state.messages.push(user("plan my week"), longReply());
    expect(place(state, 3).top).toBeNull();
  });
});

describe("on screen", () => {
  function screenOf(state: RenderState): string[] {
    let out = "";
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stdout.write;
    try {
      invalidateFrame(state);
      render(state);
    } finally {
      process.stdout.write = write as typeof process.stdout.write;
    }
    const screen = new TerminalScreen(state.rows, state.cols);
    screen.feed(out);
    return screen.plainRows().map(row => row.trimEnd());
  }

  test("a cold-switch picture paints only for the current request and never installs history", () => {
    const state = chatState();
    const convId = state.convId!;
    state.conversationLoading = { convId, startedAt: Date.now() };
    state.conversationOpenRequest = { convId, reqId: "new" };
    const event = {
      type: "chat_preview" as const, convId, reqId: "new", hasOlderHistory: true,
      entries: [{ type: "user" as const, text: "visible before the full page" }],
    };
    expect(acceptChatPreview(state, { ...event, reqId: "old" })).toBe(false);
    expect(acceptChatPreview(state, { ...event, convId: "elsewhere" })).toBe(false);
    expect(acceptChatPreview(state, event)).toBe(true);
    const picture = currentChatPreview(state)!;
    expect(screenOf(picture).join("\n")).toContain("visible before the full page");
    expect(picture.conversationScroll).not.toBe(state.conversationScroll);
    expect(state.messages).toHaveLength(0);
    expect(state.historyHasOlder).toBe(false);
    expect(state.conversationLoading).not.toBeNull();
    state.showTurnWork = true;
    expect(currentChatPreview(state)).toBeNull();
    state.showTurnWork = false;
    state.conversationOpenRequest = { convId, reqId: "reopened" };
    expect(currentChatPreview(state)).toBeNull();
    state.conversationLoading = null;
    expect(acceptChatPreview(state, { ...event, reqId: "reopened" })).toBe(false);
  });

  test("a repeated preview and the matching real Chat page leave unchanged terminal rows alone", () => {
    const state = chatState();
    const convId = state.convId!;
    state.conversationLoading = { convId, startedAt: Date.now() };
    state.conversationOpenRequest = { convId, reqId: "open" };
    const entries = [{ type: "user" as const, text: "keep this row on screen" }];
    expect(acceptChatPreview(state, { type: "chat_preview", convId, reqId: "open", entries, hasOlderHistory: false })).toBe(true);
    let output = "";
    const write = process.stdout.write;
    process.stdout.write = ((chunk: string | Uint8Array) => { output += chunk; return true; }) as typeof write;
    try {
      render(currentChatPreview(state)!, state);
      expect(output).toContain("keep this row on screen");
      output = "";
      render(currentChatPreview(state)!, state);
      state.conversationLoading = null;
      pushDisplayEntries(state, entries);
      render(state);
      expect(output).not.toContain("keep this row on screen");
      expect(state.historyLines.join(" ")).toContain("keep this row on screen");
    } finally {
      process.stdout.write = write;
    }
  });

  test("a short chat starts at the top, as in the messages view", () => {
    const state = chatState();
    state.cols = 80;
    state.rows = 30;
    state.sidebar.open = false;
    state.messages.push(user("hi"), reply("hello", true));
    const rowsOnScreen = screenOf(state);
    const separator = rowsOnScreen.findIndex((row, index) => index > 2 && /^─{20,}/.test(row));
    const hello = rowsOnScreen.findIndex(row => row.includes("hello"));
    // The exchange (and its day row) sits under the header, the empty rows below it.
    expect(hello).toBeGreaterThan(0);
    expect(hello).toBeLessThan(10);
    expect(rowsOnScreen.slice(hello + 2, separator).every(row => row === "")).toBe(true);

    // The messages view keeps it at the top too.
    state.showAllMessages = true;
    const messages = screenOf(state);
    expect(messages.findIndex(row => row.includes("hello"))).toBeLessThan(10);

    // While older pages are still to come in, a short window sits above the composer.
    state.showAllMessages = false;
    state.historyHasOlder = true;
    const loading = screenOf(state);
    const loadingSeparator = loading.findIndex((row, index) => index > 2 && /^─{20,}/.test(row));
    expect(loading.findIndex(row => row.includes("hello"))).toBe(loadingSeparator - 2);
  });

  test("scrolled up, the new-message count sits on the line above the prompt and covers no text", () => {
    const state = chatState();
    state.cols = 80;
    state.rows = 20;
    state.sidebar.open = false;
    for (let i = 0; i < 12; i++) state.messages.push(user(`question ${i}`), reply(`answer ${i}`, true));
    screenOf(state);
    state.scrollOffset = 6;
    const before = screenOf(state);
    noteChatMessageBelow(state, { summary: { id: state.convId!, ownerChat: true }, ownerMessage: true });
    const shown = screenOf(state);
    const line = shown.findIndex(row => row.includes("new message"));
    expect(shown[line]).toMatch(/^─+ ↓ 1 new message ─+$/);
    expect(shown[line]).toHaveLength(80);
    expect(before[line]).toBe("─".repeat(80));
    expect(shown.toSpliced(line, 1)).toEqual(before.toSpliced(line, 1));
  });

  test("the new-chat screen's sidebar keeps the chat view's streaming dots and unread counts", () => {
    const state = chatState();
    state.cols = 100;
    state.rows = 20;
    state.sidebar.open = true;
    const base = state.sidebar.conversations[0]!;
    state.sidebar.conversations.push(
      { ...base, id: "conv-busy", title: "Busy", streaming: true, sortOrder: 1 },
      { ...base, id: "conv-unread", title: "Unread", unread: true, unreadCount: 2, sortOrder: 2 },
    );
    const sidebarRow = (screen: string[], title: string) => screen.find(row => row.includes(title))!.split("│")[0]!;

    const chat = screenOf(state);
    expect(sidebarRow(chat, "Busy")).toContain("◉");
    expect(sidebarRow(chat, "Unread")).not.toContain("◉");
    expect(sidebarRow(chat, "Unread")).toContain("2");

    // Ctrl+P: no conversation is open, and the one he starts opens as a chat.
    resetDraftConversationState(state);
    expect(state.convId).toBeNull();
    const draft = screenOf(state);
    expect(sidebarRow(draft, "Busy")).toContain("◉");
    expect(sidebarRow(draft, "Unread")).not.toContain("◉");
    expect(sidebarRow(draft, "Unread")).toContain("2");

    // With the messages view chosen (Ctrl+O, a saved preference) the unread dots come back.
    state.showAllMessages = true;
    const messages = screenOf(state);
    expect(sidebarRow(messages, "Busy")).toContain("◉");
    expect(sidebarRow(messages, "Unread")).toContain("◉");

    // Without chats from the daemon the new-chat screen keeps the dots.
    state.showAllMessages = false;
    for (const conv of state.sidebar.conversations) delete conv.ownerChat;
    expect(sidebarRow(screenOf(state), "Unread")).toContain("◉");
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

describe("sending while a turn runs", () => {
  function running(): RenderState {
    const state = chatState();
    state.messages.push(user("hi"), reply("hello", true), at(user("and the flights?"), Date.now() - 3_000));
    state.pendingAI = createPendingAI(Date.now() - 3_000, MODEL);
    return state;
  }

  test.each(["chat", "messages", "work"])("a scheduled reply keeps the picked excerpt across a queue snapshot in %s", view => {
    const state = chatState();
    state.showTurnWork = view === "messages";
    state.showToolOutput = view === "work";
    const quote = { id: "asked", author: "agent" as const, excerpt: "which photo?", at: 5 };
    const entry = { id: "queued", convId: state.convId!, createdAt: 9, text: "this one", timing: "message-end" as const,
      source: "global-idle" as const, replyTo: quote.id };
    state.queuedMessages = [{ ...entry, optimistic: true, replyQuote: quote }];
    const show = () => {
      const lines = rows(state);
      expect(lines.some(row => row.includes("▎ which photo?"))).toBe(true);
      expect(lines.some(row => row.includes("this one"))).toBe(true);
    };
    show();
    const snapshot = (row: typeof entry) => handleEvent({ type: "queue_updated", messages: [row] }, state, {} as DaemonActions);
    snapshot(entry);
    snapshot({ ...entry, text: "no, this one" });
    show();
    snapshot({ ...entry, replyTo: "different" });
    expect(shows(state, "which photo?")).toBe(false);
    expect(shows(state, "(earlier message)")).toBe(true);
    snapshot({ ...entry, convId: "other" });
    expect(state.queuedMessages[0].replyQuote).toBeUndefined();
  });

  test("the chat shows his message as sent at once: no queue row, no timing, no automated entries", () => {
    const state = running();
    openQueuePrompt(state, "book the Copa one");
    state.queuePrompt!.fromChat = true;
    const result = confirmQueueMessage(state);
    expect(result).toMatchObject({ action: "queue", timing: "steer" });
    state.queuedMessages.push({ id: "auto", convId: state.convId!, text: "[notification] Gmail · new mail", timing: "next-turn", source: "daemon", createdAt: 1, automation: { kind: "external_notification" } });
    const chat = rows(state);
    expect(chat.at(-2)).toContain("book the Copa one");
    expect(chat.at(-1)).toMatch(/^  . Working · \ds$/);
    expect(chat.some(row => row.includes("queued"))).toBe(false);
    expect(chat.some(row => row.includes("Gmail"))).toBe(false);

    // Ctrl+O: the queue as it was, with its timing.
    handleFocusedKey({ type: "ctrl-o" }, state);
    expect(rows(state).some(row => /queued: (steer|next turn)/.test(row))).toBe(true);
  });

  test("his own Discord message relayed by a queued notification stays out of the chat, as it does once delivered", () => {
    const state = running();
    const relay = "[notification] Discord/paramount · DM\nYeyito [ch:1]\n\n→ Yeyito <@3> [owner]:\ncheck the bench\n[msg:5]\n\nAction: answer on Discord.";
    state.queuedMessages.push({ id: "relay", convId: state.convId!, text: relay, timing: "next-turn", source: "daemon", createdAt: 1, automation: { kind: "external_notification" } });
    const chat = rows(state);
    expect(chat.some(row => row.includes("check the bench"))).toBe(false);
    expect(chat.some(row => row.includes("Discord"))).toBe(false);
  });

  test("a steer waiting for the tool boundary is a sent bubble above the Working row, and stays put once delivered", () => {
    // Compare both layouts at the same Working spinner frame.
    setSystemTime(new Date());
    // Claude Code takes his message at the next tool boundary: until then it waits in the queue.
    const state = chatState();
    state.provider = "anthropic";
    const turnStart = Date.now() - 8_000;
    state.messages.push(user("hi"), reply("hello", true), user("what happened in the review?"));
    state.pendingAI = createPendingAI(turnStart, MODEL);
    state.pendingAI.blocks.push({ type: "text", text: "Looking." }, { type: "tool_call", toolCallId: "t1", toolName: "bash", input: { command: "sleep 30" }, summary: "sleep 30" });
    openQueuePrompt(state, "like did it work?");
    state.queuePrompt!.fromChat = true;
    confirmQueueMessage(state);

    const waiting = buildMessageLines(state, 100);
    const plain = waiting.lines.map(line => stripAnsi(line).trimEnd());
    const bubble = plain.findIndex(row => row.endsWith("like did it work?"));
    const working = plain.findIndex(row => /^  . Working/.test(row));
    expect(bubble).toBeGreaterThan(plain.findIndex(row => row.endsWith("what happened in the review?")));
    expect(bubble).toBeLessThan(working);
    // Drawn like a delivered bubble: not dimmed, and nothing re-wraps it dim.
    expect(waiting.lines[bubble]).toBe(buildMessageLines(withDelivered(), 100).lines[bubble]);
    expect(waiting.lineAnchors[bubble]).toMatchObject({ segment: "user_content" });
    expect(waiting.lineAnchors[bubble]!.muted).toBeUndefined();

    // Delivered at the tool boundary: the round commits, his message follows it, the turn goes on.
    function withDelivered(): RenderState {
      const delivered = chatState();
      delivered.provider = "anthropic";
      delivered.messages.push(user("hi"), reply("hello", true), user("what happened in the review?"), {
        role: "assistant",
        blocks: [
          { type: "text", text: "Looking." },
          { type: "tool_call", toolCallId: "t1", toolName: "bash", input: { command: "sleep 30" }, summary: "sleep 30" },
          { type: "tool_result", toolCallId: "t1", toolName: "bash", output: "done", isError: false },
        ],
        metadata: meta(turnStart),
      }, { ...user("like did it work?"), metadata: { ...meta(Date.now()), endedAt: Date.now(), tokens: 0 } } as Message);
      delivered.pendingAI = createPendingAI(turnStart, MODEL);
      return delivered;
    }
    const after = withDelivered();
    expect(rows(after)).toEqual(rows(state));

    // Ctrl+O keeps the queue row with its timing, below the live turn.
    handleFocusedKey({ type: "ctrl-o" }, state);
    const messagesView = rows(state);
    expect(messagesView.some(row => row.includes("queued: next turn"))).toBe(true);
  });

  test("a message sent mid-turn while the link is down says sending… until the daemon has it", () => {
    const state = running();
    state.daemonLinkDown = true;
    openQueuePrompt(state, "and the Copa one?");
    state.queuePrompt!.fromChat = true;
    const queued = confirmQueueMessage(state);
    if (queued.action !== "queue") throw new Error("not queued");
    let shown = rows(state);
    expect(shown[shown.findIndex(row => row.endsWith("and the Copa one?")) + 1]).toMatch(/^\s+sending…$/);

    // The link is back and the daemon's snapshot has it: delivered, no mark.
    state.daemonLinkDown = false;
    shown = rows(state);
    expect(shown.some(row => row.endsWith("sending…"))).toBe(false);
  });

  test("a message the agent sends mid-turn sits in time order above the Working row, and stays there", () => {
    const state = running();
    state.pendingAI!.blocks.push(
      { type: "text", text: "Checking." },
      { type: "tool_call", toolCallId: "s1", toolName: "send_user_message", input: { message: "Heads up: the dentist moved to 3pm." }, summary: "" },
    );
    const sentAt = Date.now();
    handleSystemMessage({ type: "system_message", convId: state.convId!, text: "Heads up: the dentist moved to 3pm.", color: "muted", metadata: { ...meta(sentAt), endedAt: sentAt, kind: "sent_message", sent: { route: "terminal" } } }, state);
    handleToolResult({ type: "tool_result", convId: state.convId!, toolCallId: "s1", toolName: "send_user_message", output: "Sent.", isError: false }, state);
    const order = (texts: string[]) => {
      const shown = rows(state);
      return texts.map(text => shown.findIndex(row => text === "Working" ? /^  . Working/.test(row) : row.includes(text)));
    };
    let [heads, working] = order(["Heads up", "Working"]);
    expect(heads).toBeGreaterThan(-1);
    expect(heads).toBeLessThan(working);

    // He answers after it: his bubble goes below the agent's message, Working stays last.
    openQueuePrompt(state, "ok thanks");
    state.queuePrompt!.fromChat = true;
    const queued = confirmQueueMessage(state);
    if (queued.action !== "queue") throw new Error("not queued");
    let thanks: number;
    [heads, thanks, working] = order(["Heads up", "ok thanks", "Working"]);
    expect(heads).toBeLessThan(thanks);
    expect(thanks).toBeLessThan(working);

    // Delivered, then the reply: the same order.
    handleUserMessage({ type: "user_message", convId: state.convId!, text: "ok thanks", queueId: queued.queueId, startedAt: Date.now() }, state);
    [heads, thanks, working] = order(["Heads up", "ok thanks", "Working"]);
    expect(heads).toBeLessThan(thanks);
    expect(thanks).toBeLessThan(working);
    handleMessageComplete({ type: "message_complete", convId: state.convId!, blocks: [
      { type: "text", text: "Checking." },
      { type: "tool_call", toolCallId: "s1", toolName: "send_user_message", input: {}, summary: "" },
      { type: "tool_result", toolCallId: "s1", toolName: "send_user_message", output: "Sent.", isError: false },
      { type: "text", text: "Done: moved it." },
    ], endedAt: Date.now(), tokens: 5, ownerReply: true } as never, state);
    const [h, t, done] = order(["Heads up", "ok thanks", "Done: moved it."]);
    expect(h).toBeLessThan(t);
    expect(t).toBeLessThan(done);
  });

  test.each(["empty", "empty caption", "new photo", "new reply", "offscreen"])("a refused queued chat restores the whole reply only to its empty prompt (%s)", mode => {
    const state = running();
    const convId = state.convId!;
    const image = { mediaType: "image/png" as const, base64: "Zg==", sizeBytes: 1 };
    const other = { ...image, base64: "Yg==" };
    const quote = { id: "k2n4d", author: "agent" as const, excerpt: "which picture?", at: 10 };
    const reply = { convId, quote };
    state.replyTarget = reply;
    state.pendingImages = [image];
    state.inputBuffer = mode === "empty caption" ? "" : "the original";
    openQueuePrompt(state, state.inputBuffer);
    state.queuePrompt!.fromChat = true;
    const result = confirmQueueMessage(state);
    if (result.action !== "queue") throw new Error("not queued");
    const newer = { convId, quote: { ...quote, id: "k2n4e" } };
    if (mode === "new photo") state.pendingImages.push(other);
    if (mode === "new reply") state.replyTarget = newer;
    if (mode === "offscreen") state.convId = "elsewhere";
    expect(settleRejectedQueueRequest(state, queueRequestId(result.queueId), "queue full")).toBe("chat");
    if (mode === "offscreen") {
      expect(state.inputBuffer).toBe("");
      expect(state.pendingImages).toEqual([]);
      expect(state.replyTarget).toBeNull();
      state.convId = convId;
      restoreFailedSends(state, convId);
    }
    if (mode === "new photo" || mode === "new reply") {
      expect(state.inputBuffer).toBe("");
      expect(state.pendingImages).toEqual(mode === "new photo" ? [other] : []);
      if (mode === "new reply") expect(state.replyTarget).toEqual(newer);
      else expect(state.replyTarget).toBeNull();
    } else {
      expect(state.inputBuffer).toBe(mode === "empty caption" ? "" : "the original");
      expect(state.pendingImages).toEqual([image]);
      expect(state.replyTarget).toEqual(reply);
    }
    expect(state.failedSends).toHaveLength(1);
  });

  test("losing admission twice retains the original chat send", () => {
    const state = chatState();
    const at = Date.now();
    const echo: UserMessage = { role: "user", text: "keep this", metadata: { ...meta(at), endedAt: at, tokens: 0 } };
    state.messages.push(echo);
    state.pendingAI = createPendingAI(at, MODEL);
    trackDirectSend(state, state.convId!, echo);
    expect(settleRejectedDirectSend(state, { queueMessage() {} }, turnRequestId(at, 1), "Already streaming")).toBe("queued");
    const id = state.queuedMessages[0].id!;
    expect(settleRejectedQueueRequest(state, queueRequestId(id), "queue full")).toBe("chat");
    expect(state.inputBuffer).toBe("keep this");
    expect(state.failedSends).toHaveLength(1);
  });

  test("a refused message stays where he sent it, marked, and goes back to an empty prompt", () => {
    const state = running();
    openQueuePrompt(state, "book the Copa one");
    state.queuePrompt!.fromChat = true;
    const result = confirmQueueMessage(state);
    if (result.action !== "queue") throw new Error("not queued");
    expect(settleRejectedQueueRequest(state, queueRequestId(result.queueId), "queue full")).toBe("chat");
    expect(state.queuedMessages).toEqual([]);
    expect(state.inputBuffer).toBe("book the Copa one");
    let chat = rows(state);
    let bubble = chat.findIndex(row => row.includes("book the Copa one"));
    expect(chat[bubble + 1]?.trim()).toBe("✗ not delivered: queue full");
    // Above the Working row, after what he sent before.
    expect(bubble).toBeGreaterThan(chat.findIndex(row => row.includes("and the flights?")));
    expect(chat.at(-1)).toMatch(/^  . Working · \ds$/);

    // The reply lands after it, and a history snapshot keeps it there.
    state.messages.push(reply("Flights are booked.", true, state.pendingAI!.metadata!.startedAt));
    (state.messages.at(-1)!.metadata as MessageMetadata).endedAt = Date.now() + 5_000;
    state.pendingAI = null;
    const canonical = state.messages.filter(message => message.role !== "system");
    state.messages = canonical;
    restoreFailedSends(state, state.convId!);
    chat = rows(state);
    bubble = chat.findIndex(row => row.includes("book the Copa one"));
    expect(bubble).toBeGreaterThan(chat.findIndex(row => row.includes("and the flights?")));
    expect(bubble).toBeLessThan(chat.findIndex(row => row.includes("Flights are booked.")));

    // His next send, idle this time, clears it; a voice or typed send goes through the same step.
    state.inputBuffer = "";
    noteOwnerSend(state, state.convId);
    expect(state.failedSends).toEqual([]);
    expect(shows(state, "book the Copa one")).toBe(false);
  });

  test.each(["here", "offscreen queue"])("a later send keeps a refused Chat reply available for recall (%s)", mode => {
    const state = chatState();
    const convId = state.convId!;
    const quote = { id: "prior", author: "agent" as const, excerpt: "a question", at: 123 };
    const echo: UserMessage = { role: "user", text: "my answer", metadata: { ...meta(1000), replyTo: quote } };
    state.inputBuffer = "something else";
    if (mode === "here") {
      trackDirectSend(state, convId, echo);
      expect(settleRejectedDirectSend(state, {}, turnRequestId(1000, 1), "refused")).toBe("chat");
    } else {
      state.convId = "other";
      state.queuedMessages.push({ id: "q1", convId, optimistic: true, fromChat: true, text: echo.text,
        replyQuote: quote, replyTo: quote.id, timing: "message-end", source: "daemon" });
      expect(settleRejectedQueueRequest(state, queueRequestId("q1"), "refused")).toBe("chat");
      state.convId = convId;
      restoreFailedSends(state, convId);
    }
    expect(state.inputBuffer).toBe("something else");
    expect(rows(state).some(line => line.includes("not delivered"))).toBe(true);
    noteOwnerSend(state, convId);
    expect(state.failedSends).toEqual([]);
    expect([...state.keptDrafts]).toEqual([[expect.objectContaining({ text: echo.text,
      metadata: expect.objectContaining({ replyTo: quote }) }), convId]]);
  });

  test("a refused send while idle is the same bubble, in place, not a red line under the reply", () => {
    const state = chatState();
    state.messages.push(user("hi"), reply("hello", true));
    const startedAt = Date.now();
    const echo: UserMessage = { role: "user", text: "book the Copa one", metadata: { ...meta(startedAt), endedAt: startedAt, tokens: 0 } };
    state.messages.push(echo);
    state.pendingAI = createPendingAI(startedAt, MODEL);
    trackDirectSend(state, state.convId!, echo);
    expect(settleRejectedDirectSend(state, {}, turnRequestId(startedAt, 1), "provider unavailable")).toBe("chat");
    expect(state.inputBuffer).toBe("book the Copa one");
    const chat = rows(state);
    const bubble = chat.findIndex(row => row.includes("book the Copa one"));
    expect(bubble).toBeGreaterThan(chat.findIndex(row => row.includes("hello")));
    expect(chat[bubble + 1]?.trim()).toBe("✗ not delivered: provider unavailable");
    expect(chat.some(row => row.includes("Message not sent"))).toBe(false);
    // Another refusal replaces it rather than stacking.
    noteOwnerSend(state, state.convId);
    expect(rows(state).filter(row => row.includes("not delivered"))).toHaveLength(0);
  });

  test("a message sent while the link is down shows pending, with no Working row, and its time starts once it goes", () => {
    const state = chatState();
    state.messages.push(user("hi"), reply("hello", true));
    const typedAt = Date.now() - 90_000;
    const echo: UserMessage = { role: "user", text: "sent while the link is down", metadata: { ...meta(typedAt), endedAt: typedAt, tokens: 0 } };
    state.messages.push(echo);
    holdOfflineSend(state, state.convId!, echo, typedAt);
    let chat = rows(state);
    const bubble = chat.findIndex(row => row.includes("sent while the link is down"));
    expect(chat[bubble + 1]?.trim()).toBe("sending…");
    expect(chat.some(row => /Working/.test(row))).toBe(false);

    // The reconnect load, a minute and a half later, keeps it, still pending.
    state.messages = [user("hi"), reply("hello", true)];
    restoreUnconfirmedSends(state, state.convId!);
    expect(shows(state, "sending…")).toBe(true);
    expect(state.pendingAI).toBeNull();

    // Back: it goes now, and its turn starts now.
    const sent: Array<{ text: string; startedAt: number }> = [];
    const now = Date.now();
    expect(flushOfflineSends(state, (_convId, text, startedAt) => { sent.push({ text, startedAt }); }, now)).toBe(1);
    expect(sent).toEqual([{ text: "sent while the link is down", startedAt: now }]);
    expect(state.pendingAI?.metadata?.startedAt).toBe(now);
    chat = rows(state);
    expect(chat.some(row => row.includes("sending…"))).toBe(false);
    expect(chat.at(-1)).toMatch(/^  . Working · 0s$/);
    expect(flushOfflineSends(state, () => { throw new Error("sent twice"); })).toBe(0);
  });

  test("a message to a model not signed in waits in place, says what to sign in to, and goes from there", () => {
    const state = chatState();
    state.provider = "anthropic";
    state.hasChosenProvider = true;
    state.authByProvider = { ...state.authByProvider, anthropic: false, openai: true, deepseek: true };
    state.messages.push(user("hi"), reply("hello", true));
    const typedAt = Date.now() - 30_000;
    const echo: UserMessage = { role: "user", text: "hello on opus", metadata: { ...meta(typedAt), endedAt: typedAt, tokens: 0 } };
    state.pendingAuthQueue.push({ convId: state.convId, echo });
    state.messages.push(echo);
    const notice = loginRequiredNotice(state).split("\n");
    expect(notice.slice(0, 2)).toEqual(["anthropic isn't signed in.", "Sign in to send it:"]);
    expect(notice.some(line => /queued/.test(line))).toBe(false);
    expect(notice.slice(2)).toEqual(["  /login anthropic"]);
    // No provider chosen yet: any not signed in, never one that is.
    expect(loginRequiredNotice({ ...state, hasChosenProvider: false }).split("\n").some(line => /openai|deepseek/.test(line))).toBe(false);
    showLoginRequired(state);
    state.messages.push({ role: "system", text: "Model set to deepseek-v4-pro", color: "muted", metadata: null } as Message);
    let chat = rows(state);
    expect(chat[chat.findIndex(row => row.includes("hello on opus")) + 1]?.trim()).toBe("waiting for sign-in");

    // Nothing goes while the model still isn't signed in.
    expect(takePendingAuthSend(state, false)).toBeNull();
    state.provider = "deepseek";
    expect(takePendingAuthSend(state, true)).toBeNull();
    const next = takePendingAuthSend(state, false);
    expect(next?.echo).toBe(echo);
    // main.ts sends it from that bubble (sendDirectly's echoMessage): it stays where he sent it.
    next!.echo!.metadata = { ...next!.echo!.metadata!, startedAt: Date.now() };
    chat = rows(state);
    const bubble = chat.findIndex(row => row.includes("hello on opus"));
    expect(bubble).toBeLessThan(chat.findIndex(row => row.includes("Model set to")));
    expect(chat.some(row => row.includes("waiting for sign-in"))).toBe(false);
    // The sign-in notice has done its job and goes.
    expect(chat.some(row => row.includes("isn't signed in"))).toBe(false);
    expect(state.messages.filter(message => message.role === "user" && message.text === "hello on opus")).toHaveLength(1);
  });

  test("sending while scrolled up goes to the newest message", () => {
    const state = running();
    state.scrollOffset = 40;
    openQueuePrompt(state, "book the Copa one");
    state.queuePrompt!.fromChat = true;
    confirmQueueMessage(state);
    expect(state.scrollOffset).toBe(0);
  });

  test("outside the chat a refusal keeps the prompt for recall without a failed bubble", () => {
    const state = running();
    handleFocusedKey({ type: "ctrl-o" }, state);
    openQueuePrompt(state, "later");
    const result = confirmQueueMessage(state);
    if (result.action !== "queue") throw new Error("not queued");
    expect(settleRejectedQueueRequest(state, queueRequestId(result.queueId), "nope")).toBe("kept");
    expect(state.failedSends).toEqual([]);
  });
});

describe("a message to him below while he reads further up", () => {
  const update = (state: RenderState, extra: { ownerMessage?: boolean; ownerTurnFailed?: boolean }) =>
    noteChatMessageBelow(state, { summary: { id: state.convId!, ownerChat: true }, ...extra });

  test("the label counts what landed below, with no key hint, and goes at the bottom", () => {
    const state = chatState();
    state.messages.push(...day());
    update(state, { ownerMessage: true });
    expect(chatNewBelowLabel(state)).toBeNull();

    state.scrollOffset = 12;
    update(state, { ownerMessage: true });
    expect(chatNewBelowLabel(state)).toBe("↓ 1 new message");
    update(state, { ownerMessage: true });
    update(state, { ownerTurnFailed: true });
    // A quiet turn's end is not a message to him.
    noteChatMessageBelow(state, { summary: { id: state.convId!, ownerChat: true } });
    expect(chatNewBelowLabel(state)).toBe("↓ 2 new messages");

    // Ctrl+O's view counts nothing and shows nothing.
    state.showAllMessages = true;
    expect(chatNewBelowLabel(state)).toBeNull();
    state.showAllMessages = false;

    state.scrollOffset = 0;
    expect(chatNewBelowLabel(state)).toBeNull();
    state.scrollOffset = 12;
    expect(chatNewBelowLabel(state)).toBeNull();
  });

  test("another conversation's message, or one left behind, shows nothing here", () => {
    const state = chatState();
    state.scrollOffset = 5;
    noteChatMessageBelow(state, { summary: { id: "elsewhere", ownerChat: true }, ownerMessage: true });
    expect(chatNewBelowLabel(state)).toBeNull();
    update(state, { ownerMessage: true });
    state.convId = "other";
    expect(chatNewBelowLabel(state)).toBeNull();
  });
});

describe("pings", () => {
  const view = { showAllMessages: false, showTurnWork: false, showToolOutput: false };
  test("chat ping rules apply only in Chat", () => {
    expect(chatPingsFor({ ownerChat: true }, view)).toBe(true);
    expect(chatPingsFor({}, view)).toBe(false);
    expect(chatPingsFor({ ownerChat: true }, { ...view, showAllMessages: true })).toBe(false);
    expect(chatPingsFor({ ownerChat: true }, { ...view, showTurnWork: true })).toBe(false);
  });

  test("only a send pings in Chat, even when the agent later fails", () => {
    const state = chatState();
    const summary = { ...state.sidebar.conversations[0]!, unread: true };
    const update = { type: "conversation_updated" as const, summary };
    const failed = { ...update, ownerTurnFinished: true as const, ownerTurnFailed: true as const };
    expect(shouldPingForConversationUpdate({ ...update, summary: { ...summary, streaming: true }, ownerMessage: true }, state, true)).toBe(true);
    expect(shouldPingForConversationUpdate(update, state, true)).toBe(false);
    expect(shouldPingForConversationUpdate({ ...update, ownerTurnFinished: true }, state, true)).toBe(false);
    expect(shouldPingForConversationUpdate({ ...update, ownerReply: true }, state, true)).toBe(false);
    expect(shouldPingForConversationUpdate(failed, state, true)).toBe(false);
    state.showAllMessages = true;
    expect(shouldPingForConversationUpdate(failed, state, true)).toBe(true);
  });
});

// ── Talking through tools: reply quotes and reactions (FINISH.md, docs/owner-chat.md) ──

function typed(text: string, messageId: string): Message {
  return { role: "user", text, metadata: { ...meta(500), endedAt: 500, tokens: 0, messageId } };
}
function replyingSent(text: string, replyTo: { id: string; author: "owner" | "agent"; excerpt: string }, route: "terminal" | "phone" = "terminal"): Message {
  return { role: "system", text, color: "muted", metadata: meta(1_500, { kind: "sent_message", sent: { route, id: "s7k2q", replyTo: { ...replyTo, at: 500 } } }) } as Message;
}
function reaction(emoji: string, target: { id: string; excerpt: string }, startedAt = 1_200): Message {
  return {
    role: "system", text: `reacted ${emoji} to "${target.excerpt}"`, color: "muted",
    metadata: meta(startedAt, { kind: "reaction", reaction: { emoji, target: { ...target, author: "owner", at: 500 } } }),
  } as Message;
}

describe("replies and reactions", () => {
  test("an opening suffix quotes a waiting reply without reading unrelated history bodies", () => {
    const state = chatState();
    const other = replyingSent("Later", { id: "ask", author: "owner", excerpt: "Question" });
    let reads = 0;
    Object.defineProperty(other, "text", { get: () => { reads++; return "Later"; } });
    state.messages = [typed("Earlier question", "first"), other, typed("Now", "now")];
    const waiting = {
      id: "waiting", convId: state.convId!, text: "Follow up", timing: "next-turn" as const,
      source: "daemon" as const, createdAt: 2_000, replyTo: "first",
    };
    state.queuedMessages.push(waiting);
    const suffix = () => buildMessageLines(state, 100, { partial: true, startMessageIndex: 2 }).lines.map(stripAnsi);
    expect(suffix().some(row => row.includes("▎ Earlier question"))).toBe(true);
    waiting.replyTo = "not-loaded";
    expect(suffix().some(row => row.includes("▎ (earlier message)"))).toBe(true);
    expect(reads).toBe(0);
    waiting.replyTo = "s7k2q";
    expect(suffix().some(row => row.includes("▎ Later"))).toBe(true);
    expect(reads).toBe(1);
  });

  test("a long quoted paste and a reaction align with bounded stack use", () => {
    const state = chatState();
    state.chatBubbles = "right";
    const message = typed("x\n".repeat(4096) + "tail", "ask01");
    message.metadata!.replyTo = { id: "abc01", author: "agent", excerpt: "earlier", at: 400 };
    state.messages = [message, reaction("👍", { id: "ask01", excerpt: "tail" })];
    const built = buildMessageLines(state, 100);
    const segments = built.lineAnchors.map(row => row.segment);
    expect(segments.indexOf("reaction_chip") - segments.indexOf("reply_quote")).toBe(4098);
  });

  test("a reply quotes what it answers in one row right above it: the excerpt, no name (chats are one-to-one)", () => {
    const state = chatState();
    state.messages = [
      typed("what's the quiz on?", "k3f9a"),
      typed("and when is it?", "b2c4d"),
      replyingSent("Chapters 3 and 4.", { id: "k3f9a", author: "owner", excerpt: "what's the quiz on?" }),
      reply("Answered both.", false),
    ];
    const shown = rows(state);
    const answer = shown.findIndex(row => row.includes("Chapters 3 and 4."));
    expect(shown[answer - 1]).toMatch(/^\s*▎ what's the quiz on\?$/);
    // Narrow: still one row, cut with an ellipsis.
    state.messages[2] = replyingSent("ok", { id: "k3f9a", author: "owner", excerpt: "x".repeat(300) });
    const narrow = rows(state);
    const quote = narrow[narrow.findIndex(row => row.trim() === "ok") - 1]!;
    expect(quote).toMatch(/^\s*▎ x+…$/);
    expect(quote.length).toBeLessThanOrEqual(100);
  });

  test("a turn that answered him with a message is quiet work: his message and the sent one show, its final text doesn't", () => {
    const state = chatState();
    state.messages = [typed("what's due?", "k3f9a"), at(sent("MAT137 on Friday."), 1_500), reply("Told him what's due.", false)];
    const shown = rows(state);
    expect(shown.some(row => row.includes("what's due?"))).toBe(true);
    expect(shown.some(row => row.includes("MAT137 on Friday."))).toBe(true);
    expect(shown.some(row => row.includes("Told him"))).toBe(false);
  });

  test("a reaction is a chip under his message, not a row of its own; a second one replaces the first", () => {
    const state = chatState();
    state.messages = [typed("great, thanks", "k3f9a"), reaction("👍", { id: "k3f9a", excerpt: "great, thanks" }), reply("Reacted.", false)];
    let shown = rows(state);
    const bubble = shown.findIndex(row => row.includes("great, thanks"));
    expect(shown[bubble + 1]).toMatch(/^\s+👍$/);
    expect(shown.some(row => row.includes("reacted"))).toBe(false);
    // The day row, his bubble and its chip: the quiet turn shows nothing else.
    expect(shown.slice(1)).toEqual([expect.stringContaining("great, thanks"), expect.stringMatching(/^\s+👍$/)]);

    state.messages.splice(2, 0, reaction("🙌", { id: "k3f9a", excerpt: "great, thanks" }, 1_300));
    shown = rows(state);
    expect(shown.filter(row => row.includes("👍"))).toHaveLength(0);
    expect(shown[shown.findIndex(row => row.includes("great, thanks")) + 1]).toMatch(/^\s+🙌$/);

    // Ctrl+O shows the same.
    state.showAllMessages = true;
    expect(rows(state).some(row => row.includes("reacted"))).toBe(false);
    expect(rows(state).some(row => /^\s+🙌$/.test(row))).toBe(true);
  });

  test("a reaction that arrives while the turn runs shows on his message at once", () => {
    const state = chatState();
    state.messages = [typed("fix the build", "k3f9a")];
    state.pendingAI = createPendingAI(1_000, MODEL);
    const live = reaction("👀", { id: "k3f9a", excerpt: "fix the build" }) as Extract<Message, { role: "system" }>;
    handleSystemMessage({ type: "system_message", convId: state.convId!, text: live.text, color: "muted", metadata: live.metadata! } as never, state);
    const shown = rows(state);
    expect(shown[shown.findIndex(row => row.includes("fix the build")) + 1]).toMatch(/^\s+👀$/);
    expect(shown.some(row => row.includes("reacted"))).toBe(false);
  });

  test("a reaction made mid-turn, while its tool call runs, is a chip at once, not a row under Working", () => {
    const state = chatState();
    state.messages = [typed("fix the build", "k3f9a")];
    state.pendingAI = createPendingAI(1_000, MODEL);
    state.pendingAI.blocks.push(
      { type: "text", text: "On it." },
      { type: "tool_call", toolCallId: "r1", toolName: "react_to_message", input: { emoji: "👀" }, summary: "" },
    );
    const live = reaction("👀", { id: "k3f9a", excerpt: "fix the build" }) as Extract<Message, { role: "system" }>;
    handleSystemMessage({ type: "system_message", convId: state.convId!, text: live.text, color: "muted", metadata: live.metadata! } as never, state);
    const shown = rows(state);
    expect(shown[shown.findIndex(row => row.includes("fix the build")) + 1]).toMatch(/^\s+👀$/);
    expect(shown.some(row => row.includes("reacted"))).toBe(false);
    expect(shown.at(-1)).toMatch(/^  . Working/);
  });

  test("his message that came in live takes a reaction at once: the echo names its id", () => {
    // His own send: the echo matches his optimistic copy by startedAt and gives it the id.
    const own = chatState();
    own.messages = [user("fix the build")];
    const startedAt = own.messages[0]!.metadata!.startedAt;
    own.pendingAI = createPendingAI(startedAt + 1, MODEL);
    handleUserMessage({ type: "user_message", convId: own.convId!, text: "fix the build", startedAt, messageId: "k3f9a" }, own);
    expect(own.messages.filter(message => message.role === "user")).toHaveLength(1);
    // Another client's send: the new message carries it.
    const other = chatState();
    other.pendingAI = createPendingAI(1_000, MODEL);
    handleUserMessage({ type: "user_message", convId: other.convId!, text: "fix the build", startedAt: 900, messageId: "k3f9a" }, other);
    for (const state of [own, other]) {
      const live = reaction("👀", { id: "k3f9a", excerpt: "fix the build" }) as Extract<Message, { role: "system" }>;
      handleSystemMessage({ type: "system_message", convId: state.convId!, text: live.text, color: "muted", metadata: live.metadata! } as never, state);
      const shown = rows(state);
      expect(shown[shown.findIndex(row => row.includes("fix the build")) + 1]).toMatch(/^\s+👀$/);
    }
  });

  test("in Chat every agent message is a send, so its row has no ↗; the Messages view keeps it", () => {
    const state = chatState();
    state.messages = [typed("hi", "k3f9a"), replyingSent("Hello.", { id: "k3f9a", author: "owner", excerpt: "hi" }, "phone"), reply("ok", false)];
    const row = rows(state).find(line => line.endsWith("| phone"))!;
    expect(row).toMatch(/^  GPT-6-Astra \| /);
    state.showAllMessages = true;
    expect(rows(state).some(line => /^  ↗ .* · phone$/.test(line))).toBe(true);
  });

  test("a quote row stays within a bubble's width", () => {
    for (const cols of [200, 90]) {
      const state = chatState();
      state.messages = [typed("x".repeat(300), "k3f9a"), replyingSent("ok", { id: "k3f9a", author: "owner", excerpt: "x".repeat(300) }), reply("done", false)];
      const shown = buildMessageLines(state, cols).lines.map(line => stripAnsi(line).trimEnd()).filter(Boolean);
      const quote = shown[shown.findIndex(row => row.trim() === "ok") - 1]!;
      expect(quote).toMatch(/^\s*▎ x+…$/);
      expect(quote.length).toBeLessThanOrEqual(2 + Math.round(cols * 0.7));
    }
  });

  test("a skin-toned reaction draws its base emoji: terminals split the tone into a swatch", () => {
    const state = chatState();
    state.messages = [typed("great", "k3f9a"), reaction("👍🏽", { id: "k3f9a", excerpt: "great" }), reply("ok", false)];
    const shown = rows(state);
    expect(shown[shown.findIndex(row => row.includes("great")) + 1]).toMatch(/^\s+👍$/);
  });

  test("a reply that also went to his phone says so in its row", () => {
    const state = chatState();
    state.messages = [typed("hi", "k3f9a"), replyingSent("Hello.", { id: "k3f9a", author: "owner", excerpt: "hi" }, "phone"), reply("ok", false)];
    expect(rows(state).some(row => row.endsWith("| phone"))).toBe(true);
  });
});

// ── His replies: r on a chat message (Record's reply) ──────────────

describe("his replies", () => {
  function onRow(state: RenderState, text: string) {
    const built = buildMessageLines(state, 100);
    state.historyLines = built.lines;
    state.historyLineAnchors = built.lineAnchors;
    focusHistory(state);
    state.historyCursor = { row: built.lines.findIndex(line => stripAnsi(line).includes(text)), col: 0 };
  }
  const press = (state: RenderState, char: string) => handleFocusedKey({ type: "char", char }, state);
  const bar = (state: RenderState, width = 100) => stripAnsi(renderPromptSeparator(state, width, ""));
  function day(): RenderState {
    const state = chatState();
    state.messages = [
      typed("what's the quiz on?", "k3f9a"),
      { role: "system", text: "Chapters 3 and 4.", color: "muted", metadata: meta(1_500, { kind: "sent_message", sent: { route: "terminal", id: "s7k2q" } }) } as Message,
      reply("Told him.", false),
    ];
    return state;
  }

  test("r on a message the agent sent: the prompt takes the reply, its bar on the separator above it", () => {
    const state = day();
    onRow(state, "Chapters 3 and 4.");
    press(state, "r");
    expect(state.replyTarget).toEqual({ convId: "conv-chat", quote: { id: "s7k2q", author: "agent", excerpt: "Chapters 3 and 4.", at: 1_500 } });
    expect(state.chatFocus).toBe("prompt");
    expect(state.vim.mode).toBe("insert");
    expect(bar(state)).toMatch(/^────↩ Replying: Chat: Chapters 3 and 4\.─+$/);
    expect(bar(state)).toHaveLength(100);
  });

  test("r on his own message replies to it; the bar keeps one row with a long excerpt", () => {
    const state = day();
    state.messages[0] = typed("x".repeat(300), "k3f9a");
    onRow(state, "xxxx");
    press(state, "r");
    expect(state.replyTarget?.quote).toMatchObject({ id: "k3f9a", author: "owner" });
    expect(bar(state)).toMatch(/^────↩ Replying: you: x+…─+$/);
    expect(bar(state, 30)).toHaveLength(30);
  });

  test("the bar makes room for the count of messages below, and wins over it on a narrow screen", () => {
    const state = day();
    onRow(state, "Chapters 3 and 4.");
    press(state, "r");
    state.chatNewBelow = { convId: state.convId!, count: 2 };
    state.scrollOffset = 9;
    expect(bar(state)).toMatch(/^────↩ Replying: Chat: Chapters 3 and 4\.─+ ↓ 2 new messages ─+$/);
    expect(bar(state)).toHaveLength(100);
    expect(bar(state, 50)).toMatch(/^────↩ Replying: Chat: .+─ ↓ 2 new messages ─+$/);
    expect(bar(state, 50)).toHaveLength(50);
    expect(bar(state, 30)).toMatch(/^────↩ Replying: Chat: /);
    expect(bar(state, 30)).toHaveLength(30);
    state.scrollOffset = 0;
    expect(bar(state)).not.toContain("new message");
  });

  test("rows that aren't a chat message don't take r", () => {
    const state = day();
    state.showAllMessages = true;
    onRow(state, "Told him.");
    press(state, "r");
    expect(state.replyTarget).toBeNull();
    expect(state.chatFocus).toBe("history");
  });

  test("his message not sent yet can't be replied to", () => {
    const state = day();
    const pending = user("still sending");
    state.messages.push(pending);
    trackDirectSend(state, "conv-chat", pending as UserMessage);
    onRow(state, "still sending");
    press(state, "r");
    expect(state.replyTarget).toBeNull();
    expect(rows(state).some(row => row.includes("That message isn't sent yet."))).toBe(true);
  });

  test("r on his message waiting in the queue is a reply like any other, with the same rows before and after both are taken", () => {
    const now = Date.now();
    const state = day();
    state.messages.push(at(user("start"), now - 9_000));
    state.pendingAI = createPendingAI(now - 9_000, MODEL);
    state.queuedMessages.push({ id: "0b9c-q1", convId: "conv-chat", text: "book the Copa one", timing: "next-turn", source: "daemon", createdAt: now - 3_000 });
    onRow(state, "book the Copa one");
    press(state, "r");
    expect(rows(state).some(row => row.includes("isn't sent yet"))).toBe(false);
    const id = chatMessageId("0b9c-q1");
    expect(state.replyTarget?.quote).toMatchObject({ id, author: "owner", excerpt: "book the Copa one" });
    expect(bar(state)).toMatch(/^────↩ Replying: you: book the Copa one─+$/);

    openQueuePrompt(state, "the 2pm, not the 6am");
    state.queuePrompt!.fromChat = true;
    const result = confirmQueueMessage(state);
    if (result.action !== "queue") throw new Error("not queued");
    expect(result.replyTo).toBe(id);
    const frame = () => rows(state).filter(row => !row.includes("Working"));
    const waiting = frame();
    expect(waiting[waiting.findIndex(row => row.includes("the 2pm")) - 1]).toMatch(/▎ book the Copa one$/);
    // Taken one after the other, as the daemon echoes them.
    handleUserMessage({ type: "user_message", convId: "conv-chat", text: "book the Copa one", queueId: "0b9c-q1", startedAt: now, queuedAt: now - 3_000, messageId: id }, state);
    expect(frame()).toEqual(waiting);
    handleUserMessage({ type: "user_message", convId: "conv-chat", text: "the 2pm, not the 6am", queueId: result.queueId, startedAt: now + 1, queuedAt: now - 1, messageId: "zz111", replyTo: { id, author: "owner", excerpt: "book the Copa one", at: now } }, state);
    expect(frame()).toEqual(waiting);
  });

  test("a queued notification doesn't take r, as once delivered", () => {
    const state = day();
    state.showAllMessages = true;
    state.showTurnWork = true;
    state.queuedMessages.push({ id: "n1", convId: "conv-chat", text: "[notification] Gmail · new mail", timing: "next-turn", source: "daemon", createdAt: 1, automation: { kind: "external_notification" } });
    onRow(state, "new mail");
    press(state, "r");
    expect(state.replyTarget).toBeNull();
    expect(rows(state).some(row => row.includes("isn't sent yet"))).toBe(false);
  });

  test("Backspace at the start of the prompt, or Esc in normal mode, drops the reply; the draft stays", () => {
    const state = day();
    onRow(state, "Chapters 3 and 4.");
    press(state, "r");
    handleFocusedKey({ type: "backspace" }, state);
    expect(state.replyTarget).toBeNull();

    onRow(state, "Chapters 3 and 4.");
    press(state, "r");
    press(state, "o");
    press(state, "k");
    handleFocusedKey({ type: "escape" }, state);
    expect(state.replyTarget).not.toBeNull();
    handleFocusedKey({ type: "escape" }, state);
    expect(state.replyTarget).toBeNull();
    expect(state.inputBuffer).toBe("ok");
    expect(bar(state)).toBe("─".repeat(100));
  });

  test("sending takes the reply once, and only in its own conversation", () => {
    const state = day();
    onRow(state, "Chapters 3 and 4.");
    press(state, "r");
    expect(takeReplyTarget(state)?.id).toBe("s7k2q");
    expect(takeReplyTarget(state)).toBeUndefined();
    onRow(state, "Chapters 3 and 4.");
    press(state, "r");
    state.convId = "other";
    expect(bar(state)).toBe("─".repeat(100));
    expect(takeReplyTarget(state)).toBeUndefined();
  });

  test("a reply sent while a turn runs goes with its queue entry; its bubble shows the quote at once", () => {
    const state = day();
    onRow(state, "Chapters 3 and 4.");
    press(state, "r");
    state.pendingAI = createPendingAI(3_000, MODEL);
    openQueuePrompt(state, "and 5?");
    state.queuePrompt!.fromChat = true;
    const result = confirmQueueMessage(state);
    expect(result).toMatchObject({ action: "queue", replyTo: "s7k2q" });
    expect(state.replyTarget).toBeNull();
    const shown = rows(state);
    expect(shown[shown.findIndex(row => row.includes("and 5?")) - 1]).toMatch(/▎ Chapters 3 and 4\.$/);
  });

  test("the turn ended before the queue was confirmed: the direct send keeps the reply", () => {
    const state = day();
    onRow(state, "Chapters 3 and 4.");
    press(state, "r");
    openQueuePrompt(state, "and 5?");
    expect(confirmQueueMessage(state)).toMatchObject({ action: "send_direct", replyTo: { id: "s7k2q" } });
  });

  test("the daemon's echo of his reply carries the quote; a reply held while the link was down goes with it", () => {
    const state = day();
    state.pendingAI = createPendingAI(3_000, MODEL);
    const quote = { id: "s7k2q", author: "agent" as const, excerpt: "Chapters 3 and 4.", at: 1_500 };
    handleUserMessage({ type: "user_message", convId: "conv-chat", text: "and 5?", startedAt: 2_900, messageId: "m2x9p", replyTo: quote }, state);
    expect(state.messages.findLast(message => message.role === "user")?.metadata?.replyTo).toEqual(quote);

    const held = { role: "user", text: "later", metadata: { startedAt: 4_000, endedAt: 4_000, model: MODEL, tokens: 0, replyTo: quote } } as UserMessage;
    state.messages.push(held);
    holdOfflineSend(state, "conv-chat", held);
    const sent: unknown[][] = [];
    flushOfflineSends(state, (...args) => { sent.push(args); });
    expect(sent[0]![4]).toBe("s7k2q");
  });

  test("his reply carries a quote row right above his bubble, at its right edge, in Chat and Ctrl+O", () => {
    const state = day();
    state.messages.push({ ...typed("and 5?", "m2x9p"), metadata: { ...typed("and 5?", "m2x9p").metadata!, startedAt: 2_000, replyTo: { id: "s7k2q", author: "agent", excerpt: "Chapters 3 and 4.", at: 1_500 } } } as Message);
    for (const all of [false, true]) {
      state.showAllMessages = all;
      const shown = buildMessageLines(state, 100).lines.map(line => stripAnsi(line));
      const bubble = shown.findIndex(row => row.includes("and 5?"));
      const quote = shown[bubble - 1]!;
      expect(quote).toMatch(/^ +▎ Chapters 3 and 4\.$/);
      expect(quote.length).toBe(shown[bubble]!.length);
    }
  });
});

describe("reply navigation in the chat", () => {
  test("[ and ] stop on sent messages, which are the replies now", () => {
    const state = chatState();
    state.messages = [
      user("first question"), sent("Reply one."), reply("work log one", false),
      wake("mail sweep"), reply("quiet", false),
      user("second question"), sent("Reply two."), reply("work log two", false),
    ];
    const built = buildMessageLines(state, 100);
    state.historyLines = built.lines;
    state.historyWrapContinuation = built.wrapContinuation;
    state.historyWrapJoiners = built.wrapJoiners;
    state.historyCopyLines = built.copyLines;
    state.historyMessageBounds = built.messageBounds;
    state.historyLineAnchors = built.lineAnchors;
    state.layout.totalLines = built.lines.length;
    state.layout.messageAreaHeight = built.lines.length;
    focusHistory(state);
    state.vim.mode = "normal";
    const rowOf = (text: string) => built.lines.findIndex(line => stripAnsi(line).includes(text));
    state.historyCursor = { row: built.lines.length - 1, col: 0 };
    applyHistoryAction("history_prev_ai_message", state);
    expect(state.historyCursor.row).toBe(rowOf("Reply two."));
    applyHistoryAction("history_prev_ai_message", state);
    expect(state.historyCursor.row).toBe(rowOf("Reply one."));
    applyHistoryAction("history_next_ai_message", state);
    expect(state.historyCursor.row).toBe(rowOf("Reply two."));
  });
});

describe("beside the Tasks panel", () => {
  function screen(state: RenderState): string[] {
    let out = "";
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stdout.write;
    try {
      invalidateFrame(state);
      render(state);
    } finally {
      process.stdout.write = write as typeof process.stdout.write;
    }
    const terminal = new TerminalScreen(state.rows, state.cols);
    terminal.feed(out);
    return terminal.plainRows().map(row => row.trimEnd());
  }

  test("his message and its reaction chip stay together and right-aligned where the panel narrows the pane", () => {
    const state = chatState();
    state.cols = 180;
    state.rows = 40;
    state.sidebar.open = false;
    state.sidebar.conversations[0]!.tasks = Array.from({ length: 4 }, (_, index) => ({
      id: `child-${index}`, kind: "subagent" as const, title: `Lane ${index} with a fairly long title`, startedAt: Date.now() - 2_000,
    }));
    const long = Array.from({ length: 40 }, (_, index) => `Line ${index} of the long answer.`).join("\n\n");
    state.messages = [
      at(sent("I've noted in the plan that you're applying."), 400),
      { ...typed("can you do it for me", "k3f9a"), metadata: { ...meta(500), endedAt: 500, tokens: 0, messageId: "k3f9a", replyTo: { id: "s1", author: "agent", excerpt: "noted in the plan", at: 400 } } } as Message,
      reaction("👍", { id: "k3f9a", excerpt: "can you do it for me" }),
      at(sent(long), 1_500),
      reply("Asked him for the files.", false),
    ];
    focusHistory(state);
    for (const view of ["chat", "messages", "chat"] as const) {
      state.showAllMessages = view === "messages";
      // Each scroll position that puts his message beside the panel, or across its bottom edge.
      for (let offset = 0; offset < 80; offset++) {
        state.scrollOffset = offset;
        const shown = screen(state);
        const bubble = shown.findIndex(row => row.includes("can you do it for me"));
        if (bubble < 0 || bubble + 1 >= shown.length) continue;
        const chip = shown.findIndex(row => row.includes("👍"));
        if (chip < 0) continue;
        if (bubble > 2 && !shown[bubble - 1]!.includes("noted in the plan")) expect({ view, offset, above: shown[bubble - 1] }).toEqual({ view, offset, above: expect.stringContaining("noted in the plan") });
        expect({ view, offset, gap: chip - bubble }).toEqual({ view, offset, gap: 1 });
        const bubbleRight = shown[bubble]!.indexOf("can you do it for me") + "can you do it for me".length;
        // His reply's quote: right above, ending at the bubble's right edge.
        const pane = (row: string) => row.split(/[│╭╰]/)[0]!.trimEnd();
        if (bubble > 2) expect(Math.abs(pane(shown[bubble - 1]!).length - bubbleRight)).toBeLessThanOrEqual(2);
        // The chip's right edge is the bubble's: right-aligned under it.
        expect(Math.abs(shown[chip]!.indexOf("👍") - bubbleRight)).toBeLessThanOrEqual(4);
      }
    }
  });
});

// ── Message groups, as Discord's (docs/owner-chat.md) ──

describe("message groups", () => {
  const base = new Date(2026, 11, 11, 9, 20).getTime();
  const min = 60_000;
  const said = (text: string, time: number, extra: Partial<MessageMetadata> = {}): Message =>
    ({ role: "user", text, metadata: { ...meta(time), endedAt: time, tokens: 0, ...extra } });
  const sentAt = (text: string, time: number, extra: Record<string, unknown> = {}): Message =>
    ({ role: "system", text, color: "muted", metadata: meta(time, { kind: "sent_message", sent: { route: "terminal", ...extra } }) } as Message);
  const quiet = (time: number): Message => ({ role: "assistant", blocks: [{ type: "text", text: "worked" }], metadata: { ...meta(time), ownerReply: false } });
  const lines = (state: RenderState) => buildMessageLines(state, 100).lines.map(line => stripAnsi(line).trimEnd());
  const rowOf = (all: string[], text: string) => all.findIndex(row => row.includes(text));
  afterEach(() => setSystemTime());

  test("a queued reply has the same group and date before and after delivery", () => {
    const midnight = new Date(2026, 11, 12).getTime();
    setSystemTime(new Date(midnight + min));
    const state = chatState();
    const quote = { id: "s7k2q", author: "agent" as const, excerpt: "Which date?", at: midnight - 3 * min };
    state.messages.push(sentAt(quote.excerpt, quote.at, { id: quote.id }), said("First message", midnight - 2 * min));
    state.queuedMessages.push({ id: "q", convId: state.convId!, text: "Tomorrow", timing: "next-turn", source: "daemon", createdAt: midnight - min, replyTo: quote.id });
    const waiting = lines(state);
    state.queuedMessages = [];
    state.messages.push(said("Tomorrow", midnight + min, { replyTo: quote, queueEntryId: "q", queuedAt: midnight - min }));
    expect(waiting).toEqual(lines(state));
  });

  test("a message he sent before midnight stays in its day, above an update sent after it", () => {
    const midnight = new Date(2026, 9, 1).getTime();
    setSystemTime(new Date(midnight + 3 * min));
    const state = chatState();
    state.messages.push(said("Start", midnight - 2 * min), sentAt("Update", midnight + min));
    state.queuedMessages.push({ id: "q", convId: state.convId!, text: "Follow-up", timing: "steer", createdAt: midnight - min });
    const dividers = () => buildMessageLines(state, 100).lineAnchors.flatMap(row => row.divider ? [row.divider] : []);
    const expected = [formatDividerDate(midnight - min), formatDividerDate(midnight)];
    expect(dividers()).toEqual(expected);
    state.queuedMessages = [];
    state.messages.push(said("Follow-up", midnight + 2 * min, { queueEntryId: "q", queuedAt: midnight - min }),
      sentAt("Answer", midnight + 3 * min));
    expect(dividers()).toEqual(expected);
  });

  test("a matching prompt and run limit the rows rebuilt on older pages without reply stamps", () => {
    const state = chatState();
    state.showTurnWork = state.showAllMessages = false;
    state.historyHasOlder = true;
    state.historyStartIndex = 20;
    for (let i = 0; i < 10; i++) {
      const start = base + i * min;
      state.messages.push(said("question " + i, start), reply("legacy answer", undefined, start));
    }
    const before = buildMessageLines(state, 100);
    state.messages.unshift(said("previous", base - min), reply("earlier answer", undefined, base - min));
    state.historyStartIndex -= 2;
    const after = buildMessageLines(state, 100);
    expect(after.lineAnchors.at(-1) === before.lineAnchors.at(-1)).toBe(true);
    const fresh = buildMessageLines({ ...state, messages: [...state.messages] }, 100);
    expect(after.lines).toEqual(fresh.lines);
    expect(after.messageBounds).toEqual(fresh.messageBounds);
  });

  test("loading an older owner prompt refreshes durations below intervening reports", () => {
    const state = chatState();
    state.historyHasOlder = true;
    state.historyStartIndex = 100;
    const ready = reply("Ready.", true, base);
    ready.metadata!.endedAt = base + 4 * min;
    state.messages.push(said("newer question", base + 2 * min), reply("working", undefined, base), at(wake("report"), base + 3 * min), ready,
      said("next", base + 6 * min), reply("ok", true, base + 6 * min), said("last", base + 8 * min), reply("done", true, base + 8 * min));
    expect(lines(state).some(row => row.includes("| 2m 0s |"))).toBe(true);
    state.messages.unshift(said("earlier question", base));
    const fresh = { ...state, messages: [...state.messages] };
    expect(lines(state)).toEqual(lines(fresh));
    expect(lines(state).some(row => row.includes("| 4m 0s |"))).toBe(true);
  });

  test("his messages in succession stack with no blank row between them, each its own bubble", () => {
    setSystemTime(new Date(base + 30 * min));
    const state = chatState();
    state.messages.push(
      said("I don't like that the chat", base), quiet(base + 20_000),
      said("or wait idk", base + 1 * min),
      said("thing is that like", base + 2 * min),
      said("it kind of looks out of place atm", base + 4 * min),
      said("show me some designs", base + 9 * min), quiet(base + 10 * min),
    );
    const built = buildMessageLines(state, 100);
    const all = built.lines.map(line => stripAnsi(line).trimEnd());
    const rows = ["I don't like that the chat", "or wait idk", "thing is that like", "it kind of looks out of place atm"].map(text => rowOf(all, text));
    expect(rows).toEqual([rows[0], rows[0]! + 1, rows[0]! + 2, rows[0]! + 3]);
    // Each keeps its own background, ending at its own text.
    for (const row of rows) expect(built.lines[row]).toContain(theme.userBg);
    // 5 minutes after the one before: still the group.
    const last = rowOf(all, "show me some designs");
    expect(last).toBe(rows[3]! + 1);

    // More than 7 minutes after: a new group, one blank row apart.
    state.messages.push(said("hello?", base + 17 * min));
    const later = lines(state);
    expect(later[rowOf(later, "hello?") - 1]).toBe("");
    expect(rowOf(later, "hello?")).toBe(rowOf(later, "show me some designs") + 2);

    // The messages view keeps each message apart.
    handleFocusedKey({ type: "ctrl-o" }, state);
    const messages = lines(state);
    expect(rowOf(messages, "or wait idk")).toBeGreaterThan(rowOf(messages, "I don't like that the chat") + 1);
  });

  test("the agent's messages have one blank line between them and one shared info line", () => {
    setSystemTime(new Date(base + 30 * min));
    const state = chatState();
    state.messages.push(
      said("plan my day", base),
      quiet(base + 10_000), sentAt("ECO short answers at 10.", base + 1 * min),
      sentAt("Office hours at 4:30.", base + 3 * min),
      quiet(base + 4 * min),
    );
    const all = lines(state);
    const first = rowOf(all, "ECO short answers");
    expect(all[first + 1]).toBe("");
    expect(all[first + 2]).toContain("Office hours at 4:30.");
    expect(all[first + 3]).toMatch(/^  GPT-6-Astra \| .* \| 9:23am$/);
    expect(all.filter(row => row.includes("GPT-6-Astra"))).toHaveLength(1);
    // Ten minutes apart: each its own info line.
    state.messages.push(sentAt("Reminder: gym.", base + 14 * min));
    const apart = lines(state);
    expect(apart.filter(row => row.includes("GPT-6-Astra"))).toHaveLength(2);
    expect(apart[rowOf(apart, "Reminder: gym.") - 1]).toBe("");
  });

  test("a new update separates from the previous one across folded work and a cached redraw", () => {
    setSystemTime(new Date(base + 30 * min));
    const state = chatState();
    state.messages.push(said("check it", base), sentAt("First update", base + min));
    const draw = () => buildMessageLines(state, 100, { reuseArrays: true }).lines.map(line => stripAnsi(line).trimEnd());
    draw();
    state.messages.push(quiet(base + 2 * min), sentAt("Next update", base + 3 * min));
    const rows = draw();
    const first = rowOf(rows, "First update");
    expect(rows.slice(first, first + 3)).toEqual(["  First update", "", "  Next update"]);
    expect(draw()).toEqual(rows);
    expect(rows.filter(row => row.includes("GPT-6-Astra"))).toHaveLength(1);
  });

  test("a final reply has one gap after a sent update and none between its own blocks", () => {
    const state = chatState();
    state.messages.push(said("check it", base), sentAt("Checking", base + min), {
      role: "assistant", metadata: meta(base + 2 * min, { ownerReply: true }),
      blocks: [{ type: "text", text: "Result" }, { type: "text", text: "Details" }],
    });
    const rows = lines(state);
    const first = rowOf(rows, "Checking");
    expect(rows.slice(first, first + 4)).toEqual(["  Checking", "", "  Result", "  Details"]);
  });

  test("a reply quote, an error row, the other side or another day starts a new group", () => {
    setSystemTime(new Date(base + 30 * min));
    const quoted = chatState();
    quoted.messages.push(said("one", base, { messageId: "k3f9a" }), said("two", base + min, { replyTo: { id: "s1", author: "agent", excerpt: "earlier", at: base - min } }));
    const q = lines(quoted);
    expect(q[rowOf(q, "two") - 1]).toMatch(/▎ /);
    expect(q[rowOf(q, "two") - 2]).toBe("");

    const errored = chatState();
    errored.messages.push(
      said("one", base),
      { role: "system", text: "✗ DeepSeek API error (500): boom", color: theme.error, metadata: { startedAt: base + 10_000, endedAt: base + 20_000, model: MODEL, tokens: 0 } } as Message,
      said("two", base + min),
    );
    const e = lines(errored);
    expect(e[rowOf(e, "two") - 1]).toBe("");

    // His Discord message between two of the agent's, folded away in the chat: two exchanges, two info lines.
    const relayed = chatState();
    relayed.messages.push(
      sentAt("Say OK and I'll send it.", base),
      said("[notification] Discord/paramount · DM\nYeyito [ch:1]\n\n→ Yeyito <@3> [owner]:\nok\n[msg:5]\n\nAction: answer on Discord.", base + min, { automation: { kind: "external_notification" } }),
      quiet(base + min + 10_000),
      sentAt("Sent.", base + 2 * min),
    );
    const r = lines(relayed);
    expect(r[rowOf(r, "Say OK") + 1]).toMatch(/^  GPT-6-Astra \| /);

    const days = chatState();
    const midnight = new Date(2026, 11, 11).getTime();
    days.messages.push(said("late", midnight - 2 * min), said("early", midnight + 2 * min));
    const d = lines(days);
    expect(d.slice(rowOf(d, "late") + 1, rowOf(d, "early"))).toEqual(["", expect.stringContaining("December 11, 2026"), ""]);
  });

  test("replies in a row to the same message stack as one group under one quote; a reply to another message quotes it", () => {
    setSystemTime(new Date(base + 30 * min));
    const dentist = { id: "a1b2c", author: "owner", excerpt: "is the dentist booked?", at: base };
    const login = { id: "q7r8s", author: "owner", excerpt: "openai is logged out on your side?", at: base + min };
    const state = chatState();
    state.messages.push(
      said("is the dentist booked?", base, { messageId: "a1b2c" }),
      said("openai is logged out on your side?", base + min, { messageId: "q7r8s" }),
      quiet(base + min + 5_000),
      sentAt("Yes, it expired this morning.", base + 2 * min, { id: "s1", replyTo: login }),
      sentAt("It's a device-code login, no QR.", base + 3 * min, { id: "s2", replyTo: login }),
      sentAt("Enter WXYZ-1234 on your phone.", base + 4 * min, { id: "s3", replyTo: login }),
      sentAt("The dentist is Thursday 10:30.", base + 5 * min, { id: "s4", replyTo: dentist }),
      quiet(base + 6 * min),
    );
    const all = lines(state);
    const first = rowOf(all, "Yes, it expired");
    expect(all[first - 1]).toMatch(/^\s*▎ openai is logged out on your side\?$/);
    expect(all.slice(first + 1, first + 5)).toEqual(["", "  It's a device-code login, no QR.", "", "  Enter WXYZ-1234 on your phone."]);
    expect(all.filter(row => row.includes("▎ openai is logged out"))).toHaveLength(1);
    // The reply to the other message opens its own group with its quote.
    const other = rowOf(all, "The dentist is Thursday");
    expect(all[other - 1]).toMatch(/^\s*▎ is the dentist booked\?$/);
    expect(all.filter(row => row.includes("GPT-6-Astra"))).toHaveLength(2);
    expect(all[first + 5]).toMatch(/^  GPT-6-Astra \| /);

    // His own replies in a row to one message: one quote too.
    const his = chatState();
    const plan = { id: "s9", author: "agent", excerpt: "Want me to book it?", at: base - min } as const;
    his.messages.push(said("yes", base, { replyTo: plan }), said("thursday works", base + min, { replyTo: plan }));
    const h = lines(his);
    expect(h.filter(row => row.includes("▎ Want me to book it?"))).toHaveLength(1);
    expect(rowOf(h, "thursday works")).toBe(rowOf(h, "yes") + 1);

    // The Messages view keeps every quote.
    handleFocusedKey({ type: "ctrl-o" }, state);
    expect(lines(state).filter(row => row.includes("▎ openai is logged out"))).toHaveLength(3);
  });

  test("a reaction chip stays under its own bubble inside a group", () => {
    setSystemTime(new Date(base + 30 * min));
    const state = chatState();
    state.messages.push(said("one", base, { messageId: "k3f9a" }), reaction("👍", { id: "k3f9a", excerpt: "one" }, base + 20_000), said("two", base + min));
    const all = lines(state);
    expect(all[rowOf(all, "one") + 1]).toMatch(/^\s+👍$/);
    expect(rowOf(all, "two")).toBe(rowOf(all, "one") + 2);
  });

  test("a message joining the group re-lays the one above it; his waiting message joins too", () => {
    setSystemTime(new Date(base + 30 * min));
    const state = chatState();
    state.messages.push(said("one", base), quiet(base + 10_000));
    const build = () => buildMessageLines(state, 100, { reuseArrays: true }).lines.map(line => stripAnsi(line).trimEnd());
    expect(build().at(-1)).toBe("");
    state.messages.push(said("two", base + min));
    const two = build();
    expect(rowOf(two, "two")).toBe(rowOf(two, "one") + 1);
    // Sent while the turn runs: at the bottom, stacked under his last.
    state.queuedMessages = [{ id: "q1", convId: state.convId!, text: "three", timing: "next-turn", createdAt: base + 2 * min } as never];
    const three = build();
    expect(rowOf(three, "three")).toBe(rowOf(three, "two") + 1);
  });
});

describe("day dividers on screen", () => {
  const day = (daysAgo: number, hour: number) => { const d = new Date(); d.setHours(hour, 0, 0, 0); d.setDate(d.getDate() - daysAgo); return d.getTime(); };
  const said = (text: string, time: number): Message => ({ role: "user", text, metadata: { ...meta(time), endedAt: time, tokens: 0 } });
  const answer = (text: string, time: number): Message => ({ role: "assistant", blocks: [{ type: "text", text }], metadata: { ...meta(time), ownerReply: true } });
  function frame(state: RenderState): string[] {
    let out = "";
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stdout.write;
    try {
      invalidateFrame(state);
      render(state);
    } finally {
      process.stdout.write = write as typeof process.stdout.write;
    }
    const terminal = new TerminalScreen(state.rows, state.cols);
    terminal.feed(out);
    return terminal.plainRows().map(row => row.trimEnd());
  }
  function days(): RenderState {
    const state = chatState();
    state.cols = 180;
    state.rows = 30;
    state.sidebar.open = false;
    for (let d = 3; d >= 0; d--) {
      for (let i = 0; i < 3; i++) state.messages.push(said(`question ${d}.${i}`, day(d, 9 + i)), answer(`answer ${d}.${i}\n\nwith a second paragraph`, day(d, 9 + i) + 60_000));
    }
    focusHistory(state);
    return state;
  }

  test("the Tasks panel clips the right rule without moving the date or wrapping the row", () => {
    const state = days();
    state.sidebar.conversations[0]!.tasks = Array.from({ length: 4 }, (_, index) => ({
      id: `child-${index}`, kind: "subagent" as const, title: `Lane ${index} with a fairly long title`, startedAt: Date.now() - 2_000,
    }));
    let besidePanel = 0;
    for (let offset = 0; offset < 60; offset++) {
      state.scrollOffset = offset;
      const shown = frame(state);
      const pane = shown.map(row => row.split(/[│╭╰]/)[0]!.trimEnd());
      pane.forEach((row, index) => {
        // The header's and the composer's separators span the whole row.
        if (!row.includes("──") || /^─+$/.test(row)) return;
        // Every rule row carries its date, and fits the pane beside the panel.
        expect({ offset, row }).toEqual({ offset, row: expect.stringMatching(/^  ─+  [A-Z][a-z]+ \d{1,2}, \d{4}  ─+$/) });
        const date = row.match(/[A-Z][a-z]+ \d{1,2}, \d{4}/)![0]!;
        expect(row.indexOf(date)).toBe(Math.floor((state.layout.chatWidth - date.length) / 2));
        if (shown[index]!.includes("│")) {
          expect(row.length).toBe(state.layout.historyWidth - 2);
          besidePanel++;
        }
      });
    }
    expect(besidePanel).toBeGreaterThan(0);
  });

  test("a panel covering the date shifts it just enough to keep it readable", () => {
    const date = "September 30, 2026";
    const row = stripAnsi(dayDivider(date, 30, 90));
    expect(row.trimEnd()).toEndWith(date);
    expect(row.length).toBe(28);
  });

  test("the history cursor never rests on a divider: j/k across it, gg/G, after Ctrl+O twice", () => {
    const state = days();
    frame(state);
    const onDivider = () => state.historyLineAnchors[state.historyCursor.row]?.segment === "day_separator";
    const press = (char: string) => { handleFocusedKey({ type: "char", char }, state); frame(state); };
    expect(onDivider()).toBe(false);
    press("g"); press("g");
    expect(onDivider()).toBe(false);
    const seen = new Set<number>();
    for (let i = 0; i < state.historyLines.length + 5; i++) {
      press("j");
      seen.add(state.historyCursor.row);
      expect(onDivider()).toBe(false);
    }
    // It passed every divider going down, and does going up.
    const dividers = state.historyLineAnchors.flatMap((anchor, row) => anchor.segment === "day_separator" ? [row] : []);
    expect(dividers.length).toBeGreaterThan(1);
    expect(Math.max(...seen)).toBeGreaterThan(dividers.at(-1)!);
    expect(Math.min(...seen)).toBeLessThan(dividers[1]!);
    for (let i = 0; i < state.historyLines.length + 5; i++) {
      press("k");
      expect(onDivider()).toBe(false);
    }
    press("G");
    expect(onDivider()).toBe(false);
    // Placed on a divider some other way (a view switch keeping its row): moved off it.
    state.historyCursor = { row: dividers.at(-1)!, col: 0 };
    handleFocusedKey({ type: "ctrl-o" }, state); frame(state);
    handleFocusedKey({ type: "ctrl-o" }, state); frame(state);
    expect(onDivider()).toBe(false);
  });
});

test("at local midnight today's info lines become Yesterday's, without a restart", () => {
  const sentTime = new Date(2026, 11, 10, 23, 50).getTime();
  setSystemTime(new Date(2026, 11, 10, 23, 58));
  const state = chatState();
  state.messages.push({ role: "system", text: "Goodnight.", color: "muted", metadata: meta(sentTime, { kind: "sent_message", sent: { route: "terminal" } }) } as Message);
  const info = () => { const all = buildMessageLines(state, 100, { reuseArrays: true }).lines.map(line => stripAnsi(line)); return all[all.findIndex(row => row.includes("Goodnight.")) + 1]; };
  expect(info()).toMatch(/\| 11:50pm$/);
  setSystemTime(new Date(2026, 11, 11, 0, 1));
  expect(info()).toMatch(/\| Yesterday 11:50pm$/);
  setSystemTime();
});

// ── /chat-bubbles: his bubbles at the right (default) or the left ──

describe("his bubbles on the left (/chat-bubbles left)", () => {
  const long = "can you move my gym session tomorrow to the evening, and if the TA hasn't answered about the PS8 extension by noon ping them again";
  const left = (state: RenderState) => { state.chatBubbles = "left"; return state; };
  const bubbleRows = (state: RenderState, segment = "user_content") => {
    const built = buildMessageLines(state, 100);
    return built.lineAnchors.flatMap((anchor, row) => anchor.segment === segment ? [{ raw: built.lines[row]!, plain: stripAnsi(built.lines[row]!), anchor }] : []);
  };
  const textStart = (row: string) => row.length - row.trimStart().length;

  test("defaults to the right", () => {
    expect(chatState().chatBubbles).toBe("right");
  });

  test("his bubble sits at the left edge, its text left-aligned; the agent's messages don't move", () => {
    const state = left(chatState());
    state.messages.push(user(long), reply("On it.", true));
    const bubble = bubbleRows(state);
    expect(bubble.length).toBeGreaterThan(1);
    // The background starts at the history's left margin, the text one cell in, on every row.
    for (const row of bubble) {
      expect(row.raw.startsWith(`  ${theme.userBg}`)).toBe(true);
      expect(textStart(row.plain)).toBe(3);
    }
    // One block (every row the same width), ragged on the right, at most ~70% wide.
    expect(new Set(bubble.map(row => row.plain.length)).size).toBe(1);
    expect(new Set(bubble.map(row => row.plain.trimEnd().length)).size).toBeGreaterThan(1);
    expect(bubble[0]!.plain.length).toBeLessThanOrEqual(2 + 70);
    expect(bubble.map(row => row.plain.trim()).join(" ")).toBe(long);
    // Yank and the cursor read his text from where it is drawn.
    for (const row of bubble) expect(row.anchor.userFlowText?.col).toBe(3);

    const right = chatState();
    right.messages.push(user(long), reply("On it.", true));
    // The day's first bubble keeps its flow rows under the divider its first row brings in (either side).
    const rightBubble = bubbleRows(right);
    expect(rightBubble.length).toBe(bubble.length);
    for (const row of rightBubble) expect(row.anchor.userFlowText?.col).toBe(row.plain.length - row.plain.trimStart().length);
    const agentRows = (s: RenderState) => rows(s).filter(row => !row.includes("gym") && !row.includes("PS8") && !row.includes("noon"));
    expect(agentRows(state)).toEqual(agentRows(right));

    const short = left(chatState());
    short.messages.push(user("ok"));
    expect(rows(short).at(-1)).toBe("   ok");
  });

  test("switching sides redraws the bubbles at once", () => {
    const state = chatState();
    state.messages.push(user("ok"), reply("Done.", true));
    expect(rows(state).find(row => row.includes("ok"))).toMatch(/^ {10,}ok$/);
    state.chatBubbles = "left";
    expect(rows(state).find(row => row.includes("ok"))).toBe("   ok");
    state.chatBubbles = "right";
    expect(rows(state).find(row => row.includes("ok"))).toMatch(/^ {10,}ok$/);
  });

  test("what hangs on his bubble's edge follows it: his reply's quote, the reaction chip, the provenance row", () => {
    const state = left(chatState());
    const quoted: Message = { role: "user", text: "yes do that", metadata: { ...meta(500), endedAt: 500, tokens: 0, messageId: "b2c4d", replyTo: { id: "s7k2q", author: "agent", excerpt: "Want me to book it?", at: 400 } } };
    state.messages = [typed("great, thanks", "k3f9a"), reaction("👍", { id: "k3f9a", excerpt: "great, thanks" }), reply("Reacted.", false), quoted, reply("Booked.", true)];
    const shown = rows(state);
    const thanks = shown.findIndex(row => row.includes("great, thanks"));
    expect(shown[thanks]).toBe("   great, thanks");
    expect(shown[thanks + 1]).toBe("   👍");
    const yes = shown.findIndex(row => row.includes("yes do that"));
    expect(shown[yes - 1]).toBe("  ▎ Want me to book it?");
    expect(shown[yes]).toBe("   yes do that");

    const relayed = left(chatState());
    relayed.showAllMessages = true;
    relayed.messages.push(user("[notification] Discord/paramount · DM\nYeyito [ch:1]\n\n→ Yeyito <@3> [owner]:\nare you there?\n[msg:5]\n\nAction: answer on Discord.", { kind: "external_notification" }), reply("Here.", false));
    const relayRows = rows(relayed);
    const dm = relayRows.findIndex(row => row.includes("are you there?"));
    expect(relayRows[dm]).toBe("   are you there?");
    expect(relayRows[dm + 1]).toBe("  via Discord/paramount | DM");
  });

  test("a message sent mid-turn: the steer bubble, sending…, not delivered and the queue's label sit on the left", () => {
    const running = () => {
      const state = left(chatState());
      state.messages.push(user("hi"), reply("hello", true), at(user("and the flights?"), Date.now() - 3_000));
      state.pendingAI = createPendingAI(Date.now() - 3_000, MODEL);
      return state;
    };
    const state = running();
    state.daemonLinkDown = true;
    openQueuePrompt(state, "and the Copa one?");
    state.queuePrompt!.fromChat = true;
    if (confirmQueueMessage(state).action !== "queue") throw new Error("not queued");
    let shown = rows(state);
    const copa = shown.findIndex(row => row.includes("and the Copa one?"));
    expect(shown[copa]).toBe("   and the Copa one?");
    expect(shown[copa + 1]).toBe("  sending…");
    // Stacked with his message before it (one group), both on the left.
    expect(shown[copa - 1]).toBe("   and the flights?");
    // Ctrl+O: the queue row's label on the left too.
    state.daemonLinkDown = false;
    state.showAllMessages = true;
    shown = rows(state);
    const label = shown.find(row => /queued: (steer|next turn)/.test(row));
    expect(label).toMatch(/^  queued: /);

    const refused = running();
    openQueuePrompt(refused, "book the Copa one");
    refused.queuePrompt!.fromChat = true;
    const result = confirmQueueMessage(refused);
    if (result.action !== "queue") throw new Error("not queued");
    settleRejectedQueueRequest(refused, queueRequestId(result.queueId), "queue full");
    const chat = rows(refused);
    const bubble = chat.findIndex(row => row.includes("book the Copa one"));
    expect(chat[bubble]).toBe("   book the Copa one");
    expect(chat[bubble + 1]).toBe("  ✗ not delivered: queue full");
  });
});

// ── Agents talk through message tools (docs/delegation-models.md) ──

describe("agent messages", () => {
  const PARENT = "paramount-id";
  const CHILD = "child-id";
  /** A subagent's chat: its parent and itself in the sidebar, both chats. */
  function childChat(): RenderState {
    const state = chatState();
    state.convId = CHILD;
    const base = state.sidebar.conversations[0]!;
    state.sidebar.conversations = [
      { ...base, id: PARENT, title: "Paramount" },
      { ...base, id: CHILD, title: "TUI lane", parentConversationId: PARENT },
    ];
    return state;
  }
  /** A parent's chat with its subagent in the sidebar. */
  function parentChat(): RenderState {
    const state = chatState();
    state.convId = PARENT;
    const base = state.sidebar.conversations[0]!;
    state.sidebar.conversations = [
      { ...base, id: PARENT, title: "Paramount" },
      { ...base, id: CHILD, title: "TUI lane", parentConversationId: PARENT },
    ];
    return state;
  }
  const fromChild = (body: string) => user(`[message from exo:${CHILD} (TUI lane), your subagent; woken by: build the chat view]\n\n${body}`, { kind: "exo_send", sourceId: CHILD });
  /** The copy of an exo message to its parent a daemon before Dec 12 2026 left in the sender's transcript. */
  const legacyAgentMeta = (startedAt = 1_500): MessageMetadata =>
    ({ ...meta(startedAt), endedAt: startedAt, kind: "agent_message", agentMessage: { to: PARENT, relation: "parent" } });
  /** A quiet turn that only reported to its parent: the exo call, then its work log. */
  function reportTurn(text: string, startedAt = 1_000): Message {
    return {
      role: "assistant",
      blocks: [
        { type: "tool_call", toolCallId: "e1", toolName: "exo", input: { message: { conversation: "parent", text } }, summary: `message parent: ${text}` },
        { type: "tool_result", toolCallId: "e1", toolName: "exo", output: "{\"status\":\"queued\"}", isError: false },
        { type: "text", text: "Reported to my parent." },
      ],
      metadata: meta(startedAt, { ownerReply: false }),
    } as Message;
  }
  /** Every row, blank ones too (rows() drops them), so a stray gap shows. */
  const allRows = (state: RenderState) => buildMessageLines(state, 100).lines.map(line => stripAnsi(line).trimEnd());

  test("a legacy agent_message entry from history is dropped on load: Chat, Ctrl+O and Ctrl+I show nothing of it", () => {
    const state = childChat();
    pushDisplayEntries(state, [
      { type: "user", text: "[exo delegation] build the chat view", metadata: { ...meta(500), automation: { kind: "exo_send", sourceId: PARENT } } },
      { type: "system", text: "Done: three commits on agent-messages.", color: "muted", metadata: legacyAgentMeta() },
    ]);
    expect(state.messages.map(msg => msg.role)).toEqual(["user"]);
    for (const view of [{}, { showAllMessages: true }, { showAllMessages: true, showTurnWork: true }]) {
      Object.assign(state, view);
      expect(shows(state, "Done: three commits")).toBe(false);
      expect(shows(state, "→ Paramount")).toBe(false);
    }
  });

  test("live, a daemon from before still sends one: dropped, and the turn isn't split there", () => {
    const state = childChat();
    state.messages.push(at(user("status?"), Date.now() - 3_000));
    state.pendingAI = createPendingAI(Date.now() - 3_000, MODEL);
    state.pendingAI.blocks.push({ type: "tool_call", toolCallId: "e1", toolName: "exo", input: { message: { conversation: "parent", text: "x" } }, summary: "" });
    handleSystemMessage({ type: "system_message", convId: state.convId!, text: "Halfway there.", color: "muted", metadata: legacyAgentMeta(Date.now()) }, state);
    expect(state.messages).toHaveLength(1);
    expect(state.pendingAI.blocks).toHaveLength(1);
    expect(shows(state, "Halfway there.")).toBe(false);
  });

  test("in the chat a turn whose only output was its report leaves nothing: no info row, no blank gap", () => {
    const state = childChat();
    state.messages = [sent("Earlier note.")];
    const before = allRows(state);
    state.messages = [sent("Earlier note."), user("[exo delegation] go on", { kind: "exo_send", sourceId: PARENT }), reportTurn("Done: three commits.", 2_000)];
    expect(allRows(state)).toEqual(before);
    expect(rows(state).some(row => row.includes(chatModelName(MODEL)))).toBe(true);
    expect(rows(state).filter(row => row.includes(chatModelName(MODEL)))).toHaveLength(1);
  });

  describe("a chat only agents ran (agent chat)", () => {
    const brief = (text: string, startedAt = 500) => at(user(text, { kind: "exo_send", sourceId: PARENT }), startedAt);
    const GRANDCHILD = "grandchild-id";
    function withGrandchild(state: RenderState): RenderState {
      const base = state.sidebar.conversations[0]!;
      state.sidebar.conversations.push({ ...base, id: GRANDCHILD, title: "Probe", parentConversationId: CHILD });
      return state;
    }

    test("shows its brief as an automated bubble from the parent and its reports as its messages; the work log stays out", () => {
      const state = childChat();
      state.messages = [brief("Build the chat view."), reportTurn("Done: three commits.", 2_000)];
      const shown = rows(state);
      expect(shown.some(row => row.includes("Build the chat view."))).toBe(true);
      expect(shown.some(row => /from Paramount · \S/.test(row))).toBe(true);
      expect(shown.some(row => row.trim() === "Done: three commits.")).toBe(true);
      expect(shown.some(row => row.includes(`${chatModelName(MODEL)} | → Paramount`))).toBe(true);
      expect(shows(state, "Reported to my parent.")).toBe(false);
    });

    test("agent chat folds a failed send when the full tool history is loaded", () => {
      const state = childChat();
      const report = reportTurn("Delivered.");
      if (report.role !== "assistant") throw new Error("missing report");
      report.blocks.unshift(
        { type: "tool_call", toolCallId: "failed", toolName: "exo", input: { message: { conversation: "parent", text: "Did not arrive." } }, summary: "" },
        { type: "tool_result", toolCallId: "failed", toolName: "exo", output: "refused", isError: true },
      );
      state.messages = [brief("Start."), report];
      expect(shows(state, "Delivered.")).toBe(true);
      expect(shows(state, "Did not arrive.")).toBe(false);
      state.showTurnWork = true;
      expect(shows(state, "Did not arrive.")).toBe(true);
    });

    test("later failed sends with a reused id do not retract a delivered report", () => {
      const state = childChat();
      const retry = reportTurn("Refused.", 2_000);
      if (retry.role !== "assistant") throw new Error("missing retry");
      retry.blocks = retry.blocks.slice(0, 1);
      state.messages = [brief("Start."), reportTurn("Delivered."), retry];
      state.pendingAI = createPendingAI(2_000, MODEL);
      state.pendingAI.blocks.push({ type: "tool_result", toolCallId: "e1", toolName: "exo", output: "refused", isError: true });
      expect(shows(state, "Delivered.")).toBe(true);
      expect(shows(state, "Refused.")).toBe(false);
      state.messages.push(state.pendingAI);
      state.pendingAI = null;
      expect(shows(state, "Delivered.")).toBe(true);
      expect(shows(state, "Refused.")).toBe(false);
    });

    test("agent chat retracts a send when its error arrives after an inline reminder", () => {
      const state = childChat();
      const report = reportTurn("Attempted.");
      if (report.role !== "assistant") throw new Error("missing report");
      report.blocks = report.blocks.slice(0, 1);
      state.messages = [brief("Start."), report, { role: "system", text: "Reminder", metadata: meta(1_500, { reminder: true }) }];
      state.pendingAI = createPendingAI(1_000, MODEL);
      expect(shows(state, "Attempted.")).toBe(true);
      state.pendingAI.blocks.push({ type: "tool_result", toolCallId: "e1", toolName: "exo", output: "refused", isError: true });
      expect(shows(state, "Attempted.")).toBe(false);
      state.messages.push(state.pendingAI);
      state.pendingAI = null;
      expect(shows(state, "Attempted.")).toBe(false);
    });

    test("agent chat refreshes a cached recipient when its title arrives before the brief loads", () => {
      const state = childChat();
      state.historyHasOlder = true;
      state.historyStartIndex = 3;
      state.messages = [reportTurn("Delivered.")];
      expect(shows(state, "→ Paramount")).toBe(true);
      state.sidebar.conversations = state.sidebar.conversations.map(conv => conv.id === PARENT ? { ...conv, title: "New title" } : conv);
      expect(shows(state, "→ New title")).toBe(true);
    });

    test("a long brief shows only its start, by lines and by length; Ctrl+O shows it whole", () => {
      const state = childChat();
      const lines = Array.from({ length: 10 }, (_, i) => `step ${i + 1}`);
      state.messages = [brief(lines.join("\n")), reportTurn("Done.", 2_000)];
      expect(shows(state, "step 6 …")).toBe(true);
      expect(shows(state, "step 7")).toBe(false);
      state.showAllMessages = true;
      expect(shows(state, "step 10")).toBe(true);
      const paragraph = Array.from({ length: 200 }, (_, i) => `word${i}`).join(" ");
      state.showAllMessages = false;
      state.messages = [brief(paragraph), reportTurn("Done.", 2_000)];
      expect(shows(state, "word20")).toBe(true);
      expect(shows(state, "word150")).toBe(false);
      expect(rows(state).some(row => row.trimEnd().endsWith("…"))).toBe(true);
    });

    test("its own subagents' traffic stays out: the brief it sent one and that one's report", () => {
      const state = withGrandchild(childChat());
      const delegate: Message = {
        role: "assistant",
        blocks: [{ type: "tool_call", toolCallId: "d1", toolName: "exo", input: { message: { conversation: GRANDCHILD, text: "Probe the cache." } }, summary: "" }],
        metadata: meta(1_000, { ownerReply: false }),
      } as Message;
      const report = at(user(`[message from exo:${GRANDCHILD} (Probe), your subagent; woken by: its task]\n\nCache is cold.`, { kind: "exo_send", sourceId: GRANDCHILD }), 1_500);
      state.messages = [brief("Build the chat view."), delegate, report, reportTurn("Done.", 2_000)];
      expect(shows(state, "Probe the cache.")).toBe(false);
      expect(shows(state, "Cache is cold.")).toBe(false);
      expect(shows(state, "Done.")).toBe(true);
    });

    test("once he writes in it, it is his chat: agent traffic stays out as before", () => {
      const state = childChat();
      state.messages = [brief("Build the chat view."), reportTurn("Done: three commits.", 2_000), at(user("how is it going?"), 3_000)];
      expect(shows(state, "Build the chat view.")).toBe(false);
      expect(shows(state, "Done: three commits.")).toBe(false);
      expect(shows(state, "how is it going?")).toBe(true);
    });

    test("a live turn shows the Working row", () => {
      const state = childChat();
      state.messages = [brief("Build the chat view.", Date.now() - 3_000)];
      state.pendingAI = createPendingAI(Date.now() - 3_000, MODEL);
      state.pendingAI.blocks.push({ type: "text", text: "thinking out loud" });
      expect(rows(state).some(row => row.includes("Working"))).toBe(true);
      expect(shows(state, "thinking out loud")).toBe(false);
    });
  });

  test("Ctrl+O shows the turn's work log, not the message; Ctrl+I shows it through the exo call", () => {
    const state = childChat();
    state.messages = [user("[exo delegation] go on", { kind: "exo_send", sourceId: PARENT }), reportTurn("Done: three commits.")];
    state.showAllMessages = true;
    expect(shows(state, "Reported to my parent.")).toBe(true);
    expect(shows(state, "Done: three commits.")).toBe(false);
    expect(shows(state, "→ Paramount")).toBe(false);
    state.showTurnWork = true;
    expect(shows(state, "Done: three commits.")).toBe(true);
  });

  test("in the parent's chat a child's message stays out, as other automated input does", () => {
    const state = parentChat();
    state.messages = [user("build it"), sent("Delegated."), fromChild("Done: three commits."), reply("Noted.", false)];
    expect(shows(state, "Done: three commits.")).toBe(false);
    expect(shows(state, "TUI lane")).toBe(false);
    expect(shows(state, "Delegated.")).toBe(true);
  });

  test("in the parent's Messages view it reads as from the child: provenance above, the body in full, no header", () => {
    const state = parentChat();
    state.showAllMessages = true;
    state.messages = [user("build it"), sent("Delegated."), fromChild("Done: three commits.\n\nAll tests pass."), reply("Noted.", false)];
    const shown = rows(state);
    const body = shown.findIndex(row => row.includes("Done: three commits."));
    expect(body).toBeGreaterThan(0);
    expect(shown[body - 1]).toMatch(/^\s*← TUI lane \| woken by: build the chat view$/);
    expect(shows(state, "All tests pass.")).toBe(true);
    expect(shows(state, "[message from exo:")).toBe(false);
  });
});

// His rule (Dec 23 2026): the order messages were sent in, with no trace of the queue.
describe("chat order: when each message was sent, queued or not", () => {
  afterEach(() => setSystemTime());
  const T = Date.now() - 60_000;
  function sentAt(text: string, startedAt: number, id = "l9lxp"): Message {
    return { role: "system", text, color: "muted", metadata: { ...meta(startedAt), endedAt: startedAt, kind: "sent_message", sent: { route: "terminal", id } } } as Message;
  }
  /** His message as the daemon stores it: delivered at `startedAt`, queued at `queuedAt`. */
  function delivered(text: string, messageId: string, queuedAt: number, startedAt: number): Message {
    return { role: "user", text, metadata: { ...meta(startedAt), endedAt: startedAt, tokens: 0, messageId, queueEntryId: `q-${messageId}`, queuedAt } };
  }
  const work = (startedAt: number): Message => ({ role: "assistant", blocks: [{ type: "tool_call", toolCallId: `c${startedAt}`, toolName: "bash", input: {}, summary: "ls" }, { type: "tool_result", toolCallId: `c${startedAt}`, toolName: "bash", output: "ok", isError: false }], metadata: meta(T) });
  /** The Dec 11 case: he queued "like wtf" before the agent's send, the turn took it after. */
  function burst(): RenderState {
    const state = chatState();
    state.messages = [
      { ...typed("why is it broken", "a1b2c"), metadata: { ...meta(T), endedAt: T, tokens: 0, messageId: "a1b2c" } } as Message,
      work(T),
      sentAt("On it: the build broke.", T + 50_000),
      work(T),
      delivered("like wtf that's my job", "o6kmn", T + 43_000, T + 54_000),
      reply("Logged.", false, T),
    ];
    return state;
  }
  const order = (state: RenderState, texts: string[]) => {
    const shown = rows(state);
    return texts.map(text => shown.findIndex(row => row.includes(text)));
  };

  /** Dec 23 2026: three messages in a row, and a reply that went out while the last two waited. */
  const D = Date.parse("2026-12-23T21:11:00.398Z");
  const [second, third, answer] = [D + 7_343, D + 9_326, D + 11_758];
  const burstTexts = ["I could still go tomorrow no?", "idk the thing is I can't connect to wifi", "so I'm disconnected", "Not irrational."];
  const answered = () => {
    const msg = sentAt("Not irrational. Give the phone 5 minutes.", answer, "3je93");
    msg.metadata!.sent!.replyTo = { id: "a1111", author: "owner", excerpt: burstTexts[0]!, at: D };
    return msg;
  };
  const inOrder = (state: RenderState, texts: string[]) => {
    const at = order(state, texts);
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((x, y) => x - y));
  };
  /** Everything on screen but the Working row's spinner and clock. */
  const frame = (state: RenderState) => buildMessageLines(state, 100).lines.map(line => stripAnsi(line).trimEnd()).map(row => /^  . Working/.test(row) ? "  Working" : row);

  test("three messages in a row and a reply sent after them: that order while they wait, once taken, and on reopen", () => {
    setSystemTime(new Date(answer + 1_000));
    const state = chatState();
    state.provider = "anthropic";
    state.messages = [at(wake("report"), D - 20_000), delivered(burstTexts[0]!, "a1111", D, D + 6_000)];
    state.pendingAI = createPendingAI(D - 20_000, MODEL);
    state.queuedMessages = [second, third].map((createdAt, index) => ({ id: `q-b${index}`, convId: state.convId!, text: burstTexts[index + 1]!, timing: "next-turn" as const, source: "daemon" as const, createdAt }));
    state.pendingAI.blocks.push({ type: "tool_call", toolCallId: "s1", toolName: "send_user_message", input: {}, summary: "" });
    const entry = answered();
    handleSystemMessage({ type: "system_message", convId: state.convId!, text: (entry as { text: string }).text, color: "muted", metadata: entry.metadata! }, state);
    inOrder(state, burstTexts);
    const waiting = frame(state);
    // His three stack as one group; the reply has its quote and one info line, 11s after the first.
    expect(waiting.filter(row => /I could still|idk the thing|so I'm/.test(row) && !row.startsWith("▎") && !row.includes("▎"))).toHaveLength(3);
    const first = waiting.findIndex(row => row.endsWith(burstTexts[0]!));
    expect(waiting.slice(first + 1, first + 3).map(row => row.trim())).toEqual([burstTexts[1]!, burstTexts[2]!]);
    expect(waiting.some(row => /\| 11s \|/.test(row))).toBe(true);

    // The turn takes them one after the other: nothing on screen changes.
    for (const [index, queuedAt] of [second, third].entries()) {
      handleUserMessage({ type: "user_message", convId: state.convId!, text: burstTexts[index + 1]!, queueId: `q-b${index}`, startedAt: answer + 500 + index, queuedAt, messageId: `b${index}c3d` }, state);
      expect(frame(state)).toEqual(waiting);
    }
    // The turn ends, and a reopened copy (another client, no cached rows) reads the same.
    state.messages.push(reply("Logged.", false, D - 20_000));
    state.pendingAI = null;
    const done = waiting.filter(row => row !== "  Working");
    while (done.at(-1) === "") done.pop();
    const trimmed = (rows: string[]) => { while (rows.at(-1) === "") rows.pop(); return rows; };
    expect(trimmed(frame(state))).toEqual(done);
    const reopened = chatState();
    reopened.messages = [...state.messages];
    expect(trimmed(frame(reopened))).toEqual(done);
    // The transcript itself keeps the order the model saw.
    expect(state.messages.findIndex(isSent)).toBeLessThan(state.messages.findIndex(msg => msg.metadata?.queueEntryId === "q-b0"));
  });
  const isSent = (msg: Message) => msg.metadata?.kind === "sent_message";

  test("his message and the agent's on different pages: in order once both are loaded, however the pages came", () => {
    setSystemTime(new Date(answer + 60_000));
    const all = [
      at(user("earlier"), D - 60_000), { ...reply("earlier answer", true, D - 60_000) },
      delivered(burstTexts[0]!, "a1111", D, D + 6_000), work(D + 6_000), answered(), work(D + 6_000),
      delivered(burstTexts[1]!, "b1111", second, answer + 400), delivered(burstTexts[2]!, "c1111", third, answer + 401), work(D + 6_000),
      sentAt("Try the VPN.", answer + 20_000, "zz111"), reply("Logged.", false, D + 6_000),
    ];
    const whole = chatState();
    whole.messages = [...all];
    inOrder(whole, ["earlier answer", ...burstTexts, "Try the VPN."]);
    for (let cut = 1; cut < all.length; cut++) {
      const state = chatState();
      state.historyHasOlder = true;
      state.historyStartIndex = cut;
      state.messages = all.slice(cut);
      buildMessageLines(state, 100);
      state.messages = [...all.slice(0, cut), ...state.messages];
      state.historyHasOlder = false;
      state.historyStartIndex = 0;
      expect({ cut, rows: frame(state) }).toEqual({ cut, rows: frame(whole) });
    }
  });

  test("rows kept from the frame before are the rows a fresh build draws, at every step of a turn", () => {
    setSystemTime(new Date(answer + 60_000));
    const state = chatState();
    const queue = (id: string, text: string, createdAt: number) => ({ id, convId: state.convId!, text, timing: "next-turn" as const, source: "daemon" as const, createdAt });
    const check = (step: string) => {
      const fresh = chatState();
      Object.assign(fresh, { messages: [...state.messages], queuedMessages: state.queuedMessages, pendingAI: state.pendingAI });
      expect({ step, rows: buildMessageLines(state, 100, { reuseArrays: true }).lines.slice() }).toEqual({ step, rows: buildMessageLines(fresh, 100).lines });
    };
    state.messages = [at(user("go"), D - 9_000), { ...reply("Older reply.", true, D - 9_000) }, at(user("start"), D)];
    state.pendingAI = createPendingAI(D, MODEL);
    check("running");
    state.queuedMessages = [queue("q1", "one", D + 1_000)];
    check("one waits");
    state.messages.push(work(D), sentAt("Update A", D + 2_000, "aa111"));
    check("update after it");
    state.queuedMessages = [...state.queuedMessages, queue("q2", "two", D + 3_000)];
    state.messages.push(work(D), sentAt("Update B", D + 4_000, "bb111"));
    check("two wait");
    state.queuedMessages = state.queuedMessages.slice(1);
    state.messages.push({ ...delivered("one", "one11", D + 1_000, D + 5_000), metadata: { ...delivered("one", "one11", D + 1_000, D + 5_000).metadata!, queueEntryId: "q1" } } as Message);
    check("first taken");
    state.queuedMessages = [];
    state.messages.push({ ...delivered("two", "two11", D + 3_000, D + 5_001), metadata: { ...delivered("two", "two11", D + 3_000, D + 5_001).metadata!, queueEntryId: "q2" } } as Message);
    check("second taken");
    inOrder(state, ["start", "one", "Update A", "two", "Update B"]);
    state.messages.push({ role: "assistant", blocks: [{ type: "text", text: "All done." }], metadata: meta(D, { endedAt: D + 9_000, ownerReply: true }) });
    state.pendingAI = null;
    check("done");
    inOrder(state, ["start", "one", "Update A", "two", "Update B", "All done."]);
  });

  test("a stop or an error after his waiting message stays after it", () => {
    const state = chatState();
    const stop: Message = { role: "system", text: "✗ Interrupted", color: "error", metadata: { ...meta(T + 20_000), endedAt: T + 20_000, tokens: 0 } } as Message;
    state.messages = [at(user("start"), T), work(T), stop];
    state.queuedMessages = [{ id: "q-n1", convId: state.convId!, text: "wait, one more thing", timing: "next-turn", source: "daemon", createdAt: T + 10_000 }];
    const texts = ["start", "wait, one more thing", "✗ Interrupted"];
    inOrder(state, texts);
    state.queuedMessages = [];
    state.messages.push(delivered("wait, one more thing", "n1", T + 10_000, T + 21_000), sentAt("Sure.", T + 30_000));
    inOrder(state, [...texts, "Sure."]);
  });

  test("waiting messages with different timings show in the order he sent them", () => {
    const state = chatState();
    state.messages = [at(user("start"), T)];
    state.pendingAI = createPendingAI(T, MODEL);
    state.queuedMessages = (["message-end", "next-turn", "steer"] as const).map((timing, index) => ({ id: timing, convId: state.convId!, text: `follow-up ${index}`, timing, source: "daemon" as const, createdAt: T + index * 1_000 }));
    inOrder(state, ["start", "follow-up 0", "follow-up 1", "follow-up 2"]);
    // Taken out of order: still as he sent them.
    state.queuedMessages = state.queuedMessages.slice(0, 1);
    state.messages.push(delivered("follow-up 1", "f1", T + 1_000, T + 5_000), delivered("follow-up 2", "f2", T + 2_000, T + 5_001));
    inOrder(state, ["start", "follow-up 0", "follow-up 1", "follow-up 2"]);
  });

  test("Working and the reply's time count from when he sent it, before and after the turn takes it", () => {
    const now = T + 30_000;
    setSystemTime(new Date(now));
    const state = chatState();
    state.messages = [at(wake("report"), T)];
    state.pendingAI = createPendingAI(T, MODEL);
    state.queuedMessages = [{ id: "q-w1", convId: state.convId!, text: "you there?", timing: "next-turn", source: "daemon", createdAt: T + 10_000 }];
    expect(rows(state).at(-1)).toMatch(/Working · 20s$/);
    state.queuedMessages = [];
    state.messages.push(delivered("you there?", "w1", T + 10_000, T + 29_000));
    expect(rows(state).at(-1)).toMatch(/Working · 20s$/);
    // It starts a turn of its own instead: the same clock.
    state.pendingAI = createPendingAI(T + 29_000, MODEL);
    expect(rows(state).at(-1)).toMatch(/Working · 20s$/);
    state.messages.push(sentAt("Here.", now));
    expect(rows(state).some(row => / \| 20s \| /.test(row))).toBe(true);
    state.messages.pop();
    state.pendingAI = null;
    state.messages.push(reply("Here.", true, T + 29_000));
    (state.messages.at(-1)!.metadata as MessageMetadata).endedAt = now;
    expect(rows(state).some(row => / \| 20s \| /.test(row))).toBe(true);
  });

  test("a message he sent after the agent's stays below it", () => {
    const state = burst();
    state.messages[4] = delivered("like wtf that's my job", "o6kmn", T + 51_000, T + 54_000);
    const [agent, his] = order(state, ["On it:", "like wtf"]);
    expect(agent).toBeLessThan(his);
  });

  test("queued prompts taken together sit either side of an update sent between them", () => {
    const state = burst();
    state.messages.splice(5, 0,
      delivered("second", "p1p1p", T + 45_000, T + 54_000),
      delivered("third, after", "p2p2p", T + 52_000, T + 54_000));
    inOrder(state, ["why is it broken", "like wtf", "second", "On it:", "third, after"]);
  });

  test("Ctrl+O keeps the transcript order", () => {
    const state = burst();
    state.showAllMessages = true;
    const [agent, his] = order(state, ["On it:", "like wtf"]);
    expect(agent).toBeGreaterThan(-1);
    expect(agent).toBeLessThan(his);
  });

  test("r on the delivered bubble and on the agent's message quotes each", () => {
    const state = burst();
    const built = buildMessageLines(state, 100);
    state.historyLines = built.lines;
    state.historyLineAnchors = built.lineAnchors;
    const rowOf = (text: string) => built.lines.findIndex(line => stripAnsi(line).includes(text));
    expect(chatMessageQuote(state, built.lineAnchors[rowOf("like wtf")]!.owner)).toMatchObject({ id: "o6kmn", author: "owner" });
    expect(chatMessageQuote(state, built.lineAnchors[rowOf("On it:")]!.owner)).toMatchObject({ id: "l9lxp", author: "agent" });
  });

  test("the agent's message keeps its own time working, from his first message to the send", () => {
    const state = burst();
    const shown = rows(state);
    const agent = shown.findIndex(row => row.includes("On it:"));
    expect(shown[agent + 1]).toMatch(/\| 50s \|/);
  });

  test("a loaded delivery supersedes its queue shadow and older repeated deliveries", () => {
    const state = chatState();
    const prompt = "check this screenshot";
    state.queuedMessages.push({ id: "q-aa111", convId: state.convId!, text: prompt, timing: "next-turn", source: "daemon", createdAt: T });
    const count = () => rows(state).filter(row => row.includes(prompt)).length;
    expect(count()).toBe(1);
    state.messages.push(delivered(prompt, "aa111", T, T + 1000));
    expect(count()).toBe(1);
    state.messages.unshift(delivered(prompt, "aa111", T, T + 500));
    expect(count()).toBe(1);
    // The same text sent intentionally with another id still shows.
    state.messages.push(delivered(prompt, "bb222", T + 2000, T + 3000));
    expect(count()).toBe(2);
    expect(state.messages).toHaveLength(3);
    state.queuedMessages = [];
    state.showTurnWork = true;
    expect(count()).toBe(3);
  });

  test("partly delivering a batch keeps both bubbles above the later update", () => {
    const state = chatState();
    state.messages.push(at(user("start"), T), sentAt("Progress update", T + 20_000));
    state.pendingAI = createPendingAI(T, MODEL);
    for (const text of ["first follow-up", "second follow-up"]) {
      state.queuedMessages.push({ id: text, convId: state.convId!, text, timing: "next-turn", source: "daemon", createdAt: T + 10_000 });
    }
    const visible = () => rows(state).map(row => row.trim()).filter(row => /follow-up|Progress update/.test(row));
    const expected = ["first follow-up", "second follow-up", "Progress update"];
    expect(visible()).toEqual(expected);
    for (const id of ["a1111", "a2222"]) {
      const entry = state.queuedMessages.shift()!;
      state.messages.push(delivered(entry.text, id, entry.createdAt!, T + 30_000));
      expect(visible()).toEqual(expected);
    }
  });

  test("a hidden report in between changes nothing", () => {
    const state = chatState();
    state.messages.push(at(user("start"), T), sentAt("Progress update", T + 20_000), at(wake("report"), T + 30_000));
    state.pendingAI = createPendingAI(T, MODEL);
    state.queuedMessages.push({ id: "q", convId: state.convId!, text: "my follow-up", timing: "next-turn", source: "daemon", createdAt: T + 10_000 });
    const waiting = order(state, ["my follow-up", "Progress update"]);
    state.queuedMessages = [];
    state.messages.push(delivered("my follow-up", "b2c3d", T + 10_000, T + 40_000));
    expect(waiting).toEqual(order(state, ["my follow-up", "Progress update"]));
    expect(waiting[0]).toBeGreaterThan(-1);
    expect(waiting[0]).toBeLessThan(waiting[1]!);
  });

  test("live: an update sent after his waiting message goes below it, and stays there when the turn takes it", () => {
    const state = chatState();
    const start = Date.now() - 10_000;
    state.messages = [at(user("why is it broken"), start)];
    state.pendingAI = createPendingAI(start, MODEL);
    openQueuePrompt(state, "like wtf that's my job");
    state.queuePrompt!.fromChat = true;
    const queued = confirmQueueMessage(state);
    if (queued.action !== "queue") throw new Error("not queued");
    const queuedAt = state.queuedMessages[0]!.createdAt!;
    // The daemon's queue snapshot has it.
    state.queuedMessages = state.queuedMessages.map(({ optimistic: _, ...entry }) => entry);
    state.pendingAI.blocks.push({ type: "tool_call", toolCallId: "s1", toolName: "send_user_message", input: {}, summary: "" });
    handleSystemMessage({ type: "system_message", convId: state.convId!, text: "On it: the build broke.", color: "muted", metadata: { ...meta(queuedAt + 1), endedAt: queuedAt + 1, kind: "sent_message", sent: { route: "terminal", id: "l9lxp" } } }, state);
    const live = (texts: string[]) => {
      const shown = rows(state);
      return texts.map(text => text === "Working" ? shown.findIndex(row => /^  . Working/.test(row)) : shown.findIndex(row => row.includes(text)));
    };
    let [first, wtf, agent, working] = live(["why is it broken", "like wtf", "On it:", "Working"]);
    expect(first).toBeGreaterThan(-1);
    expect(first).toBeLessThan(wtf);
    expect(wtf).toBeLessThan(agent);
    expect(agent).toBeLessThan(working);
    // The turn takes it: the echo carries when he queued it.
    handleUserMessage({ type: "user_message", convId: state.convId!, text: "like wtf that's my job", queueId: queued.queueId, startedAt: queuedAt + 4_000, queuedAt, messageId: "o6kmn" }, state);
    expect(state.queuedMessages).toEqual([]);
    expect(state.messages.at(-1)!.metadata?.queuedAt).toBe(queuedAt);
    [first, wtf, agent, working] = live(["why is it broken", "like wtf", "On it:", "Working"]);
    expect(first).toBeGreaterThan(-1);
    expect(first).toBeLessThan(wtf);
    expect(wtf).toBeLessThan(agent);
    expect(agent).toBeLessThan(working);
  });
});
