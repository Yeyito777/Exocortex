import { describe, expect, test } from "bun:test";
import { createTranscriptionHandler, DEFAULT_AUDIO_MIME_TYPE, inferAudioMimeType, transcribeAudioBytes } from "./transcription";

describe("audio transcription surface", () => {
  test("infers audio MIME types from common extensions", () => {
    expect(inferAudioMimeType("/tmp/clip.wav")).toBe("audio/wav");
    expect(inferAudioMimeType("/tmp/clip.MP3")).toBe("audio/mpeg");
    expect(inferAudioMimeType("/tmp/clip.m4a")).toBe("audio/mp4");
    expect(inferAudioMimeType("/tmp/clip.webm")).toBe("audio/webm");
    expect(inferAudioMimeType("/tmp/clip.unknown")).toBeNull();
  });

  test("rejects empty byte payloads before calling the provider", async () => {
    await expect(transcribeAudioBytes(new Uint8Array(), { mimeType: DEFAULT_AUDIO_MIME_TYPE })).rejects.toThrow("Audio file is empty");
  });
});

describe("replayed transcription uploads", () => {
  const bytes = Buffer.from([1, 2, 3]);
  const upload = { type: "transcribe_audio", reqId: "clip", mimeType: "audio/wav", audioBase64: bytes.toString("base64") } as const;

  for (const failure of [false, true]) {
    test(`overlapping uploads share one provider call and release it after ${failure ? "failure" : "success"}`, async () => {
      let calls = 0;
      const transcribe = createTranscriptionHandler(async () => {
        calls++;
        if (failure && calls === 1) throw new Error("HTTP 500");
        return "voice";
      });
      const first = transcribe(bytes, upload);
      const replay = transcribe(Buffer.from(bytes), { ...upload });
      expect(calls).toBe(1);
      if (failure) {
        await expect(first).rejects.toThrow("HTTP 500");
        await expect(replay).rejects.toThrow("HTTP 500");
      } else {
        expect(await Promise.all([first, replay])).toEqual(["voice", "voice"]);
      }
      expect(await transcribe(bytes, upload)).toBe("voice");
      expect(calls).toBe(2);
    });
  }

  test("unrelated uploads cannot reuse a pending transcript or displace it", async () => {
    let calls = 0;
    const transcribe = createTranscriptionHandler(async () => String(++calls));
    const other = Buffer.from([1, 2, 4]);
    expect(await Promise.all([
      transcribe(bytes, upload),
      transcribe(bytes, { ...upload, reqId: "other" }),
      transcribe(bytes, { ...upload, filename: "other.wav" }),
      transcribe(bytes, { ...upload, mimeType: "audio/ogg" }),
      transcribe(other, { ...upload, audioBase64: other.toString("base64") }),
      transcribe(bytes, { ...upload, reqId: undefined }),
      transcribe(bytes, { ...upload, reqId: undefined }),
      transcribe(bytes, upload),
    ])).toEqual(["1", "2", "3", "4", "5", "6", "7", "1"]);
  });
});
