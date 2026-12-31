import { createTranscriptionHandler } from "./transcription";
import { saveVoiceTranscript, savedTranscript, voiceBytes } from "./voice-clips";
import { log } from "./log";

export const transcribeRequest = createTranscriptionHandler();
const pending = new Map<string, Promise<string>>();

/** Share the prompt's in-flight ASR. Once sent, the daemon owns completion,
 * including after the sender exits. A later open retries interrupted work. */
export async function voiceTranscript(id: string, request = transcribeRequest): Promise<string> {
  const active = pending.get(id);
  if (active) return active;
  const previous = savedTranscript(id);
  if (previous) return previous;
  const upload = voiceBytes(id);
  const job = request(upload, {
    type: "transcribe_audio", reqId: "voice:" + id, mimeType: "audio/wav", audioBase64: "",
  }).then(text => text.trim() || "[No speech detected]", () => "[Transcription unavailable]")
    .then(text => {
      try { saveVoiceTranscript(id, text); }
      catch { log("warn", "Could not save a voice transcript"); }
      return text;
    }).finally(() => pending.delete(id));
  pending.set(id, job);
  return job;
}
