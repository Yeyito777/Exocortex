import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { exocortexConfigPath } from "@exocortex/shared/config";
import { combineMessageMetadata, createMessageMetadata, type StoredMessage } from "./messages";
import { ownerPresent, pushToOwner, resetOwnerPresenceForTest, setClientPresence, turnAnswersOwner } from "./owner-chat";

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

  test("tool results, wakes and other people's notifications are not his", () => {
    expect(turnAnswersOwner([wake(), toolResult])).toBe(false);
    expect(turnAnswersOwner([{ role: "user", content: RELAY.replace(" [owner]", ""), metadata: meta({ automation: { kind: "external_notification" } }) }])).toBe(false);
    expect(turnAnswersOwner([{ role: "user", content: RELAY, metadata: meta({ automation: { kind: "external_notification" } }) }])).toBe(true);
    expect(turnAnswersOwner([{ role: "user", content: "do x", metadata: meta({ automation: { kind: "exo_send", sourceId: "p" } }) }])).toBe(false);
  });

  test("the turn's own pending messages count first", () => {
    expect(turnAnswersOwner([owner(), ai(true)], [owner("mid-turn"), ai()])).toBe(true);
    expect(turnAnswersOwner([owner()], [ai()])).toBe(true);
    expect(turnAnswersOwner([wake()], [ai()])).toBe(false);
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
