import { expect, test } from "bun:test";
import { isTranscribeAudioCommand, isUserMessageDispatchCommand, toolsAvailableEvent, useVoiceTui, waitFor } from "./testhelpers/voicee2e";

const launch = useVoiceTui({ bundle: true });
async function recording() {
  const { proc, fakeDaemon, localDaemon, holdSpace, screen } = await launch("local");
  const { broadcast, commands } = fakeDaemon;
  const type = (keys: string) => proc.stdin.write(keys);
  const rows = () => screen.plainRows().join("\n");
  const open = async (convId: string) => {
    const selection = { provider: "openai", model: "gpt-5.5", effort: "high", fastMode: false } as const;
    broadcast({ type: "conversation_created", convId, ...selection });
    broadcast({ type: "conversation_updated", summary: { id: convId, title: "Owner", ...selection, ownerChat: true,
      createdAt: 1, updatedAt: 1, marked: false, pinned: false, streaming: false, unread: false, messageCount: 0, sortOrder: 0 } });
    await waitFor(() => commands.some(c => c.type === "subscribe" && c.convId === convId));
  };
  const submit = async () => {
    await holdSpace();
    type("\r");
    const command = await waitFor(() => localDaemon.commands.find(isTranscribeAudioCommand));
    await waitFor(() => rows().includes("Transcribing…"));
    return (text: string) => {
      localDaemon.broadcast({ type: "transcription_result", text, reqId: command.reqId });
      return waitFor(() => commands.find(isUserMessageDispatchCommand));
    };
  };
  return { type, rows, commands, open, submit, broadcast, prompt: () => screen.plainRows().slice(17).join("") };
}

test("an inline effort in submitted draft audio cannot change the next chat", async () => {
  if (process.platform === "win32") return;
  const { type, rows, commands, open, submit } = await recording();
  const complete = await submit();
  type("\x10");
  await waitFor(() => !rows().includes("Transcribing…"));
  await open("other");
  expect(await complete("original voice /effort high")).toMatchObject({ type: "new_conversation", initialMessage: { text: "original voice" } });
  expect(commands.filter(c => c.type === "set_effort")).toEqual([]);
  expect(rows()).not.toContain("Effort set");
}, 15_000);

test("submitting a voice prompt with /queue waits for global idle", async () => {
  if (process.platform === "win32") return;
  const { open, submit } = await recording();
  await open("target");
  const complete = await submit();
  expect(await complete("leave this until later /queue")).toMatchObject({
    type: "queue_message", convId: "target", text: "leave this until later", source: "global-idle", target: "conversation",
  });
}, 15_000);

test("a spoken reply carries the selected message id and frees the reply bar for another prompt", async () => {
  if (process.platform === "win32") return;
  const { type, rows, broadcast, open, submit } = await recording();
  await open("target");
  broadcast({ type: "user_message", convId: "target", text: "original question", startedAt: Date.now(), messageId: "k3f9a" });
  await waitFor(() => rows().includes("original question"));
  type("\x0er");
  await waitFor(() => rows().includes("Replying:"));
  const complete = await submit();
  expect(await complete("spoken reply")).toMatchObject({ type: "send_message", convId: "target", text: "spoken reply", replyTo: "k3f9a" });
  expect(rows()).not.toContain("Replying:");
}, 15_000);

test("a refusal while a submitted transcript is offscreen returns to the original chat", async () => {
  if (process.platform === "win32") return;
  const { type, rows, commands, open, submit, broadcast } = await recording();
  await open("first");
  const complete = await submit();
  type("\x10");
  await waitFor(() => commands.some(c => c.type === "unsubscribe" && c.convId === "first"));
  await open("other");
  const command = await complete("a private recording");
  if (command.type !== "send_message") throw new Error("voice did not attempt a direct send");
  broadcast({ type: "error", convId: "first", reqId: command.reqId, message: "declined" });
  broadcast({ type: "system_message", convId: "other", text: "after refusal" });
  await waitFor(() => rows().includes("after refusal"));
  expect(rows()).not.toContain("a private recording");
  broadcast({ type: "conversation_loaded", convId: "first", provider: "openai", model: "gpt-5.5", effort: "high",
    fastMode: false, entries: [{ type: "user", text: "opened first" }], contextTokens: 0, toolOutputsIncluded: false });
  await waitFor(() => rows().includes("opened first"));
  expect(rows()).toContain("a private recording");
}, 15_000);

test("a voice draft completed after Ctrl-P does not take over the new blank draft", async () => {
  if (process.platform === "win32") return;
  const { type, rows, commands, submit, broadcast } = await recording();
  const complete = await submit();
  type("\x10");
  await waitFor(() => !rows().includes("Transcribing…"));
  const command = await complete("voice in the first draft");
  if (command.type !== "new_conversation" || !command.convId) throw new Error("no first conversation");
  const { reqId, convId } = command;
  broadcast({ type: "conversation_created", reqId, convId, provider: "openai", model: "gpt-5.5", effort: "high", fastMode: false });
  await waitFor(() => commands.some(c => (c.type === "subscribe" || c.type === "unsubscribe") && c.convId === convId));
  expect(commands.filter(c => c.type === "subscribe" && c.convId === convId)).toEqual([]);
}, 15_000);

test("a refused first queued prompt can be recalled without sending or creating a chat", async () => {
  if (process.platform === "win32") return;
  const { type, rows, commands, broadcast, prompt } = await recording();
  type("first draft /queue 5m\r");
  const queued = await waitFor(() => commands.find(c => c.type === "queue_message"));
  expect(queued.target).toBe("new-conversation");
  broadcast({ type: "error", reqId: queued.reqId, convId: queued.convId, message: "unknown folder" });
  broadcast({ type: "queue_updated", messages: [], settledQueueIds: [queued.queueId!] });
  await waitFor(() => rows().includes("unknown folder"));
  expect(rows()).toContain("Message not sent. Kept in this window.");
  expect(prompt()).not.toContain("first draft");
  type("\x17");
  await waitFor(() => rows().includes("Edit message:"));
  type("\r");
  await waitFor(() => !rows().includes("Edit message:"));
  expect(prompt()).toContain("first draft");
  expect(commands.filter(isUserMessageDispatchCommand)).toEqual([queued]);
  expect(commands.some(c => c.type === "unqueue_message" || c.type === "unwind_conversation")).toBe(false);
}, 15_000);

test("a typed queued reply carries its quote too", async () => {
  if (process.platform === "win32") return;
  const { type, rows, commands, open, broadcast } = await recording();
  await open("target");
  broadcast({ type: "user_message", convId: "target", text: "original question", startedAt: Date.now(), messageId: "k3f9a" });
  await waitFor(() => rows().includes("original question"));
  type("\x0er");
  await waitFor(() => rows().includes("Replying:"));
  type("my reply /queue\r");
  const request = await waitFor(() => commands.find(c => c.type === "queue_message"));
  expect(request.replyTo).toBe("k3f9a");
  await waitFor(() => !rows().includes("Replying:"));
}, 15_000);

test("a queued spoken reply keeps its quote across recall and resubmission", async () => {
  if (process.platform === "win32") return;
  const { type, rows, commands, open, submit, broadcast } = await recording();
  await open("target");
  broadcast({ type: "user_message", convId: "target", text: "original question", startedAt: Date.now(), messageId: "k3f9a" });
  await waitFor(() => rows().includes("original question"));
  type("\x0er");
  await waitFor(() => rows().includes("Replying:"));
  broadcast({ type: "streaming_started", convId: "target", provider: "openai", model: "gpt-5.5", startedAt: Date.now() });
  const complete = await submit();
  await waitFor(() => !rows().includes("Replying:"));
  type("\x17");
  await waitFor(() => rows().includes("Edit message:"));
  type("\r");
  await waitFor(() => rows().includes("Replying:") && !rows().includes("Edit message:"));
  expect(commands.filter(isUserMessageDispatchCommand)).toEqual([]);
  type("\r");
  await waitFor(() => !rows().includes("Replying:"));
  expect(await complete("a queued reply")).toMatchObject({ type: "queue_message", convId: "target", text: "a queued reply", replyTo: "k3f9a" });
}, 15_000);

test("a submitted recording can replace its streaming placeholder with a delayed reply", async () => {
  if (process.platform === "win32") return;
  const { type, rows, open, submit, broadcast } = await recording();
  await open("target");
  broadcast({ type: "user_message", convId: "target", text: "original question", startedAt: Date.now(), messageId: "k3f9a" });
  await waitFor(() => rows().includes("original question"));
  type("\x0er");
  await waitFor(() => rows().includes("Replying:"));
  broadcast({ type: "streaming_started", convId: "target", provider: "openai", model: "gpt-5.5", startedAt: Date.now() });
  const complete = await submit();
  expect(await complete("after the meeting /queue 5m")).toMatchObject({
    type: "queue_message", source: "global-idle", convId: "target", text: "after the meeting", replyTo: "k3f9a",
  });
  await waitFor(() => !rows().includes("Transcribing…"));
}, 15_000);

for (const destination of ["draft", "queued", "another chat", "newer typing"] as const) {
  test(`a failed submitted dictation restores only the original prompt (${destination})`, async () => {
    if (process.platform === "win32") return;
    const { type, rows, commands, open, submit, broadcast, prompt } = await recording();
    if (destination !== "draft") await open("first");
    if (destination === "queued") broadcast({ type: "streaming_started", convId: "first", provider: "openai", model: "gpt-5.5", startedAt: Date.now() });
    type("please");
    await waitFor(() => prompt().includes("please"));
    await submit();
    const upload = commands.find(isTranscribeAudioCommand)!;
    if (destination === "another chat") {
      type("\x10");
      await waitFor(() => commands.some(c => c.type === "unsubscribe" && c.convId === "first"));
      await open("other");
    }
    if (destination === "newer typing") {
      type("\x1b[200~newer\x1b[201~");
      await waitFor(() => prompt().includes("newer"));
    }
    broadcast({ type: "error", reqId: upload.reqId, message: "ASR failed" });
    await waitFor(() => rows().includes("ASR failed") || commands.some(isUserMessageDispatchCommand));
    expect(commands.filter(isUserMessageDispatchCommand)).toEqual([]);
    if (destination === "another chat") {
      expect(rows()).not.toContain("please");
      broadcast({ type: "conversation_loaded", convId: "first", provider: "openai", model: "gpt-5.5", effort: "high",
        fastMode: false, entries: [{ type: "user", text: "opened first" }], contextTokens: 0, toolOutputsIncluded: false });
      await waitFor(() => rows().includes("opened first"));
    } else if (destination === "newer typing") {
      expect(prompt()).toContain("newer");
      expect(prompt()).not.toContain("please");
      type("\x17");
      await waitFor(() => rows().includes("Edit message:"));
      type("\r");
      await waitFor(() => !rows().includes("Edit message:"));
    }
    expect(prompt()).toContain("please [dictation failed]");
    expect(commands.filter(c => c.type === "unwind_conversation" || c.type === "unqueue_message")).toEqual([]);
  }, 15_000);
}

for (const when of ["idle", "queue drained", "offscreen"] as const) {
  test(`a submitted transcript waits for sign-in on its original conversation (${when})`, async () => {
    if (process.platform === "win32") return;
    const { type, rows, commands, open, submit, broadcast } = await recording();
    const convId = "signed-out";
    const choice = { convId, provider: "anthropic", model: "claude-opus-5-6", effort: "high", fastMode: false } as const;
    broadcast({ type: "conversation_created", ...choice });
    await waitFor(() => commands.some(c => c.type === "subscribe" && c.convId === convId));
    if (when === "queue drained") {
      broadcast({ type: "streaming_started", convId, provider: choice.provider, model: choice.model, startedAt: Date.now() });
      await waitFor(() => rows().includes("Working"));
    }
    await submit();
    if (when === "queue drained") {
      broadcast({ type: "streaming_stopped", convId });
      await waitFor(() => !rows().includes("Working"));
    } else if (when === "offscreen") {
      type("\x10");
      await waitFor(() => commands.some(c => c.type === "unsubscribe" && c.convId === convId));
      await open("other");
    }
    const upload = commands.find(isTranscribeAudioCommand)!;
    broadcast({ type: "transcription_result", reqId: upload.reqId, text: "original audio" });
    const sends = () => commands.filter(isUserMessageDispatchCommand);
    if (when === "offscreen") {
      broadcast({ type: "system_message", convId: "other", text: "after audio" });
      await waitFor(() => rows().includes("after audio"));
      expect(rows()).not.toContain("original audio");
      broadcast({ type: "conversation_loaded", ...choice, entries: [], contextTokens: 0, toolOutputsIncluded: false });
    }
    await waitFor(() => sends().length || rows().includes("Sign in to send"));
    expect(sends()).toEqual([]);
    expect(rows()).toContain("original audio");
    expect(rows()).not.toContain("Working");
    await open(convId);
    await waitFor(() => sends().length);
    expect(sends()).toEqual([expect.objectContaining({ type: "send_message", convId, text: "original audio" })]);
  }, 15_000);
}

test("leaving a new recording does not skip sign-in or attach it to the next draft", async () => {
  if (process.platform === "win32") return;
  const { type, rows, commands, submit, broadcast } = await recording();
  const signedOut = toolsAvailableEvent();
  signedOut.authByProvider!.openai = false;
  broadcast(signedOut);
  await submit();
  type("\x10");
  await waitFor(() => !rows().includes("Transcribing…"));
  const upload = commands.find(isTranscribeAudioCommand)!;
  broadcast({ type: "transcription_result", reqId: upload.reqId, text: "original dictation" });
  broadcast({ type: "auth_status", message: "after transcription" });
  const sends = () => commands.filter(isUserMessageDispatchCommand);
  await waitFor(() => rows().includes("after transcription") || sends().length);
  expect(sends()).toEqual([]);
  expect(rows()).not.toContain("original dictation");
  broadcast(toolsAvailableEvent());
  await waitFor(() => sends().length);
  expect(sends()).toEqual([expect.objectContaining({ type: "new_conversation", initialMessage: expect.objectContaining({ text: "original dictation" }) })]);
  expect(rows()).not.toContain("original dictation");
}, 15_000);
