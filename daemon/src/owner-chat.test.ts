import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as commands from "./commands";
import { exocortexConfigPath } from "@exocortex/shared/config";
import { combineMessageMetadata, createMessageMetadata, type StoredMessage } from "./messages";
import { findChatTarget, isSingleEmoji, ownerPresent, pushToOwner, resetOwnerPresenceForTest, setClientPresence, turnAnswersOwner } from "./owner-chat";
import { REACTION_KIND, SENT_MESSAGE_KIND, chatMessageId, splitOwnerMessageId, withOwnerMessageId } from "@exocortex/shared/messages";

const RELAY = "[notification] Discord/paramount · DM\nYeyito [ch:1]\n\n→ Yeyito <@3> [owner]:\nping\n[msg:5]";
const meta = (extra: Record<string, unknown> = {}) => ({ ...createMessageMetadata(1, "m"), ...extra });
const owner = (text = "hi"): StoredMessage => ({ role: "user", content: text, metadata: meta() });
const wake = (text = "[chrono wake: x]"): StoredMessage => ({ role: "user", content: text, metadata: meta({ automation: { kind: "chrono_wake" } }) });
const ai = (ownerReply?: boolean): StoredMessage => ({
  role: "assistant", content: [{ type: "text", text: "a" }],
  metadata: meta(ownerReply === undefined ? { endedAt: 2 } : { endedAt: 2, ownerReply }),
});
const toolResult: StoredMessage = { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }], metadata: null };

afterEach(() => {
  resetOwnerPresenceForTest();
  rmSync(exocortexConfigPath(), { force: true });
});

describe("which turn answers the owner", () => {
  test("his message waits until a turn stamped after it", () => {
    expect(turnAnswersOwner([owner()])).toBe(true);
    expect(turnAnswersOwner([owner(), ai(true), wake()])).toBe(false);
    expect(turnAnswersOwner([owner(), ai(true), wake(), ai(false), owner("again")])).toBe(true);
  });

  test("unstamped turns (interrupted, suspended, older history) don't answer him", () => {
    expect(turnAnswersOwner([owner(), ai(), { role: "system", content: "✗ Daemon restarted", metadata: null }, wake("[daemon restarted]")])).toBe(true);
    expect(turnAnswersOwner([owner(), ai(), toolResult, ai()])).toBe(true);
  });

  test("tool results, wakes and notifications are not his chat, his own relayed Discord message included", () => {
    expect(turnAnswersOwner([wake(), toolResult])).toBe(false);
    expect(turnAnswersOwner([{ role: "user", content: RELAY.replace(" [owner]", ""), metadata: meta({ automation: { kind: "external_notification" } }) }])).toBe(false);
    expect(turnAnswersOwner([{ role: "user", content: RELAY, metadata: meta({ automation: { kind: "external_notification" } }) }])).toBe(false);
    expect(turnAnswersOwner([{ role: "user", content: "do x", metadata: meta({ automation: { kind: "exo_send", sourceId: "p" } }) }])).toBe(false);
  });

  test("the turn's own pending messages count first", () => {
    expect(turnAnswersOwner([owner(), ai(true)], [owner("mid-turn"), ai()])).toBe(true);
    expect(turnAnswersOwner([owner()], [ai()])).toBe(true);
    expect(turnAnswersOwner([wake()], [ai()])).toBe(false);
  });

  test("a message sent to him or a reaction answers him", () => {
    const sent: StoredMessage = { role: "system", content: "done", metadata: meta({ kind: SENT_MESSAGE_KIND, sent: { route: "terminal", id: "aaaaa" } }) };
    const reaction: StoredMessage = { role: "system", content: 'reacted 👍 to "hi"', metadata: meta({ kind: REACTION_KIND, reaction: { emoji: "👍", target: { id: "bbbbb", author: "owner", excerpt: "hi", at: 1 } } }) };
    const work: StoredMessage = { role: "assistant", content: [{ type: "tool_use", id: "w", name: "bash", input: {} }], metadata: meta() };
    const reacting: StoredMessage = { role: "assistant", content: [{ type: "tool_use", id: "r", name: "mcp__exocortex__react_to_message", input: {} }], metadata: meta() };
    expect(turnAnswersOwner([owner()], [ai(), sent, ai()])).toBe(false);
    expect(turnAnswersOwner([owner()], [reacting, toolResult, reaction, ai()])).toBe(false);
    expect(turnAnswersOwner([owner()], [reacting, toolResult, reaction, work, toolResult, ai()])).toBe(false);
    // His steer after a send still waits.
    expect(turnAnswersOwner([owner()], [sent, owner("and also?"), ai()])).toBe(true);
  });

  test("his WhatsApp /ai is a notification, answered on WhatsApp", () => {
    const relay = "[notification] WhatsApp · owner /ai\n+1 [chat:1@s.whatsapp.net]\n\n→ Owner <1@s> [owner]:\n/ai hi\n[msg:3AC8]\n\nAction: reply.";
    expect(turnAnswersOwner([{ role: "user", content: relay, metadata: meta({ automation: { kind: "external_notification" } }) }])).toBe(false);
  });

  test("a combined display entry stays a reply when any fragment answered him", () => {
    expect(combineMessageMetadata(meta({ ownerReply: true }), meta({ startedAt: 5, ownerReply: false }))?.ownerReply).toBe(true);
    expect(combineMessageMetadata(meta({ ownerReply: false }), meta({ startedAt: 5 }))?.ownerReply).toBe(false);
    expect(combineMessageMetadata(meta(), meta({ startedAt: 5 }))?.ownerReply).toBeUndefined();
  });
});

describe("presence", () => {
  test("a focused terminal used recently is presence; unfocused or idle is away", () => {
    const now = 1_000_000_000;
    expect(ownerPresent(now)).toBe(false);
    setClientPresence("a", { focused: false, lastInputAt: now });
    expect(ownerPresent(now)).toBe(false);
    setClientPresence("b", { focused: true, lastInputAt: now - 11 * 60_000 });
    expect(ownerPresent(now)).toBe(false);
    setClientPresence("b", { focused: null, lastInputAt: now - 60_000 });
    expect(ownerPresent(now)).toBe(true);
  });

  test("awayAfterMs sets the idle window", () => {
    mkdirSync(dirname(exocortexConfigPath()), { recursive: true });
    writeFileSync(exocortexConfigPath(), JSON.stringify({ ownerMessages: { awayAfterMs: 1000 } }));
    setClientPresence("a", { focused: true, lastInputAt: 0 });
    expect(ownerPresent(999)).toBe(true);
    expect(ownerPresent(1001)).toBe(false);
  });
});

describe("push", () => {
  test("no command configured: nothing runs", async () => {
    expect(await pushToOwner({ convId: "c", title: "t", message: "m", attachmentPaths: [] })).toBeNull();
  });

  test("the command gets the message on stdin and the conversation in its environment", async () => {
    const dir = mkdtempSync(join(tmpdir(), "owner-push-"));
    try {
      const out = join(dir, "out");
      mkdirSync(dirname(exocortexConfigPath()), { recursive: true });
      writeFileSync(exocortexConfigPath(), JSON.stringify({ ownerMessages: { push: {
        command: ["sh", "-c", `{ cat; printf '\\n%s|%s|%s' "$EXOCORTEX_CONVERSATION_ID" "$EXOCORTEX_CONVERSATION_TITLE" "$EXOCORTEX_ATTACHMENTS"; } > "${out}"`],
      } } }));
      const outcome = await pushToOwner({ convId: "c1", title: "Paramount", message: "hello **there**", attachmentPaths: ["/a.png", "/b.png"] });
      expect(outcome).toEqual({ ok: true });
      expect(readFileSync(out, "utf8")).toBe("hello **there**\nc1|Paramount|/a.png\n/b.png");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("push returns at its deadline even when stopping the sender does not close its pipes", async () => {
    const timeoutMs = 48_765;
    mkdirSync(dirname(exocortexConfigPath()), { recursive: true });
    writeFileSync(exocortexConfigPath(), JSON.stringify({ ownerMessages: { push: { command: ["fake-push"], timeoutMs } } }));
    const sender = Promise.withResolvers<commands.CommandResult>();
    const run = spyOn(commands, "runCommand").mockReturnValue(sender.promise);
    const timers = spyOn(globalThis, "setTimeout");
    try {
      const push = pushToOwner({ convId: "c", title: "", message: "m", attachmentPaths: [] });
      const deadline = timers.mock.calls.find(([, ms]) => ms === timeoutMs);
      expect(deadline).toBeDefined();
      (deadline![0] as () => void)();
      const result = await Promise.race([push, new Promise(resolve => setImmediate(() => resolve("still waiting")))]);
      expect(result).toMatchObject({ ok: false, reason: expect.stringContaining("timed out") });
      expect(run.mock.calls[0]![1]?.timeoutMs).toBe(timeoutMs);
      expect(run).toHaveBeenCalledTimes(1);
    } finally {
      sender.resolve({ exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), signal: null, timedOut: false });
      timers.mockRestore();
      run.mockRestore();
    }
  });

  test("a failing command reports its last stderr line", async () => {
    mkdirSync(dirname(exocortexConfigPath()), { recursive: true });
    writeFileSync(exocortexConfigPath(), JSON.stringify({ ownerMessages: { push: { command: ["sh", "-c", "echo nope >&2; exit 3"] } } }));
    expect(await pushToOwner({ convId: "c", title: "", message: "m", attachmentPaths: [] })).toEqual({ ok: false, reason: "nope" });
  });
});

describe("owner chat in real turns", () => {
  test("passes isolated orchestrator cases", () => {
    // Real orchestrator in a child process: handler.test.ts mocks the module process-wide.
    const child = Bun.spawnSync([process.execPath, "test", `${import.meta.dir}/owner-chat-integration.cases.ts`], {
      cwd: `${import.meta.dir}/..`, env: process.env, stdout: "pipe", stderr: "pipe",
      timeout: 28_000, killSignal: "SIGKILL",
    });
    expect(child.exitCode, child.stdout.toString() + child.stderr.toString()).toBe(0);
  }, 30_000);
});

describe("chat ids, replies and reactions", () => {
  test("a queue entry seeds the same id every time; ids are 5 base-36 characters", () => {
    expect(chatMessageId("queue-1")).toBe(chatMessageId("queue-1"));
    expect(chatMessageId("queue-1")).not.toBe(chatMessageId("queue-2"));
    expect(chatMessageId()).toMatch(/^[a-z0-9]{5}$/);
    expect(splitOwnerMessageId(withOwnerMessageId("hi\n\nthere", "k3f9a"))).toEqual({ text: "hi\n\nthere", id: "k3f9a" });
    expect(splitOwnerMessageId("no id [msg:12345]")).toEqual({ text: "no id [msg:12345]", id: null });
  });

  test("targets: his typed messages and the agent's sent ones; reactions only his", () => {
    const typed: StoredMessage = { role: "user", content: withOwnerMessageId("is it   green?", "k3f9a"), metadata: meta({ messageId: "k3f9a" }) };
    const relayed: StoredMessage = { role: "user", content: RELAY, metadata: meta({ automation: { kind: "external_notification" } }) };
    const sent: StoredMessage = { role: "system", content: "Yes.", metadata: meta({ kind: SENT_MESSAGE_KIND, sent: { route: "phone", id: "s7k2q" } }) };
    const all = [typed, relayed, sent];
    expect(findChatTarget(all, "k3f9a")).toEqual({ id: "k3f9a", author: "owner", excerpt: "is it green?", at: 1 });
    expect(findChatTarget(all, "5")).toBeNull();
    expect(findChatTarget(all, "s7k2q")).toEqual({ id: "s7k2q", author: "agent", excerpt: "Yes.", at: 1 });
    expect(findChatTarget(all, "s7k2q", true)).toBeNull();
    expect(findChatTarget(all, "nope")).toBeNull();
    expect(findChatTarget([{ ...typed, content: withOwnerMessageId("x".repeat(300), "k3f9a") }], "k3f9a")!.excerpt).toHaveLength(200);
  });

  test("one emoji", () => {
    for (const emoji of ["👍", "👀", "❤️", "🇵🇦", "👍🏽", "1️⃣", "🧑‍💻"]) expect(isSingleEmoji(emoji)).toBe(true);
    for (const text of ["", "yes", "👍👍", "a👍", ":+1:"]) expect(isSingleEmoji(text)).toBe(false);
  });
});
