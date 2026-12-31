import { expect, test } from "bun:test";
import { voiceMarker } from "./messages";
import { isTranscribeAudioCommand, isUserMessageDispatchCommand, toolsAvailableEvent, useVoiceTui, waitFor } from "./testhelpers/voicee2e";

const launch = useVoiceTui({ bundle: true });

async function openAstra() {
  const { proc, screen, holdSpace, fakeDaemon: { commands, broadcast, dropConnections } } = await launch("local");
  const rows = () => screen.plainRows().join("\n");
  const convId = "audio";
  const selection = { provider: "openai", model: "gpt-6.3-astra", effort: "high", fastMode: false } as const;
  const tools = toolsAvailableEvent();
  tools.providers![0].models.push({ ...tools.providers![0].models[0], id: selection.model, label: "Astra" });
  broadcast(tools);
  broadcast({ type: "pong", nativeAudio: true, directSendIds: true });
  broadcast({ type: "conversation_created", convId, ...selection });
  await waitFor(() => commands.some(c => c.type === "subscribe" && c.convId === convId));
  const prompt = () => screen.plainRows().slice(17).join("");
  return { proc, rows, prompt, holdSpace, commands, broadcast, dropConnections, selection, convId };
}

test("Astra receives WAV before ASR, resolves its echo once and keeps audio provenance on reopen", async () => {
  if (process.platform === "win32") return;
  const { proc, rows, holdSpace, commands, broadcast, selection, convId } = await openAstra();
  await holdSpace();
  proc.stdin.write("\x1b[32;1:3u");
  const upload = await waitFor(() => commands.find(isTranscribeAudioCommand));
  proc.stdin.write("\r");
  const sent = await waitFor(() => commands.find(c => c.type === "send_message"));
  if (!upload.voiceId || sent.type !== "send_message") throw new Error("missing native send");
  expect(sent.text).toBe(voiceMarker(upload.voiceId));
  expect(sent.voiceClips).toEqual([{ id: upload.voiceId, base64: upload.audioBase64 }]);
  await waitFor(() => rows().includes("Transcribing…"));
  expect(rows()).not.toContain("[voice:");
  broadcast({ type: "user_message", convId, text: sent.text, startedAt: sent.startedAt, directSendId: sent.directSendId });
  broadcast({ type: "transcription_result", reqId: upload.reqId, text: "my recording" });
  broadcast({ type: "voice_transcript", id: upload.voiceId, text: "my recording" });
  await waitFor(() => rows().includes("my recording"));
  expect(rows().match(/my recording/g)).toHaveLength(1);
  expect(rows()).toContain("🎤 Audio");
  expect(commands.filter(isUserMessageDispatchCommand)).toHaveLength(1);

  const older = crypto.randomUUID();
  broadcast({ type: "conversation_loaded", convId, ...selection, entries: [
    { type: "user", text: voiceMarker(older), metadata: { audio: true, model: selection.model, startedAt: 12, endedAt: 12, tokens: 0 } },
  ], contextTokens: 0, toolOutputsIncluded: false });
  await waitFor(() => commands.some(c => c.type === "get_voice_transcript" && c.id === older));
  broadcast({ type: "voice_transcript", id: older, text: "prior recording" });
  await waitFor(() => rows().includes("prior recording"));
  expect(rows()).not.toContain("[voice:");
  expect(rows()).toContain("🎤 Audio");
}, 15_000);

test("a native reply losing the direct send race keeps its WAV through queue replay", async () => {
  if (process.platform === "win32") return;
  const { proc, rows, holdSpace, commands, broadcast, dropConnections, convId } = await openAstra();
  broadcast({ type: "user_message", convId, text: "original question", startedAt: Date.now(), messageId: "k3f9a" });
  await waitFor(() => rows().includes("original question"));
  proc.stdin.write("\x0er");
  await waitFor(() => rows().includes("Replying:"));
  await holdSpace();
  proc.stdin.write("\r");
  const sent = await waitFor(() => commands.find(c => c.type === "send_message"));
  expect(sent.voiceClips).toHaveLength(1);
  expect(sent.replyTo).toBe("k3f9a");
  broadcast({ type: "error", reqId: sent.reqId, convId, message: "Already streaming" });
  const queues = () => commands.filter(c => c.type === "queue_message");
  const queued = await waitFor(() => queues()[0]);
  expect(queued).toMatchObject({ convId, text: sent.text, replyTo: sent.replyTo, voiceClips: sent.voiceClips });
  dropConnections();
  await waitFor(() => queues().length > 1);
  expect(queues()).toEqual([queued, queued]);
  expect(commands.filter(c => c.type === "send_message")).toHaveLength(1);
}, 15_000);

test("a refused native queue entry can be recalled and retried with the original recording", async () => {
  if (process.platform === "win32") return;
  const { proc, rows, prompt, holdSpace, commands, broadcast, convId } = await openAstra();
  proc.stdin.write("later /queue 5m");
  await waitFor(() => prompt().includes("later /queue 5m"));
  await holdSpace();
  proc.stdin.write("\r");
  const queued = await waitFor(() => commands.find(c => c.type === "queue_message"));
  expect(queued.voiceClips).toHaveLength(1);
  broadcast({ type: "error", reqId: queued.reqId, convId, message: "queue refused" });
  broadcast({ type: "queue_updated", messages: [], settledQueueIds: [queued.queueId!] });
  await waitFor(() => rows().includes("queue refused"));
  proc.stdin.write("\x17");
  await waitFor(() => rows().includes("Edit message:"));
  proc.stdin.write("\r");
  await waitFor(() => !rows().includes("Edit message:"));
  expect(prompt()).toContain("later [voice]");
  expect(commands.filter(isUserMessageDispatchCommand)).toEqual([queued]);
  proc.stdin.write("\r");
  const retry = await waitFor(() => commands.find(c => c.type === "send_message"));
  expect(retry).toMatchObject({ convId, text: queued.text, voiceClips: queued.voiceClips });
}, 15_000);

test("a refused pullback returns an editable dictated correction with its WAV", async () => {
  if (process.platform === "win32") return;
  const { proc, rows, prompt, holdSpace, commands, broadcast, convId } = await openAstra();
  broadcast({ type: "queue_updated", messages: [
    { id: "queued", convId, text: "original", createdAt: 14, timing: "message-end", source: "daemon" },
  ] });
  await waitFor(() => rows().includes("original"));
  proc.stdin.write("\x17");
  await waitFor(() => rows().includes("Edit message:"));
  proc.stdin.write("\r");
  const edit = await waitFor(() => commands.find(c => c.type === "unqueue_message"));
  await holdSpace();
  proc.stdin.write("\x1b[32;1:3u");
  const upload = await waitFor(() => commands.find(isTranscribeAudioCommand));
  broadcast({ type: "transcription_result", reqId: upload.reqId, text: "change" });
  await waitFor(() => prompt().includes("change"));
  proc.stdin.write("\r");
  await waitFor(() => !prompt().includes("change"));
  broadcast({ type: "error", reqId: edit.reqId, convId, message: "already delivered" });
  await waitFor(() => prompt().includes("original"));
  expect(prompt()).toContain("original change");
  expect(commands.filter(isUserMessageDispatchCommand)).toEqual([]);
  proc.stdin.write("\r");
  const retry = await waitFor(() => commands.find(c => c.type === "send_message"));
  expect(retry).toMatchObject({
    text: "original " + voiceMarker(upload.voiceId!),
    voiceClips: [{ id: upload.voiceId, base64: upload.audioBase64, transcript: "change" }],
  });
}, 15_000);

test("a direct refusal keeps both clips separate from newer typing and respects edits on recall", async () => {
  if (process.platform === "win32") return;
  const { proc, rows, prompt, holdSpace, commands, broadcast, convId } = await openAstra();
  await holdSpace();
  proc.stdin.write("\x1b[32;1:3u");
  const upload = await waitFor(() => commands.find(isTranscribeAudioCommand));
  broadcast({ type: "transcription_result", reqId: upload.reqId, text: "wrong" });
  await waitFor(() => prompt().includes("wrong"));
  await holdSpace();
  proc.stdin.write("\r");
  const sent = await waitFor(() => commands.find(c => c.type === "send_message"));
  expect(sent.voiceClips).toHaveLength(2);
  proc.stdin.write("newer typing");
  await waitFor(() => prompt().includes("newer typing"));
  broadcast({ type: "error", reqId: sent.reqId, convId, message: "send refused" });
  await waitFor(() => rows().includes("send refused"));
  expect(prompt()).toContain("newer typing");
  expect(prompt()).not.toContain("[voice:");
  proc.stdin.write("\x17");
  await waitFor(() => rows().includes("Edit message:"));
  proc.stdin.write("\r");
  await waitFor(() => prompt().includes("wrong [voice]"));
  proc.stdin.write("\x1b0cwright\r");
  const retry = await waitFor(() => commands.filter(c => c.type === "send_message")[1]);
  expect(retry).toMatchObject({
    text: "right " + voiceMarker(sent.voiceClips![1]!.id), voiceClips: sent.voiceClips!.slice(1),
  });
}, 15_000);

test("cancelling the timing picker and deleting the clip leaves no audio in the next recording", async () => {
  if (process.platform === "win32") return;
  const { proc, rows, holdSpace, commands, broadcast, selection, convId } = await openAstra();
  broadcast({ type: "streaming_started", convId, ...selection, startedAt: Date.now() });
  await waitFor(() => rows().includes("Working"));
  await holdSpace();
  proc.stdin.write("\x1b[32;1:3u");
  const deleted = await waitFor(() => commands.find(isTranscribeAudioCommand));
  proc.stdin.write("\r");
  await waitFor(() => rows().includes("steer now"));
  proc.stdin.write("\x1b\x7f");
  await waitFor(() => !rows().includes("steer now") && !rows().includes("Transcribing…"));
  await holdSpace();
  proc.stdin.write("\r");
  const queued = await waitFor(() => commands.find(c => c.type === "queue_message"));
  broadcast({ type: "transcription_result", reqId: deleted.reqId, text: "discarded phrase" });
  broadcast({ type: "system_message", convId, text: "after cancellation" });
  await waitFor(() => rows().includes("after cancellation"));
  expect(rows()).not.toContain("discarded phrase");
  expect(queued.voiceClips).toHaveLength(1);
  expect(queued.voiceClips![0]!.id).not.toBe(deleted.voiceId);
  expect(queued.text).toBe(voiceMarker(queued.voiceClips![0]!.id));
  expect(commands.filter(isUserMessageDispatchCommand)).toEqual([queued]);
}, 15_000);

test("a refusal after switching chats only returns audio to the original prompt", async () => {
  if (process.platform === "win32") return;
  const { proc, rows, prompt, holdSpace, commands, broadcast, selection, convId } = await openAstra();
  await holdSpace();
  proc.stdin.write("\r");
  const sent = await waitFor(() => commands.find(c => c.type === "send_message"));
  proc.stdin.write("\x10");
  await waitFor(() => commands.some(c => c.type === "unsubscribe" && c.convId === convId));
  broadcast({ type: "conversation_created", convId: "other", ...selection });
  await waitFor(() => commands.some(c => c.type === "subscribe" && c.convId === "other"));
  broadcast({ type: "error", reqId: sent.reqId, convId, message: "refused" });
  broadcast({ type: "system_message", convId: "other", text: "after refusal" });
  await waitFor(() => rows().includes("after refusal"));
  expect(rows()).not.toContain("[voice");
  broadcast({ type: "conversation_loaded", convId, ...selection,
    entries: [{ type: "user", text: "opened first" }], contextTokens: 0, toolOutputsIncluded: false });
  await waitFor(() => rows().includes("opened first"));
  expect(prompt()).toContain("[voice]");
  proc.stdin.write("\r");
  const retry = await waitFor(() => commands.filter(c => c.type === "send_message")[1]);
  expect(retry).toMatchObject({ convId, text: sent.text, voiceClips: sent.voiceClips });
}, 15_000);

test("a refused queue pullback restores the existing prompt with its original audio", async () => {
  if (process.platform === "win32") return;
  const { proc, rows, prompt, holdSpace, commands, broadcast, convId } = await openAstra();
  broadcast({ type: "queue_updated", messages: [
    { id: "queued", convId, text: "original", createdAt: 14, timing: "message-end", source: "daemon" },
  ] });
  await waitFor(() => rows().includes("original"));
  await holdSpace();
  proc.stdin.write("\x1b[32;1:3u");
  const upload = await waitFor(() => commands.find(isTranscribeAudioCommand));
  broadcast({ type: "error", reqId: upload.reqId, message: "ASR unavailable" });
  await waitFor(() => prompt().includes("[voice]"));
  proc.stdin.write("\x17");
  await waitFor(() => rows().includes("Edit message:"));
  proc.stdin.write("\r");
  const edit = await waitFor(() => commands.find(c => c.type === "unqueue_message"));
  broadcast({ type: "error", reqId: edit.reqId, convId, message: "already delivered" });
  await waitFor(() => prompt().includes("[voice]"));
  proc.stdin.write("\r");
  const retry = await waitFor(() => commands.find(c => c.type === "send_message"));
  expect(retry).toMatchObject({
    text: voiceMarker(upload.voiceId!), voiceClips: [{ id: upload.voiceId, base64: upload.audioBase64 }],
  });
}, 15_000);

test("a refused first recording is recoverable from the blank draft", async () => {
  if (process.platform === "win32") return;
  const { proc, rows, prompt, holdSpace, commands, broadcast, convId, selection } = await openAstra();
  proc.stdin.write("\x10");
  await waitFor(() => commands.some(c => c.type === "unsubscribe" && c.convId === convId));
  proc.stdin.write("/model openai " + selection.model + " ");
  await waitFor(() => prompt().includes(selection.model));
  await holdSpace();
  proc.stdin.write("\r");
  const first = await waitFor(() => commands.find(c => c.type === "new_conversation"));
  expect(first.initialMessage?.voiceClips).toHaveLength(1);
  broadcast({ type: "error", reqId: first.reqId, convId: first.convId, message: "creation refused" });
  await waitFor(() => rows().includes("creation refused"));
  proc.stdin.write("\x17");
  await waitFor(() => rows().includes("Edit message:"));
  proc.stdin.write("\r");
  await waitFor(() => !rows().includes("Edit message:"));
  expect(prompt()).toContain("[voice]");
  expect(commands.filter(isUserMessageDispatchCommand)).toEqual([first]);
}, 15_000);
