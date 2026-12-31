import { voiceIds } from "@exocortex/shared/messages";
import type { ApiMessage, Conversation, StoredMessage } from "./messages";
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

/** A text-only follow-up can arrive while an earlier native turn's ASR
 * is still running. Join only this chat's jobs. After a restart, finish the
 * new or replayed prompt without restarting transcription of the archive. */
export function voiceReadsForReplay(conv: Conversation, prompt?: StoredMessage | null) {
  const jobs = new Set<Promise<string | undefined>>();
  const collect = (row: ApiMessage | StoredMessage) => {
    if (row.role !== "user" || !row.metadata?.audio) return;
    const text = typeof row.content === "string" ? row.content
      : row.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
    for (const id of voiceIds(text)) {
      const read = pending.get(id);
      if (read) jobs.add(read);
      else if (row === prompt && !savedTranscript(id)) jobs.add(voiceTranscript(id).catch(() => undefined));
    }
  };
  if (pending.size) {
    conv.activeContext?.messages.forEach(collect);
    conv.messages.forEach(collect);
  } else if (prompt) collect(prompt);
  return jobs.size ? Promise.all(jobs) : undefined;
}
