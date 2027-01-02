import { expect, test } from "bun:test";
import { adpcmVoiceWav, pcmVoiceWav, readVoiceWav, voiceLevels, voiceMs } from "./voice-audio";

const sampleRate = 16_000;
/** A tone that swells, with a quiet start. */
const samples = Int16Array.from({ length: 33_333 }, (_, i) => Math.round(Math.sin(i / 9) * 9_000 * Math.min(1, i / 20_000)));

test("PCM survives the WAV round trip exactly", () => {
  expect(readVoiceWav(pcmVoiceWav({ sampleRate, samples }))).toEqual({ sampleRate, samples });
});

test("ADPCM is a quarter of the size, keeps the length and stays close to the speech", () => {
  const wav = adpcmVoiceWav({ sampleRate, samples });
  expect(wav.length).toBeLessThan(samples.length * 2 / 3.9);
  const back = readVoiceWav(wav)!;
  expect(back.sampleRate).toBe(sampleRate);
  expect(back.samples.length).toBe(samples.length);
  let signal = 0;
  let noise = 0;
  samples.forEach((s, i) => { signal += s * s; noise += (s - back.samples[i]) ** 2; });
  expect(10 * Math.log10(signal / noise)).toBeGreaterThan(20);
});

test("rejects stereo, other formats and torn headers, reads a recording with no size", () => {
  const wav = pcmVoiceWav({ sampleRate, samples });
  const change = (edit: (v: DataView) => void) => {
    const copy = wav.slice();
    edit(new DataView(copy.buffer));
    return copy;
  };
  expect(readVoiceWav(change(v => v.setUint16(22, 2, true)))).toBeNull();
  expect(readVoiceWav(change(v => v.setUint16(20, 3, true)))).toBeNull();
  expect(readVoiceWav(wav.slice(0, 30))).toBeNull();
  expect(readVoiceWav(change(v => v.setUint32(40, 0, true)))?.samples.length).toBe(samples.length);
  expect(readVoiceWav(pcmVoiceWav({ sampleRate, samples: new Int16Array() }))?.samples.length).toBe(0);
  expect(readVoiceWav(adpcmVoiceWav({ sampleRate, samples: new Int16Array() }))?.samples.length).toBe(0);
});

test("levels follow the voice and stay flat in silence", () => {
  const levels = voiceLevels({ sampleRate, samples });
  expect(levels).toHaveLength(40);
  expect(parseInt(levels[0], 36)).toBeLessThan(3);
  expect(levels.at(-1)).toBe("z");
  expect(voiceLevels({ sampleRate, samples: new Int16Array(16_000).fill(5) }, 4)).toBe("1111");
  expect(voiceMs({ sampleRate, samples })).toBe(2083);
});
