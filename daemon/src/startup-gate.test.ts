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
