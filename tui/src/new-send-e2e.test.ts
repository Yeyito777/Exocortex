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

test.each(["creation first", "queue first", "exit before queue reply"])("follow-up stays recoverable when its chat is refused (%s)", async order => {
  if (process.platform === "win32") return;
  const { proc, screen, relaunch, fakeDaemon: { broadcast, commands } } = await launch("local");
  const rows = () => screen.plainRows().join("\n");
  proc.stdin.write("first prompt\ra follow-up /queue 5m\r");
  const create = await waitFor(() => commands.find(c => c.type === "new_conversation"));
  const follow = await waitFor(() => commands.find(c => c.type === "queue_message"));
  const convId = create.convId!;
  expect(follow.convId).toBe(convId);
  const rejectFollow = () => broadcast({ type: "error", convId, reqId: follow.reqId, message: `Conversation ${convId} not found` });
  if (order === "queue first") rejectFollow();
  broadcast({ type: "error", convId, reqId: create.reqId, message: "first refused" });
  if (order === "creation first") rejectFollow();
  await waitFor(() => rows().includes("first refused"));
  if (order === "exit before queue reply") {
    proc.kill("SIGTERM");
    await proc.exited;
    const next = await relaunch();
    next.proc.stdin.write("\x10\x17");
    await waitFor(() => next.screen.plainRows().join("\n").includes("Edit message:"));
    expect(next.screen.plainRows().join("\n")).toContain("a follow-up");
    expect(commands.filter(c => c.type === "queue_message")).toHaveLength(1);
    return;
  }
  proc.stdin.write("\x10\x17");
  await waitFor(() => rows().includes("Edit message:"));
  expect(rows()).toContain("first prompt");
  expect(rows()).toContain("a follow-up");
  expect(commands.filter(c => c.type === "queue_message")).toHaveLength(1);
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

test("a rejected first message after leaving it is recoverable in a blank draft, never sent automatically", async () => {
  if (process.platform === "win32") return;
  const { proc, screen, fakeDaemon: { broadcast, commands } } = await launch("local");
  const rows = () => screen.plainRows().join("\n");
  proc.stdin.write("first private caption\r");
  const create = await waitFor(() => commands.find(c => c.type === "new_conversation"));
  proc.stdin.write("\x10");
  await waitFor(() => commands.some(c => c.type === "unsubscribe" && c.convId === create.convId));
  proc.stdin.write("new draft");
  await waitFor(() => rows().includes("new draft"));
  broadcast({ type: "error", reqId: create.reqId, convId: create.convId, message: "first refused" });
  await waitFor(() => rows().includes("first refused"));
  expect(rows()).toContain("Message not sent. Kept in this window.");
  expect(rows()).not.toContain("first private caption");
  expect(rows()).toContain("new draft");
  proc.stdin.write("\x17");
  await waitFor(() => rows().includes("Edit message:"));
  expect(rows()).toContain("first private caption");
  proc.stdin.write("\r");
  await waitFor(() => screen.plainRows().slice(17).join("").includes("first private caption"));
  expect(commands.filter(c => c.type === "new_conversation")).toHaveLength(1);
}, 15_000);

test("a bad inline modifier in abandoned draft audio cannot land in another chat", async () => {
  if (process.platform === "win32") return;
  const { proc, screen, holdSpace, fakeDaemon: { broadcast, commands } } = await launch("local");
  const rows = () => screen.plainRows().join("\n");
  await holdSpace();
  proc.stdin.write("\r");
  const upload = await waitFor(() => commands.find(c => c.type === "transcribe_audio"));
  proc.stdin.write("\x10");
  await waitFor(() => !rows().includes("Transcribing…"));
  broadcast({ type: "conversation_created", convId: "elsewhere", provider: "openai", model: "gpt-5.5",
    effort: "high", fastMode: false });
  await waitFor(() => commands.some(c => c.type === "subscribe" && c.convId === "elsewhere"));
  broadcast({ type: "transcription_result", reqId: upload.reqId, text: "private voice /model" });
  await waitFor(() => rows().includes("Kept in this window") || rows().includes("private voice"));
  expect(rows()).not.toContain("private voice");
  proc.stdin.write("\x10\x17");
  await waitFor(() => rows().includes("Edit message:"));
  expect(rows()).toContain("private voice /model");
  expect(commands.filter(c => c.type === "new_conversation" || c.type === "send_message")).toEqual([]);
}, 15_000);
