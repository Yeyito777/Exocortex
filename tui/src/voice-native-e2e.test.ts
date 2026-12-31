import { expect, test } from "bun:test";
import { voiceMarker } from "./messages";
import { isTranscribeAudioCommand, isUserMessageDispatchCommand, toolsAvailableEvent, useVoiceTui, waitFor } from "./testhelpers/voicee2e";

const launch = useVoiceTui();

test("Astra receives WAV before ASR, resolves its echo once and keeps audio provenance on reopen", async () => {
  if (process.platform === "win32") return;
  const { proc, screen, holdSpace, fakeDaemon: { commands, broadcast } } = await launch("local");
  const rows = () => screen.plainRows().join("\n");
  const convId = "audio";
  const selection = { provider: "openai", model: "gpt-6.3-astra", effort: "high", fastMode: false } as const;
  const tools = toolsAvailableEvent();
  tools.providers![0].models.push({ ...tools.providers![0].models[0], id: selection.model, label: "Astra" });
  broadcast(tools);
  broadcast({ type: "pong", nativeAudio: true, directSendIds: true });
  broadcast({ type: "conversation_created", convId, ...selection });
  await waitFor(() => commands.some(c => c.type === "subscribe" && c.convId === convId));
  proc.stdin.write("/audio on\r");
  await waitFor(() => rows().includes("Native audio on"));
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
  expect(rows()).toMatch(/\baudio\b/);
  expect(commands.filter(isUserMessageDispatchCommand)).toHaveLength(1);

  const older = crypto.randomUUID();
  broadcast({ type: "conversation_loaded", convId, ...selection, entries: [
    { type: "user", text: voiceMarker(older), metadata: { audio: true, model: selection.model, startedAt: 12, endedAt: 12, tokens: 0 } },
  ], contextTokens: 0, toolOutputsIncluded: false });
  await waitFor(() => commands.some(c => c.type === "get_voice_transcript" && c.id === older));
  broadcast({ type: "voice_transcript", id: older, text: "prior recording" });
  await waitFor(() => rows().includes("prior recording"));
  expect(rows()).not.toContain("[voice:");
  expect(rows()).toMatch(/\baudio\b/);
}, 15_000);
