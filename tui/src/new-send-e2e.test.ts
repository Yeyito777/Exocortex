import { expect, test } from "bun:test";
import { useVoiceTui, waitFor } from "./testhelpers/voicee2e";

const launch = useVoiceTui();

test("a failed follow-up cannot reject an unresolved creation or send the next message into a second conversation", async () => {
  if (process.platform === "win32") return;
  const { proc, screen, fakeDaemon } = await launch("ssh");
  proc.stdin.write("first prompt\r");
  const create = await waitFor(() => fakeDaemon.commands.find(c => c.type === "new_conversation"));
  const convId = create.convId!;
  expect(convId).toBeTruthy();
  proc.stdin.write("first follow-up\r\r");
  const follow = await waitFor(() => fakeDaemon.commands.find(c => c.type === "queue_message"));
  expect(follow.convId).toBe(convId);
  fakeDaemon.broadcast({ type: "error", convId, reqId: follow.reqId, message: "queue refused" });
  await waitFor(() => screen.plainRows().some(row => row.includes("queue refused")));
  proc.stdin.write(" more\r\r");
  const sends = () => fakeDaemon.commands.filter(c => c.type === "new_conversation" || c.type === "queue_message" || c.type === "send_message");
  await waitFor(() => sends().length >= 3);
  expect(sends()[2]).toMatchObject({ type: "queue_message", convId });
}, 15_000);

test("a rejection carrying only the creation request ID still releases its optimistic chat", async () => {
  if (process.platform === "win32") return;
  const { proc, screen, fakeDaemon } = await launch("local");
  proc.stdin.write("first prompt\r");
  const create = await waitFor(() => fakeDaemon.commands.find(c => c.type === "new_conversation"));
  fakeDaemon.broadcast({ type: "error", reqId: create.reqId, message: "first refused" });
  await waitFor(() => screen.plainRows().some(row => row.includes("first refused")));
  proc.stdin.write("second\r\r");
  const sends = () => fakeDaemon.commands.filter(c => c.type === "new_conversation" || c.type === "queue_message" || c.type === "send_message");
  await waitFor(() => sends().length >= 2);
  expect(sends()[1].type).toBe("new_conversation");
  expect(sends()[1].convId).not.toBe(create.convId);
}, 15_000);
