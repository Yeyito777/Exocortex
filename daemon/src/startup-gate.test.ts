import { expect, test } from "bun:test";
import type { Command } from "./protocol";
import type { ConnectedClient } from "./server";
import { StartupGate } from "./startup-gate";

const terminal = {} as ConnectedClient, app = { app: { name: "app" } } as unknown as ConnectedClient;
const command = (type: Command["type"], convId?: string) => ({ type, convId }) as Command;
const passed = async (wait: Promise<void> | null) => wait === null || await Promise.race([wait.then(() => true), Bun.sleep(2).then(() => false)]);

test("an app client's commands wait too, but one left waiting when the daemon stops is not run", async () => {
  const gate = new StartupGate();
  expect(gate.hold(app, command("ping"))).toBeNull();
  const attach = gate.hold(app, command("attach_app_conversation", "a")), prompt = gate.hold(terminal, command("send_message", "c"));
  expect([await passed(attach), await passed(prompt)]).toEqual([false, false]);
  gate.stop();
  expect([await passed(attach), await passed(prompt)]).toEqual([false, true]);
  gate.open();
  expect(await passed(attach)).toBe(true);
  expect(gate.hold(app, command("attach_app_conversation", "a"))).toBeNull();
});

test("a turn the daemon starts itself waits, and then starts at once", async () => {
  const gate = new StartupGate();
  let started = 0;
  const turn = gate.start(async () => ++started);
  await Bun.sleep(2);
  expect(started).toBe(0);
  gate.open();
  expect(await turn).toBe(1);
  void gate.start(async () => ++started);
  expect(started).toBe(2);
});

test("a queue entry waiting behind a startup prompt keeps later edits, moves and cancellation behind it", () => {
  const gate = new StartupGate();
  const prompt = gate.hold(terminal, command("send_message", "chat"));
  const queueId = "startup-entry";
  expect(prompt).not.toBeNull();
  expect(gate.hold(terminal, { type: "queue_message", convId: "chat", queueId, text: "later", timing: "message-end" })).toBe(prompt);
  // The TUI sends the stable queue ID only, without a conversation ID.
  const cancel = { type: "unqueue_message", queueId } as const;
  expect(gate.hold(terminal, { type: "update_queued_message", queueId, text: "edited", timing: "next-turn" })).toBe(prompt);
  expect(gate.hold(terminal, { type: "move_queued_message", queueId, direction: "up" })).toBe(prompt);
  expect(gate.hold(terminal, cancel)).toBe(prompt);
  expect(gate.hold(terminal, { ...cancel, queueId: "unrelated" })).toBeNull();
  gate.open();
  expect(gate.hold(terminal, cancel)).toBeNull();
});

test("only a close behind a retained session's follow-up waits for it during startup", () => {
  const gate = new StartupGate();
  const pending = gate.hold(terminal, command("btw_followup", "retained"));
  expect(pending).not.toBeNull();
  expect(gate.hold(terminal, command("btw_close", "retained"))).toBe(pending);
  expect(gate.hold(terminal, command("btw_query", "other"))).toBe(pending);
  expect(gate.hold(terminal, command("btw_close", "other"))).toBeNull();
  gate.open();
  expect(gate.hold(terminal, command("btw_close", "retained"))).toBeNull();
});
