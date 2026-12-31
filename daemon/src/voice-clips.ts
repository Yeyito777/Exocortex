import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ApiMessage } from "./messages";
import type { DisplayEntry } from "./protocol";
import { dataDir } from "@exocortex/shared/paths";
import { VOICE_MARKER, voiceIds, voiceMarker, type VoiceClip } from "@exocortex/shared/messages";

// Keep large binary inputs out of history pages, SQLite checkpoints and
// prompt hashes. The marker is immutable even when transcription finishes.
function voicePath(id: string): string {
  if (typeof id !== "string" || id.length !== 36 || voiceIds(voiceMarker(id))[0] !== id) throw new Error("Invalid voice attachment id");
  return join(dataDir(), "voice", id + ".wav");
}

export function saveVoiceClips(text: string, clips: VoiceClip[]): void {
  const references = voiceIds(text);
  const ids = new Set(references);
  if (!Array.isArray(clips) || clips.length !== references.length || ids.size !== clips.length) {
    throw new Error("Missing or duplicate voice attachment");
  }
  mkdirSync(join(dataDir(), "voice"), { recursive: true, mode: 0o700 });
  const uploads = clips.map(clip => {
    if (!ids.delete(clip.id) || typeof clip.base64 !== "string") throw new Error("Unexpected audio attachment");
    const path = voicePath(clip.id);
    const bytes = Buffer.from(clip.base64, "base64");
    if (bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WAVE") {
      throw new Error("Expected a WAV recording");
    }
    return { path, bytes, clip };
  });
  for (const { path, bytes, clip } of uploads) {
    // A reconnect may replay the upload, but never replace an old recording.
    if (existsSync(path)) {
      if (!readFileSync(path).equals(bytes)) throw new Error("Conflicting audio attachment");
    } else writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
    if (clip.transcript?.trim()) saveVoiceTranscript(clip.id, clip.transcript.trim());
  }
}

export function saveVoiceTranscript(id: string, text: string): void {
  const file = voicePath(id) + ".txt";
  if (!existsSync(file)) writeFileSync(file, text, { mode: 0o600, flag: "wx" });
}

export function savedTranscript(id: string): string | undefined {
  const file = voicePath(id) + ".txt";
  // A missing or unreadable sidecar must never prevent opening the chat.
  try { return readFileSync(file, "utf8") || undefined; }
  catch { return undefined; }
}

export function voiceBytes(id: string): Buffer {
  return readFileSync(voicePath(id));
}

export function voiceHistoryEntry(entry: DisplayEntry): DisplayEntry {
  if (entry.type !== "user" || !entry.metadata?.audio || !entry.text.includes("[voice:")) return entry;
  const text = entry.text.replace(VOICE_MARKER, (marker, id) => savedTranscript(id) ?? marker);
  return text === entry.text ? entry : { ...entry, text };
}

type VoicePart = { type: "text"; text: string } | { type: "audio"; url: string };

export function voiceParts(text: string, native: boolean): VoicePart[] {
  if (!text.includes("[voice:")) return [{ type: "text", text }];
  const parts: VoicePart[] = [];
  let start = 0;
  for (const match of text.matchAll(VOICE_MARKER)) {
    const id = match[1];
    const path = voicePath(id);
    if (!existsSync(path)) continue;
    const prefix = text.slice(start, match.index);
    if (native) {
      parts.push({ type: "text", text: prefix + "[Voice message, saved at " + path + "]" });
      parts.push({ type: "audio", url: "data:audio/wav;base64," + voiceBytes(id).toString("base64") });
    } else {
      parts.push({ type: "text", text: prefix + (savedTranscript(id) ?? "[Voice message, saved at " + path + "]") });
    }
    start = match.index + match[0].length;
  }
  if (start < text.length) parts.push({ type: "text", text: text.slice(start) });
  return parts;
}

/** A stored display page may have been indexed before transcription completed.
 * Resolve only its visible rows, leaving the canonical replay and index alone. */
export function voiceHistory(entries: DisplayEntry[]): DisplayEntry[] {
  let result = entries;
  for (let i = 0; i < entries.length; i++) {
    const entry = voiceHistoryEntry(entries[i]);
    if (entry === entries[i]) continue;
    if (result === entries) result = entries.slice();
    result[i] = entry;
  }
  return result;
}

/** Text-only surfaces such as a quote or a different provider's replay. */
export function voiceWords(text: string): string {
  return text.includes("[voice:") ? text.replace(VOICE_MARKER, (_, id) => savedTranscript(id) ?? "[audio]") : text;
}

/** Project only a provider's copy. The stored message and checkpoint keep their clip ids. */
export function voiceTextContent(content: ApiMessage["content"]): ApiMessage["content"] {
  return typeof content === "string" ? voiceWords(content)
    : content.map(block => block.type === "text" ? { ...block, text: voiceWords(block.text) } : block);
}
