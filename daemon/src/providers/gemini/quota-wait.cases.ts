/**
 * A Gemini turn at the plan's limit, through the real orchestrator and the
 * real gemini provider against the fake CLI (test-fixtures/fake-agy.ts),
 * which refuses as `agy acp` does (test-fixtures/quota-refusal.acp.jsonl).
 * Run by quota-wait.test.ts in its own process.
 */
import { afterAll, afterEach, beforeAll, expect, jest, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create, getActiveJob, getSummary, isStreaming, remove } from "../../conversations";
import { load } from "../../persistence";
import { orchestrateSendMessage } from "../../orchestrator";
import { beginPendingSubagentNotification, listPendingSubagentNotifications, removePendingSubagentNotificationsForConversation } from "../../subagent-notifications";
import { closeAllGeminiProcesses } from "./session";
import { saveProviderAuth } from "../../store";
import { clearUsage } from "./usage";
import { withoutChatId } from "../../chat-id-test-helpers";

const FAKE_AGY = join(import.meta.dir, "test-fixtures", "fake-agy.ts");
let dir: string;
let quotaFile: string;
let promptLog: string;
const ids: string[] = [];

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "gemini-quota-wait-"));
  const wrapper = join(dir, "agy");
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_AGY}" "$@"\n`);
  chmodSync(wrapper, 0o755);
  quotaFile = join(dir, "quota.json");
  process.env.EXOCORTEX_AGY_BIN = wrapper;
  process.env.EXOCORTEX_AGY_STATE_DIR = join(dir, "agy-state");
  promptLog = join(dir, "prompts.jsonl");
  process.env.FAKE_AGY_QUOTA_FILE = quotaFile;
  process.env.FAKE_AGY_PROMPT_LOG = promptLog;
  // Record the fake CLI as configured. Otherwise the first turn depends on
  // whether the host has an agy token file. Sends still verify the fake CLI.
  saveProviderAuth("gemini", { source: "antigravity-cli" });
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  jest.useRealTimers();
  rmSync(quotaFile, { force: true });
  rmSync(promptLog, { force: true });
  closeAllGeminiProcesses("test over");
  clearUsage();
  for (const id of ids.splice(0)) { removePendingSubagentNotificationsForConversation(id); remove(id); }
});

async function turnWaitingForQuota(id: string, text: string, onComplete = () => {}) {
  const events: any[] = [];
  const waiting = Promise.withResolvers<{ resetAt: number; label: string }>();
  const server = {
    sendTo() {}, broadcast(event: any) { events.push(event); },
    sendToSubscribers(_id: string, event: any) {
      events.push(event);
      if (event.type === "connection_wait_status" && event.active && event.reason === "usage_limit") waiting.resolve(event);
    },
    sendToSubscribersExcept() {}, subscribe() {}, unsubscribe() {},
    hasSubscribers: () => false, hasLegacyHistorySubscribers: () => false,
    sendHistoryUpdatedToSubscribers() {},
  };
  const turn = orchestrateSendMessage(server as never, null, undefined, id, text, Date.now(), { onHeaders() {}, onComplete });
  const wait = await Promise.race([
    waiting.promise,
    turn.then(result => { throw new Error(`Turn ended before quota wait: ${JSON.stringify(result)}`); }),
  ]);
  expect(getSummary(id)?.providerWaiting).toBe(true);
  expect(wait.resetAt).toBeGreaterThan(Date.now());
  return { turn, events, wait };
}

function conversation() {
  const id = `gemini-quota-test-${crypto.randomUUID()}`;
  ids.push(id);
  create(id, "gemini", "gemini-4-neon");
  return id;
}
/** The plan refuses every prompt until release(); its message says it resets in `ms`. */
function refuse(ms: number) {
  // Advance only after checking the wait. Even a slow CLI startup cannot
  // use up the reset interval before the test gets to see it.
  jest.useFakeTimers({ now: Date.now() });
  writeFileSync(quotaFile, JSON.stringify({ resetAt: Date.now() + ms, hold: true }));
}
const release = () => rmSync(quotaFile, { force: true });
const prompts = (): string[] => existsSync(promptLog) ? readFileSync(promptLog, "utf8").trim().split("\n").map(line => withoutChatId(JSON.parse(line).text as string)) : [];

test("a refused turn keeps its partial output, waits yellow until the reset, and continues in the same session", async () => {
  const id = conversation();
  const parent = conversation();
  beginPendingSubagentNotification({ convId: parent }, id, "work until the limit", Date.now(), 0);
  let completed = 0;
  refuse(400);
  const { turn, events, wait } = await turnWaitingForQuota(id, "quota-work please", () => { completed++; });
  expect(isStreaming(id)).toBe(true);
  expect(completed).toBe(0);
  expect(listPendingSubagentNotifications({ childConvId: id })[0].state).toBe("running");
  expect(wait.label).toStartWith("Waiting for usage limit · resets ");
  // Partial output is already in the store while it waits.
  expect(JSON.stringify(load(id)!.messages)).toContain("Before the limit.");

  release();
  jest.advanceTimersByTime(wait.resetAt - Date.now());
  const result = await turn;
  expect(result.ok).toBe(true);
  expect(completed).toBe(1);
  const history = JSON.stringify(load(id)!.messages);
  expect(history.split("Before the limit.").length - 1).toBe(1);
  expect(history).not.toContain("quota reached");
  // The resumed prompt asked the same session to continue (the fake echoes it).
  expect(history).toContain("Continue where you left off.");
  expect(events.some(event => event.type === "error")).toBe(false);
  expect(getSummary(id)?.providerWaiting).toBe(false);
  const notice = listPendingSubagentNotifications({ childConvId: id })[0];
  expect(notice.state).toBe("ready");
  expect(notice.text).toContain("Continue where you left off.");
  expect(notice.text).not.toContain("quota reached");
}, 15_000);

test("Stop ends a turn waiting for the Gemini limit and keeps what it did", async () => {
  const id = conversation();
  refuse(3_600_000);
  const { turn } = await turnWaitingForQuota(id, "quota-work please");
  getActiveJob(id)!.abort();
  expect((await turn).aborted).toBe(true);
  expect(isStreaming(id)).toBe(false);
  expect(getSummary(id)?.providerWaiting).toBe(false);
  expect(JSON.stringify(load(id)!.messages)).toContain("Before the limit.");
}, 15_000);

test("a new turn while the limit holds waits before sending anything", async () => {
  const id = conversation();
  refuse(3_000);
  const first = await turnWaitingForQuota(id, "quota-work please");
  getActiveJob(id)!.abort();
  await first.turn;
  release();
  // The refusal is remembered: the next turn waits for its reset before it sends anything.
  const second = await turnWaitingForQuota(id, "after the reset");
  expect(second.wait.resetAt).toBe(first.wait.resetAt);
  expect(prompts()).toEqual(["quota-work please"]);
  jest.advanceTimersByTime(second.wait.resetAt - Date.now());
  const done = await second.turn;
  expect(done.ok, JSON.stringify(done)).toBe(true);
  expect(prompts()).toEqual(["quota-work please", "after the reset"]);
  expect(JSON.stringify(load(id)!.messages)).toContain("after the reset");
}, 15_000);
