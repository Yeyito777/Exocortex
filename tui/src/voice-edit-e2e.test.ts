import { expect, test } from "bun:test";
import { isTranscribeAudioCommand, isUserMessageDispatchCommand, toolsAvailableEvent, useVoiceTui, waitFor } from "./testhelpers/voicee2e";

const launch = useVoiceTui({ bundle: true });
const convId = "original";
const selection = { provider: "openai", model: "gpt-5.5", effort: "high", fastMode: false } as const;

async function dictateEdit(queued: boolean, withPhoto = false) {
  const { proc, screen, holdSpace, fakeDaemon: { broadcast, commands } } = await launch("local");
  const rows = () => screen.plainRows().join("\n");
  const prompt = () => screen.plainRows().slice(17).join("");
  const sends = () => commands.filter(isUserMessageDispatchCommand);
  broadcast({ type: "conversation_created", convId, ...selection });
  await waitFor(() => commands.some(command => command.type === "subscribe" && command.convId === convId));
  const text = "a typed beginning";
  const id = "queue-id";
  const images = withPhoto ? [{ mediaType: "image/png" as const, base64: "AQID", sizeBytes: 3 }] : undefined;
  if (queued) broadcast({ type: "queue_updated", messages: [{ id, convId, text, images, createdAt: 14, timing: "message-end", source: "daemon" }] });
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
  const finish = async (text = "spoken change") => {
    broadcast({ type: "transcription_result", text, reqId: upload.reqId });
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
  return { prompt, sends, finish, approve, decline, legacy, broadcast, rows, images, proc };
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

  test(`a refused dictated ${operation} keeps the correction separate from newer typing`, async () => {
    if (process.platform === "win32") return;
    const { proc, finish, decline, sends, prompt, rows, broadcast, images } = await dictateEdit(queued, queued);
    proc.stdin.write("\x1b[200~newer words\x1b[201~");
    await waitFor(() => prompt().includes("newer words"));
    await finish();
    await decline();
    broadcast({ type: "auth_status", message: "receipt processed" });
    await waitFor(() => rows().includes("receipt processed"));
    expect(sends()).toEqual([]);
    expect(prompt()).toContain("newer words");
    expect(prompt()).not.toContain("spoken change");
    proc.stdin.write("\x17");
    await waitFor(() => rows().includes("Edit message:"));
    proc.stdin.write("\r");
    await waitFor(() => !rows().includes("Edit message:"));
    expect(prompt()).toContain("spoken change");
    expect(prompt()).not.toContain("newer words");
    expect(sends()).toEqual([]);
    if (queued) {
      proc.stdin.write("\r");
      await waitFor(() => sends().length);
      expect(sends()).toEqual([expect.objectContaining({ type: "send_message", text: expect.stringContaining("spoken change"), images })]);
    }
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

for (const suffix of ["", " /queue"]) {
  test("a dictated model change cannot send the photo to a text-only model" + suffix, async () => {
    if (process.platform === "win32") return;
    const { broadcast, prompt, sends, finish, approve, rows, images, proc } = await dictateEdit(true, true);
    const tools = toolsAvailableEvent();
    const models = tools.providers![0]!.models;
    models.push({ ...models[0]!, id: "plain", label: "Plain", supportsImages: false });
    broadcast(tools);
    approve();
    await finish("spoken change /model openai plain" + suffix);
    await waitFor(() => rows().includes("not supported") || sends().length);
    expect(sends()).toEqual([]);
    expect(prompt()).toContain("spoken change");
    // The same images are still attached on a manual retry.
    models[1]!.supportsImages = true;
    broadcast(tools);
    broadcast({ type: "auth_status", message: "image support ready" });
    await waitFor(() => rows().includes("image support ready"));
    proc.stdin.write("\r");
    await waitFor(() => sends().length);
    expect(sends()).toEqual([expect.objectContaining({ type: suffix ? "queue_message" : "send_message", images })]);
  }, 15_000);
}

for (const failure of ["upload failure", "silent clip"] as const) {
  test(failure + " while choosing when to queue keeps the words for review", async () => {
    if (process.platform === "win32") return;
    const { proc, screen, holdSpace, fakeDaemon: { broadcast, commands } } = await launch("local");
    const rows = () => screen.plainRows().join("\n");
    broadcast({ type: "conversation_created", convId, ...selection });
    broadcast({ type: "streaming_started", convId, ...selection, startedAt: Date.now() });
    await waitFor(() => rows().includes("Working"));
    proc.stdin.write("do this");
    await waitFor(() => rows().includes("do this"));
    await holdSpace();
    proc.stdin.write("\x1b[32;1:3u");
    const upload = await waitFor(() => commands.find(isTranscribeAudioCommand));
    proc.stdin.write("\r");
    await waitFor(() => rows().includes("steer now"));
    if (failure === "upload failure") broadcast({ type: "error", reqId: upload.reqId, message: "clip refused" });
    else broadcast({ type: "transcription_result", reqId: upload.reqId, text: " " });
    broadcast({ type: "system_message", convId, text: "after voice" });
    await waitFor(() => !rows().includes("steer now") || rows().includes("after voice"));
    if (rows().includes("steer now")) proc.stdin.write("\r");
    await waitFor(() => rows().includes("[dictation failed]") || commands.some(isUserMessageDispatchCommand));
    expect(commands.filter(isUserMessageDispatchCommand)).toEqual([]);
    expect(rows()).toContain("do this [dictation failed]");
  }, 15_000);
}

for (const receipt of ["refused", "approved", "refused in picker", "legacy ack in picker"] as const) {
  test(`a queued correction transcribed in the timing picker waits for the pullback (${receipt})`, async () => {
    if (process.platform === "win32") return;
    const { proc, screen, holdSpace, fakeDaemon: { broadcast, commands } } = await launch("local");
    const rows = () => screen.plainRows().join("\n");
    const sends = () => commands.filter(isUserMessageDispatchCommand);
    broadcast({ type: "conversation_created", convId, ...selection });
    broadcast({ type: "streaming_started", convId, ...selection, startedAt: Date.now() });
    broadcast({ type: "queue_updated", messages: [
      { id: "queued", convId, text: "original words", createdAt: 14, timing: "message-end", source: "daemon" },
    ] });
    await waitFor(() => rows().includes("original words") && rows().includes("Working"));
    proc.stdin.write("\x17");
    await waitFor(() => rows().includes("Edit message:"));
    proc.stdin.write("\r");
    const edit = await waitFor(() => commands.find(c => c.type === "unqueue_message"));
    await holdSpace();
    proc.stdin.write("\x1b[32;1:3u");
    const upload = await waitFor(() => commands.find(isTranscribeAudioCommand));
    proc.stdin.write("\r");
    await waitFor(() => rows().includes("steer now"));
    const reject = () => broadcast({ type: "error", reqId: edit.reqId, convId, message: "already delivered" });
    if (receipt === "refused in picker") reject();
    if (receipt === "legacy ack in picker") broadcast({ type: "ack", reqId: edit.reqId });
    broadcast({ type: "transcription_result", reqId: upload.reqId, text: "spoken change" });
    await waitFor(() => rows().includes("spoken change"));
    if (rows().includes("steer now")) proc.stdin.write("\r");
    await waitFor(() => !rows().includes("steer now"));
    if (receipt === "approved") {
      expect(sends()).toEqual([]);
      broadcast({ type: "ack", reqId: edit.reqId, removedQueueId: "queued" });
      await waitFor(() => sends().length);
      expect(sends()).toEqual([expect.objectContaining({ type: "queue_message", timing: "steer", text: "original words spoken change" })]);
    } else {
      if (receipt === "refused") reject();
      const warning = receipt === "legacy ack in picker" ? "Queue removal unconfirmed" : "already delivered";
      await waitFor(() => rows().includes(warning) && (sends().length || screen.plainRows().slice(17).join("").includes("spoken change")));
      expect(sends()).toEqual([]);
      expect(screen.plainRows().slice(17).join("")).toContain("original words spoken change");
    }
  }, 15_000);
}
