import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendMessages, conversationCacheInternalsForTest, create, flush, get, markDirty, remove } from "./conversations";
import type { MessageMetadata, StoredMessage } from "./messages";
import { planOwnerReplyRestamp, restampOwnerReplies, runOwnerReplyRestampOnce, type OwnerReplyRestampStore } from "./owner-reply-restamp";
import { load as loadPersisted } from "./persistence";

const TURN = 1_796_824_918_215;
const meta = (startedAt: number, extra: Partial<MessageMetadata> = {}): MessageMetadata =>
  ({ startedAt, endedAt: startedAt + 1_000, model: "claude-opus-5-5", tokens: 10, ...extra });
const prompt = (text: string, startedAt: number, automation?: MessageMetadata["automation"]): StoredMessage =>
  ({ role: "user", content: text, metadata: { ...meta(startedAt), endedAt: startedAt, tokens: 0, ...(automation ? { automation } : {}) } });
const text = (body: string, extra: Partial<MessageMetadata> = {}): StoredMessage =>
  ({ role: "assistant", content: [{ type: "thinking", thinking: "…", signature: "s" }, { type: "text", text: body }], metadata: meta(TURN, extra) });
const tool = (id: string): StoredMessage[] => [
  { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: "ls" } }], metadata: meta(TURN) },
  { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "", is_error: false }], metadata: null },
];
const tape = (startedAt = TURN + 29_000) => prompt("[TAPE] Heads-up blocker: the price stream is retired.", startedAt, { kind: "exo_send", sourceId: "1796824817247-7nc17j" });
const wake = (startedAt: number) => prompt("[chrono wake: chrono:1] mail sweep", startedAt, { kind: "chrono_wake" });

/** conv 1796815648194-29m4x4, seq 127–151: his message, the answer, then TAPE's message steered in and answered. */
function hijacked(): StoredMessage[] {
  return [
    prompt("what's the plan?", TURN - 60_000),
    text("Here is the plan.", { startedAt: TURN - 60_000, ownerReply: true }),
    prompt("yeah and I want optimistic research here btw", TURN),
    ...tool("t1"),
    text("Done. I've passed this to all four agents."),
    tape(),
    ...tool("t2"),
    text("I decided both questions TAPE raised. Nothing is waiting on you.", { ownerReply: true }),
  ];
}

describe("planOwnerReplyRestamp", () => {
  test("the TAPE sequence: his answer becomes the reply, the end answering TAPE goes quiet", () => {
    const messages = hijacked();
    const plan = planOwnerReplyRestamp(messages);
    expect(plan.restamps).toEqual([{ replyIndex: 5, automatedIndex: 6, demotedIndex: 9 }]);
    expect(plan.midWork).toEqual([]);
  });

  test("an automated input that came in mid-work (after a tool call) is left alone", () => {
    const messages = [
      prompt("spawn a subagent and wait for it", TURN),
      ...tool("t1"),
      prompt("[notification] Subagent completed: exo:1-abc", TURN + 5_000, { kind: "subagent_completion" }),
      text("The subagent finished: all green.", { ownerReply: true }),
    ];
    const plan = planOwnerReplyRestamp(messages);
    expect(plan.restamps).toEqual([]);
    expect(plan.midWork).toEqual([{ stampedIndex: 4, automatedIndex: 3 }]);
  });

  test("his message joining a quiet turn, and his own follow-ups, are left alone", () => {
    expect(planOwnerReplyRestamp([
      wake(TURN), ...tool("t1"), text("Swept the inbox."),
      prompt("also check the build", TURN + 4_000), ...tool("t2"),
      text("Build is green.", { ownerReply: true }),
    ])).toEqual({ restamps: [], midWork: [] });
    expect(planOwnerReplyRestamp([
      prompt("first", TURN), text("Answer one."), prompt("and second?", TURN + 3_000),
      text("Answer two.", { ownerReply: true }),
    ])).toEqual({ restamps: [], midWork: [] });
    // Automated input before his message joined: the end answers him.
    expect(planOwnerReplyRestamp([
      wake(TURN), text("Swept."), tape(TURN + 1_000), text("Noted."),
      prompt("anything new?", TURN + 2_000), text("Nothing new.", { ownerReply: true }),
    ])).toEqual({ restamps: [], midWork: [] });
  });

  test("a quiet turn's stamp and an already repaired turn do not match", () => {
    expect(planOwnerReplyRestamp([wake(TURN), text("Swept.", { ownerReply: false })])).toEqual({ restamps: [], midWork: [] });
    const repaired = hijacked();
    repaired[5] = text("Done. I've passed this to all four agents.", { ownerReply: true });
    repaired[9] = text("I decided both questions TAPE raised.", { ownerReply: false });
    expect(planOwnerReplyRestamp(repaired)).toEqual({ restamps: [], midWork: [] });
  });
});

describe("the startup repair", () => {
  const ids: string[] = [];
  const roots: string[] = [];
  afterEach(() => {
    for (const id of ids.splice(0)) remove(id);
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function seeded(): string {
    const id = `test-restamp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    ids.push(id);
    create(id, "anthropic", "claude-opus-5-5", "reward farming pivot");
    appendMessages(id, hijacked());
    return id;
  }
  const store = (candidates: string[]): OwnerReplyRestampStore => ({
    candidates: () => candidates,
    load: id => get(id),
    save: id => { markDirty(id, "messages"); flush(id); },
  });

  test("restamps through the store, backs up the old stamps, and runs once", () => {
    const id = seeded();
    const root = mkdtempSync(join(tmpdir(), "restamp-"));
    roots.push(root);

    const dry = restampOwnerReplies(store([id]), { dryRun: true });
    expect(dry).toMatchObject({ dryRun: true, conversations: 1, changedMessages: 2, failures: [] });
    expect(get(id)!.messages[9]!.metadata?.ownerReply).toBe(true);

    const report = runOwnerReplyRestampOnce(store([id]), root)!;
    expect(report).toMatchObject({ conversations: 1, changedMessages: 2, failures: [] });
    expect(report.restamps).toEqual([{ conversationId: id, reply: 5, automated: 6, demoted: 9 }]);

    conversationCacheInternalsForTest.evictClean();
    const persisted = loadPersisted(id)!.messages;
    expect(persisted[5]!.metadata?.ownerReply).toBe(true);
    expect(persisted[9]!.metadata?.ownerReply).toBe(false);
    expect(persisted[1]!.metadata?.ownerReply).toBe(true);
    expect(persisted[5]!.metadata?.startedAt).toBe(TURN);
    expect(persisted.map(message => message.content)).toEqual(hijacked().map(message => message.content));

    const backups = readdirSync(join(root, "repair-backups"));
    expect(backups).toHaveLength(1);
    const backup = JSON.parse(readFileSync(join(root, "repair-backups", backups[0]!, `${id}.json`), "utf8"));
    expect(backup.before.map((entry: { sequence: number; metadata: MessageMetadata }) => [entry.sequence, entry.metadata.ownerReply ?? null]))
      .toEqual([[5, null], [9, true]]);
    expect(existsSync(join(root, "owner-reply-restamp-v1.json"))).toBe(true);

    // The marker stops a second run; a repaired transcript would not match anyway.
    expect(runOwnerReplyRestampOnce(store([id]), root)).toBeNull();
    expect(planOwnerReplyRestamp(get(id)!.messages).restamps).toEqual([]);
  });

  test("a conversation that fails is reported and leaves no marker, so the next start retries", () => {
    const root = mkdtempSync(join(tmpdir(), "restamp-"));
    roots.push(root);
    const report = runOwnerReplyRestampOnce({
      candidates: () => ["broken"],
      load: () => { throw new Error("disk on fire"); },
      save: () => {},
    }, root)!;
    expect(report.failures).toEqual([{ conversationId: "broken", error: "disk on fire" }]);
    expect(existsSync(join(root, "owner-reply-restamp-v1.json"))).toBe(false);
  });
});
