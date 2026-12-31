import { expect, test } from "bun:test";
import { createStoredUserMessage, voiceMarker } from "./messages";
import { saveVoiceClips, voiceBytes, voiceParts, voiceHistory } from "./voice-clips";
import { voiceTranscript } from "./voice-transcription";
import { createTranscriptionHandler } from "./transcription";
import type { DisplayEntry } from "./protocol";

const bytes = Buffer.from("RIFF0000WAVEtest");
const base64 = bytes.toString("base64");

test("an uploaded draft, send and history reader share one transcription without changing replay", async () => {
  const id = crypto.randomUUID();
  const text = "before " + voiceMarker(id) + " after";
  const result = Promise.withResolvers<string>();
  let calls = 0;
  const request = createTranscriptionHandler(() => { calls++; return result.promise; });
  const draft = request(bytes, { type: "transcribe_audio", reqId: "voice:" + id, mimeType: "audio/wav", audioBase64: base64 });
  saveVoiceClips(text, [{ id, base64 }]);
  const sent = voiceTranscript(id, request);
  const reopened = voiceTranscript(id, request);
  const replay = voiceParts(text, true);
  expect(replay[1]).toEqual({ type: "audio", url: "data:audio/wav;base64," + base64 });
  const message = createStoredUserMessage(text, "gpt-6.3-astra", 5);
  expect(message.metadata?.audio).toBe(true);
  const page: DisplayEntry[] = [{ type: "user", text, metadata: message.metadata }];
  expect(voiceHistory(page)).toBe(page);
  result.resolve("spoken");
  expect(await Promise.all([draft, sent, reopened])).toEqual(["spoken", "spoken", "spoken"]);
  expect(await voiceTranscript(id, request)).toBe("spoken");
  expect(calls).toBe(1);
  expect(voiceHistory(page)[0]).toMatchObject({ text: "before spoken after", metadata: { audio: true } });
  expect(page[0]).toMatchObject({ text });
  expect(voiceParts(text, true)).toEqual(replay);
});

test("a failed transcript leaves the native audio available", async () => {
  const id = crypto.randomUUID();
  const text = voiceMarker(id);
  saveVoiceClips(text, [{ id, base64 }]);
  const request = createTranscriptionHandler(async () => { throw new Error("offline"); });
  expect(await voiceTranscript(id, request)).toBe("[Transcription unavailable]");
  expect(voiceBytes(id)).toEqual(bytes);
});

test("rejects invalid, missing, repeated and conflicting recordings, accepts identical retries", () => {
  const id = crypto.randomUUID();
  const text = voiceMarker(id);
  expect(() => voiceBytes("../not-a-recording")).toThrow();
  expect(() => saveVoiceClips(text, [])).toThrow();
  expect(() => saveVoiceClips(text, [{ id, base64: "bad" }])).toThrow();
  expect(() => saveVoiceClips(text + text, [{ id, base64 }])).toThrow();
  for (let i = 0; i < 2; i++) saveVoiceClips(text, [{ id, base64 }]);
  const other = Buffer.concat([bytes, bytes]).toString("base64");
  expect(() => saveVoiceClips(text, [{ id, base64: other }])).toThrow();
  expect(voiceBytes(id)).toEqual(bytes);
});
