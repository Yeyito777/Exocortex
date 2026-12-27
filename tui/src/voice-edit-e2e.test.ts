import { expect, test } from "bun:test";
import { isTranscribeAudioCommand, isUserMessageDispatchCommand, useVoiceTui, waitFor } from "./testhelpers/voicee2e";

const launch = useVoiceTui();
const convId = "original";
const selection = { provider: "openai", model: "gpt-5.5", effort: "high", fastMode: false } as const;

async function dictateEdit(queued: boolean) {
  const { proc, screen, holdSpace, fakeDaemon: { broadcast, commands } } = await launch("local");
  const rows = () => screen.plainRows().join("\n");
  const prompt = () => screen.plainRows().slice(17).join("");
  const sends = () => commands.filter(isUserMessageDispatchCommand);
  broadcast({ type: "conversation_created", convId, ...selection });
  await waitFor(() => commands.some(command => command.type === "subscribe" && command.convId === convId));
  const text = "a typed beginning";
  const id = "queue-id";
  if (queued) broadcast({ type: "queue_updated", messages: [{ id, convId, text, createdAt: 14, timing: "message-end", source: "daemon" }] });
  else broadcast({ type: "user_message", convId, text, startedAt: Date.now() });
  await waitFor(() => rows().includes(text));
  proc.stdin.write("\x17");
  await waitFor(() => rows().includes("Edit message:"));
  proc.stdin.write("\r");
  const edit = await waitFor(() => commands.find(c => c.type === "unqueue_message" || c.type === "unwind_conversation"));
  await waitFor(() => prompt().includes(text));
  await holdSpace();
  proc.stdin.write("\r");
  const upload = await waitFor(() => commands.find(isTranscribeAudioCommand));
  await waitFor(() => rows().includes("Transcribing…"));
  const finish = async () => {
    broadcast({ type: "transcription_result", text: "spoken change", reqId: upload.reqId });
    await waitFor(() => rows().includes("spoken change") || sends().length);
  };
  const approve = () => {
    if (edit.type === "unqueue_message") broadcast({ type: "ack", reqId: edit.reqId, removedQueueId: id });
    else broadcast({
      type: "conversation_unwound", convId, reqId: edit.reqId, operationId: edit.operationId!, status: "applied",
      userMessageIndex: 0, historyTotalEntries: 0, contextTokens: 0,
      summary: { id: convId, title: "fixture", ...selection, createdAt: 1, updatedAt: 1, marked: false, pinned: false,
        streaming: false, unread: false, messageCount: 0, sortOrder: 0 },
    });
  };
  const decline = async () => {
    broadcast({ type: "error", reqId: edit.reqId, convId, message: "change refused" });
    await waitFor(() => rows().includes("change refused") || commands.some(c => c.type === "load_conversation"));
  };
  const legacy = () => broadcast({ type: "ack", reqId: edit.reqId });
  return { prompt, sends, finish, approve, decline, legacy };
}

for (const queued of [true, false]) {
  const operation = queued ? "queue pullback" : "rewind";
  test(`dictated corrections wait for their ${operation} before sending once`, async () => {
    if (process.platform === "win32") return;
    const { finish, approve, sends } = await dictateEdit(queued);
    await finish();
    expect(sends()).toEqual([]);
    approve();
    await waitFor(() => sends().length);
    expect(sends()).toEqual([expect.objectContaining({ type: "send_message", convId, text: expect.stringContaining("spoken change") })]);
  }, 15_000);

  for (const before of [true, false]) test(`a refused ${operation} ${before ? "before" : "after"} transcription returns the correction`, async () => {
    if (process.platform === "win32") return;
    const { finish, decline, sends, prompt } = await dictateEdit(queued);
    if (before) await decline();
    await finish();
    if (!before) await decline();
    await waitFor(() => prompt().includes("spoken change") || sends().length);
    expect(sends()).toEqual([]);
    expect(prompt()).toContain("spoken change");
    expect(prompt()).toContain("a typed");
  }, 15_000);
}

test("an idempotent pullback ack from an old daemon cannot submit a dictated correction", async () => {
  if (process.platform === "win32") return;
  const { legacy, finish, sends, prompt } = await dictateEdit(true);
  await finish();
  legacy();
  await waitFor(() => prompt().includes("spoken change") || sends().length);
  expect(sends()).toEqual([]);
  expect(prompt()).toContain("spoken change");
}, 15_000);
