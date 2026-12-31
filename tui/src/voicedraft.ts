import { VOICE_MARKER, type UserMessage, type VoiceClip } from "./messages";
import type { Event } from "./protocol";
import type { RenderState } from "./state";

export const UNTRANSCRIBED_VOICE = "[voice]";

export interface DictationSpan {
  start: number;
  end: number;
  clip: VoiceClip;
}

// A refusal retires the replay command before the UI handles it. Hand its
// original upload to that exact receipt only, never to pasted marker text.
export const refusedVoiceClips = new WeakMap<Extract<Event, { type: "error" }>, VoiceClip[]>();

// Only retained drafts need to keep WAV bytes. Keep them out of serialized
// messages and release them with the draft on recall or discard.
const keptSpans = new WeakMap<UserMessage, DictationSpan[]>();

export function keepVoiceDraft(message: UserMessage, clips?: VoiceClip[]): void {
  if (!clips?.length) return;
  const byId = new Map(clips.map(clip => [clip.id, clip]));
  const spans: DictationSpan[] = [];
  let delta = 0;
  message.text = message.text.replace(VOICE_MARKER, (marker, id, offset) => {
    const clip = byId.get(id);
    if (!clip) return marker;
    byId.delete(id);
    const text = clip.transcript || UNTRANSCRIBED_VOICE;
    const start = offset + delta;
    spans.push({ start, end: start + text.length, clip });
    delta += text.length - marker.length;
    return text;
  });
  if (spans.length) keptSpans.set(message, spans);
}

export function restoreVoiceDraft(state: RenderState, message?: UserMessage): void {
  const spans = message && keptSpans.get(message);
  state.voiceDraft = spans && state.inputBuffer === message?.text
    ? { buffer: state.inputBuffer, convId: state.convId, spans } : undefined;
  if (message) keptSpans.delete(message);
}
