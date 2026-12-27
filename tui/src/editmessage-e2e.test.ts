import { expect, test } from "bun:test";
import { useVoiceTui, waitFor } from "./testhelpers/voicee2e";
import type { Command } from "./protocol";

const launch = useVoiceTui();

async function edits() {
  const { proc, screen, fakeDaemon } = await launch("local");
  const { broadcast, commands } = fakeDaemon;
  const prompt = () => screen.plainRows().slice(17).join("");
  const type = (keys: string) => proc.stdin.write(keys);
  async function edit(convId: string) {
    broadcast({ type: "conversation_created", convId, provider: "openai", model: "gpt-5.5", effort: "high", fastMode: false });
    await waitFor(() => commands.some(command => command.type === "subscribe" && command.convId === convId));
    broadcast({ type: "user_message", convId, text: convId, startedAt: Date.now() });
    await waitFor(() => screen.plainRows().some(row => row.includes(convId)));
    type("\x17");
    await waitFor(() => screen.plainRows().some(row => row.includes("Edit message:")));
    type("\r");
    const unwind = await waitFor(() => commands.find((c): c is Extract<Command, { type: "unwind_conversation" }> => c.type === "unwind_conversation" && c.convId === convId));
    await waitFor(() => prompt().includes(convId));
    type(" again\r");
    await waitFor(() => screen.plainRows().some(row => row.includes("Finishing conversation rewind"))
      || (!prompt().includes(convId) && screen.plainRows().slice(0, 17).some(row => row.includes(convId + " again"))));
    expect(prompt()).not.toContain(convId + " again");
    return unwind;
  }
  const first = await edit("original");
  type("\x10");
  await waitFor(() => commands.some(c => c.type === "unsubscribe" && c.convId === first.convId));
  return { prompt, type, edit, broadcast, commands, first, screen };
}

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
