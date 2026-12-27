import { expect, test } from "bun:test";
import { toolsAvailableEvent, useVoiceTui, waitFor } from "./testhelpers/voicee2e";
import type { Command } from "./protocol";

const launch = useVoiceTui();

async function edits(leave = true) {
  const { proc, screen, fakeDaemon } = await launch("local");
  const { broadcast, commands } = fakeDaemon;
  const prompt = () => screen.plainRows().slice(17).join("");
  const type = (keys: string) => proc.stdin.write(keys);
  async function edit(convId: string, submit = true) {
    broadcast({ type: "conversation_created", convId, provider: "openai", model: "gpt-5.5", effort: "high", fastMode: false });
    await waitFor(() => commands.some(command => command.type === "subscribe" && command.convId === convId));
    broadcast({ type: "user_message", convId, text: convId, startedAt: Date.now() });
    await waitFor(() => screen.plainRows().some(row => row.includes(convId)));
    type("\x17");
    await waitFor(() => screen.plainRows().some(row => row.includes("Edit message:")));
    type("\r");
    const unwind = await waitFor(() => commands.find((c): c is Extract<Command, { type: "unwind_conversation" }> => c.type === "unwind_conversation" && c.convId === convId));
    await waitFor(() => prompt().includes(convId));
    if (!submit) return unwind;
    type(" again\r");
    await waitFor(() => screen.plainRows().some(row => row.includes("Finishing conversation rewind"))
      || (!prompt().includes(convId) && screen.plainRows().slice(0, 17).some(row => row.includes(convId + " again"))));
    expect(prompt()).not.toContain(convId + " again");
    return unwind;
  }
  const first = await edit("original", leave);
  if (leave) {
    type("\x10");
    await waitFor(() => commands.some(c => c.type === "unsubscribe" && c.convId === first.convId));
  }
  function confirmFirst() {
    const { convId, reqId, operationId } = first;
    broadcast({ type: "conversation_unwound", convId, reqId, operationId, status: "applied",
      userMessageIndex: 0, historyTotalEntries: 0, contextTokens: 0,
      summary: { id: convId, title: convId, provider: "openai", model: "gpt-5.5", effort: "high", fastMode: false,
        createdAt: 1, updatedAt: 1, marked: false, pinned: false, streaming: false, unread: false, messageCount: 0, sortOrder: 0 } });
    broadcast({ type: "system_message", convId, text: "cut accepted" });
  }
  return { prompt, type, edit, broadcast, commands, first, confirmFirst, screen, fakeDaemon };
}

test("a replayed rewind can confirm before the new daemon negotiates send receipts", async () => {
  if (process.platform === "win32") return;
  const { prompt, type, commands, confirmFirst, screen, broadcast, fakeDaemon } = await edits(false);
  type(" again\r");
  await waitFor(() => !prompt().includes("original") && screen.plainRows().join("").includes("original again"));
  fakeDaemon.holdPong();
  fakeDaemon.dropConnections();
  await waitFor(() => commands.filter(c => c.type === "unwind_conversation").length === 2);
  confirmFirst();
  await waitFor(() => screen.plainRows().some(row => row.includes("cut accepted")));
  const sends = () => commands.filter(c => c.type === "send_message");
  expect(sends()).toEqual([]);
  broadcast({ type: "pong", directSendIds: true, deliveryEpoch: "new" });
  await waitFor(() => sends().length);
  expect(sends()).toEqual([expect.objectContaining({ text: "original again", directSendId: expect.any(String), deliveryEpoch: "new" })]);
}, 15_000);

test("a refused rewind cannot put its withheld send into the next draft", async () => {
  if (process.platform === "win32") return;
  const { prompt, type, broadcast, first, screen } = await edits();
  type("safe");
  await waitFor(() => prompt().includes("safe"));
  broadcast({ type: "error", convId: first.convId, reqId: first.reqId, message: "refused rewind" });
  broadcast({ type: "conversation_created", convId: "barrier", provider: "openai", model: "gpt-5.5", effort: "high", fastMode: false });
  broadcast({ type: "system_message", convId: "barrier", text: "After the refusal" });
  await waitFor(() => screen.plainRows().some(row => row.includes("After the refusal")));
  expect(prompt()).toContain("safe");
  expect(prompt()).not.toContain("original again");
  type("\x7f".repeat(4));
  await waitFor(() => !prompt().includes("safe"));
  broadcast({ type: "conversation_loaded", convId: first.convId, provider: "openai", model: "gpt-5.5",
    effort: "high", fastMode: false, entries: [], contextTokens: 0, toolOutputsIncluded: false });
  await waitFor(() => prompt().includes("original again"));
}, 15_000);

test("the second chat's rewind receipt cannot release a first chat's held edit", async () => {
  if (process.platform === "win32") return;
  const { commands, first, broadcast, edit, screen } = await edits();
  const second = await edit("second");
  for (const command of [second, first]) {
    const { convId, reqId, operationId } = command;
    broadcast({
      type: "conversation_unwound", convId, reqId, operationId: operationId!, status: "applied",
      userMessageIndex: 0, historyTotalEntries: 0, contextTokens: 0,
      summary: { id: convId, title: convId, provider: "openai", model: "gpt-5.5", effort: "high", fastMode: false,
        createdAt: 1, updatedAt: 1, marked: false, pinned: false, streaming: false, unread: false, messageCount: 0, sortOrder: 0 },
    });
    broadcast({ type: "system_message", convId: "second", text: "receipt " + convId });
    await waitFor(() => screen.plainRows().some(row => row.includes("receipt " + convId)));
    await waitFor(() => commands.some(c => c.type === "send_message" && c.convId === convId));
    const sent = commands.filter(c => c.type === "send_message");
    expect(sent.map(c => [c.convId, c.text])).toEqual(command === second
      ? [["second", "second again"]]
      : [["second", "second again"], ["original", "original again"]]);
  }
}, 15_000);

test("a refused rewind does not append the held correction to newer typing", async () => {
  if (process.platform === "win32") return;
  const { prompt, type, commands, broadcast, first, screen } = await edits(false);
  type(" again\r");
  await waitFor(() => screen.plainRows().slice(0, 17).join("").includes("original again"));
  type("newer");
  await waitFor(() => prompt().includes("newer"));
  broadcast({ type: "error", convId: first.convId, reqId: first.reqId, message: "refused" });
  await waitFor(() => commands.some(c => c.type === "load_conversation"));
  expect(prompt()).toContain("newer");
  expect(prompt()).not.toContain("original again");
  expect(commands.some(c => c.type === "send_message")).toBe(false);
  type("\x17");
  await waitFor(() => screen.plainRows().some(row => row.includes("Edit message:")));
  type("\r");
  await waitFor(() => !screen.plainRows().some(row => row.includes("Edit message:")) && prompt().includes("original again"));
  expect(prompt()).not.toContain("newer");
}, 15_000);

for (const outcome of ["refused", "approved", "changed"] as const) {
  test(`an inline queue correction waits for its rewind (${outcome})`, async () => {
    if (process.platform === "win32") return;
    const { prompt, type, commands, broadcast, first, screen } = await edits(false);
    const sends = () => commands.filter(c => c.type === "queue_message" || c.type === "send_message");
    type("\x1b[200~ later /queue 5m\x1b[201~\r");
    await waitFor(() => prompt().includes("/queue 5m") || sends().length);
    if (outcome === "changed") {
      type(" newer");
      await waitFor(() => prompt().includes("newer"));
    }
    expect(sends()).toEqual([]);
    const { convId, operationId, reqId } = first;
    if (outcome === "refused") {
      broadcast({ type: "error", reqId, convId, message: "refused" });
      await waitFor(() => commands.some(c => c.type === "load_conversation"));
      expect(prompt()).toContain("original later /queue 5m");
      expect(sends()).toEqual([]);
      return;
    }
    broadcast({ type: "conversation_unwound", convId, reqId, operationId, status: "applied",
      userMessageIndex: 0, historyTotalEntries: 0, contextTokens: 0,
      summary: { id: convId, title: convId, provider: "openai", model: "gpt-5.5", effort: "high", fastMode: false,
        createdAt: 1, updatedAt: 1, marked: false, pinned: false, streaming: false, unread: false, messageCount: 0, sortOrder: 0 } });
    broadcast({ type: "system_message", convId, text: "after receipt" });
    await waitFor(() => screen.plainRows().some(row => row.includes("after receipt")));
    if (outcome === "approved") {
      await waitFor(() => sends().length);
      expect(sends()).toEqual([expect.objectContaining({ type: "queue_message", convId, text: "original later", source: "global-idle" })]);
    } else {
      expect(sends()).toEqual([]);
      expect(prompt()).toContain("newer");
    }
  }, 15_000);
}

test("signing in cannot release a correction after the rewind failed", async () => {
  if (process.platform === "win32") return;
  const { prompt, type, commands, broadcast, first, screen } = await edits(false);
  const seen = (text: string) => screen.plainRows().some(row => row.includes(text));
  const tools = toolsAvailableEvent();
  broadcast({ ...tools, authByProvider: { ...tools.authByProvider, openai: false } });
  broadcast({ type: "auth_status", message: "before submission" });
  await waitFor(() => seen("before submission"));
  type(" again\r");
  await waitFor(() => seen("Sign in to send") || prompt().includes("original again"));
  broadcast({ type: "error", convId: first.convId, reqId: first.reqId, message: "refused" });
  const load = await waitFor(() => commands.find(c => c.type === "load_conversation"));
  broadcast({ type: "conversation_loaded", convId: first.convId, reqId: load.reqId,
    provider: "openai", model: "gpt-5.5", effort: "high", fastMode: false, entries: [{ type: "user", text: "original" }],
    contextTokens: 0, toolOutputsIncluded: false });
  broadcast(tools);
  broadcast({ type: "auth_status", message: "status restored" });
  await waitFor(() => seen("status restored"));
  expect(commands.filter(c => c.type === "send_message")).toEqual([]);
  expect(prompt()).toContain("original again");
}, 15_000);

test("Stop cancels an edited message still waiting for its rewind", async () => {
  if (process.platform === "win32") return;
  const { prompt, type, commands, confirmFirst, screen } = await edits(false);
  const seen = (text: string) => screen.plainRows().join(" ").includes(text);
  type(" again\r");
  await waitFor(() => !prompt().includes("original") && seen("original again"));
  type("\x11");
  await waitFor(() => seen("Interrupted") || prompt().includes("original again"));
  confirmFirst();
  await waitFor(() => seen("cut accepted"));
  expect(commands.filter(c => c.type === "send_message" || c.type === "abort")).toEqual([]);
  expect(prompt()).toContain("original again");
}, 15_000);
